import type { MiddlewareHandler } from 'hono'
import type { HonoEnv } from '../context'
import { base64url, hmacSha256, sha256Hex, timingSafeEqualStr } from '../lib/crypto'
import { AppError, unauthorized } from '../lib/errors'

/** 時刻のずれの許容（秒） */
export const POINTS_API_CLOCK_SKEW_SECONDS = 300
const MAX_BODY_BYTES = 16 * 1024

/** 署名対象: v1\n{timestamp}\n{METHOD}\n{path}\n{sha256hex(本文)} */
export async function signPointsApiRequest(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: string,
): Promise<string> {
  const payload = `v1\n${timestamp}\n${method.toUpperCase()}\n${path}\n${await sha256Hex(body)}`
  return `v1=${base64url(await hmacSha256(secret, payload))}`
}

/**
 * サーバー同士で呼ぶポイントAPIの認証。
 * - POINTS_API_ENABLED が "true" でなければ 404（APIがあること自体を見せない）
 * - HMAC-SHA256 の署名と時刻（±300秒）を確かめる。失敗の理由は返さず一律 401
 * - Cookie のセッションは使わない
 */
export const requirePointsApiSignature: MiddlewareHandler<HonoEnv> = async (c, next) => {
  if (c.env.POINTS_API_ENABLED !== 'true') {
    return c.json({ error: { code: 'not_found', message: 'Not Found' } }, 404)
  }
  const secret = c.env.POINTS_API_SECRET
  const ts = c.req.header('X-LMC-Timestamp') ?? ''
  const sig = c.req.header('X-LMC-Signature') ?? ''
  const raw = await c.req.text()
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) throw new AppError(413, 'too_large', '本文が大きすぎます。')

  const nowSec = Math.floor(c.get('deps').now().getTime() / 1000)
  const tsNum = /^\d{1,12}$/.test(ts) ? Number(ts) : NaN
  let ok = !!secret && secret.length >= 32 && Number.isFinite(tsNum) && Math.abs(nowSec - tsNum) <= POINTS_API_CLOCK_SKEW_SECONDS
  // 鍵がない・時刻がずれているときも、同じくらいの時間をかけて比べる
  const expected = await signPointsApiRequest(secret || 'x'.repeat(32), ts, c.req.method, c.req.path, raw)
  ok = timingSafeEqualStr(expected, sig) && ok
  if (!ok) throw unauthorized('認証できませんでした。')

  c.set('rawBody', raw)
  await next()
}
