//! 用途：月末一键关账 5 项确定性巡检（硬门禁：待批卡片/试算平衡；软警告：重复支出/缺小票/草稿单据）。

use super::{dismissed_map_from_meta, load_book_metadata, lock_date_from_meta, validate_iso_date};
use crate::errors::CoreError;
use crate::ledger_db::verify_and_repair_book_invariants;
use crate::money::Cents;
use crate::probe_policy::{
    is_probe_suppressed, missing_receipt_threshold_cents, probe_ignore_through_date,
    probe_policies_from_meta,
};
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    pub check_id: String,
    pub passed: bool,
    pub blocker_count: usize,
    pub hard_gate: bool,
    pub title: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub item_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodCloseChecklist {
    pub book_id: String,
    pub period_end_date: String,
    pub current_lock_date: Option<String>,
    pub ready_to_close: bool,
    pub hard_gate_passed: bool,
    pub can_force_close: bool,
    pub warning_count: usize,
    pub checks: Vec<ChecklistItem>,
}

fn resolve_proposal_effective_date(
    conn: &DbConn,
    book_id: &str,
    action_kind: &str,
    payload_json: &str,
    created_at: &str,
) -> Result<String, CoreError> {
    let payload: Value = serde_json::from_str(payload_json).unwrap_or_else(|_| json!({}));
    for key in ["date", "docDate", "paymentDate"] {
        if let Some(d) = payload
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(d.chars().take(10).collect());
        }
    }
    if action_kind == "transition_module_doc" {
        if let Some(doc_id) = payload
            .get("docId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(doc_date) = conn.query_string(
                "SELECT doc_date FROM jm_module_docs WHERE id = ? AND book_id = ?",
                &[doc_id.into(), book_id.into()],
            )? {
                let trimmed: String = doc_date.trim().chars().take(10).collect();
                if !trimmed.is_empty() {
                    return Ok(trimmed);
                }
            }
        }
    }
    Ok(created_at.trim().chars().take(10).collect())
}

