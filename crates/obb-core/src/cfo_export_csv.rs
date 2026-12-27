//! 用途：CPA 导出包试算平衡表、总账 CSV 与各国税表（Schedule C / T2125 / GIFI / GST-HST）生成。

use super::{CpaExportFile, TrialBalanceSummary};
use crate::errors::CoreError;
use crate::money::Cents;
use crate::sqlite::DbConn;
use crate::tax_engine::{
    build_gifi_summary, build_gst_hst_summary, build_schedule_c_summary, build_t2125_summary,
    format_gifi_csv, format_gst_hst_csv, format_schedule_c_csv, format_t2125_csv,
    ExpenseReportRow, GstHstSummary, IncomeReportRow, LineSummary, ScheduleCRow,
};
use crate::taxpack::TaxPack;
use crate::tools::common::{days_in_month, parse_ymd, row_i64, row_str, BookProfile};
use std::collections::{BTreeMap, HashSet};

pub(super) fn validate_as_of_date(as_of_date: &str) -> Result<(), CoreError> {
    if parse_ymd(as_of_date).is_none() {
        return Err(CoreError::invalid_input(format!(
            "as_of_date must be YYYY-MM-DD, got '{as_of_date}'"
        )));
    }
    Ok(())
}

pub(super) fn validate_year(year: i32) -> Result<String, CoreError> {
    if !(1900..=2100).contains(&year) {
        return Err(CoreError::invalid_input(format!(
            "year must be between 1900 and 2100, got {year}"
        )));
    }
    Ok(format!("{year:04}"))
}

/// Computes deterministic `(start_date, end_date)` bounds for `fiscal_year` given `end_month` (`1..=12`),
/// matching `05JoshMoney` `BusinessSettings.fiscalYearBounds` (e.g. `end_month=10, fiscal_year=2026`
/// -> `("2025-11-01", "2026-10-31")`; leap-year `end_month=2, fiscal_year=2024` -> `("2023-03-01", "2024-02-29")`).
pub fn fiscal_year_bounds(end_month: u32, fiscal_year: i32) -> (String, String) {
    let fy_end = if (1..=12).contains(&end_month) {
        end_month
    } else {
        12
    };
    if fy_end == 12 {
        (
            format!("{fiscal_year:04}-01-01"),
            format!("{fiscal_year:04}-12-31"),
        )
    } else {
        let start_year = fiscal_year - 1;
        let start_month = fy_end + 1;
        let end_day = days_in_month(fiscal_year as i64, fy_end);
        (
            format!("{start_year:04}-{start_month:02}-01"),
            format!("{fiscal_year:04}-{fy_end:02}-{end_day:02}"),
        )
    }
}

/// Resolves `(normalized_fy_end_month, (report_start, report_end), (gst_start, gst_end))`
/// aligned with `05JoshMoney/Tax/YearReports.swift`:
/// - Income-tax report period uses `fiscal_year_bounds` for `CA` `corporation`, calendar year otherwise;
/// - GST/HST report period uses `fiscal_year_bounds` for `CA` books, calendar year otherwise.
pub(super) fn report_and_gst_periods(
    book: &BookProfile,
    year: i32,
) -> (u32, (String, String), (String, String)) {
    let fy_end = if (1..=12).contains(&book.fiscal_year_end_month) {
        book.fiscal_year_end_month
    } else {
        12
    };
    let is_ca = book.country.eq_ignore_ascii_case("CA");
    let is_ca_corp = is_ca && book.legal_form.eq_ignore_ascii_case("corporation");
    let cal_bounds = (format!("{year:04}-01-01"), format!("{year:04}-12-31"));
    let fy_bounds = fiscal_year_bounds(fy_end, year);
    let report_period = if is_ca_corp {
        fy_bounds.clone()
    } else {
        cal_bounds.clone()
    };
    let gst_period = if is_ca { fy_bounds } else { cal_bounds };
    (fy_end, report_period, gst_period)
}

fn csv_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

fn drive_view_url(drive_file_id: &str) -> String {
    let trimmed = drive_file_id.trim();
    if !crate::drive_files::is_cloud_drive_id(trimmed) {
        String::new()
    } else {
        format!("https://drive.google.com/file/d/{trimmed}/view")
    }
}

