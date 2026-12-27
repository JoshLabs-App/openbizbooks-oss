-- P1-6 会计协作：访问审计表 + 批注老板回复列
CREATE TABLE IF NOT EXISTS cpa_access_audit (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, book_id TEXT NOT NULL, share_link_id TEXT,
  action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
ALTER TABLE cpa_review_notes ADD COLUMN owner_reply TEXT;
ALTER TABLE cpa_review_notes ADD COLUMN owner_replied_at INTEGER;
