import liff from '@line/liff'
import { render } from 'preact'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import QRCode from 'qrcode'
import { api, ApiError, dateTime, pt, TX_LABEL, yen } from '../shared/api'
import { applyTheme, CardFace, type PublicDesign } from '../shared/card'
import '../shared/style.css'

interface MemberView {
  id: string
  displayName: string | null
  balance: number
  rank: { id: string; name: string; multiplier: string }
  visitCountTotal: number
  purchaseTotal: number
  lastVisitDate: string | null
  stats12m: { visits: number; purchase: number }
  nextRank: null | { name: string; remainingVisits: number | null; remainingPurchase: number | null; combination: 'or' | 'and' }
}

interface HistoryItem {
  createdAt: string
  type: string
  amountYen: number | null
  points: number
  balanceAfter: number
  storeName: string | null
}

/** ログインしてIDトークンを得る。ローカル確認では開発用ログインを使う。 */
async function getIdToken(): Promise<string | 'dev'> {
  const config = await api<{ liffId: string | null; devLogin: boolean }>('/liff/config')
  const wantDev = config.devLogin && (!config.liffId || new URLSearchParams(location.search).has('dev'))
  if (wantDev) return 'dev'
  if (!config.liffId) throw new Error('LIFF_ID が設定されていません。')
  await liff.init({ liffId: config.liffId })
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: location.href })
    return new Promise(() => {}) // ログイン画面へ移動
  }
  const token = liff.getIDToken()
  if (!token) throw new Error('LINEのログイン情報を取得できませんでした。LINEアプリから開き直してください。')
  return token
}

function randomDevUserId(): string {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
  return `U${hex}`
}

function DevLogin({ onToken }: { onToken: (t: string) => void }) {
  const saved = (() => {
    try {
      return localStorage.getItem('devLineUserId')
    } catch {
      return null
    }
  })()
  const [userId, setUserId] = useState(saved ?? randomDevUserId())
  const [name, setName] = useState('テスト太郎')
  return (
    <div class="wrap">
      <div class="notice">ローカル確認用の開発ログインです（localhost でだけ表示されます）。</div>
      <div class="card">
        <label>LINEユーザーID（U + 英数字32桁）</label>
        <input value={userId} onInput={e => setUserId((e.target as HTMLInputElement).value)} />
        <label>表示名</label>
        <input value={name} onInput={e => setName((e.target as HTMLInputElement).value)} />
        <p />
        <button
          class="primary block"
          onClick={() => {
            try {
              localStorage.setItem('devLineUserId', userId)
            } catch {
              // 保存できなくても続ける
            }
            onToken(`dev:${userId}:${name}`)
          }}
        >
          この会員で開く
        </button>
      </div>
    </div>
  )
}

function rankClass(id: string) {
  return `badge rank-${id}`
}

function NextRank({ m }: { m: MemberView }) {
  if (!m.nextRank) return <p class="muted">最上位ランクです。いつもありがとうございます。</p>
  const n = m.nextRank
  const parts: string[] = []
  if (n.remainingVisits !== null) parts.push(`来店あと${n.remainingVisits}回`)
  if (n.remainingPurchase !== null) parts.push(`お買い上げあと${n.remainingPurchase.toLocaleString('ja-JP')}円`)
  return (
    <p class="muted">
      次の「{n.name}」まで：{parts.join(n.combination === 'or' ? ' または ' : ' かつ ')}
      <br />
      （直近1年の実績：来店{m.stats12m.visits}回・{yen(m.stats12m.purchase)}）
    </p>
  )
}

/** リッチメニューの「特典」ボタンなどから ?view=benefits で開いたとき */
function wantsBenefits(): boolean {
  try {
    return new URLSearchParams(location.search).get('view') === 'benefits'
  } catch {
    return false
  }
}

function Benefits({ design, member }: { design: PublicDesign; member: MemberView }) {
  const withText = design.ranks.filter(r => r.benefits.trim())
  if (withText.length === 0) return null
  const mine = design.ranks.find(r => r.id === member.rank.id)
  const others = withText.filter(r => r.id !== member.rank.id)
  return (
    <div class="card" id="benefits">
      <h3 style={{ marginTop: 0 }}>特典</h3>
      {mine && mine.benefits.trim() ? (
        <>
          <div class="muted">いまのランク「{mine.name}」の特典</div>
          <p class="benefits">{mine.benefits}</p>
        </>
      ) : (
        <p class="muted">いまのランクの特典はありません。</p>
      )}
      {others.length > 0 && (
        <details>
          <summary class="muted">ほかのランクの特典</summary>
          {others.map(r => (
            <div style={{ marginTop: 8 }}>
              <strong>{r.name}</strong>
              <p class="benefits" style={{ margin: '4px 0 0' }}>{r.benefits}</p>
            </div>
          ))}
        </details>
      )}
    </div>
  )
}

