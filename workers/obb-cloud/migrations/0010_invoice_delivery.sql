-- 发票真发送：发信身份设置 + 分享链接 + 发送记录（状态只认服务商事件/真实打开）
CREATE TABLE IF NOT EXISTS invoice_sender_settings (
  user_id TEXT NOT NULL, book_id TEXT NOT NULL,
  sender_name TEXT NOT NULL DEFAULT '', reply_to TEXT NOT NULL DEFAULT '',
  custom_from TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id));
CREATE TABLE IF NOT EXISTS invoice_share_links (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL, book_id TEXT NOT NULL, doc_id TEXT NOT NULL,
  doc_number TEXT NOT NULL DEFAULT '', snapshot_html TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  view_count INTEGER NOT NULL DEFAULT 0, first_viewed_at INTEGER, last_viewed_at INTEGER,
  expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_invoice_share_user_book ON invoice_share_links(user_id, book_id, created_at DESC);
CREATE TABLE IF NOT EXISTS invoice_deliveries (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
  doc_id TEXT NOT NULL, doc_number TEXT NOT NULL DEFAULT '',
  to_email TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '',
  from_email TEXT NOT NULL DEFAULT '', from_name TEXT NOT NULL DEFAULT '', reply_to TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '', provider_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','sent','delivered','bounced','opened','clicked','failed')),
  share_link_id TEXT NOT NULL DEFAULT '', idempotency_key TEXT NOT NULL DEFAULT '',
  payload_hash TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
  events_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_deliveries_idem ON invoice_deliveries(user_id, idempotency_key) WHERE idempotency_key != '';
CREATE INDEX IF NOT EXISTS idx_invoice_deliveries_user_book ON invoice_deliveries(user_id, book_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoice_deliveries_provider ON invoice_deliveries(provider_id) WHERE provider_id != '';
