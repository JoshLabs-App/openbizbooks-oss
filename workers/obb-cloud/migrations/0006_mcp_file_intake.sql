-- P1-2 MCP 文件接入（运行时 CREATE IF NOT EXISTS 同步建表，此文件为正式迁移记录）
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
