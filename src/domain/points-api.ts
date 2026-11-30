/**
 * サーバー同士で呼ぶポイントAPI（モバイルオーダーなど）の処理。
 * 計算はスタッフの会計（performStaffOperation の加算）と同じ。QR とスタッフは使わない。
 */
import { newId, sha256Hex } from '../lib/crypto'
import { AppError, isConstraintError } from '../lib/errors'
import { jstDate } from '../lib/time'
import { enqueueSyncStatement } from '../harness/outbox'
import { auditStatement } from './audit'
import { commitMemberChange, ensureMember, getMemberByLineUserId, rankChangeStatements, requireMember, withMemberRetry } from './members'
import { calcEarnPoints } from './points'
import { evaluateRank, getStats12m, listRanks } from './ranks'
import { getSettings } from './settings'

export interface ApiEarnInput {
  idempotencyKey: string
  lineUserId: string
  storeId: string
  amountYen: number
  source: string
  externalRef: string
  displayName: string | null
}

export interface ApiEarnResult {
  operationId: string
  replayed: boolean
  memberCreated: boolean
  amountYen: number
  earnedPoints: number
  balanceAfter: number
  rankChange: null | { from: string; to: string; direction: 'up' | 'down' }
  /** レスポンスには含めない（L Harness 送信の対象を決めるため） */
  memberId?: string
}

export interface ApiReverseInput {
  idempotencyKey: string
  originalIdempotencyKey: string
  reason: string
}

export interface ApiReverseResult {
  operationId: string
  replayed: boolean
  reversedPoints: number
  balanceAfter: number
  memberId?: string
}

interface ApiOperationRow {
  idempotency_key: string
  operation_id: string
  kind: 'earn' | 'reverse'
  member_id: string
  request_hash: string
  source: string
  external_ref: string | null
  amount_yen: number
  points: number
  reverses_key: string | null
  response_json: string
  created_at: string
}

const keyReused = () =>
  new AppError(422, 'idempotency_key_reused', '同じ冪等キーで、別の内容が送られました。')
const operationNotFound = () => new AppError(404, 'operation_not_found', '該当する操作がありません。')

async function getOp(db: D1Database, key: string): Promise<ApiOperationRow | null> {
  return db.prepare('SELECT * FROM api_operations WHERE idempotency_key = ?').bind(key).first<ApiOperationRow>()
}

function replayOf<T>(op: ApiOperationRow): T {
  return { ...(JSON.parse(op.response_json) as object), replayed: true, memberId: op.member_id } as T
}

/** 同じキーの記録があれば、その結果を返す。中身が違えば 422。 */
async function findReplay<T>(db: D1Database, key: string, kind: 'earn' | 'reverse', requestHash: string): Promise<T | null> {
  const op = await getOp(db, key)
  if (!op) return null
  if (op.kind !== kind || op.request_hash !== requestHash) throw keyReused()
  return replayOf<T>(op)
}

