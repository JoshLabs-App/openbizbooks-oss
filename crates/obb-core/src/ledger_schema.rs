//! 用途：定义 SQLite STRICT 复式总账表结构、ISSUED_DOCUMENT_LOCKED 物理防篡改触发器与新建账本默认科目初始化。

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use serde_json::{json, Value};

const CORE_BOOTSTRAP_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS jm_core_context (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  applying_remote INTEGER NOT NULL DEFAULT 0,
  status_transition_open INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT OR IGNORE INTO jm_core_context (id, applying_remote, status_transition_open) VALUES (1, 0, 0);

CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  legal_name TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'CA',
  region TEXT NOT NULL DEFAULT 'ON',
  currency TEXT NOT NULL DEFAULT 'CAD',
  legal_form TEXT NOT NULL DEFAULT 'sole_prop',
  tax_registered INTEGER NOT NULL DEFAULT 0 CHECK (tax_registered IN (0, 1)),
  tax_registration_number TEXT NOT NULL DEFAULT '',
  tax_method TEXT NOT NULL DEFAULT 'regular',
  tax_reporting_period TEXT NOT NULL DEFAULT 'auto',
  fiscal_year_end_month INTEGER NOT NULL DEFAULT 12,
  active_taxpack_id TEXT NOT NULL DEFAULT 'taxpack-2026',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'vendor',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  tax_id TEXT NOT NULL DEFAULT '',
  is_contractor INTEGER NOT NULL DEFAULT 0 CHECK (is_contractor IN (0, 1)),
  geocode_json TEXT NOT NULL DEFAULT '{}',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS contacts_book_name_idx ON contacts (book_id, name);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  sub_kind TEXT NOT NULL DEFAULT '',
  normal_side TEXT NOT NULL CHECK (normal_side IN ('debit', 'credit')),
  report_line TEXT NOT NULL DEFAULT '',
  deductible INTEGER NOT NULL DEFAULT 1 CHECK (deductible IN (0, 1)),
  itc_eligible INTEGER NOT NULL DEFAULT 1 CHECK (itc_eligible IN (0, 1)),
  meals_percent INTEGER NOT NULL DEFAULT 100,
  opening_balance_cents INTEGER NOT NULL DEFAULT 0,
  balance_cents INTEGER NOT NULL DEFAULT 0,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (book_id, code)
) STRICT;

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  entry_kind TEXT NOT NULL DEFAULT 'journal',
  date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'posted', 'void')),
  memo TEXT NOT NULL DEFAULT '',
  contact_id TEXT,
  source_module_id TEXT,
  source_doc_id TEXT,
  drive_file_id TEXT,
  source_proposal_id TEXT,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  total_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS transactions_book_date_idx ON transactions (book_id, date, status);

CREATE TABLE IF NOT EXISTS transaction_lines (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  line_no INTEGER NOT NULL DEFAULT 0,
  account_id TEXT NOT NULL,
  debit_cents INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  tax_code TEXT NOT NULL DEFAULT '',
  tax_rate_bps INTEGER NOT NULL DEFAULT 0,
  report_line_at_entry TEXT NOT NULL DEFAULT '',
  contact_id TEXT,
  description TEXT NOT NULL DEFAULT '',
  CHECK (NOT (debit_cents > 0 AND credit_cents > 0))
) STRICT;

CREATE INDEX IF NOT EXISTS tx_lines_tx_idx ON transaction_lines (transaction_id, line_no);
CREATE INDEX IF NOT EXISTS tx_lines_account_idx ON transaction_lines (account_id);

CREATE TABLE IF NOT EXISTS jm_module_docs (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  doc_number TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'issued', 'sent', 'partial', 'paid', 'void', 'archived')),
  is_locked INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0, 1)),
  issued_version INTEGER NOT NULL DEFAULT 0,
  doc_date TEXT NOT NULL,
  due_date TEXT,
  contact_id TEXT,
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  paid_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'CAD',
  summary TEXT NOT NULL DEFAULT '',
  drive_file_id TEXT,
  posted_transaction_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS jm_module_docs_book_mod_idx
  ON jm_module_docs (book_id, module_id, status, doc_date);

