//! 用途：CPA 年底报税导出包（试算平衡表/T2125/GIFI/Schedule C/GST-HST）与老板 What-If 经营推演引擎。

//! High-value CFO workflows:
//! - One-click CPA-Ready Export Bundle (`generate_cpa_export_bundle`)
//! - Deterministic What-If Sandbox (`run_what_if_scenario`)
//!
//! All monetary math stays in integer `Cents(i64)` or delegates directly to the
//! deterministic `tax_engine` and `payroll_engine` kernels.

#[path = "cfo_export_csv.rs"]
mod export_csv;
#[path = "cfo_whatif.rs"]
mod whatif;

pub use export_csv::fiscal_year_bounds;
pub use whatif::run_what_if_scenario;

/// Tax-return P&L for any period: revenue/expense account lines only, `non_operating`
/// accounts excluded, deductible flag honoured, meals scaled by `meals_percent`, and
/// unposted mileage claims added to expenses. This is the single source of truth shared by
/// the CPA export bundle and the dashboard / "今年利润" display, so both can never drift.
pub fn taxable_profit_for_period(
    conn: &DbConn,
    book_id: &str,
    period_start: &str,
    period_end: &str,
) -> Result<(i64, i64), CoreError> {
    export_csv::revenue_expense_for_period(conn, book_id, period_start, period_end)
}

/// Resolves `(normalized_fy_end_month, income-tax period, GST period)` for a tax year the same
/// way `generate_cpa_export_bundle` does (CA corporation -> fiscal year, otherwise calendar year).
pub fn report_periods_for_year(
    book: &BookProfile,
    year: i32,
) -> (u32, (String, String), (String, String)) {
    export_csv::report_and_gst_periods(book, year)
}

