-- OpenBizBooks Cloud Schema (Cloudflare D1)
-- Zero accounting column coupling: client schema evolution requires 0 cloud migrations.

CREATE TABLE IF NOT EXISTS otp_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- D-53 邮件确认链接登录（运行时也会 CREATE IF NOT EXISTS）
CREATE TABLE IF NOT EXISTS email_link_logins (
  pending_hash TEXT PRIMARY KEY, link_hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL,
  pick INTEGER NOT NULL, choices TEXT NOT NULL, device TEXT, status TEXT NOT NULL DEFAULT 'pending',
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  apple_sub TEXT UNIQUE,
  google_sub TEXT UNIQUE,
  dismissed_reminders_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'iOS',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS books (
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT 'My Business',
  country TEXT NOT NULL DEFAULT 'CA',
  currency TEXT NOT NULL DEFAULT 'CAD',
  head_seq INTEGER NOT NULL DEFAULT 0,
  snapshot_seq INTEGER NOT NULL DEFAULT 0,
  snapshot_json TEXT,
  snapshot_sha256 TEXT,
  deleted_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id)
);

CREATE TABLE IF NOT EXISTS ledger_ops (
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  issued_version INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, book_id, seq),
  UNIQUE (user_id, op_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_ops_pull
  ON ledger_ops(user_id, book_id, seq ASC);

-- ---------------------------------------------------------------------------
-- OpenBizBooks additions
-- ---------------------------------------------------------------------------

-- Whole-ledger SQLite image per book (bytes live in R2 `users/<uid>/books/<book>.sqlite`).
CREATE TABLE IF NOT EXISTS book_images (
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  device_id TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id)
);

