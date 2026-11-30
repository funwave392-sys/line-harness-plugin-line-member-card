/**
 * 送信待ち（harness_outbox）をL Harnessへ送る。
 * - 確認モード（DRY_RUN）: 友だちの読み取りだけ行い、「何をするか」を result に記録する。書き込まない。
 * - 失敗: 1, 2, 4, 8, 16分あけて自動で再送。6回目も失敗したら failed にして管理画面に出す。
 * - 友だちにいない会員: skipped（会員カードはふつうに使える）。日次の再照合や friend_add Webhook でつなぎ直す。
 */
import { isDryRun, type AppEnv } from '../env'
import { getMember, type Member } from '../domain/members'
import { getStats12m, listRanks, type Rank } from '../domain/ranks'
import { isConstraintError } from '../lib/errors'
import { addMinutesIso } from '../lib/time'
import { HarnessCallError, harnessConfigProblem, type HarnessFriend, type HarnessPort } from './client'
import type { RankupMessagePayload } from './outbox'

export const MAX_ATTEMPTS = 6
const STALE_PROCESSING_MINUTES = 10

export interface OutboxRow {
  id: string
  member_id: string
  kind: 'sync_member' | 'rankup_message'
  payload: string
  trigger: string
  status: string
  attempts: number
  next_attempt_at: string
}

export interface SyncPlan {
  dryRun: boolean
  friend: { id: string; lineUserId: string } | 'unverified'
  addTags: { tagId: string; rank: string; idempotencyKey: string }[]
  removeTags: { tagId: string; rank: string; idempotencyKey: string; ifPresent?: boolean }[]
  metadata: Record<string, unknown>
  message?: { text: string; idempotencyKey: string }
  /** ランク別リッチメニューの切り替え（変わるときだけ） */
  richMenu?: { action: 'link'; richMenuId: string; rank: string } | { action: 'unlink'; rank: string }
  note?: string
}

export interface DispatchSummary {
  processed: number
  sent: number
  dryRun: number
  skipped: number
  retried: number
  failed: number
}

/** メタデータに書く値。visitCount は公式プラグイン「条件タグ付け」が使えるよう数値（累計）。 */
export function buildMetadata(member: Member, rank: Rank, visits12m: number): Record<string, unknown> {
  return {
    visitCount: member.visitCountTotal,
    visitCount12m: visits12m,
    memberRank: rank.name,
    pointBalance: member.balance,
    lastVisitDate: member.lastVisitDate,
  }
}

