import { rankWindowStartDate, rankWindowStartIso } from '../lib/time'
import type { RankCombination } from './settings'

export interface Rank {
  id: string
  name: string
  sortOrder: number
  minVisits: number | null
  minPurchase: number | null
  multiplierPct: number
  harnessTagId: string | null
  /** L Harness（LINE）のリッチメニューID。null ならお店共通のメニュー */
  harnessRichMenuId: string | null
  /** カードの見た目（null は既定値） */
  cardLabel: string | null
  cardColorFrom: string | null
  cardColorTo: string | null
  cardTextColor: string | null
  cardImageId: string | null
  benefits: string | null
}

export interface RankStats {
  /** 直近1年の来店回数 */
  visits: number
  /** 直近1年の購入金額 */
  purchase: number
}

interface RankRow {
  id: string
  name: string
  sort_order: number
  min_visits: number | null
  min_purchase: number | null
  multiplier_pct: number
  harness_tag_id: string | null
  harness_rich_menu_id?: string | null
  card_label?: string | null
  card_color_from?: string | null
  card_color_to?: string | null
  card_text_color?: string | null
  card_image_id?: string | null
  benefits?: string | null
}

export function rowToRank(r: RankRow): Rank {
  return {
    id: r.id,
    name: r.name,
    sortOrder: r.sort_order,
    minVisits: r.min_visits,
    minPurchase: r.min_purchase,
    multiplierPct: r.multiplier_pct,
    harnessTagId: r.harness_tag_id,
    harnessRichMenuId: r.harness_rich_menu_id ?? null,
    cardLabel: r.card_label ?? null,
    cardColorFrom: r.card_color_from ?? null,
    cardColorTo: r.card_color_to ?? null,
    cardTextColor: r.card_text_color ?? null,
    cardImageId: r.card_image_id ?? null,
    benefits: r.benefits ?? null,
  }
}

export async function listRanks(db: D1Database): Promise<Rank[]> {
  const { results } = await db.prepare('SELECT * FROM ranks ORDER BY sort_order').all<RankRow>()
  return results.map(rowToRank)
}

/** ランクの条件を満たすか。条件が1つもないランクは（いちばん下のランクを除き）誰も満たさない。 */
export function qualifies(rank: Rank, stats: RankStats, mode: RankCombination): boolean {
  const conds: boolean[] = []
  if (rank.minVisits !== null) conds.push(stats.visits >= rank.minVisits)
  if (rank.minPurchase !== null) conds.push(stats.purchase >= rank.minPurchase)
  if (conds.length === 0) return false
  return mode === 'and' ? conds.every(Boolean) : conds.some(Boolean)
}

/** 条件を満たす最上位のランク。どれも満たさなければいちばん下のランク。 */
export function evaluateRank(ranks: Rank[], stats: RankStats, mode: RankCombination): Rank {
  const sorted = [...ranks].sort((a, b) => a.sortOrder - b.sortOrder)
  if (sorted.length === 0) throw new Error('ランクが定義されていません。')
  let result = sorted[0]
  for (const r of sorted.slice(1)) if (qualifies(r, stats, mode)) result = r
  return result
}

export interface NextRankProgress {
  rank: Rank
  /** あと何回の来店で届くか（条件がなければ null） */
  remainingVisits: number | null
  /** あと何円の購入で届くか（条件がなければ null） */
  remainingPurchase: number | null
  combination: RankCombination
}

/** 今のランクのひとつ上までの残り */
export function nextRankProgress(
  ranks: Rank[],
  current: Rank,
  stats: RankStats,
  mode: RankCombination,
): NextRankProgress | null {
  const next = [...ranks].sort((a, b) => a.sortOrder - b.sortOrder).find(r => r.sortOrder > current.sortOrder)
  if (!next) return null
  return {
    rank: next,
    remainingVisits: next.minVisits === null ? null : Math.max(0, next.minVisits - stats.visits),
    remainingPurchase: next.minPurchase === null ? null : Math.max(0, next.minPurchase - stats.purchase),
    combination: mode,
  }
}

/** 直近1年の来店回数（会員×店舗×日で1回）と購入金額（加算時の会計金額の合計） */
export async function getStats12m(db: D1Database, memberId: string, now: Date): Promise<RankStats> {
  const [v, p] = await db.batch<{ n: number }>([
    db.prepare('SELECT COUNT(*) AS n FROM visits WHERE member_id = ? AND visit_date >= ?').bind(memberId, rankWindowStartDate(now)),
    db
      .prepare("SELECT COALESCE(SUM(amount_yen), 0) AS n FROM point_transactions WHERE member_id = ? AND type = 'earn' AND reversed_by IS NULL AND created_at >= ?")
      .bind(memberId, rankWindowStartIso(now)),
  ])
  return { visits: v.results[0]?.n ?? 0, purchase: p.results[0]?.n ?? 0 }
}

export function multiplierLabel(pct: number): string {
  return String(pct / 100)
}
