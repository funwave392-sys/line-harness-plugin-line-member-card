/** 会員カードの券面。会員カード（LIFF）と管理画面のプレビューで同じものを使う。 */

export interface RankCardDesign {
  id: string
  name: string
  label: string
  colorFrom: string
  colorTo: string
  textColor: string
  imageUrl: string | null
  benefits: string
}

export interface PublicDesign {
  shopName: string
  logoUrl: string | null
  primaryColor: string
  backgroundColor: string
  ranks: RankCardDesign[]
}

/** ページ全体の色（ボタン・背景）をお店の設定にする */
export function applyTheme(d: Pick<PublicDesign, 'primaryColor' | 'backgroundColor'>) {
  const root = document.documentElement
  root.style.setProperty('--accent', d.primaryColor)
  root.style.setProperty('--bg', d.backgroundColor)
}

export function CardFace({
  design,
  rank,
  holder,
  sub,
}: {
  design: Pick<PublicDesign, 'shopName' | 'logoUrl'>
  rank: RankCardDesign
  /** 券面の下に出す名前（例：〇〇 さま） */
  holder?: string
  /** 右下に出す補足（例：残高） */
  sub?: string
}) {
  const background = rank.imageUrl
    ? `center / cover no-repeat url("${rank.imageUrl}")`
    : `linear-gradient(135deg, ${rank.colorFrom} 0%, ${rank.colorTo} 100%)`
  return (
    <div class="member-card" style={{ background, color: rank.textColor }} aria-label={`${rank.label} の会員カード`}>
      {!rank.imageUrl && <div class="member-card-shine" />}
      <div class="member-card-top">
        {design.logoUrl ? <img class="member-card-logo" src={design.logoUrl} alt={design.shopName || 'ロゴ'} /> : <span />}
        {design.shopName && <span class="member-card-shop">{design.shopName}</span>}
      </div>
      <div class="member-card-label">{rank.label}</div>
      <div class="member-card-bottom">
        <span>{holder ?? ''}</span>
        <span>{sub ?? ''}</span>
      </div>
    </div>
  )
}
