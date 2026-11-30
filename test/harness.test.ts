import { describe, expect, it } from 'vitest'
import { processOutbox, MAX_ATTEMPTS } from '../src/harness/dispatcher'
import { hex, hmacSha256 } from '../src/lib/crypto'
import { runScheduled } from '../src/jobs/scheduled'
import { addDays, lineUserId, memberByUser, outboxRows, setup, visit } from './helpers'

async function setRankTags(t: Awaited<ReturnType<typeof setup>>) {
  await t.db.batch([
    t.db.prepare("UPDATE ranks SET harness_tag_id = 'tag-bronze' WHERE id = 'bronze'"),
    t.db.prepare("UPDATE ranks SET harness_tag_id = 'tag-silver' WHERE id = 'silver'"),
    t.db.prepare("UPDATE ranks SET harness_tag_id = 'tag-gold' WHERE id = 'gold'"),
  ])
}

describe('確認モード（DRY_RUN、初期値）', () => {
  it('ランク変更・来店で「どの友だちに、どのタグを付け外しし、何を書き込むか」を記録し、書き込まない', async () => {
    const t = await setup() // DRY_RUN=true
    await setRankTags(t)
    const friend = t.harness.addFriend(lineUserId(1))
    friend.tagIds.push('tag-gold') // 古いランクのタグが付いている
    const s = await t.memberSession(1)
    await visit(t, s, 10000) // ブロンズに昇格

    const m = await memberByUser(t, 1)
    const rows = await outboxRows(t, m.id)
    const last = rows.filter(r => r.status === 'dry_run').at(-1)!
    expect(last.result).toMatchObject({
      dryRun: true,
      friend: { id: friend.id, lineUserId: lineUserId(1) },
      addTags: [{ tagId: 'tag-bronze', rank: 'ブロンズ' }],
      removeTags: [{ tagId: 'tag-gold', rank: 'ゴールド' }],
      metadata: { visitCount: 1, visitCount12m: 1, memberRank: 'ブロンズ', pointBalance: 100, lastVisitDate: '2026-11-16' },
    })
    expect(typeof last.result.metadata.visitCount).toBe('number') // 条件タグ付けプラグインが数値で判定するため
    expect(last.result.addTags[0].idempotencyKey).toMatch(/^member-card:/)
    // 書き込み系は呼ばれていない（読み取りだけ）
    expect(t.harness.calls.filter(c => ['addTag', 'removeTag', 'setMetadata', 'sendText'].includes(c))).toEqual([])
    expect(friend.tagIds).toEqual(['tag-gold'])
  })

  it('APIキー未設定でも確認モードなら計画だけ記録する（友だちは未確認）', async () => {
    const t = await setup()
    t.harnessEnabled.value = false
    const s = await t.memberSession(2)
    await visit(t, s, 1000)
    const rows = await outboxRows(t)
    expect(rows.at(-1)!.status).toBe('dry_run')
    expect(rows.at(-1)!.result.friend).toBe('unverified')
  })
})

