use obb_core::cfo_export::{generate_cpa_export_bundle, run_what_if_scenario};
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, build_income_journal_input,
    create_book_with_defaults, post_journal_entry, JournalEntryInput, JournalLineInput,
};
use obb_core::module_docs::{upsert_module_doc, UpsertModuleDocInput};
use obb_core::module_registry::{install_or_update_module, ModuleCapsuleSpec};
use obb_core::money::Cents;
use obb_core::payroll_engine::{calculate_statutory_payslip_cents, PayrollRequest};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::taxpack::sha256_hex;
use serde_json::{json, Value};

const NOW: &str = "2026-11-21T12:00:00Z";
const AS_OF: &str = "2026-11-21";

fn setup_book(
    book_id: &str,
    name: &str,
    country: &str,
    region: &str,
    currency: &str,
    legal_form: &str,
    tax_registered: bool,
    opening_bank_cents: i64,
) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        book_id,
        name,
        country,
        region,
        currency,
        tax_registered,
        opening_bank_cents,
        NOW,
    )
    .unwrap();
    if legal_form != "sole_prop" {
        conn.execute(
            "UPDATE books SET legal_form = ? WHERE id = ?",
            &[legal_form.into(), book_id.into()],
        )
        .unwrap();
    }
    conn
}

fn post_exp(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    date: &str,
    gross_cents: i64,
    account: &str,
    memo: &str,
    drive_file_id: Option<&str>,
) {
    let entry = build_expense_journal_input(
        conn,
        tx_id,
        book_id,
        date,
        gross_cents,
        true,
        None,
        account,
        "1000",
        None,
        memo,
        drive_file_id.map(String::from),
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(conn, &entry, "test-dev", NOW, true).unwrap();
}

fn post_inc(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    date: &str,
    gross_cents: i64,
    memo: &str,
) {
    let entry = build_income_journal_input(
        conn,
        tx_id,
        book_id,
        date,
        gross_cents,
        true,
        None,
        "4000",
        "1000",
        None,
        memo,
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(conn, &entry, "test-dev", NOW, true).unwrap();
}

fn install_invoicing(conn: &DbConn, book_id: &str) {
    let raw = r#"{"id":"mod-invoicing","name":"Invoicing","kind":"feature","version":"1.0.0"}"#;
    let spec = ModuleCapsuleSpec {
        id: "mod-invoicing".to_string(),
        name: "Invoicing".to_string(),
        kind: "feature".to_string(),
        version: "1.0.0".to_string(),
        enabled: true,
        content_sha256: sha256_hex(raw.as_bytes()),
        package_sha256: String::new(),
        dependencies: vec![],
        manifest: json!({"id":"mod-invoicing"}),
        posting_rules: json!({}),
        tools: json!([]),
        probes: json!([]),
        views: json!({}),
    };
    install_or_update_module(conn, book_id, &spec, Some(raw.as_bytes()), "test-dev", NOW, true)
        .unwrap();
}

fn file_by_name<'a>(
    files: &'a [obb_core::cfo_export::CpaExportFile],
    name: &str,
) -> &'a obb_core::cfo_export::CpaExportFile {
    files
        .iter()
        .find(|f| f.filename == name)
        .unwrap_or_else(|| panic!("missing export file '{name}'"))
}

