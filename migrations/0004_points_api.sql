-- 0.3.0 サーバー同士で呼ぶポイントAPI（モバイルオーダーなど）

-- API からの操作の冪等キー。加算（earn）と取り消し（reverse）の両方を記録する。
CREATE TABLE api_operations (
  idempotency_key TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('earn', 'reverse')),
  member_id TEXT NOT NULL REFERENCES members(id),
  request_hash TEXT NOT NULL,
  source TEXT NOT NULL,
  external_ref TEXT,
  amount_yen INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  -- reverse のとき：取り消した earn の冪等キー。1つの earn は1回しか取り消せない。
  reverses_key TEXT UNIQUE REFERENCES api_operations(idempotency_key),
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_api_ops_member ON api_operations(member_id, created_at);

-- 取り消された加算の印（取り消しの operation_id）。ランク判定の購入金額と売上合計から除く。
ALTER TABLE point_transactions ADD COLUMN reversed_by TEXT;
