//! 用途：通用模块单据仓（jm_module_docs）状态机、开票入账映射与收款核销。
//! Generic Module Document Store (`jm_module_docs`) with Explicit State Machine Affordances
//! and SQLite-enforced Immutability Locks (`ISSUED_DOCUMENT_LOCKED`).

use crate::errors::CoreError;
use crate::ledger_db::{post_journal_entry, void_journal_entry, JournalEntryInput};
use crate::module_registry::is_module_enabled;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[path = "module_docs_payment.rs"]
mod payment;
#[path = "module_docs_posting.rs"]
mod posting;

pub use payment::{mark_pay_run_paid_existing, record_bill_payment, record_module_doc_payment};
pub use posting::default_posting_for_module_doc;

const SENSITIVE_TAX_ID_KEYS: &[&str] = &[
    "sin",
    "ssn",
    "sin_number",
    "ssn_number",
    "sinnumber",
    "ssnnumber",
    "social_insurance_number",
    "social_security_number",
    "socialinsurancenumber",
    "socialsecuritynumber",
];

/// Extracts `(has_sin_on_file, sin_last3, sin_masked)` from a raw or already-masked
/// SIN/SSN string without ever returning or retaining the full tax identifier.
pub fn extract_sin_metadata(raw: Option<&str>) -> (bool, Option<String>, Option<String>) {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return (false, None, None);
    };
    if trimmed.chars().all(|c| c == '*' || c == '-' || c.is_whitespace()) {
        return (false, None, None);
    }
    if let Some(after_mask) = trimmed.strip_prefix("***-***-") {
        let tail = after_mask.trim();
        let tail_chars: Vec<char> = tail.chars().collect();
        if !tail_chars.is_empty() && tail_chars.len() <= 3 {
            let tail_str: String = tail_chars.into_iter().collect();
            return (true, Some(tail_str.clone()), Some(format!("***-***-{tail_str}")));
        }
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() >= 4 {
        let tail: String = chars[chars.len() - 3..].iter().collect();
        (true, Some(tail.clone()), Some(format!("***-***-{tail}")))
    } else {
        (true, None, None)
    }
}

