import { newId } from '../lib/crypto'
import { AppError, isConstraintError, notFound } from '../lib/errors'
import { enqueueRankupMessageStatement, enqueueSyncStatement, type OutboxTrigger } from '../harness/outbox'
import { getStats12m, listRanks, multiplierLabel, nextRankProgress, type Rank, type RankStats } from './ranks'
import { getSettings, renderRankupMessage, type Settings } from './settings'

export interface Member {
  id: string
  lineUserId: string
  displayName: string | null
  balance: number
  rankId: string
  visitCountTotal: number
  purchaseTotal: number
  lastVisitDate: string | null
  version: number
  harnessFriendId: string | null
  harnessStatus: 'unknown' | 'linked' | 'not_found'
  /** 最後に L Harness で設定したリッチメニュー（null = 個別の設定なし） */
  harnessRichMenuApplied: string | null
  harnessCheckedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MemberRow {
  id: string
  line_user_id: string
  display_name: string | null
  balance: number
  rank_id: string
  visit_count_total: number
  purchase_total: number
  last_visit_date: string | null
  version: number
  harness_friend_id: string | null
  harness_status: 'unknown' | 'linked' | 'not_found'
  harness_rich_menu_applied?: string | null
  harness_checked_at: string | null
  created_at: string
  updated_at: string
}

export function rowToMember(r: MemberRow): Member {
  return {
    id: r.id,
    lineUserId: r.line_user_id,
    displayName: r.display_name,
    balance: r.balance,
    rankId: r.rank_id,
    visitCountTotal: r.visit_count_total,
    purchaseTotal: r.purchase_total,
    lastVisitDate: r.last_visit_date,
    version: r.version,
    harnessFriendId: r.harness_friend_id,
    harnessStatus: r.harness_status,
    harnessRichMenuApplied: r.harness_rich_menu_applied ?? null,
    harnessCheckedAt: r.harness_checked_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export async function getMember(db: D1Database, id: string): Promise<Member | null> {
  const row = await db.prepare('SELECT * FROM members WHERE id = ?').bind(id).first<MemberRow>()
  return row ? rowToMember(row) : null
}

export async function requireMember(db: D1Database, id: string): Promise<Member> {
  const m = await getMember(db, id)
  if (!m) throw notFound('会員が見つかりません。')
  return m
}

export async function getMemberByLineUserId(db: D1Database, lineUserId: string): Promise<Member | null> {
  const row = await db.prepare('SELECT * FROM members WHERE line_user_id = ?').bind(lineUserId).first<MemberRow>()
  return row ? rowToMember(row) : null
}

/** LIFFを初めて開いたときに自動登録。表示名以外の個人情報は保存しない。 */
export async function ensureMember(
  db: D1Database,
  lineUserId: string,
  displayName: string | null,
  now: Date,
): Promise<{ member: Member; created: boolean }> {
  const existing = await getMemberByLineUserId(db, lineUserId)
  if (existing) {
    if (displayName && displayName !== existing.displayName) {
      await db.prepare('UPDATE members SET display_name = ? WHERE id = ?').bind(displayName.slice(0, 100), existing.id).run()
      existing.displayName = displayName
    }
    return { member: existing, created: false }
  }
  const ranks = await listRanks(db)
  const lowest = ranks[0]
  const id = newId()
  const nowIso = now.toISOString()
  try {
    await db.batch([
      db
        .prepare(
          'INSERT INTO members (id, line_user_id, display_name, rank_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(id, lineUserId, displayName?.slice(0, 100) ?? null, lowest.id, nowIso, nowIso),
      enqueueSyncStatement(db, id, 'member_created', nowIso),
    ])
  } catch (err) {
    // 同時に初回アクセスが来た場合は先に作られた方を使う
    if (!isConstraintError(err, 'line_user_id')) throw err
    const m = await getMemberByLineUserId(db, lineUserId)
    if (!m) throw err
    return { member: m, created: false }
  }
  return { member: (await getMember(db, id))!, created: true }
}

export class MemberConflictError extends Error {}

/**
 * 会員の状態を変える batch を楽観ロック付きで実行する。
 * 先頭で member_locks に (id, version+1) を入れ、同時に同じ会員を更新した処理は主キー重複で丸ごと取り消される。
 * statements の中の members 更新では version を新しい値にすること（lockedVersion を使う）。
 */
export async function commitMemberChange(
  db: D1Database,
  member: Pick<Member, 'id' | 'version'>,
  build: (lockedVersion: number) => D1PreparedStatement[],
): Promise<D1Result[]> {
  const next = member.version + 1
  const stmts = [
    db.prepare('INSERT INTO member_locks (member_id, version) VALUES (?, ?)').bind(member.id, next),
    ...build(next),
    db.prepare('DELETE FROM member_locks WHERE member_id = ? AND version < ?').bind(member.id, next),
  ]
  try {
    return await db.batch(stmts)
  } catch (err) {
    if (isConstraintError(err, 'member_locks')) throw new MemberConflictError('member changed concurrently')
    throw err
  }
}

/** 同時更新で負けたら読み直してやり直す（最大3回） */
export async function withMemberRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof MemberConflictError && attempt < 3) continue
      if (err instanceof MemberConflictError) {
        throw new AppError(409, 'member_busy', '同じ会員への操作が重なりました。もう一度お試しください。')
      }
      throw err
    }
  }
}

