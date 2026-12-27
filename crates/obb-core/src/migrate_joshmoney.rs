//! 用途：JoshMoney 2.x 历史账本确定性迁移引擎（科目映射、复式分录重建与逐年逐户余额核对）。
//! JoshMoney 2.x → OpenBizBooks migration (deterministic, kernel-side).
//!
//! Input is one JoshMoney book flattened to its table rows (the same shape as JoshMoney's
//! `BookSnapshot.tables`, produced by `obb-cloud /v1/joshmoney/export` from snapshot + OpLog).
//!
//! JoshMoney line semantics (from joshmoney-core `ledger_db.rs` / `money.rs`):
//!   `amount` = net (ex-tax) dollars, `tax_amount` = non-recoverable tax (income: tax collected),
//!   `itc_amount` = recoverable input tax; gross = amount + tax_amount + itc_amount; an income
//!   line adds gross to its account, an expense line subtracts it; only `review_status`
//!   'confirmed' (or NULL) counts.
//!
//! Mapping: business → book profile; each JoshMoney account → its own asset / liability account
//! (+ opening-balance entry against 3000 Owner Equity); each category → its own expense or
//! revenue account carrying the T2125 line / deductible / ITC / meals flags; each confirmed
//! transaction → one balanced journal entry; invoices → locked historical documents (NOT posted,
//! revenue is already in the transactions); contacts and merchant rules copied; everything else
//! (payroll, employees, reminders, recurring, bills, pending transactions, …) archived verbatim in
//! `jm_legacy_records`. The run is atomic; `dry_run` rolls back and only returns the report.

#[path = "migrate_joshmoney_recurring.rs"]
mod recurring;
#[path = "migrate_joshmoney_payroll.rs"]
mod payroll;
#[path = "migrate_joshmoney_modules.rs"]
mod modules;
#[path = "migrate_joshmoney_heal.rs"]
pub mod heal;

pub use heal::heal_imported_joshmoney_books;
pub use modules::{upgrade_legacy_joshmoney_modules, LegacyModulesUpgradeReport};
pub use recurring::{upgrade_legacy_recurring_records, LegacyRecurringUpgradeReport};

use crate::errors::CoreError;
use crate::ledger_db::{
    create_book_with_defaults, post_journal_entry, upsert_merchant_rule, JournalEntryInput, JournalLineInput,
};
use crate::money::Cents;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};

pub(super) type Row = Map<String, Value>;

/// Strips plaintext SIN/SSN tax-ID fields before writing rows into `jm_legacy_records`
/// (which is part of `BOOK_SCOPED_TABLES` and replicated in cloud snapshots).
pub(super) fn sanitize_legacy_row(r: &Row) -> Row {
    let mut clean = Row::with_capacity(r.len());
    let mut had_tax_id = false;
    for (k, v) in r {
        let lower = k.to_ascii_lowercase();
        let is_sensitive = matches!(
            lower.as_str(),
            "sin" | "ssn" | "sin_number" | "ssn_number" | "social_insurance_number" | "social_security_number"
        );
        if is_sensitive {
            let non_empty = match v {
                Value::String(st) => !st.trim().is_empty(),
                Value::Number(_) => true,
                _ => false,
            };
            if non_empty {
                had_tax_id = true;
            }
            continue;
        }
        clean.insert(k.clone(), v.clone());
    }
    if had_tax_id {
        clean.insert("has_sin_on_file".to_string(), Value::Bool(true));
    }
    clean
}

pub(super) fn s(r: &Row, k: &str) -> String {
    match r.get(k) {
        Some(Value::String(v)) => v.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}
pub(super) fn opt_s(r: &Row, k: &str) -> Option<String> {
    let v = s(r, k);
    if v.trim().is_empty() { None } else { Some(v) }
}
pub(super) fn f(r: &Row, k: &str) -> f64 {
    match r.get(k) {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(v)) => v.trim().parse().unwrap_or(0.0),
        _ => 0.0,
    }
}
pub(super) fn i(r: &Row, k: &str) -> i64 {
    match r.get(k) {
        Some(Value::Number(n)) => n.as_i64().unwrap_or_else(|| n.as_f64().unwrap_or(0.0) as i64),
        Some(Value::String(v)) => v.trim().parse().unwrap_or(0),
        Some(Value::Bool(b)) => *b as i64,
        _ => 0,
    }
}
pub(super) fn cents(r: &Row, k: &str) -> i64 {
    Cents::from_dollars(f(r, k)).0
}

