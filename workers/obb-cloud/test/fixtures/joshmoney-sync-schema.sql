-- JoshMoney 2.0 Single-User Multi-Device Sync Schema (Cloudflare D1)
-- Zero accounting column coupling: client schema evolution requires 0 cloud migrations.

CREATE TABLE IF NOT EXISTS otp_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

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

-- 邮件「确认登录」+ 确认页三选一配对数字（JoshLabs 标准，2026-12-01）；运行时也会 CREATE IF NOT EXISTS
CREATE TABLE IF NOT EXISTS email_link_logins (
  pending_hash TEXT PRIMARY KEY,
  link_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  pick INTEGER NOT NULL,
  choices TEXT NOT NULL,
  device TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