CREATE TABLE IF NOT EXISTS module_registry (
  book_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('core', 'feature', 'taxpack', 'industry', 'skill')),
  version TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  content_sha256 TEXT NOT NULL DEFAULT '',
  package_sha256 TEXT NOT NULL DEFAULT '',
  dependencies_json TEXT NOT NULL DEFAULT '[]',
  manifest_json TEXT NOT NULL DEFAULT '{}',
  posting_rules_json TEXT NOT NULL DEFAULT '{}',
  tools_json TEXT NOT NULL DEFAULT '[]',
  probes_json TEXT NOT NULL DEFAULT '[]',
  views_json TEXT NOT NULL DEFAULT '{}',
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (book_id, module_id)
) STRICT;

CREATE TABLE IF NOT EXISTS ai_proposals (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  tier INTEGER NOT NULL CHECK (tier IN (1, 2)),
  tool_name TEXT NOT NULL,
  module_id TEXT NOT NULL DEFAULT 'core',
  action_kind TEXT NOT NULL CHECK (action_kind IN (
    'post_journal',
    'upsert_module_doc',
    'transition_module_doc',
    'record_doc_payment',
    'toggle_module'
  )),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'failed')),
  actor TEXT NOT NULL,
  source_ref TEXT NOT NULL DEFAULT '',
  reasoning TEXT NOT NULL DEFAULT '',
  confidence_bps INTEGER NOT NULL DEFAULT 10000,
  currency TEXT NOT NULL DEFAULT 'CAD',
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  color_role TEXT NOT NULL DEFAULT 'neutral'
    CHECK (color_role IN ('income_green', 'expense_red', 'tax_blue', 'neutral')),
  payload_json TEXT NOT NULL,
  dry_run_diff_json TEXT NOT NULL DEFAULT '{}',
  resolved_by TEXT,
  resolved_entity_type TEXT,
  resolved_entity_id TEXT,
  resolved_op_id TEXT,
  rejection_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (book_id, idempotency_key)
) STRICT;

CREATE INDEX IF NOT EXISTS ai_proposals_book_status_idx
  ON ai_proposals (book_id, status, created_at);

CREATE TABLE IF NOT EXISTS merchant_rules (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  merchant_pattern TEXT NOT NULL,
  expense_account_id TEXT NOT NULL,
  payment_account_id TEXT,
  default_tax_code TEXT NOT NULL DEFAULT '',
  hit_count INTEGER NOT NULL DEFAULT 1,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (book_id, merchant_pattern)
) STRICT;

