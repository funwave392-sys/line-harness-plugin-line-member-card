import { describe, expect, it } from 'vitest'
import { dailySlot, runScheduled } from '../src/jobs/scheduled'
import { addDays, memberByUser, setClock, setup, visit } from './helpers'

const FIVE = '*/5 * * * *'

async function dailyRuns(t: Awaited<ReturnType<typeof setup>>) {
  const r = await t.db.prepare("SELECT value FROM settings WHERE key = 'job.daily_last_slot'").first<{ value: string }>()
  return r?.value ?? null
}

async function reviewCount(t: Awaited<ReturnType<typeof setup>>) {
  const r = await t.db.prepare("SELECT COUNT(*) AS n FROM rank_changes WHERE reason = 'daily_review'").first<{ n: number }>()
  return r!.n
}

describe('5分ごとのCronでの日次処理', () => {
  it('日付の区切りは UTC 18:00（日本時間 3:00）', () => {
    expect(dailySlot(new Date('2026-11-24T17:59:59Z'))).toBe('2026-11-23')
    expect(dailySlot(new Date('2026-11-24T18:00:00Z'))).toBe('2026-11-24')
    expect(dailySlot(new Date('2026-11-25T02:00:00Z'))).toBe('2026-11-24')
  })

  it('3:00を過ぎた最初の回で1回だけ動き、同じ日の残りの回では動かない', async () => {
    const t = await setup()
    const s = await t.memberSession(41)
    await visit(t, s, 30000)
    await addDays(t, 366)
    await setClock(t, '2027-11-25T17:55:00Z')
    await t.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('job.daily_last_slot', '2027-11-24', '')").run()
    await runScheduled(FIVE, t.env, t.harness, t.clock.now) // 2:55 JST → まだ
    expect((await memberByUser(t, 41)).rank_id).not.toBe('none')
    await setClock(t, '2027-11-25T18:00:00Z')
    await runScheduled(FIVE, t.env, t.harness, t.clock.now)
    await runScheduled(FIVE, t.env, t.harness, t.clock.now) // 同じ時刻に2回呼ばれても
    expect((await memberByUser(t, 41)).rank_id).toBe('none')
    expect(await dailyRuns(t)).toBe('2027-11-25')
    expect(await reviewCount(t)).toBe(1)
    await setClock(t, '2027-11-25T18:05:00Z')
    await runScheduled(FIVE, t.env, t.harness, t.clock.now)
    expect(await reviewCount(t)).toBe(1)
  })

  it('3:00の回を取りこぼしても、次の回で追いつく', async () => {
    const t = await setup()
    const s = await t.memberSession(42)
    await visit(t, s, 30000)
    await addDays(t, 366)
    await setClock(t, '2027-11-25T18:20:00Z')
    await t.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('job.daily_last_slot', '2027-11-23', '')").run()
    await runScheduled(FIVE, t.env, t.harness, t.clock.now)
    expect((await memberByUser(t, 42)).rank_id).toBe('none')
    expect(await dailyRuns(t)).toBe('2027-11-25')
  })

  it('日次の処理が失敗したら記録を戻し、次の回でやり直す', async () => {
    const t = await setup()
    await setClock(t, '2027-11-25T18:00:00Z')
    await t.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('job.daily_last_slot', '2027-11-24', '')").run()
    const broken = { ...t.env, DB: new Proxy(t.env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('FROM members m')) throw new Error('boom')
            return target.prepare(sql)
          }
        }
        const v = (target as any)[prop]
        return typeof v === 'function' ? v.bind(target) : v
      },
    }) }
    await runScheduled(FIVE, broken, t.harness, t.clock.now)
    expect(await dailyRuns(t)).toBe('2027-11-24')
    await runScheduled(FIVE, t.env, t.harness, t.clock.now)
    expect(await dailyRuns(t)).toBe('2027-11-25')
  })
})
