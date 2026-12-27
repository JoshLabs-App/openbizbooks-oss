//! P0-1 销售税分税种入账黄金测试：各省支出/收入逐分正确、餐饮 ITC 50%、
//! GST/HST 汇总 101/103/106/108 与手工算一致、省份未知明确报错、
//! 历史合并税分录只标记不改写。安省 HST 行为与拆分前逐行一致（零回归）。

use obb_core::cfo_export::generate_cpa_export_bundle;
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, build_expense_journal_with_tax,
    build_income_journal_input, create_book_with_defaults, default_sales_tax_rate_for_book,
    post_journal_entry, JournalEntryInput, JournalLineInput,
};
use obb_core::module_docs::{default_posting_for_module_doc, ModuleDocView};
use obb_core::money::Cents;
use obb_core::sales_tax::legacy_tax_totals;
use obb_core::sqlite::DbConn;
use obb_core::tax_engine::calculate_sales_tax;
use obb_core::taxpack::active_taxpack;
use serde_json::json;
use std::collections::BTreeMap;

const NOW: &str = "2026-12-26T12:00:00Z";

fn setup_book(book_id: &str, region: &str) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn, book_id, "Split Co", "CA", region, "CAD", true, 1_000_000, NOW,
    )
    .unwrap();
    conn
}

/// (account code, debit, credit) per line, resolved through the accounts table
/// for id-based lines and passed through for code-based lines.
fn line_map(conn: &DbConn, book_id: &str, entry: &JournalEntryInput) -> BTreeMap<String, (i64, i64)> {
    let mut out: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    for line in &entry.lines {
        let code = if line.account.contains(':') {
            conn.query_string(
                "SELECT code FROM accounts WHERE id = ?",
                &[line.account.as_str().into()],
            )
            .unwrap()
            .unwrap_or_else(|| line.account.clone())
        } else {
            line.account.clone()
        };
        let e = out.entry(code).or_insert((0, 0));
        e.0 += line.debit_cents;
        e.1 += line.credit_cents;
        let _ = book_id;
    }
    out
}

fn expense_net(conn: &DbConn, book: &str, account: &str) -> JournalEntryInput {
    build_expense_journal_input(
        conn, "tx-exp", book, "2026-12-01", 10_000, false, None, account, "1000", None,
        "Supplies", None, None, "{}".to_string(),
    )
    .unwrap()
}

fn income_net(conn: &DbConn, book: &str) -> JournalEntryInput {
    build_income_journal_input(
        conn, "tx-inc", book, "2026-12-01", 10_000, false, None, "4000", "1000", None,
        "Sale", None, None, "{}".to_string(),
    )
    .unwrap()
}

#[test]
fn province_expense_and_income_split_to_the_cent() {
    // $100.00 net expense (8810) + $100.00 net income, per province.
    // (region, expense debit, ITC 1200, ITR 1210, GST/HST payable 2200, QST 2210, PST 2220)
    let cases: &[(&str, i64, i64, i64, i64, i64, i64)] = &[
        ("AB", 10_000, 500, 0, 500, 0, 0),       // GST 5% only
        ("ON", 10_000, 1_300, 0, 1_300, 0, 0),   // HST 13%
        ("BC", 10_700, 500, 0, 500, 0, 700),     // GST 5% ITC + PST 7% in cost
        ("MB", 10_700, 500, 0, 500, 0, 700),     // GST 5% ITC + RST/PST 7% in cost
        ("SK", 10_600, 500, 0, 500, 0, 600),     // GST 5% ITC + PST 6% in cost
        ("QC", 10_000, 500, 998, 500, 998, 0),   // GST 5% ITC + QST 9.975% ITR (997.5 -> 998)
    ];
    for (region, exp, itc, itr, gst_pay, qst_pay, pst_pay) in cases {
        let book = format!("b-{region}");
        let conn = setup_book(&book, region);

        let entry = expense_net(&conn, &book, "8810");
        let lines = line_map(&conn, &book, &entry);
        assert_eq!(lines["8810"], (*exp, 0), "{region} expense");
        assert_eq!(lines.get("1200").copied().unwrap_or((0, 0)), (*itc, 0), "{region} ITC");
        assert_eq!(lines.get("1210").copied().unwrap_or((0, 0)), (*itr, 0), "{region} ITR");
        let debit: i64 = lines.values().map(|v| v.0).sum();
        let credit: i64 = lines.values().map(|v| v.1).sum();
        assert_eq!(debit, credit, "{region} expense balances");
        assert!(entry.provenance_json.contains("salesTaxSplit"), "{region} stamped");

        let entry = income_net(&conn, &book);
        let lines = line_map(&conn, &book, &entry);
        assert_eq!(lines["4000"], (0, 10_000), "{region} revenue");
        assert_eq!(lines.get("2200").copied().unwrap_or((0, 0)), (0, *gst_pay), "{region} GST/HST payable");
        assert_eq!(lines.get("2210").copied().unwrap_or((0, 0)), (0, *qst_pay), "{region} QST payable");
        assert_eq!(lines.get("2220").copied().unwrap_or((0, 0)), (0, *pst_pay), "{region} PST payable");
        let debit: i64 = lines.values().map(|v| v.0).sum();
        let credit: i64 = lines.values().map(|v| v.1).sum();
        assert_eq!(debit, credit, "{region} income balances");
    }
}