#[test]
fn cpa_export_ca_sole_prop_t2125_gst_drive_links_and_audit_memo() {
    let conn = setup_book(
        "ca_sp",
        "Maple Design Studio",
        "CA",
        "ON",
        "CAD",
        "sole_prop",
        true,
        1_000_000,
    );
    install_invoicing(&conn, "ca_sp");

    // Income: $10,000 net + $1,300 HST = $11,300 gross
    post_inc(&conn, "ca_sp", "tx-inc-1", "2026-06-15", 1_130_000, "Client retainer");

    // Meals: $226.00 gross ($200 net + $26 HST, ITC only 50% = $13, expense $213),
    // 50% deductible -> $106.50 on T2125 line 8523; has Drive receipt
    post_exp(
        &conn,
        "ca_sp",
        "tx-meal-1",
        "2026-07-02",
        22_600,
        "8523",
        "Team lunch",
        Some("drv_meals_001"),
    );

    // Office supplies: $113.00 gross ($100 net + $13 ITC), NO Drive receipt -> >= $100 flagged!
    post_exp(
        &conn,
        "ca_sp",
        "tx-off-1",
        "2026-08-10",
        11_300,
        "8810",
        "Printer toner",
        None,
    );

    // Duplicate expenses on same date & amount ($56.50 gross each = $50 net + $6.50 ITC each)
    // Both < $100 so NOT flagged as missing receipt, YES flagged as duplicate suspect!
    post_exp(
        &conn,
        "ca_sp",
        "tx-dup-1",
        "2026-09-05",
        5_650,
        "8811",
        "Cloud hosting A",
        Some("drv_dup_1"),
    );
    post_exp(
        &conn,
        "ca_sp",
        "tx-dup-2",
        "2026-09-05",
        5_650,
        "8811",
        "Cloud hosting B",
        Some("drv_dup_2"),
    );

    // Overdue invoice ($500 total, $100 paid -> $400 owing, due 2026-10-15)
    upsert_module_doc(
        &conn,
        &UpsertModuleDocInput {
            id: "inv-1".to_string(),
            book_id: "ca_sp".to_string(),
            module_id: "mod-invoicing".to_string(),
            doc_type: "invoice".to_string(),
            doc_number: "INV-2026-001".to_string(),
            doc_date: "2026-09-15".to_string(),
            due_date: Some("2026-10-15".to_string()),
            contact_id: None,
            subtotal_cents: 50_000,
            tax_cents: 0,
            total_cents: 50_000,
            currency: "CAD".to_string(),
            summary: "Website phase 2".to_string(),
            drive_file_id: None,
            payload: json!({ "customerName": "Northstar Corp" }),
            require_enabled_module: true,
        },
        "test-dev",
        NOW,
        true,
    )
    .unwrap();
    conn.execute("UPDATE jm_core_context SET status_transition_open = 1 WHERE id = 1", &[])
        .unwrap();
    conn.execute(
        "UPDATE jm_module_docs SET status = 'partial', is_locked = 1, paid_cents = 10000 WHERE id = 'inv-1'",
        &[],
    )
    .unwrap();
    conn.execute("UPDATE jm_core_context SET status_transition_open = 0 WHERE id = 1", &[])
        .unwrap();

    let bundle = generate_cpa_export_bundle(&conn, "ca_sp", 2026, AS_OF).unwrap();

    assert!(bundle.summary.trial_balance.is_balanced);
    assert_eq!(bundle.summary.trial_balance.unbalanced_transactions, 0);
    assert_eq!(
        bundle.summary.trial_balance.total_debits_cents,
        bundle.summary.trial_balance.total_credits_cents
    );
    // Total posted debits = 1,130,000 + 22,600 + 11,300 + 5,650 + 5,650 = 1,175,200
    assert_eq!(bundle.summary.trial_balance.total_debits_cents, 1_175_200);
    assert_eq!(bundle.summary.transactions_count, 5);
    assert_eq!(bundle.summary.receipts_with_drive_count, 3);
    assert_eq!(bundle.summary.tax_form_name, "CRA T2125");

    // Revenue = 1,000,000 ($10,000); Deductible expenses after 50% Meals
    // (8523: 50% * $213 = $106.50) = 10,650 + 10,000 + 5,000 + 5,000 = 30,650
    assert_eq!(bundle.summary.revenue_cents, 1_000_000);
    assert_eq!(bundle.summary.expense_cents, 30_650);
    assert_eq!(bundle.summary.net_income_cents, 969_350);

    // T2125 CSV: 8523 Meals = $106.50, 8810 Office = $100.00, 8811 Supplies = $100.00
    let t2125 = file_by_name(&bundle.files, "t2125_summary_2026.csv");
    assert!(t2125.content.contains("T2125 Line,Description,Amount (CAD)"));
    assert!(t2125.content.contains("8523,\"Meals and entertainment\",106.50"));
    assert!(t2125.content.contains("8810,\"Office expenses\",100.00"));
    assert!(t2125.content.contains("8811,\"Office stationery and supplies\",100.00"));

    // GST/HST CSV: collected 1300.00, ITC 39.00 (13 meals half + 13 + 6.50 + 6.50), net 1261.00
    let gst = bundle.summary.gst_hst.as_ref().expect("CA GST/HST summary");
    assert_eq!(Cents::from_dollars(gst.line101).0, 1_000_000);
    assert_eq!(Cents::from_dollars(gst.line103).0, 130_000);
    assert_eq!(Cents::from_dollars(gst.line106).0, 3_900);
    assert_eq!(Cents::from_dollars(gst.net_tax).0, 126_100);
    let gst_csv = file_by_name(&bundle.files, "gst_hst_summary_2026.csv");
    assert!(gst_csv.content.contains("103,Total GST/HST collected,1300.00"));
    assert!(gst_csv.content.contains("106,Total ITCs,39.00"));
    assert!(gst_csv.content.contains("109,Net tax (105 - 108; positive = owing),1261.00"));

    // General Ledger CSV contains exact Drive URL
    let gl = file_by_name(&bundle.files, "general_ledger_2026.csv");
    assert!(gl
        .content
        .contains("https://drive.google.com/file/d/drv_meals_001/view"));

    // Trial Balance CSV contains BALANCED footer
    let tb = file_by_name(&bundle.files, "trial_balance_2026.csv");
    assert!(tb.content.contains("TOTAL,\"All Accounts\",,,11752.00,11752.00,\"BALANCED\""));

    // Audit memo findings
    let audit = &bundle.summary.audit_findings;
    assert_eq!(audit.duplicate_expense_count, 1);
    assert_eq!(audit.duplicate_expenses[0].total_cents, 5_650);
    assert_eq!(audit.missing_receipt_count, 1);
    assert_eq!(audit.missing_receipts[0].transaction_id, "tx-off-1");
    assert_eq!(audit.overdue_invoice_count, 1);
    assert_eq!(audit.overdue_receivable_cents, 40_000);
    assert_eq!(audit.total_issues, 3);

    let memo = file_by_name(&bundle.files, "audit_memo_2026.md");
    assert!(memo.content.contains("tx-dup-1"));
    assert!(memo.content.contains("tx-off-1"));
    assert!(memo.content.contains("INV-2026-001"));
    assert!(memo.content.contains("Northstar Corp"));
}

