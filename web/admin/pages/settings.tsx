import { useEffect, useState } from 'preact/hooks'
import { api } from '../../shared/api'
import { ErrorBox, errText, useApi } from '../ui'

interface Settings {
  yenPerPoint: number
  redeemMaxPerTx: number
  rankCombination: 'or' | 'and'
  rankupMessageEnabled: boolean
  rankupMessageTemplate: string
}

interface Env {
  dryRun: boolean
  harnessConfigProblem: string | null
  lineAccountId: string | null
  webhookEnabled: boolean
  qrTtlSeconds: number
}

export function SettingsPage() {
  const { data, error, setData } = useApi<{ settings: Settings; environment: Env }>('/admin/settings')
  const [s, setS] = useState<Settings | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => {
    if (data) setS(data.settings)
  }, [data])
  if (error) return <ErrorBox error={error} />
  if (!data || !s) return <p class="muted">読み込み中…</p>
  const env = data.environment

  const save = async () => {
    setMsg(null)
    try {
      const r = await api<{ settings: Settings }>('/admin/settings', {
        method: 'PUT',
        body: {
          yenPerPoint: s.yenPerPoint,
          redeemMaxPerTx: s.redeemMaxPerTx,
          rankupMessageEnabled: s.rankupMessageEnabled,
          rankupMessageTemplate: s.rankupMessageTemplate,
        },
      })
      setData({ settings: r.settings, environment: env })
      setMsg({ ok: true, text: '保存しました。' })
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    }
  }

  return (
    <div>
      <div class="card" style={{ maxWidth: 640 }}>
        <h2 style={{ marginTop: 0 }}>ポイント</h2>
        <label>何円で1ポイントにするか（1ポイント未満は切り捨て）</label>
        <input type="number" min={1} value={s.yenPerPoint} onInput={e => setS({ ...s, yenPerPoint: Number((e.target as HTMLInputElement).value) })} />
        <label>1回に利用できるポイントの上限</label>
        <input type="number" min={1} value={s.redeemMaxPerTx} onInput={e => setS({ ...s, redeemMaxPerTx: Number((e.target as HTMLInputElement).value) })} />
        <p class="muted">ポイントの有効期限はありません。QRの有効期限は {env.qrTtlSeconds} 秒（変更は wrangler.jsonc の QR_TTL_SECONDS）。</p>

        <h2>ランクアップのお知らせ</h2>
        <label class="row" style={{ color: 'var(--text)' }}>
          <input type="checkbox" checked={s.rankupMessageEnabled} onChange={e => setS({ ...s, rankupMessageEnabled: (e.target as HTMLInputElement).checked })} />
          ランクが上がったとき、L Harness経由でLINEにお知らせを送る
        </label>
        <label>文面（{'{name}'} = 表示名、{'{rank}'} = 新しいランク、{'{multiplier}'} = 倍率）</label>
        <textarea maxLength={500} value={s.rankupMessageTemplate} onInput={e => setS({ ...s, rankupMessageTemplate: (e.target as HTMLTextAreaElement).value })} />
        <p class="muted">確認モード（DRY_RUN）の間は送らず、送る内容だけを記録します。</p>
        {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
        <button class="primary" onClick={save}>保存</button>
      </div>

      <div class="card" style={{ maxWidth: 640 }}>
        <h2 style={{ marginTop: 0 }}>L Harness連携の設定（変更は wrangler.jsonc / secret）</h2>
        <ul>
          <li>確認モード（DRY_RUN）：{env.dryRun ? 'オン（書き込まない）' : 'オフ（書き込む）'}</li>
          <li>接続設定：{env.harnessConfigProblem ?? 'OK'}</li>
          <li>LINEアカウントID：{env.lineAccountId ?? '未設定'}</li>
          <li>送信Webhook（friend_add）の受け取り：{env.webhookEnabled ? 'オン' : 'オフ'}</li>
        </ul>
      </div>
    </div>
  )
}
