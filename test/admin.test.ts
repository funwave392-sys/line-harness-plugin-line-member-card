import { describe, expect, it } from 'vitest'
import { csvCell } from '../src/routes/admin'
import { memberByUser, setup, visit } from './helpers'

describe('管理画面: 会員', () => {
  it('検索・絞り込み・詳細表示', async () => {
    const t = await setup()
    const a = await t.memberSession(1, '山田花子')
    const b = await t.memberSession(2, '鈴木一郎')
    await visit(t, a, 30000) // シルバー
    await visit(t, b, 500)

    const all = (await (await t.req('/api/admin/members', { cookie: t.ownerCookie })).json()) as any
    expect(all.total).toBe(2)
    const byName = (await (await t.req(`/api/admin/members?q=${encodeURIComponent('山田')}`, { cookie: t.ownerCookie })).json()) as any
    expect(byName.items.map((m: any) => m.displayName)).toEqual(['山田花子'])
    const byRank = (await (await t.req('/api/admin/members?rankId=silver', { cookie: t.ownerCookie })).json()) as any
    expect(byRank.items).toHaveLength(1)
    const byStore = (await (await t.req('/api/admin/members?storeId=store-main&lastVisitFrom=2026-11-16&lastVisitTo=2026-11-16', { cookie: t.ownerCookie })).json()) as any
    expect(byStore.total).toBe(2)
    const none = (await (await t.req('/api/admin/members?lastVisitFrom=2026-12-01', { cookie: t.ownerCookie })).json()) as any
    expect(none.total).toBe(0)

    const id = byName.items[0].id
    const detail = (await (await t.req(`/api/admin/members/${id}`, { cookie: t.ownerCookie })).json()) as any
    expect(detail.member).toMatchObject({ balance: 300, visitCountTotal: 1, purchaseTotal: 30000 })
    expect(detail.member.rank.id).toBe('silver')
    expect(detail.transactions[0]).toMatchObject({ type: 'earn', staffLoginId: 'staff1' })
    expect(detail.rankChanges).toHaveLength(1)
    expect(detail.harnessJobs.length).toBeGreaterThan(0)
    expect(detail.member.harness.status).toBeDefined()
  })

  it('手動調整: 理由必須、履歴に「手動調整」と操作者、操作ログに残る。残高はマイナスにならない', async () => {
    const t = await setup()
    const s = await t.memberSession(3)
    await visit(t, s, 1000) // 10pt
    const m = await memberByUser(t, 3)

    const noReason = await t.req(`/api/admin/members/${m.id}/adjust`, { method: 'POST', cookie: t.ownerCookie, json: { points: 50 } })
    expect(noReason.status).toBe(400)

    const ok = await t.req(`/api/admin/members/${m.id}/adjust`, { method: 'POST', cookie: t.ownerCookie, json: { points: 50, reason: '来店時の付け忘れ' } })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as any).balanceAfter).toBe(60)

    const tooMuch = await t.req(`/api/admin/members/${m.id}/adjust`, { method: 'POST', cookie: t.ownerCookie, json: { points: -61, reason: '誤付与の取り消し' } })
    expect(tooMuch.status).toBe(400)
    expect((await memberByUser(t, 3)).balance).toBe(60)

    const tx = await t.db.prepare("SELECT * FROM point_transactions WHERE type = 'adjust'").first<any>()
    expect(tx).toMatchObject({ points: 50, reason: '来店時の付け忘れ', staff_id: t.ownerId, balance_after: 60 })
    const log = await t.db.prepare("SELECT * FROM audit_logs WHERE action = 'member.points_adjusted'").first<any>()
    expect(log.staff_login_id).toBe('owner')
    expect(JSON.parse(log.detail)).toMatchObject({ points: 50, reason: '来店時の付け忘れ' })
  })

  it('CSV出力: BOM付きUTF-8、数式として実行されない、操作ログに残る', async () => {
    const t = await setup()
    await t.memberSession(4, '=HYPERLINK("http://evil")')
    const r = await t.req('/api/admin/members.csv', { cookie: t.ownerCookie })
    expect(r.status).toBe(200)
    expect(r.headers.get('Content-Type')).toContain('text/csv')
    const buf = new Uint8Array(await r.arrayBuffer())
    expect([...buf.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const text = new TextDecoder().decode(buf)
    expect(text).toContain('会員ID,表示名,ランク')
    expect(text).toContain(`"'=HYPERLINK(""http://evil"")"`)
    expect((await t.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'members.csv_exported'").first<any>()).n).toBe(1)
  })

  it('csvCell', () => {
    expect(csvCell('+81')).toBe("'+81")
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell(null)).toBe('')
    expect(csvCell(120)).toBe('120')
  })

  it('ダッシュボードの集計', async () => {
    const t = await setup()
    const s = await t.memberSession(5)
    await visit(t, s, 30000)
    await visit(t, s, 0, 100)
    const d = (await (await t.req('/api/admin/dashboard', { cookie: t.ownerCookie })).json()) as any
    expect(d).toMatchObject({
      members: 1,
      newMembersThisMonth: 1,
      pointsEarnedThisMonth: 300,
      pointsRedeemedThisMonth: 100,
      visitsThisMonth: 1,
      salesThisMonth: 30000,
    })
    expect(d.rankDistribution.find((r: any) => r.id === 'silver').members).toBe(1)
  })
})

describe('管理画面: 設定・スタッフ・店舗', () => {
  it('ランク設定（名前・条件・倍率・タグID）を変更でき、変更は操作ログに残る', async () => {
    const t = await setup()
    const ranks = ((await (await t.req('/api/admin/ranks', { cookie: t.ownerCookie })).json()) as any).ranks
    const gold = ranks.find((r: any) => r.id === 'gold')
    Object.assign(gold, { name: 'プラチナ', minVisits: 20, multiplierPct: 200, harnessTagId: 'tag-xyz' })
    const r = await t.req('/api/admin/ranks', { method: 'PUT', cookie: t.ownerCookie, json: { ranks, combination: 'and' } })
    expect(r.status).toBe(200)
    const body = (await r.json()) as any
    expect(body.combination).toBe('and')
    expect(body.ranks.find((x: any) => x.id === 'gold')).toMatchObject({ name: 'プラチナ', minVisits: 20, multiplierPct: 200, harnessTagId: 'tag-xyz' })
    const log = await t.db.prepare("SELECT * FROM audit_logs WHERE action = 'ranks.updated'").first<any>()
    expect(log.staff_login_id).toBe('owner')
  })

  it('ポイント設定を変えると次の会計から反映', async () => {
    const t = await setup()
    await t.req('/api/admin/settings', { method: 'PUT', cookie: t.ownerCookie, json: { yenPerPoint: 200 } })
    const s = await t.memberSession(6)
    const r = await visit(t, s, 1000)
    expect(r.body.earnedPoints).toBe(5)
  })

  it('スタッフを追加すると、そのスタッフでログインして操作できる。重複ログインIDはエラー', async () => {
    const t = await setup()
    const add = await t.req('/api/admin/staff', {
      method: 'POST',
      cookie: t.ownerCookie,
      json: { loginId: 'tanaka', displayName: '田中', password: 'tanaka-pass-0001', role: 'staff', storeIds: ['store-main'] },
    })
    expect(add.status).toBe(201)
    const cookie = await t.login('tanaka', 'tanaka-pass-0001')
    const ctx = (await (await t.req('/api/staff/context', { cookie })).json()) as any
    expect(ctx.stores.map((s: any) => s.id)).toEqual(['store-main'])
    expect((await t.req('/api/admin/dashboard', { cookie })).status).toBe(403)

    const dup = await t.req('/api/admin/staff', {
      method: 'POST',
      cookie: t.ownerCookie,
      json: { loginId: 'tanaka', displayName: '田中2', password: 'tanaka-pass-0002', role: 'staff' },
    })
    expect(dup.status).toBe(409)
    const weak = await t.req('/api/admin/staff', {
      method: 'POST',
      cookie: t.ownerCookie,
      json: { loginId: 'weak', displayName: 'x', password: 'short', role: 'staff' },
    })
    expect(weak.status).toBe(400)
    expect((await t.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'staff.created'").first<any>()).n).toBe(1)
  })

  it('店舗の追加と停止。停止した店舗では操作できない', async () => {
    const t = await setup()
    const add = await t.req('/api/admin/stores', { method: 'POST', cookie: t.ownerCookie, json: { name: '駅前店' } })
    const { id } = (await add.json()) as any
    await t.req(`/api/admin/stores/${id}`, { method: 'PATCH', cookie: t.ownerCookie, json: { isActive: false } })
    const s = await t.memberSession(7)
    const qr = await t.issueQr(s)
    const r = await t.req('/api/staff/transactions', {
      method: 'POST',
      cookie: t.ownerCookie,
      headers: { 'Idempotency-Key': 'store-test-0001' },
      json: { qrToken: qr, storeId: id, amountYen: 1000 },
    })
    expect(r.status).toBe(403)
  })
})