/** 加算。会員がいなければ作る（LIFF を初めて開いたときと同じ）。 */
export async function apiEarn(db: D1Database, input: ApiEarnInput, now: Date): Promise<ApiEarnResult> {
  const requestHash = await sha256Hex(
    JSON.stringify(['earn', input.lineUserId, input.storeId, input.amountYen, input.source, input.externalRef]),
  )
  const replay = await findReplay<ApiEarnResult>(db, input.idempotencyKey, 'earn', requestHash)
  if (replay) return replay

  const store = await db.prepare('SELECT is_active FROM stores WHERE id = ?').bind(input.storeId).first<{ is_active: number }>()
  if (!store || store.is_active !== 1) throw new AppError(404, 'store_not_found', '店舗が見つからないか、停止中です。')

  // 表示名は、会員を新しく作るときだけ使う
  const existing = await getMemberByLineUserId(db, input.lineUserId)
  const ensured = existing
    ? { member: existing, created: false }
    : await ensureMember(db, input.lineUserId, input.displayName, now)

  const nowIso = now.toISOString()
  const visitDate = jstDate(now)
  try {
    return await withMemberRetry(async () => {
      const member = await requireMember(db, ensured.member.id)
      const [settings, ranks, stats] = await Promise.all([getSettings(db), listRanks(db), getStats12m(db, member.id, now)])
      const rankBefore = ranks.find(r => r.id === member.rankId) ?? ranks[0]
      const earned = calcEarnPoints(input.amountYen, settings.yenPerPoint, rankBefore.multiplierPct)
      const balanceAfter = member.balance + earned

      const visitExists = await db
        .prepare('SELECT 1 AS v FROM visits WHERE member_id = ? AND store_id = ? AND visit_date = ?')
        .bind(member.id, input.storeId, visitDate)
        .first()
      const newVisit = !visitExists
      const statsAfter = { visits: stats.visits + (newVisit ? 1 : 0), purchase: stats.purchase + input.amountYen }
      const evaluated = evaluateRank(ranks, statsAfter, settings.rankCombination)
      const rankAfter = evaluated.sortOrder > rankBefore.sortOrder ? evaluated : rankBefore

      const operationId = newId()
      let rankChange: ApiEarnResult['rankChange'] = null
      await commitMemberChange(db, member, version => {
        const s: D1PreparedStatement[] = []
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
        const response = {
          operationId,
          replayed: false,
          memberCreated: ensured.created,
          amountYen: input.amountYen,
          earnedPoints: earned,
          balanceAfter,
          rankChange,
        }
        return [
          db
            .prepare(
              `INSERT INTO api_operations (idempotency_key, operation_id, kind, member_id, request_hash, source, external_ref, amount_yen, points, response_json, created_at)
               VALUES (?, ?, 'earn', ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(input.idempotencyKey, operationId, member.id, requestHash, input.source, input.externalRef, input.amountYen, earned, JSON.stringify(response), nowIso),
          db
            .prepare(
              `INSERT INTO point_transactions
                (id, operation_id, member_id, store_id, staff_id, type, amount_yen, points, balance_after, rank_id, multiplier_pct, reason, created_at)
                VALUES (?, ?, ?, ?, NULL, 'earn', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              newId(),
              operationId,
              member.id,
              input.storeId,
              input.amountYen,
              earned,
              balanceAfter,
              rankBefore.id,
              rankBefore.multiplierPct,
              `${input.source}:${input.externalRef}`,
              nowIso,
            ),
          db
            .prepare('INSERT OR IGNORE INTO visits (id, member_id, store_id, visit_date, operation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .bind(newId(), member.id, input.storeId, visitDate, operationId, nowIso),
          db
            .prepare(
              `UPDATE members SET balance = ?, visit_count_total = visit_count_total + ?, purchase_total = purchase_total + ?,
                 last_visit_date = ?, rank_id = ?, version = ?, updated_at = ? WHERE id = ?`,
            )
            .bind(balanceAfter, newVisit ? 1 : 0, input.amountYen, visitDate, rankAfter.id, version, nowIso, member.id),
          ...s,
          enqueueSyncStatement(db, member.id, 'transaction', nowIso),
          auditStatement(
            db,
            null,
            'points_api.earned',
            { type: 'member', id: member.id },
            { source: input.source, externalRef: input.externalRef, storeId: input.storeId, amountYen: input.amountYen, points: earned, balanceAfter },
            nowIso,
          ),
        ]
      })
      return {
        operationId,
        replayed: false,
        memberCreated: ensured.created,
        amountYen: input.amountYen,
        earnedPoints: earned,
        balanceAfter,
        rankChange,
        memberId: member.id,
      }
    })
  } catch (err) {
    if (isConstraintError(err, 'api_operations')) {
      // 同じキーの要求が同時に来た。先に終わった方の結果を返す。
      const r = await findReplay<ApiEarnResult>(db, input.idempotencyKey, 'earn', requestHash)
      if (r) return r
    }
    throw err
  }
}

/**
 * 取り消し（返金など）。元の加算で付いたポイントを戻す。
 * 残高が足りなければ一部だけ戻すことはせず 409。来店の記録とランクは変えない（ランクは日次の見直しに任せる）。
 */
export async function apiReverse(db: D1Database, input: ApiReverseInput, now: Date): Promise<ApiReverseResult> {
  const requestHash = await sha256Hex(JSON.stringify(['reverse', input.originalIdempotencyKey, input.reason]))
  const replay = await findReplay<ApiReverseResult>(db, input.idempotencyKey, 'reverse', requestHash)
  if (replay) return replay

  const original = await getOp(db, input.originalIdempotencyKey)
  if (!original || original.kind !== 'earn') throw operationNotFound()
  const already = async () => {
    const prev = await db.prepare('SELECT * FROM api_operations WHERE reverses_key = ?').bind(original.idempotency_key).first<ApiOperationRow>()
    return prev ? replayOf<ApiReverseResult>(prev) : null
  }
  const prev = await already()
  if (prev) return prev

  const nowIso = now.toISOString()
  try {
    return await withMemberRetry(async () => {
      const member = await requireMember(db, original.member_id)
      const points = original.points
      if (member.balance < points) {
        throw new AppError(409, 'insufficient_balance', 'ポイントがすでに使われているため、取り消せません。お店で手動で調整してください。', {
          balance: member.balance,
          required: points,
        })
      }
      const balanceAfter = member.balance - points
      const earnTx = await db
        .prepare("SELECT store_id FROM point_transactions WHERE operation_id = ? AND type = 'earn'")
        .bind(original.operation_id)
        .first<{ store_id: string | null }>()
      const operationId = newId()
      const response = { operationId, replayed: false, reversedPoints: points, balanceAfter }
      await commitMemberChange(db, member, version => [
        db
          .prepare(
            `INSERT INTO api_operations (idempotency_key, operation_id, kind, member_id, request_hash, source, external_ref, amount_yen, points, reverses_key, response_json, created_at)
             VALUES (?, ?, 'reverse', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            input.idempotencyKey,
            operationId,
            member.id,
            requestHash,
            original.source,
            original.external_ref,
            original.amount_yen,
            -points,
            original.idempotency_key,
            JSON.stringify(response),
            nowIso,
          ),
        db
          .prepare(
            `INSERT INTO point_transactions
              (id, operation_id, member_id, store_id, staff_id, type, amount_yen, points, balance_after, rank_id, multiplier_pct, reason, created_at)
              VALUES (?, ?, ?, ?, NULL, 'adjust', NULL, ?, ?, ?, NULL, ?, ?)`,
          )
          .bind(
            newId(),
            operationId,
            member.id,
            earnTx?.store_id ?? null,
            -points,
            balanceAfter,
            member.rankId,
            `${original.source}_reverse:${original.external_ref ?? ''}:${input.reason}`,
            nowIso,
          ),
        db
          .prepare("UPDATE point_transactions SET reversed_by = ? WHERE operation_id = ? AND type = 'earn' AND reversed_by IS NULL")
          .bind(operationId, original.operation_id),
        db
          .prepare('UPDATE members SET balance = ?, purchase_total = MAX(0, purchase_total - ?), version = ?, updated_at = ? WHERE id = ?')
          .bind(balanceAfter, original.amount_yen, version, nowIso, member.id),
        enqueueSyncStatement(db, member.id, 'manual_adjust', nowIso),
        auditStatement(
          db,
          null,
          'points_api.reversed',
          { type: 'member', id: member.id },
          { source: original.source, externalRef: original.external_ref, points: -points, amountYen: original.amount_yen, reason: input.reason, balanceAfter },
          nowIso,
        ),
      ])
      return { ...response, memberId: member.id }
    })
  } catch (err) {
    if (isConstraintError(err, 'api_operations')) {
      const r = (await findReplay<ApiReverseResult>(db, input.idempotencyKey, 'reverse', requestHash)) ?? (await already())
      if (r) return r
    }
    if (isConstraintError(err, 'balance')) {
      throw new AppError(409, 'insufficient_balance', 'ポイントがすでに使われているため、取り消せません。お店で手動で調整してください。')
    }
    throw err
  }
}

/** 結果の確認（タイムアウトしたときなど）。加算のキーでも、取り消しのキーでも引ける。 */
export async function apiOperationStatus(
  db: D1Database,
  key: string,
): Promise<{ status: 'earned' | 'reversed'; earnedPoints: number; operationId: string }> {
  let op = await getOp(db, key)
  if (op?.kind === 'reverse' && op.reverses_key) op = await getOp(db, op.reverses_key)
  if (!op || op.kind !== 'earn') throw operationNotFound()
  const reversed = await db.prepare('SELECT 1 AS r FROM api_operations WHERE reverses_key = ?').bind(op.idempotency_key).first()
  return { status: reversed ? 'reversed' : 'earned', earnedPoints: op.points, operationId: op.operation_id }
}
