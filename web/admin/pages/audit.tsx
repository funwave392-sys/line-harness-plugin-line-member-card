import { useState } from 'preact/hooks'
import { dateTime } from '../../shared/api'
import { ErrorBox, Json, useApi } from '../ui'

const ACTION_LABEL: Record<string, string> = {
  'auth.login': 'ログイン',
  'auth.password_changed': 'パスワード変更',
  'member.points_adjusted': 'ポイント手動調整',
  'member.harness_resync': 'L Harnessへの反映やり直し',
  'members.csv_exported': '会員CSV出力',
  'ranks.updated': 'ランク設定の変更',
  'design.updated': 'デザインの変更',
  'design.asset_uploaded': 'デザイン画像の追加',
  'ranks.reviewed': 'ランクの見直し',
  'settings.updated': 'ポイント設定の変更',
  'store.created': '店舗の追加',
  'store.updated': '店舗の変更',
  'store.suspended': '店舗の停止',
  'staff.created': 'スタッフの追加',
  'staff.updated': 'スタッフの変更',
  'staff.suspended': 'スタッフの停止',
  'harness.retried': 'L Harness送信の再送',
  'points_api.earned': '外部からのポイント加算',
  'points_api.reversed': '外部からのポイント取り消し',
}

interface Item {
  id: string
  createdAt: string
  staffLoginId: string | null
  staffName: string | null
  action: string
  targetType: string | null
  targetId: string | null
  detail: unknown
}

export function AuditPage() {
  const [page, setPage] = useState(1)
  const { data, error } = useApi<{ items: Item[] }>(`/admin/audit?page=${page}`)
  return (
    <div class="card">
      <ErrorBox error={error} />
      <div class="table-wrap">
        <table>
          <thead><tr><th>日時</th><th>誰が</th><th>何をしたか</th><th>対象</th><th>内容</th></tr></thead>
          <tbody>
            {(data?.items ?? []).map(a => (
              <tr>
                <td>{dateTime(a.createdAt)}</td>
                <td>{a.staffName ?? '-'}（{a.staffLoginId ?? 'system'}）</td>
                <td>{ACTION_LABEL[a.action] ?? a.action}</td>
                <td>{a.targetType ? `${a.targetType}:${a.targetId}` : '-'}</td>
                <td class="wrap-cell">{a.detail ? <Json value={a.detail} /> : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="row" style={{ marginTop: 10 }}>
        <button class="small" disabled={page <= 1} onClick={() => setPage(page - 1)}>新しい方へ</button>
        <span class="muted">{page} ページ</span>
        <button class="small" disabled={(data?.items.length ?? 0) < 100} onClick={() => setPage(page + 1)}>古い方へ</button>
      </div>
    </div>
  )
}
