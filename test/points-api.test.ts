import { describe, expect, it } from 'vitest'
import { signPointsApiRequest } from '../src/auth/points-api'
import { addDays, lineUserId, memberByUser, outboxRows, setup, visit, type TestCtx } from './helpers'

const SECRET = 'p'.repeat(40)
const ENABLED = { POINTS_API_ENABLED: 'true', POINTS_API_SECRET: SECRET }

async function call(
  t: TestCtx,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  opts: { key?: string | null; secret?: string; tsOffset?: number; tamper?: boolean } = {},
) {
  const raw = body === undefined ? '' : JSON.stringify(body)
  const ts = String(Math.floor(t.clock.now.getTime() / 1000) + (opts.tsOffset ?? 0))
  let sig = await signPointsApiRequest(opts.secret ?? SECRET, ts, method, path, raw)
  if (opts.tamper) sig = sig.slice(0, -2) + (sig.endsWith('AA') ? 'BB' : 'AA')
  const headers: Record<string, string> = { 'X-LMC-Timestamp': ts, 'X-LMC-Signature': sig }
  if (raw) headers['Content-Type'] = 'application/json'
  if (opts.key !== null && method === 'POST') headers['Idempotency-Key'] = opts.key ?? `mo-${Math.random().toString(36).slice(2, 12)}`
  const res = await t.req(path, { method, headers, body: raw || undefined, origin: null })
  return { status: res.status, body: (await res.json()) as any }
}

const earnBody = (userNo: number, amountYen: number, ref = 'order-1') => ({
  lineUserId: lineUserId(userNo),
  storeId: 'store-main',
  amountYen,
  source: 'mobile_order',
  externalRef: ref,
  displayName: `注文者${userNo}`,
})

const earn = (t: TestCtx, userNo: number, amountYen: number, key: string, ref = 'order-1') =>
  call(t, 'POST', '/api/integrations/points/earn', earnBody(userNo, amountYen, ref), { key })

describe('ポイントAPI：認証', () => {
  it('POINTS_API_ENABLED が "true" でなければ 404', async () => {
    const t = await setup({ POINTS_API_SECRET: SECRET })
    expect((await earn(t, 1, 1000, 'key-00000001')).status).toBe(404)
    const t2 = await setup({ POINTS_API_ENABLED: 'false', POINTS_API_SECRET: SECRET })
    expect((await earn(t2, 1, 1000, 'key-00000001')).status).toBe(404)
  })

  it('鍵が未設定・短いときは 401', async () => {
    const t = await setup({ POINTS_API_ENABLED: 'true' })
    expect((await earn(t, 1, 1000, 'key-00000001')).status).toBe(401)
    const t2 = await setup({ POINTS_API_ENABLED: 'true', POINTS_API_SECRET: 'short' })
    const r = await call(t2, 'POST', '/api/integrations/points/earn', earnBody(1, 1000), { secret: 'short' })
    expect(r.status).toBe(401)
  })

  it('署名がちがう・鍵がちがう・時刻が300秒より離れていると 401。理由は返さない', async () => {
    const t = await setup(ENABLED)
    const path = '/api/integrations/points/earn'
    const tampered = await call(t, 'POST', path, earnBody(1, 1000), { tamper: true })
    expect(tampered.status).toBe(401)
    expect(tampered.body.error.code).toBe('unauthorized')
    expect((await call(t, 'POST', path, earnBody(1, 1000), { secret: 'x'.repeat(40) })).status).toBe(401)
    expect((await call(t, 'POST', path, earnBody(1, 1000), { tsOffset: -301 })).status).toBe(401)
    expect((await call(t, 'POST', path, earnBody(1, 1000), { tsOffset: 301 })).status).toBe(401)
    expect((await call(t, 'POST', path, earnBody(1, 1000), { tsOffset: 299 })).status).toBe(200)
    expect(await memberByUser(t, 1)).toMatchObject({ balance: 10 })
  })

  it('署名した本文と送った本文がちがうと 401', async () => {
    const t = await setup(ENABLED)
    const path = '/api/integrations/points/earn'
    const ts = String(Math.floor(t.clock.now.getTime() / 1000))
    const sig = await signPointsApiRequest(SECRET, ts, 'POST', path, JSON.stringify(earnBody(1, 1000)))
    const res = await t.req(path, {
      method: 'POST',
      origin: null,
      headers: { 'X-LMC-Timestamp': ts, 'X-LMC-Signature': sig, 'Idempotency-Key': 'key-00000001', 'Content-Type': 'application/json' },
      body: JSON.stringify(earnBody(1, 999999)),
    })
    expect(res.status).toBe(401)
    expect(await memberByUser(t, 1)).toBeNull()
  })

  it('Idempotency-Key がない・形式がちがうと 400', async () => {
    const t = await setup(ENABLED)
    const path = '/api/integrations/points/earn'
    expect((await call(t, 'POST', path, earnBody(1, 1000), { key: null })).status).toBe(400)
    expect((await call(t, 'POST', path, earnBody(1, 1000), { key: 'short' })).status).toBe(400)
    expect((await call(t, 'POST', path, earnBody(1, 1000), { key: 'has space 123' })).status).toBe(400)
  })
})

