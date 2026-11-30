import { Hono } from 'hono'
import { afterResponse, type HonoEnv } from '../context'
import { requireStaff, sameOrigin } from '../auth/middleware'
import { requireSecret } from '../env'
import { memberCardView, requireMember } from '../domain/members'
import { MAX_AMOUNT_YEN, performStaffOperation, calcEarnPoints } from '../domain/points'
import { verifyQrToken } from '../domain/qr'
import { listRanks } from '../domain/ranks'
import { getSettings } from '../domain/settings'
import { processOutbox } from '../harness/dispatcher'
import { badRequest, conflict } from '../lib/errors'
import { asObject, int, reqStr } from '../lib/validate'

export const staffRoutes = new Hono<HonoEnv>()

staffRoutes.use('*', sameOrigin, requireStaff)

/** スタッフ画面の初期情報: 自分が操作できる店舗 */
staffRoutes.get('/context', async c => {
  const actor = c.get('actor')
  const db = c.env.DB
  const { results } =
    actor.role === 'owner'
      ? await db.prepare('SELECT id, name FROM stores WHERE is_active = 1 ORDER BY created_at').all()
      : await db
          .prepare(
            'SELECT s.id, s.name FROM stores s JOIN staff_stores ss ON ss.store_id = s.id WHERE ss.staff_id = ? AND s.is_active = 1 ORDER BY s.created_at',
          )
          .bind(actor.id)
          .all()
  const settings = await getSettings(db)
  return c.json({ staff: actor, stores: results, yenPerPoint: settings.yenPerPoint, redeemMaxPerTx: settings.redeemMaxPerTx })
})

/** QRを読み取った直後の確認表示（QRは使用済みにしない） */
staffRoutes.post('/scan', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const now = c.get('deps').now()
  const claims = await verifyQrToken(requireSecret(c.env, 'QR_SIGNING_SECRET'), body.qrToken, now)
  const used = await c.env.DB.prepare('SELECT 1 AS u FROM used_qr_tokens WHERE jti = ?').bind(claims.jti).first()
  if (used) throw conflict('qr_used', 'このQRコードは使用済みです。お客さまの画面で新しいQRを表示してもらってください。')
  const member = await requireMember(c.env.DB, claims.memberId)
  const [ranks, settings] = await Promise.all([listRanks(c.env.DB), getSettings(c.env.DB)])
  const rank = ranks.find(r => r.id === member.rankId) ?? ranks[0]
  return c.json({
    member: await memberCardView(c.env.DB, member, now, { ranks, settings }),
    qrExpiresAt: new Date(claims.exp * 1000).toISOString(),
    multiplierPct: rank.multiplierPct,
    yenPerPoint: settings.yenPerPoint,
    redeemMaxPerTx: settings.redeemMaxPerTx,
    // 画面での目安表示用（実際の計算はサーバーで行う）
    example: { amountYen: 1000, points: calcEarnPoints(1000, settings.yenPerPoint, rank.multiplierPct) },
  })
})

/**
 * ポイントの加算・利用。Idempotency-Key ヘッダー必須（同じキーの再送は最初の結果を返す）。
 * 本文: { qrToken, storeId, amountYen, redeemPoints }
 */
staffRoutes.post('/transactions', async c => {
  const key = c.req.header('Idempotency-Key')
  if (!key || key.length < 8 || key.length > 100) throw badRequest('idempotency_key_required', '操作キーがありません。画面を読み込み直してください。')
  const body = asObject(await c.req.json().catch(() => null))
  const input = {
    qrToken: reqStr(body.qrToken, 'QRコード', { max: 300 }),
    storeId: reqStr(body.storeId, '店舗', { max: 64 }),
    amountYen: int(body.amountYen, '会計金額', { min: 0, max: MAX_AMOUNT_YEN, optional: true }) ?? 0,
    redeemPoints: int(body.redeemPoints, '利用ポイント', { min: 0, max: 10_000_000, optional: true }) ?? 0,
    idempotencyKey: key,
  }
  const deps = c.get('deps')
  const result = await performStaffOperation(
    c.env.DB,
    requireSecret(c.env, 'QR_SIGNING_SECRET'),
    c.get('actor'),
    input,
    deps.now(),
  )
  // L Harnessへの送信はレスポンスの後。失敗しても操作は成功のまま（送信待ちに残り、自動で再送）。
  afterResponse(c, () => processOutbox(c.env, deps.harness(c.env), deps.now(), { memberId: result.member.id }))
  return c.json(result)
})