#[test]
fn cpa_export_ca_corporation_gifi_and_balanced_check() {
    let conn = setup_book(
        "ca_corp",
        "Northern Tech Inc.",
        "CA",
        "ON",
        "CAD",
        "corporation",
        true,
        500_000,
    );

    post_inc(&conn, "ca_corp", "inc-1", "2026-03-10", 565_000, "SaaS revenue");
    post_exp(
        &conn,
        "ca_corp",
        "exp-1",
        "2026-03-20",
        113_000,
        "8810",
        "Office furniture",
        Some("drv_corp_1"),
    );
    post_exp(
        &conn,
        "ca_corp",
        "exp-2",
        "2026-03-22",
        22_600,
        "8523",
        "Client dinner",
        Some("drv_corp_2"),
    );

    let bundle = generate_cpa_export_bundle(&conn, "ca_corp", 2026, AS_OF).unwrap();
    assert_eq!(bundle.summary.tax_form_name, "CRA GIFI (T2 Schedule 125)");
    assert!(bundle.summary.trial_balance.is_balanced);
    assert!(bundle.files.iter().any(|f| f.filename == "gifi_summary_2026.csv"));
    assert!(bundle.files.iter().any(|f| f.filename == "gst_hst_summary_2026.csv"));
    assert!(!bundle.files.iter().any(|f| f.filename == "t2125_summary_2026.csv"));

    let gifi = file_by_name(&bundle.files, "gifi_summary_2026.csv");
    assert!(gifi.content.contains("GIFI Code,Description,Amount (CAD)"));
    assert!(gifi.content.contains("8523,\"Meals and entertainment\",106.50"));
    assert!(gifi.content.contains("8810,\"Office expenses\",1000.00"));
}