function Card({ session, dev }: { session: string; dev: boolean }) {
  const [member, setMember] = useState<MemberView | null>(null)
  const [design, setDesign] = useState<PublicDesign | null>(null)
  const [qr, setQr] = useState<{ img: string; expiresAt: number; token: string } | null>(null)
  const [left, setLeft] = useState(0)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const lastBalance = useRef<number | null>(null)

  const loadMember = useCallback(async () => {
    const r = await api<{ member: MemberView }>('/me', { token: session })
    setMember(r.member)
    if (lastBalance.current !== null && lastBalance.current !== r.member.balance) {
      // スタッフが読み取った後: 新しいQRと履歴に入れ替える
      void loadQr()
      void loadHistory()
    }
    lastBalance.current = r.member.balance
  }, [session])

  const loadQr = useCallback(async () => {
    const r = await api<{ token: string; expiresAt: string }>('/me/qr', { method: 'POST', token: session, body: {} })
    const img = await QRCode.toDataURL(r.token, { errorCorrectionLevel: 'M', margin: 2, width: 480 })
    setQr({ img, expiresAt: Date.parse(r.expiresAt), token: r.token })
  }, [session])

  const loadHistory = useCallback(async () => {
    const r = await api<{ items: HistoryItem[] }>('/me/history', { token: session })
    setHistory(r.items)
  }, [session])

  useEffect(() => {
    Promise.all([loadMember(), loadQr(), loadHistory()]).catch(e => setError(e instanceof Error ? e.message : String(e)))
    api<PublicDesign>('/liff/design')
      .then(d => {
        applyTheme(d)
        setDesign(d)
      })
      .catch(() => {}) // 見た目が取れなくてもカードは使える
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') loadMember().catch(() => {})
    }, 10_000)
    return () => clearInterval(poll)
  }, [])

  useEffect(() => {
    const t = setInterval(() => {
      if (!qr) return
      const s = Math.max(0, Math.round((qr.expiresAt - Date.now()) / 1000))
      setLeft(s)
      if (s === 0 && document.visibilityState === 'visible') loadQr().catch(() => {})
    }, 1000)
    return () => clearInterval(t)
  }, [qr])

  useEffect(() => {
    if (member && design && wantsBenefits()) document.getElementById('benefits')?.scrollIntoView({ behavior: 'smooth' })
  }, [!!member, !!design])

  if (error) return <div class="wrap"><div class="error">{error}</div></div>
  if (!member) return <div class="wrap center muted">読み込み中…</div>
  const rankDesign = design?.ranks.find(r => r.id === member.rank.id)

  return (
    <div class="wrap">
      {design && rankDesign && (
        <CardFace design={design} rank={rankDesign} holder={`${member.displayName ?? 'お客さま'} さま`} sub={pt(member.balance)} />
      )}
      <div class="card center">
        {!(design && rankDesign) && (
          <div class="row" style={{ justifyContent: 'space-between' }}>
            <span>{member.displayName ?? 'お客さま'} さま</span>
            <span class={rankClass(member.rank.id)}>{member.rank.name}</span>
          </div>
        )}
        <div class="qr-box">{qr ? <img src={qr.img} alt="会員QRコード" /> : <span class="muted">QRを作成中…</span>}</div>
        <div class="muted">
          お会計のときにスタッフにお見せください。
          <br />
          有効期限 あと {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}（1回だけ使えます）
        </div>
        <p />
        <button class="small" onClick={() => loadQr().catch(e => setError(String(e)))}>QRを更新</button>
        {dev && qr && (
          <details style={{ marginTop: 8, textAlign: 'left' }}>
            <summary class="muted">（開発用）QRの中身をコピー</summary>
            <textarea readOnly value={qr.token} onFocus={e => (e.target as HTMLTextAreaElement).select()} />
          </details>
        )}
      </div>

      <div class="card">
        <div class="muted">ポイント残高</div>
        <div class="big">{member.balance.toLocaleString('ja-JP')}<span style={{ fontSize: 16 }}> pt</span></div>
        <div class="muted">ポイント倍率 {member.rank.multiplier}倍 ／ 来店 {member.visitCountTotal}回</div>
        <NextRank m={member} />
      </div>

      {design && <Benefits design={design} member={member} />}

      <div class="card">
        <h3 style={{ marginTop: 0 }}>ポイント履歴</h3>
        {history.length === 0 && <p class="muted">まだ履歴はありません。</p>}
        {history.map(h => (
          <div class="row" style={{ borderBottom: '1px solid var(--line)', padding: '6px 0' }}>
            <div class="grow">
              <div>{TX_LABEL[h.type] ?? h.type}{h.amountYen ? `（${yen(h.amountYen)}）` : ''}</div>
              <div class="muted">{dateTime(h.createdAt)} {h.storeName ?? ''}</div>
            </div>
            <div style={{ fontWeight: 700, color: h.points < 0 ? 'var(--danger)' : '#067647' }}>
              {h.points > 0 ? '+' : ''}{pt(h.points)}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function App() {
  const [state, setState] = useState<{ step: 'loading' | 'dev' | 'ready' | 'error'; session?: string; error?: string; dev?: boolean }>({
    step: 'loading',
  })

  const start = async (idToken: string) => {
    try {
      const r = await api<{ sessionToken: string }>('/liff/session', { body: { idToken } })
      setState({ step: 'ready', session: r.sessionToken, dev: idToken.startsWith('dev:') })
    } catch (e) {
      setState({ step: 'error', error: e instanceof ApiError || e instanceof Error ? e.message : String(e) })
    }
  }

  useEffect(() => {
    getIdToken()
      .then(t => (t === 'dev' ? setState({ step: 'dev' }) : start(t)))
      .catch(e => setState({ step: 'error', error: e instanceof Error ? e.message : String(e) }))
  }, [])

  if (state.step === 'dev') return <DevLogin onToken={start} />
  if (state.step === 'error') return <div class="wrap"><div class="error">{state.error}</div></div>
  if (state.step === 'ready' && state.session) return <Card session={state.session} dev={!!state.dev} />
  return <div class="wrap center muted">読み込み中…</div>
}

render(<App />, document.getElementById('app')!)