/// Deterministically evaluates the 5 month-end close checks through `period_end_date`.
///
/// Checks 1 & 2 (`pending_proposals_cleared`, `trial_balance_balanced`) are hard gates.
/// Checks 3..5 (`duplicates_reviewed`, `receipts_checked`, `draft_docs_reviewed`) are
/// force-closable warnings.
pub fn evaluate_month_end_checklist(
    conn: &DbConn,
    book_id: &str,
    period_end_date: &str,
) -> Result<PeriodCloseChecklist, CoreError> {
    let end_date = validate_iso_date(period_end_date, "periodEndDate")?;
    let meta = load_book_metadata(conn, book_id)?;
    let current_lock_date = lock_date_from_meta(&meta);
    let dismissed = dismissed_map_from_meta(&meta);
    let policies = probe_policies_from_meta(&meta);
    let window_start_exclusive = current_lock_date
        .as_deref()
        .filter(|ld| *ld < end_date.as_str());

    // 1. Hard gate: pending AI proposals through period_end_date
    let pending_rows = conn.query_json_rows(
        r#"SELECT id, action_kind, payload_json, created_at
           FROM ai_proposals
           WHERE book_id = ? AND status = 'pending'
           ORDER BY created_at ASC, id ASC"#,
        &[book_id.into()],
    )?;
    let mut pending_ids = Vec::new();
    for row in pending_rows {
        let id = row
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let action_kind = row
            .get("action_kind")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let payload_json = row
            .get("payload_json")
            .and_then(|v| v.as_str())
            .unwrap_or("{}");
        let created_at = row
            .get("created_at")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let eff_date =
            resolve_proposal_effective_date(conn, book_id, action_kind, payload_json, created_at)?;
        if eff_date.is_empty() || eff_date.as_str() <= end_date.as_str() {
            pending_ids.push(id);
        }
    }
    let pending_count = pending_ids.len();
    let check_pending = ChecklistItem {
        check_id: "pending_proposals_cleared".to_string(),
        passed: pending_count == 0,
        blocker_count: pending_count,
        hard_gate: true,
        title: "Pending AI proposals cleared".to_string(),
        summary: if pending_count == 0 {
            format!("No pending AI proposals through {end_date}.")
        } else {
            format!("{pending_count} pending AI proposal(s) through {end_date} require owner confirmation or rejection.")
        },
        item_ids: pending_ids,
    };

    // 2. Hard gate: trial balance / book invariants 100% balanced
    let inv = verify_and_repair_book_invariants(conn, book_id, false)?;
    let inv_blockers = if inv.ok {
        0
    } else {
        inv.violations.len().max(inv.unbalanced_transactions).max(1)
    };
    let check_balance = ChecklistItem {
        check_id: "trial_balance_balanced".to_string(),
        passed: inv.ok,
        blocker_count: inv_blockers,
        hard_gate: true,
        title: "Trial balance & double-entry invariants balanced".to_string(),
        summary: if inv.ok {
            "All posted journal entries balance and account balances are reconciled.".to_string()
        } else {
            format!(
                "{inv_blockers} ledger invariant violation(s) detected: {}",
                inv.violations.join("; ")
            )
        },
        item_ids: inv.violations,
    };

    // 3. Warning: un-dismissed duplicate expense suspects in period
    let dup_rows = if let Some(start_excl) = window_start_exclusive {
        conn.query_json_rows(
            r#"SELECT date, total_cents, COUNT(*) AS cnt
               FROM transactions
               WHERE book_id = ?
                 AND status = 'posted'
                 AND entry_kind = 'expense'
                 AND total_cents > 0
                 AND date > ?
                 AND date <= ?
               GROUP BY date, total_cents
               HAVING COUNT(*) > 1
               ORDER BY date DESC"#,
            &[book_id.into(), start_excl.into(), end_date.as_str().into()],
        )?
    } else {
        conn.query_json_rows(
            r#"SELECT date, total_cents, COUNT(*) AS cnt
               FROM transactions
               WHERE book_id = ?
                 AND status = 'posted'
                 AND entry_kind = 'expense'
                 AND total_cents > 0
                 AND date <= ?
               GROUP BY date, total_cents
               HAVING COUNT(*) > 1
               ORDER BY date DESC"#,
            &[book_id.into(), end_date.as_str().into()],
        )?
    };
    let mut dup_keys = Vec::new();
    let dup_ignore_through = probe_ignore_through_date(&policies, "duplicate_expense_suspect");
    if !is_probe_suppressed(&policies, "duplicate_expense_suspect", &end_date) {
        for row in dup_rows {
            let date = row.get("date").and_then(|v| v.as_str()).unwrap_or_default();
            if let Some(ref cutoff) = dup_ignore_through {
                if !date.is_empty() && date <= cutoff.as_str() {
                    continue;
                }
            }
            let cents = row.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            let audit_key = format!("dup:{date}:{cents}");
            if !dismissed.contains_key(&audit_key) {
                dup_keys.push(audit_key);
            }
        }
    }
    let dup_count = dup_keys.len();
    let check_dups = ChecklistItem {
        check_id: "duplicates_reviewed".to_string(),
        passed: dup_count == 0,
        blocker_count: dup_count,
        hard_gate: false,
        title: "Duplicate expenses reviewed".to_string(),
        summary: if dup_count == 0 {
            "No un-dismissed duplicate expense suspects in period.".to_string()
        } else {
            format!("{dup_count} duplicate expense suspect group(s) need review or dismissal.")
        },
        item_ids: dup_keys,
    };

    // 4. Warning: un-dismissed >= threshold expenses missing receipt photo in period
    let receipt_threshold = missing_receipt_threshold_cents(&policies);
    let receipt_ignore_through = probe_ignore_through_date(&policies, "missing_receipt_audit");
    let missing_rows = if is_probe_suppressed(&policies, "missing_receipt_audit", &end_date) {
        Vec::new()
    } else if let Some(start_excl) = window_start_exclusive {
        conn.query_json_rows(
            r#"SELECT id, date, total_cents, COALESCE(drive_file_id, '') AS drive_file_id
               FROM transactions
               WHERE book_id = ?
                 AND status = 'posted'
                 AND entry_kind = 'expense'
                 AND total_cents >= ?
                 AND (COALESCE(trim(drive_file_id), '') = '' OR trim(drive_file_id) LIKE 'local:%')
                 AND date > ?
                 AND date <= ?
               ORDER BY date DESC, total_cents DESC, id ASC"#,
            &[
                book_id.into(),
                receipt_threshold.into(),
                start_excl.into(),
                end_date.as_str().into(),
            ],
        )?
    } else {
        conn.query_json_rows(
            r#"SELECT id, date, total_cents, COALESCE(drive_file_id, '') AS drive_file_id
               FROM transactions
               WHERE book_id = ?
                 AND status = 'posted'
                 AND entry_kind = 'expense'
                 AND total_cents >= ?
                 AND (COALESCE(trim(drive_file_id), '') = '' OR trim(drive_file_id) LIKE 'local:%')
                 AND date <= ?
               ORDER BY date DESC, total_cents DESC, id ASC"#,
            &[
                book_id.into(),
                receipt_threshold.into(),
                end_date.as_str().into(),
            ],
        )?
    };
    let mut missing_keys = Vec::new();
    let mut missing_total_cents: i64 = 0;
    let mut local_pending_count: usize = 0;
    for row in missing_rows {
        let tx_id = row.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let tx_date = row.get("date").and_then(|v| v.as_str()).unwrap_or_default();
        if tx_id.is_empty() {
            continue;
        }
        if let Some(ref cutoff) = receipt_ignore_through {
            if !tx_date.is_empty() && tx_date <= cutoff.as_str() {
                continue;
            }
        }
        let audit_key = format!("missing_receipt:{tx_id}");
        if !dismissed.contains_key(&audit_key) {
            missing_total_cents += row.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            let fid = row
                .get("drive_file_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if crate::drive_files::is_local_receipt_id(fid) {
                local_pending_count += 1;
            }
            missing_keys.push(audit_key);
        }
    }
    let missing_count = missing_keys.len();
    let check_receipts = ChecklistItem {
        check_id: "receipts_checked".to_string(),
        passed: missing_count == 0,
        blocker_count: missing_count,
        hard_gate: false,
        title: "Large expenses ($100+) have receipt attachments".to_string(),
        summary: if missing_count == 0 {
            "All $100+ expenses in period have receipts or were reviewed.".to_string()
        } else if local_pending_count == 0 {
            format!(
                "{missing_count} expense(s) >= $100.00 totaling ${} are missing receipts.",
                Cents(missing_total_cents).to_fixed2()
            )
        } else if local_pending_count == missing_count {
            format!(
                "{local_pending_count} expense(s) >= $100.00 totaling ${} have local-only receipts pending cloud upload.",
                Cents(missing_total_cents).to_fixed2()
            )
        } else {
            format!(
                "{missing_count} expense(s) >= $100.00 totaling ${} lack cloud receipts ({local_pending_count} stored locally pending upload).",
                Cents(missing_total_cents).to_fixed2()
            )
        },
        item_ids: missing_keys,
    };

    // 5. Warning: unissued draft invoices or pay runs in period
    let draft_rows = if let Some(start_excl) = window_start_exclusive {
        conn.query_json_rows(
            r#"SELECT id, doc_type, doc_number, doc_date
               FROM jm_module_docs
               WHERE book_id = ?
                 AND doc_type IN ('invoice', 'pay_run')
                 AND status = 'draft'
                 AND doc_date > ?
                 AND doc_date <= ?
               ORDER BY doc_date ASC, id ASC"#,
            &[book_id.into(), start_excl.into(), end_date.as_str().into()],
        )?
    } else {
        conn.query_json_rows(
            r#"SELECT id, doc_type, doc_number, doc_date
               FROM jm_module_docs
               WHERE book_id = ?
                 AND doc_type IN ('invoice', 'pay_run')
                 AND status = 'draft'
                 AND doc_date <= ?
               ORDER BY doc_date ASC, id ASC"#,
            &[book_id.into(), end_date.as_str().into()],
        )?
    };
    let draft_ids: Vec<String> = draft_rows
        .iter()
        .filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(String::from))
        .collect();
    let draft_count = draft_ids.len();
    let check_drafts = ChecklistItem {
        check_id: "draft_docs_reviewed".to_string(),
        passed: draft_count == 0,
        blocker_count: draft_count,
        hard_gate: false,
        title: "Draft invoices and pay runs reviewed".to_string(),
        summary: if draft_count == 0 {
            "No unissued draft invoices or pay runs in period.".to_string()
        } else {
            format!("{draft_count} draft invoice(s)/pay run(s) remain unissued through {end_date}.")
        },
        item_ids: draft_ids,
    };

    let checks = vec![
        check_pending,
        check_balance,
        check_dups,
        check_receipts,
        check_drafts,
    ];
    let hard_gate_passed = checks.iter().filter(|c| c.hard_gate).all(|c| c.passed);
    let warning_count = checks
        .iter()
        .filter(|c| !c.hard_gate && !c.passed)
        .count();
    let ready_to_close = checks.iter().all(|c| c.passed);

    Ok(PeriodCloseChecklist {
        book_id: book_id.to_string(),
        period_end_date: end_date,
        current_lock_date,
        ready_to_close,
        hard_gate_passed,
        can_force_close: hard_gate_passed,
        warning_count,
        checks,
    })
}
