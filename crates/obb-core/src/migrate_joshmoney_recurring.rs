//! 用途：将 JoshMoney 归档的定期收支、应付账单与提醒无损升级至 mod-recurring 模块单据仓。

use super::{cents, i, opt_s, s, Row, LEGACY_SQL};
use crate::errors::CoreError;
use crate::module_registry::is_module_enabled;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRecurringUpgradeReport {
    pub dry_run: bool,
    pub book_id: String,
    pub recurring_imported: usize,
    pub bills_imported: usize,
    pub reminders_imported: usize,
    pub total_imported: usize,
    pub skipped_existing: usize,
    pub imported_doc_ids: Vec<String>,
}

fn bill_status(jm: &str, paid: i64, total: i64) -> &'static str {
    match jm {
        "draft" => "draft",
        "void" | "voided" | "cancelled" => "void",
        "paid" => "paid",
        "partial" | "partially_paid" => "partial",
        _ if total > 0 && paid >= total => "paid",
        _ if paid > 0 => "partial",
        _ => "issued",
    }
}

fn row_bool_default_true(r: &Row, k: &str) -> bool {
    match r.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(1) != 0,
        Some(Value::String(st)) => st.trim() != "0" && !st.trim().eq_ignore_ascii_case("false"),
        _ => true,
    }
}

fn normalize_starts_on(raw: Option<String>, day_of_month: i64) -> Option<String> {
    let trimmed = raw?.trim().to_string();
    if trimmed.len() >= 10 {
        return Some(trimmed.chars().take(10).collect());
    }
    if trimmed.len() == 7 && trimmed.as_bytes().get(4) == Some(&b'-') {
        let dom = day_of_month.clamp(1, 28);
        return Some(format!("{trimmed}-{dom:02}"));
    }
    None
}

fn normalize_priority(raw: Option<String>) -> String {
    match raw.as_deref().unwrap_or("important_not_urgent").trim() {
        "important_urgent" | "urgent_important" => "urgent_important".to_string(),
        "important_not_urgent" => "important_not_urgent".to_string(),
        "not_important_urgent" | "urgent_not_important" => "urgent_not_important".to_string(),
        "not_important_not_urgent" | "not_urgent_not_important" => {
            "not_urgent_not_important".to_string()
        }
        other => other.to_string(),
    }
}

