//! 用途：第一刀 CFO 核心引擎——「真正能放心花的钱（Safe-to-Spend）」与实时所得税/自雇税预备金（Tax Vault）。
//! Deterministic Safe-to-Spend & Real-Time Income/Self-Employment Tax Reserve Engine.
//!
//! All monetary balances and reserves remain strictly in integer `Cents(i64)`.
//! Statutory progressive brackets, basic personal amounts, CPP/QPP caps, and IRS FICA / Pub 15-T
//! tables are read directly from `active_taxpack()`.

#[path = "tax_vault_rates.rs"]
mod rates;

use self::rates::estimate_income_and_se_taxes;
use crate::errors::CoreError;
use crate::sqlite::DbConn;
use crate::tax_calendar::filing_period;
use crate::taxpack::active_taxpack;
use crate::tools::common::{book_profile, parse_ymd, row_i64, row_str, BookProfile};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaxVaultLine {
    pub key: String,
    pub label_zh: String,
    pub label_en: String,
    pub amount_cents: i64,
    pub color_role: String,
    pub note_zh: String,
    pub note_en: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeToSpendReport {
    pub book_id: String,
    pub as_of_date: String,
    pub country: String,
    pub region: String,
    pub currency: String,
    pub legal_form: String,
    pub taxpack_version: String,
    pub estimated_mode: String,

    pub cash_cents: i64,
    pub credit_card_owing_cents: i64,
    pub accounts_payable_cents: i64,
    pub sales_tax_payable_cents: i64,
    pub tax_recoverable_cents: i64,

    pub sales_tax_reserve_cents: i64,
    pub payroll_tax_reserve_cents: i64,
    pub estimated_income_tax_reserve_cents: i64,
    pub estimated_federal_income_tax_cents: i64,
    pub estimated_provincial_or_state_income_tax_cents: i64,
    pub estimated_self_employment_tax_cents: i64,
    pub total_tax_reserve_cents: i64,
    pub total_reserved_with_card_cents: i64,
    pub safe_to_spend_cents: i64,

    pub ytd_start_date: String,
    pub ytd_revenue_cents: i64,
    pub ytd_gross_expense_cents: i64,
    pub ytd_non_deductible_expense_cents: i64,
    pub ytd_meals_disallowed_cents: i64,
    pub ytd_deductible_expense_cents: i64,
    pub ytd_taxable_profit_cents: i64,

    pub quarterly_installment_required: bool,
    pub installment_threshold_cents: Option<i64>,
    pub installment_dates: Vec<String>,
    pub next_tax_deadline_date: Option<String>,
    pub next_tax_deadline_label_zh: String,
    pub next_tax_deadline_label_en: String,
    pub installment_reminder_zh: Option<String>,
    pub installment_reminder_en: Option<String>,
    pub sales_tax_filing_due_date: Option<String>,

    pub breakdown: Vec<TaxVaultLine>,
    pub headline_zh: String,
    pub headline_en: String,
    pub assumptions_zh: String,
    pub assumptions_en: String,
}

#[derive(Debug, Default)]
struct YtdProfitTotals {
    revenue_cents: i64,
    gross_expense_cents: i64,
    non_deductible_expense_cents: i64,
    meals_disallowed_cents: i64,
    deductible_expense_cents: i64,
    taxable_profit_cents: i64,
}

/// Computes deterministic Safe-to-Spend cash and real-time income/self-employment tax vault
/// reserves for `book_id` as of `as_of_date` (`YYYY-MM-DD`).
pub fn compute_safe_to_spend(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
) -> Result<SafeToSpendReport, CoreError> {
    let (year, _, _) = parse_ymd(as_of_date).ok_or_else(|| {
        CoreError::invalid_input(format!("as_of_date must be YYYY-MM-DD, got '{as_of_date}'"))
    })?;
    let book = book_profile(conn, book_id)?;
    let pack = active_taxpack();

    let (cash_cents, credit_card_owing_cents, code_balances) =
        load_liquidity_and_liability_balances(conn, book_id)?;

    let sales_tax_payable_cents = code_balances.get("2200").copied().unwrap_or(0);
    let tax_recoverable_cents = code_balances.get("1200").copied().unwrap_or(0);
    // QST (2210 payable / 1210 ITR) and PST (2220) are separate filings but
    // the cash still has to be set aside.
    let qst_net_cents = code_balances.get("2210").copied().unwrap_or(0)
        - code_balances.get("1210").copied().unwrap_or(0);
    let pst_payable_cents = code_balances.get("2220").copied().unwrap_or(0);
    let sales_tax_reserve_cents = (sales_tax_payable_cents - tax_recoverable_cents).max(0)
        + qst_net_cents.max(0)
        + pst_payable_cents.max(0);
    let payroll_tax_reserve_cents = code_balances.get("2300").copied().unwrap_or(0).max(0);
    let accounts_payable_cents = code_balances.get("2100").copied().unwrap_or(0).max(0);

    let ytd_start_date = format!("{year:04}-01-01");
    let ytd = compute_ytd_taxable_profit(conn, book_id, &ytd_start_date, as_of_date)?;

    let tax_est = estimate_income_and_se_taxes(&book, year, as_of_date, ytd.taxable_profit_cents, &pack)?;

    let total_tax_reserve_cents = sales_tax_reserve_cents
        + payroll_tax_reserve_cents
        + tax_est.income_tax_reserve_cents
        + tax_est.self_employment_tax_cents;
    let total_reserved_with_card_cents = credit_card_owing_cents + total_tax_reserve_cents;
    let safe_to_spend_cents = cash_cents - total_reserved_with_card_cents;

    let sales_tax_filing_due_date = if book.tax_registered || sales_tax_reserve_cents > 0 {
        Some(
            filing_period(
                &book.tax_reporting_period,
                book.fiscal_year_end_month,
                &book.legal_form,
                as_of_date,
                0,
            )
            .due,
        )
    } else {
        None
    };

    let breakdown = build_breakdown_lines(
        credit_card_owing_cents,
        sales_tax_reserve_cents,
        payroll_tax_reserve_cents,
        tax_est.income_tax_reserve_cents,
        tax_est.self_employment_tax_cents,
        &book,
    );

    let (headline_zh, headline_en) = format_headlines(
        cash_cents,
        total_reserved_with_card_cents,
        safe_to_spend_cents,
        &book.currency,
    );

    Ok(SafeToSpendReport {
        book_id: book.id,
        as_of_date: as_of_date.to_string(),
        country: book.country,
        region: book.region,
        currency: book.currency,
        legal_form: book.legal_form,
        taxpack_version: format!("{}@{}", pack.pack_id, pack.version),
        estimated_mode: tax_est.estimated_mode,
        cash_cents,
        credit_card_owing_cents,
        accounts_payable_cents,
        sales_tax_payable_cents,
        tax_recoverable_cents,
        sales_tax_reserve_cents,
        payroll_tax_reserve_cents,
        estimated_income_tax_reserve_cents: tax_est.income_tax_reserve_cents,
        estimated_federal_income_tax_cents: tax_est.federal_income_tax_cents,
        estimated_provincial_or_state_income_tax_cents: tax_est
            .provincial_or_state_income_tax_cents,
        estimated_self_employment_tax_cents: tax_est.self_employment_tax_cents,
        total_tax_reserve_cents,
        total_reserved_with_card_cents,
        safe_to_spend_cents,
        ytd_start_date,
        ytd_revenue_cents: ytd.revenue_cents,
        ytd_gross_expense_cents: ytd.gross_expense_cents,
        ytd_non_deductible_expense_cents: ytd.non_deductible_expense_cents,
        ytd_meals_disallowed_cents: ytd.meals_disallowed_cents,
        ytd_deductible_expense_cents: ytd.deductible_expense_cents,
        ytd_taxable_profit_cents: ytd.taxable_profit_cents,
        quarterly_installment_required: tax_est.quarterly_installment_required,
        installment_threshold_cents: tax_est.installment_threshold_cents,
        installment_dates: tax_est.installment_dates,
        next_tax_deadline_date: tax_est.next_tax_deadline_date,
        next_tax_deadline_label_zh: tax_est.next_tax_deadline_label_zh,
        next_tax_deadline_label_en: tax_est.next_tax_deadline_label_en,
        installment_reminder_zh: tax_est.installment_reminder_zh,
        installment_reminder_en: tax_est.installment_reminder_en,
        sales_tax_filing_due_date,
        breakdown,
        headline_zh,
        headline_en,
        assumptions_zh: tax_est.assumptions_zh,
        assumptions_en: tax_est.assumptions_en,
    })
}

fn load_liquidity_and_liability_balances(
    conn: &DbConn,
    book_id: &str,
) -> Result<(i64, i64, HashMap<String, i64>), CoreError> {
    let cash_cents = conn
        .query_i64(
            r#"SELECT COALESCE(SUM(balance_cents), 0) FROM accounts
               WHERE book_id = ? AND archived = 0 AND kind = 'asset'
                 AND (sub_kind IN ('bank', 'cash') OR code = '1000')"#,
            &[book_id.into()],
        )?
        .unwrap_or(0);

    let card_raw = conn
        .query_i64(
            r#"SELECT COALESCE(SUM(balance_cents), 0) FROM accounts
               WHERE book_id = ? AND archived = 0 AND kind = 'liability'
                 AND (sub_kind = 'credit_card' OR code = '2000')"#,
            &[book_id.into()],
        )?
        .unwrap_or(0);

    let code_rows = conn.query_json_rows(
        r#"SELECT code, COALESCE(SUM(balance_cents), 0) AS bal
           FROM accounts
           WHERE book_id = ? AND archived = 0 AND code IN ('1200', '2100', '2200', '2300')
           GROUP BY code"#,
        &[book_id.into()],
    )?;
    let mut balances = HashMap::with_capacity(code_rows.len());
    for r in code_rows {
        balances.insert(row_str(&r, "code"), row_i64(&r, "bal"));
    }

    Ok((cash_cents, card_raw.max(0), balances))
}

fn apply_percent_cents(cents: i64, pct: i64) -> i64 {
    let clamped = pct.clamp(0, 100);
    if clamped == 100 {
        return cents;
    }
    if clamped == 0 || cents == 0 {
        return 0;
    }
    let num = (cents as i128) * (clamped as i128);
    if num >= 0 {
        ((num + 50) / 100) as i64
    } else {
        -((-num + 50) / 100) as i64
    }
}

fn compute_ytd_taxable_profit(
    conn: &DbConn,
    book_id: &str,
    ytd_start: &str,
    as_of_date: &str,
) -> Result<YtdProfitTotals, CoreError> {
    let revenue_cents = conn
        .query_i64(
            r#"SELECT COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0)
               FROM transaction_lines tl
               INNER JOIN transactions t ON t.id = tl.transaction_id
               INNER JOIN accounts a ON a.id = tl.account_id
               WHERE t.book_id = ? AND t.status = 'posted'
                 AND t.date >= ? AND t.date <= ?
                 AND a.kind = 'revenue' AND a.sub_kind != 'non_operating'"#,
            &[book_id.into(), ytd_start.into(), as_of_date.into()],
        )?
        .unwrap_or(0);

    let exp_rows = conn.query_json_rows(
        r#"SELECT a.deductible AS deductible,
                  a.meals_percent AS meals_percent,
                  COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0) AS net_cents
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted'
             AND t.date >= ? AND t.date <= ?
             AND a.kind = 'expense' AND a.sub_kind != 'non_operating'
           GROUP BY a.id, a.deductible, a.meals_percent"#,
        &[book_id.into(), ytd_start.into(), as_of_date.into()],
    )?;

    let unposted_mileage_cents = conn
        .query_i64(
            r#"SELECT COALESCE(SUM(d.total_cents), 0)
               FROM jm_module_docs d
               WHERE d.book_id = ?
                 AND d.module_id = 'mod-mileage'
                 AND d.doc_type = 'mileage_claim'
                 AND d.status NOT IN ('void', 'draft')
                 AND d.doc_date >= ? AND d.doc_date <= ?
                 AND (
                   d.posted_transaction_id IS NULL
                   OR d.posted_transaction_id = ''
                   OR NOT EXISTS (
                     SELECT 1 FROM transactions t
                     WHERE t.id = d.posted_transaction_id AND t.status = 'posted'
                   )
                 )"#,
            &[book_id.into(), ytd_start.into(), as_of_date.into()],
        )?
        .unwrap_or(0);

    let mut totals = YtdProfitTotals {
        revenue_cents,
        ..Default::default()
    };

    for r in exp_rows {
        let net = row_i64(&r, "net_cents");
        let deductible = row_i64(&r, "deductible") != 0;
        let meals_pct = row_i64(&r, "meals_percent");
        totals.gross_expense_cents += net;
        if !deductible {
            totals.non_deductible_expense_cents += net;
        } else {
            let ded = apply_percent_cents(net, meals_pct);
            totals.deductible_expense_cents += ded;
            totals.meals_disallowed_cents += net - ded;
        }
    }
    if unposted_mileage_cents != 0 {
        totals.gross_expense_cents += unposted_mileage_cents;
        totals.deductible_expense_cents += unposted_mileage_cents;
    }
    totals.taxable_profit_cents = totals.revenue_cents - totals.deductible_expense_cents;
    Ok(totals)
}

