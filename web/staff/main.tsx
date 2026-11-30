import jsQR from 'jsqr'
import { render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { api, ApiError, newKey, pt, yen } from '../shared/api'
import { currentStaff, doLogout, LoginForm, type StaffUser } from '../shared/login'
import '../shared/style.css'

interface Store {
  id: string
  name: string
}

interface MemberView {
  id: string
  displayName: string | null
  balance: number
  rank: { id: string; name: string; multiplier: string }
  visitCountTotal: number
  purchaseTotal: number
}

interface ScanResult {
  member: MemberView
  qrExpiresAt: string
  multiplierPct: number
  yenPerPoint: number
  redeemMaxPerTx: number
}

interface OpResult {
  replayed: boolean
  amountYen: number
  earnedPoints: number
  redeemedPoints: number
  balanceAfter: number
  newVisit: boolean
  rankChange: null | { from: string; to: string; direction: 'up' | 'down' }
  member: MemberView
}

/** カメラでQRを読む。BarcodeDetector があれば使い、なければ jsQR。 */
function Scanner({ onCode }: { onCode: (code: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [manual, setManual] = useState('')

  useEffect(() => {
    let stream: MediaStream | null = null
    let stopped = false
    let timer: number | undefined
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const Detector = (window as any).BarcodeDetector
    const detector = Detector ? new Detector({ formats: ['qr_code'] }) : null

    const tick = async () => {
      if (stopped) return
      const v = videoRef.current
      if (v && v.readyState >= 2 && v.videoWidth > 0) {
        try {
          let code: string | null = null
          if (detector) {
            const found = await detector.detect(v)
            code = found[0]?.rawValue ?? null
          } else if (ctx) {
            const w = Math.min(v.videoWidth, 640)
            const h = Math.round((v.videoHeight / v.videoWidth) * w)
            canvas.width = w
            canvas.height = h
            ctx.drawImage(v, 0, 0, w, h)
            code = jsQR(ctx.getImageData(0, 0, w, h).data, w, h)?.data ?? null
          }
          if (code) {
            stopped = true
            onCode(code)
            return
          }
        } catch {
          // 読み取れないフレームは無視
        }
      }
      timer = window.setTimeout(tick, 200)
    }

    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then(s => {
        stream = s
        if (videoRef.current) {
          videoRef.current.srcObject = s
          void videoRef.current.play()
        }
        tick()
      })
      .catch(() => setError('カメラを使えません。ブラウザのカメラの許可を確認するか、下の欄にコードを入力してください。'))
    if (!navigator.mediaDevices) setError('この画面ではカメラを使えません（https で開いてください）。下の欄にコードを入力できます。')

    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      stream?.getTracks().forEach(t => t.stop())
    }
  }, [])

  return (
    <div>
      <div class="video-box">
        <video ref={videoRef} playsInline muted />
        <div class="frame" />
      </div>
      {error && <div class="notice">{error}</div>}
      <details style={{ marginTop: 10 }}>
        <summary class="muted">カメラが使えないとき（コードを貼り付け）</summary>
        <textarea value={manual} onInput={e => setManual((e.target as HTMLTextAreaElement).value)} placeholder="v1. から始まるコード" />
        <button class="block" onClick={() => manual.trim() && onCode(manual.trim())}>このコードで読み取る</button>
      </details>
    </div>
  )
}

function Operate({ staff, stores }: { staff: StaffUser; stores: Store[] }) {
  const [storeId, setStoreId] = useState(() => {
    try {
      const saved = localStorage.getItem('storeId')
      if (saved && stores.some(s => s.id === saved)) return saved
    } catch {
      // 保存がなくても続ける
    }
    return stores[0]?.id ?? ''
  })
  const [phase, setPhase] = useState<'scan' | 'confirm' | 'done'>('scan')
  const [qrToken, setQrToken] = useState('')
  const [scan, setScan] = useState<ScanResult | null>(null)
  const [amount, setAmount] = useState('')
  const [redeem, setRedeem] = useState('')
  const [opKey, setOpKey] = useState(newKey())
  const [result, setResult] = useState<OpResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const reset = () => {
    setPhase('scan')
    setQrToken('')
    setScan(null)
    setAmount('')
    setRedeem('')
    setOpKey(newKey())
    setResult(null)
    setError(null)
  }

  const onCode = async (code: string) => {
    setError(null)
    setBusy(true)
    try {
      const r = await api<ScanResult>('/staff/scan', { body: { qrToken: code } })
      setQrToken(code)
      setScan(r)
      setOpKey(newKey())
      setPhase('confirm')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
      setPhase('scan')
    } finally {
      setBusy(false)
    }
  }

  const amountYen = Number(amount || 0)
  const redeemPoints = Number(redeem || 0)
  const preview = scan ? Math.floor((amountYen * scan.multiplierPct) / (100 * scan.yenPerPoint)) : 0

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      // 通信が切れて再送しても、同じ操作キーなので二重に加算されない
      const r = await api<OpResult>('/staff/transactions', {
        body: { qrToken, storeId, amountYen, redeemPoints },
        headers: { 'Idempotency-Key': opKey },
      })
      setResult(r)
      setPhase('done')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="wrap">
      {stores.length > 1 && (
        <div class="card">
          <label>店舗</label>
          <select
            value={storeId}
            onChange={e => {
              const v = (e.target as HTMLSelectElement).value
              setStoreId(v)
              try {
                localStorage.setItem('storeId', v)
              } catch {
                // 保存できなくても続ける
              }
            }}
          >
            {stores.map(s => (
              <option value={s.id}>{s.name}</option>
            ))}
          </select>
        </div>
      )}
      {stores.length === 0 && <div class="error">操作できる店舗がありません。オーナーに店舗の割り当てを依頼してください。</div>}
      {error && <div class="error">{error}</div>}

      {phase === 'scan' && storeId && (
        <div class="card">
          <h2 style={{ marginTop: 0 }}>お客さまのQRを読み取る</h2>
          {busy ? <p class="muted">確認中…</p> : <Scanner onCode={onCode} />}
        </div>
      )}

      {phase === 'confirm' && scan && (
        <div class="card">
          <div class="row">
            <strong class="grow">{scan.member.displayName ?? 'お客さま'} さま</strong>
            <span class={`badge rank-${scan.member.rank.id}`}>{scan.member.rank.name}</span>
          </div>
          <div class="muted">
            残高 {pt(scan.member.balance)} ／ 倍率 {scan.member.rank.multiplier}倍 ／ {scan.yenPerPoint}円で1pt
          </div>
          <label>会計金額（円）</label>
          <input type="number" inputMode="numeric" min={0} value={amount} onInput={e => setAmount((e.target as HTMLInputElement).value)} />
          <div class="muted">付与予定：{pt(preview)}</div>
          <label>利用ポイント（使うときだけ）</label>
          <input type="number" inputMode="numeric" min={0} value={redeem} onInput={e => setRedeem((e.target as HTMLInputElement).value)} />
          <div class="muted">1回 {pt(scan.redeemMaxPerTx)} まで。残高より多くは使えません。</div>
          <p />
          <div class="row">
            <button class="grow" onClick={reset} disabled={busy}>やめる</button>
            <button class="primary grow" onClick={submit} disabled={busy || (amountYen <= 0 && redeemPoints <= 0)}>
              {busy ? '送信中…' : '確定する'}
            </button>
          </div>
        </div>
      )}

      {phase === 'done' && result && (
        <div class="card">
          <div class="success">
            {result.replayed ? '（前回の操作結果です）' : '完了しました。'}
            {result.amountYen > 0 && <div>会計 {yen(result.amountYen)} → {pt(result.earnedPoints)} 加算</div>}
            {result.redeemedPoints > 0 && <div>{pt(result.redeemedPoints)} 利用</div>}
          </div>
          <div class="muted">操作後の残高</div>
          <div class="big">{pt(result.balanceAfter)}</div>
          <div class="row">
            <span>ランク：</span>
            <span class={`badge rank-${result.member.rank.id}`}>{result.member.rank.name}</span>
          </div>
          {result.rankChange && (
            <div class="notice">
              ランクが {result.rankChange.from} から {result.rankChange.to} に{result.rankChange.direction === 'up' ? '上がりました' : '変わりました'}。
            </div>
          )}
          <div class="muted">
            {result.newVisit ? '本日の来店として記録しました。' : '本日の来店はすでに記録済みです（同じ日は1回）。'} 来店 {result.member.visitCountTotal}回
          </div>
          <p />
          <button class="primary block" onClick={reset}>次のお客さま</button>
        </div>
      )}
      <p class="center muted">
        {staff.displayName}（{staff.role === 'owner' ? 'オーナー' : 'スタッフ'}） ／ <a href="#" onClick={e => (e.preventDefault(), doLogout())}>ログアウト</a>
      </p>
    </div>
  )
}

function App() {
  const [staff, setStaff] = useState<StaffUser | null | undefined>(undefined)
  const [stores, setStores] = useState<Store[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    currentStaff().then(setStaff).catch(e => setError(String(e)))
  }, [])
  useEffect(() => {
    if (staff) {
      api<{ stores: Store[] }>('/staff/context')
        .then(r => setStores(r.stores))
        .catch(e => setError(e instanceof ApiError ? e.message : String(e)))
    }
  }, [staff])

  if (error) return <div class="wrap"><div class="error">{error}</div></div>
  if (staff === undefined) return <div class="wrap center muted">読み込み中…</div>
  if (staff === null) return <LoginForm title="スタッフ ログイン" onLogin={setStaff} />
  if (!stores) return <div class="wrap center muted">読み込み中…</div>
  return <Operate staff={staff} stores={stores} />
}

render(<App />, document.getElementById('app')!)
