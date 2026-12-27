-- 用途：外部 AI「执行回执」（O-25 / D-323）。只加不删：新增一张表，不改、不删任何已有表和数据。
-- 幂等：CREATE ... IF NOT EXISTS，重复执行无副作用。
-- 回滚：同目录 0001_mcp_inbox_receipts.rollback.sql（只删这一张新表，不碰 mcp_inbox 等旧数据）。
-- 线上执行前必须先备份线上库并还原验证；本文件只在本机 D1 验证过，未对线上执行。
-- 代码侧对「表还不存在」做了降级（回执缺失时按旧行为工作），所以先部署代码后补迁移也不会出错。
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