describe('ポイントAPI：加算', () => {
  it('会員がいなければ作り、計算はスタッフの会計と同じ。L Harness の送信待ちに積む', async () => {
    const t = await setup(ENABLED)
    const r = await earn(t, 5, 12000, 'mo-earn-0001')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      operationId: expect.any(String),
      replayed: false,
      memberCreated: true,
      amountYen: 12000,
      earnedPoints: 120,
      balanceAfter: 120,
      rankChange: { from: 'ランクなし', to: 'ブロンズ', direction: 'up' },
    })
    const m = await memberByUser(t, 5)
    expect(m).toMatchObject({ display_name: '注文者5', balance: 120, rank_id: 'bronze', visit_count_total: 1, purchase_total: 12000 })
    const tx = await t.db.prepare('SELECT * FROM point_transactions WHERE member_id = ?').bind(m.id).first<any>()
    expect(tx).toMatchObject({ type: 'earn', staff_id: null, store_id: 'store-main', amount_yen: 12000, points: 120, reason: 'mobile_order:order-1' })
    const audit = await t.db.prepare("SELECT * FROM audit_logs WHERE action = 'points_api.earned'").first<any>()
    expect(audit).toMatchObject({ staff_id: null, target_id: m.id })
    const rows = await outboxRows(t, m.id)
    expect(rows.some(r => r.kind === 'sync_member')).toBe(true)
  })

  it('ランク倍率が反映され、既存会員の表示名は変えない', async () => {
    const t = await setup(ENABLED)
    const s = await t.memberSession(6, '佐藤')
    await visit(t, s, 30000) // シルバーへ
    await addDays(t, 1)
    const r = await earn(t, 6, 1000, 'mo-earn-0002')
    expect(r.body).toMatchObject({ memberCreated: false, earnedPoints: 12, balanceAfter: 312, rankChange: null })
    expect(await memberByUser(t, 6)).toMatchObject({ display_name: '佐藤' })
  })

  it('来店は同じ日・同じ店舗で1回だけ数える', async () => {
    const t = await setup(ENABLED)
    await earn(t, 7, 1000, 'mo-earn-0003', 'a')
    await earn(t, 7, 1000, 'mo-earn-0004', 'b')
    expect(await memberByUser(t, 7)).toMatchObject({ visit_count_total: 1, balance: 20 })
  })

  it('同じキーの再送では二重に付かず、最初の結果を返す。中身がちがえば 422', async () => {
    const t = await setup(ENABLED)
    const first = await earn(t, 8, 5000, 'mo-earn-0005')
    const again = await earn(t, 8, 5000, 'mo-earn-0005')
    expect(again.status).toBe(200)
    expect(again.body).toEqual({ ...first.body, replayed: true })
    expect(await memberByUser(t, 8)).toMatchObject({ balance: 50 })
    const changed = await earn(t, 8, 6000, 'mo-earn-0005')
    expect(changed.status).toBe(422)
    expect(changed.body.error.code).toBe('idempotency_key_reused')
    expect(await memberByUser(t, 8)).toMatchObject({ balance: 50 })
  })

  it('店舗がない・停止中なら 404 store_not_found。入力がおかしければ 400', async () => {
    const t = await setup(ENABLED)
    const r = await call(t, 'POST', '/api/integrations/points/earn', { ...earnBody(9, 1000), storeId: 'nope' })
    expect(r.status).toBe(404)
    expect(r.body.error.code).toBe('store_not_found')
    expect(await memberByUser(t, 9)).toBeNull()
    expect((await call(t, 'POST', '/api/integrations/points/earn', { ...earnBody(9, 0) })).status).toBe(400)
    expect((await call(t, 'POST', '/api/integrations/points/earn', { ...earnBody(9, 1000), lineUserId: 'Uxyz' })).status).toBe(400)
  })

  it('会員IDや個人情報は返さない', async () => {
    const t = await setup(ENABLED)
    const r = await earn(t, 10, 1000, 'mo-earn-0006')
    expect(JSON.stringify(r.body)).not.toContain(lineUserId(10))
    expect(r.body).not.toHaveProperty('memberId')
    expect(r.body).not.toHaveProperty('member')
  })
})

