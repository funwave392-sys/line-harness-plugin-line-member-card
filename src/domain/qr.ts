import { base64url, base64urlDecode, hmacSha256, randomToken, timingSafeEqual } from '../lib/crypto'
import { badRequest } from '../lib/errors'

/**
 * QRトークン: v1.<memberId>.<jti>.<exp(秒)>.<署名>
 * LINEのユーザーIDは入れない。署名は QR_SIGNING_SECRET の HMAC-SHA256。
 * 使い捨ては used_qr_tokens の jti 主キーで担保する。
 */
export interface QrClaims {
  memberId: string
  jti: string
  exp: number
}

const PREFIX = 'v1'

export async function issueQrToken(secret: string, memberId: string, ttlSeconds: number, now: Date) {
  const exp = Math.floor(now.getTime() / 1000) + ttlSeconds
  const jti = randomToken(16)
  const body = `${PREFIX}.${memberId}.${jti}.${exp}`
  const sig = base64url(await hmacSha256(secret, `qr:${body}`))
  return { token: `${body}.${sig}`, expiresAt: new Date(exp * 1000).toISOString(), jti }
}

export async function verifyQrToken(secret: string, token: unknown, now: Date): Promise<QrClaims> {
  if (typeof token !== 'string' || token.length > 300) throw badRequest('qr_invalid', 'QRコードを読み取れませんでした。')
  const parts = token.trim().split('.')
  if (parts.length !== 5 || parts[0] !== PREFIX) throw badRequest('qr_invalid', 'この会員カードのQRコードではありません。')
  const [, memberId, jti, expStr, sig] = parts
  const body = `${PREFIX}.${memberId}.${jti}.${expStr}`
  const expected = await hmacSha256(secret, `qr:${body}`)
  let given: Uint8Array
  try {
    given = base64urlDecode(sig)
  } catch {
    throw badRequest('qr_invalid', 'QRコードが正しくありません。')
  }
  if (!timingSafeEqual(expected, given)) throw badRequest('qr_invalid', 'QRコードが正しくありません。')
  const exp = Number(expStr)
  if (!Number.isInteger(exp)) throw badRequest('qr_invalid', 'QRコードが正しくありません。')
  if (exp * 1000 <= now.getTime()) {
    throw badRequest('qr_expired', 'QRコードの有効期限が切れています。お客さまの画面で新しいQRを表示してもらってください。')
  }
  return { memberId, jti, exp }
}