#[test]
fn ontario_hst_lines_are_identical_to_pre_split() {
    // Zero regression: same accounts, amounts, tax codes and descriptions as
    // the legacy combined-tax posting produced for Ontario.
    let conn = setup_book("b-on", "ON");
    let entry = build_expense_journal_input(
        &conn, "tx1", "b-on", "2026-12-01", 11_300, true, None, "8810", "1000", None,
        "Toner", None, None, "{}".to_string(),
    )
    .unwrap();
    assert_eq!(entry.lines.len(), 3);
    assert_eq!(entry.lines[0].debit_cents, 10_000);
    assert_eq!(entry.lines[0].tax_code, "TAX");
    assert_eq!(entry.lines[0].tax_rate_bps, 1300);
    assert_eq!(entry.lines[1].account, "1200");
    assert_eq!(entry.lines[1].debit_cents, 1_300);
    assert_eq!(entry.lines[1].tax_code, "ITC");
    assert_eq!(entry.lines[1].description, "ITC on Toner");
    assert_eq!(entry.lines[2].credit_cents, 11_300);
    assert_eq!(entry.tax_cents, 1_300);

    let entry = build_income_journal_input(
        &conn, "tx2", "b-on", "2026-12-01", 11_300, true, None, "4000", "1000", None,
        "Job", None, None, "{}".to_string(),
    )
    .unwrap();
    assert_eq!(entry.lines.len(), 3);
    assert_eq!(entry.lines[2].account, "2200");
    assert_eq!(entry.lines[2].credit_cents, 1_300);
    assert_eq!(entry.lines[2].tax_code, "TAX_OUT");
    assert_eq!(entry.lines[2].description, "Sales tax on Job");
}

#[test]
fn gross_amounts_split_and_sum_to_combined_total() {
    // BC $112.00 gross = $100 + GST $5 + PST $7.
    let conn = setup_book("b-bc", "BC");
    let entry = build_expense_journal_input(
        &conn, "tx1", "b-bc", "2026-12-01", 11_200, true, None, "8810", "1000", None,
        "Lumber", None, None, "{}".to_string(),
    )
    .unwrap();
    let lines = line_map(&conn, "b-bc", &entry);
    assert_eq!(lines["8810"], (10_700, 0));
    assert_eq!(lines["1200"], (500, 0));
    assert_eq!(entry.tax_cents, 1_200);

    // QC $114.98 gross = $100 + GST $5.00 + QST $9.98.
    let conn = setup_book("b-qc", "QC");
    let entry = build_expense_journal_input(
        &conn, "tx1", "b-qc", "2026-12-01", 11_498, true, None, "8810", "1000", None,
        "Parts", None, None, "{}".to_string(),
    )
    .unwrap();
    let lines = line_map(&conn, "b-qc", &entry);
    assert_eq!(lines["8810"], (10_000, 0));
    assert_eq!(lines["1200"], (500, 0));
    assert_eq!(lines["1210"], (998, 0));
    assert_eq!(entry.tax_cents, 1_498);
}

