import { describe, expect, it } from 'vitest'
import { processOutbox } from '../src/harness/dispatcher'
import { runScheduled } from '../src/jobs/scheduled'
import { addDays, lineUserId, memberByUser, outboxRows, setup, visit, type TestCtx } from './helpers'

const MENU_BRONZE = 'richmenu-' + 'b'.repeat(32)
const MENU_SILVER = 'richmenu-' + 'c'.repeat(32)

async function setRankMenus(t: TestCtx, menus: Record<string, string | null>) {
  const ranks = ((await (await t.req('/api/admin/ranks', { cookie: t.ownerCookie })).json()) as any).ranks
  const res = await t.req('/api/admin/ranks', {
    method: 'PUT',
    cookie: t.ownerCookie,
    json: { ranks: ranks.map((r: any) => ({ ...r, harnessRichMenuId: r.id in menus ? menus[r.id] : r.harnessRichMenuId })) },
  })
  return res
}

/** 1x1 の PNG */
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='),
  c => c.charCodeAt(0),
)

async function uploadAsset(t: TestCtx, bytes: Uint8Array, cookie = t.ownerCookie) {
  return t.req('/api/admin/design/assets', { method: 'POST', cookie, body: bytes, headers: { 'Content-Type': 'image/png' } })
}

describe('ランク別リッチメニュー', () => {
  it('ランクが上がると、そのランクのメニューに切り替える。変わらなければ呼ばない。下がってメニューのないランクになったら個別設定を外す', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    expect((await setRankMenus(t, { bronze: MENU_BRONZE, silver: MENU_SILVER })).status).toBe(200)
    const friend = t.harness.addFriend(lineUserId(1))
    const s = await t.memberSession(1)
    expect(t.harness.richMenus.has(friend.id)).toBe(false) // ランクなし（メニュー未設定）は共通メニューのまま

    await visit(t, s, 10000) // ブロンズ
    expect(t.harness.richMenus.get(friend.id)).toBe(MENU_BRONZE)
    expect((await memberByUser(t, 1)).harness_rich_menu_applied).toBe(MENU_BRONZE)

    const callsBefore = t.harness.calls.filter(c => c === 'setRichMenu').length
    await addDays(t, 1)
    await visit(t, s, 1000) // ブロンズのまま
    expect(t.harness.calls.filter(c => c === 'setRichMenu').length).toBe(callsBefore)

    await addDays(t, 1)
    await visit(t, s, 20000) // シルバー
    expect(t.harness.richMenus.get(friend.id)).toBe(MENU_SILVER)

    // 1年以上たつと実績が消えてランクなしに下がる → 個別のメニューを外す
    await addDays(t, 400)
    await runScheduled('0 18 * * *', t.env, t.harness, t.clock.now)
    expect((await memberByUser(t, 1)).rank_id).toBe('none')
    expect(t.harness.richMenus.has(friend.id)).toBe(false)
    expect((await memberByUser(t, 1)).harness_rich_menu_applied).toBeNull()
  })

  it('確認モードでは切り替える予定だけを記録し、L Harnessは呼ばない', async () => {
    const t = await setup() // DRY_RUN=true
    await setRankMenus(t, { bronze: MENU_BRONZE })
    t.harness.addFriend(lineUserId(2))
    const s = await t.memberSession(2)
    await visit(t, s, 10000)
    const m = await memberByUser(t, 2)
    const last = (await outboxRows(t, m.id)).filter(r => r.status === 'dry_run').at(-1)!
    expect(last.result.richMenu).toEqual({ action: 'link', richMenuId: MENU_BRONZE, rank: 'ブロンズ' })
    expect(t.harness.calls).not.toContain('setRichMenu')
    expect(m.harness_rich_menu_applied).toBeNull()
  })

  it('ランク設定でメニューを変えると、そのランクの会員を送信待ちに積んで切り替える', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    const friend = t.harness.addFriend(lineUserId(3))
    const s = await t.memberSession(3)
    await visit(t, s, 10000) // ブロンズ（まだメニューなし）
    expect(t.harness.richMenus.has(friend.id)).toBe(false)

    const res = await setRankMenus(t, { bronze: MENU_BRONZE })
    expect(((await res.json()) as any).richMenuResync).toEqual(['bronze'])
    expect(t.harness.richMenus.get(friend.id)).toBe(MENU_BRONZE)
    const m = await memberByUser(t, 3)
    expect((await outboxRows(t, m.id)).some(r => r.trigger === 'design_change' && r.status === 'sent')).toBe(true)
  })

  it('リッチメニューIDの形が違うときは保存しない', async () => {
    const t = await setup()
    const res = await setRankMenus(t, { gold: 'my-menu' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as any).error.code).toBe('invalid_rich_menu_id')
  })

  it('友だちの記録が作り直されたら、前に設定したメニューは付いていないものとして設定し直す', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    await setRankMenus(t, { bronze: MENU_BRONZE })
    const first = t.harness.addFriend(lineUserId(4), 'friend-old')
    const s = await t.memberSession(4)
    await visit(t, s, 10000)
    expect(t.harness.richMenus.get(first.id)).toBe(MENU_BRONZE)

    // ブロックして解除した等で、L Harness の友だちIDが変わった
    t.harness.friends.delete(first.id)
    t.harness.richMenus.delete(first.id)
    const second = t.harness.addFriend(lineUserId(4), 'friend-new')
    const m = await memberByUser(t, 4)
    await t.req(`/api/admin/members/${m.id}/resync`, { method: 'POST', cookie: t.ownerCookie, json: {} })
    await processOutbox(t.env, t.harness, t.clock.now)
    expect(t.harness.richMenus.get(second.id)).toBe(MENU_BRONZE)
  })
})

