import { createApp } from '../src/app'
import { unauthorized } from '../src/lib/errors'
import { hashPassword, newId } from '../src/lib/crypto'
import type { AppEnv } from '../src/env'
import { D1Shim } from './d1-shim'
import { FakeHarness } from './fake-harness'

export const ORIGIN = 'https://card.example.test'
export const OWNER_PASSWORD = 'owner-password-123'
export const STAFF_PASSWORD = 'staff-password-123'

let passwordHashes: { owner: string; staff: string } | null = null

/** U + 英数字32桁の LINE ユーザーID */
export function lineUserId(n: number): string {
  return `U${n.toString(16).padStart(32, '0')}`
}

export interface TestCtx {
  env: AppEnv
  db: D1Database
  sqlite: D1Shim
  harness: FakeHarness
  clock: { now: Date }
  harnessEnabled: { value: boolean }
  req: (path: string, init?: RequestInit & { json?: unknown; cookie?: string; bearer?: string; origin?: string | null }) => Promise<Response>
  login: (loginId: string, password: string) => Promise<string>
  memberSession: (userNo: number, name?: string) => Promise<string>
  issueQr: (session: string) => Promise<string>
  ownerCookie: string
  staffCookie: string
  staffId: string
  ownerId: string
}

export async function setup(overrides: Partial<AppEnv> = {}): Promise<TestCtx> {
  const sqlite = new D1Shim().migrate()
  const db = sqlite.asD1()
  const env: AppEnv = {
    DB: db,
    LINE_HARNESS_API_URL: 'https://harness.example.test',
    LINE_ACCOUNT_ID: 'acc-1',
    DRY_RUN: 'true',
    LIFF_ID: '',
    LINE_LOGIN_CHANNEL_ID: '1234567890',
    QR_TTL_SECONDS: '300',
    HARNESS_WEBHOOK_ENABLED: 'false',
    LINE_HARNESS_API_KEY: 'test-api-key',
    QR_SIGNING_SECRET: 'q'.repeat(40),
    SESSION_SECRET: 's'.repeat(40),
    HARNESS_WEBHOOK_SECRET: 'w'.repeat(40),
    ...overrides,
  }
  const harness = new FakeHarness()
  const clock = { now: new Date('2026-11-16T03:00:00.000Z') } // 日本時間 12:00
  const harnessEnabled = { value: true }
  const app = createApp({
    harness: () => (harnessEnabled.value ? harness : null),
    // LINEの検証APIの代わり: "ok:<userId>:<name>" だけを正しいトークンとして扱う
    verifyLiffIdToken: async (_env, idToken) => {
      const [tag, userId, ...name] = idToken.split(':')
      if (tag !== 'ok' || !userId) throw unauthorized('LINEのログイン情報を確認できませんでした。')
      return { lineUserId: userId, displayName: name.length ? name.join(':') : null }
    },
    now: () => new Date(clock.now),
  })

  const req: TestCtx['req'] = async (path, init = {}) => {
    const headers = new Headers(init.headers)
    if (init.json !== undefined) headers.set('Content-Type', 'application/json')
    if (init.cookie) headers.set('Cookie', init.cookie)
    if (init.bearer) headers.set('Authorization', `Bearer ${init.bearer}`)
    if (init.origin !== null) headers.set('Origin', init.origin ?? ORIGIN)
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {}, props: {} }
    const res = await app.request(
      `${ORIGIN}${path}`,
      { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body },
      env,
      ctx as unknown as ExecutionContext,
    )
    await Promise.all(pending) // レスポンス後の L Harness 送信も待つ
    return res
  }

  if (!passwordHashes) passwordHashes = { owner: await hashPassword(OWNER_PASSWORD), staff: await hashPassword(STAFF_PASSWORD) }
  const ownerId = newId()
  const staffId = newId()
  const nowIso = clock.now.toISOString()
  await db.batch([
    db
      .prepare("INSERT INTO staff (id, login_id, display_name, password_hash, role, created_at, updated_at) VALUES (?, 'owner', 'オーナー', ?, 'owner', ?, ?)")
      .bind(ownerId, passwordHashes.owner, nowIso, nowIso),
    db
      .prepare("INSERT INTO staff (id, login_id, display_name, password_hash, role, created_at, updated_at) VALUES (?, 'staff1', 'スタッフ1', ?, 'staff', ?, ?)")
      .bind(staffId, passwordHashes.staff, nowIso, nowIso),
    db.prepare("INSERT INTO staff_stores (staff_id, store_id) VALUES (?, 'store-main')").bind(staffId),
  ])

  const login = async (loginId: string, password: string) => {
    const res = await req('/api/auth/login', { method: 'POST', json: { loginId, password } })
    if (res.status !== 200) throw new Error(`login failed ${res.status} ${await res.text()}`)
    const set = res.headers.get('Set-Cookie') ?? ''
    return set.split(';')[0]
  }

  // 会員セッションは1時間で切れるので、時計を進めるテストのために発行元の会員を覚えておく
  const sessionOwners = new Map<string, { userNo: number; name: string }>()
  const memberSession = async (userNo: number, name = `会員${userNo}`) => {
    const res = await req('/api/liff/session', { method: 'POST', json: { idToken: `ok:${lineUserId(userNo)}:${name}` } })
    if (res.status !== 200) throw new Error(`session failed ${res.status} ${await res.text()}`)
    const token = ((await res.json()) as { sessionToken: string }).sessionToken
    sessionOwners.set(token, { userNo, name })
    return token
  }

  /** お客さまがLIFFを開き直してQRを表示する（セッションも取り直す） */
  const issueQr = async (session: string) => {
    const owner = sessionOwners.get(session)
    const fresh = owner ? await memberSession(owner.userNo, owner.name) : session
    const res = await req('/api/me/qr', { method: 'POST', bearer: fresh, json: {} })
    if (res.status !== 200) throw new Error(`qr failed ${res.status} ${await res.text()}`)
    return ((await res.json()) as { token: string }).token
  }

  const ctx: TestCtx = {
    env,
    db,
    sqlite,
    harness,
    clock,
    harnessEnabled,
    req,
    login,
    memberSession,
    issueQr,
    ownerCookie: '',
    staffCookie: '',
    staffId,
    ownerId,
  }
  ctx.ownerCookie = await login('owner', OWNER_PASSWORD)
  ctx.staffCookie = await login('staff1', STAFF_PASSWORD)
  return ctx
}