#[test]
fn meals_itc_is_fifty_percent_and_rest_stays_in_cost() {
    // ON meals $113.00 gross: ITC $6.50, expense $106.50.
    let conn = setup_book("b-on", "ON");
    let entry = build_expense_journal_input(
        &conn, "tx1", "b-on", "2026-12-01", 11_300, true, None, "8523", "1000", None,
        "Lunch", None, None, "{}".to_string(),
    )
    .unwrap();
    let lines = line_map(&conn, "b-on", &entry);
    assert_eq!(lines["8523"], (10_650, 0));
    assert_eq!(lines["1200"], (650, 0));

    // BC meals $100 net: GST $5 -> ITC $2.50, PST $7 in cost, expense $109.50.
    let conn = setup_book("b-bc", "BC");
    let entry = expense_net(&conn, "b-bc", "8523");
    let lines = line_map(&conn, "b-bc", &entry);
    assert_eq!(lines["8523"], (10_950, 0));
    assert_eq!(lines["1200"], (250, 0));

    // QC meals $100 net: GST ITC $2.50, QST ITR $4.99, expense $107.49.
    let conn = setup_book("b-qc", "QC");
    let entry = expense_net(&conn, "b-qc", "8523");
    let lines = line_map(&conn, "b-qc", &entry);
    assert_eq!(lines["8523"], (10_749, 0));
    assert_eq!(lines["1200"], (250, 0));
    assert_eq!(lines["1210"], (499, 0));
}

#[test]
fn single_component_rate_override_and_explicit_tax() {
    // BC purchase charged GST only (5% override): whole tax is ITC, no PST.
    let conn = setup_book("b-bc", "BC");
    let entry = build_expense_journal_input(
        &conn, "tx1", "b-bc", "2026-12-01", 10_000, false, Some(0.05), "8810", "1000",
        None, "Online tool", None, None, "{}".to_string(),
    )
    .unwrap();
    let lines = line_map(&conn, "b-bc", &entry);
    assert_eq!(lines["8810"], (10_000, 0));
    assert_eq!(lines["1200"], (500, 0));

    // QC receipt with explicit combined tax $14.98 on $114.98 gross splits
    // GST $5.00 / QST $9.98 by province proportion.
    let conn = setup_book("b-qc", "QC");
    let entry = build_expense_journal_with_tax(
        &conn, "tx1", "b-qc", "2026-12-01", 11_498, true, None, Some(1_498), "8810",
        "1000", None, "Receipt", None, None, "{}".to_string(),
    )
    .unwrap();
    let lines = line_map(&conn, "b-qc", &entry);
    assert_eq!(lines["1200"], (500, 0));
    assert_eq!(lines["1210"], (998, 0));
}

#[test]
fn unknown_province_is_an_explicit_error_everywhere() {
    let conn = setup_book("b-xx", "XX");
    let err = build_expense_journal_input(
        &conn, "tx1", "b-xx", "2026-12-01", 10_000, false, None, "8810", "1000", None,
        "X", None, None, "{}".to_string(),
    )
    .unwrap_err();
    assert_eq!(err.code, "UNKNOWN_SALES_TAX_REGION");
    let err = build_income_journal_input(
        &conn, "tx2", "b-xx", "2026-12-01", 10_000, false, None, "4000", "1000", None,
        "X", None, None, "{}".to_string(),
    )
    .unwrap_err();
    assert_eq!(err.code, "UNKNOWN_SALES_TAX_REGION");
    assert_eq!(
        default_sales_tax_rate_for_book(&conn, "b-xx").unwrap_err().code,
        "UNKNOWN_SALES_TAX_REGION"
    );
    let pack = active_taxpack();
    assert_eq!(
        calculate_sales_tax(100.0, "XX", &pack).unwrap_err().code,
        "UNKNOWN_SALES_TAX_REGION"
    );
    // Known provinces still calculate by component.
    let bc = calculate_sales_tax(100.0, "BC", &pack).unwrap();
    assert_eq!(bc.taxes.len(), 2);
    assert_eq!(bc.total, 112.0);
}