describe('デザイン設定', () => {
  it('画像をアップロードして、ロゴ・カード背景・色・特典を保存すると、会員カード向けの公開情報に出る', async () => {
    const t = await setup()
    const up = await uploadAsset(t, PNG)
    expect(up.status).toBe(200)
    const { id, url } = (await up.json()) as any

    const img = await t.req(url)
    expect(img.status).toBe(200)
    expect(img.headers.get('Content-Type')).toBe('image/png')
    expect(img.headers.get('Cache-Control')).toContain('immutable')
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG)

    const design = (await (await t.req('/api/admin/design', { cookie: t.ownerCookie })).json()) as any
    const ranks = design.ranks.map((r: any) =>
      r.id === 'gold' ? { ...r, cardLabel: 'GOLD MEMBER', cardImageId: id, benefits: 'ポイント1.5倍\n誕生月の特典' } : r,
    )
    const save = await t.req('/api/admin/design', {
      method: 'PUT',
      cookie: t.ownerCookie,
      json: { shop: { shopName: 'テスト店', logoId: id, primaryColor: '#1F2937', backgroundColor: '#ffffff' }, ranks },
    })
    expect(save.status).toBe(200)

    const pub = (await (await t.req('/api/liff/design')).json()) as any
    expect(pub).toMatchObject({ shopName: 'テスト店', logoUrl: `/api/assets/${id}`, primaryColor: '#1f2937', backgroundColor: '#ffffff' })
    const gold = pub.ranks.find((r: any) => r.id === 'gold')
    expect(gold).toMatchObject({ label: 'GOLD MEMBER', imageUrl: `/api/assets/${id}`, benefits: 'ポイント1.5倍\n誕生月の特典' })
    expect(pub.ranks.find((r: any) => r.id === 'bronze').label).toBe('ブロンズ') // 表示名が空ならランク名
    expect(JSON.stringify(pub)).not.toContain('richmenu-') // 公開情報にメニューIDやタグIDは出さない
  })

  it('画像でないもの・大きすぎるものは受け付けない', async () => {
    const t = await setup()
    const text = await uploadAsset(t, new TextEncoder().encode('<svg onload=alert(1)></svg>'))
    expect(text.status).toBe(400)
    expect(((await text.json()) as any).error.code).toBe('unsupported_image')
    const big = new Uint8Array(600 * 1024)
    big.set(PNG)
    const tooBig = await uploadAsset(t, big)
    expect(tooBig.status).toBe(400)
    expect(((await tooBig.json()) as any).error.code).toBe('image_too_large')
  })

  it('色の形が違う・知らない画像IDのときは保存しない', async () => {
    const t = await setup()
    const shop = { shopName: '', logoId: null, primaryColor: 'red', backgroundColor: '#ffffff' }
    const bad = await t.req('/api/admin/design', { method: 'PUT', cookie: t.ownerCookie, json: { shop } })
    expect(((await bad.json()) as any).error.code).toBe('invalid_color')
    const missing = await t.req('/api/admin/design', {
      method: 'PUT',
      cookie: t.ownerCookie,
      json: { shop: { ...shop, primaryColor: '#000000', logoId: 'no-such-image-id' } },
    })
    expect(((await missing.json()) as any).error.code).toBe('unknown_image')
  })

  it('スタッフはデザインを変えられない', async () => {
    const t = await setup()
    expect((await uploadAsset(t, PNG, t.staffCookie)).status).toBe(403)
    const res = await t.req('/api/admin/design', {
      method: 'PUT',
      cookie: t.staffCookie,
      json: { shop: { shopName: 'x', logoId: null, primaryColor: '#000000', backgroundColor: '#ffffff' } },
    })
    expect(res.status).toBe(403)
  })

  it('使われなくなった画像は、保存の後に消える（作って1時間以内のものは残す）', async () => {
    const t = await setup()
    const a = ((await (await uploadAsset(t, PNG)).json()) as any).id
    const b = ((await (await uploadAsset(t, PNG)).json()) as any).id
    const shop = { shopName: '', logoId: a, primaryColor: '#000000', backgroundColor: '#ffffff' }
    await t.req('/api/admin/design', { method: 'PUT', cookie: t.ownerCookie, json: { shop } })
    expect((await t.req(`/api/assets/${b}`)).status).toBe(200) // まだ1時間たっていない

    await addDays(t, 1)
    await t.req('/api/admin/design', { method: 'PUT', cookie: t.ownerCookie, json: { shop } })
    expect((await t.req(`/api/assets/${a}`)).status).toBe(200) // ロゴとして使っている
    expect((await t.req(`/api/assets/${b}`)).status).toBe(404)
  })
})
