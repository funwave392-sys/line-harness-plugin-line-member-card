import type { AppEnv } from '../env'
import { reviewAllRanks } from '../domain/points'
import type { HarnessPort } from '../harness/client'
import { processOutbox } from '../harness/dispatcher'
import { enqueueSyncStatement } from '../harness/outbox'

/** L Harnessの友だちにいなかった会員を1日1回探し直す（友だち追加後につながるように）。 */
export async function enqueueRelink(db: D1Database, now: Date): Promise<number> {
  const before = new Date(now.getTime() - 20 * 3600_000).toISOString()
  const { results } = await db
    .prepare(
      `SELECT id FROM members WHERE harness_status IN ('not_found', 'unknown')
         AND (harness_checked_at IS NULL OR harness_checked_at < ?) LIMIT 500`,
    )
    .bind(before)
    .all<{ id: string }>()
  const nowIso = now.toISOString()
  for (let i = 0; i < results.length; i += 50) {
    await db.batch(results.slice(i, i + 50).map(r => enqueueSyncStatement(db, r.id, 'relink', nowIso)))
  }
  return results.length
}

/** 以前の日次Cron。手動実行（/__scheduled?cron=0+18+*+*+*）では、すぐに日次の処理を動かす。 */
export const LEGACY_DAILY_CRON = '0 18 * * *'
/** 日次の処理を始める時刻（UTC 18:00 = 日本時間 3:00）。 */
const DAILY_HOUR_UTC = 18
const DAILY_KEY = 'job.daily_last_slot'

/** いまが属する「日次の枠」。UTC 18:00 で日付が切り替わる（日本時間 3:00 区切りの日付）。 */
export function dailySlot(now: Date): string {
  return new Date(now.getTime() - DAILY_HOUR_UTC * 3600_000).toISOString().slice(0, 10)
}

/**
 * 今日の枠をまだ処理していなければ、先に「処理した」と記録して true を返す。
 * 条件付きの更新なので、同時に2回呼ばれても true になるのは1回だけ。
 */
async function claimDaily(db: D1Database, slot: string, nowIso: string): Promise<{ claimed: boolean; previous: string | null }> {
  const prev = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(DAILY_KEY).first<{ value: string }>()
  const res = await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE settings.value < excluded.value`,
    )
    .bind(DAILY_KEY, slot, nowIso)
    .run()
  return { claimed: (res.meta.changes ?? 0) > 0, previous: prev?.value ?? null }
}

async function releaseDaily(db: D1Database, slot: string, previous: string | null, nowIso: string): Promise<void> {
  if (previous === null) {
    await db.prepare('DELETE FROM settings WHERE key = ? AND value = ?').bind(DAILY_KEY, slot).run()
  } else {
    await db.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?').bind(previous, nowIso, DAILY_KEY, slot).run()
  }
}

async function runDaily(env: AppEnv, now: Date): Promise<void> {
  const review = await reviewAllRanks(env.DB, now, 'daily_review')
  const relinked = await enqueueRelink(env.DB, now)
  console.log(JSON.stringify({ event: 'member-card.daily', slot: dailySlot(now), ...review, relinked }))
}

/**
 * 5分ごとのCronから呼ばれる。日次の処理は、日本時間3:00を過ぎて最初の回に1日1回だけ動く。
 * 3:00の回を取りこぼしても、次の回で追いつく。
 */
export async function runScheduled(cron: string, env: AppEnv, port: HarnessPort | null, now: Date): Promise<void> {
  const nowIso = now.toISOString()
  const slot = dailySlot(now)
  if (cron === LEGACY_DAILY_CRON) {
    await runDaily(env, now)
    await claimDaily(env.DB, slot, nowIso)
  } else {
    const { claimed, previous } = await claimDaily(env.DB, slot, nowIso)
    if (claimed) {
      try {
        await runDaily(env, now)
      } catch (e) {
        // 失敗したら記録を戻し、次の回でやり直す
        await releaseDaily(env.DB, slot, previous, nowIso)
        console.log(JSON.stringify({ event: 'member-card.daily_failed', slot, error: String(e) }))
      }
    }
  }
  const summary = await processOutbox(env, port, now, { limit: 100 })
  console.log(JSON.stringify({ event: 'member-card.outbox', cron, ...summary }))
}
