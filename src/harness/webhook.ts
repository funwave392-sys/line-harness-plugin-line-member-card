/**
 * L Harnessの「送信Webhook」の受け取り口（初期値はオフ: HARNESS_WEBHOOK_ENABLED="false"）。
 * 本体の仕様（apps/worker/src/services/event-bus.ts）:
 *   本文 {"event": "...", "timestamp": "YYYY-MM-DDTHH:mm:ss.sss+09:00", "data": {...}}
 *   署名 X-Webhook-Signature = HMAC-SHA256(シークレット, 本文) の16進数
 *   X-Webhook-Event-Id は付く場合だけ
 * 使い道: friend_add を受けたら、まだ友だちとしてつながっていない会員をつなぎ直し、
 *         メタデータとランクタグを送り直す。
 */
import type { AppEnv } from '../env'
import { getMemberByLineUserId } from '../domain/members'
import { hmacSha256, hex, sha256Hex, timingSafeEqualStr } from '../lib/crypto'
import { AppError, isConstraintError } from '../lib/errors'
import type { HarnessPort } from './client'
import { enqueueSyncStatement } from './outbox'

const MAX_AGE_MS = 15 * 60_000

export interface WebhookOutcome {
  handled: boolean
  duplicate?: boolean
  memberId?: string
  reason?: string
}

export async function handleHarnessWebhook(
  env: AppEnv,
  port: HarnessPort | null,
  rawBody: string,
  headers: Headers,
  now: Date,
): Promise<WebhookOutcome> {
  const secret = env.HARNESS_WEBHOOK_SECRET
  if (!secret || secret.length < 32) throw new AppError(503, 'webhook_not_configured', 'Webhookのシークレットが未設定です。')
  const given = (headers.get('X-Webhook-Signature') ?? '').toLowerCase()
  const expected = hex(await hmacSha256(secret, rawBody))
  if (!given || !timingSafeEqualStr(given, expected)) throw new AppError(401, 'invalid_signature', '署名が正しくありません。')

  let body: { event?: string; timestamp?: string; data?: { friendId?: string } }
  try {
    body = JSON.parse(rawBody)
  } catch {
    throw new AppError(400, 'invalid_json', '本文がJSONではありません。')
  }
  // 署名に時刻が含まれないため、古すぎる通知は受け付けない（再送攻撃の対策）
  const ts = body.timestamp ? Date.parse(body.timestamp) : NaN
  if (Number.isFinite(ts) && Math.abs(now.getTime() - ts) > MAX_AGE_MS) {
    throw new AppError(400, 'stale_event', '古い通知です。')
  }

  const eventKey = headers.get('X-Webhook-Event-Id') ?? `sha256:${await sha256Hex(rawBody)}`
  try {
    await env.DB.prepare('INSERT INTO webhook_events (event_key, received_at) VALUES (?, ?)').bind(eventKey, now.toISOString()).run()
  } catch (err) {
    if (isConstraintError(err)) return { handled: false, duplicate: true }
    throw err
  }

  if (body.event !== 'friend_add') return { handled: false, reason: 'ignored_event' }
  const friendId = body.data?.friendId
  if (!friendId) return { handled: false, reason: 'no_friend_id' }
  if (!port) return { handled: false, reason: 'harness_not_configured' }

  // 本文には LINEユーザーID が入らないので、本体から友だちを読む
  const friend = await port.getFriend(friendId)
  if (!friend) return { handled: false, reason: 'friend_not_found' }
  if (friend.lineAccountId !== env.LINE_ACCOUNT_ID) return { handled: false, reason: 'other_account' }
  const member = await getMemberByLineUserId(env.DB, friend.lineUserId)
  if (!member) return { handled: false, reason: 'not_a_member' }

  const nowIso = now.toISOString()
  await env.DB.batch([
    env.DB
      .prepare("UPDATE members SET harness_friend_id = ?, harness_status = 'linked', harness_checked_at = ? WHERE id = ?")
      .bind(friend.id, nowIso, member.id),
    enqueueSyncStatement(env.DB, member.id, 'webhook_friend_add', nowIso),
  ])
  return { handled: true, memberId: member.id }
}
