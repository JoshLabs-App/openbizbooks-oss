//! 用途：银行账单预览、±2 天防重核对、商户规则推荐与 Tier 1 提案卡片暂存。

use super::parse::parse_bank_csv_rows;
use super::{
    BankCsvImportOptions, BankCsvPreview, BankCsvPreviewRow, BankCsvStageItem, BankCsvStageResult,
};
use crate::ai_proposals::{stage_ai_proposal, StageProposalRequest};
use crate::errors::CoreError;
use crate::ledger_db::{
    build_expense_journal_input, build_income_journal_input, default_sales_tax_rate_for_book,
    match_merchant_rule, normalize_merchant_pattern, resolve_account_meta,
};
use crate::sqlite::DbConn;
use crate::taxpack::sha256_hex;
use crate::tools::common::{book_profile, days_from_civil, parse_ymd};
use serde_json::json;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
struct ExistingPostedTx {
    id: String,
    entry_kind: String,
    date: String,
    date_days: i64,
    total_cents: i64,
    credits_target_account: bool,
    debits_target_account: bool,
}

/// Previews a bank or credit-card CSV import without writing to the database.
pub fn preview_bank_csv_import(
    conn: &DbConn,
    book_id: &str,
    account_ref: &str,
    csv_text: &str,
    options: &BankCsvImportOptions,
) -> Result<BankCsvPreview, CoreError> {
    if book_id.trim().is_empty() {
        return Err(CoreError::invalid_input("book_id is required"));
    }
    let book = book_profile(conn, book_id)?;
    let account_meta = resolve_account_meta(conn, book_id, account_ref)?;
    let account_kind = resolve_account_kind(conn, &account_meta.id, options.account_kind.as_deref())?;
    let cc_sign = validate_cc_sign(options.credit_card_sign.as_deref())?;
    let tolerance_days = options.date_tolerance_days.unwrap_or(2).max(0);
    let amount_is_gross = options.amount_is_gross.unwrap_or(true);
    let default_exp_ref = options
        .default_expense_account
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("9270");
    let default_inc_ref = options
        .default_income_account
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("4000");

    let (tax_registered, default_tax_rate) = default_sales_tax_rate_for_book(conn, book_id)?;
    let (detected_format, parsed_rows) = parse_bank_csv_rows(csv_text, &account_kind, cc_sign)?;

    let existing = load_existing_posted_transactions(conn, book_id, &account_meta.id)?;
    let mut used_tx_ids: HashSet<String> = HashSet::new();
    let mut seen_occurrences: HashMap<(String, String, i64, String), usize> = HashMap::new();

    let mut preview_rows = Vec::with_capacity(parsed_rows.len());
    let mut new_count = 0usize;
    let mut matched_existing_count = 0usize;

    for row in parsed_rows {
        let norm_desc = normalize_merchant_pattern(&row.description);
        let occ_key = (
            row.date.clone(),
            row.entry_kind.clone(),
            row.amount_cents,
            norm_desc.clone(),
        );
        let occurrence = {
            let count = seen_occurrences.entry(occ_key).or_insert(0);
            *count += 1;
            *count
        };

        let idempotency_key = build_row_idempotency_key(
            book_id,
            &account_meta.id,
            &row.date,
            &row.entry_kind,
            row.amount_cents,
            &norm_desc,
            occurrence,
        );

        let color_role = if row.entry_kind == "income" {
            "income_green".to_string()
        } else {
            "expense_red".to_string()
        };

        if let Some((matched_id, date_diff)) = find_matching_posted_tx(
            &existing,
            &mut used_tx_ids,
            row.date_days,
            row.amount_cents,
            &row.entry_kind,
            tolerance_days,
        ) {
            matched_existing_count += 1;
            preview_rows.push(BankCsvPreviewRow {
                row_number: row.row_number,
                occurrence,
                idempotency_key,
                date: row.date,
                description: row.description,
                entry_kind: row.entry_kind,
                amount_cents: row.amount_cents,
                color_role,
                status: "matched_existing".to_string(),
                matched_transaction_id: Some(matched_id),
                matched_date_diff_days: Some(date_diff),
                recommended_account_id: None,
                recommended_account_code: None,
                matched_rule_pattern: None,
                subtotal_cents: row.amount_cents,
                tax_cents: 0,
                itc_cents: 0,
                total_cents: row.amount_cents,
            });
            continue;
        }

        new_count += 1;
        let (rec_id, rec_code, matched_pat) = recommend_category_account(
            conn,
            book_id,
            &row.description,
            &row.entry_kind,
            default_exp_ref,
            default_inc_ref,
        )?;

        let je = if row.entry_kind == "income" {
            build_income_journal_input(
                conn,
                "tx:preview",
                book_id,
                &row.date,
                row.amount_cents,
                amount_is_gross,
                options.tax_rate,
                &rec_code,
                &account_meta.code,
                None,
                &row.description,
                None,
                None,
                "{}".to_string(),
            )?
        } else {
            build_expense_journal_input(
                conn,
                "tx:preview",
                book_id,
                &row.date,
                row.amount_cents,
                amount_is_gross,
                options.tax_rate,
                &rec_code,
                &account_meta.code,
                None,
                &row.description,
                None,
                None,
                "{}".to_string(),
            )?
        };

        let total_cents: i64 = je.lines.iter().map(|l| l.debit_cents).sum();
        let tax_cents = je.tax_cents;
        let subtotal_cents = total_cents - tax_cents;
        let itc_cents: i64 = je
            .lines
            .iter()
            .filter(|l| l.tax_code == "ITC")
            .map(|l| l.debit_cents)
            .sum();

        preview_rows.push(BankCsvPreviewRow {
            row_number: row.row_number,
            occurrence,
            idempotency_key,
            date: row.date,
            description: row.description,
            entry_kind: row.entry_kind,
            amount_cents: row.amount_cents,
            color_role,
            status: "new".to_string(),
            matched_transaction_id: None,
            matched_date_diff_days: None,
            recommended_account_id: Some(rec_id),
            recommended_account_code: Some(rec_code),
            matched_rule_pattern: matched_pat,
            subtotal_cents,
            tax_cents,
            itc_cents,
            total_cents,
        });
    }

    Ok(BankCsvPreview {
        book_id: book_id.to_string(),
        account_id: account_meta.id,
        account_code: account_meta.code,
        account_kind,
        detected_format,
        currency: book.currency,
        tax_registered,
        default_tax_rate,
        total_rows: preview_rows.len(),
        new_count,
        matched_existing_count,
        rows: preview_rows,
    })
}