describe('L Harnessへの書き込み（DRY_RUN=false）', () => {
  it('ランクが変わったら新しいタグを付け、前のタグを外し、メタデータを書き込む', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    await setRankTags(t)
    const friend = t.harness.addFriend(lineUserId(3))
    const s = await t.memberSession(3)
    await visit(t, s, 10000) // ブロンズ
    expect(friend.tagIds).toEqual(['tag-bronze'])
    await addDays(t, 1)
    await visit(t, s, 20000) // 累計3万 → シルバー
    expect(friend.tagIds).toEqual(['tag-silver'])
    expect(t.harness.metadata.get(friend.id)).toMatchObject({ visitCount: 2, memberRank: 'シルバー', pointBalance: 300, lastVisitDate: '2026-11-17' })
    const m = await memberByUser(t, 3)
    expect(m.harness_status).toBe('linked')
    expect(m.harness_friend_id).toBe(friend.id)
  })

  it('送信に失敗してもポイント操作は成功し、自動で再送される', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    const friend = t.harness.addFriend(lineUserId(4))
    const s = await t.memberSession(4)
    await processOutbox(t.env, t.harness, t.clock.now) // 登録時の同期を済ませる
    t.harness.failNext('setMetadata', 2)

    const r = await visit(t, s, 5000)
    expect(r.res.status).toBe(200) // L Harnessの失敗でポイント操作は止まらない
    expect(r.body.balanceAfter).toBe(50)
    const m = await memberByUser(t, 4)
    let job = (await outboxRows(t, m.id)).at(-1)!
    expect(job).toMatchObject({ status: 'pending', attempts: 1 })
    expect(job.last_error).toContain('503')

    // 1分後: 再送 → また失敗 → 2分後に再送予定
    t.clock.now = new Date(t.clock.now.getTime() + 61_000)
    await processOutbox(t.env, t.harness, t.clock.now)
    job = (await outboxRows(t, m.id)).at(-1)!
    expect(job).toMatchObject({ status: 'pending', attempts: 2 })

    // 再送予定の前は送らない
    await processOutbox(t.env, t.harness, t.clock.now)
    expect((await outboxRows(t, m.id)).at(-1)!.attempts).toBe(2)

    t.clock.now = new Date(t.clock.now.getTime() + 121_000)
    await runScheduled('*/5 * * * *', t.env, t.harness, t.clock.now) // 5分ごとのCron
    job = (await outboxRows(t, m.id)).at(-1)!
    expect(job.status).toBe('sent')
    expect(t.harness.metadata.get(friend.id)).toMatchObject({ pointBalance: 50 })
  })

  it(`${MAX_ATTEMPTS}回失敗したら「失敗」になり、管理画面の再送ボタンで送れる`, async () => {
    const t = await setup({ DRY_RUN: 'false' })
    const friend = t.harness.addFriend(lineUserId(5))
    t.harness.failNext('setMetadata', 100)
    const s = await t.memberSession(5)
    void s
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      t.clock.now = new Date(t.clock.now.getTime() + 60 * 60_000)
      await processOutbox(t.env, t.harness, t.clock.now)
    }
    const m = await memberByUser(t, 5)
    const job = (await outboxRows(t, m.id)).at(-1)!
    expect(job).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS })

    // ダッシュボード・連携画面に件数が出る
    const dash = (await (await t.req('/api/admin/dashboard', { cookie: t.ownerCookie })).json()) as any
    expect(dash.harness.failed).toBe(1)
    const h = (await (await t.req('/api/admin/harness?status=failed', { cookie: t.ownerCookie })).json()) as any
    expect(h.jobs).toHaveLength(1)

    // 復旧後に再送ボタン
    t.harness.failures.clear()
    const retry = await t.req('/api/admin/harness/retry', { method: 'POST', cookie: t.ownerCookie, json: { ids: [job.id] } })
    expect(retry.status).toBe(200)
    expect(((await retry.json()) as any).requeued).toBe(1)
    expect((await outboxRows(t, m.id)).at(-1)!.status).toBe('sent')
    expect(t.harness.metadata.get(friend.id)).toBeDefined()
    const log = await t.db.prepare("SELECT * FROM audit_logs WHERE action = 'harness.retried'").first<any>()
    expect(log.staff_login_id).toBe('owner')
  })

  it('APIキーや権限の誤り（401/403）は自動で再送せず、すぐ「失敗」にする', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    t.harness.addFriend(lineUserId(6))
    t.harness.failNext('findFriendByLineUserId', 1, 401)
    await t.memberSession(6)
    const m = await memberByUser(t, 6)
    expect((await outboxRows(t, m.id)).at(-1)).toMatchObject({ status: 'failed', attempts: 1 })
  })

  it('二重処理を防ぐキー: 同じランク変更のタグ操作は再送しても1回分', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    await setRankTags(t)
    const friend = t.harness.addFriend(lineUserId(7))
    const s = await t.memberSession(7)
    t.harness.failNext('setMetadata', 1) // タグは付いたあとでメタデータが失敗 → ジョブ全体を再送
    await visit(t, s, 10000)
    t.clock.now = new Date(t.clock.now.getTime() + 61_000)
    await processOutbox(t.env, t.harness, t.clock.now)
    expect(friend.tagIds).toEqual(['tag-bronze'])
    expect(t.harness.calls.filter(c => c === 'addTag').length).toBeLessThanOrEqual(2) // 2回目は友だちのタグを見て省略
  })
})

describe('L Harnessの友だちにいない会員', () => {
  it('会員カードはふつうに使え、連携はスキップとして記録。友だち追加後の再照合でつながる', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    const s = await t.memberSession(8)
    const r = await visit(t, s, 3000)
    expect(r.res.status).toBe(200)
    expect(r.body.balanceAfter).toBe(30)
    const m = await memberByUser(t, 8)
    expect(m.harness_status).toBe('not_found')
    const job = (await outboxRows(t, m.id)).at(-1)!
    expect(job.status).toBe('skipped')
    expect(job.result.reason).toBe('friend_not_found')
    expect((await t.req('/api/me', { bearer: s })).status).toBe(200)

    // 友だち追加後、日次の再照合でつながる
    const friend = t.harness.addFriend(lineUserId(8))
    await addDays(t, 1)
    await runScheduled('0 18 * * *', t.env, t.harness, t.clock.now)
    expect((await memberByUser(t, 8)).harness_status).toBe('linked')
    expect(t.harness.metadata.get(friend.id)).toMatchObject({ pointBalance: 30, visitCount: 1 })
  })

  it('別アカウントの友だちは使わない', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    t.harness.addFriend(lineUserId(9), 'friend-other', 'acc-OTHER')
    const fake = t.harness
    // 本物と同じく lineUserId + アカウントで絞り込む偽物に差し替え
    fake.findFriendByLineUserId = async (u: string) =>
      [...fake.friends.values()].find(f => f.lineUserId === u && f.lineAccountId === 'acc-1') ?? null
    await t.memberSession(9)
    expect((await memberByUser(t, 9)).harness_status).toBe('not_found')
  })
})

