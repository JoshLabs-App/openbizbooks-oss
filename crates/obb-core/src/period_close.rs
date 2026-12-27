//! 用途：月末一键关账 5 项巡检、会计期间硬锁（Period Lock）、解封审计与红字冲销分录。

//! Month-End Close Checklist & Period Lock (`period_close`).
//!
//! Stores the authoritative `lockDate` (`YYYY-MM-DD`) and `periodCloseHistory` audit trail
//! inside `books.metadata_json` so period locks travel automatically via `OpLog` (`book` entity)
//! with zero breaking schema changes.

#[path = "period_close_checklist.rs"]
mod checklist;

pub use checklist::{evaluate_month_end_checklist, ChecklistItem, PeriodCloseChecklist};

use crate::errors::CoreError;
use crate::ledger_db::{
    post_journal_entry, JournalEntryInput, JournalLineInput, PostedTransactionView,
};
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodCloseResult {
    pub book_id: String,
    pub lock_date: String,
    pub previous_lock_date: Option<String>,
    pub force: bool,
    pub closed_by: String,
    pub closed_at: String,
    pub op_id: String,
    pub history_count: usize,
    pub checklist: PeriodCloseChecklist,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodReopenResult {
    pub book_id: String,
    pub previous_lock_date: String,
    pub new_lock_date: Option<String>,
    pub reason: String,
    pub reopened_by: String,
    pub reopened_at: String,
    pub op_id: String,
    pub history_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustingEntryResult {
    pub book_id: String,
    pub original_transaction_id: String,
    pub original_date: String,
    pub adjusting_date: String,
    pub adjusting_transaction: PostedTransactionView,
}

pub(super) fn validate_iso_date(raw: &str, field_name: &str) -> Result<String, CoreError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return Err(CoreError::invalid_input(format!(
            "{field_name} must be YYYY-MM-DD (got '{raw}')"
        )));
    }
    let year: i32 = trimmed[0..4]
        .parse()
        .map_err(|_| CoreError::invalid_input(format!("{field_name} invalid year: '{raw}'")))?;
    let month: u32 = trimmed[5..7]
        .parse()
        .map_err(|_| CoreError::invalid_input(format!("{field_name} invalid month: '{raw}'")))?;
    let day: u32 = trimmed[8..10]
        .parse()
        .map_err(|_| CoreError::invalid_input(format!("{field_name} invalid day: '{raw}'")))?;
    if !(1900..=2999).contains(&year) || !(1..=12).contains(&month) {
        return Err(CoreError::invalid_input(format!(
            "{field_name} out of range: '{raw}'"
        )));
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => if leap { 29 } else { 28 },
        _ => unreachable!(),
    };
    if day < 1 || day > max_day {
        return Err(CoreError::invalid_input(format!(
            "{field_name} calendar day out of range: '{raw}'"
        )));
    }
    Ok(trimmed.to_string())
}

pub(super) fn load_book_metadata(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT metadata_json FROM books WHERE id = ?",
        &[book_id.into()],
    )?;
    let Some(row) = rows.pop() else {
        return Err(CoreError::not_found(
            "BOOK_NOT_FOUND",
            format!("book '{book_id}' not found"),
        ));
    };
    let raw = row
        .get("metadata_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    let mut meta: Value = serde_json::from_str(raw).unwrap_or_else(|_| json!({}));
    if !meta.is_object() {
        meta = json!({});
    }
    Ok(meta)
}

fn save_book_metadata(
    conn: &DbConn,
    book_id: &str,
    meta: &Value,
    device_id: &str,
    now_iso: &str,
) -> Result<String, CoreError> {
    conn.execute(
        "UPDATE books SET metadata_json = ?, updated_at = ? WHERE id = ?",
        &[meta.to_string().into(), now_iso.into(), book_id.into()],
    )?;
    let op = record_entity_mutation(conn, book_id, "book", book_id, "upsert", device_id, now_iso)?;
    Ok(op.op_id)
}

