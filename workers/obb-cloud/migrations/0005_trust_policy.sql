-- P1 信任策略确认引擎（运行时 CREATE IF NOT EXISTS 同步建表，此文件为正式迁移记录）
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
