-- 回滚 0004：删生命周期列与索引（只丢幂等 hash/TTL 标记，不影响账本与队列本身；
-- 回滚后旧代码仍可运行，同 key 不同参数冲突判定与 TTL 一并失效）。
DROP INDEX IF EXISTS idx_mcp_inbox_expiry;
ALTER TABLE mcp_inbox DROP COLUMN terminal_at;
ALTER TABLE mcp_inbox DROP COLUMN expired_at;
ALTER TABLE mcp_inbox DROP COLUMN expires_at;
ALTER TABLE mcp_inbox DROP COLUMN payload_hash;
