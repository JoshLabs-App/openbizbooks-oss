//! 用途：独立普通收支分录（source_doc_id IS NULL）的原地确定性微调（ledger.amendStandaloneJournal），保凭证与平衡不变量。

use crate::errors::{CoreError, CODE_TRANSACTION_NOT_FOUND};
use crate::jm_catalog::resolve_payment_account_meta;
use crate::ledger_db::{
    build_expense_journal_with_tax, build_income_journal_with_tax, post_journal_entry,
    resolve_account_meta,
};
use crate::rpc::req_str;
use crate::sqlite::DbConn;
use crate::tools::common::parse_ymd;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AmendStandaloneJournalInput {
    pub book_id: String,
    pub tx_id: String,
    #[serde(default)]
    pub entry_kind: Option<String>,
    pub amount_cents: Option<i64>,
    pub expense_account: Option<String>,
    pub revenue_account: Option<String>,
    pub payment_account: Option<String>,
    pub tax_rate: Option<f64>,
    pub explicit_tax_cents: Option<i64>,
    pub amount_is_gross: Option<bool>,
    pub memo: Option<String>,
    pub date: Option<String>,
}

fn infer_existing_accounts_and_tax_bps(
    db: &DbConn,
    tx_id: &str,
    entry_kind: &str,
) -> Result<(String, String, i64), CoreError> {
    let line_rows = db.query_json_rows(
        r#"SELECT tl.debit_cents, tl.credit_cents, tl.tax_rate_bps, a.code, a.kind
           FROM transaction_lines tl
           INNER JOIN accounts a ON a.id = tl.account_id
           WHERE tl.transaction_id = ?
           ORDER BY tl.line_no ASC"#,
        &[tx_id.into()],
    )?;

    let mut primary_code = String::new();
    let mut primary_rank: i64 = -1;
    let mut primary_tax_bps: i64 = 0;
    let mut payment_code = String::new();
    let mut payment_rank: i64 = -1;

    for lr in &line_rows {
        let debit = lr.get("debit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let credit = lr.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let bps = lr.get("tax_rate_bps").and_then(|v| v.as_i64()).unwrap_or(0);
        let code = lr.get("code").and_then(|v| v.as_str()).unwrap_or("");
        let kind = lr.get("kind").and_then(|v| v.as_str()).unwrap_or("");

        if entry_kind == "income" {
            if credit > 0 && (kind == "revenue" || (primary_code.is_empty() && code != "2200")) {
                let rank = if kind == "revenue" {
                    credit + 1_000_000_000
                } else {
                    credit
                };
                if rank > primary_rank {
                    primary_rank = rank;
                    primary_code = code.to_string();
                    primary_tax_bps = bps;
                }
            }
            if debit > payment_rank && debit > 0 {
                payment_rank = debit;
                payment_code = code.to_string();
            }
        } else {
            if debit > 0 && (kind == "expense" || (primary_code.is_empty() && code != "1200")) {
                let rank = if kind == "expense" {
                    debit + 1_000_000_000
                } else {
                    debit
                };
                if rank > primary_rank {
                    primary_rank = rank;
                    primary_code = code.to_string();
                    primary_tax_bps = bps;
                }
            }
            if credit > payment_rank && credit > 0 {
                payment_rank = credit;
                payment_code = code.to_string();
            }
        }
    }

    if primary_code.is_empty() {
        primary_code = if entry_kind == "income" {
            "4000".to_string()
        } else {
            "9270".to_string()
        };
    }
    if payment_code.is_empty() {
        payment_code = "1000".to_string();
    }
    Ok((primary_code, payment_code, primary_tax_bps))
}

fn stamp_amended_provenance(raw: &str, now_iso: &str) -> String {
    match serde_json::from_str::<Value>(raw) {
        Ok(mut v) if v.is_object() => {
            if let Some(obj) = v.as_object_mut() {
                obj.insert("amendedAt".to_string(), json!(now_iso));
            }
            v.to_string()
        }
        _ => raw.to_string(),
    }
}

/// Atomically amends a standalone (`source_doc_id IS NULL`) expense or income journal entry,
/// preserving `drive_file_id` and `created_at`, recomputing balanced lines and account balances,
/// enforcing period locks on both original and target dates, and recording an `upsert` in `jm_oplog`.
pub fn amend_standalone_journal(
    conn: &DbConn,
    input: &AmendStandaloneJournalInput,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let book_id = input.book_id.trim();
    let tx_id = input.tx_id.trim();
    if book_id.is_empty() || tx_id.is_empty() {
        return Err(CoreError::invalid_input("bookId and txId are required"));
    }

    conn.in_transaction(|db| {
        let mut rows = db.query_json_rows(
            r#"SELECT id, book_id, entry_kind, date, status, memo, contact_id,
                      source_module_id, source_doc_id, drive_file_id, source_proposal_id,
                      provenance_json, total_cents, tax_cents
               FROM transactions
               WHERE id = ? AND book_id = ?"#,
            &[tx_id.into(), book_id.into()],
        )?;
        let Some(row) = rows.pop() else {
            return Err(CoreError::not_found(
                CODE_TRANSACTION_NOT_FOUND,
                format!("transaction '{tx_id}' not found in book '{book_id}'"),
            ));
        };

        if let Some(doc_id) = row
            .get("source_doc_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return Err(CoreError::issued_document_locked(format!(
                "transaction '{tx_id}' belongs to locked document '{doc_id}' and cannot be amended directly"
            )));
        }

        let old_status = row
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("posted")
            .to_string();
        if old_status == "void" {
            return Err(CoreError::invalid_input(format!(
                "transaction '{tx_id}' is void and cannot be amended"
            )));
        }

        let orig_entry_kind = row
            .get("entry_kind")
            .and_then(|v| v.as_str())
            .unwrap_or("journal")
            .to_string();
        if !matches!(orig_entry_kind.as_str(), "expense" | "income") {
            return Err(CoreError::invalid_input(format!(
                "transaction '{tx_id}' has entry_kind '{orig_entry_kind}'; only standalone expense/income entries can be amended"
            )));
        }
        let target_entry_kind = match input
            .entry_kind
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some("expense") => "expense".to_string(),
            Some("income") => "income".to_string(),
            Some(other) => {
                return Err(CoreError::invalid_input(format!(
                    "entryKind must be 'expense' or 'income', got '{other}'"
                )));
            }
            None => orig_entry_kind.clone(),
        };
        let kind_changed = target_entry_kind != orig_entry_kind;

        let old_date = row
            .get("date")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let new_date = match input.date.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(d) => {
                if parse_ymd(d).is_none() {
                    return Err(CoreError::invalid_input(format!(
                        "date must be YYYY-MM-DD, got '{d}'"
                    )));
                }
                d.to_string()
            }
            None => old_date.clone(),
        };

        crate::period_close::enforce_period_not_locked(db, book_id, &old_date)?;
        crate::period_close::enforce_period_not_locked(db, book_id, &new_date)?;

        let old_total_cents = row.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let old_tax_cents = row.get("tax_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let old_memo = row
            .get("memo")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let contact_id = row
            .get("contact_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let source_module_id = row
            .get("source_module_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let drive_file_id = row
            .get("drive_file_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let source_proposal_id = row
            .get("source_proposal_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let provenance_raw = row
            .get("provenance_json")
            .and_then(|v| v.as_str())
            .unwrap_or("{}");
        let provenance_json = stamp_amended_provenance(provenance_raw, now_iso);

        let (orig_primary_code, orig_payment_code, orig_tax_bps) =
            infer_existing_accounts_and_tax_bps(db, tx_id, &orig_entry_kind)?;

        let default_primary = if target_entry_kind == "income" {
            "4000"
        } else {
            "9270"
        };
        let explicit_primary = if target_entry_kind == "income" {
            input
                .revenue_account
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        } else {
            input
                .expense_account
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        };
        let primary_ref = match explicit_primary {
            Some(code) => code,
            None if kind_changed => default_primary,
            None => orig_primary_code.as_str(),
        };
        let payment_ref = input
            .payment_account
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&orig_payment_code);

        let mut primary_meta = resolve_account_meta(db, book_id, primary_ref)?;
        if kind_changed {
            let expected_kind = if target_entry_kind == "income" {
                "revenue"
            } else {
                "expense"
            };
            let acct_kind = db
                .query_json_rows(
                    "SELECT kind FROM accounts WHERE id = ? LIMIT 1",
                    &[primary_meta.id.as_str().into()],
                )?
                .pop()
                .and_then(|r| r.get("kind").and_then(|v| v.as_str()).map(String::from))
                .unwrap_or_default();
            if acct_kind != expected_kind {
                primary_meta = resolve_account_meta(db, book_id, default_primary)?;
            }
        }
        let payment_meta = resolve_payment_account_meta(db, book_id, payment_ref, device_id, now_iso, true)?;

        let target_amount_cents = input.amount_cents.unwrap_or(old_total_cents);
        if target_amount_cents <= 0 {
            return Err(CoreError::invalid_input("amountCents must be positive"));
        }
        let target_amount_is_gross = input.amount_is_gross.unwrap_or(true);
        let amount_changed = input.amount_cents.map(|a| a != old_total_cents).unwrap_or(false)
            || !target_amount_is_gross;

        let (eff_tax_rate, eff_explicit_tax_cents) = if input.explicit_tax_cents.is_some() {
            (input.tax_rate, input.explicit_tax_cents)
        } else if input.tax_rate.is_some() {
            (input.tax_rate, None)
        } else if !amount_changed {
            let inferred_rate = if orig_tax_bps > 0 {
                Some(orig_tax_bps as f64 / 10_000.0)
            } else if old_tax_cents == 0 {
                Some(0.0)
            } else {
                None
            };
            (inferred_rate, Some(old_tax_cents))
        } else {
            let inferred_rate = if orig_tax_bps > 0 {
                Some(orig_tax_bps as f64 / 10_000.0)
            } else if old_tax_cents == 0 {
                Some(0.0)
            } else if old_total_cents > old_tax_cents {
                Some(old_tax_cents as f64 / (old_total_cents - old_tax_cents) as f64)
            } else {
                None
            };
            (inferred_rate, None)
        };

        let new_memo = input
            .memo
            .as_deref()
            .map(String::from)
            .unwrap_or(old_memo.clone());

        let mut je = if target_entry_kind == "income" {
            build_income_journal_with_tax(
                db,
                tx_id,
                book_id,
                &new_date,
                target_amount_cents,
                target_amount_is_gross,
                eff_tax_rate,
                eff_explicit_tax_cents,
                &primary_meta.code,
                &payment_meta.code,
                contact_id,
                &new_memo,
                drive_file_id.clone(),
                source_proposal_id,
                provenance_json,
            )?
        } else {
            build_expense_journal_with_tax(
                db,
                tx_id,
                book_id,
                &new_date,
                target_amount_cents,
                target_amount_is_gross,
                eff_tax_rate,
                eff_explicit_tax_cents,
                &primary_meta.code,
                &payment_meta.code,
                contact_id,
                &new_memo,
                drive_file_id.clone(),
                source_proposal_id,
                provenance_json,
            )?
        };
        je.status = old_status;
        je.source_module_id = source_module_id;

        let posted = post_journal_entry(db, &je, device_id, now_iso, true)?;
        Ok(json!({
            "amended": true,
            "id": posted.id,
            "txId": posted.id,
            "bookId": posted.book_id,
            "entryKind": posted.entry_kind,
            "date": posted.date,
            "status": posted.status,
            "memo": new_memo,
            "driveFileId": drive_file_id,
            "subtotalCents": posted.total_cents - posted.tax_cents,
            "taxCents": posted.tax_cents,
            "totalCents": posted.total_cents,
            "accountCode": primary_meta.code,
            "paymentAccountCode": payment_meta.code,
            "opId": posted.op_id,
            "lines": posted.lines,
            // 改之前的样子：「撤销」就是把它改回去（tools::correct 据此生成 revert）
            "previous": {
                "entryKind": orig_entry_kind, "date": old_date, "memo": old_memo, "totalCents": old_total_cents,
                "accountCode": orig_primary_code, "paymentAccountCode": orig_payment_code, "taxRateBps": orig_tax_bps
            }
        }))
    })
}

pub(crate) fn amend_standalone_journal_rpc(conn: &DbConn, p: &Value) -> Result<Value, CoreError> {
    let book_id = req_str(p, "bookId")?.to_string();
    let tx_id = req_str(p, "txId")?.to_string();
    let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
    let now_iso = p
        .get("now")
        .and_then(|v| v.as_str())
        .unwrap_or("2026-11-21T00:00:00Z");
    let payment_account = p
        .get("paymentAccount")
        .or_else(|| p.get("depositAccount"))
        .or_else(|| p.get("paymentAccountCode"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let generic_account = p
        .get("accountCode")
        .and_then(|v| v.as_str())
        .map(String::from);
    let entry_kind = p
        .get("entryKind")
        .or_else(|| p.get("entry_kind"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let input = AmendStandaloneJournalInput {
        book_id,
        tx_id,
        entry_kind,
        amount_cents: p.get("amountCents").and_then(|v| v.as_i64()),
        expense_account: p
            .get("expenseAccount")
            .and_then(|v| v.as_str())
            .map(String::from)
            .or_else(|| generic_account.clone()),
        revenue_account: p
            .get("revenueAccount")
            .and_then(|v| v.as_str())
            .map(String::from)
            .or(generic_account),
        payment_account,
        tax_rate: p.get("taxRate").and_then(|v| v.as_f64()),
        explicit_tax_cents: p.get("explicitTaxCents").and_then(|v| v.as_i64()),
        amount_is_gross: p.get("amountIsGross").and_then(|v| v.as_bool()),
        memo: p.get("memo").and_then(|v| v.as_str()).map(String::from),
        date: p.get("date").and_then(|v| v.as_str()).map(String::from),
    };
    amend_standalone_journal(conn, &input, device_id, now_iso)
}