/// Stages unmatched CSV statement lines into `ai_proposals` (Tier 1) without touching `jm_oplog`.
pub fn stage_bank_csv_import(
    conn: &DbConn,
    book_id: &str,
    account_ref: &str,
    csv_text: &str,
    options: &BankCsvImportOptions,
    dry_run: bool,
    now_iso: &str,
) -> Result<BankCsvStageResult, CoreError> {
    let preview = preview_bank_csv_import(conn, book_id, account_ref, csv_text, options)?;
    let amount_is_gross = options.amount_is_gross.unwrap_or(true);
    let actor = options
        .actor
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("bank_csv_import")
        .to_string();
    let source_prefix = options
        .source_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("bank_csv");

    let mut staged_count = 0usize;
    let mut deduplicated_count = 0usize;
    let mut skipped_matched_count = 0usize;
    let mut items = Vec::with_capacity(preview.rows.len());

    for row in preview.rows {
        if row.status == "matched_existing" {
            skipped_matched_count += 1;
            items.push(BankCsvStageItem {
                row_number: row.row_number,
                occurrence: row.occurrence,
                idempotency_key: row.idempotency_key,
                date: row.date,
                description: row.description,
                entry_kind: row.entry_kind,
                amount_cents: row.amount_cents,
                outcome: "skipped_matched".to_string(),
                matched_transaction_id: row.matched_transaction_id,
                proposal_id: None,
                deduplicated: false,
                diff: None,
            });
            continue;
        }

        let target_acc = row
            .recommended_account_code
            .clone()
            .unwrap_or_else(|| {
                if row.entry_kind == "income" {
                    "4000".to_string()
                } else {
                    "9270".to_string()
                }
            });

        let mut payload = if row.entry_kind == "income" {
            json!({
                "entryKind": "income",
                "date": row.date,
                "amountCents": row.amount_cents,
                "amountIsGross": amount_is_gross,
                "revenueAccount": target_acc,
                "depositAccount": preview.account_code,
                "memo": row.description,
                "bankImportOccurrence": row.occurrence
            })
        } else {
            json!({
                "entryKind": "expense",
                "date": row.date,
                "amountCents": row.amount_cents,
                "amountIsGross": amount_is_gross,
                "expenseAccount": target_acc,
                "paymentAccount": preview.account_code,
                "memo": row.description,
                "merchant": row.description,
                "bankImportOccurrence": row.occurrence
            })
        };
        if let Some(rate) = options.tax_rate {
            payload["taxRate"] = json!(rate);
        }

        let rule_note = match &row.matched_rule_pattern {
            Some(pat) => format!("matched merchant rule '{pat}' -> {target_acc}"),
            None => format!("default category -> {target_acc}"),
        };
        let confidence_bps = if row.matched_rule_pattern.is_some() {
            9_500
        } else {
            7_500
        };
        let reasoning = format!(
            "Bank CSV ({}) {} on {} via {} ({})",
            preview.account_code, row.entry_kind, row.date, preview.detected_format, rule_note
        );

        let req = StageProposalRequest {
            book_id: book_id.to_string(),
            idempotency_key: row.idempotency_key.clone(),
            tier: 1,
            tool_name: "bank_csv_import".to_string(),
            module_id: "core".to_string(),
            action_kind: "post_journal".to_string(),
            actor: actor.clone(),
            source_ref: format!("{source_prefix}:{}:row{}", preview.account_code, row.row_number),
            reasoning,
            confidence_bps,
            currency: preview.currency.clone(),
            subtotal_cents: row.subtotal_cents,
            tax_cents: row.tax_cents,
            total_cents: row.total_cents,
            color_role: row.color_role,
            payload,
        };

        let out = stage_ai_proposal(conn, &req, dry_run, now_iso)?;
        let outcome = if out.dry_run {
            "dry_run"
        } else if out.deduplicated {
            deduplicated_count += 1;
            "deduplicated"
        } else {
            staged_count += 1;
            "staged"
        };

        items.push(BankCsvStageItem {
            row_number: row.row_number,
            occurrence: row.occurrence,
            idempotency_key: row.idempotency_key,
            date: row.date,
            description: row.description,
            entry_kind: row.entry_kind,
            amount_cents: row.amount_cents,
            outcome: outcome.to_string(),
            matched_transaction_id: None,
            proposal_id: out.proposal.map(|p| p.id),
            deduplicated: out.deduplicated,
            diff: Some(out.diff),
        });
    }

    Ok(BankCsvStageResult {
        book_id: preview.book_id,
        account_id: preview.account_id,
        account_code: preview.account_code,
        account_kind: preview.account_kind,
        detected_format: preview.detected_format,
        dry_run,
        total_rows: preview.total_rows,
        staged_count,
        deduplicated_count,
        skipped_matched_count,
        items,
    })
}