describe('ポイントAPI：取り消しと確認', () => {
  it('元の加算分を戻し、2回取り消しても1回分だけ。ランク判定の購入金額からも外れる', async () => {
    const t = await setup(ENABLED)
    await earn(t, 11, 3200, 'mo-earn-0101')
    const path = '/api/integrations/points/reverse'
    const r1 = await call(t, 'POST', path, { originalIdempotencyKey: 'mo-earn-0101', reason: '返金' }, { key: 'mo-rev-0101' })
    expect(r1.status).toBe(200)
    expect(r1.body).toEqual({ operationId: expect.any(String), replayed: false, reversedPoints: 32, balanceAfter: 0 })
    // 別のキーでもう一度 → 最初の取り消し結果
    const r2 = await call(t, 'POST', path, { originalIdempotencyKey: 'mo-earn-0101', reason: '返金' }, { key: 'mo-rev-0102' })
    expect(r2.body).toEqual({ ...r1.body, replayed: true })
    const m = await memberByUser(t, 11)
    expect(m).toMatchObject({ balance: 0, purchase_total: 0, visit_count_total: 1 })
    const adj = await t.db.prepare("SELECT * FROM point_transactions WHERE type = 'adjust'").all<any>()
    expect(adj.results).toHaveLength(1)
    expect(adj.results[0]).toMatchObject({ points: -32, balance_after: 0, reason: 'mobile_order_reverse:order-1:返金' })
    const earnTx = await t.db.prepare("SELECT reversed_by FROM point_transactions WHERE type = 'earn'").first<any>()
    expect(earnTx.reversed_by).toBe(r1.body.operationId)

    const st = await call(t, 'GET', '/api/integrations/points/operations/mo-earn-0101')
    expect(st.body).toEqual({ status: 'reversed', earnedPoints: 32, operationId: expect.any(String) })
  })

  it('ポイントをもう使っていたら 409 insufficient_balance で、何も変わらない', async () => {
    const t = await setup(ENABLED)
    const s = await t.memberSession(12)
    await earn(t, 12, 5000, 'mo-earn-0201') // 50pt
    await visit(t, s, 0, 40) // 40pt 使う
    const r = await call(t, 'POST', '/api/integrations/points/reverse', { originalIdempotencyKey: 'mo-earn-0201', reason: '返金' }, { key: 'mo-rev-0201' })
    expect(r.status).toBe(409)
    expect(r.body.error).toMatchObject({ code: 'insufficient_balance', balance: 10, required: 50 })
    expect(await memberByUser(t, 12)).toMatchObject({ balance: 10, purchase_total: 5000 })
    expect((await call(t, 'GET', '/api/integrations/points/operations/mo-earn-0201')).body.status).toBe('earned')
  })

  it('元の加算がなければ 404 operation_not_found', async () => {
    const t = await setup(ENABLED)
    const r = await call(t, 'POST', '/api/integrations/points/reverse', { originalIdempotencyKey: 'mo-earn-none', reason: 'x' })
    expect(r.status).toBe(404)
    expect(r.body.error.code).toBe('operation_not_found')
    const g = await call(t, 'GET', '/api/integrations/points/operations/mo-earn-none')
    expect(g.status).toBe(404)
    expect(g.body.error.code).toBe('operation_not_found')
  })

  it('確認：付いていれば earned', async () => {
    const t = await setup(ENABLED)
    const e = await earn(t, 13, 2000, 'mo-earn-0301')
    const g = await call(t, 'GET', '/api/integrations/points/operations/mo-earn-0301')
    expect(g.body).toEqual({ status: 'earned', earnedPoints: 20, operationId: e.body.operationId })
  })
})
