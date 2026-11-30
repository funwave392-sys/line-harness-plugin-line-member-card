import { describe, expect, it } from 'vitest'
import { calcEarnPoints } from '../src/domain/points'
import { addDays, memberByUser, setClock, setup, transact, visit } from './helpers'

describe('ポイント計算', () => {
  it('100円で1ポイント、1ポイント未満は切り捨て、倍率は%で計算', () => {
    expect(calcEarnPoints(1999, 100, 100)).toBe(19)
    expect(calcEarnPoints(1000, 100, 120)).toBe(12)
    expect(calcEarnPoints(1050, 100, 150)).toBe(15) // 15.75 → 15
    expect(calcEarnPoints(99, 100, 100)).toBe(0)
    expect(calcEarnPoints(0, 100, 150)).toBe(0)
  })
})

describe('QR表示 → 読み取り → 加算 → 来店・購入金額 → ランク → 履歴', () => {
  it('一連の流れが動く', async () => {
    const t = await setup()
    const session = await t.memberSession(1, '山田')

    const me0 = (await (await t.req('/api/me', { bearer: session })).json()) as any
    expect(me0.member.balance).toBe(0)
    expect(me0.member.rank.id).toBe('none')
    expect(me0.member.nextRank).toMatchObject({ name: 'ブロンズ', remainingVisits: 3, remainingPurchase: 10000 })

    // スタッフがQRを読み取る（確認表示。QRはまだ使用済みにならない）
    const qr = await t.issueQr(session)
    const scan = await t.req('/api/staff/scan', { method: 'POST', cookie: t.staffCookie, json: { qrToken: qr } })
    expect(scan.status).toBe(200)
    expect(((await scan.json()) as any).member.displayName).toBe('山田')

    // 会計 12,000円 → ランクなし(1倍)で 120pt、購入金額1万円以上でブロンズに昇格
    const res = await transact(t, qr, { amountYen: 12000 })
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body).toMatchObject({ earnedPoints: 120, balanceAfter: 120, newVisit: true })
    expect(body.rankChange).toEqual({ from: 'ランクなし', to: 'ブロンズ', direction: 'up' })
    expect(body.member.rank.id).toBe('bronze')
    expect(body.member.visitCountTotal).toBe(1)
    expect(body.member.purchaseTotal).toBe(12000)

    // 履歴に残る
    const hist = (await (await t.req('/api/me/history', { bearer: session })).json()) as any
    expect(hist.items).toHaveLength(1)
    expect(hist.items[0]).toMatchObject({ type: 'earn', amountYen: 12000, points: 120, balanceAfter: 120, storeName: '本店' })
    const rc = await t.db.prepare('SELECT * FROM rank_changes').all<any>()
    expect(rc.results).toHaveLength(1)
    expect(rc.results[0]).toMatchObject({ from_rank_id: 'none', to_rank_id: 'bronze', direction: 'up', reason: 'transaction' })
    const tx = await t.db.prepare('SELECT * FROM point_transactions').first<any>()
    expect(tx).toMatchObject({ staff_id: t.staffId, store_id: 'store-main', amount_yen: 12000, points: 120, multiplier_pct: 100 })
  })

  it('倍率は会計前のランクで計算する（昇格したお会計は旧ランクの倍率）', async () => {
    const t = await setup()
    const s = await t.memberSession(2)
    // 3万円でシルバーへ（会計前はランクなし → 1倍）
    const a = await visit(t, s, 30000)
    expect(a.body).toMatchObject({ earnedPoints: 300 })
    expect(a.body.member.rank.id).toBe('silver')
    await addDays(t, 1)
    // 次の会計からシルバー 1.2倍
    const b = await visit(t, s, 1000)
    expect(b.body.earnedPoints).toBe(12)
  })
})

describe('ポイントの利用（減算）', () => {
  it('残高の範囲で利用でき、残高不足はエラーで何も変わらない', async () => {
    const t = await setup()
    const s = await t.memberSession(3)
    await visit(t, s, 5000) // 50pt
    const ok = await visit(t, s, 0, 30)
    expect(ok.res.status).toBe(200)
    expect(ok.body).toMatchObject({ redeemedPoints: 30, balanceAfter: 20 })

    const ng = await visit(t, s, 0, 21)
    expect(ng.res.status).toBe(400)
    expect(ng.body.error.code).toBe('insufficient_balance')
    const m = await memberByUser(t, 3)
    expect(m.balance).toBe(20)
    const n = await t.db.prepare("SELECT COUNT(*) AS n FROM point_transactions WHERE type = 'redeem'").first<any>()
    expect(n.n).toBe(1)
  })

  it('利用と加算を同じQRで1回に処理できる（利用 → 加算の順）', async () => {
    const t = await setup()
    const s = await t.memberSession(4)
    await visit(t, s, 10000) // 100pt, ブロンズ
    await addDays(t, 1)
    const r = await visit(t, s, 2000, 100)
    expect(r.body).toMatchObject({ redeemedPoints: 100, earnedPoints: 20, balanceAfter: 20 })
  })

  it('1回の利用上限（10万ポイント）を超えるとエラー', async () => {
    const t = await setup()
    const s = await t.memberSession(5)
    const m = await memberByUser(t, 5)
    await t.db.prepare('UPDATE members SET balance = 200000 WHERE id = ?').bind(m.id).run()
    const r = await visit(t, s, 0, 100001)
    expect(r.res.status).toBe(400)
    expect(r.body.error.code).toBe('redeem_over_limit')
  })

  it('会計金額も利用ポイントも0ならエラー', async () => {
    const t = await setup()
    const s = await t.memberSession(6)
    const r = await visit(t, s, 0, 0)
    expect(r.res.status).toBe(400)
  })
})