fn resolve_account_kind(
    conn: &DbConn,
    account_id: &str,
    explicit: Option<&str>,
) -> Result<String, CoreError> {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return match raw.to_ascii_lowercase().as_str() {
            "bank" | "checking" | "savings" => Ok("bank".to_string()),
            "credit_card" | "creditcard" | "card" | "cc" => Ok("credit_card".to_string()),
            _ => Err(CoreError::invalid_input(format!(
                "unsupported account_kind '{raw}'; expected 'bank' or 'credit_card'"
            ))),
        };
    }
    let mut rows = conn.query_json_rows(
        "SELECT kind, sub_kind FROM accounts WHERE id = ?",
        &[account_id.into()],
    )?;
    if let Some(row) = rows.pop() {
        let kind = row.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let sub = row.get("sub_kind").and_then(|v| v.as_str()).unwrap_or("");
        if sub == "credit_card" || kind == "liability" {
            return Ok("credit_card".to_string());
        }
    }
    Ok("bank".to_string())
}

fn validate_cc_sign(raw: Option<&str>) -> Result<&'static str, CoreError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("auto") => Ok("auto"),
        Some("positive_is_expense") => Ok("positive_is_expense"),
        Some("negative_is_expense") => Ok("negative_is_expense"),
        Some(other) => Err(CoreError::invalid_input(format!(
            "unsupported credit_card_sign '{other}'; expected 'auto', 'positive_is_expense', or 'negative_is_expense'"
        ))),
    }
}

fn build_row_idempotency_key(
    book_id: &str,
    account_id: &str,
    date: &str,
    entry_kind: &str,
    amount_cents: i64,
    norm_desc: &str,
    occurrence: usize,
) -> String {
    let raw = format!(
        "bankcsv:{book_id}:{account_id}:{date}:{entry_kind}:{amount_cents}:{norm_desc}:{occurrence}"
    );
    let digest = sha256_hex(raw.as_bytes());
    format!("bankcsv:{}", &digest[..32])
}

