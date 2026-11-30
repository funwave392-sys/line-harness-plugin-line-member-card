export type RankCombination = 'or' | 'and'

export interface Settings {
  /** 何円で1ポイントか */
  yenPerPoint: number
  /** 1回の利用（減算）の上限ポイント */
  redeemMaxPerTx: number
  /** ランク条件の組み合わせ: or=どちらか / and=両方 */
  rankCombination: RankCombination
  rankupMessageEnabled: boolean
  /** {name} {rank} {multiplier} を置き換える */
  rankupMessageTemplate: string
}

export const DEFAULT_SETTINGS: Settings = {
  yenPerPoint: 100,
  redeemMaxPerTx: 100000,
  rankCombination: 'or',
  rankupMessageEnabled: false,
  rankupMessageTemplate: '{name}さま、会員ランクが「{rank}」になりました。',
}

const KEY_MAP: Record<keyof Settings, string> = {
  yenPerPoint: 'yen_per_point',
  redeemMaxPerTx: 'redeem_max_per_tx',
  rankCombination: 'rank_combination',
  rankupMessageEnabled: 'rankup_message_enabled',
  rankupMessageTemplate: 'rankup_message_template',
}

export async function getSettings(db: D1Database): Promise<Settings> {
  const { results } = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>()
  const byKey = new Map(results.map(r => [r.key, r.value]))
  const out = { ...DEFAULT_SETTINGS } as Record<string, unknown>
  for (const [field, key] of Object.entries(KEY_MAP)) {
    const raw = byKey.get(key)
    if (raw === undefined) continue
    try {
      out[field] = JSON.parse(raw)
    } catch {
      // 壊れた値は既定値のまま
    }
  }
  return out as unknown as Settings
}

export function settingsStatements(db: D1Database, patch: Partial<Settings>, nowIso: string): D1PreparedStatement[] {
  return Object.entries(patch).map(([field, value]) =>
    db
      .prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .bind(KEY_MAP[field as keyof Settings], JSON.stringify(value), nowIso),
  )
}

export function renderRankupMessage(template: string, vars: { name: string; rank: string; multiplier: string }): string {
  return template
    .replaceAll('{name}', vars.name)
    .replaceAll('{rank}', vars.rank)
    .replaceAll('{multiplier}', vars.multiplier)
}