pub(super) fn rows(tables: &Value, name: &str) -> Vec<Row> {
    tables
        .get(name)
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_object().cloned()).collect())
        .unwrap_or_default()
}

fn confirmed(tx: &Row) -> bool {
    matches!(s(tx, "review_status").as_str(), "" | "confirmed")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountCheck {
    pub jm_account_id: String,
    pub name: String,
    pub jm_type: String,
    pub obb_account: String,
    pub jm_stored_cents: i64,
    pub jm_recomputed_cents: i64,
    pub obb_cents: i64,
    pub matches: bool,
    pub jm_internally_consistent: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YearTotals {
    pub year: String,
    pub jm_income_cents: i64,
    pub jm_expense_cents: i64,
    pub obb_income_cents: i64,
    pub obb_expense_cents: i64,
    pub matches: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    pub dry_run: bool,
    pub book_id: String,
    pub business_name: String,
    pub accounts_created: usize,
    pub categories_mapped: usize,
    pub contacts_imported: usize,
    pub transactions_posted: usize,
    pub transactions_skipped_pending: usize,
    pub invoices_imported: usize,
    pub merchant_rules_imported: usize,
    pub archived_records: BTreeMap<String, usize>,
    pub account_checks: Vec<AccountCheck>,
    pub year_totals: Vec<YearTotals>,
    pub all_balances_match: bool,
    pub warnings: Vec<String>,
}

pub(super) const LEGACY_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS jm_legacy_records (
  book_id TEXT NOT NULL,
  source_table TEXT NOT NULL,
  source_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  PRIMARY KEY (book_id, source_table, source_id)
) STRICT;
"#;

fn invoice_status(jm: &str, paid: i64, total: i64) -> &'static str {
    match jm {
        "draft" => "draft",
        "void" | "voided" | "cancelled" => "void",
        "paid" => "paid",
        "partial" | "partially_paid" => "partial",
        _ if total > 0 && paid >= total => "paid",
        _ if paid > 0 => "partial",
        _ => "sent",
    }
}

/// Runs (or previews) the migration of one JoshMoney book into a NEW OpenBizBooks book.
pub fn migrate_joshmoney_book(
    conn: &DbConn,
    target_book_id: &str,
    source: &Value,
    device_id: &str,
    now_iso: &str,
    dry_run: bool,
) -> Result<MigrationReport, CoreError> {
    conn.exec_batch(LEGACY_SQL)?;
    let exists = conn
        .query_i64("SELECT COUNT(*) FROM books WHERE id = ?", &[target_book_id.into()])?
        .unwrap_or(0);
    if exists > 0 {
        return Err(CoreError::with_recovery(
            "MIGRATION_TARGET_EXISTS",
            format!("book '{target_book_id}' already exists"),
            "Import JoshMoney data into a new, empty book (pick another book id or start a fresh ledger).",
            None,
        ));
    }
    let tables = source.get("tables").unwrap_or(source);
    let mut out: Option<MigrationReport> = None;
    let work = |db: &DbConn| -> Result<MigrationReport, CoreError> {
        let r = run(db, target_book_id, tables, device_id, now_iso, dry_run)?;
        Ok(r)
    };
    if dry_run {
        conn.in_savepoint("obb_jm_migrate_preview", false, |db| {
            out = Some(work(db)?);
            Ok(())
        })?;
    } else {
        conn.in_transaction(|db| {
            out = Some(work(db)?);
            Ok(())
        })?;
    }
    out.ok_or_else(|| CoreError::new("INTERNAL_ERROR", "migration produced no report"))
}

fn effective_jm_fiscal_year_end_month(biz: &Row, legal_form: &str) -> i64 {
    let raw_fy = i(biz, "fiscal_year_end_month");
    let fy = if (1..=12).contains(&raw_fy) { raw_fy } else { 12 };
    if fy != 12 {
        return fy;
    }
    let filing = i(biz, "tax_filing_month");
    if legal_form.eq_ignore_ascii_case("corporation") && (1..=12).contains(&filing) {
        return filing;
    }
    fy
}

fn run(
    db: &DbConn,
    book: &str,
    tables: &Value,
    device: &str,
    now: &str,
    dry_run: bool,
) -> Result<MigrationReport, CoreError> {
    let mut warnings = Vec::new();
    let businesses = rows(tables, "businesses");
    let biz = businesses.first().cloned().ok_or_else(|| {
        CoreError::with_recovery("MIGRATION_SOURCE_INVALID", "JoshMoney export has no business row", "Re-export the JoshMoney book.", None)
    })?;
    let country = opt_s(&biz, "country").unwrap_or_else(|| "CA".into()).to_uppercase();
    let region = opt_s(&biz, "province").unwrap_or_else(|| if country == "CA" { "ON".into() } else { String::new() }).to_uppercase();
    let currency = opt_s(&biz, "currency").unwrap_or_else(|| if country == "US" { "USD".into() } else { "CAD".into() });
    let registered = i(&biz, "gst_registered") != 0;
    let name = opt_s(&biz, "name").unwrap_or_else(|| "JoshMoney 导入".into());
    let legal_form = opt_s(&biz, "legal_form").unwrap_or_else(|| "sole_prop".into());
    let fy_end_month = effective_jm_fiscal_year_end_month(&biz, &legal_form);
    create_book_with_defaults(db, book, &name, &country, &region, &currency, registered, 0, now)?;
    db.execute(
        r#"UPDATE books SET legal_name = ?, legal_form = ?, tax_method = ?, tax_registration_number = ?,
             fiscal_year_end_month = ?, tax_reporting_period = ?, metadata_json = ?, updated_at = ? WHERE id = ?"#,
        &[
            s(&biz, "legal_name").into(),
            legal_form.into(),
            opt_s(&biz, "tax_method").unwrap_or_else(|| "regular".into()).into(),
            s(&biz, "gst_account").into(),
            fy_end_month.into(),
            opt_s(&biz, "gst_reporting_period").unwrap_or_else(|| "auto".into()).into(),
            json!({ "importedFrom": "joshmoney", "jmBusinessId": s(&biz, "id"), "address": s(&biz, "address"), "bn": s(&biz, "bn") }).to_string().into(),
            now.into(),
            book.into(),
        ],
    )?;

    // ---- accounts
    let mut acc_map: HashMap<String, (String, bool)> = HashMap::new(); // jm id → (obb id, is_liability)
    let (mut next_asset, mut next_liab) = (1010, 2010);
    let jm_accounts = rows(tables, "accounts");
    for a in &jm_accounts {
        let liability = s(a, "type") == "credit_card";
        let code = if liability { next_liab += 1; next_liab - 1 } else { next_asset += 1; next_asset - 1 };
        let id = format!("{book}:{code}");
        db.execute(
            r#"INSERT INTO accounts (id, book_id, code, name, kind, sub_kind, normal_side, report_line, deductible,
                 itc_eligible, meals_percent, opening_balance_cents, balance_cents, is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, 0, 100, 0, 0, 0, ?, ?, ?)"#,
            &[
                id.as_str().into(),
                book.into(),
                code.to_string().into(),
                opt_s(a, "name").unwrap_or_else(|| s(a, "type")).into(),
                (if liability { "liability" } else { "asset" }).into(),
                (match s(a, "type").as_str() { "credit_card" => "credit_card", "cash" => "cash", _ => "bank" }).into(),
                (if liability { "credit" } else { "debit" }).into(),
                (i(a, "archived") != 0).into(),
                now.into(),
                now.into(),
            ],
        )?;
        if !dry_run {
            record_entity_mutation(db, book, "account", &id, "upsert", device, now)?;
        }
        acc_map.insert(s(a, "id"), (id, liability));
    }
    let fallback_account = format!("{book}:1000");

    // ---- categories (lazy: one OBB account per (category, kind) actually used)
    let cats: HashMap<String, Row> = rows(tables, "categories").into_iter().map(|c| (s(&c, "id"), c)).collect();
    let mut cat_map: HashMap<(String, bool), String> = HashMap::new(); // (jm cat, is_income) → obb account id
    let (mut next_exp, mut next_rev) = (6001, 4101);
    let mut category_account = |db: &DbConn, cat_id: &str, income: bool| -> Result<String, CoreError> {
        if let Some(id) = cat_map.get(&(cat_id.to_string(), income)) {
            return Ok(id.clone());
        }
        let c = cats.get(cat_id).cloned().unwrap_or_default();
        let code = if income { next_rev += 1; next_rev - 1 } else { next_exp += 1; next_exp - 1 };
        let id = format!("{book}:{code}");
        let label = opt_s(&c, "name").unwrap_or_else(|| if income { "Income (JoshMoney)".into() } else { "Expense (JoshMoney)".into() });
        let cid_l = cat_id.to_ascii_lowercase();
        let lbl_l = label.to_ascii_lowercase();
        let is_non_op = opt_s(&c, "key").unwrap_or_default().eq_ignore_ascii_case("non-operating")
            || cid_l == "non-operating" || cid_l == "non-operating-expense"
            || cid_l.ends_with("-non-operating") || cid_l.ends_with("-non-operating-expense")
            || lbl_l.contains("not on the tax return") || lbl_l.starts_with("non-operating")
            || label.starts_with("非营业收入") || label.starts_with("非营业支出") || label.contains("不进税表");
        let meals = if c.get("meals_percent").map(|v| v.is_null()).unwrap_or(true) { 100 } else { i(&c, "meals_percent") };
        db.execute(
            r#"INSERT INTO accounts (id, book_id, code, name, kind, sub_kind, normal_side, report_line, deductible,
                 itc_eligible, meals_percent, opening_balance_cents, balance_cents, is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)"#,
            &[
                id.as_str().into(),
                book.into(),
                code.to_string().into(),
                label.into(),
                (if income { "revenue" } else { "expense" }).into(),
                (if is_non_op { "non_operating" } else { "operating" }).into(),
                (if income { "credit" } else { "debit" }).into(),
                (if is_non_op { String::new() } else { s(&c, "t2125_line") }).into(),
                (if is_non_op { 0 } else if c.contains_key("deductible") { i(&c, "deductible") } else { 1 }).into(),
                (if is_non_op { 0 } else if c.contains_key("itc_eligible") { i(&c, "itc_eligible") } else { 1 }).into(),
                meals.into(),
                now.into(),
                now.into(),
            ],
        )?;
        if !dry_run {
            record_entity_mutation(db, book, "account", &id, "upsert", device, now)?;
        }
        cat_map.insert((cat_id.to_string(), income), id.clone());
        Ok(id)
    };

    // ---- contacts (infer customer/vendor/contractor role + copy cached geocode if present)
    let contact_roles = modules::infer_contact_roles(tables);
    let contact_geocodes = modules::extract_geocode_map(tables, now);
    let mut contact_map: HashMap<String, String> = HashMap::new();
    let mut contact_names: HashMap<String, String> = HashMap::new();
    for c in rows(tables, "contacts") {
        let jm_cid = s(&c, "id");
        let id = format!("{book}:c:{jm_cid}");
        let role = contact_roles.get(&jm_cid).copied().unwrap_or("contact");
        let addr = s(&c, "address");
        let geo_json = contact_geocodes
            .get(&jm_cid)
            .cloned()
            .unwrap_or_else(|| "{}".to_string());
        db.execute(
            r#"INSERT INTO contacts (id, book_id, name, role, email, phone, address, region, tax_id, is_contractor,
                 geocode_json, metadata_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
            &[
                id.as_str().into(),
                book.into(),
                opt_s(&c, "name").unwrap_or_else(|| "(no name)".into()).into(),
                role.into(),
                s(&c, "email").into(),
                s(&c, "phone").into(),
                addr.into(),
                s(&c, "province").into(),
                s(&c, "bn").into(),
                (i(&c, "is_contractor") != 0).into(),
                geo_json.into(),
                json!({ "importedFrom": "joshmoney", "merchantNote": s(&c, "merchant_note") }).to_string().into(),
                opt_s(&c, "created_at").unwrap_or_else(|| now.to_string()).into(),
                now.into(),
            ],
        )?;
        if !dry_run {
            record_entity_mutation(db, book, "contact", &id, "upsert", device, now)?;
        }
        contact_names.insert(jm_cid.clone(), s(&c, "name"));
        contact_map.insert(jm_cid, id);
    }

    // ---- opening balances (dated the day before the earliest transaction)
    let txs = rows(tables, "transactions");
    let mut lines_by_tx: HashMap<String, Vec<Row>> = HashMap::new();
    for l in rows(tables, "transaction_lines") {
        lines_by_tx.entry(s(&l, "transaction_id")).or_default().push(l);
    }
    let earliest = txs.iter().map(|t| s(t, "date")).filter(|d| d.len() >= 10).min().unwrap_or_else(|| now[..10].to_string());
    let open_date = crate::tools::common::add_days(&earliest[..10], -1);
    for a in &jm_accounts {
        let open = cents(a, "opening_balance");
        if open == 0 {
            continue;
        }
        let (acc, _) = acc_map[&s(a, "id")].clone();
        let (dr, cr) = if open > 0 { (acc.clone(), format!("{book}:3000")) } else { (format!("{book}:3000"), acc.clone()) };
        let amt = open.abs();
        let je = journal(book, &format!("jm-open:{}", s(a, "id")), "opening", &open_date, &format!("期初余额 · {}", s(a, "name")), None,
            json!({ "importedFrom": "joshmoney", "jmAccountId": s(a, "id") }), 0, vec![line(&dr, amt, 0, ""), line(&cr, 0, amt, "")]);
        post_journal_entry(db, &je, device, now, !dry_run)?;
    }

    // ---- transactions
    let mut posted = 0usize;
    let mut pending: Vec<Row> = Vec::new();
    let mut jm_year: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    for t in &txs {
        if !confirmed(t) {
            pending.push(t.clone());
            continue;
        }
        let income = s(t, "type") == "income";
        let lines = lines_by_tx.get(&s(t, "id")).cloned().unwrap_or_default();
        if lines.is_empty() {
            warnings.push(format!("transaction {} has no lines; skipped", s(t, "id")));
            continue;
        }
        let acc = acc_map.get(&s(t, "account_id")).map(|x| x.0.clone()).unwrap_or_else(|| {
            warnings.push(format!("transaction {} references unknown account {}; posted to 1000", s(t, "id"), s(t, "account_id")));
            fallback_account.clone()
        });
        // signed per-account amounts: + debit / − credit
        let mut acc_amounts: BTreeMap<String, i64> = BTreeMap::new();
        let (mut tax_total, mut bs_gross, mut pl_gross) = (0i64, 0i64, 0i64);
        let mut contact = None;
        let mut bk_seen: Option<String> = None;
        for l in &lines {
            let (net, raw_tax, raw_itc) = (cents(l, "amount"), cents(l, "tax_amount"), cents(l, "itc_amount"));
            let gross = net + raw_tax + raw_itc;
            let bk = opt_s(l, "book_kind").unwrap_or_else(|| "operating".into()).to_ascii_lowercase();
            let is_bs = matches!(bk.as_str(), "asset" | "loan" | "equity");
            let (target_acc, tax, itc) = match bk.as_str() {
                "asset" => (format!("{book}:1500"), raw_tax, raw_itc),
                "loan" => (format!("{book}:2400"), 0, 0),
                "equity" => (format!("{book}:{}", if income { "3100" } else { "3200" }), 0, 0),
                _ => (category_account(db, &s(l, "category_id"), income)?, raw_tax, raw_itc),
            };
            tax_total += tax + itc;
            if income {
                *acc_amounts.entry(acc.clone()).or_default() += gross;
                *acc_amounts.entry(target_acc).or_default() -= gross - (tax + itc);
                *acc_amounts.entry(format!("{book}:2200")).or_default() -= tax + itc;
            } else {
                *acc_amounts.entry(acc.clone()).or_default() -= gross;
                *acc_amounts.entry(target_acc).or_default() += gross - itc;
                *acc_amounts.entry(format!("{book}:1200")).or_default() += itc;
            }
            let y = s(t, "date").chars().take(4).collect::<String>();
            let e = jm_year.entry(y).or_default();
            if is_bs {
                bs_gross += gross;
                if bk_seen.is_none() || bk == "asset" { bk_seen = Some(bk); }
            } else {
                pl_gross += gross;
                if income { e.0 += gross } else { e.1 += gross }
            }
            if contact.is_none() {
                contact = opt_s(l, "vendor_contact_id").and_then(|c| contact_map.get(&c).cloned());
            }
        }
        let jl: Vec<JournalLineInput> = acc_amounts
            .into_iter()
            .filter(|(_, v)| *v != 0)
            .map(|(a, v)| if v > 0 { line(&a, v, 0, "") } else { line(&a, 0, -v, "") })
            .collect();
        if jl.is_empty() {
            warnings.push(format!("transaction {} nets to zero; skipped", s(t, "id")));
            continue;
        }
        let mut prov = json!({ "importedFrom": "joshmoney", "jmTransactionId": s(t, "id"), "receiptUri": s(t, "receipt_uri") });
        if let Some(obj) = prov.as_object_mut() {
            if let Some(bk_tag) = bk_seen.filter(|k| pl_gross == 0 || k == "asset") {
                obj.insert("bookKind".into(), json!(bk_tag));
            }
            if bs_gross > 0 && pl_gross > 0 {
                obj.insert("bsGrossCents".into(), json!(bs_gross));
            }
        }
        let je = journal(
            book,
            &format!("jm:{}", s(t, "id")),
            if income { "income" } else { "expense" },
            &s(t, "date").chars().take(10).collect::<String>(),
            &s(t, "memo"),
            contact,
            prov,
            tax_total,
            jl,
        );
        post_journal_entry(db, &je, device, now, !dry_run)?;
        posted += 1;
    }

    // ---- invoices → locked historical documents (not posted: revenue is already in transactions)
    let mut inv_lines: HashMap<String, Vec<Row>> = HashMap::new();
    for l in rows(tables, "invoice_lines") {
        inv_lines.entry(s(&l, "invoice_id")).or_default().push(l);
    }
    let mut invoices = 0usize;
    for inv in rows(tables, "invoices") {
        let total = cents(&inv, "total");
        let paid = cents(&inv, "amount_paid");
        let status = invoice_status(&s(&inv, "status"), paid, total);
        let lines: Vec<Value> = inv_lines.get(&s(&inv, "id")).cloned().unwrap_or_default().iter().map(|l| json!({
            "description": s(l, "description"), "quantity": f(l, "quantity"),
            "unitPriceCents": cents(l, "unit_price"), "amountCents": cents(l, "line_total"), "taxCode": s(l, "tax_code")
        })).collect();
        let id = format!("jm-inv:{}", s(&inv, "id"));
        db.execute(
            r#"INSERT INTO jm_module_docs (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                 doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents, currency, summary,
                 drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
               VALUES (?, ?, 'mod-invoicing', 'invoice', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)"#,
            &[
                id.as_str().into(),
                book.into(),
                s(&inv, "invoice_number").into(),
                status.into(),
                (status != "draft").into(),
                s(&inv, "issue_date").into(),
                opt_s(&inv, "due_date").into(),
                opt_s(&inv, "contact_id").and_then(|c| contact_map.get(&c).cloned()).into(),
                cents(&inv, "subtotal").into(),
                cents(&inv, "tax_total").into(),
                total.into(),
                paid.into(),
                currency.as_str().into(),
                format!("Invoice {} · {}", s(&inv, "invoice_number"), opt_s(&inv, "contact_id").and_then(|c| contact_names.get(&c).cloned()).unwrap_or_default()).into(),
                opt_s(&inv, "linked_transaction_id").map(|t| format!("jm:{t}")).into(),
                json!({ "customerName": opt_s(&inv, "contact_id").and_then(|c| contact_names.get(&c).cloned()), "lines": lines,
                        "memo": s(&inv, "notes"), "importedFrom": "joshmoney", "historical": true,
                        "note": "Imported as history; its revenue was already recorded by JoshMoney transactions." }).to_string().into(),
                opt_s(&inv, "created_at").unwrap_or_else(|| now.to_string()).into(),
                now.into(),
            ],
        )?;
        if !dry_run {
            record_entity_mutation(db, book, "module_doc", &id, "upsert", device, now)?;
        }
        invoices += 1;
    }

    // ---- merchant rules (only when the category maps to an expense account we created)
    let mut rules = 0usize;
    for r in rows(tables, "merchant_rules") {
        let key = s(&r, "category_key");
        let target = cat_map.get(&(key.clone(), false)).cloned().or_else(|| {
            cats.values().find(|c| s(c, "t2125_line") == key).and_then(|c| cat_map.get(&(s(c, "id"), false)).cloned())
        });
        if let Some(acc) = target {
            upsert_merchant_rule(db, book, &s(&r, "merchant_key"), &acc, None, "", i(&r, "verified") != 0, device, now)?;
            rules += 1;
        }
    }

    // ---- archive everything without an OpenBizBooks module yet
    let handled = ["businesses", "accounts", "categories", "contacts", "transactions", "transaction_lines", "invoices", "invoice_lines", "merchant_rules"];
    let mut archived: BTreeMap<String, usize> = BTreeMap::new();
    let mut archive = |db: &DbConn, table: &str, r: &Row| -> Result<(), CoreError> {
        let sanitized = sanitize_legacy_row(r);
        db.execute(
            "INSERT OR REPLACE INTO jm_legacy_records (book_id, source_table, source_id, payload_json, imported_at) VALUES (?, ?, ?, ?, ?)",
            &[book.into(), table.into(), opt_s(r, "id").unwrap_or_else(|| format!("{}", archived.get(table).copied().unwrap_or(0))).into(), Value::Object(sanitized).to_string().into(), now.into()],
        )?;
        *archived.entry(table.to_string()).or_default() += 1;
        Ok(())
    };
    if let Some(obj) = tables.as_object() {
        for (table, v) in obj {
            if handled.contains(&table.as_str()) {
                continue;
            }
            for r in v.as_array().cloned().unwrap_or_default().iter().filter_map(|x| x.as_object()) {
                archive(db, table, r)?;
            }
        }
    }
    for t in &pending {
        archive(db, "pending_transactions", t)?;
    }

    // ---- reconciliation
    let mut checks = Vec::new();
    for a in &jm_accounts {
        let jm_id = s(a, "id");
        let (obb_id, liability) = acc_map[&jm_id].clone();
        let mut recomputed = cents(a, "opening_balance");
        for t in txs.iter().filter(|t| confirmed(t) && s(t, "account_id") == jm_id) {
            for l in lines_by_tx.get(&s(t, "id")).cloned().unwrap_or_default() {
                let g = cents(&l, "amount") + cents(&l, "tax_amount") + cents(&l, "itc_amount");
                recomputed += if s(t, "type") == "income" { g } else { -g };
            }
        }
        let bal = db.query_i64("SELECT balance_cents FROM accounts WHERE id = ?", &[obb_id.as_str().into()])?.unwrap_or(0);
        let obb = if liability { -bal } else { bal };
        let stored = cents(a, "balance");
        checks.push(AccountCheck {
            jm_account_id: jm_id,
            name: s(a, "name"),
            jm_type: s(a, "type"),
            obb_account: obb_id,
            jm_stored_cents: stored,
            jm_recomputed_cents: recomputed,
            obb_cents: obb,
            matches: obb == recomputed,
            jm_internally_consistent: stored == recomputed,
        });
    }
    let mut year_totals = Vec::new();
    for (year, (jm_inc, jm_exp)) in &jm_year {
        let r = db.query_json_rows(
            r#"SELECT
                 COALESCE(SUM(CASE WHEN t.entry_kind = 'income' AND EXISTS (
                   SELECT 1 FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                   WHERE tl.transaction_id = t.id AND a.kind = 'revenue'
                 ) THEN t.total_cents - COALESCE(CAST(json_extract(t.provenance_json, '$.bsGrossCents') AS INTEGER), 0) ELSE 0 END), 0) AS inc,
                 COALESCE(SUM(CASE WHEN t.entry_kind = 'expense' AND EXISTS (
                   SELECT 1 FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                   WHERE tl.transaction_id = t.id AND a.kind = 'expense'
                 ) THEN t.total_cents - COALESCE(CAST(json_extract(t.provenance_json, '$.bsGrossCents') AS INTEGER), 0) ELSE 0 END), 0) AS exp
               FROM transactions t WHERE t.book_id = ? AND t.status = 'posted' AND substr(t.date, 1, 4) = ?"#,
            &[book.into(), year.as_str().into()],
        )?;
        let (oi, oe) = r.first().map(|x| (x.get("inc").and_then(|v| v.as_i64()).unwrap_or(0), x.get("exp").and_then(|v| v.as_i64()).unwrap_or(0))).unwrap_or((0, 0));
        year_totals.push(YearTotals { year: year.clone(), jm_income_cents: *jm_inc, jm_expense_cents: *jm_exp, obb_income_cents: oi, obb_expense_cents: oe, matches: oi == *jm_inc && oe == *jm_exp });
    }
    for c in checks.iter().filter(|c| !c.jm_internally_consistent) {
        warnings.push(format!(
            "JoshMoney's stored balance for '{}' ({}) differs from the sum of its own transactions ({}); OpenBizBooks follows the transactions.",
            c.name, Cents(c.jm_stored_cents).to_fixed2(), Cents(c.jm_recomputed_cents).to_fixed2()
        ));
    }
    if !pending.is_empty() {
        warnings.push(format!("{} unconfirmed JoshMoney transaction(s) were archived, not posted.", pending.len()));
    }
    let all_match = checks.iter().all(|c| c.matches) && year_totals.iter().all(|y| y.matches);
    Ok(MigrationReport {
        dry_run,
        book_id: book.to_string(),
        business_name: name,
        accounts_created: jm_accounts.len(),
        categories_mapped: cat_map_len(db, book)?,
        contacts_imported: contact_map.len(),
        transactions_posted: posted,
        transactions_skipped_pending: pending.len(),
        invoices_imported: invoices,
        merchant_rules_imported: rules,
        archived_records: archived,
        account_checks: checks,
        year_totals,
        all_balances_match: all_match,
        warnings,
    })
}

