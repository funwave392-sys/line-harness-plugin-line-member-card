import { Hono } from 'hono'
import { afterResponse, type AppContext, type HonoEnv } from '../context'
import { requirePointsApiSignature } from '../auth/points-api'
import { MAX_AMOUNT_YEN } from '../domain/points'
import { apiEarn, apiOperationStatus, apiReverse } from '../domain/points-api'
import { processOutbox } from '../harness/dispatcher'
import { badRequest } from '../lib/errors'
import { asObject, int, reqStr, str } from '../lib/validate'

/**
 * サーバー同士で呼ぶポイントAPI（モバイルオーダーなど）。
 * POINTS_API_ENABLED="true" のときだけ動き、HMAC 署名で認証する。Cookie のセッションは使わない。
 */
export const integrationRoutes = new Hono<HonoEnv>()

integrationRoutes.use('*', requirePointsApiSignature)

const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/
const LINE_USER_ID = /^U[0-9a-f]{32}$/
const SOURCE = /^[a-z][a-z0-9_]{0,31}$/
const NO_CONTROL = /^[^\x00-\x1f\x7f]+$/

function idempotencyKey(c: AppContext): string {
  const key = c.req.header('Idempotency-Key') ?? ''
  if (!KEY_PATTERN.test(key)) throw badRequest('idempotency_key_required', 'Idempotency-Key（8〜100文字、英数字と ._:-）が必要です。')
  return key
}

function jsonBody(c: AppContext): Record<string, unknown> {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(c.get('rawBody'))
  } catch {
    // 下で invalid_body にする
  }
  return asObject(parsed)
}

function syncLater(c: AppContext, memberId: string | undefined) {
  if (!memberId) return
  const deps = c.get('deps')
  afterResponse(c, () => processOutbox(c.env, deps.harness(c.env), deps.now(), { memberId }))
}

/** 加算。本文: { lineUserId, storeId, amountYen, source, externalRef, displayName? } */
integrationRoutes.post('/points/earn', async c => {
  const key = idempotencyKey(c)
  const body = jsonBody(c)
  const { memberId, ...result } = await apiEarn(
    c.env.DB,
    {
      idempotencyKey: key,
      lineUserId: reqStr(body.lineUserId, 'lineUserId', { pattern: LINE_USER_ID }),
      storeId: reqStr(body.storeId, 'storeId', { max: 64 }),
      amountYen: int(body.amountYen, 'amountYen', { min: 1, max: MAX_AMOUNT_YEN }) as number,
      source: reqStr(body.source, 'source', { pattern: SOURCE }),
      externalRef: reqStr(body.externalRef, 'externalRef', { max: 64, pattern: NO_CONTROL }),
      displayName: str(body.displayName, 'displayName', { max: 100, optional: true, pattern: NO_CONTROL }) ?? null,
    },
    c.get('deps').now(),
  )
  if (!result.replayed) syncLater(c, memberId)
  return c.json(result)
})

/** 取り消し（返金など）。本文: { originalIdempotencyKey, reason } */
integrationRoutes.post('/points/reverse', async c => {
  const key = idempotencyKey(c)
  const body = jsonBody(c)
  const { memberId, ...result } = await apiReverse(
    c.env.DB,
    {
      idempotencyKey: key,
      originalIdempotencyKey: reqStr(body.originalIdempotencyKey, 'originalIdempotencyKey', { pattern: KEY_PATTERN }),
      reason: reqStr(body.reason, 'reason', { max: 200, pattern: NO_CONTROL }),
    },
    c.get('deps').now(),
  )
  if (!result.replayed) syncLater(c, memberId)
  return c.json(result)
})

/** 結果の確認 */
integrationRoutes.get('/points/operations/:key', async c => {
  const key = c.req.param('key')
  if (!KEY_PATTERN.test(key)) throw badRequest('invalid_key', '冪等キーの形式が正しくありません。')
  return c.json(await apiOperationStatus(c.env.DB, key))
})
