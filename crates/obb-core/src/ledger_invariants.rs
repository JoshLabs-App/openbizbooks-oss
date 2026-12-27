//! 用途：执行账本借贷平衡校验、重复分录折叠、科目余额与发票已收金额的整数分自检修复。

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvariantReport {
    pub book_id: String,
    pub ok: bool,
    pub unbalanced_transactions: usize,
    pub duplicate_child_lines_folded: usize,
    pub account_balances_reconciled: usize,
    pub module_doc_paid_reconciled: usize,
    pub violations: Vec<String>,
}

pub fn snapshot_account_balances(
    conn: &DbConn,
    book_id: &str,
) -> Result<HashMap<String, (String, String, i64)>, CoreError> {
    let rows = conn.query_json_rows(
        "SELECT id, code, name, balance_cents FROM accounts WHERE book_id = ?",
        &[book_id.into()],
    )?;
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        let id = row.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let code = row.get("code").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let name = row.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let bal = row.get("balance_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        map.insert(id, (code, name, bal));
    }
    Ok(map)
}

/// Verifies double-entry balance invariants, folds duplicate child lines if present,
/// and reconciles `accounts.balance_cents` in exact integer cents.
pub fn verify_and_repair_book_invariants(
    conn: &DbConn,
    book_id: &str,
    repair: bool,
) -> Result<InvariantReport, CoreError> {
    let mut report = InvariantReport {
        book_id: book_id.to_string(),
        ok: true,
        unbalanced_transactions: 0,
        duplicate_child_lines_folded: 0,
        account_balances_reconciled: 0,
        module_doc_paid_reconciled: 0,
        violations: Vec::new(),
    };

    // 1. Fold corrupted identical duplicate `transaction_lines` when `description` & `line_no` match
    let tx_lines = conn.query_json_rows(
        r#"SELECT tl.id, tl.transaction_id, tl.line_no, tl.account_id,
                  tl.debit_cents, tl.credit_cents, tl.description
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           WHERE t.book_id = ?
           ORDER BY tl.rowid ASC"#,
        &[book_id.into()],
    )?;
    let mut seen_sigs: HashSet<String> = HashSet::new();
    let mut dup_ids: Vec<String> = Vec::new();
    for row in &tx_lines {
        let id = row.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let tx_id = row.get("transaction_id").and_then(|v| v.as_str()).unwrap_or_default();
        let line_no = row.get("line_no").and_then(|v| v.as_i64()).unwrap_or(0);
        let acc = row.get("account_id").and_then(|v| v.as_str()).unwrap_or_default();
        let dr = row.get("debit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let cr = row.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let desc = row.get("description").and_then(|v| v.as_str()).unwrap_or_default();
        let sig = format!("{tx_id}|{line_no}|{acc}|{dr}|{cr}|{desc}");
        if !desc.is_empty() && !seen_sigs.insert(sig) {
            dup_ids.push(id.to_string());
        }
    }
    if !dup_ids.is_empty() {
        if repair {
            for dup_id in &dup_ids {
                conn.execute("DELETE FROM transaction_lines WHERE id = ?", &[dup_id.as_str().into()])?;
            }
            report.duplicate_child_lines_folded = dup_ids.len();
        } else {
            report.ok = false;
            report.violations.push(format!(
                "{} duplicate transaction_lines detected",
                dup_ids.len()
            ));
        }
    }

    // 2. Verify double-entry balance on every posted transaction
    let tx_sums = conn.query_json_rows(
        r#"SELECT t.id,
                  COALESCE(SUM(tl.debit_cents), 0) AS debits,
                  COALESCE(SUM(tl.credit_cents), 0) AS credits,
                  COUNT(tl.id) AS line_count
           FROM transactions t
           LEFT JOIN transaction_lines tl ON tl.transaction_id = t.id
           WHERE t.book_id = ? AND t.status = 'posted'
           GROUP BY t.id"#,
        &[book_id.into()],
    )?;
    for row in &tx_sums {
        let tx_id = row.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let debits = row.get("debits").and_then(|v| v.as_i64()).unwrap_or(0);
        let credits = row.get("credits").and_then(|v| v.as_i64()).unwrap_or(0);
        let count = row.get("line_count").and_then(|v| v.as_i64()).unwrap_or(0);
        if count < 2 || debits != credits {
            report.ok = false;
            report.unbalanced_transactions += 1;
            report.violations.push(format!(
                "transaction '{tx_id}' unbalanced: lines={count}, debits={debits}, credits={credits}"
            ));
        }
    }

    // 3. Reconcile `accounts.balance_cents` in exact integer cents
    let accounts = conn.query_json_rows(
        r#"SELECT a.id, a.code, a.name, a.normal_side, a.opening_balance_cents, a.balance_cents,
                  COALESCE((
                    SELECT SUM(tl.debit_cents) FROM transaction_lines tl
                    INNER JOIN transactions t ON t.id = tl.transaction_id
                    WHERE tl.account_id = a.id AND t.status = 'posted'
                  ), 0) AS debits,
                  COALESCE((
                    SELECT SUM(tl.credit_cents) FROM transaction_lines tl
                    INNER JOIN transactions t ON t.id = tl.transaction_id
                    WHERE tl.account_id = a.id AND t.status = 'posted'
                  ), 0) AS credits
           FROM accounts a
           WHERE a.book_id = ?"#,
        &[book_id.into()],
    )?;
    for acc in &accounts {
        let acc_id = acc.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let acc_name = acc.get("name").and_then(|v| v.as_str()).unwrap_or_default();
        let normal_side = acc.get("normal_side").and_then(|v| v.as_str()).unwrap_or("debit");
        let opening = acc.get("opening_balance_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let stored = acc.get("balance_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let debits = acc.get("debits").and_then(|v| v.as_i64()).unwrap_or(0);
        let credits = acc.get("credits").and_then(|v| v.as_i64()).unwrap_or(0);
        let computed = if normal_side == "credit" {
            opening + credits - debits
        } else {
            opening + debits - credits
        };
        if computed != stored {
            if repair {
                conn.execute(
                    "UPDATE accounts SET balance_cents = ? WHERE id = ?",
                    &[computed.into(), acc_id.into()],
                )?;
                report.account_balances_reconciled += 1;
            } else {
                report.ok = false;
                report.violations.push(format!(
                    "account '{acc_name}' balance_cents={stored} != computed={computed}"
                ));
            }
        }
    }

    // 4. Reconcile `jm_module_docs.paid_cents` from linked payment transactions (`entry_kind = 'payment'`)
    let docs = conn.query_json_rows(
        r#"SELECT d.id, d.doc_number, d.paid_cents,
                  COALESCE((
                    SELECT SUM(t.total_cents) FROM transactions t
                    WHERE t.book_id = d.book_id
                      AND t.source_doc_id = d.id
                      AND t.entry_kind IN ('payment', 'bill_payment')
                      AND t.status = 'posted'
                  ), 0) AS paid_sum
           FROM jm_module_docs d
           WHERE d.book_id = ? AND d.doc_type IN ('invoice', 'bill') AND d.status IN ('issued', 'sent', 'partial', 'paid')"#,
        &[book_id.into()],
    )?;
    for doc in &docs {
        let doc_id = doc.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let doc_num = doc.get("doc_number").and_then(|v| v.as_str()).unwrap_or_default();
        let stored_paid = doc.get("paid_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let paid_sum = doc.get("paid_sum").and_then(|v| v.as_i64()).unwrap_or(0);
        if paid_sum > 0 && paid_sum != stored_paid {
            if repair {
                conn.execute("UPDATE jm_core_context SET status_transition_open = 1 WHERE id = 1", &[])?;
                let res = conn.execute(
                    "UPDATE jm_module_docs SET paid_cents = ? WHERE id = ?",
                    &[paid_sum.into(), doc_id.into()],
                );
                let _ = conn.execute("UPDATE jm_core_context SET status_transition_open = 0 WHERE id = 1", &[]);
                res?;
                report.module_doc_paid_reconciled += 1;
            } else {
                report.ok = false;
                report.violations.push(format!(
                    "module doc '{doc_num}' paid_cents={stored_paid} != recorded payments={paid_sum}"
                ));
            }
        }
    }

    Ok(report)
}