fn meals_factor(meals_percent: Option<f64>) -> f64 {
    match meals_percent {
        Some(p) if p.is_finite() => (p / 100.0).clamp(0.0, 1.0),
        _ => 1.0,
    }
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

/// Sums unposted `mod-mileage` `mileage_claim` documents in `period_start..=period_end`
/// (such as historical JoshMoney trips imported as `status = 'archived'` without a GL transaction,
/// avoiding double-counting `issued` claims that already posted to `9281`).
fn unposted_mileage_cents_for_period(
    conn: &DbConn,
    book_id: &str,
    period_start: &str,
    period_end: &str,
) -> Result<i64, CoreError> {
    Ok(conn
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
            &[book_id.into(), period_start.into(), period_end.into()],
        )?
        .unwrap_or(0))
}

/// Maps CRA T2125/GIFI report line codes to IRS Schedule C lines when a US book
/// uses the default chart of accounts, while preserving native Schedule C lines.
fn map_to_schedule_c_line(raw_line: &str, pack: &TaxPack) -> Option<String> {
    let line = raw_line.trim();
    if line.is_empty() {
        return None;
    }
    if pack.reports.schedule_c_labels.contains_key(line) {
        return Some(line.to_string());
    }
    let mapped = match line {
        "8520" | "8521" => "8",  // Advertising
        "9281" => "9",           // Car and truck expenses
        "8871" => "10",          // Commissions and fees
        "9110" => "11",          // Contract labor
        "9936" => "13",          // Depreciation
        "8690" => "15",          // Insurance
        "8860" => "17",          // Legal and professional services
        "8810" => "18",          // Office expense
        "8910" => "21",          // Rent or lease
        "8960" => "22",          // Repairs and maintenance
        "8811" | "9130" => "24", // Supplies
        "8523" => "24b",         // Meals (50%)
        "8760" | "9180" => "25", // Taxes and licenses
        "9200" => "27",          // Travel
        "9220" => "30",          // Utilities
        "8590" | "8710" | "9060" | "9224" | "9270" | "9275" | "9945" => "32",
        _ => line,
    };
    Some(mapped.to_string())
}

pub(super) fn build_trial_balance(
    conn: &DbConn,
    book_id: &str,
    period_start: &str,
    period_end: &str,
) -> Result<(String, TrialBalanceSummary), CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT a.code,
                  a.name,
                  a.kind,
                  a.normal_side,
                  a.opening_balance_cents,
                  COALESCE((
                      SELECT SUM(tl.debit_cents)
                      FROM transaction_lines tl
                      INNER JOIN transactions t ON t.id = tl.transaction_id
                      WHERE tl.account_id = a.id AND t.status = 'posted'
                        AND t.date >= ? AND t.date <= ?
                  ), 0) AS year_debits,
                  COALESCE((
                      SELECT SUM(tl.credit_cents)
                      FROM transaction_lines tl
                      INNER JOIN transactions t ON t.id = tl.transaction_id
                      WHERE tl.account_id = a.id AND t.status = 'posted'
                        AND t.date >= ? AND t.date <= ?
                  ), 0) AS year_credits,
                  COALESCE((
                      SELECT SUM(tl.debit_cents)
                      FROM transaction_lines tl
                      INNER JOIN transactions t ON t.id = tl.transaction_id
                      WHERE tl.account_id = a.id AND t.status = 'posted' AND t.date <= ?
                  ), 0) AS cum_debits,
                  COALESCE((
                      SELECT SUM(tl.credit_cents)
                      FROM transaction_lines tl
                      INNER JOIN transactions t ON t.id = tl.transaction_id
                      WHERE tl.account_id = a.id AND t.status = 'posted' AND t.date <= ?
                  ), 0) AS cum_credits
           FROM accounts a
           WHERE a.book_id = ?
           ORDER BY a.code ASC"#,
        &[
            period_start.into(),
            period_end.into(),
            period_start.into(),
            period_end.into(),
            period_end.into(),
            period_end.into(),
            book_id.into(),
        ],
    )?;

    let unbalanced_transactions = conn
        .query_i64(
            r#"SELECT COUNT(*) FROM (
                 SELECT t.id
                 FROM transactions t
                 LEFT JOIN transaction_lines tl ON tl.transaction_id = t.id
                 WHERE t.book_id = ? AND t.status = 'posted'
                   AND t.date >= ? AND t.date <= ?
                 GROUP BY t.id
                 HAVING COALESCE(SUM(tl.debit_cents), 0) != COALESCE(SUM(tl.credit_cents), 0)
               )"#,
            &[book_id.into(), period_start.into(), period_end.into()],
        )?
        .unwrap_or(0) as usize;

    let mut total_debits_cents: i64 = 0;
    let mut total_credits_cents: i64 = 0;
    let mut account_count: usize = 0;
    let mut csv_lines = vec![
        "Account Code,Account Name,Kind,Normal Side,Debit Total,Credit Total,Ending Balance"
            .to_string(),
    ];

    for r in &rows {
        let code = row_str(r, "code");
        let name = row_str(r, "name");
        let kind = row_str(r, "kind");
        let normal_side = row_str(r, "normal_side");
        let opening = row_i64(r, "opening_balance_cents");
        let year_debits = row_i64(r, "year_debits");
        let year_credits = row_i64(r, "year_credits");
        let cum_debits = row_i64(r, "cum_debits");
        let cum_credits = row_i64(r, "cum_credits");

        let ending_balance = match kind.as_str() {
            "revenue" | "expense" => {
                if normal_side == "credit" {
                    year_credits - year_debits
                } else {
                    year_debits - year_credits
                }
            }
            _ => {
                if normal_side == "credit" {
                    opening + cum_credits - cum_debits
                } else {
                    opening + cum_debits - cum_credits
                }
            }
        };

        total_debits_cents += year_debits;
        total_credits_cents += year_credits;

        if year_debits != 0 || year_credits != 0 || ending_balance != 0 {
            account_count += 1;
            csv_lines.push(format!(
                "{},{},{},{},{},{},{}",
                csv_quote(&code),
                csv_quote(&name),
                csv_quote(&kind),
                csv_quote(&normal_side),
                Cents(year_debits).to_fixed2(),
                Cents(year_credits).to_fixed2(),
                Cents(ending_balance).to_fixed2(),
            ));
        }
    }

    let is_balanced = total_debits_cents == total_credits_cents && unbalanced_transactions == 0;
    csv_lines.push(format!(
        "TOTAL,{},,,{},{},{}",
        csv_quote("All Accounts"),
        Cents(total_debits_cents).to_fixed2(),
        Cents(total_credits_cents).to_fixed2(),
        csv_quote(if is_balanced { "BALANCED" } else { "OUT_OF_BALANCE" }),
    ));

    Ok((
        csv_lines.join("\n"),
        TrialBalanceSummary {
            is_balanced,
            total_debits_cents,
            total_credits_cents,
            unbalanced_transactions,
            account_count,
        },
    ))
}

