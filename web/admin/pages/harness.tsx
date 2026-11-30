import { useState } from 'preact/hooks'
import { api, dateTime } from '../../shared/api'
import { ErrorBox, errText, HARNESS_STATUS, Json, StatusBadge, useApi } from '../ui'

interface Data {
  config: { dryRun: boolean; problem: string | null; apiHost: string | null; lineAccountId: string | null; webhookEnabled: boolean }
  counts: Record<string, number>
  membersNotFound: number
  jobs: {
    id: string
    memberId: string
    displayName: string | null
    kind: string
    trigger: string
    status: string
    attempts: number
    lastError: string | null
    result: unknown
    nextAttemptAt: string
    updatedAt: string
  }[]
}

export function HarnessPage({ openMember }: { openMember: (id: string) => void }) {
  const [status, setStatus] = useState('')
  const { data, error, reload } = useApi<Data>(`/admin/harness${status ? `?status=${status}` : ''}`)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const act = async (path: string, body: unknown, label: string) => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await api<{ requeued?: number; summary: Record<string, number> }>(path, { body })
      const s = r.summary
      setMsg({
        ok: true,
        text: `${label}：${r.requeued !== undefined ? `${r.requeued}件を送信待ちに戻し、` : ''}${s.processed}件を処理（送信${s.sent}・確認モード記録${s.dryRun}・スキップ${s.skipped}・再送予定${s.retried}・失敗${s.failed}）`,
      })
      await reload()
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    } finally {
      setBusy(false)
    }
  }

  if (error) return <ErrorBox error={error} />
  if (!data) return <p class="muted">読み込み中…</p>
  const c = data.config

  return (
    <div>
      {c.dryRun && <div class="notice">確認モード（DRY_RUN）です。L Harnessには書き込まず、「どの友だちに、どのタグを付け外しし、何を書き込むか」を記録しています。</div>}
      {c.problem && <div class="notice">接続設定：{c.problem}</div>}
      <div class="card">
        <p style={{ marginTop: 0 }}>
          接続先 {c.apiHost ?? '未設定'} ／ LINEアカウントID {c.lineAccountId ?? '未設定'} ／ 送信Webhook受け取り {c.webhookEnabled ? 'オン' : 'オフ'} ／
          L Harnessの友だちにいない会員 {data.membersNotFound}人
        </p>
        <div class="grid">
          {Object.entries(HARNESS_STATUS).map(([k, label]) => (
            <div class="stat">
              <div class="label">{label}</div>
              <div class="value" style={{ color: k === 'failed' && data.counts[k] ? 'var(--danger)' : undefined }}>{data.counts[k] ?? 0}</div>
            </div>
          ))}
        </div>
        {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
        <div class="row" style={{ marginTop: 12 }}>
          <button class="primary" disabled={busy || !data.counts.failed} onClick={() => act('/admin/harness/retry', {}, '失敗分を再送')}>
            失敗分をすべて再送
          </button>
          <button disabled={busy} onClick={() => act('/admin/harness/process', {}, '送信待ちを処理')}>送信待ちを今すぐ処理</button>
          <span class="grow" />
          <select value={status} onChange={e => setStatus((e.target as HTMLSelectElement).value)} style={{ maxWidth: 220 }}>
            <option value="">すべての状態</option>
            {Object.entries(HARNESS_STATUS).map(([k, v]) => <option value={k}>{v}</option>)}
          </select>
        </div>
      </div>

      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr><th>更新</th><th>会員</th><th>種類</th><th>きっかけ</th><th>状態</th><th>回数</th><th>内容・エラー</th><th /></tr></thead>
            <tbody>
              {data.jobs.map(j => (
                <tr>
                  <td>{dateTime(j.updatedAt)}</td>
                  <td><a href="#" onClick={e => (e.preventDefault(), openMember(j.memberId))}>{j.displayName ?? j.memberId.slice(0, 8)}</a></td>
                  <td>{j.kind === 'sync_member' ? '友だち情報・タグ' : 'お知らせ'}</td>
                  <td>{j.trigger}</td>
                  <td><StatusBadge status={j.status} /></td>
                  <td>{j.attempts}</td>
                  <td class="wrap-cell">
                    {j.lastError && <div class="error">{j.lastError}</div>}
                    {j.status === 'pending' && j.attempts > 0 && <div class="muted">次の再送 {dateTime(j.nextAttemptAt)}</div>}
                    {j.result ? <Json value={j.result} /> : null}
                  </td>
                  <td>
                    {j.status === 'failed' && (
                      <button class="small" disabled={busy} onClick={() => act('/admin/harness/retry', { ids: [j.id] }, '再送')}>再送</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
