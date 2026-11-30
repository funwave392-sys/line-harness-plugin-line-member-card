const JST_OFFSET_MS = 9 * 60 * 60 * 1000

/** 日本時間の日付 YYYY-MM-DD */
export function jstDate(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10)
}

/** 日本時間の今月1日 0:00 を UTC の ISO 文字列で */
export function jstMonthStartIso(d: Date): string {
  const j = new Date(d.getTime() + JST_OFFSET_MS)
  const start = Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), 1) - JST_OFFSET_MS
  return new Date(start).toISOString()
}

export function jstMonthStartDate(d: Date): string {
  return jstDate(new Date(jstMonthStartIso(d)))
}

/**
 * ランク判定の期間（直近1年）の初日。今日を含む365日間。
 * 例: 今日が 2026-11-16 なら 2025-11-17 以降が対象。
 */
export function rankWindowStartDate(d: Date): string {
  const today = jstDate(d)
  const t = Date.parse(`${today}T00:00:00Z`) - 364 * 24 * 60 * 60 * 1000
  return new Date(t).toISOString().slice(0, 10)
}

/** rankWindowStartDate の 0:00（日本時間）を UTC ISO で */
export function rankWindowStartIso(d: Date): string {
  return new Date(Date.parse(`${rankWindowStartDate(d)}T00:00:00Z`) - JST_OFFSET_MS).toISOString()
}

export function addMinutesIso(d: Date, minutes: number): string {
  return new Date(d.getTime() + minutes * 60_000).toISOString()
}