#[test]
fn gst_hst_summary_lines_match_hand_calculation() {
    // BC: sales $1,000 net (GST $50, PST $70), purchases $100 net (ITC $5).
    // GST/HST return: 101=$1,000, 103=$50, 106=$5, 108=$50, net=$45.
    // PST $70 is reported separately and never enters 103.
    let conn = setup_book("b-bc", "BC");
    let inc = build_income_journal_input(
        &conn, "tx-inc", "b-bc", "2026-06-15", 100_000, false, None, "4000", "1000",
        None, "Sales", None, None, "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(&conn, &inc, "test-dev", NOW, true).unwrap();
    let exp = expense_net(&conn, "b-bc", "8810");
    post_journal_entry(&conn, &exp, "test-dev", NOW, true).unwrap();

    let bundle = generate_cpa_export_bundle(&conn, "b-bc", 2026, "2026-12-26").unwrap();
    let gst = bundle.summary.gst_hst.expect("gst summary");
    assert_eq!(Cents::from_dollars(gst.line101).0, 100_000);
    assert_eq!(Cents::from_dollars(gst.line103).0, 5_000);
    assert_eq!(Cents::from_dollars(gst.line106).0, 500);
    assert_eq!(Cents::from_dollars(gst.line105).0, 5_000);
    assert_eq!(Cents::from_dollars(gst.line109).0, Cents::from_dollars(gst.line105 - gst.line108).0);
    assert_eq!(Cents::from_dollars(gst.net_tax).0, 4_500);
    assert_eq!(Cents::from_dollars(gst.pst_collected).0, 7_000);
    assert_eq!(Cents::from_dollars(gst.qst_collected).0, 0);
    assert_eq!(Cents::from_dollars(gst.legacy_combined_tax).0, 0);

    // QC: sales $1,000 net (GST $50, QST $99.75), purchases $100 net
    // (ITC $5, ITR $9.98). GST lines exclude QST entirely.
    let conn = setup_book("b-qc", "QC");
    let inc = build_income_journal_input(
        &conn, "tx-inc", "b-qc", "2026-06-15", 100_000, false, None, "4000", "1000",
        None, "Sales", None, None, "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(&conn, &inc, "test-dev", NOW, true).unwrap();
    let exp = expense_net(&conn, "b-qc", "8810");
    post_journal_entry(&conn, &exp, "test-dev", NOW, true).unwrap();

    let bundle = generate_cpa_export_bundle(&conn, "b-qc", 2026, "2026-12-26").unwrap();
    let gst = bundle.summary.gst_hst.expect("gst summary");
    assert_eq!(Cents::from_dollars(gst.line101).0, 100_000);
    assert_eq!(Cents::from_dollars(gst.line103).0, 5_000);
    assert_eq!(Cents::from_dollars(gst.line106).0, 500);
    assert_eq!(Cents::from_dollars(gst.line105).0, 5_000);
    assert_eq!(Cents::from_dollars(gst.line109).0, Cents::from_dollars(gst.line105 - gst.line108).0);
    assert_eq!(Cents::from_dollars(gst.net_tax).0, 4_500);
    assert_eq!(Cents::from_dollars(gst.qst_collected).0, 9_975);
    assert_eq!(Cents::from_dollars(gst.qst_itr).0, 998);
    assert_eq!(Cents::from_dollars(gst.qst_net).0, 8_977);
}

fn doc(doc_type: &str, subtotal: i64, tax: i64, total: i64, payload: serde_json::Value) -> ModuleDocView {
    ModuleDocView {
        id: format!("doc-{doc_type}"),
        book_id: "b-bc".to_string(),
        module_id: "mod-invoicing".to_string(),
        doc_type: doc_type.to_string(),
        doc_number: "INV-1".to_string(),
        status: "issued".to_string(),
        is_locked: true,
        issued_version: 1,
        doc_date: "2026-12-01".to_string(),
        due_date: None,
        contact_id: None,
        subtotal_cents: subtotal,
        tax_cents: tax,
        total_cents: total,
        paid_cents: 0,
        currency: "CAD".to_string(),
        summary: String::new(),
        drive_file_id: None,
        posted_transaction_id: None,
        payload,
        allowed_actions: vec![],
        locked_reason: None,
        created_at: NOW.to_string(),
        updated_at: NOW.to_string(),
    }
}

#[test]
fn invoice_and_bill_documents_split_tax() {
    let conn = setup_book("b-bc", "BC");
    // Invoice $100 + $12 combined tax: GST $5 to 2200, PST $7 to 2220.
    let inv = doc("invoice", 10_000, 1_200, 11_200, json!({}));
    let entry = default_posting_for_module_doc(&conn, &inv, 1).unwrap().unwrap();
    let lines = line_map(&conn, "b-bc", &entry);
    assert_eq!(lines["1100"], (11_200, 0));
    assert_eq!(lines["4000"], (0, 10_000));
    assert_eq!(lines["2200"], (0, 500));
    assert_eq!(lines["2220"], (0, 700));

    // Bill $112 total incl. $12 tax: ITC $5, PST $7 stays in expense ($107).
    let bill = doc("bill", 10_000, 1_200, 11_200, json!({ "expenseAccount": "8810" }));
    let entry = default_posting_for_module_doc(&conn, &bill, 1).unwrap().unwrap();
    let lines = line_map(&conn, "b-bc", &entry);
    assert_eq!(lines["8810"], (10_700, 0));
    assert_eq!(lines["1200"], (500, 0));
    assert_eq!(lines["2100"], (0, 11_200));
}

#[test]
fn legacy_combined_entries_are_flagged_not_rewritten() {
    // Pre-split BC expense posted the old way: combined $12 tax all in ITC,
    // no salesTaxSplit stamp. It must stay exactly as posted and be flagged.
    let conn = setup_book("b-bc", "BC");
    let legacy = JournalEntryInput {
        id: "tx-legacy".to_string(),
        book_id: "b-bc".to_string(),
        entry_kind: "expense".to_string(),
        date: "2026-06-01".to_string(),
        status: "posted".to_string(),
        memo: "Old entry".to_string(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 1_200,
        lines: vec![
            JournalLineInput {
                id: None, account: "8810".to_string(), debit_cents: 10_000, credit_cents: 0,
                tax_code: "TAX".to_string(), tax_rate_bps: 1200,
                report_line_at_entry: "8810".to_string(), contact_id: None,
                description: "Old entry".to_string(),
            },
            JournalLineInput {
                id: None, account: "1200".to_string(), debit_cents: 1_200, credit_cents: 0,
                tax_code: "ITC".to_string(), tax_rate_bps: 1200,
                report_line_at_entry: String::new(), contact_id: None,
                description: "ITC on Old entry".to_string(),
            },
            JournalLineInput {
                id: None, account: "1000".to_string(), debit_cents: 0, credit_cents: 11_200,
                tax_code: String::new(), tax_rate_bps: 0,
                report_line_at_entry: String::new(), contact_id: None,
                description: "Old entry".to_string(),
            },
        ],
    };
    post_journal_entry(&conn, &legacy, "test-dev", NOW, true).unwrap();

    let totals = legacy_tax_totals(&conn, "b-bc", "2026-01-01", "2026-12-31").unwrap();
    assert_eq!(totals.combined_cents, 1_200);
    assert_eq!(totals.entry_count, 1);

    // The stored entry is untouched.
    let itc = conn
        .query_i64(
            "SELECT debit_cents FROM transaction_lines WHERE transaction_id = 'tx-legacy' AND tax_code = 'ITC'",
            &[],
        )
        .unwrap();
    assert_eq!(itc, Some(1_200));

    // A new split entry in the same period is not flagged as legacy.
    let exp = expense_net(&conn, "b-bc", "8810");
    post_journal_entry(&conn, &exp, "test-dev", NOW, true).unwrap();
    let totals = legacy_tax_totals(&conn, "b-bc", "2026-01-01", "2026-12-31").unwrap();
    assert_eq!(totals.combined_cents, 1_200);
    assert_eq!(totals.entry_count, 1);
}
