import { describe, expect, it } from 'vitest'
import { createHarnessPort } from '../src/harness/client'
import type { AppEnv } from '../src/env'

const ACC = 'acc-test'
const env = {
  LINE_HARNESS_API_URL: 'https://harness.example.com/',
  LINE_ACCOUNT_ID: ACC,
  LINE_HARNESS_API_KEY: '  lh_test_key\n',
  DRY_RUN: 'true',
} as unknown as AppEnv

/** L Harness 0.24.x のように lineUserId の絞り込みを無視し、offset/limit だけ効く偽の /api/friends */
function fakeFetch(friends: { id: string; lineUserId: string; lineAccountId: string }[]) {
  const calls: string[] = []
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push(url)
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer lh_test_key')
    const u = new URL(url)
    const limit = Number(u.searchParams.get('limit'))
    const offset = Number(u.searchParams.get('offset') ?? 0)
    const items = friends.slice(offset, offset + limit).map(f => ({ ...f, isFollowing: true, tags: [] }))
    return new Response(
      JSON.stringify({ success: true, data: { items, total: friends.length, hasNextPage: offset + limit < friends.length } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe('L Harness クライアント：LINEユーザーIDでの友だち探索', () => {
  it('絞り込みが無視されても、ページをたどって本人を見つける', async () => {
    const friends = Array.from({ length: 250 }, (_, i) => ({
      id: `f${i}`,
      lineUserId: `U${String(i).padStart(32, '0')}`,
      lineAccountId: ACC,
    }))
    const { impl, calls } = fakeFetch(friends)
    const port = createHarnessPort(env, impl)!
    const found = await port.findFriendByLineUserId(friends[210].lineUserId)
    expect(found?.id).toBe('f210')
    expect(calls).toHaveLength(3)
    expect(calls[0]).toMatch(/^https:\/\/harness\.example\.com\/api\/friends\?/)
  })

  it('同じLINEユーザーIDでも、別アカウントの友だちは対象にしない', async () => {
    const uid = 'U' + 'a'.repeat(32)
    const { impl } = fakeFetch([
      { id: 'other', lineUserId: uid, lineAccountId: 'acc-production' },
      { id: 'mine', lineUserId: uid, lineAccountId: ACC },
    ])
    const port = createHarnessPort(env, impl)!
    expect((await port.findFriendByLineUserId(uid))?.id).toBe('mine')

    const { impl: impl2 } = fakeFetch([{ id: 'other', lineUserId: uid, lineAccountId: 'acc-production' }])
    expect(await createHarnessPort(env, impl2)!.findFriendByLineUserId(uid)).toBeNull()
  })

  it('見つからなければ最後のページで止まり null を返す', async () => {
    const { impl, calls } = fakeFetch([{ id: 'x', lineUserId: 'U' + 'b'.repeat(32), lineAccountId: ACC }])
    expect(await createHarnessPort(env, impl)!.findFriendByLineUserId('U' + 'c'.repeat(32))).toBeNull()
    expect(calls).toHaveLength(1)
  })
})