fn build_breakdown_lines(
    credit_card_owing_cents: i64,
    sales_tax_reserve_cents: i64,
    payroll_tax_reserve_cents: i64,
    income_tax_reserve_cents: i64,
    self_employment_tax_cents: i64,
    book: &BookProfile,
) -> Vec<TaxVaultLine> {
    let se_label_zh = if book.country.eq_ignore_ascii_case("CA") {
        "自雇 CPP/QPP 预备金"
    } else {
        "自雇税（SE Tax）预备金"
    };
    let se_label_en = if book.country.eq_ignore_ascii_case("CA") {
        "Self-Employed CPP/QPP Reserve"
    } else {
        "Self-Employment Tax Reserve"
    };

    vec![
        TaxVaultLine {
            key: "credit_card_owing".to_string(),
            label_zh: "信用卡未还欠款".to_string(),
            label_en: "Credit Card Owing".to_string(),
            amount_cents: credit_card_owing_cents,
            color_role: "expense_red".to_string(),
            note_zh: "已刷未还的信用卡负债，需从现金池扣除。".to_string(),
            note_en: "Unpaid credit card balances deducted from available cash.".to_string(),
        },
        TaxVaultLine {
            key: "sales_tax_reserve".to_string(),
            label_zh: "应交销售税净额（GST/HST/VAT）".to_string(),
            label_en: "Net Sales Tax Reserve".to_string(),
            amount_cents: sales_tax_reserve_cents,
            color_role: "tax_blue".to_string(),
            note_zh: "代收销售税（2200）扣除进项税额（1200）后的净预留。".to_string(),
            note_en: "Collected sales tax (2200) minus recoverable input tax credits (1200)."
                .to_string(),
        },
        TaxVaultLine {
            key: "payroll_tax_reserve".to_string(),
            label_zh: "应交发薪代扣负债".to_string(),
            label_en: "Payroll Liabilities Reserve".to_string(),
            amount_cents: payroll_tax_reserve_cents,
            color_role: "tax_blue".to_string(),
            note_zh: "尚未汇缴税局的发薪代扣代缴余额（2300）。".to_string(),
            note_en: "Unremitted payroll source deductions and employer contributions (2300)."
                .to_string(),
        },
        TaxVaultLine {
            key: "income_tax_reserve".to_string(),
            label_zh: "实时预估所得税预备金".to_string(),
            label_en: "Estimated Income Tax Reserve".to_string(),
            amount_cents: income_tax_reserve_cents,
            color_role: "tax_blue".to_string(),
            note_zh: "按本年截至当前应税利润（含餐饮抵扣折算）实时预估。".to_string(),
            note_en: "Real-time estimate from YTD taxable profit (with meals deduction limits)."
                .to_string(),
        },
        TaxVaultLine {
            key: "self_employment_tax_reserve".to_string(),
            label_zh: se_label_zh.to_string(),
            label_en: se_label_en.to_string(),
            amount_cents: self_employment_tax_cents,
            color_role: "tax_blue".to_string(),
            note_zh: "独资企业主自雇养老/社保预备金。".to_string(),
            note_en: "Sole proprietor self-employment pension / FICA reserve.".to_string(),
        },
    ]
}

