-- P0-5 幂等与提案生命周期硬化：mcp_inbox 加 payload_hash / expires_at / expired_at / terminal_at。
-- 存量生产表由运行时 ensureInboxLifecycleColumns 幂等 ALTER 补齐（proposal_lifecycle.js），
-- 本文件是迁移记录；新装走 schema.sql。回滚：0004_proposal_lifecycle.rollback.sql。
ALTER TABLE mcp_inbox ADD COLUMN payload_hash TEXT;
ALTER TABLE mcp_inbox ADD COLUMN expires_at INTEGER;
ALTER TABLE mcp_inbox ADD COLUMN expired_at INTEGER;
ALTER TABLE mcp_inbox ADD COLUMN terminal_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_mcp_inbox_expiry ON mcp_inbox(status, expired_at, created_at);
