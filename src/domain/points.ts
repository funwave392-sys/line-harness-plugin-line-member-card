import { newId, sha256Hex } from '../lib/crypto'
import { AppError, badRequest, conflict, forbidden, isConstraintError } from '../lib/errors'
import { jstDate, rankWindowStartDate, rankWindowStartIso } from '../lib/time'
import { enqueueSyncStatement } from '../harness/outbox'
import { auditStatement, type Actor } from './audit'
import {
  commitMemberChange,
  memberCardView,
  rankChangeStatements,
  requireMember,
  withMemberRetry,
  type MemberCardView,
  type MemberRow,
} from './members'
import { verifyQrToken } from './qr'
import { evaluateRank, getStats12m, listRanks } from './ranks'
import { getSettings } from './settings'

/** 会計金額から付与ポイントを計算（1ポイント未満は切り捨て）。倍率は会計前のランクのもの。 */
export function calcEarnPoints(amountYen: number, yenPerPoint: number, multiplierPct: number): number {
  if (amountYen <= 0) return 0
  return Math.floor((amountYen * multiplierPct) / (100 * yenPerPoint))
}

export const MAX_AMOUNT_YEN = 9_999_999

export interface StaffOperationInput {
  qrToken: string
  storeId: string
  amountYen: number
  redeemPoints: number
  idempotencyKey: string
}

export interface StaffOperationResult {
  operationId: string
  replayed: boolean
  amountYen: number
  earnedPoints: number
  redeemedPoints: number
  balanceAfter: number
  newVisit: boolean
  rankChange: null | { from: string; to: string; direction: 'up' | 'down' }
  member: MemberCardView
}

async function storeAllowed(db: D1Database, actor: Actor, storeId: string): Promise<boolean> {
  const store = await db.prepare('SELECT is_active FROM stores WHERE id = ?').bind(storeId).first<{ is_active: number }>()
  if (!store || store.is_active !== 1) return false
  if (actor.role === 'owner') return true
  const link = await db
    .prepare('SELECT 1 AS ok FROM staff_stores WHERE staff_id = ? AND store_id = ?')
    .bind(actor.id, storeId)
    .first()
  return !!link
}

/**
 * スタッフがQRを読み取って行う操作。利用（減算）→ 加算 の順に1回の batch で処理する。
 * - 同じ Idempotency-Key の再送は最初の結果を返す
 * - 同じQRは1回しか使えない（used_qr_tokens）
 * - 残高はマイナスにならない（members.balance の CHECK でも保護）
 * - 来店は同じ会員・同じ店舗・同じ日で1回
 * - ランクは会計時には「上がる」だけ。下がるのは日次の見直し
 */
