-- 初期値。いずれも管理画面から変更できます。
INSERT INTO ranks (id, name, sort_order, min_visits, min_purchase, multiplier_pct, harness_tag_id, updated_at) VALUES
  ('none',   'ランクなし', 0, 0,    0,      100, NULL, '2026-11-16T00:00:00.000Z'),
  ('bronze', 'ブロンズ',   1, 3,    10000,  100, NULL, '2026-11-16T00:00:00.000Z'),
  ('silver', 'シルバー',   2, 5,    30000,  120, NULL, '2026-11-16T00:00:00.000Z'),
  ('gold',   'ゴールド',   3, 15,   100000, 150, NULL, '2026-11-16T00:00:00.000Z');

INSERT INTO settings (key, value, updated_at) VALUES
  ('yen_per_point', '100', '2026-11-16T00:00:00.000Z'),
  ('redeem_max_per_tx', '100000', '2026-11-16T00:00:00.000Z'),
  ('rank_combination', '"or"', '2026-11-16T00:00:00.000Z'),
  ('rankup_message_enabled', 'false', '2026-11-16T00:00:00.000Z'),
  ('rankup_message_template', '"{name}さま、いつもありがとうございます。会員ランクが「{rank}」になりました。次回のお会計からポイント{multiplier}倍です。"', '2026-11-16T00:00:00.000Z');

INSERT INTO stores (id, name, is_active, created_at, updated_at) VALUES
  ('store-main', '本店', 1, '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z');