async function latestRankChangeId(db: D1Database, memberId: string): Promise<string> {
  const row = await db
    .prepare('SELECT id FROM rank_changes WHERE member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .bind(memberId)
    .first<{ id: string }>()
  return row?.id ?? 'initial'
}

/**
 * ランク別リッチメニュー: ランクに設定されたメニューと、最後に設定したメニューが違うときだけ切り替える。
 * ランクにメニューがなければ、個別の設定を外してお店共通のメニューに戻す。
 */
export function planRichMenu(current: Rank, applied: string | null): SyncPlan['richMenu'] {
  const desired = current.harnessRichMenuId ?? null
  if (desired === applied) return undefined
  return desired ? { action: 'link', richMenuId: desired, rank: current.name } : { action: 'unlink', rank: current.name }
}

/** ランクタグの付け外しと書き込み内容を決める。friend が null なら「付いていれば外す」として記録。 */
export function planRankTags(
  memberId: string,
  rankChangeId: string,
  ranks: Rank[],
  current: Rank,
  friend: HarnessFriend | null,
): Pick<SyncPlan, 'addTags' | 'removeTags'> {
  const has = (tagId: string) => (friend ? friend.tagIds.includes(tagId) : null)
  const addTags: SyncPlan['addTags'] = []
  const removeTags: SyncPlan['removeTags'] = []
  for (const r of ranks) {
    if (!r.harnessTagId) continue
    const key = (op: string) => `member-card:${memberId}:${rankChangeId}:${op}:${r.harnessTagId}`
    if (r.id === current.id) {
      if (has(r.harnessTagId) !== true) addTags.push({ tagId: r.harnessTagId, rank: r.name, idempotencyKey: key('add') })
    } else if (r.harnessTagId !== current.harnessTagId) {
      const present = has(r.harnessTagId)
      if (present === true) removeTags.push({ tagId: r.harnessTagId, rank: r.name, idempotencyKey: key('remove') })
      else if (present === null)
        removeTags.push({ tagId: r.harnessTagId, rank: r.name, idempotencyKey: key('remove'), ifPresent: true })
    }
  }
  return { addTags, removeTags }
}

async function resolveFriend(
  db: D1Database,
  port: HarnessPort,
  member: Member,
  nowIso: string,
): Promise<HarnessFriend | null> {
  let friend: HarnessFriend | null = null
  if (member.harnessFriendId) friend = await port.getFriend(member.harnessFriendId)
  if (!friend || friend.lineUserId !== member.lineUserId) friend = await port.findFriendByLineUserId(member.lineUserId)
  // 別の友だち記録に変わったら（ブロック解除で作り直されたなど）、個別リッチメニューは付いていないものとして扱う
  const friendChanged = (friend?.id ?? null) !== member.harnessFriendId
  if (friendChanged) member.harnessRichMenuApplied = null
  await db
    .prepare(
      `UPDATE members SET harness_friend_id = ?, harness_status = ?, harness_checked_at = ?,
         harness_rich_menu_applied = CASE WHEN ? THEN NULL ELSE harness_rich_menu_applied END
       WHERE id = ?`,
    )
    .bind(friend?.id ?? null, friend ? 'linked' : 'not_found', nowIso, friendChanged ? 1 : 0, member.id)
    .run()
  return friend
}

async function runJob(
  env: AppEnv,
  port: HarnessPort | null,
  job: OutboxRow,
  now: Date,
): Promise<{ status: 'sent' | 'dry_run' | 'skipped'; result: unknown }> {
  const db = env.DB
  const dryRun = isDryRun(env)
  const member = await getMember(db, job.member_id)
  if (!member) return { status: 'skipped', result: { reason: 'member_deleted' } }
  if (!port && !dryRun) {
    throw new HarnessCallError(`接続設定がありません: ${harnessConfigProblem(env)}`, null, 'not_configured', false)
  }

  const friend = port ? await resolveFriend(db, port, member, now.toISOString()) : null
  if (port && !friend) {
    return { status: 'skipped', result: { reason: 'friend_not_found', lineAccountId: env.LINE_ACCOUNT_ID } }
  }
  const friendRef: SyncPlan['friend'] = friend ? { id: friend.id, lineUserId: friend.lineUserId } : 'unverified'

  let plan: SyncPlan
  if (job.kind === 'sync_member') {
    const ranks = await listRanks(db)
    const rank = ranks.find(r => r.id === member.rankId) ?? ranks[0]
    const stats = await getStats12m(db, member.id, now)
    const rcId = await latestRankChangeId(db, member.id)
    plan = {
      dryRun,
      friend: friendRef,
      ...planRankTags(member.id, rcId, ranks, rank, friend),
      metadata: buildMetadata(member, rank, stats.visits),
      richMenu: planRichMenu(rank, member.harnessRichMenuApplied),
    }
  } else {
    const payload = JSON.parse(job.payload) as RankupMessagePayload
    plan = {
      dryRun,
      friend: friendRef,
      addTags: [],
      removeTags: [],
      metadata: {},
      message: { text: payload.text, idempotencyKey: `member-card:rankup:${payload.rankChangeId}` },
    }
  }
  if (!port) plan.note = 'APIキー等が未設定のため、友だちの確認をせずに計画だけ記録しました。'

  if (dryRun) return { status: 'dry_run', result: plan }

  const f = friend!
  try {
    for (const t of plan.removeTags) await port!.removeTag(f.id, t.tagId, t.idempotencyKey)
    for (const t of plan.addTags) await port!.addTag(f.id, t.tagId, t.idempotencyKey)
    if (job.kind === 'sync_member') await port!.setMetadata(f.id, plan.metadata)
    if (plan.richMenu) {
      if (plan.richMenu.action === 'link') await port!.setRichMenu(f.id, plan.richMenu.richMenuId)
      else await port!.removeRichMenu(f.id)
      await db
        .prepare('UPDATE members SET harness_rich_menu_applied = ? WHERE id = ?')
        .bind(plan.richMenu.action === 'link' ? plan.richMenu.richMenuId : null, member.id)
        .run()
    }
    if (plan.message) await port!.sendText(f.id, plan.message.text, plan.message.idempotencyKey)
  } catch (err) {
    // 友だちが消えていたら次の再送で探し直す
    if (err instanceof HarnessCallError && err.status === 404) {
      await db.prepare("UPDATE members SET harness_friend_id = NULL, harness_status = 'unknown' WHERE id = ?").bind(member.id).run()
      throw new HarnessCallError(err.message, 404, err.code, true)
    }
    throw err
  }
  return { status: 'sent', result: plan }
}

/** 送信待ちを処理する。memberId を渡すとその会員の分だけ（ポイント操作の直後に使う）。 */
export async function processOutbox(
  env: AppEnv,
  port: HarnessPort | null,
  now: Date,
  opts: { memberId?: string; limit?: number } = {},
): Promise<DispatchSummary> {
  const db = env.DB
  const nowIso = now.toISOString()
  const summary: DispatchSummary = { processed: 0, sent: 0, dryRun: 0, skipped: 0, retried: 0, failed: 0 }

  // 処理中のまま止まったもの（Workerの中断など）を戻す
  const { results: stale } = await db
    .prepare("SELECT id FROM harness_outbox WHERE status = 'processing' AND claimed_at < ? LIMIT 100")
    .bind(addMinutesIso(now, -STALE_PROCESSING_MINUTES))
    .all<{ id: string }>()
  for (const s of stale) await backToPending(db, s.id, "status = 'processing'", {}, nowIso)

  const where = opts.memberId ? 'AND member_id = ?' : ''
  const stmt = db.prepare(
    `SELECT * FROM harness_outbox WHERE status = 'pending' AND next_attempt_at <= ? ${where} ORDER BY created_at LIMIT ?`,
  )
  const { results } = await (opts.memberId
    ? stmt.bind(nowIso, opts.memberId, opts.limit ?? 50)
    : stmt.bind(nowIso, opts.limit ?? 50)
  ).all<OutboxRow>()

  for (const job of results) {
    const claim = await db
      .prepare("UPDATE harness_outbox SET status = 'processing', claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .bind(nowIso, nowIso, job.id)
      .run()
    if (claim.meta.changes !== 1) continue // 別の処理が先に取った
    summary.processed++
    try {
      const out = await runJob(env, port, job, now)
      await db
        .prepare(
          "UPDATE harness_outbox SET status = ?, attempts = attempts + 1, result = ?, last_error = NULL, claimed_at = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(out.status, JSON.stringify(out.result), nowIso, job.id)
        .run()
      if (out.status === 'sent') summary.sent++
      else if (out.status === 'dry_run') summary.dryRun++
      else summary.skipped++
    } catch (err) {
      const attempts = job.attempts + 1
      const retryable = err instanceof HarnessCallError ? err.retryable : true
      const failed = !retryable || attempts >= MAX_ATTEMPTS
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500)
      if (failed) {
        await db
          .prepare("UPDATE harness_outbox SET status = 'failed', attempts = ?, last_error = ?, claimed_at = NULL, updated_at = ? WHERE id = ?")
          .bind(attempts, message, nowIso, job.id)
          .run()
      } else {
        await backToPending(
          db,
          job.id,
          "status = 'processing'",
          { attempts, last_error: message, next_attempt_at: addMinutesIso(now, 2 ** (attempts - 1)) },
          nowIso,
        )
      }
      if (failed) summary.failed++
      else summary.retried++
      console.error(JSON.stringify({ event: 'harness.dispatch_failed', jobId: job.id, kind: job.kind, attempts, failed, error: message }))
    }
  }
  return summary
}

/**
 * 送信待ちに戻す。同じ会員の sync_member がすでに送信待ちにあるときは（部分ユニークインデックスで弾かれる）、
 * 新しい方が最新の状態を送るので、こちらは「superseded」として skipped にする。
 */
async function backToPending(
  db: D1Database,
  id: string,
  condition: string,
  fields: { attempts?: number; last_error?: string | null; next_attempt_at?: string },
  nowIso: string,
): Promise<boolean> {
  try {
    const r = await db
      .prepare(
        `UPDATE harness_outbox SET status = 'pending', claimed_at = NULL,
           attempts = COALESCE(?, attempts), last_error = COALESCE(?, last_error), next_attempt_at = ?, updated_at = ?
         WHERE id = ? AND ${condition}`,
      )
      .bind(fields.attempts ?? null, fields.last_error ?? null, fields.next_attempt_at ?? nowIso, nowIso, id)
      .run()
    return r.meta.changes === 1
  } catch (err) {
    if (!isConstraintError(err)) throw err
    await db
      .prepare(
        `UPDATE harness_outbox SET status = 'skipped', claimed_at = NULL, result = ?, updated_at = ? WHERE id = ? AND ${condition}`,
      )
      .bind(JSON.stringify({ reason: 'superseded', note: '同じ会員の新しい送信待ちに引き継ぎました。' }), nowIso, id)
      .run()
    return true
  }
}

/** 失敗した送信をもう一度送信待ちに戻す（管理画面の再送ボタン）。ids を省くと失敗分すべて。 */
export async function retryFailed(db: D1Database, now: Date, ids?: string[]): Promise<number> {
  const nowIso = now.toISOString()
  const targetIds =
    ids && ids.length > 0
      ? ids.slice(0, 200)
      : (
          await db.prepare("SELECT id FROM harness_outbox WHERE status = 'failed' ORDER BY created_at LIMIT 500").all<{ id: string }>()
        ).results.map(r => r.id)
  let n = 0
  for (const id of targetIds) {
    if (await backToPending(db, id, "status = 'failed'", { attempts: 0, last_error: null }, nowIso)) n++
  }
  return n
}