fn recommend_category_account(
    conn: &DbConn,
    book_id: &str,
    description: &str,
    entry_kind: &str,
    default_exp_ref: &str,
    default_inc_ref: &str,
) -> Result<(String, String, Option<String>), CoreError> {
    if let Some(rule) = match_merchant_rule(conn, book_id, description)? {
        if let Ok(meta) = resolve_account_meta(conn, book_id, &rule.expense_account_id) {
            let mut rows = conn.query_json_rows(
                "SELECT kind FROM accounts WHERE id = ?",
                &[meta.id.as_str().into()],
            )?;
            let acc_kind = rows
                .pop()
                .and_then(|r| r.get("kind").and_then(|v| v.as_str()).map(String::from))
                .unwrap_or_default();
            let compatible = if entry_kind == "income" {
                acc_kind == "revenue"
            } else {
                acc_kind != "revenue"
            };
            if compatible {
                return Ok((meta.id, meta.code, Some(rule.merchant_pattern)));
            }
        }
    }

    let fallback_ref = if entry_kind == "income" {
        default_inc_ref
    } else {
        default_exp_ref
    };
    let meta = resolve_account_meta(conn, book_id, fallback_ref)?;
    Ok((meta.id, meta.code, None))
}

fn load_existing_posted_transactions(
    conn: &DbConn,
    book_id: &str,
    target_account_id: &str,
) -> Result<Vec<ExistingPostedTx>, CoreError> {
    let tx_rows = conn.query_json_rows(
        r#"SELECT id, entry_kind, date, total_cents
           FROM transactions
           WHERE book_id = ? AND status = 'posted'
           ORDER BY date ASC, id ASC"#,
        &[book_id.into()],
    )?;
    let line_rows = conn.query_json_rows(
        r#"SELECT tl.transaction_id, tl.debit_cents, tl.credit_cents
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           WHERE t.book_id = ? AND t.status = 'posted' AND tl.account_id = ?"#,
        &[book_id.into(), target_account_id.into()],
    )?;

    let mut account_sides: HashMap<String, (bool, bool)> = HashMap::new();
    for lr in line_rows {
        let tid = lr
            .get("transaction_id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let debit = lr.get("debit_cents").and_then(|v| v.as_i64()).unwrap_or(0) > 0;
        let credit = lr.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0) > 0;
        let entry = account_sides.entry(tid).or_insert((false, false));
        entry.0 |= debit;
        entry.1 |= credit;
    }

    let mut out = Vec::with_capacity(tx_rows.len());
    for r in tx_rows {
        let id = r
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let entry_kind = r
            .get("entry_kind")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let date = r
            .get("date")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let total_cents = r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let Some((y, m, d)) = parse_ymd(&date) else {
            continue;
        };
        let (debits_target_account, credits_target_account) =
            account_sides.get(&id).copied().unwrap_or((false, false));
        out.push(ExistingPostedTx {
            id,
            entry_kind,
            date,
            date_days: days_from_civil(y, m, d),
            total_cents,
            credits_target_account,
            debits_target_account,
        });
    }
    Ok(out)
}

fn find_matching_posted_tx(
    existing: &[ExistingPostedTx],
    used_tx_ids: &mut HashSet<String>,
    row_date_days: i64,
    amount_cents: i64,
    entry_kind: &str,
    tolerance_days: i64,
) -> Option<(String, i64)> {
    let mut best: Option<(u8, i64, &str, &str)> = None;

    for tx in existing {
        if used_tx_ids.contains(&tx.id) || tx.total_cents != amount_cents {
            continue;
        }
        let diff = (tx.date_days - row_date_days).abs();
        if diff > tolerance_days {
            continue;
        }

        let tier: Option<u8> = if entry_kind == "expense" {
            if tx.credits_target_account
                && matches!(tx.entry_kind.as_str(), "expense" | "journal" | "bill_payment")
            {
                Some(0)
            } else if tx.entry_kind == "expense" {
                Some(1)
            } else {
                None
            }
        } else if tx.debits_target_account
            && matches!(tx.entry_kind.as_str(), "income" | "journal" | "payment")
        {
            Some(0)
        } else if tx.entry_kind == "income" {
            Some(1)
        } else {
            None
        };

        let Some(t) = tier else {
            continue;
        };
        let cand = (t, diff, tx.date.as_str(), tx.id.as_str());
        if best.map(|b| cand < b).unwrap_or(true) {
            best = Some(cand);
        }
    }

    best.map(|(_, diff, _, id)| {
        used_tx_ids.insert(id.to_string());
        (id.to_string(), diff)
    })
}
