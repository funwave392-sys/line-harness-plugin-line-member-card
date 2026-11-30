import { describe, expect, it } from 'vitest'
import { reviewAllRanks } from '../src/domain/points'
import { evaluateRank, type Rank } from '../src/domain/ranks'
import { runScheduled } from '../src/jobs/scheduled'
import { addDays, memberByUser, setup, visit } from './helpers'

const NO_DESIGN = {
  harnessRichMenuId: null,
  cardLabel: null,
  cardColorFrom: null,
  cardColorTo: null,
  cardTextColor: null,
  cardImageId: null,
  benefits: null,
}

const RANKS: Rank[] = [
  { id: 'none', name: 'ランクなし', sortOrder: 0, minVisits: 0, minPurchase: 0, multiplierPct: 100, harnessTagId: null, ...NO_DESIGN },
  { id: 'bronze', name: 'ブロンズ', sortOrder: 1, minVisits: 3, minPurchase: 10000, multiplierPct: 100, harnessTagId: null, ...NO_DESIGN },
  { id: 'silver', name: 'シルバー', sortOrder: 2, minVisits: 5, minPurchase: 30000, multiplierPct: 120, harnessTagId: null, ...NO_DESIGN },
  { id: 'gold', name: 'ゴールド', sortOrder: 3, minVisits: 15, minPurchase: 100000, multiplierPct: 150, harnessTagId: null, ...NO_DESIGN },
]

describe('ランク判定（計算）', () => {
  it('どちらか（or）', () => {
    expect(evaluateRank(RANKS, { visits: 2, purchase: 9999 }, 'or').id).toBe('none')
    expect(evaluateRank(RANKS, { visits: 3, purchase: 0 }, 'or').id).toBe('bronze')
    expect(evaluateRank(RANKS, { visits: 0, purchase: 30000 }, 'or').id).toBe('silver')
    expect(evaluateRank(RANKS, { visits: 15, purchase: 0 }, 'or').id).toBe('gold')
  })
  it('両方（and）', () => {
    expect(evaluateRank(RANKS, { visits: 15, purchase: 0 }, 'and').id).toBe('none')
    expect(evaluateRank(RANKS, { visits: 5, purchase: 30000 }, 'and').id).toBe('silver')
  })
})

describe('ランクの昇格と降格', () => {
  it('来店3回でブロンズに昇格（同じ日の重複は数えない）', async () => {
    const t = await setup()
    const s = await t.memberSession(30)
    await visit(t, s, 100)
    await visit(t, s, 100) // 同じ日
    await addDays(t, 1)
    const b = await visit(t, s, 100)
    expect(b.body.member.rank.id).toBe('none')
    await addDays(t, 1)
    const c = await visit(t, s, 100)
    expect(c.body.member.rank.id).toBe('bronze')
    expect(c.body.rankChange).toMatchObject({ direction: 'up' })
  })

  it('ゴールドまで上がり、1年たって実績がなくなると日次の見直しで降格し、履歴に残る', async () => {
    const t = await setup()
    const s = await t.memberSession(31)
    const r = await visit(t, s, 100000)
    expect(r.body.member.rank.id).toBe('gold')

    // 半年後: まだ直近1年の範囲なので変わらない
    await addDays(t, 180)
    await reviewAllRanks(t.db, t.clock.now, 'daily_review')
    expect((await memberByUser(t, 31)).rank_id).toBe('gold')

    // 1年と1日後: 直近1年の実績が0 → ランクなしへ降格
    await addDays(t, 186)
    const result = await reviewAllRanks(t.db, t.clock.now, 'daily_review')
    expect(result).toMatchObject({ changed: 1, down: 1 })
    expect((await memberByUser(t, 31)).rank_id).toBe('none')
    const { results } = await t.db.prepare('SELECT * FROM rank_changes ORDER BY created_at').all<any>()
    expect(results.map(r => [r.from_rank_id, r.to_rank_id, r.direction, r.reason])).toEqual([
      ['none', 'gold', 'up', 'transaction'],
      ['gold', 'none', 'down', 'daily_review'],
    ])
  })

  it('会計のときは下がらない（降格は日次の見直しだけ）', async () => {
    const t = await setup()
    const s = await t.memberSession(32)
    await visit(t, s, 30000) // シルバー
    await addDays(t, 400)
    const r = await visit(t, s, 100) // 直近1年は100円・1回 → 判定上はランクなしだが会計では下げない
    expect(r.body.member.rank.id).toBe('silver')
    expect(r.body.rankChange).toBeNull()
  })

  it('日次のCron（0 18 * * *）でランクを見直す', async () => {
    const t = await setup()
    const s = await t.memberSession(33)
    await visit(t, s, 30000)
    await addDays(t, 366)
    await runScheduled('0 18 * * *', t.env, t.harness, t.clock.now)
    expect((await memberByUser(t, 33)).rank_id).toBe('none')
  })

  it('ランク設定を変えたあと「今すぐ見直す」で反映し、操作ログに残る', async () => {
    const t = await setup()
    const s = await t.memberSession(34)
    await visit(t, s, 5000)
    expect((await memberByUser(t, 34)).rank_id).toBe('none')
    const ranks = ((await (await t.req('/api/admin/ranks', { cookie: t.ownerCookie })).json()) as any).ranks
    ranks.find((r: any) => r.id === 'bronze').minPurchase = 5000
    const put = await t.req('/api/admin/ranks', { method: 'PUT', cookie: t.ownerCookie, json: { ranks, combination: 'or' } })
    expect(put.status).toBe(200)
    const rev = await t.req('/api/admin/ranks/review', { method: 'POST', cookie: t.ownerCookie, json: {} })
    expect(((await rev.json()) as any).up).toBe(1)
    expect((await memberByUser(t, 34)).rank_id).toBe('bronze')
    const logs = await t.db.prepare("SELECT action FROM audit_logs WHERE action LIKE 'ranks.%' ORDER BY created_at").all<any>()
    expect(logs.results.map(l => l.action)).toEqual(['ranks.updated', 'ranks.reviewed'])
  })
})