fn currency_symbol(currency: &str) -> &str {
    match currency.trim().to_ascii_uppercase().as_str() {
        "" | "CAD" | "USD" | "AUD" | "NZD" | "SGD" | "HKD" => "$",
        "EUR" => "€",
        "GBP" => "£",
        "CNY" | "RMB" | "JPY" => "¥",
        _ => "$",
    }
}

fn format_money_commas(cents: i64, currency: &str) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let abs = cents.unsigned_abs();
    let whole_str = (abs / 100).to_string();
    let frac = abs % 100;
    let mut with_commas = String::with_capacity(whole_str.len() + whole_str.len() / 3);
    for (i, ch) in whole_str.chars().rev().enumerate() {
        if i > 0 && i % 3 == 0 {
            with_commas.push(',');
        }
        with_commas.push(ch);
    }
    let formatted_whole: String = with_commas.chars().rev().collect();
    let sym = currency_symbol(currency);
    format!("{sign}{sym}{formatted_whole}.{frac:02}")
}

fn format_headlines(
    cash_cents: i64,
    reserved_cents: i64,
    safe_to_spend_cents: i64,
    currency: &str,
) -> (String, String) {
    let cash_str = format_money_commas(cash_cents, currency);
    let reserved_str = format_money_commas(reserved_cents, currency);
    let safe_str = format_money_commas(safe_to_spend_cents, currency);

    if safe_to_spend_cents >= 0 {
        (
            format!("账上有 {cash_str}，扣掉该留给税局和信用卡的 {reserved_str}，真正能放心花的是 {safe_str}"),
            format!("You have {cash_str} in cash; after reserving {reserved_str} for taxes and credit cards, {safe_str} is safe to spend."),
        )
    } else {
        let shortfall_str = format_money_commas(safe_to_spend_cents.saturating_abs(), currency);
        (
            format!("账上有 {cash_str}，但税局预备金和信用卡欠款合计 {reserved_str}，当前资金缺口 {shortfall_str}（可自由支配 {safe_str}）"),
            format!("You have {cash_str} in cash, but taxes and credit cards require {reserved_str}, leaving a {shortfall_str} shortfall (safe to spend: {safe_str})."),
        )
    }
}