CREATE TABLE IF NOT EXISTS jm_oplog (
  op_id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  issued_version INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  server_seq INTEGER,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS jm_oplog_pending_idx
  ON jm_oplog (book_id, hlc) WHERE server_seq IS NULL;
CREATE INDEX IF NOT EXISTS jm_oplog_entity_hlc_idx
  ON jm_oplog (book_id, entity_type, entity_id, hlc);

CREATE TABLE IF NOT EXISTS jm_sync_state (
  book_id TEXT PRIMARY KEY,
  last_pulled_seq INTEGER NOT NULL DEFAULT 0,
  last_snapshot_seq INTEGER NOT NULL DEFAULT 0,
  last_hlc TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE TABLE IF NOT EXISTS jm_drive_files (
  local_name TEXT PRIMARY KEY,
  root_kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  drive_file_id TEXT,
  drive_folder_path TEXT NOT NULL DEFAULT '',
  drive_file_name TEXT NOT NULL DEFAULT '',
  icloud_synced INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS jm_drive_files_sha_idx ON jm_drive_files (sha256);

CREATE TABLE IF NOT EXISTS ai_custom_tools (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  wheel_kind TEXT NOT NULL CHECK (wheel_kind IN ('readonly_sql', 'formula_sheet', 'journal_template', 'custom_probe', 'csv_mapper')),
  trigger_phrases_json TEXT NOT NULL DEFAULT '[]',
  spec_json TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (book_id, slug)
) STRICT;

CREATE INDEX IF NOT EXISTS ai_custom_tools_book_idx
  ON ai_custom_tools (book_id, enabled, updated_at);

CREATE TABLE IF NOT EXISTS jm_learned_intents (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  pattern_key TEXT NOT NULL,
  sample_phrase TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  fixed_args_json TEXT NOT NULL DEFAULT '{}',
  hit_count INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (book_id, pattern_key)
) STRICT;

CREATE INDEX IF NOT EXISTS jm_learned_intents_book_idx
  ON jm_learned_intents (book_id, active, hit_count DESC);

CREATE TABLE IF NOT EXISTS jm_friction_events (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  target_key TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS jm_friction_events_book_idx
  ON jm_friction_events (book_id, resolved, kind, created_at DESC);

-- 提醒（D-320，只加不删）：本机提醒，到期出现在清单建议里；还不跟随同步，随整库备份走
CREATE TABLE IF NOT EXISTS jm_reminders (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  title TEXT NOT NULL,
  due_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  related_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS jm_reminders_book_idx ON jm_reminders (book_id, status, due_date);

CREATE TABLE IF NOT EXISTS jm_outbox (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email_document', 'cpa_link', 'cpa_pack')),
  target TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'handed_off', 'sent', 'failed', 'cancelled')),
  result_json TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS jm_outbox_book_idx ON jm_outbox (book_id, status, created_at);

CREATE TABLE IF NOT EXISTS jm_legacy_records (
  book_id TEXT NOT NULL,
  source_table TEXT NOT NULL,
  source_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  PRIMARY KEY (book_id, source_table, source_id)
) STRICT;
"#;

const IMMUTABILITY_TRIGGERS_SQL: &str = r#"
CREATE TRIGGER IF NOT EXISTS jm_guard_locked_module_doc_delete
BEFORE DELETE ON jm_module_docs
WHEN (SELECT applying_remote FROM jm_core_context WHERE id = 1) = 0
  AND (OLD.is_locked = 1 OR OLD.status != 'draft')
BEGIN
  SELECT RAISE(ABORT, 'ISSUED_DOCUMENT_LOCKED: revert module document to draft before deleting');
END;

CREATE TRIGGER IF NOT EXISTS jm_guard_locked_module_doc_update_closed
BEFORE UPDATE ON jm_module_docs
WHEN (SELECT applying_remote FROM jm_core_context WHERE id = 1) = 0
  AND (OLD.is_locked = 1 OR OLD.status != 'draft')
  AND (SELECT status_transition_open FROM jm_core_context WHERE id = 1) = 0
BEGIN
  SELECT RAISE(ABORT, 'ISSUED_DOCUMENT_LOCKED: revert module document to draft via status transition before editing');
END;

CREATE TRIGGER IF NOT EXISTS jm_guard_locked_module_doc_immutable_fields
BEFORE UPDATE ON jm_module_docs
WHEN (SELECT applying_remote FROM jm_core_context WHERE id = 1) = 0
  AND (OLD.is_locked = 1 OR OLD.status != 'draft')
  AND (SELECT status_transition_open FROM jm_core_context WHERE id = 1) = 1
  AND (
    NEW.subtotal_cents != OLD.subtotal_cents OR
    NEW.tax_cents != OLD.tax_cents OR
    NEW.total_cents != OLD.total_cents OR
    NEW.payload_json != OLD.payload_json OR
    NEW.module_id != OLD.module_id OR
    NEW.doc_type != OLD.doc_type
  )
BEGIN
  SELECT RAISE(ABORT, 'ISSUED_DOCUMENT_LOCKED: amounts and payload are immutable while locked; revert to draft first');
END;
"#;

pub fn bootstrap_database(conn: &DbConn) -> Result<(), CoreError> {
    conn.exec_batch(CORE_BOOTSTRAP_SQL)?;
    conn.exec_batch(IMMUTABILITY_TRIGGERS_SQL)?;
    migrate_ai_custom_tools_wheel_kind(conn)?;
    run_local_migrations(conn)?;
    let _ = crate::migrate_joshmoney::heal_imported_joshmoney_books(conn)?;
    Ok(())
}

fn migrate_ai_custom_tools_wheel_kind(conn: &DbConn) -> Result<(), CoreError> {
    let Some(sql) = conn.query_string(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='ai_custom_tools'",
        &[],
    )? else {
        return Ok(());
    };
    if sql.contains("'custom_probe'") {
        return Ok(());
    }
    conn.in_transaction(|db| {
        db.exec_batch(
            r#"
CREATE TABLE ai_custom_tools_v2 (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  wheel_kind TEXT NOT NULL CHECK (wheel_kind IN ('readonly_sql', 'formula_sheet', 'journal_template', 'custom_probe', 'csv_mapper')),
  trigger_phrases_json TEXT NOT NULL DEFAULT '[]',
  spec_json TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (book_id, slug)
) STRICT;
INSERT INTO ai_custom_tools_v2 SELECT * FROM ai_custom_tools;
DROP TABLE ai_custom_tools;
ALTER TABLE ai_custom_tools_v2 RENAME TO ai_custom_tools;
CREATE INDEX IF NOT EXISTS ai_custom_tools_book_idx
  ON ai_custom_tools (book_id, enabled, updated_at);
"#,
        )
    })
}

/// 带版本号的本机迁移（D-329）：已发布的表改结构（约束 / 列）一律在这里加一条，不能只改 `CREATE TABLE IF NOT EXISTS`
/// （老库里表已存在，那句不会执行）。每条有唯一编号，登记在 `jm_local_migrations`；每条自己再按「表现在长什么样」判断，
/// 所以老备份还原后（没有登记）也能补上，重复启动不会重建。每条在一个事务里完成，失败整体回滚，不碰账本其它表。
const LOCAL_MIGRATIONS: &[(&str, fn(&DbConn) -> Result<(), CoreError>)] =
    &[("0001_jm_outbox_status_handed_off", migrate_jm_outbox_handed_off)];

fn run_local_migrations(conn: &DbConn) -> Result<(), CoreError> {
    conn.exec_batch(
        "CREATE TABLE IF NOT EXISTS jm_local_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;",
    )?;
    for (id, run) in LOCAL_MIGRATIONS {
        if conn.query_i64("SELECT COUNT(*) FROM jm_local_migrations WHERE id = ?", &[(*id).into()])?.unwrap_or(0) > 0 {
            continue;
        }
        run(conn)?;
        conn.execute(
            "INSERT OR IGNORE INTO jm_local_migrations (id, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
            &[(*id).into()],
        )?;
    }
    Ok(())
}

/// 0001：jm_outbox.status 的约束加上 handed_off（D-325）。旧库的约束只允许 queued/sent/failed/cancelled，
/// 记录「已交给系统分享」会报 CHECK constraint failed。重建成新约束并原样拷回已有行（列名逐个写明，行不变）。
fn migrate_jm_outbox_handed_off(conn: &DbConn) -> Result<(), CoreError> {
    let Some(sql) = conn.query_string("SELECT sql FROM sqlite_master WHERE type='table' AND name='jm_outbox'", &[])? else {
        return Ok(());
    };
    if sql.contains("'handed_off'") {
        return Ok(());
    }
    conn.in_transaction(|db| {
        db.exec_batch(
            r#"
DROP TABLE IF EXISTS jm_outbox_v2;
CREATE TABLE jm_outbox_v2 (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email_document', 'cpa_link', 'cpa_pack')),
  target TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'handed_off', 'sent', 'failed', 'cancelled')),
  result_json TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO jm_outbox_v2 (id, book_id, channel, target, payload_json, status, result_json, created_at, updated_at)
  SELECT id, book_id, channel, target, payload_json, status, result_json, created_at, updated_at FROM jm_outbox;
DROP TABLE jm_outbox;
ALTER TABLE jm_outbox_v2 RENAME TO jm_outbox;
CREATE INDEX IF NOT EXISTS jm_outbox_book_idx ON jm_outbox (book_id, status, created_at);
"#,
        )
    })
}

struct DefaultAccountSpec {
    code: &'static str,
    name: &'static str,
    kind: &'static str,
    sub_kind: &'static str,
    normal_side: &'static str,
    report_line: &'static str,
    deductible: i64,
    itc_eligible: i64,
    meals_percent: i64,
}

const DEFAULT_ACCOUNTS: &[DefaultAccountSpec] = &[
    DefaultAccountSpec { code: "1000", name: "Operating Bank", kind: "asset", sub_kind: "bank", normal_side: "debit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "1100", name: "Accounts Receivable", kind: "asset", sub_kind: "receivable", normal_side: "debit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "1200", name: "Tax Recoverable (ITC)", kind: "asset", sub_kind: "tax_receivable", normal_side: "debit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "1210", name: "QST Recoverable (ITR)", kind: "asset", sub_kind: "tax_receivable", normal_side: "debit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "2000", name: "Credit Card", kind: "liability", sub_kind: "credit_card", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "2100", name: "Accounts Payable", kind: "liability", sub_kind: "payable", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "2200", name: "Sales Tax Payable", kind: "liability", sub_kind: "tax_payable", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "2210", name: "QST Payable", kind: "liability", sub_kind: "tax_payable", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "2220", name: "PST Payable", kind: "liability", sub_kind: "tax_payable", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "2300", name: "Payroll Liabilities", kind: "liability", sub_kind: "payroll_liability", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "3000", name: "Owner Equity", kind: "equity", sub_kind: "equity", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "4000", name: "Sales Revenue", kind: "revenue", sub_kind: "sales", normal_side: "credit", report_line: "8000", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "8523", name: "Meals & Entertainment", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8523", deductible: 1, itc_eligible: 1, meals_percent: 50 },
    DefaultAccountSpec { code: "8810", name: "Office Supplies", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8810", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    DefaultAccountSpec { code: "8811", name: "Software & Subscriptions", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8811", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    DefaultAccountSpec { code: "9060", name: "Wages & Salaries", kind: "expense", sub_kind: "payroll", normal_side: "debit", report_line: "9060", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    DefaultAccountSpec { code: "9281", name: "Motor Vehicle / Mileage", kind: "expense", sub_kind: "mileage", normal_side: "debit", report_line: "9281", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    DefaultAccountSpec { code: "9270", name: "Other Expenses", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9270", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

pub fn seed_default_accounts(
    conn: &DbConn,
    book_id: &str,
    now_iso: &str,
) -> Result<usize, CoreError> {
    let mut created = 0usize;
    for spec in DEFAULT_ACCOUNTS {
        let acc_id = format!("{book_id}:{}", spec.code);
        let changed = conn.execute(
            r#"INSERT OR IGNORE INTO accounts
               (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
                deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
                is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, 0, ?, ?)"#,
            &[
                acc_id.into(),
                book_id.into(),
                spec.code.into(),
                spec.name.into(),
                spec.kind.into(),
                spec.sub_kind.into(),
                spec.normal_side.into(),
                spec.report_line.into(),
                spec.deductible.into(),
                spec.itc_eligible.into(),
                spec.meals_percent.into(),
                now_iso.into(),
                now_iso.into(),
            ],
        )?;
        created += changed;
    }
    created += crate::jm_catalog::seed_official_jm_accounts(conn, book_id, now_iso)?;
    Ok(created)
}

#[allow(clippy::too_many_arguments)]
pub fn create_book_with_defaults(
    conn: &DbConn,
    book_id: &str,
    name: &str,
    country: &str,
    region: &str,
    currency: &str,
    tax_registered: bool,
    opening_bank_cents: i64,
    now_iso: &str,
) -> Result<Value, CoreError> {
    if book_id.trim().is_empty() || name.trim().is_empty() {
        return Err(CoreError::invalid_input("book_id and name are required"));
    }
    conn.in_transaction(|db| {
        db.execute(
            r#"INSERT INTO books
               (id, name, legal_name, country, region, currency, legal_form, tax_registered,
                tax_registration_number, tax_method, tax_reporting_period, fiscal_year_end_month,
                active_taxpack_id, metadata_json, created_at, updated_at)
               VALUES (?, ?, '', ?, ?, ?, 'sole_prop', ?, '', 'regular', 'auto', 12, 'taxpack-2026', '{}', ?, ?)"#,
            &[
                book_id.into(),
                name.into(),
                country.into(),
                region.into(),
                currency.into(),
                tax_registered.into(),
                now_iso.into(),
                now_iso.into(),
            ],
        )?;
        seed_default_accounts(db, book_id, now_iso)?;
        if opening_bank_cents != 0 {
            let bank_id = format!("{book_id}:1000");
            db.execute(
                "UPDATE accounts SET opening_balance_cents = ?, balance_cents = ?, updated_at = ? WHERE id = ?",
                &[
                    opening_bank_cents.into(),
                    opening_bank_cents.into(),
                    now_iso.into(),
                    bank_id.into(),
                ],
            )?;
        }
        Ok(json!({
            "id": book_id,
            "name": name,
            "country": country,
            "region": region,
            "currency": currency,
            "taxRegistered": tax_registered,
            "openingBankCents": opening_bank_cents
        }))
    })
}
