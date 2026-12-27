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