#[test]
fn cpa_export_us_schedule_c_and_doc_drive_fallback() {
    let conn = setup_book(
        "us_sp",
        "Hudson Valley Consulting",
        "US",
        "NY",
        "USD",
        "sole_prop",
        false,
        800_000,
    );

    // Add a custom US expense account explicitly using IRS Schedule C Line 8 (Advertising)
    conn.execute(
        r#"INSERT INTO accounts
           (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
            deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
            is_system, archived, created_at, updated_at)
           VALUES ('us_sp:8008', 'us_sp', '8008', 'Advertising', 'expense', 'operating', 'debit', '8',
                   1, 0, 100, 0, 0, 0, 0, ?, ?)"#,
        &[NOW.into(), NOW.into()],
    )
    .unwrap();

    // Revenue
    post_inc(&conn, "us_sp", "us-inc-1", "2026-04-01", 2_500_000, "Advisory fee");

    // Expense on native Schedule C line 8
    post_exp(
        &conn,
        "us_sp",
        "us-exp-adv",
        "2026-04-12",
        45_000,
        "8008",
        "Search ads",
        Some("drv_us_ads"),
    );
    // Expense on default account 8810 (auto-mapped to Schedule C line 18 Office expense)
    post_exp(
        &conn,
        "us_sp",
        "us-exp-off",
        "2026-05-03",
        30_000,
        "8810",
        "Desk chair",
        Some("drv_us_desk"),
    );
    // Meals on default account 8523 (auto-mapped to Schedule C line 24b Meals 50%)
    post_exp(
        &conn,
        "us_sp",
        "us-exp-meal",
        "2026-05-09",
        12_000,
        "8523",
        "Partner lunch",
        Some("drv_us_meal"),
    );

    // Also verify Drive ID fallback via source_doc_id -> jm_module_docs.drive_file_id
    conn.execute(
        r#"INSERT INTO jm_module_docs
           (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
            doc_date, subtotal_cents, tax_cents, total_cents, paid_cents, currency, summary,
            drive_file_id, payload_json, created_at, updated_at)
           VALUES ('doc-bill-1', 'us_sp', 'mod-recurring', 'bill', 'BILL-1', 'paid', 1, 1,
                   '2026-06-01', 20000, 0, 20000, 20000, 'USD', 'Software', 'drv_from_doc_999', '{}', ?, ?)"#,
        &[NOW.into(), NOW.into()],
    )
    .unwrap();
    let linked_tx = JournalEntryInput {
        id: "us-exp-linked".to_string(),
        book_id: "us_sp".to_string(),
        entry_kind: "expense".to_string(),
        date: "2026-06-01".to_string(),
        status: "posted".to_string(),
        memo: "Annual tool".to_string(),
        contact_id: None,
        source_module_id: Some("mod-recurring".to_string()),
        source_doc_id: Some("doc-bill-1".to_string()),
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 0,
        lines: vec![
            JournalLineInput {
                id: None,
                account: "8811".to_string(),
                debit_cents: 20_000,
                credit_cents: 0,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Annual tool".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1000".to_string(),
                debit_cents: 0,
                credit_cents: 20_000,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Bank payment".to_string(),
            },
        ],
    };
    post_journal_entry(&conn, &linked_tx, "test-dev", NOW, true).unwrap();

    let bundle = generate_cpa_export_bundle(&conn, "us_sp", 2026, AS_OF).unwrap();
    assert_eq!(bundle.summary.tax_form_name, "IRS Schedule C");
    assert!(bundle.summary.gst_hst.is_none());
    assert!(bundle.summary.trial_balance.is_balanced);
    assert!(!bundle.files.iter().any(|f| f.filename == "gst_hst_summary_2026.csv"));

    let sched_c = file_by_name(&bundle.files, "schedule_c_summary_2026.csv");
    assert!(sched_c.content.contains("Schedule C Line,Description,Amount (USD)"));
    assert!(sched_c.content.contains("8,\"Advertising\",450.00"));
    assert!(sched_c.content.contains("18,\"Office expense\",300.00"));
    assert!(sched_c.content.contains("24,\"Supplies\",200.00"));
    assert!(sched_c.content.contains("24b,\"Meals (50%)\",60.00"));

    let gl = file_by_name(&bundle.files, "general_ledger_2026.csv");
    assert!(gl
        .content
        .contains("https://drive.google.com/file/d/drv_from_doc_999/view"));
    assert_eq!(bundle.summary.audit_findings.missing_receipt_count, 0);
}