/// Strips plaintext SIN/SSN fields from an employee module-doc payload in place,
/// preserving only `hasSinOnFile`, `sinLast3`, and `sinMasked` (`***-***-123`).
pub fn sanitize_employee_payload(payload: &mut Value) {
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    let mut raw_found: Option<String> = None;
    let keys_to_remove: Vec<String> = obj
        .keys()
        .filter(|k| SENSITIVE_TAX_ID_KEYS.contains(&k.to_ascii_lowercase().as_str()))
        .cloned()
        .collect();
    for k in keys_to_remove {
        if let Some(v) = obj.remove(&k) {
            if raw_found.is_none() {
                match v {
                    Value::String(st) if !st.trim().is_empty() => raw_found = Some(st),
                    Value::Number(n) => raw_found = Some(n.to_string()),
                    _ => {}
                }
            }
        }
    }

    let (raw_has, raw_last3, raw_masked) = extract_sin_metadata(raw_found.as_deref());
    let existing_last3 = obj
        .get("sinLast3")
        .or_else(|| obj.get("sin_last3"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let chars: Vec<char> = s.chars().collect();
            let start = chars.len().saturating_sub(3);
            chars[start..].iter().collect::<String>()
        });
    let existing_masked = obj
        .get("sinMasked")
        .or_else(|| obj.get("sin_masked"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (mask_has, mask_last3, mask_val) = extract_sin_metadata(existing_masked);

    let final_last3 = raw_last3.or(existing_last3).or(mask_last3);
    let final_masked = raw_masked
        .or_else(|| final_last3.as_ref().map(|t| format!("***-***-{t}")))
        .or(mask_val);
    let existing_flag = obj
        .get("hasSinOnFile")
        .or_else(|| obj.get("has_sin_on_file"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let final_has = raw_has || existing_flag || mask_has || final_last3.is_some();

    if final_has
        || obj.contains_key("hasSinOnFile")
        || obj.contains_key("sinLast3")
        || obj.contains_key("sinMasked")
    {
        obj.insert("hasSinOnFile".to_string(), Value::Bool(final_has));
        match final_last3 {
            Some(t) => {
                obj.insert("sinLast3".to_string(), Value::String(t));
            }
            None => {
                obj.insert("sinLast3".to_string(), Value::Null);
            }
        }
        match final_masked {
            Some(m) => {
                obj.insert("sinMasked".to_string(), Value::String(m));
            }
            None => {
                obj.insert("sinMasked".to_string(), Value::Null);
            }
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertModuleDocInput {
    pub id: String,
    pub book_id: String,
    pub module_id: String,
    pub doc_type: String,
    #[serde(default)]
    pub doc_number: String,
    pub doc_date: String,
    pub due_date: Option<String>,
    pub contact_id: Option<String>,
    #[serde(default)]
    pub subtotal_cents: i64,
    #[serde(default)]
    pub tax_cents: i64,
    #[serde(default)]
    pub total_cents: i64,
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default)]
    pub summary: String,
    pub drive_file_id: Option<String>,
    #[serde(default = "default_payload")]
    pub payload: Value,
    #[serde(default = "default_true")]
    pub require_enabled_module: bool,
}

fn default_currency() -> String {
    "CAD".to_string()
}

fn default_payload() -> Value {
    json!({})
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleDocView {
    pub id: String,
    pub book_id: String,
    pub module_id: String,
    pub doc_type: String,
    pub doc_number: String,
    pub status: String,
    pub is_locked: bool,
    pub issued_version: i64,
    pub doc_date: String,
    pub due_date: Option<String>,
    pub contact_id: Option<String>,
    pub subtotal_cents: i64,
    pub tax_cents: i64,
    pub total_cents: i64,
    pub paid_cents: i64,
    pub currency: String,
    pub summary: String,
    pub drive_file_id: Option<String>,
    pub posted_transaction_id: Option<String>,
    pub payload: Value,
    pub allowed_actions: Vec<String>,
    pub locked_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub fn compute_doc_affordances(status: &str, is_locked: bool) -> (Vec<String>, Option<String>) {
    match status {
        "draft" if !is_locked => (
            vec![
                "edit".to_string(),
                "delete".to_string(),
                "issue".to_string(),
                "send".to_string(),
                "void".to_string(),
            ],
            None,
        ),
        "issued" | "sent" => (
            vec![
                "record_payment".to_string(),
                "revert_to_draft".to_string(),
                "void".to_string(),
            ],
            Some("Document is issued and locked; revert to draft via propose_document_transition before editing.".to_string()),
        ),
        "partial" => (
            vec![
                "record_payment".to_string(),
                "revert_to_draft".to_string(),
                "void".to_string(),
            ],
            Some("Document has partial payments recorded; revert to draft to reverse postings before editing.".to_string()),
        ),
        "paid" => (
            vec!["revert_to_draft".to_string(), "archive".to_string()],
            Some("Document is fully paid and locked.".to_string()),
        ),
        "void" => (
            vec!["revert_to_draft".to_string(), "archive".to_string()],
            Some("Document is voided and locked.".to_string()),
        ),
        "archived" => (
            vec!["revert_to_draft".to_string()],
            Some("Document is archived and locked.".to_string()),
        ),
        _ => (
            vec!["revert_to_draft".to_string()],
            Some("Document is locked.".to_string()),
        ),
    }
}

pub fn upsert_module_doc(
    conn: &DbConn,
    input: &UpsertModuleDocInput,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<ModuleDocView, CoreError> {
    if input.id.trim().is_empty()
        || input.book_id.trim().is_empty()
        || input.module_id.trim().is_empty()
        || input.doc_type.trim().is_empty()
    {
        return Err(CoreError::invalid_input(
            "id, book_id, module_id, and doc_type are required",
        ));
    }

    if input.require_enabled_module && !is_module_enabled(conn, &input.book_id, &input.module_id)?
    {
        return Err(CoreError::with_recovery(
            "MODULE_NOT_ENABLED",
            format!(
                "module '{}' is not enabled for book '{}'",
                input.module_id, input.book_id
            ),
            format!(
                "Enable capsule '{}' in module_registry before creating documents for it.",
                input.module_id
            ),
            Some("propose_module_toggle"),
        ));
    }

    if input.doc_type == "pay_run" {
        let (is_official, pack_id) = crate::taxpack::is_official_taxpack_for_book(conn, &input.book_id)?;
        if !is_official {
            return Err(CoreError::non_official_taxpack_payroll_blocked(&pack_id));
        }
    }

    crate::period_close::enforce_period_not_locked(conn, &input.book_id, &input.doc_date)?;

    let existing = conn.query_json_rows(
        "SELECT id, status, is_locked, doc_date FROM jm_module_docs WHERE id = ? AND book_id = ?",
        &[input.id.as_str().into(), input.book_id.as_str().into()],
    )?;
    if let Some(row) = existing.first() {
        if let Some(old_date) = row.get("doc_date").and_then(|v| v.as_str()) {
            crate::period_close::enforce_period_not_locked(conn, &input.book_id, old_date)?;
        }
        let st = row.get("status").and_then(|v| v.as_str()).unwrap_or("draft");
        let locked = row.get("is_locked").and_then(|v| v.as_i64()).unwrap_or(0) != 0;
        if locked || st != "draft" {
            return Err(CoreError::issued_document_locked(format!(
                "module document '{}' has status '{}' and cannot be edited directly",
                input.id, st
            )));
        }
    }

    let mut payload_val = input.payload.clone();
    if input.doc_type == "employee" {
        sanitize_employee_payload(&mut payload_val);
    }
    let payload_json = serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
    if existing.is_empty() {
        conn.execute(
            r#"INSERT INTO jm_module_docs
               (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'draft', 0, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, ?, ?, ?)"#,
            &[
                input.id.as_str().into(),
                input.book_id.as_str().into(),
                input.module_id.as_str().into(),
                input.doc_type.as_str().into(),
                input.doc_number.as_str().into(),
                input.doc_date.as_str().into(),
                input.due_date.as_deref().into(),
                input.contact_id.as_deref().into(),
                input.subtotal_cents.into(),
                input.tax_cents.into(),
                input.total_cents.into(),
                input.currency.as_str().into(),
                input.summary.as_str().into(),
                input.drive_file_id.as_deref().into(),
                payload_json.into(),
                now_iso.into(),
                now_iso.into(),
            ],
        )?;
    } else {
        conn.execute(
            r#"UPDATE jm_module_docs SET
                 module_id = ?,
                 doc_type = ?,
                 doc_number = ?,
                 doc_date = ?,
                 due_date = ?,
                 contact_id = ?,
                 subtotal_cents = ?,
                 tax_cents = ?,
                 total_cents = ?,
                 currency = ?,
                 summary = ?,
                 drive_file_id = ?,
                 payload_json = ?,
                 updated_at = ?
               WHERE id = ? AND book_id = ?"#,
            &[
                input.module_id.as_str().into(),
                input.doc_type.as_str().into(),
                input.doc_number.as_str().into(),
                input.doc_date.as_str().into(),
                input.due_date.as_deref().into(),
                input.contact_id.as_deref().into(),
                input.subtotal_cents.into(),
                input.tax_cents.into(),
                input.total_cents.into(),
                input.currency.as_str().into(),
                input.summary.as_str().into(),
                input.drive_file_id.as_deref().into(),
                payload_json.into(),
                now_iso.into(),
                input.id.as_str().into(),
                input.book_id.as_str().into(),
            ],
        )?;
    }

    if record_oplog {
        record_entity_mutation(
            conn,
            &input.book_id,
            "module_doc",
            &input.id,
            "upsert",
            device_id,
            now_iso,
        )?;
    }

    get_module_doc(conn, &input.book_id, &input.id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "saved module document missing"))
}

pub fn delete_draft_module_doc(
    conn: &DbConn,
    book_id: &str,
    doc_id: &str,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<(), CoreError> {
    let existing = conn.query_json_rows(
        "SELECT doc_date FROM jm_module_docs WHERE id = ? AND book_id = ?",
        &[doc_id.into(), book_id.into()],
    )?;
    if let Some(row) = existing.first() {
        if let Some(doc_date) = row.get("doc_date").and_then(|v| v.as_str()) {
            crate::period_close::enforce_period_not_locked(conn, book_id, doc_date)?;
        }
    }
    let changed = conn.execute(
        "DELETE FROM jm_module_docs WHERE id = ? AND book_id = ?",
        &[doc_id.into(), book_id.into()],
    )?;
    if changed == 0 {
        return Err(CoreError::not_found(
            "DOCUMENT_NOT_FOUND",
            format!("module document '{doc_id}' not found in book '{book_id}'"),
        ));
    }
    if record_oplog {
        record_entity_mutation(
            conn,
            book_id,
            "module_doc",
            doc_id,
            "delete",
            device_id,
            now_iso,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn transition_module_doc_status(
    conn: &DbConn,
    book_id: &str,
    doc_id: &str,
    target_status: &str,
    explicit_posting: Option<JournalEntryInput>,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<ModuleDocView, CoreError> {
    if !matches!(
        target_status,
        "draft" | "issued" | "sent" | "partial" | "paid" | "void" | "archived"
    ) {
        return Err(CoreError::invalid_input(format!(
            "unsupported document status '{target_status}'"
        )));
    }

    let Some(doc) = get_module_doc(conn, book_id, doc_id)? else {
        return Err(CoreError::not_found(
            "DOCUMENT_NOT_FOUND",
            format!("module document '{doc_id}' not found in book '{book_id}'"),
        ));
    };

    if doc.status == target_status {
        return Ok(doc);
    }

    crate::period_close::enforce_period_not_locked(conn, book_id, &doc.doc_date)?;

    let valid_transition = matches!(
        (doc.status.as_str(), target_status),
        ("draft", "issued" | "sent" | "void")
            | ("issued" | "sent", "draft" | "void" | "paid" | "partial" | "sent" | "issued")
            | ("partial" | "paid" | "void" | "archived", "draft" | "archived" | "void")
    );
    if !valid_transition {
        return Err(CoreError::with_recovery(
            "INVALID_STATUS_TRANSITION",
            format!(
                "cannot transition module document '{}' from '{}' to '{}'",
                doc_id, doc.status, target_status
            ),
            format!("Allowed actions on '{}': {:?}", doc.status, doc.allowed_actions),
            Some("propose_document_transition"),
        ));
    }

    let mut next_version = doc.issued_version;
    let mut next_locked = doc.is_locked;
    let mut next_posted_tx_id = doc.posted_transaction_id.clone();
    let mut next_paid_cents = doc.paid_cents;

    if doc.status == "draft" && matches!(target_status, "issued" | "sent") {
        next_locked = true;
        next_version += 1;
        let posting = match explicit_posting {
            Some(mut je) => {
                je.source_module_id = Some(doc.module_id.clone());
                je.source_doc_id = Some(doc.id.clone());
                Some(je)
            }
            None => default_posting_for_module_doc(conn, &doc, next_version)?,
        };
        if let Some(je) = posting {
            let posted = post_journal_entry(conn, &je, device_id, now_iso, record_oplog)?;
            next_posted_tx_id = Some(posted.id);
        }
    } else if matches!(target_status, "draft" | "void") {
        if let Some(tx_id) = doc.posted_transaction_id.as_deref() {
            void_journal_entry(conn, book_id, tx_id, device_id, now_iso, record_oplog)?;
        }
        let linked_payments = conn.query_json_rows(
            "SELECT id FROM transactions WHERE book_id = ? AND source_doc_id = ? AND entry_kind IN ('payment', 'bill_payment') AND status = 'posted'",
            &[book_id.into(), doc_id.into()],
        )?;
        for prow in linked_payments {
            if let Some(pid) = prow.get("id").and_then(|v| v.as_str()) {
                void_journal_entry(conn, book_id, pid, device_id, now_iso, record_oplog)?;
            }
        }
        if target_status == "draft" {
            next_locked = false;
            next_posted_tx_id = None;
            next_paid_cents = 0;
        } else {
            next_locked = true;
        }
    } else if matches!(target_status, "issued" | "sent" | "partial" | "paid" | "archived") {
        next_locked = true;
    }

    conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 1 WHERE id = 1",
        &[],
    )?;
    let upd_res = conn.execute(
        r#"UPDATE jm_module_docs SET
             status = ?,
             is_locked = ?,
             issued_version = ?,
             paid_cents = ?,
             posted_transaction_id = ?,
             updated_at = ?
           WHERE id = ? AND book_id = ?"#,
        &[
            target_status.into(),
            next_locked.into(),
            next_version.into(),
            next_paid_cents.into(),
            next_posted_tx_id.as_deref().into(),
            now_iso.into(),
            doc_id.into(),
            book_id.into(),
        ],
    );
    let _ = conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 0 WHERE id = 1",
        &[],
    );
    upd_res?;

    if record_oplog {
        record_entity_mutation(
            conn,
            book_id,
            "module_doc",
            doc_id,
            "upsert",
            device_id,
            now_iso,
        )?;
    }

    get_module_doc(conn, book_id, doc_id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "module document disappeared"))
}

pub fn get_module_doc(
    conn: &DbConn,
    book_id: &str,
    doc_id: &str,
) -> Result<Option<ModuleDocView>, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT * FROM jm_module_docs WHERE id = ? AND book_id = ?",
        &[doc_id.into(), book_id.into()],
    )?;
    Ok(rows.pop().map(row_to_doc_view))
}

pub fn list_module_docs(
    conn: &DbConn,
    book_id: &str,
    module_id: Option<&str>,
    status: Option<&str>,
) -> Result<Vec<ModuleDocView>, CoreError> {
    let rows = match (module_id, status) {
        (Some(mid), Some(st)) => conn.query_json_rows(
            "SELECT * FROM jm_module_docs WHERE book_id = ? AND module_id = ? AND status = ? ORDER BY doc_date DESC, created_at DESC",
            &[book_id.into(), mid.into(), st.into()],
        )?,
        (Some(mid), None) => conn.query_json_rows(
            "SELECT * FROM jm_module_docs WHERE book_id = ? AND module_id = ? ORDER BY doc_date DESC, created_at DESC",
            &[book_id.into(), mid.into()],
        )?,
        (None, Some(st)) => conn.query_json_rows(
            "SELECT * FROM jm_module_docs WHERE book_id = ? AND status = ? ORDER BY doc_date DESC, created_at DESC",
            &[book_id.into(), st.into()],
        )?,
        (None, None) => conn.query_json_rows(
            "SELECT * FROM jm_module_docs WHERE book_id = ? ORDER BY doc_date DESC, created_at DESC",
            &[book_id.into()],
        )?,
    };
    Ok(rows.into_iter().map(row_to_doc_view).collect())
}

fn row_to_doc_view(r: Map<String, Value>) -> ModuleDocView {
    let status = r
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("draft")
        .to_string();
    let is_locked = r.get("is_locked").and_then(|v| v.as_i64()).unwrap_or(0) != 0;
    let (allowed_actions, locked_reason) = compute_doc_affordances(&status, is_locked);
    let doc_type = r
        .get("doc_type")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let payload_raw = r
        .get("payload_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    let mut payload: Value = serde_json::from_str(payload_raw).unwrap_or_else(|_| json!({}));
    if doc_type == "employee" {
        sanitize_employee_payload(&mut payload);
    }
    ModuleDocView {
        id: r.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        book_id: r.get("book_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        module_id: r.get("module_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        doc_type,
        doc_number: r.get("doc_number").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        status,
        is_locked,
        issued_version: r.get("issued_version").and_then(|v| v.as_i64()).unwrap_or(0),
        doc_date: r.get("doc_date").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        due_date: r.get("due_date").and_then(|v| v.as_str()).map(String::from),
        contact_id: r.get("contact_id").and_then(|v| v.as_str()).map(String::from),
        subtotal_cents: r.get("subtotal_cents").and_then(|v| v.as_i64()).unwrap_or(0),
        tax_cents: r.get("tax_cents").and_then(|v| v.as_i64()).unwrap_or(0),
        total_cents: r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0),
        paid_cents: r.get("paid_cents").and_then(|v| v.as_i64()).unwrap_or(0),
        currency: r.get("currency").and_then(|v| v.as_str()).unwrap_or("CAD").to_string(),
        summary: r.get("summary").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        drive_file_id: r.get("drive_file_id").and_then(|v| v.as_str()).map(String::from),
        posted_transaction_id: r.get("posted_transaction_id").and_then(|v| v.as_str()).map(String::from),
        payload,
        allowed_actions,
        locked_reason,
        created_at: r.get("created_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        updated_at: r.get("updated_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
    }
}