let keySeq = 0
/** スタッフ画面と同じ: QRで加算・利用する */
export async function transact(
  t: TestCtx,
  qrToken: string,
  body: { amountYen?: number; redeemPoints?: number; storeId?: string },
  opts: { key?: string; cookie?: string } = {},
) {
  return t.req('/api/staff/transactions', {
    method: 'POST',
    cookie: opts.cookie ?? t.staffCookie,
    headers: { 'Idempotency-Key': opts.key ?? `test-key-${++keySeq}-${Date.now()}` },
    json: { qrToken, storeId: body.storeId ?? 'store-main', amountYen: body.amountYen ?? 0, redeemPoints: body.redeemPoints ?? 0 },
  })
}

/** 新しいQRを出して会計する（ショートカット） */
export async function visit(t: TestCtx, session: string, amountYen: number, redeemPoints = 0) {
  const qr = await t.issueQr(session)
  const res = await transact(t, qr, { amountYen, redeemPoints })
  return { res, body: (await res.json()) as any }
}

/** 時計を進め、スタッフ・オーナーはログインし直す（セッションは12時間） */
export async function addDays(t: TestCtx, days: number) {
  t.clock.now = new Date(t.clock.now.getTime() + days * 86_400_000)
  await relogin(t)
}

export async function setClock(t: TestCtx, iso: string) {
  t.clock.now = new Date(iso)
  await relogin(t)
}

async function relogin(t: TestCtx) {
  t.ownerCookie = await t.login('owner', OWNER_PASSWORD)
  t.staffCookie = await t.login('staff1', STAFF_PASSWORD)
}

export async function outboxRows(t: TestCtx, memberId?: string) {
  const { results } = await t.db
    .prepare(`SELECT * FROM harness_outbox ${memberId ? 'WHERE member_id = ?' : ''} ORDER BY created_at, rowid`)
    .bind(...(memberId ? [memberId] : []))
    .all<any>()
  return results.map(r => ({ ...r, result: r.result ? JSON.parse(r.result) : null }))
}

export async function memberByUser(t: TestCtx, userNo: number) {
  return t.db.prepare('SELECT * FROM members WHERE line_user_id = ?').bind(lineUserId(userNo)).first<any>()
}