pub(super) fn build_general_ledger_csv(
    conn: &DbConn,
    book_id: &str,
    period_start: &str,
    period_end: &str,
) -> Result<(String, usize, usize), CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT t.id AS tx_id,
                  t.date AS tx_date,
                  t.entry_kind AS entry_kind,
                  t.memo AS tx_memo,
                  t.tax_cents AS tx_tax_cents,
                  COALESCE(NULLIF(trim(t.drive_file_id), ''), NULLIF(trim(d.drive_file_id), ''), '') AS drive_file_id,
                  COALESCE(c.name, '') AS contact_name,
                  a.code AS account_code,
                  a.name AS account_name,
                  tl.debit_cents AS debit_cents,
                  tl.credit_cents AS credit_cents,
                  tl.tax_code AS tax_code,
                  tl.description AS line_description
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           LEFT JOIN contacts c ON c.id = COALESCE(tl.contact_id, t.contact_id)
           LEFT JOIN jm_module_docs d ON d.id = t.source_doc_id
           WHERE t.book_id = ? AND t.status = 'posted'
             AND t.date >= ? AND t.date <= ?
           ORDER BY t.date ASC, t.id ASC, tl.line_no ASC"#,
        &[book_id.into(), period_start.into(), period_end.into()],
    )?;

    let mut tx_ids = HashSet::new();
    let mut tx_with_drive = HashSet::new();
    let mut csv_lines = vec![
        "Date,Voucher No,Entry Kind,Contact,Memo,Account Code,Account Name,Line Description,Debit,Credit,Tax Code,Transaction Tax,Drive Receipt URL".to_string(),
    ];

    for r in &rows {
        let tx_id = row_str(r, "tx_id");
        let drive_id = row_str(r, "drive_file_id");
        tx_ids.insert(tx_id.clone());
        if crate::drive_files::is_cloud_drive_id(&drive_id) {
            tx_with_drive.insert(tx_id.clone());
        }
        let drive_url = drive_view_url(&drive_id);
        csv_lines.push(format!(
            "{},{},{},{},{},{},{},{},{},{},{},{},{}",
            csv_quote(&row_str(r, "tx_date")),
            csv_quote(&tx_id),
            csv_quote(&row_str(r, "entry_kind")),
            csv_quote(&row_str(r, "contact_name")),
            csv_quote(&row_str(r, "tx_memo")),
            csv_quote(&row_str(r, "account_code")),
            csv_quote(&row_str(r, "account_name")),
            csv_quote(&row_str(r, "line_description")),
            Cents(row_i64(r, "debit_cents")).to_fixed2(),
            Cents(row_i64(r, "credit_cents")).to_fixed2(),
            csv_quote(&row_str(r, "tax_code")),
            Cents(row_i64(r, "tx_tax_cents")).to_fixed2(),
            csv_quote(&drive_url),
        ));
    }

    Ok((csv_lines.join("\n"), tx_ids.len(), tx_with_drive.len()))
}