#[test]
fn what_if_hire_employee_ca_and_us_runway_precision() {
    // CA ON book: $30,000 opening cash; 3 expenses of $2,000 over last 90 days => -$2,000/mo avg net cash flow
    // Before hire: cash = $24,000 (3,000,000 - 600,000), burn = $2,000/mo => runwayBefore = 12.0 months
    let conn = setup_book(
        "hire_ca",
        "Ontario Co",
        "CA",
        "ON",
        "CAD",
        "corporation",
        false,
        3_000_000,
    );
    post_exp(&conn, "hire_ca", "e1", "2026-09-10", 200_000, "8810", "Rent Sep", None);
    post_exp(&conn, "hire_ca", "e2", "2026-10-10", 200_000, "8810", "Rent Oct", None);
    post_exp(&conn, "hire_ca", "e3", "2026-11-10", 200_000, "8810", "Rent Nov", None);

    let res = run_what_if_scenario(
        &conn,
        "hire_ca",
        &json!({
            "scenario": "hire_employee",
            "annualSalaryCents": 6_000_000,
            "province": "ON",
            "frequency": "monthly"
        }),
        AS_OF,
    )
    .unwrap();

    // Cross-check directly against statutory payroll engine
    let expected_slip = calculate_statutory_payslip_cents(
        &PayrollRequest {
            country: "CA".to_string(),
            province: Some("ON".to_string()),
            state: None,
            frequency: "monthly".to_string(),
            pay_date: AS_OF.to_string(),
            gross_pay: 5000.0,
            one_time: None,
            periods_in_year: None,
            remaining_periods: None,
            ytd: None,
            td1: None,
            w4: None,
            local_tax_code: None,
            pensionable_months: None,
        },
        0,
    )
    .unwrap();

    assert_eq!(res["scenario"], "hire_employee");
    assert_eq!(res["currentCashCents"], 2_400_000);
    assert_eq!(res["cashFlow90DaysCents"], -600_000);
    assert_eq!(res["avgMonthlyNetCashFlowBeforeCents"], -200_000);
    assert_eq!(res["monthlyGrossCents"], expected_slip.gross_cents);
    assert_eq!(res["monthlyEmployerContribCents"], expected_slip.employer_contrib_cents);
    assert_eq!(res["monthlyAdditionalOutflowCents"], expected_slip.total_expense_cents);
    assert_eq!(res["runwayMonthsBefore"], 12.0);

    let expected_burn_after = 200_000 + expected_slip.total_expense_cents;
    let expected_runway_after = ((2_400_000_f64 / expected_burn_after as f64) * 100.0).round() / 100.0;
    assert_eq!(res["runwayMonthsAfter"], expected_runway_after);
    assert_eq!(res["riskLevel"], "medium");

    // US NY book: cash-flow positive before hire (+$1,000/mo), biweekly $6,000/mo hire flips it negative
    let us_conn = setup_book(
        "hire_us",
        "NY Studio",
        "US",
        "NY",
        "USD",
        "sole_prop",
        false,
        2_000_000,
    );
    post_inc(&us_conn, "hire_us", "u-inc-1", "2026-10-05", 300_000, "Retainer");

    let us_res = run_what_if_scenario(
        &us_conn,
        "hire_us",
        &json!({
            "scenario": "hire_employee",
            "monthlyGrossCents": 600_000,
            "state": "NY",
            "frequency": "biweekly"
        }),
        AS_OF,
    )
    .unwrap();
    assert_eq!(us_res["country"], "US");
    assert_eq!(us_res["region"], "NY");
    assert_eq!(us_res["currentCashCents"], 2_300_000);
    assert_eq!(us_res["avgMonthlyNetCashFlowBeforeCents"], 100_000);
    assert!(us_res["runwayMonthsBefore"].is_null());
    assert!(us_res["runwayMonthsAfter"].as_f64().unwrap() > 0.0);
    assert!(
        us_res["monthlyEmployerContribCents"].as_i64().unwrap() > 0,
        "US employer FICA contributions must be positive"
    );
}