describe('二重処理の防止', () => {
  it('同じQRは2回使えない', async () => {
    const t = await setup()
    const s = await t.memberSession(10)
    const qr = await t.issueQr(s)
    expect((await transact(t, qr, { amountYen: 1000 })).status).toBe(200)
    const again = await transact(t, qr, { amountYen: 1000 })
    expect(again.status).toBe(409)
    expect(((await again.json()) as any).error.code).toBe('qr_used')
    // 読み取り確認でも使用済みと分かる
    const scan = await t.req('/api/staff/scan', { method: 'POST', cookie: t.staffCookie, json: { qrToken: qr } })
    expect(scan.status).toBe(409)
    expect((await memberByUser(t, 10)).balance).toBe(10)
  })

  it('同じ操作キーの再送は最初の結果を返し、二重に加算しない', async () => {
    const t = await setup()
    const s = await t.memberSession(11)
    const qr = await t.issueQr(s)
    const first = await transact(t, qr, { amountYen: 3000 }, { key: 'same-key-0001' })
    const second = await transact(t, qr, { amountYen: 3000 }, { key: 'same-key-0001' })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const b2 = (await second.json()) as any
    expect(b2.replayed).toBe(true)
    expect(b2.earnedPoints).toBe(30)
    expect((await memberByUser(t, 11)).balance).toBe(30)
    const n = await t.db.prepare('SELECT COUNT(*) AS n FROM point_transactions').first<any>()
    expect(n.n).toBe(1)
  })

  it('同じ操作キーで内容が違えば 422', async () => {
    const t = await setup()
    const s = await t.memberSession(12)
    const qr = await t.issueQr(s)
    await transact(t, qr, { amountYen: 3000 }, { key: 'same-key-0002' })
    const r = await transact(t, qr, { amountYen: 9000 }, { key: 'same-key-0002' })
    expect(r.status).toBe(422)
  })

  it('同じ会員への同時更新は片方が丸ごと取り消される（楽観ロック）', async () => {
    const t = await setup()
    const s = await t.memberSession(13)
    const m = await memberByUser(t, 13)
    const { commitMemberChange, MemberConflictError } = await import('../src/domain/members')
    await commitMemberChange(t.db, m, v => [t.db.prepare('UPDATE members SET balance = 5, version = ? WHERE id = ?').bind(v, m.id)])
    // 古い version のまま更新しようとすると失敗し、残高は変わらない
    await expect(
      commitMemberChange(t.db, m, v => [t.db.prepare('UPDATE members SET balance = 999, version = ? WHERE id = ?').bind(v, m.id)]),
    ).rejects.toBeInstanceOf(MemberConflictError)
    expect((await memberByUser(t, 13)).balance).toBe(5)
    void s
  })
})

describe('来店回数', () => {
  it('同じ日・同じ店舗で何回読み取られても1回、翌日は2回目', async () => {
    const t = await setup()
    const s = await t.memberSession(20)
    const a = await visit(t, s, 1000)
    const b = await visit(t, s, 1000)
    expect(a.body.newVisit).toBe(true)
    expect(b.body.newVisit).toBe(false)
    expect((await memberByUser(t, 20)).visit_count_total).toBe(1)
    await addDays(t, 1)
    const c = await visit(t, s, 1000)
    expect(c.body.newVisit).toBe(true)
    expect((await memberByUser(t, 20)).visit_count_total).toBe(2)
    expect((await memberByUser(t, 20)).last_visit_date).toBe('2026-11-17')
  })

  it('日本時間で日付を区切る（UTCで同じ日でも日本時間で翌日なら別の来店）', async () => {
    const t = await setup()
    const s = await t.memberSession(21)
    await setClock(t, '2026-11-16T14:59:00Z') // 日本時間 23:59
    await visit(t, s, 1000)
    await setClock(t, '2026-11-16T15:01:00Z') // 日本時間 翌0:01
    const b = await visit(t, s, 1000)
    expect(b.body.newVisit).toBe(true)
  })

  it('別の店舗なら同じ日でも別の来店', async () => {
    const t = await setup()
    await t.db
      .prepare("INSERT INTO stores (id, name, is_active, created_at, updated_at) VALUES ('store-2', '2号店', 1, '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z')")
      .run()
    const s = await t.memberSession(22)
    await visit(t, s, 1000)
    const qr = await t.issueQr(s)
    const r = await transact(t, qr, { amountYen: 1000, storeId: 'store-2' }, { cookie: t.ownerCookie })
    expect(((await r.json()) as any).newVisit).toBe(true)
    expect((await memberByUser(t, 22)).visit_count_total).toBe(2)
  })
})