fn cat_map_len(db: &DbConn, book: &str) -> Result<usize, CoreError> {
    Ok(db
        .query_i64(
            "SELECT COUNT(*) FROM accounts WHERE book_id = ? AND is_system = 0 AND kind IN ('revenue', 'expense')",
            &[book.into()],
        )?
        .unwrap_or(0) as usize)
}

fn line(account: &str, debit: i64, credit: i64, desc: &str) -> JournalLineInput {
    JournalLineInput {
        id: None,
        account: account.to_string(),
        debit_cents: debit,
        credit_cents: credit,
        tax_code: String::new(),
        tax_rate_bps: 0,
        report_line_at_entry: String::new(),
        contact_id: None,
        description: desc.to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
fn journal(
    book: &str,
    id: &str,
    kind: &str,
    date: &str,
    memo: &str,
    contact: Option<String>,
    provenance: Value,
    tax_cents: i64,
    lines: Vec<JournalLineInput>,
) -> JournalEntryInput {
    JournalEntryInput {
        id: id.to_string(),
        book_id: book.to_string(),
        entry_kind: kind.to_string(),
        date: date.to_string(),
        status: "posted".to_string(),
        memo: memo.to_string(),
        contact_id: contact,
        source_module_id: Some("joshmoney-import".to_string()),
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: provenance.to_string(),
        tax_cents,
        lines,
    }
}