#[test]
fn what_if_compare_gst_quick_vs_regular_matches_golden_math() {
    let conn = setup_book(
        "gst_cmp",
        "ON Bakery",
        "CA",
        "ON",
        "CAD",
        "sole_prop",
        true,
        500_000,
    );

    // $100,000 taxable revenue + $13,000 HST = $113,000 gross sales
    post_inc(&conn, "gst_cmp", "g-inc-1", "2026-05-01", 11_300_000, "Annual sales");

    // Expenses yielding exactly $2,500 ITC: $2,500 / 0.13 => net + tax, or post explicit journal entry
    let exp_with_2500_itc = JournalEntryInput {
        id: "g-exp-1".to_string(),
        book_id: "gst_cmp".to_string(),
        entry_kind: "expense".to_string(),
        date: "2026-06-01".to_string(),
        status: "posted".to_string(),
        memo: "Ingredients & supplies".to_string(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 250_000,
        lines: vec![
            JournalLineInput {
                id: None,
                account: "8811".to_string(),
                debit_cents: 1_923_077,
                credit_cents: 0,
                tax_code: "TAX".to_string(),
                tax_rate_bps: 1300,
                report_line_at_entry: "8811".to_string(),
                contact_id: None,
                description: "Supplies".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1200".to_string(),
                debit_cents: 250_000,
                credit_cents: 0,
                tax_code: "ITC".to_string(),
                tax_rate_bps: 1300,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "ITC".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1000".to_string(),
                debit_cents: 0,
                credit_cents: 2_173_077,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Bank".to_string(),
            },
        ],
    };
    post_journal_entry(&conn, &exp_with_2500_itc, "test-dev", NOW, true).unwrap();

    let res = run_what_if_scenario(
        &conn,
        "gst_cmp",
        &json!({ "scenario": "compare_gst_quick_vs_regular", "year": 2026 }),
        AS_OF,
    )
    .unwrap();

    assert_eq!(res["taxableRevenueCents"], 10_000_000);
    assert_eq!(res["hstCollectedCents"], 1_300_000);
    assert_eq!(res["grossTaxableSalesCents"], 11_300_000);
    assert_eq!(res["itcTotalCents"], 250_000);
    // Golden: ON 113,000 * 0.088 = 9,944.00 vs regular 13,000 - 2,500 = 10,500.00 -> savings 556.00
    assert_eq!(res["quickPayableCents"], 994_400);
    assert_eq!(res["regularPayableCents"], 1_050_000);
    assert_eq!(res["recommendedMethod"], "quick");
    assert_eq!(res["estimatedSavingsCents"], 55_600);
    assert_eq!(res["eligibleUnder400kThreshold"], true);

    // Add large ITC expense ($15,000 ITC) so regular method beats quick method
    let big_itc_exp = JournalEntryInput {
        id: "g-exp-big".to_string(),
        book_id: "gst_cmp".to_string(),
        entry_kind: "expense".to_string(),
        date: "2026-07-01".to_string(),
        status: "posted".to_string(),
        memo: "Heavy equipment".to_string(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 1_500_000,
        lines: vec![
            JournalLineInput {
                id: None,
                account: "8810".to_string(),
                debit_cents: 11_538_462,
                credit_cents: 0,
                tax_code: "TAX".to_string(),
                tax_rate_bps: 1300,
                report_line_at_entry: "8810".to_string(),
                contact_id: None,
                description: "Equipment".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1200".to_string(),
                debit_cents: 1_500_000,
                credit_cents: 0,
                tax_code: "ITC".to_string(),
                tax_rate_bps: 1300,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "ITC".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1000".to_string(),
                debit_cents: 0,
                credit_cents: 13_038_462,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Bank".to_string(),
            },
        ],
    };
    post_journal_entry(&conn, &big_itc_exp, "test-dev", NOW, true).unwrap();

    let res_reg = run_what_if_scenario(
        &conn,
        "gst_cmp",
        &json!({ "scenario": "compare_gst_quick_vs_regular", "year": 2026 }),
        AS_OF,
    )
    .unwrap();
    // Regular = 13,000 - 17,500 = -4,500 (-450,000 cents refund); Quick = +9,944 (994,400 cents)
    assert_eq!(res_reg["regularPayableCents"], -450_000);
    assert_eq!(res_reg["quickPayableCents"], 994_400);
    assert_eq!(res_reg["recommendedMethod"], "regular");
    assert_eq!(res_reg["estimatedSavingsCents"], 1_444_400);
}

#[test]
fn what_if_equipment_purchase_and_rpc_dispatch() {
    let db_path = std::env::temp_dir().join(format!(
        "obb_cfo_export_test_{}.sqlite",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&db_path);
    let db_str = db_path.to_str().unwrap();

    let created: Value = serde_json::from_str(&invoke_json(
        Some(db_str),
        &json!({
            "method": "book.create",
            "params": {
                "bookId": "rpc_b1",
                "name": "RPC Test Book",
                "country": "CA",
                "region": "ON",
                "currency": "CAD",
                "taxRegistered": true,
                "openingBankCents": 2_500_000,
                "now": NOW
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(created["ok"], true);

    // Post a credit card purchase ($2,000 = 200,000 cents owing on 2000) and an open invoice due in 10 days ($5,000 = 500,000 cents)
    let cc_tx: Value = serde_json::from_str(&invoke_json(
        Some(db_str),
        &json!({
            "method": "ledger.postJournal",
            "params": {
                "id": "tx-cc-1",
                "bookId": "rpc_b1",
                "entryKind": "expense",
                "date": "2026-11-15",
                "memo": "Card balance",
                "taxCents": 0,
                "lines": [
                    { "account": "8810", "debitCents": 200_000, "creditCents": 0 },
                    { "account": "2000", "debitCents": 0, "creditCents": 200_000 }
                ]
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(cc_tx["ok"], true);

    let inv_res: Value = serde_json::from_str(&invoke_json(
        Some(db_str),
        &json!({
            "method": "moduleDoc.upsert",
            "params": {
                "id": "inv-soon",
                "bookId": "rpc_b1",
                "moduleId": "mod-invoicing",
                "docType": "invoice",
                "docNumber": "INV-SOON",
                "docDate": "2026-11-01",
                "dueDate": "2026-12-01",
                "subtotalCents": 500_000,
                "taxCents": 0,
                "totalCents": 500_000,
                "currency": "CAD",
                "summary": "Due in 10 days",
                "requireEnabledModule": false
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(inv_res["ok"], true);
    let trans_res: Value = serde_json::from_str(&invoke_json(
        Some(db_str),
        &json!({
            "method": "moduleDoc.transitionStatus",
            "params": {
                "bookId": "rpc_b1",
                "docId": "inv-soon",
                "targetStatus": "issued"
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(trans_res["ok"], true);

    // Call cfo.whatIf for equipment_purchase ($10,000 pre-tax, ON default 13% HST)
    let whatif_res: Value = serde_json::from_str(&invoke_json(
        Some(db_str),
        &json!({
            "method": "cfo.whatIf",
            "params": {
                "bookId": "rpc_b1",
                "asOfDate": AS_OF,
                "scenario": "equipment_purchase",
                "purchaseCents": 1_000_000
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(whatif_res["ok"], true);
    let d = &whatif_res["data"];
    assert_eq!(d["scenario"], "equipment_purchase");
    assert_eq!(d["preTaxPurchaseCents"], 1_000_000);
    assert_eq!(d["salesTaxCents"], 130_000);
    assert_eq!(d["itcDeductionCents"], 130_000);
    assert_eq!(d["grossOutflowCents"], 1_130_000);
    assert_eq!(d["netCashOutflowCents"], 1_000_000);
    assert_eq!(d["cashBeforeCents"], 2_500_000);
    assert_eq!(d["cashAfterPurchaseCents"], 1_370_000);
    assert_eq!(d["cashAfterItcRecoveryCents"], 1_500_000);
    assert_eq!(d["projectedCash30DaysBeforeCents"], 2_800_000);
    assert_eq!(d["projectedCash30DaysAfterCents"], 1_670_000);
    assert_eq!(d["projectedCash30DaysAfterItcCents"], 1_800_000);
    assert_eq!(d["cashBufferDelta30DaysCents"], -1_130_000);
    assert_eq!(d["riskLevel"], "low");

    // Also verify cfo.cpaExport over RPC
    let export_res: Value = serde_json::from_str(&invoke_json(
        Some(db_str),
        &json!({
            "method": "cfo.cpaExport",
            "params": {
                "bookId": "rpc_b1",
                "year": 2026,
                "asOfDate": AS_OF
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(export_res["ok"], true);
    assert_eq!(export_res["data"]["summary"]["trialBalance"]["isBalanced"], true);
    assert!(export_res["data"]["files"].as_array().unwrap().len() >= 4);

    // Unregistered book equipment purchase: sales tax is non-recoverable (no ITC) and overdraft triggers high risk
    let unreg_conn = setup_book(
        "unreg_ca",
        "Small Contractor",
        "CA",
        "ON",
        "CAD",
        "sole_prop",
        false,
        500_000,
    );
    let unreg_res = run_what_if_scenario(
        &unreg_conn,
        "unreg_ca",
        &json!({
            "scenario": "equipment_purchase",
            "purchaseCents": 500_000,
            "taxRate": 0.13
        }),
        AS_OF,
    )
    .unwrap();
    assert_eq!(unreg_res["salesTaxCents"], 65_000);
    assert_eq!(unreg_res["itcDeductionCents"], 0);
    assert_eq!(unreg_res["nonRecoverableTaxCents"], 65_000);
    assert_eq!(unreg_res["grossOutflowCents"], 565_000);
    assert_eq!(unreg_res["netCashOutflowCents"], 565_000);
    assert_eq!(unreg_res["cashAfterPurchaseCents"], -65_000);
    assert_eq!(unreg_res["riskLevel"], "high");

    let _ = std::fs::remove_file(&db_path);
}

#[test]
fn export_10k_transactions_within_15mib_budget() {
    use obb_core::sqlite::SqlParam;
    const MAX_EXPORT_BYTES: usize = 15 * 1024 * 1024;
    let conn = setup_book(
        "perf_10k",
        "10k Tx Export Budget Book",
        "CA",
        "ON",
        "CAD",
        "corp",
        true,
        1_000_000,
    );
    let get_acct = |code: &str| -> String {
        let rows = conn
            .query_json_rows(
                "SELECT id FROM accounts WHERE book_id = ?1 AND code = ?2",
                &[SqlParam::from("perf_10k"), SqlParam::from(code)],
            )
            .unwrap();
        rows[0]["id"].as_str().unwrap().to_string()
    };
    let exp_acct = get_acct("8810");
    let itc_acct = get_acct("1200");
    let bank_acct = get_acct("1000");

    conn.exec_batch("BEGIN IMMEDIATE;").unwrap();
    for i in 0..10_000usize {
        let tx_id = format!("tx-perf-{i:05}");
        let month = (i % 12) + 1;
        let day = (i % 28) + 1;
        let date = format!("2026-{month:02}-{day:02}");
        conn.execute(
            "INSERT INTO transactions (id, book_id, entry_kind, date, status, memo, provenance_json, total_cents, tax_cents, created_at, updated_at)
             VALUES (?1, 'perf_10k', 'expense', ?2, 'posted', ?3, '{}', 11300, 1300, ?4, ?4)",
            &[
                SqlParam::from(tx_id.as_str()),
                SqlParam::from(date.as_str()),
                SqlParam::from(format!("Vendor #{i} supplies")),
                SqlParam::from(NOW),
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transaction_lines (id, transaction_id, line_no, account_id, debit_cents, credit_cents, tax_code, tax_rate_bps, report_line_at_entry, description)
             VALUES (?1, ?2, 0, ?3, 10000, 0, 'TAX', 1300, '8810', 'Supplies')",
            &[
                SqlParam::from(format!("tl-{i:05}-0")),
                SqlParam::from(tx_id.as_str()),
                SqlParam::from(exp_acct.as_str()),
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transaction_lines (id, transaction_id, line_no, account_id, debit_cents, credit_cents, tax_code, tax_rate_bps, report_line_at_entry, description)
             VALUES (?1, ?2, 1, ?3, 1300, 0, 'ITC', 1300, '', 'HST ITC')",
            &[
                SqlParam::from(format!("tl-{i:05}-1")),
                SqlParam::from(tx_id.as_str()),
                SqlParam::from(itc_acct.as_str()),
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transaction_lines (id, transaction_id, line_no, account_id, debit_cents, credit_cents, tax_code, tax_rate_bps, report_line_at_entry, description)
             VALUES (?1, ?2, 2, ?3, 0, 11300, '', 0, '', 'Bank')",
            &[
                SqlParam::from(format!("tl-{i:05}-2")),
                SqlParam::from(tx_id.as_str()),
                SqlParam::from(bank_acct.as_str()),
            ],
        )
        .unwrap();
    }
    conn.exec_batch("COMMIT;").unwrap();

    let exported = conn.serialize().unwrap();
    assert!(
        !exported.is_empty() && exported.len() <= MAX_EXPORT_BYTES,
        "10,000-tx serialized SQLite export ({} bytes) exceeded 15 MiB budget ({} bytes)",
        exported.len(),
        MAX_EXPORT_BYTES
    );
    eprintln!("10,000-tx export size: {} bytes ({:.2} MiB)", exported.len(), exported.len() as f64 / (1024.0 * 1024.0));
}
