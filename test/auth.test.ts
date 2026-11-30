import { describe, expect, it } from 'vitest'
import { verifyLiffIdTokenWithLine } from '../src/auth/liff'
import { setup, STAFF_PASSWORD, transact } from './helpers'

describe('不正なトークン', () => {
  it('LIFFのIDトークンが検証できなければ会員セッションを出さない', async () => {
    const t = await setup()
    const r = await t.req('/api/liff/session', { method: 'POST', json: { idToken: 'forged-token' } })
    expect(r.status).toBe(401)
    expect((await t.db.prepare('SELECT COUNT(*) AS n FROM members').first<any>()).n).toBe(0)
  })

  it('会員セッションがない・改ざんされていれば 401', async () => {
    const t = await setup()
    expect((await t.req('/api/me')).status).toBe(401)
    const s = await t.memberSession(1)
    const tampered = s.replace(/\.([^.]+)$/, '.AAAA')
    expect((await t.req('/api/me', { bearer: tampered })).status).toBe(401)
    // 他人の会員IDに書き換えても署名が合わない
    const parts = s.split('.')
    parts[1] = '00000000-0000-0000-0000-000000000000'
    expect((await t.req('/api/me', { bearer: parts.join('.') })).status).toBe(401)
  })

  it('改ざんしたQR・会員カードのものでないQRは受け付けない', async () => {
    const t = await setup()
    const s = await t.memberSession(2)
    const qr = await t.issueQr(s)
    const parts = qr.split('.')
    parts[3] = String(Number(parts[3]) + 3600) // 有効期限を延ばす改ざん
    const r1 = await transact(t, parts.join('.'), { amountYen: 1000 })
    expect(r1.status).toBe(400)
    expect(((await r1.json()) as any).error.code).toBe('qr_invalid')
    const r2 = await transact(t, 'https://example.com/not-a-member-card', { amountYen: 1000 })
    expect(((await r2.json()) as any).error.code).toBe('qr_invalid')
  })

  it('期限切れ（5分）のQRはエラー', async () => {
    const t = await setup()
    const s = await t.memberSession(3)
    const qr = await t.issueQr(s)
    t.clock.now = new Date(t.clock.now.getTime() + 301_000)
    const r = await transact(t, qr, { amountYen: 1000 })
    expect(r.status).toBe(400)
    expect(((await r.json()) as any).error.code).toBe('qr_expired')
  })

  it('QRにLINEユーザーIDを含めない', async () => {
    const t = await setup()
    const s = await t.memberSession(4)
    const qr = await t.issueQr(s)
    expect(qr).not.toContain('U0000')
  })

  it('開発用ログインは DEV_FAKE_LIFF=true かつ localhost のときだけ', async () => {
    const env = { DEV_FAKE_LIFF: 'true', LINE_LOGIN_CHANNEL_ID: '' } as any
    const id = `dev:U${'a'.repeat(32)}:テスト`
    await expect(verifyLiffIdTokenWithLine(env, id, 'http://localhost:8787/api/liff/session')).resolves.toMatchObject({
      lineUserId: `U${'a'.repeat(32)}`,
    })
    // 本番のホストでは開発用ログインを使わず、LINEの検証に進む（チャネルID未設定でエラー）
    await expect(verifyLiffIdTokenWithLine(env, id, 'https://card.example.com/api/liff/session')).rejects.toThrow()
    await expect(
      verifyLiffIdTokenWithLine({ ...env, DEV_FAKE_LIFF: 'false' }, id, 'http://localhost:8787/api/liff/session'),
    ).rejects.toThrow()
  })
})

