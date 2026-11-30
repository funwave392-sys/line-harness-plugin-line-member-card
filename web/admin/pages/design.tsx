import { useEffect, useState } from 'preact/hooks'
import { api, ApiError } from '../../shared/api'
import { CardFace, type RankCardDesign } from '../../shared/card'
import { ErrorBox, errText, useApi } from '../ui'

interface ShopForm {
  shopName: string
  logoId: string | null
  primaryColor: string
  backgroundColor: string
}

interface RankForm {
  id: string
  name: string
  cardLabel: string
  cardColorFrom: string
  cardColorTo: string
  cardTextColor: string
  cardImageId: string | null
  benefits: string
}

interface DesignResponse {
  shop: ShopForm
  ranks: RankForm[]
  liffId: string | null
}

const MAX_BYTES = 500 * 1024
const MAX_EDGE = 1600

const assetUrl = (id: string | null) => (id ? `/api/assets/${encodeURIComponent(id)}` : null)

function toCardDesign(r: RankForm): RankCardDesign {
  return {
    id: r.id,
    name: r.name,
    label: r.cardLabel || r.name,
    colorFrom: r.cardColorFrom,
    colorTo: r.cardColorTo,
    textColor: r.cardTextColor,
    imageUrl: assetUrl(r.cardImageId),
    benefits: r.benefits,
  }
}

/** 大きい画像は端末の中で縮めてから送る（長い辺 1600px・500KB 以下） */
async function shrink(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height))
  if (scale === 1 && file.size <= MAX_BYTES) return file
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * scale)
  canvas.height = Math.round(bmp.height * scale)
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  const encode = (type: string, q?: number) => new Promise<Blob | null>(res => canvas.toBlob(res, type, q))
  for (const [type, q] of [['image/webp', 0.9], ['image/webp', 0.75], ['image/jpeg', 0.85], ['image/jpeg', 0.7]] as const) {
    const b = await encode(type, q)
    // webp に対応していない端末は png で返すので、種類も確かめる
    if (b && b.type === type && b.size <= MAX_BYTES) return b
  }
  throw new Error('画像を500KB以下に縮められませんでした。小さい画像を選んでください。')
}

async function upload(file: File): Promise<string> {
  const blob = await shrink(file)
  let res: Response
  try {
    res = await fetch('/api/admin/design/assets', {
      method: 'POST',
      body: blob,
      headers: { 'Content-Type': blob.type || 'application/octet-stream', Accept: 'application/json' },
      credentials: 'same-origin',
    })
  } catch {
    throw new Error('通信できませんでした。')
  }
  const data = (await res.json().catch(() => ({}))) as { id?: string; error?: { code?: string; message?: string } }
  if (!res.ok || !data.id) throw new ApiError(res.status, data.error?.code ?? 'error', data.error?.message ?? `アップロードに失敗しました（${res.status}）`)
  return data.id
}

function ImagePicker({ value, onChange, label, onError }: { value: string | null; onChange: (id: string | null) => void; label: string; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <div>
      <label>{label}</label>
      <div class="row">
        {value && <img src={assetUrl(value)!} alt="" style={{ maxHeight: 48, maxWidth: 120, objectFit: 'contain', border: '1px solid var(--line)', borderRadius: 6 }} />}
        <label class="btn small" style={{ cursor: 'pointer' }}>
          {busy ? 'アップロード中…' : value ? '画像を変える' : '画像を選ぶ'}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            style={{ display: 'none' }}
            disabled={busy}
            onChange={async e => {
              const input = e.target as HTMLInputElement
              const file = input.files?.[0]
              input.value = ''
              if (!file) return
              setBusy(true)
              try {
                onChange(await upload(file))
              } catch (err) {
                onError(err instanceof Error ? err.message : String(err))
              } finally {
                setBusy(false)
              }
            }}
          />
        </label>
        {value && <button class="small" onClick={() => onChange(null)}>外す</button>}
      </div>
    </div>
  )
}

function ColorInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label>
      {label}
      <input type="color" value={value} onInput={e => onChange((e.target as HTMLInputElement).value)} />
    </label>
  )
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false)
  return (
    <div style={{ marginBottom: 8 }}>
      <div class="muted">{label}</div>
      <div class="row">
        <input class="grow" readOnly value={value} onFocus={e => (e.target as HTMLInputElement).select()} />
        <button
          class="small"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value)
              setDone(true)
              setTimeout(() => setDone(false), 1500)
            } catch {
              // コピーできない端末では入力欄を選んでコピーしてもらう
            }
          }}
        >
          {done ? 'コピーしました' : 'コピー'}
        </button>
      </div>
    </div>
  )
}

