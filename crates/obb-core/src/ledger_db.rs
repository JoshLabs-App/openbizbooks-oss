//! 用途：复式分录核心入账与冲销引擎（post_journal_entry）、收支拆税分录构造器与科目余额重算。

use crate::errors::{
    CoreError, CODE_ACCOUNT_NOT_FOUND, CODE_TRANSACTION_NOT_FOUND,
    CODE_UNBALANCED_JOURNAL_ENTRY,
};
use crate::money::{tax_from_excluded_cents, tax_from_included_cents, Cents};
use crate::sales_tax::{
    allocate_tax_cents_for_rate, expense_tax_lines, income_tax_lines, sales_tax_for_book,
    TaxComponentSpec2,
    stamp_sales_tax_split,
};
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub use crate::ledger_amend::{amend_standalone_journal, AmendStandaloneJournalInput};
pub use crate::ledger_invariants::{
    snapshot_account_balances, verify_and_repair_book_invariants, InvariantReport,
};
pub use crate::ledger_schema::{
    bootstrap_database, create_book_with_defaults, seed_default_accounts,
};
pub use crate::merchant_rules::{
    delete_merchant_rule, match_merchant_rule, normalize_merchant_pattern, upsert_merchant_rule,
    MerchantRuleView,
};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalLineInput {
    pub id: Option<String>,
    /// Accepts either an explicit `accounts.id` or an account `code` (e.g. `"1000"`).
    pub account: String,
    #[serde(default)]
    pub debit_cents: i64,
    #[serde(default)]
    pub credit_cents: i64,
    #[serde(default)]
    pub tax_code: String,
    #[serde(default)]
    pub tax_rate_bps: i64,
    #[serde(default)]
    pub report_line_at_entry: String,
    pub contact_id: Option<String>,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalEntryInput {
    pub id: String,
    pub book_id: String,
    #[serde(default = "default_entry_kind")]
    pub entry_kind: String,
    pub date: String,
    #[serde(default = "default_posted")]
    pub status: String,
    #[serde(default)]
    pub memo: String,
    pub contact_id: Option<String>,
    pub source_module_id: Option<String>,
    pub source_doc_id: Option<String>,
    pub drive_file_id: Option<String>,
    pub source_proposal_id: Option<String>,
    #[serde(default = "default_empty_obj")]
    pub provenance_json: String,
    #[serde(default)]
    pub tax_cents: i64,
    pub lines: Vec<JournalLineInput>,
}

fn default_entry_kind() -> String {
    "journal".to_string()
}

fn default_posted() -> String {
    "posted".to_string()
}

fn default_empty_obj() -> String {
    "{}".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostedTransactionView {
    pub id: String,
    pub book_id: String,
    pub entry_kind: String,
    pub date: String,
    pub status: String,
    pub total_cents: i64,
    pub tax_cents: i64,
    pub op_id: Option<String>,
    pub lines: Vec<Value>,
}

pub struct AccountMeta {
    pub id: String,
    pub code: String,
    pub normal_side: String,
    pub report_line: String,
    pub itc_eligible: bool,
    pub meals_percent: i64,
}

pub fn resolve_account_meta(
    conn: &DbConn,
    book_id: &str,
    account_ref: &str,
) -> Result<AccountMeta, CoreError> {
    let mut rows = conn.query_json_rows(
        r#"SELECT id, code, normal_side, report_line, itc_eligible, meals_percent
           FROM accounts
           WHERE book_id = ? AND (id = ? OR code = ?)
           LIMIT 1"#,
        &[book_id.into(), account_ref.into(), account_ref.into()],
    )?;
    let Some(row) = rows.pop() else {
        return Err(CoreError::not_found(
            CODE_ACCOUNT_NOT_FOUND,
            format!("account '{account_ref}' does not exist in book '{book_id}'"),
        ));
    };
    Ok(AccountMeta {
        id: row.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        code: row.get("code").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        normal_side: row.get("normal_side").and_then(|v| v.as_str()).unwrap_or("debit").to_string(),
        report_line: row.get("report_line").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        itc_eligible: row.get("itc_eligible").and_then(|v| v.as_i64()).unwrap_or(1) != 0,
        meals_percent: row.get("meals_percent").and_then(|v| v.as_i64()).unwrap_or(100),
    })
}

pub fn recompute_account_balance(conn: &DbConn, account_id: &str) -> Result<i64, CoreError> {
    let mut acc_rows = conn.query_json_rows(
        "SELECT opening_balance_cents, normal_side FROM accounts WHERE id = ?",
        &[account_id.into()],
    )?;
    let Some(acc) = acc_rows.pop() else {
        return Err(CoreError::not_found(
            CODE_ACCOUNT_NOT_FOUND,
            format!("account '{account_id}' not found"),
        ));
    };
    let opening = acc.get("opening_balance_cents").and_then(|v| v.as_i64()).unwrap_or(0);
    let normal_side = acc.get("normal_side").and_then(|v| v.as_str()).unwrap_or("debit");

    let mut sum_rows = conn.query_json_rows(
        r#"SELECT COALESCE(SUM(tl.debit_cents), 0) AS debits,
                  COALESCE(SUM(tl.credit_cents), 0) AS credits
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           WHERE tl.account_id = ? AND t.status = 'posted'"#,
        &[account_id.into()],
    )?;
    let sums = sum_rows.pop().unwrap_or_default();
    let debits = sums.get("debits").and_then(|v| v.as_i64()).unwrap_or(0);
    let credits = sums.get("credits").and_then(|v| v.as_i64()).unwrap_or(0);
    let balance = if normal_side == "credit" {
        opening + credits - debits
    } else {
        opening + debits - credits
    };

    conn.execute(
        "UPDATE accounts SET balance_cents = ? WHERE id = ?",
        &[balance.into(), account_id.into()],
    )?;
    Ok(balance)
}

/// Validates and atomically writes a balanced double-entry journal entry, updates all
/// affected `accounts.balance_cents`, and optionally emits an `OpEnvelope` into `jm_oplog`.
pub fn post_journal_entry(
    conn: &DbConn,
    input: &JournalEntryInput,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<PostedTransactionView, CoreError> {
    if input.id.trim().is_empty() || input.book_id.trim().is_empty() {
        return Err(CoreError::invalid_input("transaction id and book_id are required"));
    }
    crate::period_close::enforce_period_not_locked(conn, &input.book_id, &input.date)?;
    let existing_tx = conn.query_json_rows(
        "SELECT date FROM transactions WHERE id = ? AND book_id = ?",
        &[input.id.as_str().into(), input.book_id.as_str().into()],
    )?;
    if let Some(row) = existing_tx.first() {
        if let Some(old_date) = row.get("date").and_then(|v| v.as_str()) {
            crate::period_close::enforce_period_not_locked(conn, &input.book_id, old_date)?;
        }
    }
    if !matches!(input.status.as_str(), "draft" | "posted" | "void") {
        return Err(CoreError::invalid_input(format!(
            "unsupported transaction status '{}'",
            input.status
        )));
    }
    if input.lines.len() < 2 {
        return Err(CoreError::new(
            CODE_UNBALANCED_JOURNAL_ENTRY,
            "double-entry journal requires at least 2 lines",
        ));
    }

    let mut sum_debit: i64 = 0;
    let mut sum_credit: i64 = 0;
    let mut resolved_lines = Vec::with_capacity(input.lines.len());
    let mut touched_accounts: HashSet<String> = HashSet::new();

    for (idx, line) in input.lines.iter().enumerate() {
        if line.debit_cents < 0 || line.credit_cents < 0 {
            return Err(CoreError::invalid_input(
                "line debit_cents and credit_cents must be non-negative",
            ));
        }
        if (line.debit_cents > 0 && line.credit_cents > 0)
            || (line.debit_cents == 0 && line.credit_cents == 0)
        {
            return Err(CoreError::new(
                CODE_UNBALANCED_JOURNAL_ENTRY,
                format!(
                    "journal line {} must carry strictly one positive side (debit={} credit={})",
                    idx + 1,
                    line.debit_cents,
                    line.credit_cents
                ),
            ));
        }
        let meta = resolve_account_meta(conn, &input.book_id, &line.account)?;
        sum_debit = sum_debit
            .checked_add(line.debit_cents)
            .ok_or_else(|| CoreError::invalid_input("debit_cents overflow"))?;
        sum_credit = sum_credit
            .checked_add(line.credit_cents)
            .ok_or_else(|| CoreError::invalid_input("credit_cents overflow"))?;
        touched_accounts.insert(meta.id.clone());
        let line_id = line
            .id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("{}:{}", input.id, idx + 1));
        let report_line = if line.report_line_at_entry.is_empty() {
            meta.report_line
        } else {
            line.report_line_at_entry.clone()
        };
        resolved_lines.push((line_id, idx as i64, meta.id, line, report_line));
    }

    if sum_debit != sum_credit {
        return Err(CoreError::with_recovery(
            CODE_UNBALANCED_JOURNAL_ENTRY,
            format!(
                "journal entry '{}' is out of balance: debits={} cents != credits={} cents",
                input.id, sum_debit, sum_credit
            ),
            "Ensure SUM(debit_cents) equals SUM(credit_cents) across all transaction_lines before posting.",
            None,
        ));
    }

    let prior_accounts = conn.query_json_rows(
        "SELECT DISTINCT account_id FROM transaction_lines WHERE transaction_id = ?",
        &[input.id.as_str().into()],
    )?;
    for row in prior_accounts {
        if let Some(aid) = row.get("account_id").and_then(|v| v.as_str()) {
            touched_accounts.insert(aid.to_string());
        }
    }

    conn.execute(
        r#"INSERT INTO transactions
           (id, book_id, entry_kind, date, status, memo, contact_id,
            source_module_id, source_doc_id, drive_file_id, source_proposal_id,
            provenance_json, total_cents, tax_cents, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             entry_kind = excluded.entry_kind,
             date = excluded.date,
             status = excluded.status,
             memo = excluded.memo,
             contact_id = excluded.contact_id,
             source_module_id = excluded.source_module_id,
             source_doc_id = excluded.source_doc_id,
             drive_file_id = excluded.drive_file_id,
             source_proposal_id = excluded.source_proposal_id,
             provenance_json = excluded.provenance_json,
             total_cents = excluded.total_cents,
             tax_cents = excluded.tax_cents,
             updated_at = excluded.updated_at"#,
        &[
            input.id.as_str().into(),
            input.book_id.as_str().into(),
            input.entry_kind.as_str().into(),
            input.date.as_str().into(),
            input.status.as_str().into(),
            input.memo.as_str().into(),
            input.contact_id.as_deref().into(),
            input.source_module_id.as_deref().into(),
            input.source_doc_id.as_deref().into(),
            input.drive_file_id.as_deref().into(),
            input.source_proposal_id.as_deref().into(),
            input.provenance_json.as_str().into(),
            sum_debit.into(),
            input.tax_cents.into(),
            now_iso.into(),
            now_iso.into(),
        ],
    )?;

    conn.execute(
        "DELETE FROM transaction_lines WHERE transaction_id = ?",
        &[input.id.as_str().into()],
    )?;

    for (line_id, line_no, account_id, line, report_line) in &resolved_lines {
        conn.execute(
            r#"INSERT INTO transaction_lines
               (id, transaction_id, line_no, account_id, debit_cents, credit_cents,
                tax_code, tax_rate_bps, report_line_at_entry, contact_id, description)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
            &[
                line_id.as_str().into(),
                input.id.as_str().into(),
                (*line_no).into(),
                account_id.as_str().into(),
                line.debit_cents.into(),
                line.credit_cents.into(),
                line.tax_code.as_str().into(),
                line.tax_rate_bps.into(),
                report_line.as_str().into(),
                line.contact_id.as_deref().into(),
                line.description.as_str().into(),
            ],
        )?;
    }

    for account_id in &touched_accounts {
        recompute_account_balance(conn, account_id)?;
    }

    let op_id = if record_oplog {
        Some(
            record_entity_mutation(
                conn,
                &input.book_id,
                "transaction",
                &input.id,
                "upsert",
                device_id,
                now_iso,
            )?
            .op_id,
        )
    } else {
        None
    };

    let stored_lines = conn
        .query_json_rows(
            "SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY line_no ASC",
            &[input.id.as_str().into()],
        )?
        .into_iter()
        .map(Value::Object)
        .collect();

    Ok(PostedTransactionView {
        id: input.id.clone(),
        book_id: input.book_id.clone(),
        entry_kind: input.entry_kind.clone(),
        date: input.date.clone(),
        status: input.status.clone(),
        total_cents: sum_debit,
        tax_cents: input.tax_cents,
        op_id,
        lines: stored_lines,
    })
}

pub fn void_journal_entry(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<(), CoreError> {
    let existing = conn.query_json_rows(
        "SELECT date FROM transactions WHERE id = ? AND book_id = ?",
        &[tx_id.into(), book_id.into()],
    )?;
    let Some(row) = existing.first() else {
        return Err(CoreError::not_found(
            CODE_TRANSACTION_NOT_FOUND,
            format!("transaction '{tx_id}' not found in book '{book_id}'"),
        ));
    };
    if let Some(tx_date) = row.get("date").and_then(|v| v.as_str()) {
        crate::period_close::enforce_period_not_locked(conn, book_id, tx_date)?;
    }

    let changed = conn.execute(
        "UPDATE transactions SET status = 'void', updated_at = ? WHERE id = ? AND book_id = ?",
        &[now_iso.into(), tx_id.into(), book_id.into()],
    )?;
    if changed == 0 {
        return Err(CoreError::not_found(
            CODE_TRANSACTION_NOT_FOUND,
            format!("transaction '{tx_id}' not found in book '{book_id}'"),
        ));
    }
    let acc_rows = conn.query_json_rows(
        "SELECT DISTINCT account_id FROM transaction_lines WHERE transaction_id = ?",
        &[tx_id.into()],
    )?;
    for row in acc_rows {
        if let Some(aid) = row.get("account_id").and_then(|v| v.as_str()) {
            recompute_account_balance(conn, aid)?;
        }
    }
    if record_oplog {
        record_entity_mutation(conn, book_id, "transaction", tx_id, "upsert", device_id, now_iso)?;
    }
    Ok(())
}

/// Combined sales-tax rate for previews. Posting splits the components (see
/// `sales_tax`); an unknown CA province is an explicit error here too, so the
/// preview, the posting layer and `calculate_sales_tax` agree instead of
/// silently falling back to Ontario 13% in one place and 0 in another.
pub fn default_sales_tax_rate_for_book(conn: &DbConn, book_id: &str) -> Result<(bool, f64), CoreError> {
    let book_tax = sales_tax_for_book(conn, book_id)?;
    Ok((book_tax.tax_registered, book_tax.combined_rate()))
}

#[allow(clippy::too_many_arguments)]
pub fn build_expense_journal_input(
    conn: &DbConn,
    tx_id: &str,
    book_id: &str,
    date: &str,
    amount_cents: i64,
    amount_is_gross: bool,
    tax_rate_override: Option<f64>,
    expense_account: &str,
    payment_account: &str,
    contact_id: Option<String>,
    memo: &str,
    drive_file_id: Option<String>,
    source_proposal_id: Option<String>,
    provenance_json: String,
) -> Result<JournalEntryInput, CoreError> {
    build_expense_journal_with_tax(
        conn,
        tx_id,
        book_id,
        date,
        amount_cents,
        amount_is_gross,
        tax_rate_override,
        None,
        expense_account,
        payment_account,
        contact_id,
        memo,
        drive_file_id,
        source_proposal_id,
        provenance_json,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_expense_journal_with_tax(
    conn: &DbConn,
    tx_id: &str,
    book_id: &str,
    date: &str,
    amount_cents: i64,
    amount_is_gross: bool,
    tax_rate_override: Option<f64>,
    explicit_tax_cents: Option<i64>,
    expense_account: &str,
    payment_account: &str,
    contact_id: Option<String>,
    memo: &str,
    drive_file_id: Option<String>,
    source_proposal_id: Option<String>,
    provenance_json: String,
) -> Result<JournalEntryInput, CoreError> {
    if amount_cents <= 0 {
        return Err(CoreError::invalid_input("amount_cents must be positive"));
    }
    let book_tax = sales_tax_for_book(conn, book_id)?;
    let rate = tax_rate_override.unwrap_or_else(|| book_tax.combined_rate()).max(0.0);
    let exp_meta = resolve_account_meta(conn, book_id, expense_account)?;

    let raw_tax = if let Some(tc) = explicit_tax_cents {
        if tc < 0 || (amount_is_gross && tc > amount_cents) {
            return Err(CoreError::invalid_input("explicit tax_cents out of valid range"));
        }
        Cents(tc)
    } else if amount_is_gross {
        tax_from_included_cents(Cents(amount_cents), rate)
    } else {
        tax_from_excluded_cents(Cents(amount_cents), rate)
    };
    let net_cents = if amount_is_gross {
        amount_cents - raw_tax.0
    } else {
        amount_cents
    };
    let gross_cents = net_cents + raw_tax.0;
    let bps = if explicit_tax_cents.is_some() && net_cents > 0 {
        ((raw_tax.0 as f64 / net_cents as f64) * 10_000.0).round() as i64
    } else {
        (rate * 10_000.0).round() as i64
    };

    // Split the combined tax into GST/HST/PST/QST components: ITC only for
    // GST/HST, QST to ITR, PST (and the non-recoverable meals half) to cost.
    let components = if book_tax.components.is_empty() && raw_tax.0 > 0 {
        vec![TaxComponentSpec2 { tax_type: "SALES_TAX".to_string(), rate }]
    } else {
        book_tax.components.clone()
    };
    let effective_rate = if explicit_tax_cents.is_some() && net_cents > 0 {
        raw_tax.0 as f64 / net_cents as f64
    } else {
        rate
    };
    let allocated: Vec<_> = components
        .iter()
        .cloned()
        .zip(allocate_tax_cents_for_rate(raw_tax.0, &components, effective_rate))
        .collect();
    let split = expense_tax_lines(
        conn,
        book_id,
        &book_tax,
        &allocated,
        exp_meta.itc_eligible,
        exp_meta.meals_percent,
        memo,
        &contact_id,
        bps,
    )?;

    let mut lines = vec![JournalLineInput {
        id: None,
        account: exp_meta.id,
        debit_cents: net_cents + split.cost_tax_cents,
        credit_cents: 0,
        tax_code: if raw_tax.0 > 0 { "TAX".into() } else { String::new() },
        tax_rate_bps: bps,
        report_line_at_entry: exp_meta.report_line,
        contact_id: contact_id.clone(),
        description: memo.to_string(),
    }];
    lines.extend(split.lines);
    lines.push(JournalLineInput {
        id: None,
        account: payment_account.to_string(),
        debit_cents: 0,
        credit_cents: gross_cents,
        tax_code: String::new(),
        tax_rate_bps: 0,
        report_line_at_entry: String::new(),
        contact_id: contact_id.clone(),
        description: memo.to_string(),
    });

    Ok(JournalEntryInput {
        id: tx_id.to_string(),
        book_id: book_id.to_string(),
        entry_kind: "expense".to_string(),
        date: date.to_string(),
        status: "posted".to_string(),
        memo: memo.to_string(),
        contact_id,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id,
        source_proposal_id,
        provenance_json: stamp_sales_tax_split(&provenance_json, &book_tax.region, split.components_json),
        tax_cents: raw_tax.0,
        lines,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn build_income_journal_input(
    conn: &DbConn,
    tx_id: &str,
    book_id: &str,
    date: &str,
    amount_cents: i64,
    amount_is_gross: bool,
    tax_rate_override: Option<f64>,
    revenue_account: &str,
    deposit_account: &str,
    contact_id: Option<String>,
    memo: &str,
    drive_file_id: Option<String>,
    source_proposal_id: Option<String>,
    provenance_json: String,
) -> Result<JournalEntryInput, CoreError> {
    build_income_journal_with_tax(
        conn,
        tx_id,
        book_id,
        date,
        amount_cents,
        amount_is_gross,
        tax_rate_override,
        None,
        revenue_account,
        deposit_account,
        contact_id,
        memo,
        drive_file_id,
        source_proposal_id,
        provenance_json,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_income_journal_with_tax(
    conn: &DbConn,
    tx_id: &str,
    book_id: &str,
    date: &str,
    amount_cents: i64,
    amount_is_gross: bool,
    tax_rate_override: Option<f64>,
    explicit_tax_cents: Option<i64>,
    revenue_account: &str,
    deposit_account: &str,
    contact_id: Option<String>,
    memo: &str,
    drive_file_id: Option<String>,
    source_proposal_id: Option<String>,
    provenance_json: String,
) -> Result<JournalEntryInput, CoreError> {
    if amount_cents <= 0 {
        return Err(CoreError::invalid_input("amount_cents must be positive"));
    }
    let book_tax = sales_tax_for_book(conn, book_id)?;
    let rate = tax_rate_override
        .unwrap_or(if book_tax.tax_registered { book_tax.combined_rate() } else { 0.0 })
        .max(0.0);
    let rev_meta = resolve_account_meta(conn, book_id, revenue_account)?;

    let raw_tax = if let Some(tc) = explicit_tax_cents {
        if tc < 0 || (amount_is_gross && tc > amount_cents) {
            return Err(CoreError::invalid_input("explicit tax_cents out of valid range"));
        }
        Cents(tc)
    } else if amount_is_gross {
        tax_from_included_cents(Cents(amount_cents), rate)
    } else {
        tax_from_excluded_cents(Cents(amount_cents), rate)
    };
    let net_cents = if amount_is_gross {
        amount_cents - raw_tax.0
    } else {
        amount_cents
    };
    let gross_cents = net_cents + raw_tax.0;
    let bps = if explicit_tax_cents.is_some() && net_cents > 0 {
        ((raw_tax.0 as f64 / net_cents as f64) * 10_000.0).round() as i64
    } else {
        (rate * 10_000.0).round() as i64
    };

    // Collected tax splits by component: GST/HST to 2200, QST to 2210, PST to
    // 2220, so each return (GST/HST, QST, PST) reads only its own account.
    let components = if book_tax.components.is_empty() && raw_tax.0 > 0 {
        vec![TaxComponentSpec2 { tax_type: "SALES_TAX".to_string(), rate }]
    } else {
        book_tax.components.clone()
    };
    let effective_rate = if explicit_tax_cents.is_some() && net_cents > 0 {
        raw_tax.0 as f64 / net_cents as f64
    } else {
        rate
    };
    let allocated: Vec<_> = components
        .iter()
        .cloned()
        .zip(allocate_tax_cents_for_rate(raw_tax.0, &components, effective_rate))
        .collect();
    let (tax_lines, components_json) =
        income_tax_lines(conn, book_id, &allocated, memo, &contact_id, bps)?;

    let mut lines = vec![
        JournalLineInput {
            id: None,
            account: deposit_account.to_string(),
            debit_cents: gross_cents,
            credit_cents: 0,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: String::new(),
            contact_id: contact_id.clone(),
            description: memo.to_string(),
        },
        JournalLineInput {
            id: None,
            account: rev_meta.id,
            debit_cents: 0,
            credit_cents: net_cents,
            tax_code: if raw_tax.0 > 0 { "TAX".into() } else { String::new() },
            tax_rate_bps: bps,
            report_line_at_entry: rev_meta.report_line,
            contact_id: contact_id.clone(),
            description: memo.to_string(),
        },
    ];
    lines.extend(tax_lines);

    Ok(JournalEntryInput {
        id: tx_id.to_string(),
        book_id: book_id.to_string(),
        entry_kind: "income".to_string(),
        date: date.to_string(),
        status: "posted".to_string(),
        memo: memo.to_string(),
        contact_id,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id,
        source_proposal_id,
        provenance_json: stamp_sales_tax_split(&provenance_json, &book_tax.region, components_json),
        tax_cents: raw_tax.0,
        lines,
    })
}
