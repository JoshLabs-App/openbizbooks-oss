//! 用途：对已导入的 JoshMoney 历史账本执行零静默写库守卫的幂等无损自愈（两非科目、权益/借贷往来、固定资产分录）。

use crate::errors::CoreError;
use crate::jm_catalog::seed_official_jm_accounts;
use crate::ledger_db::recompute_account_balance;
use crate::sqlite::DbConn;
use serde_json::{json, Value};
use std::collections::BTreeSet;

/// Idempotently repairs legacy JoshMoney-imported books (`id LIKE 'jm-%'` or
/// `metadata_json LIKE '%"importedFrom":"joshmoney"%'`) in place without losing any
/// subsequent user transactions or generating silent writes on clean books (D-48).
///
/// Repairs:
/// 1. Historical `bookKind == "asset"` transactions whose debit line was posted to an
///    `expense` account → repointed to `{book}:1500` (`Equipment & Fixed Assets`) with
///    exact `balance_cents` recomputation on both accounts.
/// 2. Legacy empty-category fallback accounts (`Expense (JoshMoney)` / `Income (JoshMoney)`
///    with `report_line = '' AND is_system = 0`) → converted to `equity/draws` and
///    `liability/loan` respectively, patching linked transactions' `provenance_json`
///    with `"bookKind": "equity"` / `"loan"`.
/// 3. Off-return non-operating accounts (`Non-operating in/out`, `not on the tax return`,
///    `非营业收入/支出`, `4990`/`9990`) → `sub_kind = 'non_operating', deductible = 0,
///    itc_eligible = 0, report_line = ''`.
pub fn heal_imported_joshmoney_books(conn: &DbConn) -> Result<usize, CoreError> {
    let dirty_books = conn.query_json_rows(
        r#"SELECT b.id, b.updated_at
           FROM books b
           WHERE (b.id LIKE 'jm-%' OR b.metadata_json LIKE '%"importedFrom":"joshmoney"%')
             AND (
               EXISTS (
                 SELECT 1 FROM accounts a
                 WHERE a.book_id = b.id
                   AND a.kind IN ('revenue', 'expense')
                   AND (
                     a.code IN ('4990', '9990')
                     OR lower(a.name) LIKE '%not on the tax return%'
                     OR lower(a.name) LIKE '%off tax return%'
                     OR lower(a.name) LIKE 'non-operating%'
                     OR a.name LIKE '非营业收入%'
                     OR a.name LIKE '非营业支出%'
                     OR a.name LIKE '%不进税表%'
                   )
                   AND (
                     a.sub_kind != 'non_operating'
                     OR a.deductible != 0
                     OR a.itc_eligible != 0
                     OR a.report_line != ''
                   )
               )
               OR EXISTS (
                 SELECT 1 FROM accounts a
                 WHERE a.book_id = b.id
                   AND a.is_system = 0
                   AND a.report_line = ''
                   AND a.name IN ('Expense (JoshMoney)', 'Income (JoshMoney)')
               )
               OR EXISTS (
                 SELECT 1 FROM transactions t
                 INNER JOIN transaction_lines tl ON tl.transaction_id = t.id
                 INNER JOIN accounts a ON a.id = tl.account_id
                 WHERE t.book_id = b.id
                   AND t.status = 'posted'
                   AND json_extract(t.provenance_json, '$.bookKind') = 'asset'
                   AND a.kind = 'expense'
               )
             )"#,
        &[],
    )?;

    if dirty_books.is_empty() {
        return Ok(0);
    }

    let mut total_changes = 0usize;
    conn.in_transaction(|db| {
        for b in &dirty_books {
            let book_id = b.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            if book_id.is_empty() {
                continue;
            }
            let ts = b
                .get("updated_at")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("2026-01-01T00:00:00Z");
            total_changes += heal_single_book(db, book_id, ts)?;
        }
        Ok(())
    })?;

    Ok(total_changes)
}