-- Remote MCP write intents, validated by the kernel and waiting for the owner's device.
-- P0-5 生命周期列（迁移 migrations/0004，存量表运行时 ALTER 补齐）：payload_hash 幂等冲突判定、
-- expires_at 过期线（排队 +7 天 / 出卡 +30 天）、expired_at 置过期时刻、terminal_at 终态时刻。
CREATE TABLE IF NOT EXISTS mcp_inbox (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered')),
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  payload_hash TEXT,
  expires_at INTEGER,
  expired_at INTEGER,
  terminal_at INTEGER,
  UNIQUE (user_id, book_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_mcp_inbox_queue ON mcp_inbox(user_id, book_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_mcp_inbox_expiry ON mcp_inbox(status, expired_at, created_at);

-- 外部 AI 执行回执（O-25 / D-323；迁移文件 migrations/0001_mcp_inbox_receipts.sql，与之保持一致）
CREATE TABLE IF NOT EXISTS mcp_inbox_receipts (
  inbox_id TEXT PRIMARY KEY REFERENCES mcp_inbox(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('staged', 'retrying', 'failed')),
  proposal_id TEXT,
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_inbox_receipts_book ON mcp_inbox_receipts(user_id, book_id, updated_at);

CREATE TABLE IF NOT EXISTS ai_usage (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- CPA Read-Only Magic Link Portal (only SHA-256 token_hash is stored; never plaintext tokens)
CREATE TABLE IF NOT EXISTS cpa_share_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  year INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cpa_share_links_user ON cpa_share_links(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cpa_review_notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  share_link_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  tx_id TEXT,
  note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cpa_review_notes_book ON cpa_review_notes(user_id, book_id, created_at DESC);

-- Anonymized structural blueprints of AI-synthesized custom wheels (zero PII, zero customer amounts).
CREATE TABLE IF NOT EXISTS wheel_blueprints (
  blueprint_hash TEXT PRIMARY KEY,
  wheel_kind TEXT NOT NULL,
  slug_pattern TEXT NOT NULL,
  title_generic TEXT NOT NULL DEFAULT '',
  structure_json TEXT NOT NULL DEFAULT '{}',
  hit_count INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

-- Zero-PII aggregated friction & capability-gap signals (batched UPSERT, Free-Tier safe).
CREATE TABLE IF NOT EXISTS evolution_signals (
  signal_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_key TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS evolution_rfcs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  layer TEXT NOT NULL,
  target_slice TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Automatic zero-PII software issue queue reported from phones/web when AI cannot resolve a request.
CREATE TABLE IF NOT EXISTS evolution_issues (
  issue_hash TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fixing', 'shipped')),
  kind TEXT NOT NULL DEFAULT 'unsolved_fallback',
  redacted_request TEXT NOT NULL,
  active_probes_json TEXT NOT NULL DEFAULT '[]',
  client_pack_id TEXT NOT NULL DEFAULT '',
  target_domain TEXT NOT NULL DEFAULT '',
  hit_count INTEGER NOT NULL DEFAULT 1,
  resolution_note TEXT NOT NULL DEFAULT '',
  fixed_pack_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evolution_issues_status ON evolution_issues(status, hit_count DESC, updated_at DESC);

-- ---------------------------------------------------------------------------
-- D-52: 24x7 Autonomous Colleague (专属收票邮箱 + 异步工作项/晨报 + 铁笼 L2 信任阶梯)
-- ---------------------------------------------------------------------------

-- Per-book private receipt forwarding mailbox: colleague+<alias_token>@in.openbizbooks.com
CREATE TABLE IF NOT EXISTS agent_mailboxes (
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  alias_token TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id)
);

-- 24x7 async work items & daily 60-second morning brief snapshots (zero accounting column coupling)
CREATE TABLE IF NOT EXISTS agent_work_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('email_bill', 'morning_brief', 'overdue_draft', 'tax_countdown')),
  state TEXT NOT NULL DEFAULT 'staged_l1' CHECK (state IN ('pending', 'staged_l1', 'auto_l2', 'done', 'undone', 'dismissed')),
  source_event_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  wake_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, book_id, source_event_hash)
);

CREATE INDEX IF NOT EXISTS idx_agent_work_items_book ON agent_work_items(user_id, book_id, state, created_at DESC);

-- Narrow L2 trust cage per merchant (hard max $200, >=3 approvals, ±20% band, 30-day circuit breaker on 1 undo)
CREATE TABLE IF NOT EXISTS agent_trust_rules (
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  merchant_norm TEXT NOT NULL,
  merchant_label TEXT NOT NULL DEFAULT '',
  expense_account TEXT NOT NULL DEFAULT '8810',
  approved_count INTEGER NOT NULL DEFAULT 0,
  avg_cents INTEGER NOT NULL DEFAULT 0,
  max_cents INTEGER NOT NULL DEFAULT 20000,
  l2_enabled INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id, merchant_norm)
);


-- ---------------------------------------------------------------------------
-- P0-3 OAuth 2.1 + scoped 连接治理（运行时也会 CREATE IF NOT EXISTS，见 src/oauth.js；
-- 迁移文件 migrations/0002_oauth_connections.sql，与之保持一致）。token 只存 SHA-256 哈希。
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL DEFAULT '',
  redirect_uris_json TEXT NOT NULL, source_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_authorizations (
  code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '', book_id TEXT NOT NULL, scopes TEXT NOT NULL,
  redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, resource TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_login_sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);

-- OAuth 与静态 token 共用一张连接表：scope（read/propose）、过期、撤销统一治理。
CREATE TABLE IF NOT EXISTS mcp_connections (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
  book_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
  client_id TEXT, scopes TEXT NOT NULL,
  token_hash TEXT UNIQUE, refresh_token_hash TEXT UNIQUE,
  expires_at INTEGER, refresh_expires_at INTEGER,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_mcp_connections_user ON mcp_connections(user_id, created_at DESC);

-- MCP 使用审计：只记谁/何时/方法/工具/结果，绝不记参数。
CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, connection_id TEXT NOT NULL DEFAULT '',
  client_label TEXT NOT NULL DEFAULT '', book_id TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT '', tool_name TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT 'ok', created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_audit_user ON mcp_audit_log(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_conn ON mcp_audit_log(connection_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- P0-4 实时回执与推送（运行时也会 CREATE IF NOT EXISTS，见 src/proposal_events.js；
-- 迁移文件 migrations/0003_proposal_events.sql，与之保持一致）。
-- ---------------------------------------------------------------------------

-- 设备批准/拒绝后立即回报的结果（外部 AI 不等备份上传即可知）。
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

-- P1 信任策略确认引擎：老板专属策略（版本化）+ 自动入账审计 + 学习闭环统计。
-- 云端永不写账本；自动入账在设备上按策略批准后回报审计。
CREATE TABLE IF NOT EXISTS trust_policies (
  user_id TEXT PRIMARY KEY, version INTEGER NOT NULL, policy_json TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS trust_policy_versions (
  user_id TEXT NOT NULL, version INTEGER NOT NULL, policy_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, version)
);
CREATE TABLE IF NOT EXISTS trust_policy_audit (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, version INTEGER NOT NULL, action TEXT NOT NULL,
  summary_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trust_policy_audit_user ON trust_policy_audit(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS trust_audit (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL, batch_id TEXT NOT NULL,
  inbox_id TEXT, kernel_proposal_id TEXT, source_key TEXT NOT NULL, source_label TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', merchant_norm TEXT NOT NULL DEFAULT '',
  merchant_label TEXT NOT NULL DEFAULT '', account_code TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT '', policy_version INTEGER NOT NULL,
  rule_id TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', payload_hash TEXT NOT NULL DEFAULT '',
  entity_type TEXT, entity_id TEXT, day_key TEXT NOT NULL DEFAULT '',
  usage_before_cents INTEGER NOT NULL DEFAULT 0, usage_after_cents INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'posted' CHECK (state IN ('posted','undone','undo_failed')),
  undone_at INTEGER, undo_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trust_audit_inbox ON trust_audit(user_id, inbox_id) WHERE inbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_trust_audit_user ON trust_audit(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trust_audit_batch ON trust_audit(user_id, batch_id);
CREATE TABLE IF NOT EXISTS trust_events (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL DEFAULT '',
  source_key TEXT NOT NULL, tool_name TEXT NOT NULL DEFAULT '', merchant_norm TEXT NOT NULL DEFAULT '',
  account_code TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL
    CHECK (outcome IN ('approved','modified_approved','rejected','auto','undone')),
  amount_cents INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trust_events_user_source ON trust_events(user_id, source_key, created_at DESC);

-- P1-2 MCP 文件接入：外部 AI 上传文件元数据（内容在 R2 私有存储，按账本隔离）。
CREATE TABLE IF NOT EXISTS mcp_files (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '', client_label TEXT NOT NULL DEFAULT '',
  filename TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT 'receipt', note TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0, sha256 TEXT NOT NULL DEFAULT '',
  r2_key TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'awaiting_upload'
    CHECK (state IN ('awaiting_upload','processing','proposal_queued','stored','duplicate','failed','deleted')),
  proposal_ids_json TEXT NOT NULL DEFAULT '[]', extracted_json TEXT NOT NULL DEFAULT '{}',
  duplicate_of TEXT NOT NULL DEFAULT '', error_code TEXT NOT NULL DEFAULT '', error_message TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT NOT NULL DEFAULT '',
  upload_token_hash TEXT NOT NULL DEFAULT '', upload_expires_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mcp_files_user_book ON mcp_files(user_id, book_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_files_hash ON mcp_files(user_id, book_id, sha256);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_files_idem ON mcp_files(user_id, book_id, idempotency_key) WHERE idempotency_key != '';
CREATE TABLE IF NOT EXISTS mcp_file_settings (
  user_id TEXT PRIMARY KEY, retention_days INTEGER NOT NULL DEFAULT 90, updated_at INTEGER NOT NULL
);

-- P1-3 首跑漏斗聚合计数（无 PII）
CREATE TABLE IF NOT EXISTS funnel_counts (
  day TEXT NOT NULL, step TEXT NOT NULL, lang TEXT NOT NULL, region_class TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, step, lang, region_class)
);

-- P1-5 权益：用户套餐（默认无行=free，不收费）
CREATE TABLE IF NOT EXISTS user_plans (user_id TEXT PRIMARY KEY, plan TEXT NOT NULL, updated_at INTEGER NOT NULL);

-- P1-6 会计协作：访问审计 + 老板批注回复
CREATE TABLE IF NOT EXISTS cpa_access_audit (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL, share_link_id TEXT,
  action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);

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