pub(super) fn revenue_for_period(
    conn: &DbConn,
    book_id: &str,
    period_start: &str,
    period_end: &str,
) -> Result<i64, CoreError> {
    Ok(conn
        .query_i64(
            r#"SELECT COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0)
               FROM transaction_lines tl
               INNER JOIN transactions t ON t.id = tl.transaction_id
               INNER JOIN accounts a ON a.id = tl.account_id
               WHERE t.book_id = ? AND t.status = 'posted'
                 AND t.date >= ? AND t.date <= ?
                 AND a.kind = 'revenue' AND a.sub_kind != 'non_operating'"#,
            &[book_id.into(), period_start.into(), period_end.into()],
        )?
        .unwrap_or(0))
}

pub(super) fn revenue_expense_for_period(
    conn: &DbConn,
    book_id: &str,
    period_start: &str,
    period_end: &str,
) -> Result<(i64, i64), CoreError> {
    let rev = revenue_for_period(conn, book_id, period_start, period_end)?;

    let exp_by_meals = conn.query_json_rows(
        r#"SELECT a.meals_percent AS meals_percent,
                  COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0) AS net_cents
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted'
             AND t.date >= ? AND t.date <= ?
             AND a.kind = 'expense' AND a.sub_kind != 'non_operating' AND a.deductible = 1
           GROUP BY a.meals_percent"#,
        &[book_id.into(), period_start.into(), period_end.into()],
    )?;

    let mut exp = 0i64;
    for r in exp_by_meals {
        let net = row_i64(&r, "net_cents");
        let meals_pct = row_i64(&r, "meals_percent");
        exp += apply_percent_cents(net, meals_pct);
    }
    exp += unposted_mileage_cents_for_period(conn, book_id, period_start, period_end)?;

    Ok((rev, exp))
}

/// Per-component sales-tax totals for a period. GST/HST collected (2200) and
/// ITCs (1200) feed lines 103/106; QST (2210/1210) and PST (2220) are filed
/// separately and never enter the GST/HST return. Legacy pre-split entries
/// are reported alongside so the figures can be restated before filing.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct SalesTaxTotals {
    pub gst_collected_cents: i64,
    pub itc_cents: i64,
    pub qst_collected_cents: i64,
    pub itr_cents: i64,
    pub pst_collected_cents: i64,
    pub legacy_combined_cents: i64,
    pub legacy_meals_itc_cents: i64,
}