describe('権限', () => {
  it('ログインしていなければ管理・スタッフAPIは 401', async () => {
    const t = await setup()
    expect((await t.req('/api/admin/dashboard')).status).toBe(401)
    expect((await t.req('/api/staff/context')).status).toBe(401)
  })

  it('スタッフ権限では管理操作（設定変更・会員一覧・CSV・手動調整・スタッフ追加・再送）ができない', async () => {
    const t = await setup()
    const s = await t.memberSession(5)
    const member = await t.db.prepare('SELECT id FROM members').first<any>()
    void s
    const c = t.staffCookie
    const checks: [string, RequestInit & { json?: unknown }][] = [
      ['/api/admin/dashboard', {}],
      ['/api/admin/members', {}],
      ['/api/admin/members.csv', {}],
      [`/api/admin/members/${member.id}`, {}],
      [`/api/admin/members/${member.id}/adjust`, { method: 'POST', json: { points: 100, reason: 'x' } }],
      ['/api/admin/settings', { method: 'PUT', json: { yenPerPoint: 1 } }],
      ['/api/admin/ranks', { method: 'PUT', json: { ranks: [] } }],
      ['/api/admin/staff', { method: 'POST', json: { loginId: 'evil', displayName: 'x', password: 'xxxxxxxxxxxx', role: 'owner' } }],
      ['/api/admin/harness/retry', { method: 'POST', json: {} }],
    ]
    for (const [path, init] of checks) {
      const r = await t.req(path, { ...init, cookie: c })
      expect(r.status, path).toBe(403)
    }
    expect((await t.db.prepare("SELECT COUNT(*) AS n FROM staff WHERE login_id = 'evil'").first<any>()).n).toBe(0)
    expect((await t.db.prepare("SELECT value FROM settings WHERE key = 'yen_per_point'").first<any>()).value).toBe('100')
  })

  it('担当でない店舗では操作できない', async () => {
    const t = await setup()
    await t.db
      .prepare("INSERT INTO stores (id, name, is_active, created_at, updated_at) VALUES ('store-2', '2号店', 1, '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z')")
      .run()
    const s = await t.memberSession(6)
    const qr = await t.issueQr(s)
    const r = await transact(t, qr, { amountYen: 1000, storeId: 'store-2' })
    expect(r.status).toBe(403)
  })

  it('別のサイトからの書き換え要求（Origin 違い・なし）は 403', async () => {
    const t = await setup()
    const r1 = await t.req('/api/admin/settings', { method: 'PUT', cookie: t.ownerCookie, origin: 'https://evil.example', json: { yenPerPoint: 1 } })
    expect(r1.status).toBe(403)
    const r2 = await t.req('/api/admin/settings', { method: 'PUT', cookie: t.ownerCookie, origin: null, json: { yenPerPoint: 1 } })
    expect(r2.status).toBe(403)
  })

  it('停止したスタッフはすぐに使えなくなる', async () => {
    const t = await setup()
    const r = await t.req(`/api/admin/staff/${t.staffId}`, { method: 'PATCH', cookie: t.ownerCookie, json: { isActive: false } })
    expect(r.status).toBe(200)
    expect((await t.req('/api/staff/context', { cookie: t.staffCookie })).status).toBe(401)
    expect((await t.req('/api/auth/login', { method: 'POST', json: { loginId: 'staff1', password: STAFF_PASSWORD } })).status).toBe(401)
  })

  it('オーナーは自分を停止・降格できない', async () => {
    const t = await setup()
    const r = await t.req(`/api/admin/staff/${t.ownerId}`, { method: 'PATCH', cookie: t.ownerCookie, json: { role: 'staff' } })
    expect(r.status).toBe(400)
  })
})

describe('ログイン', () => {
  it('パスワードはハッシュで保存され、平文は残らない', async () => {
    const t = await setup()
    const row = await t.db.prepare("SELECT password_hash FROM staff WHERE login_id = 'staff1'").first<any>()
    expect(row.password_hash).toMatch(/^pbkdf2-sha256\$100000\$/)
    expect(row.password_hash).not.toContain(STAFF_PASSWORD)
  })

  it('5回失敗するとロックされ、正しいパスワードでも15分はログインできない', async () => {
    const t = await setup()
    for (let i = 0; i < 5; i++) {
      const r = await t.req('/api/auth/login', { method: 'POST', json: { loginId: 'staff1', password: 'wrong-password' } })
      expect(r.status).toBe(401)
    }
    const locked = await t.req('/api/auth/login', { method: 'POST', json: { loginId: 'staff1', password: STAFF_PASSWORD } })
    expect(locked.status).toBe(429)
    t.clock.now = new Date(t.clock.now.getTime() + 16 * 60_000)
    const ok = await t.req('/api/auth/login', { method: 'POST', json: { loginId: 'staff1', password: STAFF_PASSWORD } })
    expect(ok.status).toBe(200)
  })

  it('セッションは12時間で切れる', async () => {
    const t = await setup()
    t.clock.now = new Date(t.clock.now.getTime() + 0.6 * 86_400_000)
    expect((await t.req('/api/staff/context', { cookie: t.staffCookie })).status).toBe(401)
  })

  it('Cookie は HttpOnly・Secure・SameSite=Strict', async () => {
    const t = await setup()
    const r = await t.req('/api/auth/login', { method: 'POST', json: { loginId: 'owner', password: 'owner-password-123' } })
    const cookie = r.headers.get('Set-Cookie') ?? ''
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/Secure/i)
    expect(cookie).toMatch(/SameSite=Strict/i)
  })
})
