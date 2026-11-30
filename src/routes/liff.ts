import { Hono } from 'hono'
import { afterResponse, type HonoEnv } from '../context'
import { issueMemberSession, isLocalRequest } from '../auth/liff'
import { requireMemberSession } from '../auth/middleware'
import { requireSecret } from '../env'
import { ensureMember, memberCardView, requireMember } from '../domain/members'
import { issueQrToken } from '../domain/qr'
import { processOutbox } from '../harness/dispatcher'
import { asObject, reqStr } from '../lib/validate'
import { getAsset, getPublicDesign } from '../domain/design'
import { notFound } from '../lib/errors'

export const liffRoutes = new Hono<HonoEnv>()

/** LIFF画面が使う公開設定（秘密の値は含めない） */
liffRoutes.get('/liff/config', c =>
  c.json({
    liffId: c.env.LIFF_ID || null,
    devLogin: c.env.DEV_FAKE_LIFF === 'true' && isLocalRequest(c.req.url),
  }),
)

/** 会員カードの見た目（お店の名前・ロゴ・色・ランクごとのカード・特典）。公開してよい情報だけ。 */
liffRoutes.get('/liff/design', async c => {
  c.header('Cache-Control', 'no-cache')
  return c.json(await getPublicDesign(c.env.DB))
})

/** デザイン用の画像。中身が変わるときはIDが変わるので長くキャッシュする。 */
liffRoutes.get('/assets/:id', async c => {
  const id = c.req.param('id')
  if (!/^[0-9a-zA-Z-]{8,64}$/.test(id)) throw notFound()
  const asset = await getAsset(c.env.DB, id)
  if (!asset) throw notFound()
  return new Response(asset.data, {
    headers: {
      'Content-Type': asset.contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    },
  })
})

/** LIFFのIDトークンをサーバーで検証し、会員セッションを発行。初回は会員を自動登録。 */
liffRoutes.post('/liff/session', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const idToken = reqStr(body.idToken, 'idToken', { max: 4096 })
  const deps = c.get('deps')
  const identity = await deps.verifyLiffIdToken(c.env, idToken, c.req.url)
  const now = deps.now()
  const { member, created } = await ensureMember(c.env.DB, identity.lineUserId, identity.displayName, now)
  if (created) afterResponse(c, () => processOutbox(c.env, deps.harness(c.env), deps.now(), { memberId: member.id }))
  const session = await issueMemberSession(requireSecret(c.env, 'SESSION_SECRET'), member.id, now)
  return c.json({ sessionToken: session.token, expiresAt: session.expiresAt, created })
})

liffRoutes.get('/me', requireMemberSession, async c => {
  const now = c.get('deps').now()
  const member = await requireMember(c.env.DB, c.get('memberId'))
  return c.json({ member: await memberCardView(c.env.DB, member, now) })
})

/** 表示用のQRトークン（署名付き・有効期限つき・使い捨て） */
liffRoutes.post('/me/qr', requireMemberSession, async c => {
  const now = c.get('deps').now()
  const member = await requireMember(c.env.DB, c.get('memberId'))
  const ttl = Math.min(Math.max(Number(c.env.QR_TTL_SECONDS ?? 300) || 300, 30), 900)
  const qr = await issueQrToken(requireSecret(c.env, 'QR_SIGNING_SECRET'), member.id, ttl, now)
  return c.json({ token: qr.token, expiresAt: qr.expiresAt, ttlSeconds: ttl })
})

/** 自分のポイント履歴（直近30件） */
liffRoutes.get('/me/history', requireMemberSession, async c => {
  const { results } = await c.env.DB.prepare(
    `SELECT t.created_at AS createdAt, t.type, t.amount_yen AS amountYen, t.points, t.balance_after AS balanceAfter, s.name AS storeName
     FROM point_transactions t LEFT JOIN stores s ON s.id = t.store_id
     WHERE t.member_id = ? ORDER BY t.created_at DESC, t.rowid DESC LIMIT 30`,
  )
    .bind(c.get('memberId'))
    .all()
  return c.json({ items: results })
})