fn heal_single_book(db: &DbConn, book_id: &str, ts: &str) -> Result<usize, CoreError> {
    let mut changes = 0usize;
    seed_official_jm_accounts(db, book_id, ts)?;

    // Step 1 (Rule ③ first): Repoint `bookKind == "asset"` lines off `expense` accounts to `{book}:1500`
    // BEFORE Rule ② converts `Expense (JoshMoney)` so asset entries on empty categories land in 1500.
    let asset_lines = db.query_json_rows(
        r#"SELECT tl.id AS line_id, tl.account_id AS old_account_id
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ?
             AND t.status = 'posted'
             AND json_extract(t.provenance_json, '$.bookKind') = 'asset'
             AND a.kind = 'expense'"#,
        &[book_id.into()],
    )?;
    if !asset_lines.is_empty() {
        let target_1500 = format!("{book_id}:1500");
        let mut touched_accounts = BTreeSet::new();
        touched_accounts.insert(target_1500.clone());
        for row in &asset_lines {
            let line_id = row.get("line_id").and_then(|v| v.as_str()).unwrap_or_default();
            let old_acc = row
                .get("old_account_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if !line_id.is_empty() && !old_acc.is_empty() {
                changes += db.execute(
                    "UPDATE transaction_lines SET account_id = ?, report_line_at_entry = '' WHERE id = ?",
                    &[target_1500.as_str().into(), line_id.into()],
                )?;
                touched_accounts.insert(old_acc.to_string());
            }
        }
        for acc_id in touched_accounts {
            recompute_account_balance(db, &acc_id)?;
        }
    }

    // Step 2 (Rule ②): Convert legacy empty-category fallback accounts (`Expense (JoshMoney)` / `Income (JoshMoney)`)
    let fallback_accs = db.query_json_rows(
        r#"SELECT id, name
           FROM accounts
           WHERE book_id = ?
             AND is_system = 0
             AND report_line = ''
             AND name IN ('Expense (JoshMoney)', 'Income (JoshMoney)')"#,
        &[book_id.into()],
    )?;
    for row in &fallback_accs {
        let acc_id = row.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let acc_name = row.get("name").and_then(|v| v.as_str()).unwrap_or_default();
        if acc_id.is_empty() {
            continue;
        }
        let (new_kind, new_sub, new_side, new_name, bk_tag) = if acc_name == "Expense (JoshMoney)" {
            (
                "equity",
                "draws",
                "debit",
                "股东提款 / 权益往来 (JoshMoney)",
                "equity",
            )
        } else {
            (
                "liability",
                "loan",
                "credit",
                "借贷往来 (JoshMoney)",
                "loan",
            )
        };
        changes += db.execute(
            r#"UPDATE accounts
               SET kind = ?, sub_kind = ?, normal_side = ?, name = ?,
                   deductible = 0, itc_eligible = 0, report_line = ''
               WHERE id = ?"#,
            &[
                new_kind.into(),
                new_sub.into(),
                new_side.into(),
                new_name.into(),
                acc_id.into(),
            ],
        )?;
        db.execute(
            "UPDATE transaction_lines SET report_line_at_entry = '' WHERE account_id = ? AND report_line_at_entry != ''",
            &[acc_id.into()],
        )?;
        let linked_txs = db.query_json_rows(
            r#"SELECT DISTINCT t.id, t.provenance_json
               FROM transactions t
               INNER JOIN transaction_lines tl ON tl.transaction_id = t.id
               WHERE t.book_id = ? AND tl.account_id = ?"#,
            &[book_id.into(), acc_id.into()],
        )?;
        for tx in &linked_txs {
            let tx_id = tx.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            let raw_prov = tx
                .get("provenance_json")
                .and_then(|v| v.as_str())
                .unwrap_or("{}");
            let mut prov: Value = serde_json::from_str(raw_prov).unwrap_or_else(|_| json!({}));
            let existing_bk = prov
                .get("bookKind")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if existing_bk.is_empty() {
                if let Some(obj) = prov.as_object_mut() {
                    obj.insert("bookKind".to_string(), json!(bk_tag));
                    changes += db.execute(
                        "UPDATE transactions SET provenance_json = ? WHERE id = ?",
                        &[prov.to_string().into(), tx_id.into()],
                    )?;
                }
            }
        }
        recompute_account_balance(db, acc_id)?;
    }

    // Step 3 (Rule ①): Mark off-return non-operating accounts (`sub_kind = 'non_operating', deductible = 0, itc_eligible = 0, report_line = ''`)
    let non_op_accs = db.query_json_rows(
        r#"SELECT id
           FROM accounts
           WHERE book_id = ?
             AND kind IN ('revenue', 'expense')
             AND (
               code IN ('4990', '9990')
               OR lower(name) LIKE '%not on the tax return%'
               OR lower(name) LIKE '%off tax return%'
               OR lower(name) LIKE 'non-operating%'
               OR name LIKE '非营业收入%'
               OR name LIKE '非营业支出%'
               OR name LIKE '%不进税表%'
             )
             AND (
               sub_kind != 'non_operating'
               OR deductible != 0
               OR itc_eligible != 0
               OR report_line != ''
             )"#,
        &[book_id.into()],
    )?;
    for row in &non_op_accs {
        let acc_id = row.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        if !acc_id.is_empty() {
            changes += db.execute(
                r#"UPDATE accounts
                   SET sub_kind = 'non_operating', deductible = 0, itc_eligible = 0, report_line = ''
                   WHERE id = ?"#,
                &[acc_id.into()],
            )?;
            db.execute(
                "UPDATE transaction_lines SET report_line_at_entry = '' WHERE account_id = ? AND report_line_at_entry != ''",
                &[acc_id.into()],
            )?;
        }
    }

    Ok(changes)
}