pub(super) fn lock_date_from_meta(meta: &Value) -> Option<String> {
    meta.get("lockDate")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub(super) fn dismissed_map_from_meta(meta: &Value) -> Map<String, Value> {
    meta.get("dismissedAudits")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default()
}

fn append_close_history(meta: &mut Value, entry: Value) -> usize {
    let obj = meta.as_object_mut().expect("book metadata must be object");
    let hist = obj.entry("periodCloseHistory").or_insert_with(|| json!([]));
    if !hist.is_array() {
        *hist = json!([]);
    }
    let arr = hist.as_array_mut().unwrap();
    arr.push(entry);
    arr.len()
}

/// Reads the closed accounting period cutoff date (`YYYY-MM-DD`) from `books.metadata_json.lockDate`.
pub fn get_period_lock_date(conn: &DbConn, book_id: &str) -> Result<Option<String>, CoreError> {
    let meta = load_book_metadata(conn, book_id)?;
    Ok(lock_date_from_meta(&meta))
}

/// Returns the audit history array stored in `books.metadata_json.periodCloseHistory`.
pub fn list_period_close_history(conn: &DbConn, book_id: &str) -> Result<Vec<Value>, CoreError> {
    let meta = load_book_metadata(conn, book_id)?;
    Ok(meta
        .get("periodCloseHistory")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default())
}

/// Rejects any direct ledger/document write whose `entry_date <= lockDate` with `PERIOD_LOCKED`.
pub fn enforce_period_not_locked(
    conn: &DbConn,
    book_id: &str,
    entry_date: &str,
) -> Result<(), CoreError> {
    let Some(lock_date) = get_period_lock_date(conn, book_id)? else {
        return Ok(());
    };
    let date_cmp: String = entry_date.trim().chars().take(10).collect();
    if !date_cmp.is_empty() && date_cmp.as_str() <= lock_date.as_str() {
        return Err(CoreError::with_recovery(
            "PERIOD_LOCKED",
            format!(
                "accounting period is locked through {lock_date}; entry date '{date_cmp}' cannot be modified directly"
            ),
            format!(
                "The accounting period through {lock_date} is closed and locked. Post an adjusting entry in an open period after {lock_date}, or have the owner reopen the period first."
            ),
            Some("propose_expense"),
        ));
    }
    Ok(())
}

/// Closes and locks an accounting period through `lock_date` (`YYYY-MM-DD`).
///
/// Rejects if either hard gate (`pending_proposals_cleared`, `trial_balance_balanced`) fails,
/// even when `force = true`. Warning items require `force = true` when unaddressed.
pub fn close_accounting_period(
    conn: &DbConn,
    book_id: &str,
    lock_date: &str,
    force: bool,
    closed_by: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<PeriodCloseResult, CoreError> {
    let end_date = validate_iso_date(lock_date, "lockDate")?;
    let actor = if closed_by.trim().is_empty() {
        "owner"
    } else {
        closed_by.trim()
    };

    let checklist = evaluate_month_end_checklist(conn, book_id, &end_date)?;
    if let Some(prev) = checklist.current_lock_date.as_deref() {
        if prev > end_date.as_str() {
            return Err(CoreError::invalid_input(format!(
                "lockDate '{end_date}' is earlier than current lockDate '{prev}'; use reopen_accounting_period to move lock backwards"
            )));
        }
    }

    if !checklist.hard_gate_passed {
        let failed: Vec<&str> = checklist
            .checks
            .iter()
            .filter(|c| c.hard_gate && !c.passed)
            .map(|c| c.check_id.as_str())
            .collect();
        return Err(CoreError::with_recovery(
            "PERIOD_CLOSE_BLOCKED",
            format!(
                "cannot close period through {end_date}: hard gate check(s) failed ({})",
                failed.join(", ")
            ),
            "Clear all pending AI proposals through the period end date and ensure the trial balance is 100% balanced before closing.",
            Some("list_pending_proposals"),
        ));
    }

    if !checklist.ready_to_close && !force {
        let warns: Vec<&str> = checklist
            .checks
            .iter()
            .filter(|c| !c.hard_gate && !c.passed)
            .map(|c| c.check_id.as_str())
            .collect();
        return Err(CoreError::with_recovery(
            "PERIOD_CLOSE_WARNINGS",
            format!(
                "period through {end_date} has {} unreviewed checklist warning(s) ({})",
                checklist.warning_count,
                warns.join(", ")
            ),
            "Review or dismiss the flagged warnings, or pass force=true to close the period anyway.",
            None,
        ));
    }

    let previous_lock_date = checklist.current_lock_date.clone();
    let (op_id, history_count) = conn.in_transaction(|db| {
        let mut meta = load_book_metadata(db, book_id)?;
        meta.as_object_mut()
            .unwrap()
            .insert("lockDate".to_string(), json!(end_date));
        let history_entry = json!({
            "action": "close",
            "lockDate": end_date,
            "previousLockDate": previous_lock_date,
            "force": force,
            "actor": actor,
            "deviceId": device_id,
            "timestamp": now_iso,
            "warningCount": checklist.warning_count,
        });
        let count = append_close_history(&mut meta, history_entry);
        let op_id = save_book_metadata(db, book_id, &meta, device_id, now_iso)?;
        Ok((op_id, count))
    })?;

    Ok(PeriodCloseResult {
        book_id: book_id.to_string(),
        lock_date: end_date,
        previous_lock_date,
        force,
        closed_by: actor.to_string(),
        closed_at: now_iso.to_string(),
        op_id,
        history_count,
        checklist,
    })
}

/// Explicitly reopens a locked accounting period (to `new_lock_date` or fully unlocked when `None`)
/// and records a mandatory reason + actor in `books.metadata_json.periodCloseHistory` + `OpLog`.
pub fn reopen_accounting_period(
    conn: &DbConn,
    book_id: &str,
    new_lock_date: Option<&str>,
    reason: &str,
    reopened_by: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<PeriodReopenResult, CoreError> {
    let clean_reason = reason.trim();
    if clean_reason.is_empty() {
        return Err(CoreError::invalid_input(
            "reason is required to reopen a locked accounting period",
        ));
    }
    let normalized_new = match new_lock_date.map(str::trim).filter(|s| !s.is_empty()) {
        Some(d) => Some(validate_iso_date(d, "newLockDate")?),
        None => None,
    };
    let actor = if reopened_by.trim().is_empty() {
        "owner"
    } else {
        reopened_by.trim()
    };

    let (previous_lock_date, op_id, history_count) = conn.in_transaction(|db| {
        let mut meta = load_book_metadata(db, book_id)?;
        let Some(prev) = lock_date_from_meta(&meta) else {
            return Err(CoreError::invalid_input(
                "no accounting period is currently locked",
            ));
        };
        if let Some(ref nd) = normalized_new {
            if nd.as_str() >= prev.as_str() {
                return Err(CoreError::invalid_input(format!(
                    "newLockDate '{nd}' must be earlier than current lockDate '{prev}' (or null to unlock completely)"
                )));
            }
            meta.as_object_mut()
                .unwrap()
                .insert("lockDate".to_string(), json!(nd));
        } else {
            meta.as_object_mut().unwrap().remove("lockDate");
        }
        let history_entry = json!({
            "action": "reopen",
            "previousLockDate": prev,
            "newLockDate": normalized_new,
            "reason": clean_reason,
            "actor": actor,
            "deviceId": device_id,
            "timestamp": now_iso,
        });
        let count = append_close_history(&mut meta, history_entry);
        let op_id = save_book_metadata(db, book_id, &meta, device_id, now_iso)?;
        Ok((prev, op_id, count))
    })?;

    Ok(PeriodReopenResult {
        book_id: book_id.to_string(),
        previous_lock_date,
        new_lock_date: normalized_new,
        reason: clean_reason.to_string(),
        reopened_by: actor.to_string(),
        reopened_at: now_iso.to_string(),
        op_id,
        history_count,
    })
}

/// Generates an opposite-direction ("red-ink" / 红字冲销) adjusting journal entry in an open period
/// for an existing posted transaction without modifying the locked historical transaction.
pub fn post_adjusting_entry(
    conn: &DbConn,
    book_id: &str,
    original_tx_id: &str,
    adjusting_date: &str,
    memo: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<AdjustingEntryResult, CoreError> {
    let adj_date = validate_iso_date(adjusting_date, "adjustingDate")?;
    enforce_period_not_locked(conn, book_id, &adj_date)?;

    let mut tx_rows = conn.query_json_rows(
        r#"SELECT id, book_id, entry_kind, date, status, memo, contact_id,
                  source_module_id, source_doc_id, drive_file_id, tax_cents
           FROM transactions
           WHERE id = ? AND book_id = ?"#,
        &[original_tx_id.into(), book_id.into()],
    )?;
    let Some(orig) = tx_rows.pop() else {
        return Err(CoreError::not_found(
            "TRANSACTION_NOT_FOUND",
            format!("transaction '{original_tx_id}' not found in book '{book_id}'"),
        ));
    };

    let orig_status = orig
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("posted");
    if orig_status != "posted" {
        return Err(CoreError::invalid_input(format!(
            "cannot create adjusting entry for transaction '{original_tx_id}' with status '{orig_status}'"
        )));
    }

    let existing_adj = conn
        .query_i64(
            r#"SELECT COUNT(*) FROM transactions
               WHERE book_id = ?
                 AND status = 'posted'
                 AND entry_kind = 'adjusting'
                 AND json_extract(provenance_json, '$.reversesTransactionId') = ?"#,
            &[book_id.into(), original_tx_id.into()],
        )?
        .unwrap_or(0);
    if existing_adj > 0 {
        return Err(CoreError::invalid_input(format!(
            "an active adjusting reversal already exists for transaction '{original_tx_id}'"
        )));
    }

    let orig_lines = conn.query_json_rows(
        r#"SELECT account_id, debit_cents, credit_cents, tax_code, tax_rate_bps,
                  report_line_at_entry, contact_id, description
           FROM transaction_lines
           WHERE transaction_id = ?
           ORDER BY line_no ASC, rowid ASC"#,
        &[original_tx_id.into()],
    )?;
    if orig_lines.len() < 2 {
        return Err(CoreError::new(
            "UNBALANCED_JOURNAL_ENTRY",
            format!("original transaction '{original_tx_id}' has fewer than 2 lines"),
        ));
    }

    let reversed_lines: Vec<JournalLineInput> = orig_lines
        .iter()
        .map(|l| {
            let orig_dr = l.get("debit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            let orig_cr = l.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            let orig_desc = l
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let desc = if orig_desc.is_empty() {
                format!("Adjusting reversal of {original_tx_id}")
            } else {
                format!("Reversal: {orig_desc}")
            };
            JournalLineInput {
                id: None,
                account: l
                    .get("account_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                debit_cents: orig_cr,
                credit_cents: orig_dr,
                tax_code: l
                    .get("tax_code")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                tax_rate_bps: l.get("tax_rate_bps").and_then(|v| v.as_i64()).unwrap_or(0),
                report_line_at_entry: l
                    .get("report_line_at_entry")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                contact_id: l
                    .get("contact_id")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                description: desc,
            }
        })
        .collect();

    let orig_date = orig
        .get("date")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let orig_kind = orig
        .get("entry_kind")
        .and_then(|v| v.as_str())
        .unwrap_or("journal");
    let orig_memo = orig.get("memo").and_then(|v| v.as_str()).unwrap_or_default();
    let orig_tax = orig.get("tax_cents").and_then(|v| v.as_i64()).unwrap_or(0);
    let orig_contact = orig
        .get("contact_id")
        .and_then(|v| v.as_str())
        .map(String::from);
    let orig_source_module = orig
        .get("source_module_id")
        .and_then(|v| v.as_str())
        .map(String::from);
    let orig_source_doc = orig
        .get("source_doc_id")
        .and_then(|v| v.as_str())
        .map(String::from);
    let orig_drive_file = orig
        .get("drive_file_id")
        .and_then(|v| v.as_str())
        .map(String::from);

    let adj_memo = if memo.trim().is_empty() {
        if orig_memo.is_empty() {
            format!("Adjusting reversal for {original_tx_id}")
        } else {
            format!("Adjusting reversal for {original_tx_id}: {orig_memo}")
        }
    } else {
        memo.trim().to_string()
    };

    // Deterministic unique id (handle edge case where a prior adjustment id was voided).
    let base_id = format!("tx:adj:{original_tx_id}");
    let prior_same_id = conn
        .query_i64("SELECT COUNT(*) FROM transactions WHERE id = ?", &[base_id.as_str().into()])?
        .unwrap_or(0);
    let adj_id = if prior_same_id == 0 {
        base_id
    } else {
        let total_adj = conn
            .query_i64(
                "SELECT COUNT(*) FROM transactions WHERE id LIKE ?",
                &[format!("tx:adj:{original_tx_id}%").into()],
            )?
            .unwrap_or(1);
        format!("tx:adj:{original_tx_id}:{}", total_adj + 1)
    };

    let je = JournalEntryInput {
        id: adj_id,
        book_id: book_id.to_string(),
        entry_kind: "adjusting".to_string(),
        date: adj_date.clone(),
        status: "posted".to_string(),
        memo: adj_memo,
        contact_id: orig_contact,
        source_module_id: orig_source_module,
        source_doc_id: None,
        drive_file_id: orig_drive_file,
        source_proposal_id: None,
        provenance_json: json!({
            "kind": "period_adjusting_reversal",
            "reversesTransactionId": original_tx_id,
            "originalDate": orig_date,
            "originalEntryKind": orig_kind,
            "originalSourceDocId": orig_source_doc,
        })
        .to_string(),
        tax_cents: -orig_tax,
        lines: reversed_lines,
    };

    let posted = post_journal_entry(conn, &je, device_id, now_iso, true)?;
    Ok(AdjustingEntryResult {
        book_id: book_id.to_string(),
        original_transaction_id: original_tx_id.to_string(),
        original_date: orig_date,
        adjusting_date: adj_date,
        adjusting_transaction: posted,
    })
}
