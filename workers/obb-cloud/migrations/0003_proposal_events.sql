-- P0-4 实时回执与推送：批准立即回写、Webhook、老板提醒、Web Push 订阅。
-- 只新增表与索引，可重复执行；运行时 proposal_events.js 也会 CREATE IF NOT EXISTS。
-- 回滚：同目录 0003_proposal_events.rollback.sql（只删这几张新表，不碰账本/收件箱）。
CREATE TABLE IF NOT EXISTS mcp_proposal_resolutions (
  inbox_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
  proposal_id TEXT, decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  resolved_entity_type TEXT, resolved_entity_id TEXT, summary TEXT NOT NULL DEFAULT '',
  resolved_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_resolutions_user ON mcp_proposal_resolutions(user_id, resolved_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_resolutions_proposal ON mcp_proposal_resolutions(user_id, proposal_id);

-- 排队时记下提议连接（Webhook 路由）。
CREATE TABLE IF NOT EXISTS mcp_inbox_connections (
  inbox_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, connection_id TEXT NOT NULL, created_at INTEGER NOT NULL
);

-- 连接登记的 Webhook 回调（secret 为 HMAC 签名密钥，只在登记时回显一次）。
CREATE TABLE IF NOT EXISTS mcp_webhooks (
  connection_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
  url TEXT NOT NULL, secret TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_webhooks_user_book ON mcp_webhooks(user_id, book_id);

CREATE TABLE IF NOT EXISTS mcp_webhook_deliveries (
  id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, user_id TEXT NOT NULL,
  event_type TEXT NOT NULL, inbox_id TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
  last_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_webhook_deliveries_due ON mcp_webhook_deliveries(status, next_attempt_at);

-- 老板邮件提醒合并窗口。
CREATE TABLE IF NOT EXISTS owner_notify_state (
  user_id TEXT PRIMARY KEY, last_email_at INTEGER NOT NULL DEFAULT 0, last_inbox_id TEXT NOT NULL DEFAULT ''
);

-- Web Push 订阅（浏览器/PWA）。
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);