/// Upgrades archived JoshMoney records (`recurring_entries`, `bills`, `book_reminders`) from
/// `jm_legacy_records` into `jm_module_docs` (`module_id = "mod-recurring"`).
///
/// Idempotent (existing `jm-rec:*` / `jm-bill:*` / `jm-rem:*` documents are skipped) and lossless
/// (the full legacy row is preserved under `payload.legacyRecord`).
pub fn upgrade_legacy_recurring_records(
    conn: &DbConn,
    book_id: &str,
    device_id: &str,
    now_iso: &str,
    dry_run: bool,
) -> Result<LegacyRecurringUpgradeReport, CoreError> {
    conn.exec_batch(LEGACY_SQL)?;
    let book_exists = conn
        .query_i64("SELECT COUNT(*) FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or(0)
        > 0;
    if !book_exists {
        return Err(CoreError::not_found(
            "BOOK_NOT_FOUND",
            format!("book '{book_id}' not found"),
        ));
    }
    if !is_module_enabled(conn, book_id, "mod-recurring")? {
        return Err(CoreError::with_recovery(
            "MODULE_NOT_ENABLED",
            format!("module 'mod-recurring' is not enabled for book '{book_id}'"),
            "Install and enable 'mod-recurring' before upgrading legacy recurring/bill/reminder records.",
            Some("propose_module_toggle"),
        ));
    }

    let mut out: Option<LegacyRecurringUpgradeReport> = None;
    let work = |db: &DbConn| -> Result<LegacyRecurringUpgradeReport, CoreError> {
        run_upgrade_recurring(db, book_id, device_id, now_iso, dry_run)
    };
    if dry_run {
        conn.in_savepoint("obb_upgrade_recurring_preview", false, |db| {
            out = Some(work(db)?);
            Ok(())
        })?;
    } else {
        conn.in_transaction(|db| {
            out = Some(work(db)?);
            Ok(())
        })?;
    }
    out.ok_or_else(|| CoreError::new("INTERNAL_ERROR", "upgrade produced no report"))
}

pub(super) fn run_upgrade_recurring(
    db: &DbConn,
    book_id: &str,
    device_id: &str,
    now_iso: &str,
    dry_run: bool,
) -> Result<LegacyRecurringUpgradeReport, CoreError> {
    let currency = db
        .query_string("SELECT currency FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or_else(|| "CAD".to_string());
    let today = now_iso.chars().take(10).collect::<String>();

    let valid_contacts: HashSet<String> = db
        .query_json_rows("SELECT id FROM contacts WHERE book_id = ?", &[book_id.into()])?
        .into_iter()
        .filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(String::from))
        .collect();
    let valid_txs: HashSet<String> = db
        .query_json_rows("SELECT id FROM transactions WHERE book_id = ?", &[book_id.into()])?
        .into_iter()
        .filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(String::from))
        .collect();

    let legacy_rows = db.query_json_rows(
        r#"SELECT source_table, source_id, payload_json
           FROM jm_legacy_records
           WHERE book_id = ? AND source_table IN ('recurring_entries', 'bills', 'book_reminders')
           ORDER BY source_table ASC, source_id ASC"#,
        &[book_id.into()],
    )?;

    let mut recurring_imported = 0usize;
    let mut bills_imported = 0usize;
    let mut reminders_imported = 0usize;
    let mut skipped_existing = 0usize;
    let mut imported_doc_ids = Vec::new();
    let (mut rec_seq, mut bill_seq, mut rem_seq) = (0usize, 0usize, 0usize);

    let resolve_contact = |jm_cid: Option<String>| -> Option<String> {
        jm_cid.and_then(|c| {
            let full = format!("{book_id}:c:{c}");
            if valid_contacts.contains(&full) {
                Some(full)
            } else {
                None
            }
        })
    };

    for row in legacy_rows {
        let table = s(&row, "source_table");
        let source_id = s(&row, "source_id");
        let raw_payload = s(&row, "payload_json");
        let rec: Row = serde_json::from_str::<Value>(&raw_payload)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();

        match table.as_str() {
            "recurring_entries" => {
                rec_seq += 1;
                let doc_id = format!("jm-rec:{source_id}");
                if db
                    .query_i64(
                        "SELECT COUNT(*) FROM jm_module_docs WHERE id = ? AND book_id = ?",
                        &[doc_id.as_str().into(), book_id.into()],
                    )?
                    .unwrap_or(0)
                    > 0
                {
                    skipped_existing += 1;
                    continue;
                }
                let name = opt_s(&rec, "name").unwrap_or_else(|| "Recurring Entry".to_string());
                let direction = if s(&rec, "type") == "income" {
                    "income"
                } else {
                    "expense"
                };
                let frequency = opt_s(&rec, "frequency").unwrap_or_else(|| "monthly".to_string());
                let amt_cents = cents(&rec, "amount");
                let tax_amt = cents(&rec, "tax_amount");
                let is_gross = i(&rec, "amount_is_gross") != 0 || i(&rec, "tax_included") != 0;
                let (subtotal_cents, tax_cents, total_cents) = if is_gross {
                    let tx = tax_amt.clamp(0, amt_cents.max(0));
                    (amt_cents - tx, tx, amt_cents)
                } else {
                    let tx = tax_amt.max(0);
                    (amt_cents, tx, amt_cents + tx)
                };
                let active = row_bool_default_true(&rec, "active");
                let status = if active { "issued" } else { "archived" };
                let day_of_month = i(&rec, "day_of_month").max(1);
                let starts_on = normalize_starts_on(opt_s(&rec, "starts_on"), day_of_month);
                let created_at = opt_s(&rec, "created_at").unwrap_or_else(|| now_iso.to_string());
                let doc_date = starts_on
                    .clone()
                    .unwrap_or_else(|| created_at.chars().take(10).collect::<String>());
                let doc_date = if doc_date.len() == 10 { doc_date } else { today.clone() };
                let doc_number = format!("REC-JM-{rec_seq:04}");
                let contact_id = resolve_contact(opt_s(&rec, "vendor_contact_id"));
                let summary = format!("Recurring {doc_number} · {name} ({frequency})");
                let payload = json!({
                    "name": name,
                    "direction": direction,
                    "frequency": frequency,
                    "dayOfMonth": day_of_month,
                    "month": rec.get("month").cloned().unwrap_or(Value::Null),
                    "categoryAccount": if direction == "income" { "4000" } else { "9270" },
                    "paymentAccount": "1000",
                    "amountIsGross": is_gross,
                    "active": active,
                    "memo": s(&rec, "memo"),
                    "importedFrom": "joshmoney",
                    "sourceTable": "recurring_entries",
                    "sourceId": source_id,
                    "historical": true,
                    "legacyRecord": Value::Object(rec)
                });
                db.execute(
                    r#"INSERT INTO jm_module_docs
                       (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                        doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                        currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
                       VALUES (?, ?, 'mod-recurring', 'recurring_entry', ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, ?)"#,
                    &[
                        doc_id.as_str().into(),
                        book_id.into(),
                        doc_number.into(),
                        status.into(),
                        doc_date.into(),
                        starts_on.as_deref().into(),
                        contact_id.as_deref().into(),
                        subtotal_cents.into(),
                        tax_cents.into(),
                        total_cents.into(),
                        currency.as_str().into(),
                        summary.into(),
                        payload.to_string().into(),
                        created_at.into(),
                        now_iso.into(),
                    ],
                )?;
                if !dry_run {
                    record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
                }
                recurring_imported += 1;
                imported_doc_ids.push(doc_id);
            }
            "bills" => {
                bill_seq += 1;
                let doc_id = format!("jm-bill:{source_id}");
                if db
                    .query_i64(
                        "SELECT COUNT(*) FROM jm_module_docs WHERE id = ? AND book_id = ?",
                        &[doc_id.as_str().into(), book_id.into()],
                    )?
                    .unwrap_or(0)
                    > 0
                {
                    skipped_existing += 1;
                    continue;
                }
                let vendor = opt_s(&rec, "vendor_name").unwrap_or_else(|| "Vendor".to_string());
                let subtotal_cents = cents(&rec, "subtotal");
                let tax_cents = cents(&rec, "tax_total");
                let total_raw = cents(&rec, "total");
                let total_cents = if total_raw == 0 && subtotal_cents + tax_cents > 0 {
                    subtotal_cents + tax_cents
                } else {
                    total_raw
                };
                let paid_cents = cents(&rec, "amount_paid").clamp(0, total_cents.max(0));
                let status = bill_status(&s(&rec, "status"), paid_cents, total_cents);
                let is_locked = status != "draft";
                let created_at = opt_s(&rec, "created_at").unwrap_or_else(|| now_iso.to_string());
                let issue_date = opt_s(&rec, "issue_date")
                    .map(|d| d.chars().take(10).collect::<String>())
                    .unwrap_or_else(|| created_at.chars().take(10).collect::<String>());
                let doc_date = if issue_date.len() == 10 { issue_date } else { today.clone() };
                let due_date = opt_s(&rec, "due_date").map(|d| d.chars().take(10).collect::<String>());
                let ext_bill_num = opt_s(&rec, "bill_number");
                let doc_number = ext_bill_num
                    .clone()
                    .unwrap_or_else(|| format!("BILL-JM-{bill_seq:04}"));
                let contact_id = resolve_contact(opt_s(&rec, "vendor_contact_id"));
                let linked_tx = opt_s(&rec, "linked_transaction_id")
                    .map(|t| format!("jm:{t}"))
                    .filter(|tid| valid_txs.contains(tid));
                let summary = format!("Bill {doc_number} · {vendor}");
                let payload = json!({
                    "vendorName": vendor,
                    "billNumber": ext_bill_num.unwrap_or_default(),
                    "expenseAccount": "9270",
                    "payableAccount": "2100",
                    "importedFrom": "joshmoney",
                    "sourceTable": "bills",
                    "sourceId": source_id,
                    "historical": true,
                    "legacyRecord": Value::Object(rec)
                });
                db.execute(
                    r#"INSERT INTO jm_module_docs
                       (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                        doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                        currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
                       VALUES (?, ?, 'mod-recurring', 'bill', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)"#,
                    &[
                        doc_id.as_str().into(),
                        book_id.into(),
                        doc_number.into(),
                        status.into(),
                        is_locked.into(),
                        doc_date.into(),
                        due_date.as_deref().into(),
                        contact_id.as_deref().into(),
                        subtotal_cents.into(),
                        tax_cents.into(),
                        total_cents.into(),
                        paid_cents.into(),
                        currency.as_str().into(),
                        summary.into(),
                        linked_tx.as_deref().into(),
                        payload.to_string().into(),
                        created_at.into(),
                        now_iso.into(),
                    ],
                )?;
                if !dry_run {
                    record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
                }
                bills_imported += 1;
                imported_doc_ids.push(doc_id);
            }
            "book_reminders" => {
                rem_seq += 1;
                let doc_id = format!("jm-rem:{source_id}");
                if db
                    .query_i64(
                        "SELECT COUNT(*) FROM jm_module_docs WHERE id = ? AND book_id = ?",
                        &[doc_id.as_str().into(), book_id.into()],
                    )?
                    .unwrap_or(0)
                    > 0
                {
                    skipped_existing += 1;
                    continue;
                }
                let title = opt_s(&rec, "title").unwrap_or_else(|| "Reminder".to_string());
                let completed_at = opt_s(&rec, "completed_at");
                let active = row_bool_default_true(&rec, "active");
                let status = if completed_at.is_some() {
                    "paid"
                } else if !active {
                    "archived"
                } else {
                    "issued"
                };
                let due_date = opt_s(&rec, "due_date").map(|d| d.chars().take(10).collect::<String>());
                let created_at = opt_s(&rec, "created_at").unwrap_or_else(|| now_iso.to_string());
                let doc_date = opt_s(&rec, "start_date")
                    .map(|d| d.chars().take(10).collect::<String>())
                    .or_else(|| due_date.clone())
                    .unwrap_or_else(|| created_at.chars().take(10).collect::<String>());
                let doc_date = if doc_date.len() == 10 { doc_date } else { today.clone() };
                let doc_number = format!("REM-JM-{rem_seq:04}");
                let contact_id = resolve_contact(opt_s(&rec, "contact_id"));
                let summary = format!("Reminder {doc_number} · {title}");
                let payload = json!({
                    "title": title,
                    "frequency": opt_s(&rec, "frequency").unwrap_or_else(|| "yearly".to_string()),
                    "priority": normalize_priority(opt_s(&rec, "priority")),
                    "leadDays": rec.get("lead_days").and_then(|v| v.as_i64()).unwrap_or(30),
                    "active": active,
                    "completedAt": completed_at,
                    "linkedDocId": opt_s(&rec, "invoice_id").map(|id| format!("jm-inv:{id}")),
                    "importedFrom": "joshmoney",
                    "sourceTable": "book_reminders",
                    "sourceId": source_id,
                    "historical": true,
                    "legacyRecord": Value::Object(rec)
                });
                db.execute(
                    r#"INSERT INTO jm_module_docs
                       (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                        doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                        currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
                       VALUES (?, ?, 'mod-recurring', 'reminder', ?, ?, 1, 0, ?, ?, ?, 0, 0, 0, 0, ?, ?, NULL, NULL, ?, ?, ?)"#,
                    &[
                        doc_id.as_str().into(),
                        book_id.into(),
                        doc_number.into(),
                        status.into(),
                        doc_date.into(),
                        due_date.as_deref().into(),
                        contact_id.as_deref().into(),
                        currency.as_str().into(),
                        summary.into(),
                        payload.to_string().into(),
                        created_at.into(),
                        now_iso.into(),
                    ],
                )?;
                if !dry_run {
                    record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
                }
                reminders_imported += 1;
                imported_doc_ids.push(doc_id);
            }
            _ => {}
        }
    }

    Ok(LegacyRecurringUpgradeReport {
        dry_run,
        book_id: book_id.to_string(),
        recurring_imported,
        bills_imported,
        reminders_imported,
        total_imported: recurring_imported + bills_imported + reminders_imported,
        skipped_existing,
        imported_doc_ids,
    })
}