pub(super) fn sales_tax_totals_for_period(
    conn: &DbConn,
    book_id: &str,
    gst_start: &str,
    gst_end: &str,
) -> Result<SalesTaxTotals, CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT a.code AS code,
                  COALESCE(SUM(tl.credit_cents), 0) AS cr,
                  COALESCE(SUM(tl.debit_cents), 0) AS dr
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted'
             AND t.date >= ? AND t.date <= ?
             AND a.code IN ('2200', '1200', '2210', '1210', '2220')
             AND COALESCE(json_extract(t.provenance_json, '$.bookKind'), '') NOT IN ('loan', 'equity')
             AND NOT (
               a.code = '2200'
               AND COALESCE(json_extract(t.provenance_json, '$.bookKind'), '') = 'asset'
             )
             AND NOT (
               EXISTS (
                 SELECT 1 FROM transaction_lines tl2
                 INNER JOIN accounts a2 ON a2.id = tl2.account_id
                 WHERE tl2.transaction_id = t.id AND a2.sub_kind = 'non_operating'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM transaction_lines tl3
                 INNER JOIN accounts a3 ON a3.id = tl3.account_id
                 WHERE tl3.transaction_id = t.id
                   AND (
                     (a3.kind IN ('revenue', 'expense') AND a3.sub_kind != 'non_operating')
                     OR a3.code = '1500'
                   )
               )
             )
           GROUP BY a.code"#,
        &[book_id.into(), gst_start.into(), gst_end.into()],
    )?;
    let mut totals = SalesTaxTotals::default();
    for r in rows {
        match row_str(&r, "code").as_str() {
            "2200" => totals.gst_collected_cents = row_i64(&r, "cr") - row_i64(&r, "dr"),
            "1200" => totals.itc_cents = row_i64(&r, "dr") - row_i64(&r, "cr"),
            "2210" => totals.qst_collected_cents = row_i64(&r, "cr") - row_i64(&r, "dr"),
            "1210" => totals.itr_cents = row_i64(&r, "dr") - row_i64(&r, "cr"),
            "2220" => totals.pst_collected_cents = row_i64(&r, "cr") - row_i64(&r, "dr"),
            _ => {}
        }
    }
    let legacy = crate::sales_tax::legacy_tax_totals(conn, book_id, gst_start, gst_end)?;
    totals.legacy_combined_cents = legacy.combined_cents;
    totals.legacy_meals_itc_cents = legacy.meals_itc_cents;
    Ok(totals)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_tax_report_files(
    conn: &DbConn,
    book: &BookProfile,
    year: i32,
    period_start: &str,
    period_end: &str,
    gst_start: &str,
    gst_end: &str,
    revenue_cents: i64,
    pack: &TaxPack,
) -> Result<(String, Vec<LineSummary>, Option<GstHstSummary>, Vec<CpaExportFile>), CoreError> {
    let raw_exp = conn.query_json_rows(
        r#"SELECT a.code AS category_id,
                  COALESCE(NULLIF(tl.report_line_at_entry, ''), a.report_line) AS line_code,
                  (tl.debit_cents - tl.credit_cents) AS net_cents,
                  a.meals_percent AS meals_percent
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted'
             AND t.date >= ? AND t.date <= ?
             AND a.kind = 'expense' AND a.sub_kind != 'non_operating' AND a.deductible = 1"#,
        &[
            book.id.as_str().into(),
            period_start.into(),
            period_end.into(),
        ],
    )?;

    let unposted_mileage_cents =
        unposted_mileage_cents_for_period(conn, &book.id, period_start, period_end)?;

    let mut exp_rows: Vec<ExpenseReportRow> = raw_exp
        .iter()
        .map(|r| ExpenseReportRow {
            category_id: row_str(r, "category_id"),
            t2125_line: {
                let l = row_str(r, "line_code");
                if l.is_empty() { None } else { Some(l) }
            },
            amount: Cents(row_i64(r, "net_cents")).to_dollars(),
            meals_percent: Some(row_i64(r, "meals_percent") as f64),
        })
        .collect();
    if unposted_mileage_cents != 0 {
        exp_rows.push(ExpenseReportRow {
            category_id: "9281".to_string(),
            t2125_line: Some("9281".to_string()),
            amount: Cents(unposted_mileage_cents).to_dollars(),
            meals_percent: Some(100.0),
        });
    }

    let mut files = Vec::new();
    let country = book.country.to_ascii_uppercase();
    let legal_form = book.legal_form.to_ascii_lowercase();

    let (form_name, lines, gst_hst) = if country == "US" {
        let sched_rows: Vec<ScheduleCRow> = exp_rows
            .iter()
            .filter_map(|r| {
                let raw_line = r.t2125_line.as_deref()?;
                let sched_line = map_to_schedule_c_line(raw_line, pack)?;
                let factor = meals_factor(r.meals_percent);
                Some(ScheduleCRow {
                    schedule_c_line: sched_line,
                    amount: r.amount * factor,
                })
            })
            .collect();
        let summary = build_schedule_c_summary(&sched_rows, pack);
        let csv = format_schedule_c_csv(&summary);
        files.push(CpaExportFile {
            filename: format!("schedule_c_summary_{year}.csv"),
            mime_type: "text/csv".to_string(),
            content: csv,
        });
        ("IRS Schedule C".to_string(), summary, None)
    } else if country == "CA" {
        let (form_name, summary, filename, csv) = if legal_form == "corporation" {
            let raw_rev = conn.query_json_rows(
                r#"SELECT a.code AS category_id,
                          COALESCE(NULLIF(tl.report_line_at_entry, ''), a.report_line) AS line_code,
                          (tl.credit_cents - tl.debit_cents) AS net_cents
                   FROM transaction_lines tl
                   INNER JOIN transactions t ON t.id = tl.transaction_id
                   INNER JOIN accounts a ON a.id = tl.account_id
                   WHERE t.book_id = ? AND t.status = 'posted'
                     AND t.date >= ? AND t.date <= ?
                     AND a.kind = 'revenue' AND a.sub_kind != 'non_operating'"#,
                &[
                    book.id.as_str().into(),
                    period_start.into(),
                    period_end.into(),
                ],
            )?;
            let mut gifi_rows: Vec<ExpenseReportRow> = raw_rev
                .iter()
                .map(|r| ExpenseReportRow {
                    category_id: row_str(r, "category_id"),
                    t2125_line: {
                        let l = row_str(r, "line_code");
                        if l.is_empty() { None } else { Some(l) }
                    },
                    amount: Cents(row_i64(r, "net_cents")).to_dollars(),
                    meals_percent: Some(100.0),
                })
                .collect();
            gifi_rows.extend(exp_rows);
            let summary = build_gifi_summary(&gifi_rows, pack);
            let csv = format_gifi_csv(&summary);
            (
                "CRA GIFI (T2 Schedule 125)".to_string(),
                summary,
                format!("gifi_summary_{year}.csv"),
                csv,
            )
        } else {
            let summary = build_t2125_summary(&exp_rows, pack);
            let csv = format_t2125_csv(&summary);
            (
                "CRA T2125".to_string(),
                summary,
                format!("t2125_summary_{year}.csv"),
                csv,
            )
        };
        files.push(CpaExportFile {
            filename,
            mime_type: "text/csv".to_string(),
            content: csv,
        });

        let gst_taxable_revenue_cents = if gst_start == period_start && gst_end == period_end {
            revenue_cents
        } else {
            revenue_for_period(conn, &book.id, gst_start, gst_end)?
        };
        let tax_totals = sales_tax_totals_for_period(conn, &book.id, gst_start, gst_end)?;
        let mut gst_summary = build_gst_hst_summary(
            &[IncomeReportRow {
                amount: Cents(gst_taxable_revenue_cents).to_dollars(),
                hst_amount: Cents(tax_totals.gst_collected_cents).to_dollars(),
            }],
            Cents(tax_totals.itc_cents).to_dollars(),
        );
        gst_summary.qst_collected = Cents(tax_totals.qst_collected_cents).to_dollars();
        gst_summary.qst_itr = Cents(tax_totals.itr_cents).to_dollars();
        gst_summary.qst_net =
            Cents(tax_totals.qst_collected_cents - tax_totals.itr_cents).to_dollars();
        gst_summary.pst_collected = Cents(tax_totals.pst_collected_cents).to_dollars();
        gst_summary.legacy_combined_tax = Cents(tax_totals.legacy_combined_cents).to_dollars();
        gst_summary.legacy_meals_itc = Cents(tax_totals.legacy_meals_itc_cents).to_dollars();
        files.push(CpaExportFile {
            filename: format!("gst_hst_summary_{year}.csv"),
            mime_type: "text/csv".to_string(),
            content: format_gst_hst_csv(&gst_summary),
        });
        (form_name, summary, Some(gst_summary))
    } else {
        let mut by_cat: BTreeMap<String, (String, i64)> = BTreeMap::new();
        for r in &raw_exp {
            let code = row_str(r, "category_id");
            let net = apply_percent_cents(row_i64(r, "net_cents"), row_i64(r, "meals_percent"));
            let entry = by_cat
                .entry(code.clone())
                .or_insert_with(|| (row_str(r, "line_code"), 0));
            entry.1 += net;
        }
        if unposted_mileage_cents != 0 {
            let entry = by_cat
                .entry("9281".to_string())
                .or_insert_with(|| ("9281".to_string(), 0));
            entry.1 += unposted_mileage_cents;
        }
        let mut csv_lines = vec!["Account Code,Report Line,Amount".to_string()];
        let mut summary = Vec::new();
        for (code, (line, cents)) in by_cat {
            let amt = Cents(cents).to_dollars();
            csv_lines.push(format!(
                "{},{},{}",
                csv_quote(&code),
                csv_quote(&line),
                Cents(cents).to_fixed2()
            ));
            summary.push(LineSummary {
                line: code,
                label: line,
                amount: amt,
            });
        }
        files.push(CpaExportFile {
            filename: format!("tax_summary_{year}.csv"),
            mime_type: "text/csv".to_string(),
            content: csv_lines.join("\n"),
        });
        ("General Ledger Tax Summary".to_string(), summary, None)
    };

    Ok((form_name, lines, gst_hst, files))
}