/** ランク変更の履歴とお知らせ（設定がオンで昇格のときだけ）の文。members.rank_id の更新は呼び出し側で行う。 */
export function rankChangeStatements(
  db: D1Database,
  args: {
    member: Member
    from: Rank
    to: Rank
    stats: RankStats
    reason: 'transaction' | 'daily_review' | 'manual_review'
    operationId: string | null
    settings: Settings
    trigger: OutboxTrigger
    nowIso: string
  },
): { statements: D1PreparedStatement[]; rankChangeId: string; direction: 'up' | 'down' } {
  const id = newId()
  const direction = args.to.sortOrder > args.from.sortOrder ? 'up' : 'down'
  const statements = [
    db
      .prepare(
        `INSERT INTO rank_changes (id, member_id, from_rank_id, to_rank_id, direction, reason, visits_12m, purchase_12m, operation_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        args.member.id,
        args.from.id,
        args.to.id,
        direction,
        args.reason,
        args.stats.visits,
        args.stats.purchase,
        args.operationId,
        args.nowIso,
      ),
  ]
  if (direction === 'up' && args.settings.rankupMessageEnabled) {
    const text = renderRankupMessage(args.settings.rankupMessageTemplate, {
      name: args.member.displayName ?? 'お客',
      rank: args.to.name,
      multiplier: multiplierLabel(args.to.multiplierPct),
    })
    statements.push(enqueueRankupMessageStatement(db, args.member.id, { rankChangeId: id, text }, args.trigger, args.nowIso))
  }
  return { statements, rankChangeId: id, direction }
}

export interface MemberCardView {
  id: string
  displayName: string | null
  balance: number
  rank: { id: string; name: string; multiplier: string }
  visitCountTotal: number
  purchaseTotal: number
  lastVisitDate: string | null
  stats12m: RankStats
  nextRank: null | {
    name: string
    remainingVisits: number | null
    remainingPurchase: number | null
    combination: 'or' | 'and'
  }
}

export async function memberCardView(
  db: D1Database,
  member: Member,
  now: Date,
  ctx?: { ranks?: Rank[]; settings?: Settings },
): Promise<MemberCardView> {
  const [ranks, settings, stats] = await Promise.all([
    ctx?.ranks ?? listRanks(db),
    ctx?.settings ?? getSettings(db),
    getStats12m(db, member.id, now),
  ])
  const rank = ranks.find(r => r.id === member.rankId) ?? ranks[0]
  const next = nextRankProgress(ranks, rank, stats, settings.rankCombination)
  return {
    id: member.id,
    displayName: member.displayName,
    balance: member.balance,
    rank: { id: rank.id, name: rank.name, multiplier: multiplierLabel(rank.multiplierPct) },
    visitCountTotal: member.visitCountTotal,
    purchaseTotal: member.purchaseTotal,
    lastVisitDate: member.lastVisitDate,
    stats12m: stats,
    nextRank: next && {
      name: next.rank.name,
      remainingVisits: next.remainingVisits,
      remainingPurchase: next.remainingPurchase,
      combination: next.combination,
    },
  }
}