export async function performStaffOperation(
  db: D1Database,
  qrSecret: string,
  actor: Actor,
  input: StaffOperationInput,
  now: Date,
): Promise<StaffOperationResult> {
  const requestHash = await sha256Hex(
    JSON.stringify([input.qrToken, input.storeId, input.amountYen, input.redeemPoints]),
  )
  const replay = await findReplay(db, input.idempotencyKey, requestHash, actor, now)
  if (replay) return replay

  if (input.amountYen <= 0 && input.redeemPoints <= 0) {
    throw badRequest('empty_operation', '会計金額か利用ポイントのどちらかを入力してください。')
  }
  const claims = await verifyQrToken(qrSecret, input.qrToken, now)
  const used = await db.prepare('SELECT 1 AS u FROM used_qr_tokens WHERE jti = ?').bind(claims.jti).first()
  if (used) throw conflict('qr_used', 'このQRコードは使用済みです。お客さまの画面で新しいQRを表示してもらってください。')
  if (!(await storeAllowed(db, actor, input.storeId))) throw forbidden('この店舗で操作する権限がありません。')

  const nowIso = now.toISOString()
  const visitDate = jstDate(now)

  try {
    return await withMemberRetry(async () => {
      const member = await requireMember(db, claims.memberId)
      const [settings, ranks, stats] = await Promise.all([getSettings(db), listRanks(db), getStats12m(db, member.id, now)])
      const rankBefore = ranks.find(r => r.id === member.rankId) ?? ranks[0]

      if (input.redeemPoints > settings.redeemMaxPerTx) {
        throw badRequest('redeem_over_limit', `1回に利用できるのは ${settings.redeemMaxPerTx.toLocaleString('ja-JP')} ポイントまでです。`)
      }
      if (input.redeemPoints > member.balance) {
        throw new AppError(400, 'insufficient_balance', `ポイントが足りません（残高 ${member.balance.toLocaleString('ja-JP')} ポイント）。`, {
          balance: member.balance,
        })
      }

      const earned = calcEarnPoints(input.amountYen, settings.yenPerPoint, rankBefore.multiplierPct)
      const afterRedeem = member.balance - input.redeemPoints
      const balanceAfter = afterRedeem + earned

      const visitExists = await db
        .prepare('SELECT 1 AS v FROM visits WHERE member_id = ? AND store_id = ? AND visit_date = ?')
        .bind(member.id, input.storeId, visitDate)
        .first()
      const newVisit = !visitExists
      const statsAfter = { visits: stats.visits + (newVisit ? 1 : 0), purchase: stats.purchase + input.amountYen }
      const evaluated = evaluateRank(ranks, statsAfter, settings.rankCombination)
      const rankAfter = evaluated.sortOrder > rankBefore.sortOrder ? evaluated : rankBefore

      const operationId = newId()
      let rankChange: StaffOperationResult['rankChange'] = null
      await commitMemberChange(db, member, version => {
        const s: D1PreparedStatement[] = [
          db
            .prepare(
              'INSERT INTO staff_operations (idempotency_key, operation_id, staff_id, member_id, request_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .bind(input.idempotencyKey, operationId, actor.id, member.id, requestHash, nowIso),
          db
            .prepare('INSERT INTO used_qr_tokens (jti, member_id, operation_id, used_at) VALUES (?, ?, ?, ?)')
            .bind(claims.jti, member.id, operationId, nowIso),
        ]
        const txSql = `INSERT INTO point_transactions
          (id, operation_id, member_id, store_id, staff_id, type, amount_yen, points, balance_after, rank_id, multiplier_pct, reason, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
        if (input.redeemPoints > 0) {
          s.push(
            db
              .prepare(txSql)
              .bind(newId(), operationId, member.id, input.storeId, actor.id, 'redeem', null, -input.redeemPoints, afterRedeem, rankBefore.id, null, nowIso),
          )
        }
        if (input.amountYen > 0) {
          s.push(
            db
              .prepare(txSql)
              .bind(
                newId(),
                operationId,
                member.id,
                input.storeId,
                actor.id,
                'earn',
                input.amountYen,
                earned,
                balanceAfter,
                rankBefore.id,
                rankBefore.multiplierPct,
                nowIso,
              ),
          )
        }
        s.push(
          db
            .prepare(
              'INSERT OR IGNORE INTO visits (id, member_id, store_id, visit_date, operation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .bind(newId(), member.id, input.storeId, visitDate, operationId, nowIso),
          db
            .prepare(
              `UPDATE members SET balance = ?, visit_count_total = visit_count_total + ?, purchase_total = purchase_total + ?,
                 last_visit_date = ?, rank_id = ?, version = ?, updated_at = ? WHERE id = ?`,
            )
            .bind(balanceAfter, newVisit ? 1 : 0, input.amountYen, visitDate, rankAfter.id, version, nowIso, member.id),
        )
        if (rankAfter.id !== rankBefore.id) {
          const rc = rankChangeStatements(db, {
            member,
            from: rankBefore,
            to: rankAfter,
            stats: statsAfter,
            reason: 'transaction',
            operationId,
            settings,
            trigger: 'transaction',
            nowIso,
          })
          s.push(...rc.statements)
          rankChange = { from: rankBefore.name, to: rankAfter.name, direction: rc.direction }
        }
        s.push(enqueueSyncStatement(db, member.id, 'transaction', nowIso))
        return s
      })

      const fresh = await requireMember(db, member.id)
      return {
        operationId,
        replayed: false,
        amountYen: input.amountYen,
        earnedPoints: earned,
        redeemedPoints: input.redeemPoints,
        balanceAfter,
        newVisit,
        rankChange,
        member: await memberCardView(db, fresh, now, { ranks, settings }),
      }
    })
  } catch (err) {
    if (isConstraintError(err, 'used_qr_tokens')) {
      throw conflict('qr_used', 'このQRコードは使用済みです。お客さまの画面で新しいQRを表示してもらってください。')
    }
    if (isConstraintError(err, 'staff_operations')) {
      // 同じキーの要求が同時に来た。先に終わった方の結果を返す。
      const r = await findReplay(db, input.idempotencyKey, requestHash, actor, now)
      if (r) return r
    }
    if (isConstraintError(err, 'balance')) {
      throw badRequest('insufficient_balance', 'ポイントが足りません。')
    }
    throw err
  }
}

async function findReplay(
  db: D1Database,
  key: string,
  requestHash: string,
  actor: Actor,
  now: Date,
): Promise<StaffOperationResult | null> {
  const op = await db
    .prepare('SELECT * FROM staff_operations WHERE idempotency_key = ?')
    .bind(key)
    .first<{ operation_id: string; staff_id: string; member_id: string; request_hash: string }>()
  if (!op) return null
  if (op.staff_id !== actor.id || op.request_hash !== requestHash) {
    throw new AppError(422, 'idempotency_key_reused', '同じ操作キーで別の内容が送られました。画面を読み込み直してください。')
  }
  const { results: txs } = await db
    .prepare('SELECT type, amount_yen, points, balance_after FROM point_transactions WHERE operation_id = ? ORDER BY type DESC')
    .bind(op.operation_id)
    .all<{ type: string; amount_yen: number | null; points: number; balance_after: number }>()
  const visit = await db.prepare('SELECT 1 AS v FROM visits WHERE operation_id = ?').bind(op.operation_id).first()
  const rc = await db
    .prepare(
      `SELECT rc.direction, f.name AS from_name, t.name AS to_name FROM rank_changes rc
       JOIN ranks f ON f.id = rc.from_rank_id JOIN ranks t ON t.id = rc.to_rank_id WHERE rc.operation_id = ?`,
    )
    .bind(op.operation_id)
    .first<{ direction: 'up' | 'down'; from_name: string; to_name: string }>()
  const earn = txs.find(t => t.type === 'earn')
  const redeem = txs.find(t => t.type === 'redeem')
  const member = await requireMember(db, op.member_id)
  return {
    operationId: op.operation_id,
    replayed: true,
    amountYen: earn?.amount_yen ?? 0,
    earnedPoints: earn?.points ?? 0,
    redeemedPoints: redeem ? -redeem.points : 0,
    balanceAfter: (earn ?? redeem)?.balance_after ?? member.balance,
    newVisit: !!visit,
    rankChange: rc ? { from: rc.from_name, to: rc.to_name, direction: rc.direction } : null,
    member: await memberCardView(db, member, now),
  }
}

/** オーナーによるポイントの手動調整。理由は必須。履歴に「手動調整」と操作者を残す。 */
export async function manualAdjust(
  db: D1Database,
  actor: Actor,
  memberId: string,
  points: number,
  reason: string,
  now: Date,
): Promise<{ balanceAfter: number }> {
  if (points === 0) throw badRequest('invalid_points', '調整するポイントを入力してください。')
  const nowIso = now.toISOString()
  try {
    return await withMemberRetry(async () => {
      const member = await requireMember(db, memberId)
      const balanceAfter = member.balance + points
      if (balanceAfter < 0) {
        throw badRequest('insufficient_balance', `残高（${member.balance} ポイント）より多くは減らせません。`)
      }
      const operationId = newId()
      await commitMemberChange(db, member, version => [
        db
          .prepare(
            `INSERT INTO point_transactions
              (id, operation_id, member_id, store_id, staff_id, type, amount_yen, points, balance_after, rank_id, multiplier_pct, reason, created_at)
              VALUES (?, ?, ?, NULL, ?, 'adjust', NULL, ?, ?, ?, NULL, ?, ?)`,
          )
          .bind(newId(), operationId, member.id, actor.id, points, balanceAfter, member.rankId, reason, nowIso),
        db
          .prepare('UPDATE members SET balance = ?, version = ?, updated_at = ? WHERE id = ?')
          .bind(balanceAfter, version, nowIso, member.id),
        auditStatement(db, actor, 'member.points_adjusted', { type: 'member', id: member.id }, { points, reason, balanceAfter }, nowIso),
        enqueueSyncStatement(db, member.id, 'manual_adjust', nowIso),
      ])
      return { balanceAfter }
    })
  } catch (err) {
    if (isConstraintError(err, 'balance')) throw badRequest('insufficient_balance', 'ポイントが足りません。')
    throw err
  }
}

/**
 * ランクの見直し（日次Cron・管理画面のボタン）。直近1年の実績で上げ下げする。
 * 対象は全会員。変わった会員だけ書き込む。
 */
export async function reviewAllRanks(
  db: D1Database,
  now: Date,
  reason: 'daily_review' | 'manual_review',
  actor: Actor | null = null,
): Promise<{ checked: number; changed: number; up: number; down: number }> {
  const [ranks, settings] = await Promise.all([listRanks(db), getSettings(db)])
  const { results } = await db
    .prepare(
      `SELECT m.*, COALESCE(v.cnt, 0) AS v12, COALESCE(p.total, 0) AS p12 FROM members m
       LEFT JOIN (SELECT member_id, COUNT(*) AS cnt FROM visits WHERE visit_date >= ? GROUP BY member_id) v ON v.member_id = m.id
       LEFT JOIN (SELECT member_id, SUM(amount_yen) AS total FROM point_transactions WHERE type = 'earn' AND reversed_by IS NULL AND created_at >= ? GROUP BY member_id) p
         ON p.member_id = m.id`,
    )
    .bind(rankWindowStartDate(now), rankWindowStartIso(now))
    .all<MemberRow & { v12: number; p12: number }>()
  const nowIso = now.toISOString()
  let changed = 0
  let up = 0
  let down = 0
  for (const row of results) {
    const stats = { visits: row.v12, purchase: row.p12 }
    const target = evaluateRank(ranks, stats, settings.rankCombination)
    if (target.id === row.rank_id) continue
    try {
      const direction = await withMemberRetry(async () => {
        const member = await requireMember(db, row.id)
        const current = ranks.find(r => r.id === member.rankId) ?? ranks[0]
        if (current.id === target.id) return null
        let dir: 'up' | 'down' = 'up'
        await commitMemberChange(db, member, version => {
          const rc = rankChangeStatements(db, {
            member,
            from: current,
            to: target,
            stats,
            reason,
            operationId: null,
            settings,
            trigger: 'rank_review',
            nowIso,
          })
          dir = rc.direction
          return [
            db.prepare('UPDATE members SET rank_id = ?, version = ?, updated_at = ? WHERE id = ?').bind(target.id, version, nowIso, member.id),
            ...rc.statements,
            enqueueSyncStatement(db, member.id, 'rank_review', nowIso),
          ]
        })
        return dir
      })
      if (direction) {
        changed++
        if (direction === 'up') up++
        else down++
      }
    } catch (err) {
      console.error(JSON.stringify({ event: 'rank_review.member_failed', memberId: row.id, error: String(err) }))
    }
  }
  if (actor) {
    await auditStatement(db, actor, 'ranks.reviewed', {}, { checked: results.length, changed, up, down }, nowIso).run()
  }
  return { checked: results.length, changed, up, down }
}
