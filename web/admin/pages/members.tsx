import { useState } from 'preact/hooks'
import { api, dateTime, pt, TX_LABEL, yen } from '../../shared/api'
import { ErrorBox, errText, Json, MEMBER_HARNESS, RankBadge, StatusBadge, useApi } from '../ui'

interface MemberRow {
  id: string
  displayName: string | null
  balance: number
  rankId: string
  rankName: string
  visitCountTotal: number
  purchaseTotal: number
  lastVisitDate: string | null
  harnessStatus: string
  createdAt: string
}

interface Filters {
  q: string
  rankId: string
  storeId: string
  lastVisitFrom: string
  lastVisitTo: string
  harnessStatus: string
}

const EMPTY: Filters = { q: '', rankId: '', storeId: '', lastVisitFrom: '', lastVisitTo: '', harnessStatus: '' }

function toQuery(f: Filters, page?: number) {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(f)) if (v) p.set(k, v)
  if (page) p.set('page', String(page))
  return p.toString()
}

export function Members({ open }: { open: (id: string) => void }) {
  const [form, setForm] = useState<Filters>(EMPTY)
  const [applied, setApplied] = useState<Filters>(EMPTY)
  const [page, setPage] = useState(1)
  const ranks = useApi<{ ranks: { id: string; name: string }[] }>('/admin/ranks')
  const stores = useApi<{ items: { id: string; name: string }[] }>('/admin/stores')
  const list = useApi<{ items: MemberRow[]; total: number; pageSize: number }>(`/admin/members?${toQuery(applied, page)}`)
  const set = (k: keyof Filters) => (e: Event) => setForm(f => ({ ...f, [k]: (e.target as HTMLInputElement).value }))

  return (
    <div>
      <form
        class="card"
        onSubmit={e => {
          e.preventDefault()
          setPage(1)
          setApplied(form)
        }}
      >
        <div class="grid">
          <div>
            <label>検索（表示名・会員ID）</label>
            <input value={form.q} onInput={set('q')} />
          </div>
          <div>
            <label>ランク</label>
            <select value={form.rankId} onChange={set('rankId')}>
              <option value="">すべて</option>
              {ranks.data?.ranks.map(r => <option value={r.id}>{r.name}</option>)}
            </select>
          </div>
          <div>
            <label>店舗（来店した店舗）</label>
            <select value={form.storeId} onChange={set('storeId')}>
              <option value="">すべて</option>
              {stores.data?.items.map(s => <option value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div>
            <label>最終来店日（から）</label>
            <input type="date" value={form.lastVisitFrom} onInput={set('lastVisitFrom')} />
          </div>
          <div>
            <label>最終来店日（まで）</label>
            <input type="date" value={form.lastVisitTo} onInput={set('lastVisitTo')} />
          </div>
          <div>
            <label>L Harness連携</label>
            <select value={form.harnessStatus} onChange={set('harnessStatus')}>
              <option value="">すべて</option>
              {Object.entries(MEMBER_HARNESS).map(([k, v]) => <option value={k}>{v}</option>)}
            </select>
          </div>
        </div>
        <p />
        <div class="row">
          <button class="primary" type="submit">絞り込む</button>
          <button type="button" onClick={() => (setForm(EMPTY), setApplied(EMPTY), setPage(1))}>クリア</button>
          <span class="grow" />
          {/* 個人情報を含むため、出力は操作ログに残る */}
          <a class="btn" href={`/api/admin/members.csv?${toQuery(applied)}`}>CSV出力</a>
        </div>
      </form>

      <ErrorBox error={list.error} />
      {list.data && (
        <div class="card">
          <p class="muted">{list.data.total.toLocaleString('ja-JP')}人</p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>表示名</th>
                  <th>ランク</th>
                  <th class="num">残高</th>
                  <th class="num">来店</th>
                  <th class="num">購入金額</th>
                  <th>最終来店日</th>
                  <th>L Harness</th>
                  <th>登録日</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map(m => (
                  <tr class="clickable" onClick={() => open(m.id)}>
                    <td>{m.displayName ?? '(名前なし)'}</td>
                    <td><RankBadge id={m.rankId} name={m.rankName} /></td>
                    <td class="num">{pt(m.balance)}</td>
                    <td class="num">{m.visitCountTotal}回</td>
                    <td class="num">{yen(m.purchaseTotal)}</td>
                    <td>{m.lastVisitDate ?? '-'}</td>
                    <td>{MEMBER_HARNESS[m.harnessStatus]}</td>
                    <td>{dateTime(m.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div class="row" style={{ marginTop: 10 }}>
            <button class="small" disabled={page <= 1} onClick={() => setPage(page - 1)}>前へ</button>
            <span class="muted">{page} ページ</span>
            <button class="small" disabled={page * list.data.pageSize >= list.data.total} onClick={() => setPage(page + 1)}>次へ</button>
          </div>
        </div>
      )}
    </div>
  )
}

interface Detail {
  member: {
    id: string
    displayName: string | null
    lineUserId: string
    balance: number
    rank: { id: string; name: string; multiplier: string }
    visitCountTotal: number
    purchaseTotal: number
    lastVisitDate: string | null
    createdAt: string
    stats12m: { visits: number; purchase: number }
    nextRank: null | { name: string; remainingVisits: number | null; remainingPurchase: number | null }
    harness: { status: string; friendId: string | null; checkedAt: string | null }
  }
  transactions: {
    id: string
    createdAt: string
    type: string
    amountYen: number | null
    points: number
    balanceAfter: number
    multiplierPct: number | null
    reason: string | null
    storeName: string | null
    staffName: string | null
    staffLoginId: string | null
  }[]
  rankChanges: { createdAt: string; fromName: string; toName: string; direction: string; reason: string; visits12m: number; purchase12m: number }[]
  harnessJobs: { id: string; kind: string; trigger: string; status: string; attempts: number; lastError: string | null; result: unknown; createdAt: string; updatedAt: string }[]
}

const RC_REASON: Record<string, string> = { transaction: 'お会計', daily_review: '日次の見直し', manual_review: '手動の見直し' }

export function MemberDetail({ id, back }: { id: string; back: () => void }) {
  const { data, error, reload } = useApi<Detail>(`/admin/members/${encodeURIComponent(id)}`)
  const [points, setPoints] = useState('')
  const [reason, setReason] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  if (error) return <div><button onClick={back}>← 一覧へ</button><ErrorBox error={error} /></div>
  if (!data) return <p class="muted">読み込み中…</p>
  const m = data.member

  const adjust = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await api<{ balanceAfter: number }>(`/admin/members/${encodeURIComponent(id)}/adjust`, {
        body: { points: Number(points), reason },
      })
      setMsg({ ok: true, text: `調整しました。残高 ${pt(r.balanceAfter)}` })
      setPoints('')
      setReason('')
      await reload()
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <button onClick={back}>← 一覧へ</button>
      <div class="card" style={{ marginTop: 12 }}>
        <div class="row">
          <h2 class="grow" style={{ margin: 0 }}>{m.displayName ?? '(名前なし)'}</h2>
          <RankBadge id={m.rank.id} name={m.rank.name} />
        </div>
        <div class="grid" style={{ marginTop: 12 }}>
          <div class="stat"><div class="label">ポイント残高</div><div class="value">{pt(m.balance)}</div></div>
          <div class="stat"><div class="label">来店回数（累計）</div><div class="value">{m.visitCountTotal}回</div></div>
          <div class="stat"><div class="label">購入金額（累計）</div><div class="value">{yen(m.purchaseTotal)}</div></div>
          <div class="stat"><div class="label">直近1年</div><div class="value" style={{ fontSize: 16 }}>{m.stats12m.visits}回 ／ {yen(m.stats12m.purchase)}</div></div>
        </div>
        <p class="muted">
          倍率 {m.rank.multiplier}倍 ／ 最終来店日 {m.lastVisitDate ?? '-'} ／ 登録 {dateTime(m.createdAt)} ／ 会員ID {m.id}
          {m.nextRank && (
            <>
              <br />次の「{m.nextRank.name}」まで：
              {m.nextRank.remainingVisits !== null && ` 来店あと${m.nextRank.remainingVisits}回`}
              {m.nextRank.remainingPurchase !== null && ` 購入あと${yen(m.nextRank.remainingPurchase)}`}
            </>
          )}
        </p>
      </div>

      <div class="card">
        <h3 style={{ marginTop: 0 }}>ポイントの手動調整</h3>
        <div class="row">
          <div style={{ width: 160 }}>
            <label>ポイント（減らすときはマイナス）</label>
            <input type="number" value={points} onInput={e => setPoints((e.target as HTMLInputElement).value)} />
          </div>
          <div class="grow">
            <label>理由（必須・履歴に残ります）</label>
            <input value={reason} maxLength={200} onInput={e => setReason((e.target as HTMLInputElement).value)} />
          </div>
        </div>
        {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
        <p />
        <button class="primary" disabled={busy || !points || Number(points) === 0 || !reason.trim()} onClick={adjust}>調整する</button>
      </div>

      <div class="card">
        <div class="row">
          <h3 class="grow" style={{ margin: 0 }}>L Harnessへの反映</h3>
          <button
            class="small"
            onClick={async () => {
              try {
                await api(`/admin/members/${encodeURIComponent(id)}/resync`, { body: {} })
                setTimeout(reload, 800)
              } catch (e) {
                setMsg({ ok: false, text: errText(e) })
              }
            }}
          >
            反映をやり直す
          </button>
        </div>
        <p class="muted">
          状態：{MEMBER_HARNESS[m.harness.status]} {m.harness.friendId && `（友だちID ${m.harness.friendId}）`} ／ 最終確認 {dateTime(m.harness.checkedAt)}
        </p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>日時</th><th>種類</th><th>きっかけ</th><th>状態</th><th>回数</th><th>内容・エラー</th></tr></thead>
            <tbody>
              {data.harnessJobs.map(j => (
                <tr>
                  <td>{dateTime(j.updatedAt)}</td>
                  <td>{j.kind === 'sync_member' ? '友だち情報・タグ' : 'ランクアップのお知らせ'}</td>
                  <td>{j.trigger}</td>
                  <td><StatusBadge status={j.status} /></td>
                  <td>{j.attempts}</td>
                  <td class="wrap-cell">
                    {j.lastError && <div class="error">{j.lastError}</div>}
                    {j.result ? <Json value={j.result} /> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h3 style={{ marginTop: 0 }}>ポイント履歴</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>日時</th><th>種類</th><th class="num">会計金額</th><th class="num">ポイント</th><th class="num">残高</th><th>倍率</th><th>店舗</th><th>操作者</th><th>理由</th></tr></thead>
            <tbody>
              {data.transactions.map(t => (
                <tr>
                  <td>{dateTime(t.createdAt)}</td>
                  <td>{TX_LABEL[t.type] ?? t.type}</td>
                  <td class="num">{t.amountYen == null ? '-' : yen(t.amountYen)}</td>
                  <td class="num">{t.points > 0 ? '+' : ''}{t.points.toLocaleString('ja-JP')}</td>
                  <td class="num">{t.balanceAfter.toLocaleString('ja-JP')}</td>
                  <td>{t.multiplierPct ? `${t.multiplierPct / 100}倍` : '-'}</td>
                  <td>{t.storeName ?? '-'}</td>
                  <td>{t.staffName ? `${t.staffName}（${t.staffLoginId}）` : '-'}</td>
                  <td class="wrap-cell">{t.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h3 style={{ marginTop: 0 }}>ランク変更履歴</h3>
        {data.rankChanges.length === 0 && <p class="muted">まだありません。</p>}
        <div class="table-wrap">
          <table>
            <thead><tr><th>日時</th><th>変更</th><th>理由</th><th>判定時の実績（直近1年）</th></tr></thead>
            <tbody>
              {data.rankChanges.map(r => (
                <tr>
                  <td>{dateTime(r.createdAt)}</td>
                  <td>{r.fromName} → {r.toName}（{r.direction === 'up' ? '昇格' : '降格'}）</td>
                  <td>{RC_REASON[r.reason] ?? r.reason}</td>
                  <td>{r.visits12m}回 ／ {yen(r.purchase12m)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
