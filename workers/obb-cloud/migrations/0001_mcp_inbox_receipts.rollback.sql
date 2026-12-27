-- 回滚 0001_mcp_inbox_receipts.sql：只删这一张新表（里面只有回执记录，丢了不影响账本和收件箱）。
-- 回滚后云端代码自动退回旧行为（回执不可用，get_proposal_status 只能读到设备备份里的卡片状态）。
DROP INDEX IF EXISTS idx_mcp_inbox_receipts_book;
DROP TABLE IF EXISTS mcp_inbox_receipts;