describe('ランクアップのお知らせ', () => {
  it('初期値はオフで送らない', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    t.harness.addFriend(lineUserId(10))
    const s = await t.memberSession(10)
    await visit(t, s, 10000)
    expect(t.harness.messages).toHaveLength(0)
    expect((await outboxRows(t)).some(r => r.kind === 'rankup_message')).toBe(false)
  })

  it('オンにすると L Harness 経由で1回だけ送る（冪等キー付き）', async () => {
    const t = await setup({ DRY_RUN: 'false' })
    t.harness.addFriend(lineUserId(11))
    const put = await t.req('/api/admin/settings', {
      method: 'PUT',
      cookie: t.ownerCookie,
      json: { rankupMessageEnabled: true, rankupMessageTemplate: '{name}さま、{rank}になりました（{multiplier}倍）' },
    })
    expect(put.status).toBe(200)
    const s = await t.memberSession(11, '佐藤')
    await visit(t, s, 30000)
    expect(t.harness.messages).toHaveLength(1)
    expect(t.harness.messages[0].text).toBe('佐藤さま、シルバーになりました（1.2倍）')
    expect(t.harness.messages[0].key).toMatch(/^member-card:rankup:/)
    // もう一度処理しても送らない
    await processOutbox(t.env, t.harness, t.clock.now)
    expect(t.harness.messages).toHaveLength(1)
  })
})

describe('L Harnessからの送信Webhook（friend_add）', () => {
  async function sign(body: string) {
    return hex(await hmacSha256('w'.repeat(40), body))
  }

  it('初期値はオフ（404）', async () => {
    const t = await setup()
    const r = await t.req('/api/harness/webhook', { method: 'POST', origin: null, body: '{}' })
    expect(r.status).toBe(404)
  })

  it('署名が正しくなければ 401', async () => {
    const t = await setup({ HARNESS_WEBHOOK_ENABLED: 'true' })
    const body = JSON.stringify({ event: 'friend_add', timestamp: '2026-11-16T12:00:00.000+09:00', data: { friendId: 'x' } })
    const r = await t.req('/api/harness/webhook', { method: 'POST', origin: null, body, headers: { 'X-Webhook-Signature': 'deadbeef' } })
    expect(r.status).toBe(401)
  })

  it('friend_add で未連携の会員をつなぎ直す。同じ通知の重複は無視する', async () => {
    const t = await setup({ HARNESS_WEBHOOK_ENABLED: 'true', DRY_RUN: 'false' })
    const s = await t.memberSession(12)
    await visit(t, s, 2000)
    expect((await memberByUser(t, 12)).harness_status).toBe('not_found')
    const friend = t.harness.addFriend(lineUserId(12))
    const body = JSON.stringify({ event: 'friend_add', timestamp: '2026-11-16T12:00:00.000+09:00', data: { friendId: friend.id } })
    const headers = { 'X-Webhook-Signature': await sign(body), 'X-Webhook-Event-Id': 'evt-1' }
    const r = await t.req('/api/harness/webhook', { method: 'POST', origin: null, body, headers })
    expect(((await r.json()) as any).handled).toBe(true)
    expect((await memberByUser(t, 12)).harness_status).toBe('linked')
    expect(t.harness.metadata.get(friend.id)).toMatchObject({ pointBalance: 20 })
    const dup = await t.req('/api/harness/webhook', { method: 'POST', origin: null, body, headers })
    expect(((await dup.json()) as any).duplicate).toBe(true)
  })

  it('古い通知（15分以上前）は受け付けない', async () => {
    const t = await setup({ HARNESS_WEBHOOK_ENABLED: 'true' })
    const body = JSON.stringify({ event: 'friend_add', timestamp: '2026-11-16T10:00:00.000+09:00', data: { friendId: 'x' } })
    const r = await t.req('/api/harness/webhook', { method: 'POST', origin: null, body, headers: { 'X-Webhook-Signature': await sign(body) } })
    expect(r.status).toBe(400)
  })
})
