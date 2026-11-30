import { pt, yen } from '../../shared/api'
import { ErrorBox, useApi } from '../ui'

interface Dash {
  monthStart: string
  members: number
  newMembersThisMonth: number
  pointsEarnedThisMonth: number
  pointsRedeemedThisMonth: number
  visitsThisMonth: number
  salesThisMonth: number
  rankDistribution: { id: string; name: string; members: number }[]
  harness: { dryRun: boolean; pending: number; failed: number }
}

export function Dashboard({ go }: { go: (t: any) => void }) {
  const { data, error } = useApi<Dash>('/admin/dashboard')
  if (error) return <ErrorBox error={error} />
  if (!data) return <p class="muted">読み込み中…</p>
  const stats: [string, string][] = [
    ['会員数', `${data.members.toLocaleString('ja-JP')}人`],
    ['今月の新規会員', `${data.newMembersThisMonth.toLocaleString('ja-JP')}人`],
    ['今月の付与ポイント', pt(data.pointsEarnedThisMonth)],
    ['今月の利用ポイント', pt(data.pointsRedeemedThisMonth)],
    ['今月の来店回数', `${data.visitsThisMonth.toLocaleString('ja-JP')}回`],
    ['今月の売上合計', yen(data.salesThisMonth)],
  ]
  return (
    <div>
      {data.harness.dryRun && (
        <div class="notice">
          L Harness連携は確認モード（DRY_RUN）です。L Harnessには書き込まず、内容を記録だけしています。
        </div>
      )}
      {data.harness.failed > 0 && (
        <div class="error">
          L Harnessへの送信に失敗したものが {data.harness.failed} 件あります。{' '}
          <a href="#" onClick={e => (e.preventDefault(), go('harness'))}>連携の状態を見る</a>
        </div>
      )}
      <p class="muted">今月 = {data.monthStart} から（日本時間）</p>
      <div class="grid">
        {stats.map(([label, value]) => (
          <div class="stat">
            <div class="label">{label}</div>
            <div class="value">{value}</div>
          </div>
        ))}
      </div>
      <h2>ランク別の会員数</h2>
      <div class="grid">
        {data.rankDistribution.map(r => (
          <div class="stat">
            <div class="label">{r.name}</div>
            <div class="value">{r.members.toLocaleString('ja-JP')}人</div>
          </div>
        ))}
      </div>
      <h2>L Harness連携</h2>
      <p>
        送信待ち {data.harness.pending} 件 ／ 失敗 {data.harness.failed} 件{' '}
        <a href="#" onClick={e => (e.preventDefault(), go('harness'))}>詳しく</a>
      </p>
    </div>
  )
}
