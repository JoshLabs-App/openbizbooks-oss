//! 用途：疑似重复支出的确定性分组核验、最优保留挑选、一键合并冲销（含 dry_run 沙盒与一键撤销）及「不是重复」已核对状态同步。

use crate::errors::{CoreError, CODE_BOOK_NOT_FOUND, CODE_TRANSACTION_NOT_FOUND};
use crate::ledger_db::{recompute_account_balance, snapshot_account_balances, void_journal_entry};
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateCategorySummary {
    pub code: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateCandidateRow {
    pub id: String,
    pub date: String,
    pub memo: String,
    pub contact_id: Option<String>,
    pub contact_name: String,
    pub expense_code: String,
    pub expense_name: String,
    pub payment_code: String,
    pub payment_name: String,
    pub total_cents: i64,
    pub tax_cents: i64,
    pub drive_file_id: Option<String>,
    pub source_origin: String,
    pub created_at: String,
    pub recommended_action: String, // "keep" | "void"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateProbeGroup {
    pub date: String,
    pub total_cents: i64,
    pub count: i64,
    pub redundant_count: i64,
    pub redundant_total_cents: i64,
    pub redundant_tax_cents: i64,
    pub all_same_category: bool,
    pub can_auto_merge: bool,
    pub label: String,
    pub categories: Vec<DuplicateCategorySummary>,
}

fn richness_score(r: &DuplicateCandidateRow) -> i64 {
    let mut score = 0;
    if let Some(fid) = r.drive_file_id.as_deref() {
        if crate::drive_files::is_cloud_drive_id(fid) {
            score += 8;
        } else if !fid.trim().is_empty() {
            score += 6;
        }
    }
    if !r.memo.trim().is_empty() {
        score += 4;
    }
    if !r.contact_name.trim().is_empty() || r.contact_id.is_some() {
        score += 2;
    }
    score
}

fn read_book_metadata(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT metadata_json FROM books WHERE id = ?",
        &[book_id.into()],
    )?;
    let Some(row) = rows.pop() else {
        return Err(CoreError::not_found(
            CODE_BOOK_NOT_FOUND,
            format!("book '{book_id}' not found"),
        ));
    };
    let raw = row
        .get("metadata_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    let parsed: Value = serde_json::from_str(raw).unwrap_or_else(|_| json!({}));
    Ok(if parsed.is_object() { parsed } else { json!({}) })
}

fn dismissed_set_for_group(meta: &Value, date: &str, total_cents: i64) -> HashSet<String> {
    let key = format!("{date}:{total_cents}");
    meta.get("dismissedDuplicateGroups")
        .and_then(|v| v.get(&key))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

fn load_group_candidates(
    conn: &DbConn,
    book_id: &str,
    date: &str,
    total_cents: i64,
) -> Result<(Vec<DuplicateCandidateRow>, String, bool, bool), CoreError> {
    load_group_candidates_by_kind(conn, book_id, "expense", date, total_cents)
}

fn load_group_candidates_by_kind(
    conn: &DbConn,
    book_id: &str,
    entry_kind: &str,
    date: &str,
    total_cents: i64,
) -> Result<(Vec<DuplicateCandidateRow>, String, bool, bool), CoreError> {
    load_candidates(conn, book_id, entry_kind, date, total_cents, None)
}

/// `ids = None`：同日同额的全部已入账流水；`ids = Some(..)`：只按流水编号现查（提案里只存编号，展示时再取）。
fn load_candidates(
    conn: &DbConn,
    book_id: &str,
    entry_kind: &str,
    date: &str,
    total_cents: i64,
    ids: Option<&[String]>,
) -> Result<(Vec<DuplicateCandidateRow>, String, bool, bool), CoreError> {
    let select = r#"SELECT t.id, t.date, t.memo, t.total_cents, t.tax_cents, t.contact_id,
                  COALESCE(c.name, '') AS contact_name, t.drive_file_id,
                  COALESCE(t.source_module_id, '') AS source_module_id,
                  COALESCE(t.provenance_json, '{}') AS provenance_json,
                  t.created_at
           FROM transactions t
           LEFT JOIN contacts c ON c.id = t.contact_id"#;
    let tx_rows = match ids {
        None => conn.query_json_rows(
            &format!(
                "{select}
           WHERE t.book_id = ? AND t.status = 'posted' AND t.entry_kind = ?
             AND t.date = ? AND t.total_cents = ? AND t.source_doc_id IS NULL
           ORDER BY t.created_at ASC, t.id ASC"
            ),
            &[book_id.into(), entry_kind.into(), date.into(), total_cents.into()],
        )?,
        Some(list) => {
            if list.is_empty() {
                Vec::new()
            } else {
                let marks = vec!["?"; list.len()].join(",");
                let mut params: Vec<crate::sqlite::SqlParam> = vec![book_id.into(), entry_kind.into()];
                for id in list {
                    params.push(id.as_str().into());
                }
                conn.query_json_rows(
                    &format!(
                        "{select}
           WHERE t.book_id = ? AND t.status = 'posted' AND t.entry_kind = ?
             AND t.id IN ({marks}) AND t.source_doc_id IS NULL
           ORDER BY t.created_at ASC, t.id ASC"
                    ),
                    &params,
                )?
            }
        }
    };

    let mut rows: Vec<DuplicateCandidateRow> = Vec::with_capacity(tx_rows.len());
    for r in tx_rows {
        let tx_id = r
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let line_rows = conn.query_json_rows(
            r#"SELECT tl.debit_cents, tl.credit_cents, a.code, a.name, a.kind
               FROM transaction_lines tl
               INNER JOIN accounts a ON a.id = tl.account_id
               WHERE tl.transaction_id = ?
               ORDER BY tl.line_no ASC"#,
            &[tx_id.as_str().into()],
        )?;

        let mut exp_code = String::new();
        let mut exp_name = String::new();
        let mut best_exp_debit: i64 = -1;
        let mut pay_code = String::new();
        let mut pay_name = String::new();
        let mut best_pay_credit: i64 = -1;

        for lr in &line_rows {
            let debit = lr.get("debit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            let credit = lr.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            let code = lr.get("code").and_then(|v| v.as_str()).unwrap_or("");
            let name = lr.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let kind = lr.get("kind").and_then(|v| v.as_str()).unwrap_or("");

            if entry_kind == "income" {
                if credit > 0 && (kind == "revenue" || (exp_code.is_empty() && code != "2200")) {
                    let rank = if kind == "revenue" { credit + 1_000_000_000 } else { credit };
                    if rank > best_exp_debit {
                        best_exp_debit = rank;
                        exp_code = code.to_string();
                        exp_name = name.to_string();
                    }
                }
                if debit > best_pay_credit && debit > 0 {
                    best_pay_credit = debit;
                    pay_code = code.to_string();
                    pay_name = name.to_string();
                }
            } else {
                if debit > 0 && (kind == "expense" || (exp_code.is_empty() && code != "1200")) {
                    let rank = if kind == "expense" { debit + 1_000_000_000 } else { debit };
                    if rank > best_exp_debit {
                        best_exp_debit = rank;
                        exp_code = code.to_string();
                        exp_name = name.to_string();
                    }
                }
                if credit > best_pay_credit && credit > 0 {
                    best_pay_credit = credit;
                    pay_code = code.to_string();
                    pay_name = name.to_string();
                }
            }
        }

        rows.push(DuplicateCandidateRow {
            id: tx_id,
            date: r
                .get("date")
                .and_then(|v| v.as_str())
                .unwrap_or(date)
                .to_string(),
            memo: r
                .get("memo")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            contact_id: r
                .get("contact_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from),
            contact_name: r
                .get("contact_name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            expense_code: exp_code,
            expense_name: exp_name,
            payment_code: pay_code,
            payment_name: pay_name,
            total_cents: r
                .get("total_cents")
                .and_then(|v| v.as_i64())
                .unwrap_or(total_cents),
            tax_cents: r.get("tax_cents").and_then(|v| v.as_i64()).unwrap_or(0),
            drive_file_id: r
                .get("drive_file_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from),
            source_origin: {
                let sm = r.get("source_module_id").and_then(|v| v.as_str()).unwrap_or("");
                let pv = r.get("provenance_json").and_then(|v| v.as_str()).unwrap_or("");
                if sm == "joshmoney-import" || pv.contains("joshmoney") {
                    "joshmoney".to_string()
                } else if pv.contains("receipt") || pv.contains("ocr") {
                    "receipt".to_string()
                } else {
                    "entry".to_string()
                }
            },
            created_at: r
                .get("created_at")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            recommended_action: "void".to_string(),
        });
    }

    if rows.is_empty() {
        return Ok((rows, String::new(), true, false));
    }

    let mut best_idx = 0usize;
    let mut best_score = i64::MIN;
    for (idx, r) in rows.iter().enumerate() {
        let sc = richness_score(r);
        if sc > best_score {
            best_score = sc;
            best_idx = idx;
        }
    }
    let keep_id = rows[best_idx].id.clone();
    rows[best_idx].recommended_action = "keep".to_string();

    let first_exp = &rows[0].expense_code;
    let all_same_category = !first_exp.is_empty()
        && rows.iter().all(|r| &r.expense_code == first_exp);
    let all_same_payment = rows.iter().all(|r| r.payment_code == rows[0].payment_code);
    let all_same_tax = rows.iter().all(|r| r.tax_cents == rows[0].tax_cents);

    let distinct_memos: HashSet<String> = rows
        .iter()
        .map(|r| r.memo.trim().to_lowercase())
        .filter(|m| !m.is_empty())
        .collect();
    let distinct_contacts: HashSet<&str> = rows
        .iter()
        .filter_map(|r| r.contact_id.as_deref())
        .collect();
    let distinct_receipts: HashSet<&str> = rows
        .iter()
        .filter_map(|r| r.drive_file_id.as_deref())
        .collect();

    let can_auto_merge = rows.len() >= 2
        && all_same_category
        && all_same_payment
        && all_same_tax
        && distinct_memos.len() <= 1
        && distinct_contacts.len() <= 1
        && distinct_receipts.len() <= 1;

    Ok((rows, keep_id, all_same_category, can_auto_merge))
}

fn compute_account_diffs(
    before: &HashMap<String, (String, String, i64)>,
    after: &HashMap<String, (String, String, i64)>,
) -> Vec<Value> {
    let mut diffs = Vec::new();
    for (id, (code, name, after_bal)) in after {
        let before_bal = before.get(id).map(|v| v.2).unwrap_or(0);
        if *after_bal != before_bal {
            diffs.push(json!({
                "accountId": id,
                "code": code,
                "name": name,
                "beforeCents": before_bal,
                "afterCents": after_bal,
                "deltaCents": *after_bal - before_bal
            }));
        }
    }
    diffs.sort_by(|a, b| {
        a.get("code")
            .and_then(|v| v.as_str())
            .cmp(&b.get("code").and_then(|v| v.as_str()))
    });
    diffs
}

/// Lists existing posted standalone expenses on `(date, total_cents)` so `propose_expense` can
/// display side-by-side comparison details BEFORE the owner clicks "确认入账".
pub fn same_day_posted_expenses(
    conn: &DbConn,
    book_id: &str,
    date: &str,
    total_cents: i64,
) -> Result<Vec<DuplicateCandidateRow>, CoreError> {
    let (rows, _, _, _) = load_group_candidates(conn, book_id, date, total_cents)?;
    Ok(rows)
}

/// Lists existing posted standalone incomes on `(date, total_cents)` so `propose_income_or_payment`
/// can flag same-day duplicate income suspects before auto-posting or confirmation.
pub fn same_day_posted_incomes(
    conn: &DbConn,
    book_id: &str,
    date: &str,
    total_cents: i64,
) -> Result<Vec<DuplicateCandidateRow>, CoreError> {
    let (rows, _, _, _) =
        load_group_candidates_by_kind(conn, book_id, "income", date, total_cents)?;
    Ok(rows)
}

/// 提案里只存同日疑似重复流水的编号（`sameDayMatchIds`），展示时按编号现查：流水之后被作废就不再出现在提示里。
pub fn candidate_rows_by_ids(
    conn: &DbConn,
    book_id: &str,
    entry_kind: &str,
    ids: &[String],
) -> Result<Vec<DuplicateCandidateRow>, CoreError> {
    let (rows, _, _, _) = load_candidates(conn, book_id, entry_kind, "", 0, Some(ids))?;
    Ok(rows)
}

/// Evaluates all undismissed suspected duplicate expense groups for `cfo_probes`.
pub fn list_duplicate_expense_groups(
    conn: &DbConn,
    book_id: &str,
) -> Result<Vec<DuplicateProbeGroup>, CoreError> {
    let meta = read_book_metadata(conn, book_id)?;
    let dup_rows = conn.query_json_rows(
        r#"SELECT date, total_cents, COUNT(*) AS cnt
           FROM transactions
           WHERE book_id = ? AND status = 'posted' AND entry_kind = 'expense'
             AND total_cents > 0 AND source_doc_id IS NULL
           GROUP BY date, total_cents
           HAVING COUNT(*) > 1
           ORDER BY date DESC, total_cents DESC"#,
        &[book_id.into()],
    )?;

    let mut out = Vec::new();
    for dup in dup_rows {
        let date = dup.get("date").and_then(|v| v.as_str()).unwrap_or_default();
        let total_cents = dup.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let (rows, keep_id, all_same_category, can_auto_merge) =
            load_group_candidates(conn, book_id, date, total_cents)?;
        if rows.len() < 2 {
            continue;
        }
        let dismissed = dismissed_set_for_group(&meta, date, total_cents);
        if !dismissed.is_empty() && rows.iter().all(|r| dismissed.contains(&r.id)) {
            continue;
        }

        let mut redundant_total_cents: i64 = 0;
        let mut redundant_tax_cents: i64 = 0;
        let mut categories: Vec<DuplicateCategorySummary> = Vec::new();
        let mut seen_codes: HashSet<String> = HashSet::new();
        let mut kept_memo = String::new();

        for r in &rows {
            if r.id == keep_id {
                kept_memo = r.memo.trim().to_string();
            } else {
                redundant_total_cents = redundant_total_cents
                    .checked_add(r.total_cents)
                    .ok_or_else(|| CoreError::invalid_input("redundant_total_cents overflow"))?;
                redundant_tax_cents = redundant_tax_cents
                    .checked_add(r.tax_cents)
                    .ok_or_else(|| CoreError::invalid_input("redundant_tax_cents overflow"))?;
            }
            if !r.expense_code.is_empty() && seen_codes.insert(r.expense_code.clone()) {
                categories.push(DuplicateCategorySummary {
                    code: r.expense_code.clone(),
                    name: r.expense_name.clone(),
                });
            }
        }

        let label = if !kept_memo.is_empty() {
            kept_memo
        } else if categories.len() == 1 {
            categories[0].name.clone()
        } else {
            String::new()
        };

        out.push(DuplicateProbeGroup {
            date: date.to_string(),
            total_cents,
            count: rows.len() as i64,
            redundant_count: (rows.len() - 1) as i64,
            redundant_total_cents,
            redundant_tax_cents,
            all_same_category,
            can_auto_merge,
            label,
            categories,
        });
    }
    Ok(out)
}

/// Full side-by-side detail + savepoint dry-run preview for a `(date, total_cents)` duplicate group.
pub fn inspect_duplicate_group(
    conn: &DbConn,
    book_id: &str,
    date: &str,
    total_cents: i64,
) -> Result<Value, CoreError> {
    read_book_metadata(conn, book_id)?;
    let (rows, keep_id, all_same_category, can_auto_merge) =
        load_group_candidates(conn, book_id, date, total_cents)?;
    if rows.len() < 2 {
        return Ok(json!({
            "date": date,
            "totalCents": total_cents,
            "count": rows.len(),
            "canAutoMerge": false,
            "allSameCategory": all_same_category,
            "recommendedKeepId": keep_id,
            "rows": rows,
            "preview": null
        }));
    }
    let preview = merge_duplicate_group(
        conn,
        book_id,
        date,
        total_cents,
        Some(std::slice::from_ref(&keep_id)),
        true,
        "dry_run",
        "2026-11-21T00:00:00Z",
    )?;
    Ok(json!({
        "date": date,
        "totalCents": total_cents,
        "count": rows.len(),
        "canAutoMerge": can_auto_merge,
        "allSameCategory": all_same_category,
        "recommendedKeepId": keep_id,
        "rows": rows,
        "preview": preview
    }))
}

/// Atomically merges duplicate expenses on `(date, total_cents)` by keeping `keep_tx_ids` (or the
/// kernel-ranked richest single row when omitted) and voiding the redundant posted entries.
#[allow(clippy::too_many_arguments)]
pub fn merge_duplicate_group(
    conn: &DbConn,
    book_id: &str,
    date: &str,
    total_cents: i64,
    keep_tx_ids: Option<&[String]>,
    dry_run: bool,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    read_book_metadata(conn, book_id)?;
    let (rows, recommended_keep_id, _same_cat, _auto) =
        load_group_candidates(conn, book_id, date, total_cents)?;
    if rows.len() < 2 {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("no duplicate posted expenses of {total_cents} cents found on {date}"),
            "Refresh the alerts list; this duplicate group has already been resolved.",
            Some("get_system_manifest"),
        ));
    }

    let valid_ids: HashSet<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    let keep_set: HashSet<String> = match keep_tx_ids {
        Some(explicit) => {
            let filtered: HashSet<String> = explicit
                .iter()
                .filter(|id| valid_ids.contains(id.as_str()))
                .cloned()
                .collect();
            if filtered.is_empty() {
                return Err(CoreError::with_recovery(
                    "INVALID_INPUT",
                    "at least one transaction must be kept when merging duplicates",
                    "Select at least one expense row to keep.",
                    None,
                ));
            }
            filtered
        }
        None => HashSet::from([recommended_keep_id]),
    };

    let mut kept_ids = Vec::new();
    let mut void_ids = Vec::new();
    let mut saved_total_cents: i64 = 0;
    let mut saved_tax_cents: i64 = 0;

    for r in &rows {
        if keep_set.contains(&r.id) {
            kept_ids.push(r.id.clone());
        } else {
            void_ids.push(r.id.clone());
            saved_total_cents = saved_total_cents
                .checked_add(r.total_cents)
                .ok_or_else(|| CoreError::invalid_input("saved_total_cents overflow"))?;
            saved_tax_cents = saved_tax_cents
                .checked_add(r.tax_cents)
                .ok_or_else(|| CoreError::invalid_input("saved_tax_cents overflow"))?;
        }
    }

    if void_ids.is_empty() {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            "all rows in the group were marked to keep; nothing to void",
            "If none of these expenses are duplicates, use ledger.dismissDuplicateGroup instead.",
            None,
        ));
    }

    if dry_run {
        let diffs = conn.in_savepoint("obb_dup_merge_dry_run", false, |db| {
            let before = snapshot_account_balances(db, book_id)?;
            for tx_id in &void_ids {
                void_journal_entry(db, book_id, tx_id, "dry_run", now_iso, false)?;
            }
            let after = snapshot_account_balances(db, book_id)?;
            Ok(compute_account_diffs(&before, &after))
        })?;
        return Ok(json!({
            "dryRun": true,
            "date": date,
            "totalCents": total_cents,
            "keptIds": kept_ids,
            "voidedIds": void_ids,
            "voidedCount": void_ids.len(),
            "savedTotalCents": saved_total_cents,
            "savedTaxCents": saved_tax_cents,
            "accountBalanceDiffs": diffs
        }));
    }

    let diffs = conn.in_transaction(|db| {
        let before = snapshot_account_balances(db, book_id)?;
        for tx_id in &void_ids {
            void_journal_entry(db, book_id, tx_id, device_id, now_iso, true)?;
        }
        let after = snapshot_account_balances(db, book_id)?;
        Ok(compute_account_diffs(&before, &after))
    })?;

    Ok(json!({
        "dryRun": false,
        "date": date,
        "totalCents": total_cents,
        "keptIds": kept_ids,
        "voidedIds": void_ids,
        "voidedCount": void_ids.len(),
        "savedTotalCents": saved_total_cents,
        "savedTaxCents": saved_tax_cents,
        "accountBalanceDiffs": diffs
    }))
}

/// Marks a `(date, total_cents)` group as "verified not duplicate" in `books.metadata_json`
/// (syncing via `jm_oplog`), or removes that dismissal when `undo == true`.
pub fn dismiss_duplicate_group(
    conn: &DbConn,
    book_id: &str,
    date: &str,
    total_cents: i64,
    undo: bool,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    conn.in_transaction(|db| {
        let mut meta = read_book_metadata(db, book_id)?;
        let key = format!("{date}:{total_cents}");
        let mut groups = meta
            .get("dismissedDuplicateGroups")
            .cloned()
            .filter(|v| v.is_object())
            .unwrap_or_else(|| json!({}));

        let mut ack_ids: Vec<String> = Vec::new();
        if undo {
            if let Some(obj) = groups.as_object_mut() {
                obj.remove(&key);
            }
        } else {
            let (rows, _, _, _) = load_group_candidates(db, book_id, date, total_cents)?;
            ack_ids = rows.into_iter().map(|r| r.id).collect();
            ack_ids.sort();
            groups[&key] = json!(ack_ids);
        }
        meta["dismissedDuplicateGroups"] = groups;
        let meta_str = meta.to_string();
        db.execute(
            "UPDATE books SET metadata_json = ?, updated_at = ? WHERE id = ?",
            &[meta_str.as_str().into(), now_iso.into(), book_id.into()],
        )?;
        record_entity_mutation(db, book_id, "book", book_id, "upsert", device_id, now_iso)?;
        Ok(json!({
            "dismissed": !undo,
            "date": date,
            "totalCents": total_cents,
            "acknowledgedTxIds": ack_ids
        }))
    })
}

/// Voids a single standalone journal entry (rejecting document-backed entries with `ISSUED_DOCUMENT_LOCKED`).
pub fn void_standalone_transaction(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    conn.in_transaction(|db| {
        let mut rows = db.query_json_rows(
            "SELECT id, source_doc_id FROM transactions WHERE id = ? AND book_id = ?",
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
            .filter(|s| !s.is_empty())
        {
            return Err(CoreError::issued_document_locked(format!(
                "transaction '{tx_id}' belongs to locked document '{doc_id}'"
            )));
        }
        void_journal_entry(db, book_id, tx_id, device_id, now_iso, true)?;
        Ok(json!({ "voided": true, "txId": tx_id }))
    })
}

/// Restores one or more previously voided standalone transactions back to `'posted'` (for 1-tap Undo).
pub fn restore_voided_transactions(
    conn: &DbConn,
    book_id: &str,
    tx_ids: &[String],
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    if tx_ids.is_empty() {
        return Err(CoreError::invalid_input("txIds must not be empty"));
    }
    conn.in_transaction(|db| {
        let mut touched_accounts: HashSet<String> = HashSet::new();
        let mut restored = Vec::with_capacity(tx_ids.len());

        for tx_id in tx_ids {
            let mut rows = db.query_json_rows(
                "SELECT id, source_doc_id FROM transactions WHERE id = ? AND book_id = ?",
                &[tx_id.as_str().into(), book_id.into()],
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
                .filter(|s| !s.is_empty())
            {
                return Err(CoreError::issued_document_locked(format!(
                    "transaction '{tx_id}' belongs to document '{doc_id}' and cannot be toggled directly"
                )));
            }
            db.execute(
                "UPDATE transactions SET status = 'posted', updated_at = ? WHERE id = ? AND book_id = ?",
                &[now_iso.into(), tx_id.as_str().into(), book_id.into()],
            )?;
            let acc_rows = db.query_json_rows(
                "SELECT DISTINCT account_id FROM transaction_lines WHERE transaction_id = ?",
                &[tx_id.as_str().into()],
            )?;
            for ar in acc_rows {
                if let Some(aid) = ar.get("account_id").and_then(|v| v.as_str()) {
                    touched_accounts.insert(aid.to_string());
                }
            }
            record_entity_mutation(
                db,
                book_id,
                "transaction",
                tx_id,
                "upsert",
                device_id,
                now_iso,
            )?;
            restored.push(tx_id.clone());
        }

        for aid in &touched_accounts {
            recompute_account_balance(db, aid)?;
        }

        Ok(json!({ "restored": true, "restoredIds": restored, "count": restored.len() }))
    })
}
