use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, build_income_journal_input,
    create_book_with_defaults, post_journal_entry, JournalEntryInput, JournalLineInput,
};
use obb_core::money::Cents;
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tax_vault::compute_safe_to_spend;
use obb_core::taxpack::active_taxpack;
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

#[allow(clippy::too_many_arguments)]
fn post_exp(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    date: &str,
    gross_cents: i64,
    account: &str,
    payment_account: &str,
    memo: &str,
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
        payment_account,
        None,
        memo,
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(conn, &entry, "test-dev", NOW, true).unwrap();
}

fn post_plain_income(conn: &DbConn, book_id: &str, tx_id: &str, date: &str, cents: i64) {
    let entry = JournalEntryInput {
        id: tx_id.to_string(),
        book_id: book_id.to_string(),
        entry_kind: "income".to_string(),
        date: date.to_string(),
        status: "posted".to_string(),
        memo: "Service revenue".to_string(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 0,
        lines: vec![
            JournalLineInput {
                id: None,
                account: "1000".to_string(),
                debit_cents: cents,
                credit_cents: 0,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Cash received".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "4000".to_string(),
                debit_cents: 0,
                credit_cents: cents,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Revenue".to_string(),
            },
        ],
    };
    post_journal_entry(conn, &entry, "test-dev", NOW, true).unwrap();
}

#[test]
fn ca_on_sole_prop_with_meals_50pct_self_employed_cpp_and_cra_installments() {
    let conn = setup_book(
        "b-ca-sp",
        "Maple Sole Prop",
        "CA",
        "ON",
        "CAD",
        "sole_prop",
        true,
        5_000_000, // $50,000.00 opening bank
    );

    // Extra unarchived savings bank ($10,000) and archived bank ($99,999, must be excluded).
    conn.execute(
        r#"INSERT INTO accounts
           (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
            deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
            is_system, archived, created_at, updated_at)
           VALUES
           ('b-ca-sp:1010', 'b-ca-sp', '1010', 'Tax Reserve Savings', 'asset', 'bank', 'debit', '', 0, 0, 100, 1000000, 1000000, 0, 0, ?, ?),
           ('b-ca-sp:1099', 'b-ca-sp', '1099', 'Closed Bank', 'asset', 'bank', 'debit', '', 0, 0, 100, 9999900, 9999900, 0, 1, ?, ?)"#,
        &[NOW.into(), NOW.into(), NOW.into(), NOW.into()],
    )
    .unwrap();

    // Revenue: $100,000.00 + 13% ON HST ($13,000.00) = $113,000.00 gross into 1000
    post_inc(&conn, "b-ca-sp", "tx-inc-1", "2026-06-15", 11_300_000, "Client retainer");

    // Prior-year revenue in 2025 must NOT enter 2026 YTD taxable profit
    post_inc(&conn, "b-ca-sp", "tx-inc-2025", "2025-12-20", 1_130_000, "2025 income");

    // Meals & Entertainment (8523, meals_percent=50): $2,000.00 net + $260.00 HST
    // (ITC only 50% = $130, expense $2,130) = $2,260.00 paid from 1000
    post_exp(&conn, "b-ca-sp", "tx-meal-1", "2026-07-10", 226_000, "8523", "1000", "Client dinner");

    // Office supplies (8810, 100%): $9,000.00 net + $1,170.00 ITC = $10,170.00 paid via Credit Card 2000
    post_exp(&conn, "b-ca-sp", "tx-off-1", "2026-08-05", 1_017_000, "8810", "2000", "Office equipment");

    // Unremitted payroll liability (2300 = $1,000.00) & Wages (9060 = $4,000.00), $3,000.00 paid from bank
    post_journal_entry(
        &conn,
        &JournalEntryInput {
            id: "tx-pay-1".to_string(),
            book_id: "b-ca-sp".to_string(),
            entry_kind: "payroll".to_string(),
            date: "2026-10-31".to_string(),
            status: "posted".to_string(),
            memo: "Assistant payroll".to_string(),
            contact_id: None,
            source_module_id: None,
            source_doc_id: None,
            drive_file_id: None,
            source_proposal_id: None,
            provenance_json: "{}".to_string(),
            tax_cents: 0,
            lines: vec![
                JournalLineInput {
                    id: None,
                    account: "9060".to_string(),
                    debit_cents: 400_000,
                    credit_cents: 0,
                    tax_code: String::new(),
                    tax_rate_bps: 0,
                    report_line_at_entry: String::new(),
                    contact_id: None,
                    description: "Gross wages".to_string(),
                },
                JournalLineInput {
                    id: None,
                    account: "1000".to_string(),
                    debit_cents: 0,
                    credit_cents: 300_000,
                    tax_code: String::new(),
                    tax_rate_bps: 0,
                    report_line_at_entry: String::new(),
                    contact_id: None,
                    description: "Net paid".to_string(),
                },
                JournalLineInput {
                    id: None,
                    account: "2300".to_string(),
                    debit_cents: 0,
                    credit_cents: 100_000,
                    tax_code: String::new(),
                    tax_rate_bps: 0,
                    report_line_at_entry: String::new(),
                    contact_id: None,
                    description: "CRA payroll withholdings".to_string(),
                },
            ],
        },
        "test-dev",
        NOW,
        true,
    )
    .unwrap();

    let rep = compute_safe_to_spend(&conn, "b-ca-sp", AS_OF).unwrap();

    // Cash = 50,000 + 10,000 (1010) + 113,000 + 11,300 (2025) - 2,260 - 3,000 = $179,040.00
    assert_eq!(rep.cash_cents, 17_904_000);
    assert_eq!(rep.credit_card_owing_cents, 1_017_000);

    // 2200 = 13,000 (2026) + 1,300 (2025) = 14,300; 1200 = 130 (meals half) + 1,170 = 1,300
    // -> net reserve = 13,000.00
    assert_eq!(rep.sales_tax_reserve_cents, 1_300_000);
    assert_eq!(rep.payroll_tax_reserve_cents, 100_000);

    // 2026 YTD profit: revenue $100,000 - (50% * $2,130 meals + $9,000 office + $4,000 wages)
    // = $85,935
    assert_eq!(rep.ytd_revenue_cents, 10_000_000);
    assert_eq!(rep.ytd_gross_expense_cents, 1_513_000);
    assert_eq!(rep.ytd_meals_disallowed_cents, 106_500);
    assert_eq!(rep.ytd_deductible_expense_cents, 1_406_500);
    assert_eq!(rep.ytd_taxable_profit_cents, 8_593_500);

    // Self-employed CPP capped at cpp_max_total * 2 = 4230.45 * 2 = $8,460.90 (846,090 cents)
    let ed = &active_taxpack().payroll.ca_editions["2026-jul"];
    let expected_cpp_cap = Cents::from_dollars(ed.cpp_max_total * 2.0).0;
    assert_eq!(expected_cpp_cap, 846_090);
    assert_eq!(rep.estimated_self_employment_tax_cents, 846_090);

    // Income tax on $85,935 using 2026-jul federal & ON brackets minus BPA:
    // Federal: 0.205 * 85935 - 3804 - 0.14 * 16452 = 17616.675 - 3804 - 2303.28 = 11509.39
    // ON:      0.0915 * 85935 - 2210 - 0.0505 * 12989 = 7863.0525 - 2210 - 655.9445 = 4997.11
    assert_eq!(rep.estimated_federal_income_tax_cents, 1_150_939);
    assert_eq!(rep.estimated_provincial_or_state_income_tax_cents, 499_711);
    assert_eq!(rep.estimated_income_tax_reserve_cents, 1_650_650);

    assert_eq!(
        rep.total_tax_reserve_cents,
        rep.sales_tax_reserve_cents
            + rep.payroll_tax_reserve_cents
            + rep.estimated_income_tax_reserve_cents
            + rep.estimated_self_employment_tax_cents
    );
    assert_eq!(
        rep.safe_to_spend_cents,
        rep.cash_cents - rep.credit_card_owing_cents - rep.total_tax_reserve_cents
    );
    assert_eq!(rep.estimated_mode, "ca_sole_prop_2026_jul");
    assert!(rep.quarterly_installment_required);
    assert_eq!(rep.next_tax_deadline_date.as_deref(), Some("2026-12-15"));
    assert_eq!(
        rep.installment_dates,
        vec!["2026-03-15", "2026-06-15", "2026-09-15", "2026-12-15"]
    );
    assert!(rep.headline_zh.contains("真正能放心花的是"));
    assert!(rep.headline_en.contains("safe to spend"));

    // Verify uncapped self-employed CPP when profit is $40,000 -> (40000 - 3500) * 11.9% = $4,343.50
    let conn_low = setup_book("b-ca-low", "Low Income", "CA", "ON", "CAD", "sole_prop", false, 0);
    post_plain_income(&conn_low, "b-ca-low", "tx-low", "2026-05-01", 4_000_000);
    let rep_low = compute_safe_to_spend(&conn_low, "b-ca-low", AS_OF).unwrap();
    assert_eq!(rep_low.estimated_self_employment_tax_cents, 434_350);
}

#[test]
fn ca_on_corporation_12_2pct_small_business_tax_and_other_provinces() {
    let conn = setup_book(
        "b-ca-corp",
        "NorthStar Inc.",
        "CA",
        "ON",
        "CAD",
        "corporation",
        false,
        2_000_000, // $20,000 opening bank
    );
    // $100,000.00 revenue, no expenses -> $100,000.00 profit
    post_plain_income(&conn, "b-ca-corp", "tx-c1", "2026-04-01", 10_000_000);

    let rep = compute_safe_to_spend(&conn, "b-ca-corp", AS_OF).unwrap();
    assert_eq!(rep.estimated_mode, "ca_ccpc_small_business");
    assert_eq!(rep.estimated_self_employment_tax_cents, 0);
    assert_eq!(rep.estimated_federal_income_tax_cents, 900_000); // 9.0%
    assert_eq!(rep.estimated_provincial_or_state_income_tax_cents, 320_000); // 3.2% ON
    assert_eq!(rep.estimated_income_tax_reserve_cents, 1_220_000); // 12.2%
    assert_eq!(rep.total_tax_reserve_cents, 1_220_000);
    assert_eq!(rep.cash_cents, 12_000_000);
    assert_eq!(rep.safe_to_spend_cents, 12_000_000 - 1_220_000);
    assert_eq!(rep.next_tax_deadline_date.as_deref(), Some("2027-03-31"));

    // Verify BC (11.0%), AB (11.0%), QC (12.2%), SK (default 12.0%)
    for (prov, expected_cents) in [("BC", 1_100_000), ("AB", 1_100_000), ("QC", 1_220_000), ("SK", 1_200_000)] {
        conn.execute(
            "UPDATE books SET region = ? WHERE id = ?",
            &[prov.into(), "b-ca-corp".into()],
        )
        .unwrap();
        let r = compute_safe_to_spend(&conn, "b-ca-corp", AS_OF).unwrap();
        assert_eq!(r.estimated_income_tax_reserve_cents, expected_cents, "province {prov}");
    }
}

#[test]
fn us_ca_sole_prop_se_tax_pub15t_state_and_irs_calendar() {
    let conn = setup_book(
        "b-us-sp",
        "Golden Gate Consulting",
        "US",
        "CA",
        "USD",
        "sole_prop",
        false,
        0,
    );
    // $100,000.00 revenue, zero expenses
    post_plain_income(&conn, "b-us-sp", "tx-us-1", "2026-09-01", 10_000_000);

    let rep = compute_safe_to_spend(&conn, "b-us-sp", AS_OF).unwrap();
    assert_eq!(rep.estimated_mode, "us_sole_prop_se_pub15t");
    // SE Tax = 100,000 * 92.35% * 15.3% = $14,129.55 (1,412,955 cents)
    assert_eq!(rep.estimated_self_employment_tax_cents, 1_412_955);

    // After 50% SE deduction ($7,064.775): AGI = $92,935.225
    // Pub 15-T single adjustment = $8,600 -> adjusted = $84,335.225
    // Bracket 57,900..113,200: 5,800 + (84,335.225 - 57,900) * 0.22 = $11,615.75
    assert_eq!(rep.estimated_federal_income_tax_cents, 1_161_575);
    assert!(rep.estimated_provincial_or_state_income_tax_cents > 400_000);
    assert_eq!(
        rep.estimated_income_tax_reserve_cents,
        rep.estimated_federal_income_tax_cents + rep.estimated_provincial_or_state_income_tax_cents
    );
    assert!(rep.quarterly_installment_required);
    assert_eq!(
        rep.installment_dates,
        vec!["2026-04-15", "2026-06-15", "2026-09-15", "2027-01-15"]
    );
    assert_eq!(rep.next_tax_deadline_date.as_deref(), Some("2027-01-15"));

    // Verify Social Security wage base cap ($176,100) when profit reaches $300,000
    post_plain_income(&conn, "b-us-sp", "tx-us-2", "2026-10-01", 20_000_000);
    let rep_hi = compute_safe_to_spend(&conn, "b-us-sp", AS_OF).unwrap();
    // SE earnings = 300,000 * 0.9235 = 277,050
    // SS capped at 176,100 * 12.4% = 21,836.40
    // Medicare = 277,050 * 2.9% = 8,034.45
    // Add Medicare = (277,050 - 200,000) * 0.9% = 693.45
    // Total = 30,564.30 -> 3,056,430 cents
    assert_eq!(rep_hi.estimated_self_employment_tax_cents, 3_056_430);
}

#[test]
fn loss_profit_zero_income_tax_and_generic_conservative_mode() {
    let conn = setup_book(
        "b-loss",
        "Early Stage Studio",
        "CA",
        "ON",
        "CAD",
        "sole_prop",
        true,
        1_500_000, // $15,000.00
    );
    // Revenue $5,000 + $650 HST
    post_inc(&conn, "b-loss", "tx-l-inc", "2026-03-01", 565_000, "Small sale");
    // Expense $12,000 + $1,560 ITC on bank -> ITC ($1,560) > collected ($650), so net sales tax = 0!
    post_exp(&conn, "b-loss", "tx-l-exp", "2026-04-01", 1_356_000, "8810", "1000", "Gear");

    let rep = compute_safe_to_spend(&conn, "b-loss", AS_OF).unwrap();
    assert_eq!(rep.ytd_taxable_profit_cents, -700_000); // -$7,000 loss
    assert_eq!(rep.estimated_income_tax_reserve_cents, 0);
    assert_eq!(rep.estimated_self_employment_tax_cents, 0);
    assert_eq!(rep.sales_tax_reserve_cents, 0); // max(0, 650 - 1560) = 0
    assert!(!rep.quarterly_installment_required);
    assert_eq!(rep.cash_cents, 1_500_000 + 565_000 - 1_356_000);
    assert_eq!(rep.safe_to_spend_cents, rep.cash_cents);

    // Other country -> generic_conservative (25%)
    let conn_uk = setup_book(
        "b-uk",
        "London Design Ltd",
        "GB",
        "LDN",
        "GBP",
        "sole_prop",
        false,
        1_000_000,
    );
    post_plain_income(&conn_uk, "b-uk", "tx-uk-1", "2026-05-01", 4_000_000); // £40,000 profit
    let rep_uk = compute_safe_to_spend(&conn_uk, "b-uk", AS_OF).unwrap();
    assert_eq!(rep_uk.estimated_mode, "generic_conservative");
    assert_eq!(rep_uk.estimated_income_tax_reserve_cents, 1_000_000); // 25% of £40,000
    assert_eq!(rep_uk.estimated_self_employment_tax_cents, 0);
    assert!(rep_uk.headline_en.contains("£"));
}

#[test]
fn rpc_cfo_safe_to_spend_end_to_end() {
    let dir = std::env::temp_dir();
    let db_path = dir.join(format!("obb_tax_vault_rpc_{}.sqlite", std::process::id()));
    let _ = std::fs::remove_file(&db_path);
    let path_str = db_path.to_str().unwrap();

    let create_res: Value = serde_json::from_str(&invoke_json(
        Some(path_str),
        &json!({
            "method": "book.create",
            "params": {
                "bookId": "rpc-book",
                "name": "RPC Vault Test",
                "country": "CA",
                "region": "ON",
                "currency": "CAD",
                "taxRegistered": true,
                "openingBankCents": 10_000_000,
                "now": NOW
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(create_res["ok"], true);

    let post_res: Value = serde_json::from_str(&invoke_json(
        Some(path_str),
        &json!({
            "method": "ledger.postJournal",
            "params": {
                "now": NOW,
                "entry": {
                    "id": "tx-rpc-1",
                    "bookId": "rpc-book",
                    "entryKind": "income",
                    "date": "2026-07-15",
                    "memo": "Consulting fee",
                    "taxCents": 650_000,
                    "lines": [
                        { "account": "1000", "debitCents": 5_650_000 },
                        { "account": "4000", "creditCents": 5_000_000 },
                        { "account": "2200", "creditCents": 650_000 }
                    ]
                }
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(post_res["ok"], true);

    let rpc_res: Value = serde_json::from_str(&invoke_json(
        Some(path_str),
        &json!({
            "method": "cfo.safeToSpend",
            "params": {
                "bookId": "rpc-book",
                "asOfDate": AS_OF
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(rpc_res["ok"], true);
    let data = &rpc_res["data"];
    assert_eq!(data["bookId"], "rpc-book");
    assert_eq!(data["cashCents"], 15_650_000);
    assert_eq!(data["salesTaxReserveCents"], 650_000);
    assert_eq!(data["ytdTaxableProfitCents"], 5_000_000);
    assert_eq!(data["estimatedSelfEmploymentTaxCents"], 553_350); // (50,000 - 3,500) * 11.9%
    assert_eq!(data["quarterlyInstallmentRequired"], true);
    assert_eq!(data["nextTaxDeadlineDate"], "2026-12-15");
    assert_eq!(
        data["safeToSpendCents"].as_i64().unwrap(),
        data["cashCents"].as_i64().unwrap()
            - data["creditCardOwingCents"].as_i64().unwrap()
            - data["totalTaxReserveCents"].as_i64().unwrap()
    );
    assert!(!data["headlineZh"].as_str().unwrap().is_empty());
    assert!(!data["headlineEn"].as_str().unwrap().is_empty());
    assert_eq!(data["breakdown"].as_array().unwrap().len(), 5);

    let bad_date: Value = serde_json::from_str(&invoke_json(
        Some(path_str),
        &json!({
            "method": "cfo.safeToSpend",
            "params": {
                "bookId": "rpc-book",
                "asOfDate": "2026-99-99"
            }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(bad_date["ok"], false);

    let _ = std::fs::remove_file(&db_path);
}
