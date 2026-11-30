/**
 * お店ごとのデザイン設定（会員カードの見た目）と、デザイン用の画像。
 * - お店全体の設定は settings 表（design_* のキー）に、ランクごとの見た目は ranks 表に持つ。
 * - 画像は design_assets 表に入れ、/api/assets/:id で配る（中身が変わるときは新しいIDになるので長くキャッシュできる）。
 */
import { newId } from '../lib/crypto'
import { badRequest } from '../lib/errors'
import { listRanks, type Rank } from './ranks'

export interface ShopDesign {
  /** カードの上に出すお店の名前（空なら出さない） */
  shopName: string
  /** ロゴ画像（design_assets.id） */
  logoId: string | null
  /** ボタンなどの色 */
  primaryColor: string
  /** 画面の背景色 */
  backgroundColor: string
}

export const DEFAULT_DESIGN: ShopDesign = {
  shopName: '',
  logoId: null,
  primaryColor: '#06c755',
  backgroundColor: '#f5f6f8',
}

const KEY_MAP: Record<keyof ShopDesign, string> = {
  shopName: 'design_shop_name',
  logoId: 'design_logo_id',
  primaryColor: 'design_primary_color',
  backgroundColor: 'design_background_color',
}

export const ASSET_MAX_BYTES = 500 * 1024
export const ASSET_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type AssetType = (typeof ASSET_TYPES)[number]

const COLOR_RE = /^#[0-9a-fA-F]{6}$/
/** LINE のリッチメニューID */
export const RICH_MENU_ID_RE = /^richmenu-[0-9a-f]{32}$/

export function isColor(v: unknown): v is string {
  return typeof v === 'string' && COLOR_RE.test(v)
}

export async function getShopDesign(db: D1Database): Promise<ShopDesign> {
  const keys = Object.values(KEY_MAP)
  const { results } = await db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`)
    .bind(...keys)
    .all<{ key: string; value: string }>()
  const byKey = new Map(results.map(r => [r.key, r.value]))
  const out = { ...DEFAULT_DESIGN } as Record<string, unknown>
  for (const [field, key] of Object.entries(KEY_MAP)) {
    const raw = byKey.get(key)
    if (raw === undefined) continue
    try {
      out[field] = JSON.parse(raw)
    } catch {
      // 壊れた値は既定値のまま
    }
  }
  return out as unknown as ShopDesign
}

export function shopDesignStatements(db: D1Database, patch: Partial<ShopDesign>, nowIso: string): D1PreparedStatement[] {
  return Object.entries(patch).map(([field, value]) =>
    db
      .prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .bind(KEY_MAP[field as keyof ShopDesign], JSON.stringify(value), nowIso),
  )
}

/** ランクのカードの見た目（会員カード・管理画面のプレビューで共通） */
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

export function assetUrl(id: string | null): string | null {
  return id ? `/api/assets/${encodeURIComponent(id)}` : null
}

export function rankCardDesign(r: Rank): RankCardDesign {
  return {
    id: r.id,
    name: r.name,
    label: r.cardLabel || r.name,
    colorFrom: r.cardColorFrom ?? '#5b6473',
    colorTo: r.cardColorTo ?? '#2f3540',
    textColor: r.cardTextColor ?? '#ffffff',
    imageUrl: assetUrl(r.cardImageId),
    benefits: r.benefits ?? '',
  }
}

/** 会員カード（LIFF）に渡す公開のデザイン情報。秘密の値は含めない。 */
export interface PublicDesign {
  shopName: string
  logoUrl: string | null
  primaryColor: string
  backgroundColor: string
  ranks: RankCardDesign[]
}

export async function getPublicDesign(db: D1Database): Promise<PublicDesign> {
  const [shop, ranks] = await Promise.all([getShopDesign(db), listRanks(db)])
  return {
    shopName: shop.shopName,
    logoUrl: assetUrl(shop.logoId),
    primaryColor: shop.primaryColor,
    backgroundColor: shop.backgroundColor,
    ranks: ranks.map(rankCardDesign),
  }
}

// ---------------- 画像 ----------------

/** 画像の先頭バイトで種類を確かめる（Content-Type だけを信じない） */
export function sniffImageType(bytes: Uint8Array): AssetType | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

export async function saveAsset(db: D1Database, bytes: Uint8Array, nowIso: string): Promise<{ id: string; contentType: AssetType; size: number }> {
  if (bytes.length === 0) throw badRequest('empty_image', '画像が空です。')
  if (bytes.length > ASSET_MAX_BYTES) throw badRequest('image_too_large', '画像は500KB以下にしてください。')
  const contentType = sniffImageType(bytes)
  if (!contentType) throw badRequest('unsupported_image', 'PNG・JPEG・WebP の画像を選んでください。')
  const id = newId()
  await db
    .prepare('INSERT INTO design_assets (id, content_type, size, data, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, contentType, bytes.length, bytes, nowIso)
    .run()
  return { id, contentType, size: bytes.length }
}

export async function getAsset(db: D1Database, id: string): Promise<{ contentType: string; data: Uint8Array } | null> {
  const row = await db
    .prepare('SELECT content_type, data FROM design_assets WHERE id = ?')
    .bind(id)
    .first<{ content_type: string; data: ArrayLike<number> | ArrayBuffer }>()
  if (!row) return null
  // D1 は BLOB を数値の配列で返すことがあるので、どちらでも Uint8Array にする
  const data = row.data instanceof ArrayBuffer ? new Uint8Array(row.data) : new Uint8Array(row.data as ArrayLike<number>)
  return { contentType: row.content_type, data }
}

export async function assetExists(db: D1Database, id: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS x FROM design_assets WHERE id = ?').bind(id).first())
}

/** どこからも使われていない画像を消す（保存のあとに呼ぶ）。作ってすぐ（1時間以内）のものは、保存前の可能性があるので残す。 */
export async function deleteUnusedAssets(db: D1Database, now: Date): Promise<number> {
  const before = new Date(now.getTime() - 3600_000).toISOString()
  const r = await db
    .prepare(
      `DELETE FROM design_assets
       WHERE created_at < ?
         AND id NOT IN (SELECT card_image_id FROM ranks WHERE card_image_id IS NOT NULL)
         AND id NOT IN (SELECT json_extract(value, '$') FROM settings WHERE key = 'design_logo_id' AND value <> 'null')`,
    )
    .bind(before)
    .run()
  return r.meta.changes ?? 0
}
