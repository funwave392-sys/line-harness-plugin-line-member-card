import { useCallback, useEffect, useState } from 'preact/hooks'
import { api, ApiError } from '../shared/api'

/** GET してデータを持つ。reload で読み直し。 */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const reload = useCallback(async () => {
    if (!path) return
    setLoading(true)
    setError(null)
    try {
      setData(await api<T>(path))
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [path])
  useEffect(() => {
    void reload()
  }, [reload])
  return { data, error, loading, reload, setData }
}

export function ErrorBox({ error }: { error: string | null }) {
  return error ? <div class="error">{error}</div> : null
}

export function errText(e: unknown): string {
  return e instanceof ApiError ? e.message : String(e)
}

export const HARNESS_STATUS: Record<string, string> = {
  pending: '送信待ち',
  processing: '処理中',
  sent: '送信済み',
  dry_run: '確認モードで記録',
  skipped: 'スキップ',
  failed: '失敗',
}

export const MEMBER_HARNESS: Record<string, string> = {
  linked: '連携済み',
  not_found: '友だちにいない',
  unknown: '未確認',
}

export function StatusBadge({ status }: { status: string }) {
  return <span class={`badge st-${status}`}>{HARNESS_STATUS[status] ?? status}</span>
}

export function RankBadge({ id, name }: { id: string; name: string }) {
  return <span class={`badge rank-${id}`}>{name}</span>
}

export function Json({ value }: { value: unknown }) {
  return <pre class="json">{JSON.stringify(value, null, 2)}</pre>
}