use self::export_csv::{
    build_general_ledger_csv, build_tax_report_files, build_trial_balance,
    report_and_gst_periods, revenue_expense_for_period, validate_as_of_date, validate_year,
};
use crate::errors::CoreError;
use crate::money::Cents;
use crate::probe_policy::{
    is_probe_suppressed, missing_receipt_threshold_cents, probe_ignore_through_date,
    probe_policies_from_meta,
};
use crate::sqlite::DbConn;
use crate::tax_engine::{GstHstSummary, LineSummary};
use crate::taxpack::active_taxpack;
use crate::tools::common::{book_profile, row_i64, row_str, BookProfile};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpaExportFile {
    pub filename: String,
    pub mime_type: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrialBalanceSummary {
    pub is_balanced: bool,
    pub total_debits_cents: i64,
    pub total_credits_cents: i64,
    pub unbalanced_transactions: usize,
    pub account_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateExpenseFinding {
    pub date: String,
    pub total_cents: i64,
    pub count: usize,
    pub transaction_ids: Vec<String>,
    pub memos: Vec<String>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingReceiptFinding {
    pub transaction_id: String,
    pub date: String,
    pub total_cents: i64,
    pub memo: String,
    pub contact_name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_pending: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverdueInvoiceFinding {
    pub doc_id: String,
    pub doc_number: String,
    pub customer_name: String,
    pub doc_date: String,
    pub due_date: String,
    pub days_overdue: i64,
    pub total_cents: i64,
    pub paid_cents: i64,
    pub owing_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditFindingsSummary {
    pub duplicate_expense_count: usize,
    pub missing_receipt_count: usize,
    pub overdue_invoice_count: usize,
    pub overdue_receivable_cents: i64,
    pub total_issues: usize,
    pub owner_archived_missing_receipts_count: usize,
    pub owner_archived_missing_receipts_cents: i64,
    pub owner_archived_duplicates_count: usize,
    pub owner_governance_notes_zh: Vec<String>,
    pub duplicate_expenses: Vec<DuplicateExpenseFinding>,
    pub missing_receipts: Vec<MissingReceiptFinding>,
    pub overdue_invoices: Vec<OverdueInvoiceFinding>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpaExportSummary {
    pub book_id: String,
    pub book_name: String,
    pub legal_name: String,
    pub country: String,
    pub region: String,
    pub currency: String,
    pub legal_form: String,
    pub year: i32,
    pub fiscal_year_end_month: u32,
    pub period_start: String,
    pub period_end: String,
    pub gst_period_start: String,
    pub gst_period_end: String,
    pub as_of_date: String,
    pub taxpack_version: String,
    pub trial_balance: TrialBalanceSummary,
    pub transactions_count: usize,
    pub receipts_with_drive_count: usize,
    pub revenue_cents: i64,
    pub expense_cents: i64,
    pub net_income_cents: i64,
    pub tax_form_name: String,
    pub tax_report_lines: Vec<LineSummary>,
    pub gst_hst: Option<GstHstSummary>,
    pub audit_findings: AuditFindingsSummary,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpaExportBundle {
    pub files: Vec<CpaExportFile>,
    pub summary: CpaExportSummary,
}

fn collect_audit_findings(
    conn: &DbConn,
    book_id: &str,
    period_start: &str,
    period_end: &str,
    as_of_date: &str,
) -> Result<AuditFindingsSummary, CoreError> {
    let raw_meta = conn
        .query_string("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or_else(|| "{}".into());
    let meta: Value = serde_json::from_str(&raw_meta).unwrap_or_else(|_| json!({}));
    let policies = probe_policies_from_meta(&meta);
    let dismissed = meta
        .get("dismissedAudits")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    // 1. Duplicate expense suspects (same date & same positive total_cents in report period)
    let dup_rows = conn.query_json_rows(
        r#"SELECT id, date, total_cents, memo
           FROM transactions
           WHERE book_id = ? AND status = 'posted' AND entry_kind = 'expense'
             AND total_cents > 0 AND date >= ? AND date <= ?
           ORDER BY date DESC, total_cents DESC, id ASC"#,
        &[book_id.into(), period_start.into(), period_end.into()],
    )?;
    let mut dup_groups: BTreeMap<(String, i64), Vec<(String, String)>> = BTreeMap::new();
    for r in dup_rows {
        let key = (row_str(&r, "date"), row_i64(&r, "total_cents"));
        dup_groups
            .entry(key)
            .or_default()
            .push((row_str(&r, "id"), row_str(&r, "memo")));
    }
    let dup_suppressed = is_probe_suppressed(&policies, "duplicate_expense_suspect", as_of_date);
    let dup_cutoff = probe_ignore_through_date(&policies, "duplicate_expense_suspect");
    let mut duplicate_expenses = Vec::new();
    let mut owner_archived_duplicates_count = 0usize;
    for ((date, total_cents), items) in dup_groups.into_iter().rev() {
        if items.len() > 1 {
            let audit_key = format!("dup:{date}:{total_cents}");
            let is_archived = dup_suppressed
                || dismissed.contains_key(&audit_key)
                || dup_cutoff.as_deref().map(|c| date.as_str() <= c).unwrap_or(false);
            if is_archived {
                owner_archived_duplicates_count += 1;
                continue;
            }
            let count = items.len();
            let (transaction_ids, memos): (Vec<_>, Vec<_>) = items.into_iter().unzip();
            duplicate_expenses.push(DuplicateExpenseFinding {
                date,
                total_cents,
                count,
                transaction_ids,
                memos,
            });
        }
    }

    // 2. Large expenses (>= threshold) missing Google Drive receipt image
    let receipt_threshold = missing_receipt_threshold_cents(&policies);
    let receipt_suppressed = is_probe_suppressed(&policies, "missing_receipt_audit", as_of_date);
    let receipt_cutoff = probe_ignore_through_date(&policies, "missing_receipt_audit");
    let missing_rows = conn.query_json_rows(
        r#"SELECT t.id, t.date, t.total_cents, t.memo, COALESCE(c.name, '') AS contact_name,
                  COALESCE(NULLIF(trim(t.drive_file_id), ''), NULLIF(trim(d.drive_file_id), ''), '') AS eff_drive_file_id
           FROM transactions t
           LEFT JOIN contacts c ON c.id = t.contact_id
           LEFT JOIN jm_module_docs d ON d.id = t.source_doc_id
           WHERE t.book_id = ?
             AND t.status = 'posted'
             AND t.entry_kind = 'expense'
             AND t.date >= ? AND t.date <= ?
             AND t.total_cents >= ?
             AND (
               COALESCE(NULLIF(trim(t.drive_file_id), ''), NULLIF(trim(d.drive_file_id), ''), '') = ''
               OR COALESCE(NULLIF(trim(t.drive_file_id), ''), NULLIF(trim(d.drive_file_id), ''), '') LIKE 'local:%'
             )
           ORDER BY t.total_cents DESC, t.date DESC, t.id ASC"#,
        &[
            book_id.into(),
            period_start.into(),
            period_end.into(),
            receipt_threshold.into(),
        ],
    )?;
    let mut missing_receipts = Vec::new();
    let mut owner_archived_missing_receipts_count = 0usize;
    let mut owner_archived_missing_receipts_cents = 0i64;
    for r in &missing_rows {
        let tx_id = row_str(r, "id");
        let dt = row_str(r, "date");
        let cents = row_i64(r, "total_cents");
        let audit_key = format!("missing_receipt:{tx_id}");
        let is_archived = receipt_suppressed
            || dismissed.contains_key(&audit_key)
            || receipt_cutoff.as_deref().map(|c| !dt.is_empty() && dt.as_str() <= c).unwrap_or(false);
        if is_archived {
            owner_archived_missing_receipts_count += 1;
            owner_archived_missing_receipts_cents += cents;
        } else {
            let eff_drive = row_str(r, "eff_drive_file_id");
            missing_receipts.push(MissingReceiptFinding {
                transaction_id: tx_id,
                date: dt,
                total_cents: cents,
                memo: row_str(r, "memo"),
                contact_name: row_str(r, "contact_name"),
                local_pending: crate::drive_files::is_local_receipt_id(&eff_drive),
            });
        }
    }

    // 3. Overdue open invoices as of `as_of_date`
    let overdue_rows = conn.query_json_rows(
        r#"SELECT id,
                  doc_number,
                  doc_date,
                  due_date,
                  total_cents,
                  paid_cents,
                  (total_cents - paid_cents) AS owing_cents,
                  COALESCE(json_extract(payload_json, '$.customerName'), '') AS customer_name,
                  CAST(julianday(?) - julianday(due_date) AS INTEGER) AS days_overdue
           FROM jm_module_docs
           WHERE book_id = ?
             AND doc_type = 'invoice'
             AND status IN ('issued', 'sent', 'partial')
             AND due_date IS NOT NULL
             AND due_date != ''
             AND due_date < ?
             AND total_cents > paid_cents
           ORDER BY owing_cents DESC, due_date ASC, id ASC"#,
        &[as_of_date.into(), book_id.into(), as_of_date.into()],
    )?;
    let mut overdue_receivable_cents = 0i64;
    let overdue_invoices: Vec<OverdueInvoiceFinding> = overdue_rows
        .iter()
        .map(|r| {
            let owing = row_i64(r, "owing_cents");
            overdue_receivable_cents += owing;
            OverdueInvoiceFinding {
                doc_id: row_str(r, "id"),
                doc_number: row_str(r, "doc_number"),
                customer_name: row_str(r, "customer_name"),
                doc_date: row_str(r, "doc_date"),
                due_date: row_str(r, "due_date"),
                days_overdue: row_i64(r, "days_overdue"),
                total_cents: row_i64(r, "total_cents"),
                paid_cents: row_i64(r, "paid_cents"),
                owing_cents: owing,
            }
        })
        .collect();

    let duplicate_expense_count = duplicate_expenses.len();
    let missing_receipt_count = missing_receipts.len();
    let overdue_invoice_count = overdue_invoices.len();
    let total_issues = duplicate_expense_count + missing_receipt_count + overdue_invoice_count;

    let mut owner_governance_notes_zh = Vec::new();
    if owner_archived_missing_receipts_count > 0 {
        owner_governance_notes_zh.push(format!(
            "共有 {owner_archived_missing_receipts_count} 笔历史支出（合计 ${}）已由老板归档确认无纸质小票，以银行/信用卡对账单留底备查。",
            Cents(owner_archived_missing_receipts_cents).to_fixed2()
        ));
    }
    if owner_archived_duplicates_count > 0 {
        owner_governance_notes_zh.push(format!(
            "共有 {owner_archived_duplicates_count} 组同日同额支出已由老板逐笔核实为独立正常支出（非重复记账）。"
        ));
    }

    Ok(AuditFindingsSummary {
        duplicate_expense_count,
        missing_receipt_count,
        overdue_invoice_count,
        overdue_receivable_cents,
        total_issues,
        owner_archived_missing_receipts_count,
        owner_archived_missing_receipts_cents,
        owner_archived_duplicates_count,
        owner_governance_notes_zh,
        duplicate_expenses,
        missing_receipts,
        overdue_invoices,
    })
}

fn format_audit_memo(
    book: &BookProfile,
    legal_name: &str,
    year: i32,
    period_start: &str,
    period_end: &str,
    as_of_date: &str,
    tb: &TrialBalanceSummary,
    audit: &AuditFindingsSummary,
) -> String {
    let mut out = Vec::new();
    out.push(format!("# CPA Audit & Exception Memo — {} ({year})", book.name));
    out.push(String::new());
    if !legal_name.is_empty() {
        out.push(format!("- Legal Name: {legal_name}"));
    }
    out.push(format!(
        "- Jurisdiction / Currency: {} {} ({}), Legal Form: {}",
        book.country, book.region, book.currency, book.legal_form
    ));
    out.push(format!("- Report Period: {period_start} .. {period_end}"));
    out.push(format!("- As Of Date: {as_of_date}"));
    out.push(format!(
        "- Trial Balance Check: {} (Debits ${} vs Credits ${}, unbalanced entries: {})",
        if tb.is_balanced { "BALANCED" } else { "OUT OF BALANCE" },
        Cents(tb.total_debits_cents).to_fixed2(),
        Cents(tb.total_credits_cents).to_fixed2(),
        tb.unbalanced_transactions
    ));
    out.push(format!("- Total Flagged Items: {}", audit.total_issues));
    out.push(String::new());

    out.push("## 1. Duplicate Expense Suspects".to_string());
    if audit.duplicate_expenses.is_empty() {
        out.push("None detected.".to_string());
    } else {
        for d in &audit.duplicate_expenses {
            out.push(format!(
                "- {} | ${} ({} entries) | Tx IDs: {} | Memos: {}",
                d.date,
                Cents(d.total_cents).to_fixed2(),
                d.count,
                d.transaction_ids.join(", "),
                d.memos.join(" / ")
            ));
        }
    }
    out.push(String::new());

    out.push("## 2. Large Expenses (>= $100.00) Missing Receipt Image".to_string());
    if audit.missing_receipts.is_empty() {
        out.push("None detected.".to_string());
    } else {
        for m in &audit.missing_receipts {
            let who = if m.contact_name.is_empty() {
                "-"
            } else {
                m.contact_name.as_str()
            };
            let local_note = if m.local_pending {
                " [local receipt pending cloud upload]"
            } else {
                ""
            };
            out.push(format!(
                "- {} | {} | ${} | Contact: {} | Memo: {}{}",
                m.date,
                m.transaction_id,
                Cents(m.total_cents).to_fixed2(),
                who,
                m.memo,
                local_note
            ));
        }
    }
    out.push(String::new());

    out.push("## 3. Overdue Unpaid Invoices".to_string());
    if audit.overdue_invoices.is_empty() {
        out.push("None detected.".to_string());
    } else {
        for inv in &audit.overdue_invoices {
            out.push(format!(
                "- {} ({}) | Customer: {} | Due {} ({} days overdue) | Open ${} / Total ${}",
                inv.doc_number,
                inv.doc_id,
                if inv.customer_name.is_empty() {
                    "-"
                } else {
                    inv.customer_name.as_str()
                },
                inv.due_date,
                inv.days_overdue,
                Cents(inv.owing_cents).to_fixed2(),
                Cents(inv.total_cents).to_fixed2()
            ));
        }
    }
    out.push(String::new());
    if audit.owner_archived_missing_receipts_count > 0 || audit.owner_archived_duplicates_count > 0 {
        out.push("## 4. Owner-Confirmed Archive & Substantiation Notes".to_string());
        if owner_has_notes(audit) {
            if audit.owner_archived_missing_receipts_count > 0 {
                out.push(format!(
                    "- {} historical expense(s) totaling ${} were reviewed and archived by the owner without separate receipt images; bank/card statements serve as primary substantiation.",
                    audit.owner_archived_missing_receipts_count,
                    Cents(audit.owner_archived_missing_receipts_cents).to_fixed2()
                ));
            }
            if audit.owner_archived_duplicates_count > 0 {
                out.push(format!(
                    "- {} same-day same-amount group(s) were reviewed and confirmed by the owner as distinct valid transactions.",
                    audit.owner_archived_duplicates_count
                ));
            }
        }
        out.push(String::new());
    }
    out.join("\n")
}

fn owner_has_notes(audit: &AuditFindingsSummary) -> bool {
    audit.owner_archived_missing_receipts_count > 0 || audit.owner_archived_duplicates_count > 0
}

/// Generates a deterministic, CPA-ready year-end export bundle containing:
/// 1. Trial Balance CSV (with `isBalanced` double-entry check)
/// 2. Period General Ledger CSV (with Google Drive receipt URLs)
/// 3. Jurisdiction-specific tax schedule CSVs (T2125 / GIFI / Schedule C + GST/HST)
/// 4. Audit Exception Memo (duplicate expenses, >= $100 missing receipts, overdue invoices)
pub fn generate_cpa_export_bundle(
    conn: &DbConn,
    book_id: &str,
    year: i32,
    as_of_date: &str,
) -> Result<CpaExportBundle, CoreError> {
    let book = book_profile(conn, book_id)?;
    validate_as_of_date(as_of_date)?;
    let _ = validate_year(year)?;
    let (fiscal_year_end_month, (period_start, period_end), (gst_period_start, gst_period_end)) =
        report_and_gst_periods(&book, year);
    let legal_name = conn
        .query_string("SELECT legal_name FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or_default();
    let pack = active_taxpack();

    let (tb_csv, trial_balance) =
        build_trial_balance(conn, book_id, &period_start, &period_end)?;
    let (gl_csv, transactions_count, receipts_with_drive_count) =
        build_general_ledger_csv(conn, book_id, &period_start, &period_end)?;
    let (revenue_cents, expense_cents) =
        revenue_expense_for_period(conn, book_id, &period_start, &period_end)?;
    let (tax_form_name, tax_report_lines, gst_hst, tax_files) = build_tax_report_files(
        conn,
        &book,
        year,
        &period_start,
        &period_end,
        &gst_period_start,
        &gst_period_end,
        revenue_cents,
        &pack,
    )?;
    let audit_findings =
        collect_audit_findings(conn, book_id, &period_start, &period_end, as_of_date)?;
    let audit_memo = format_audit_memo(
        &book,
        &legal_name,
        year,
        &period_start,
        &period_end,
        as_of_date,
        &trial_balance,
        &audit_findings,
    );

    let mut files = vec![
        CpaExportFile {
            filename: format!("trial_balance_{year}.csv"),
            mime_type: "text/csv".to_string(),
            content: tb_csv,
        },
        CpaExportFile {
            filename: format!("general_ledger_{year}.csv"),
            mime_type: "text/csv".to_string(),
            content: gl_csv,
        },
    ];
    files.extend(tax_files);
    files.push(CpaExportFile {
        filename: format!("audit_memo_{year}.md"),
        mime_type: "text/markdown".to_string(),
        content: audit_memo,
    });

    Ok(CpaExportBundle {
        files,
        summary: CpaExportSummary {
            book_id: book.id,
            book_name: book.name,
            legal_name,
            country: book.country,
            region: book.region,
            currency: book.currency,
            legal_form: book.legal_form,
            year,
            fiscal_year_end_month,
            period_start,
            period_end,
            gst_period_start,
            gst_period_end,
            as_of_date: as_of_date.to_string(),
            taxpack_version: format!("{}@{}", pack.pack_id, pack.version),
            trial_balance,
            transactions_count,
            receipts_with_drive_count,
            revenue_cents,
            expense_cents,
            net_income_cents: revenue_cents - expense_cents,
            tax_form_name,
            tax_report_lines,
            gst_hst,
            audit_findings,
        },
    })
}