export function DesignPage() {
  const { data, error } = useApi<DesignResponse>('/admin/design')
  const [shop, setShop] = useState<ShopForm | null>(null)
  const [ranks, setRanks] = useState<RankForm[]>([])
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (data) {
      setShop(data.shop)
      setRanks(data.ranks)
    }
  }, [data])

  if (error) return <ErrorBox error={error} />
  if (!data || !shop) return <p class="muted">読み込み中…</p>

  const setRank = (i: number, patch: Partial<RankForm>) => setRanks(rs => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const setShopField = (patch: Partial<ShopForm>) => setShop(s => (s ? { ...s, ...patch } : s))
  const showError = (text: string) => setMsg({ ok: false, text })
  const preview = { shopName: shop.shopName, logoUrl: assetUrl(shop.logoId) }

  const save = async () => {
    setBusy(true)
    setMsg(null)
    try {
      await api('/admin/design', { method: 'PUT', body: { shop, ranks } })
      setMsg({ ok: true, text: '保存しました。お客さまの会員カードは、次に開いたときから新しい見た目になります。' })
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    } finally {
      setBusy(false)
    }
  }

  const liffBase = data.liffId ? `https://liff.line.me/${data.liffId}` : null

  return (
    <div>
      <div class="card">
        <h2 style={{ marginTop: 0 }}>お店全体</h2>
        <label>お店の名前（カードの右上に出ます。空欄なら出しません）</label>
        <input value={shop.shopName} maxLength={40} onInput={e => setShopField({ shopName: (e.target as HTMLInputElement).value })} style={{ maxWidth: 360 }} />
        <ImagePicker label="ロゴ（カードの左上に出ます。背景が透明なPNGがきれいです）" value={shop.logoId} onChange={id => setShopField({ logoId: id })} onError={showError} />
        <div class="color-row" style={{ marginTop: 10 }}>
          <ColorInput label="メインの色（ボタン）" value={shop.primaryColor} onChange={v => setShopField({ primaryColor: v })} />
          <ColorInput label="背景の色" value={shop.backgroundColor} onChange={v => setShopField({ backgroundColor: v })} />
        </div>
        <p class="muted">ボタンの文字は白です。メインの色は、白い文字が読みやすい濃さにしてください。</p>
      </div>

      {ranks.map((r, i) => (
        <div class="card">
          <h2 style={{ marginTop: 0 }}>{r.name} のカード</h2>
          <div class="row" style={{ alignItems: 'flex-start' }}>
            <div style={{ width: 300, maxWidth: '100%' }}>
              <CardFace design={preview} rank={toCardDesign(r)} holder="山田 花子 さま" sub="1,234pt" />
            </div>
            <div class="grow" style={{ minWidth: 240 }}>
              <label>カードの表示名（空欄ならランク名）</label>
              <input value={r.cardLabel} maxLength={30} placeholder={`例：${r.name.toUpperCase()} MEMBER`} onInput={e => setRank(i, { cardLabel: (e.target as HTMLInputElement).value })} />
              <div class="color-row" style={{ marginTop: 10 }}>
                <ColorInput label="色（左上）" value={r.cardColorFrom} onChange={v => setRank(i, { cardColorFrom: v })} />
                <ColorInput label="色（右下）" value={r.cardColorTo} onChange={v => setRank(i, { cardColorTo: v })} />
                <ColorInput label="文字の色" value={r.cardTextColor} onChange={v => setRank(i, { cardTextColor: v })} />
              </div>
              <ImagePicker label="背景画像（あれば色より優先。横長 約1.6:1）" value={r.cardImageId} onChange={id => setRank(i, { cardImageId: id })} onError={showError} />
            </div>
          </div>
          <label>特典の説明（会員カードの「特典」に出ます）</label>
          <textarea maxLength={1000} value={r.benefits} placeholder="例：お会計のたびにポイント1.5倍、誕生月にドリンク1杯サービス" onInput={e => setRank(i, { benefits: (e.target as HTMLTextAreaElement).value })} />
        </div>
      ))}

      {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <div class="row" style={{ marginBottom: 16 }}>
        <button class="primary" disabled={busy} onClick={save}>保存</button>
      </div>

      <div class="card">
        <h2 style={{ marginTop: 0 }}>リッチメニューで使うURL</h2>
        <p class="muted" style={{ marginTop: 0 }}>
          L Harnessの「リッチメニュー」でボタンのアクションを「URLを開く」にして、下のURLを入れます。
          ランクごとのメニューを作ったら、「ランク設定」の「リッチメニューID」に入れると、ランクに合わせて自動で切り替わります。
        </p>
        {liffBase ? (
          <>
            <CopyRow label="会員カード（QR・ポイント）" value={liffBase} />
            <CopyRow label="特典" value={`${liffBase}?view=benefits`} />
          </>
        ) : (
          <div class="notice">LIFF_ID が設定されていません。README の「LIFFアプリとリッチメニューの設定」を見てください。</div>
        )}
        <p class="muted">予約ボタンには、L Harnessの「予約管理」にある「お客様向け 予約フォーム URL」を使えます。</p>
      </div>
    </div>
  )
}
