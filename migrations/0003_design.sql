-- 0003: お店ごとのデザイン設定と、ランク別リッチメニュー

-- ランクごとのカードの見た目・特典・リッチメニュー
ALTER TABLE ranks ADD COLUMN card_label TEXT;            -- カードに出す表示名（例: GOLD MEMBER）。空ならランク名
ALTER TABLE ranks ADD COLUMN card_color_from TEXT;       -- カード背景のグラデーション（#rrggbb）
ALTER TABLE ranks ADD COLUMN card_color_to TEXT;
ALTER TABLE ranks ADD COLUMN card_text_color TEXT;       -- カードの文字色
ALTER TABLE ranks ADD COLUMN card_image_id TEXT;         -- カード背景画像（design_assets.id）。あれば色より優先
ALTER TABLE ranks ADD COLUMN benefits TEXT;              -- 特典の説明（会員カードの「特典」に表示）
ALTER TABLE ranks ADD COLUMN harness_rich_menu_id TEXT;  -- L Harness（LINE）のリッチメニューID。空ならお店共通のメニュー

-- その会員に最後に設定したリッチメニュー（NULL = 個別の設定なし＝お店共通のメニュー）。
-- 変わったときだけ L Harness に切り替えを頼むために使う。
ALTER TABLE members ADD COLUMN harness_rich_menu_applied TEXT;

-- デザイン用の画像（ロゴ・カード背景）。1枚 500KB まで。
CREATE TABLE design_assets (
  id TEXT PRIMARY KEY,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  size INTEGER NOT NULL CHECK (size > 0 AND size <= 512000),
  data BLOB NOT NULL,
  created_at TEXT NOT NULL
);

-- 初期のカード色（今までのバッジの色に合わせた金属風）
UPDATE ranks SET card_color_from = '#5b6473', card_color_to = '#2f3540', card_text_color = '#ffffff' WHERE id = 'none';
UPDATE ranks SET card_color_from = '#c58a5c', card_color_to = '#7a4a2a', card_text_color = '#fff7ef' WHERE id = 'bronze';
UPDATE ranks SET card_color_from = '#e4e8ee', card_color_to = '#9aa3b0', card_text_color = '#2b3340' WHERE id = 'silver';
UPDATE ranks SET card_color_from = '#f3d57a', card_color_to = '#b8871b', card_text_color = '#3d2b00' WHERE id = 'gold';
