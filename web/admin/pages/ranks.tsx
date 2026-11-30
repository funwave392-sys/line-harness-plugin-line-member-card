import { useEffect, useState } from 'preact/hooks'
import { api } from '../../shared/api'
import { ErrorBox, errText, useApi } from '../ui'

interface Rank {
  id: string
  name: string
  sortOrder: number
  minVisits: number | null
  minPurchase: number | null
  multiplierPct: number
  harnessTagId: string | null
  harnessRichMenuId: string | null
}

const numOrNull = (s: string) => (s.trim() === '' ? null : Number(s))

export function RanksPage() {
  const { data, error, setData } = useApi<{ ranks: Rank[]; combination: 'or' | 'and' }>('/admin/ranks')
  const [ranks, setRanks] = useState<Rank[]>([])
  const [combination, setCombination] = useState<'or' | 'and'>('or')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (data) {
      setRanks(data.ranks)
      setCombination(data.combination)
    }
  }, [data])

  if (error) return <ErrorBox error={error} />
  if (!data) return <p class="muted">読み込み中…</p>

  const update = (i: number, patch: Partial<Rank>) => setRanks(ranks.map((r, j) => (j === i ? { ...r, ...patch } : r)))

  const save = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await api<{ ranks: Rank[]; combination: 'or' | 'and'; richMenuResync: string[] }>('/admin/ranks', {
        method: 'PUT',
        body: {
          combination,
          ranks: ranks.map(r => ({
            id: r.id,
            name: r.name,
            minVisits: r.minVisits,
            minPurchase: r.minPurchase,
            multiplierPct: r.multiplierPct,
            harnessTagId: r.harnessTagId || null,
            harnessRichMenuId: r.harnessRichMenuId || null,
          })),
        },
      })
      setData(r)
      const menuNote = r.richMenuResync.length > 0 ? 'リッチメニューを変えたランクの会員は、L Harnessで順にメニューを切り替えます。' : ''
      setMsg({ ok: true, text: `保存しました。すでにいる会員のランクは、毎日の見直し（日本時間3時）か「今すぐ見直す」で反映されます。${menuNote}` })
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    } finally {
      setBusy(false)
    }
  }

  const review = async () => {
    if (!confirm('全会員のランクを今の設定で見直します。下がる会員もいます。よろしいですか？')) return
    setBusy(true)
    try {
      const r = await api<{ checked: number; changed: number; up: number; down: number }>('/admin/ranks/review', { body: {} })
      setMsg({ ok: true, text: `${r.checked}人を確認し、${r.changed}人のランクを変更しました（昇格${r.up}・降格${r.down}）。` })
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <div class="card">
        <p class="muted" style={{ marginTop: 0 }}>
          条件は<strong>直近1年</strong>の来店回数（同じ日・同じ店舗は1回）と購入金額で判定します。お会計のときは上がるだけで、下がるのは毎日の見直しのときです。
          いちばん下のランクは条件にかかわらず全員が対象です。空欄の条件は使いません。
        </p>
        <label>条件の組み合わせ</label>
        <select value={combination} onChange={e => setCombination((e.target as HTMLSelectElement).value as 'or' | 'and')} style={{ maxWidth: 360 }}>
          <option value="or">どちらか一方を満たせば上がる</option>
          <option value="and">両方を満たしたら上がる</option>
        </select>
        <div class="table-wrap" style={{ marginTop: 12 }}>
          <table>
            <thead>
              <tr><th>ランク名</th><th>来店回数（以上）</th><th>購入金額・円（以上）</th><th>ポイント倍率（%）</th><th>L HarnessのタグID</th><th>リッチメニューID</th></tr>
            </thead>
            <tbody>
              {ranks.map((r, i) => (
                <tr>
                  <td><input value={r.name} onInput={e => update(i, { name: (e.target as HTMLInputElement).value })} /></td>
                  <td>
                    <input type="number" min={0} disabled={i === 0} value={r.minVisits ?? ''}
                      onInput={e => update(i, { minVisits: numOrNull((e.target as HTMLInputElement).value) })} />
                  </td>
                  <td>
                    <input type="number" min={0} disabled={i === 0} value={r.minPurchase ?? ''}
                      onInput={e => update(i, { minPurchase: numOrNull((e.target as HTMLInputElement).value) })} />
                  </td>
                  <td>
                    <input type="number" min={100} max={1000} value={r.multiplierPct}
                      onInput={e => update(i, { multiplierPct: Number((e.target as HTMLInputElement).value) })} />
                  </td>
                  <td>
                    <input value={r.harnessTagId ?? ''} placeholder="未設定ならタグは付けない"
                      onInput={e => update(i, { harnessTagId: (e.target as HTMLInputElement).value.trim() || null })} />
                  </td>
                  <td>
                    <input value={r.harnessRichMenuId ?? ''} placeholder="未設定ならお店共通のメニュー"
                      onInput={e => update(i, { harnessRichMenuId: (e.target as HTMLInputElement).value.trim() || null })} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p class="muted">倍率は100 = 1倍、120 = 1.2倍。お会計の倍率は、そのお会計の前のランクで計算します。</p>
        <p class="muted">
          リッチメニューIDは、L Harnessの「リッチメニュー」に表示される <code>richmenu-</code> で始まるIDです。ランクが変わると、その会員のメニューを自動で切り替えます。
          空欄のランクは、お店共通（全員のデフォルト）のメニューになります。作り方は説明書の「ランク別リッチメニュー」を見てください。
        </p>
        {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
        <div class="row">
          <button class="primary" disabled={busy} onClick={save}>保存</button>
          <button disabled={busy} onClick={review}>今すぐ全会員を見直す</button>
        </div>
      </div>
    </div>
  )
}
