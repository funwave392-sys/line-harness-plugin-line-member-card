-- LINE会員カード プラグイン専用D1。L Harness本体のD1は変更しません。
-- 時刻は UTC の ISO 8601 文字列、来店日（visit_date）は日本時間の YYYY-MM-DD。

CREATE TABLE stores (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ランク定義。min_visits / min_purchase は直近1年の来店回数・購入金額（NULL はその条件を使わない）。
-- multiplier_pct はポイント倍率（100 = 1倍、120 = 1.2倍）。harness_tag_id は対応するL HarnessのタグID。
CREATE TABLE ranks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL UNIQUE,
  min_visits INTEGER CHECK (min_visits IS NULL OR min_visits >= 0),
  min_purchase INTEGER CHECK (min_purchase IS NULL OR min_purchase >= 0),
  multiplier_pct INTEGER NOT NULL DEFAULT 100 CHECK (multiplier_pct BETWEEN 100 AND 1000),
  harness_tag_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE members (
  id TEXT PRIMARY KEY,
  line_user_id TEXT NOT NULL UNIQUE,
  display_name TEXT,
  balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  rank_id TEXT NOT NULL REFERENCES ranks(id),
  visit_count_total INTEGER NOT NULL DEFAULT 0,
  purchase_total INTEGER NOT NULL DEFAULT 0,
  last_visit_date TEXT,
  -- 楽観ロック用。会員の状態を変える処理は member_locks に (id, version+1) を入れてから更新する。
  version INTEGER NOT NULL DEFAULT 0,
  -- L Harness連携: unknown（未確認）/ linked（友だちが見つかった）/ not_found（友だちにいない）
  harness_friend_id TEXT,
  harness_status TEXT NOT NULL DEFAULT 'unknown' CHECK (harness_status IN ('unknown', 'linked', 'not_found')),
  harness_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_members_rank ON members(rank_id);
CREATE INDEX idx_members_last_visit ON members(last_visit_date);
CREATE INDEX idx_members_created ON members(created_at);

-- 同じ会員を同時に更新したとき、後から来た処理を丸ごと失敗させるための表（主キー重複で batch 全体が取り消される）。
CREATE TABLE member_locks (
  member_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (member_id, version)
);

CREATE TABLE staff (
  id TEXT PRIMARY KEY,
  login_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE staff_stores (
  staff_id TEXT NOT NULL REFERENCES staff(id),
  store_id TEXT NOT NULL REFERENCES stores(id),
  PRIMARY KEY (staff_id, store_id)
);

-- セッションIDはハッシュで保存（DBが漏れてもCookieを再現できない）
CREATE TABLE staff_sessions (
  id_hash TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES staff(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_staff_sessions_staff ON staff_sessions(staff_id);

-- ログイン試行の上限（ログインID単位・IP単位）
CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at TEXT NOT NULL,
  locked_until TEXT
);

-- ポイント履歴。加算(earn)・利用(redeem)・手動調整(adjust)は必ずここに残す。
CREATE TABLE point_transactions (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  store_id TEXT REFERENCES stores(id),
  staff_id TEXT REFERENCES staff(id),
  type TEXT NOT NULL CHECK (type IN ('earn', 'redeem', 'adjust')),
  amount_yen INTEGER CHECK (amount_yen IS NULL OR amount_yen >= 0),
  points INTEGER NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  rank_id TEXT,
  multiplier_pct INTEGER,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tx_member ON point_transactions(member_id, created_at);
CREATE INDEX idx_tx_created ON point_transactions(created_at);
CREATE INDEX idx_tx_operation ON point_transactions(operation_id);

-- スタッフ画面からの操作の冪等キー（同じキーの再送は最初の結果を返す）
CREATE TABLE staff_operations (
  idempotency_key TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  staff_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 使い捨てQR。jti の主キー重複で二重処理を防ぐ。
CREATE TABLE used_qr_tokens (
  jti TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  used_at TEXT NOT NULL
);

-- 来店記録。同じ会員・同じ店舗・同じ日（日本時間）は1回。
CREATE TABLE visits (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  store_id TEXT NOT NULL REFERENCES stores(id),
  visit_date TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (member_id, store_id, visit_date)
);
CREATE INDEX idx_visits_date ON visits(visit_date);
CREATE INDEX idx_visits_store ON visits(store_id, visit_date);

CREATE TABLE rank_changes (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  from_rank_id TEXT NOT NULL,
  to_rank_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  reason TEXT NOT NULL CHECK (reason IN ('transaction', 'daily_review', 'manual_review')),
  visits_12m INTEGER NOT NULL,
  purchase_12m INTEGER NOT NULL,
  operation_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_rank_changes_member ON rank_changes(member_id, created_at);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 管理画面・スタッフの操作ログ（誰がいつ何をしたか）
CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  staff_id TEXT,
  staff_login_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_created ON audit_logs(created_at);

-- L Harnessへの送信待ちと結果。
-- kind: sync_member（メタデータ書き込み＋ランクタグの付け外し）/ rankup_message（ランクアップのお知らせ）
-- status: pending / processing / sent / dry_run（確認モードで記録のみ）/ skipped（友だちにいない等）/ failed
CREATE TABLE harness_outbox (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('sync_member', 'rankup_message')),
  payload TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'dry_run', 'skipped', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  claimed_at TEXT,
  last_error TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_outbox_status ON harness_outbox(status, next_attempt_at);
CREATE INDEX idx_outbox_member ON harness_outbox(member_id, created_at);
-- 同じ会員の sync_member は送信待ちに1件だけ（中身は送る直前の最新の値で作る）
CREATE UNIQUE INDEX idx_outbox_one_pending_sync ON harness_outbox(member_id) WHERE kind = 'sync_member' AND status = 'pending';

-- L Harnessの送信Webhookの重複排除
CREATE TABLE webhook_events (
  event_key TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);
