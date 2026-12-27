//! 用途：验证 Sample Kitchen Co 同构账本的新迁移、历史脏库幂等无损自愈与 CA 有限公司跨年财年（FY 10月底）报税净利润逐分一致。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::cfo_export::{fiscal_year_bounds, generate_cpa_export_bundle, run_what_if_scenario};
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, post_journal_entry,
    verify_and_repair_book_invariants, JournalEntryInput, JournalLineInput,
};
use obb_core::migrate_joshmoney::{heal_imported_joshmoney_books, migrate_joshmoney_book};
use obb_core::money::Cents;
use obb_core::oplog_sync::{apply_pulled_sync_batch, export_book_snapshot};
use obb_core::sqlite::DbConn;
use obb_core::tax_vault::compute_safe_to_spend;
use obb_core::tools::common::ToolContext;
use obb_core::tools::read::{get_tax_and_cashflow_status, query_ledger};
use serde_json::{json, Value};

const NOW: &str = "2026-11-24T12:00:00Z";
const AS_OF: &str = "2026-11-24";

fn sample_kitchen_fixture() -> Value {
    // Exact Sample Kitchen Co calendar-year 2026 sole_prop arithmetic:
    // Operating rev $51,671.66 (+$6,717.32 HST), exp $91,262.36 (+$4,200.00 ITC) -> net -$39,590.70
    // Equity draw $311,100.00, Loan $3,934.00, Non-op in $131,581.05, Non-op out $79,221.61, Asset $5,000+$650 ITC
    json!({
        "schemaVersion": 2,
        "bookId": "biz_jk",
        "baseSeq": 88,
        "tables": {
            "businesses": [{
                "id": "biz_jk", "name": "Sample Kitchen Co", "province": "ON", "country": "CA",
                "currency": "CAD", "gst_registered": 1, "tax_method": "regular",
                "legal_form": "sole_prop", "gst_account": "888888888RT0001",
                "fiscal_year_end_month": 12, "gst_reporting_period": "annual"
            }],
            "accounts": [{
                "id": "acc_td", "business_id": "biz_jk", "name": "TD Business Chequing",
                "type": "chequing", "opening_balance": 500000.00, "balance": 202470.06, "archived": 0
            }],
            "categories": [
                { "id": "cat_sales", "name": "Catering & Kitchen Sales", "t2125_line": "8000", "deductible": 0, "itc_eligible": 0, "meals_percent": null, "is_system": 1 },
                { "id": "cat_supplies", "name": "Kitchen Supplies & Ingredients", "t2125_line": "9130", "deductible": 1, "itc_eligible": 1, "meals_percent": 100, "is_system": 1 },
                { "id": "biz_jk-non-operating", "name": "Non-operating in (not on the tax return)", "t2125_line": null, "deductible": 1, "itc_eligible": 1, "meals_percent": null, "is_system": 0 },
                { "id": "biz_jk-non-operating-expense", "name": "Non-operating out (not on the tax return)", "t2125_line": null, "deductible": 1, "itc_eligible": 1, "meals_percent": null, "is_system": 0 }
            ],
            "contacts": [],
            "transactions": [
                { "id": "tx_rev", "account_id": "acc_td", "type": "income", "date": "2026-03-15", "memo": "Catering sales", "review_status": "confirmed" },
                { "id": "tx_exp", "account_id": "acc_td", "type": "expense", "date": "2026-04-10", "memo": "Kitchen ingredients & rent", "review_status": "confirmed" },
                { "id": "tx_eq_draw", "account_id": "acc_td", "type": "expense", "date": "2026-05-01", "memo": "Owner draw transfer", "review_status": "confirmed" },
                { "id": "tx_loan_in", "account_id": "acc_td", "type": "income", "date": "2026-05-12", "memo": "Line of credit advance", "review_status": "confirmed" },
                { "id": "tx_nonop_in", "account_id": "acc_td", "type": "income", "date": "2026-06-01", "memo": "Personal transfer in", "review_status": "confirmed" },
                { "id": "tx_nonop_out", "account_id": "acc_td", "type": "expense", "date": "2026-06-20", "memo": "Personal transfer out", "review_status": "confirmed" },
                { "id": "tx_oven", "account_id": "acc_td", "type": "expense", "date": "2026-07-05", "memo": "Commercial convection oven", "review_status": "confirmed" }
            ],
            "transaction_lines": [
                { "id": "l_rev", "transaction_id": "tx_rev", "category_id": "cat_sales", "amount": 51671.66, "tax_amount": 6717.32, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l_exp", "transaction_id": "tx_exp", "category_id": "cat_supplies", "amount": 91262.36, "tax_amount": 0.0, "itc_amount": 4200.00, "book_kind": "operating" },
                { "id": "l_eq_draw", "transaction_id": "tx_eq_draw", "category_id": "", "amount": 311100.00, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "equity" },
                { "id": "l_loan_in", "transaction_id": "tx_loan_in", "category_id": "", "amount": 3934.00, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "loan" },
                { "id": "l_nonop_in", "transaction_id": "tx_nonop_in", "category_id": "biz_jk-non-operating", "amount": 131581.05, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l_nonop_out", "transaction_id": "tx_nonop_out", "category_id": "biz_jk-non-operating-expense", "amount": 79221.61, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l_oven", "transaction_id": "tx_oven", "category_id": "cat_supplies", "amount": 5000.00, "tax_amount": 0.0, "itc_amount": 650.00, "book_kind": "asset" }
            ],
            "invoices": [], "invoice_lines": [], "merchant_rules": []
        }
    })
}

fn owner_ctx() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "owner".to_string() },
        now_iso: NOW.to_string(),
        device_id: "test-dev".to_string(),
        catalog: vec![],
    }
}

#[test]
fn fresh_migration_sample_kitchen_matches_05joshmoney_to_the_cent() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();

    let book_id = "jm-17a8cb7c-fresh";
    let report = migrate_joshmoney_book(&conn, book_id, &sample_kitchen_fixture(), "dev-jk", NOW, false).unwrap();
    assert!(report.all_balances_match, "fresh migration must reconcile: {report:?}");
    assert!(verify_and_repair_book_invariants(&conn, book_id, false).unwrap().ok);

    let b1500 = conn.query_i64("SELECT balance_cents FROM accounts WHERE id = ?", &[format!("{book_id}:1500").into()]).unwrap().unwrap();
    let b2400 = conn.query_i64("SELECT balance_cents FROM accounts WHERE id = ?", &[format!("{book_id}:2400").into()]).unwrap().unwrap();
    let b3200 = conn.query_i64("SELECT balance_cents FROM accounts WHERE id = ?", &[format!("{book_id}:3200").into()]).unwrap().unwrap();
    assert_eq!((b1500, b2400, b3200), (500_000, 393_400, 31_110_000));

    let bundle = generate_cpa_export_bundle(&conn, book_id, 2026, AS_OF).unwrap();
    assert!(bundle.summary.trial_balance.is_balanced);
    assert_eq!((bundle.summary.period_start.as_str(), bundle.summary.period_end.as_str()), ("2026-01-01", "2026-12-31"));
    assert_eq!((bundle.summary.revenue_cents, bundle.summary.expense_cents, bundle.summary.net_income_cents), (5_167_166, 9_126_236, -3_959_070));

    let gst = bundle.summary.gst_hst.as_ref().expect("CA GST/HST summary");
    assert_eq!(Cents::from_dollars(gst.line101).0, 5_167_166);
    assert_eq!(Cents::from_dollars(gst.line103).0, 671_732);
    assert_eq!(Cents::from_dollars(gst.line106).0, 485_000);

    let wi = run_what_if_scenario(&conn, book_id, &json!({ "scenario": "compare_gst_quick_vs_regular", "year": 2026 }), AS_OF).unwrap();
    assert_eq!(wi["taxableRevenueCents"].as_i64(), Some(5_167_166));
    assert_eq!(wi["hstCollectedCents"].as_i64(), Some(671_732));
    assert_eq!(wi["itcTotalCents"].as_i64(), Some(485_000));

    let vault = compute_safe_to_spend(&conn, book_id, AS_OF).unwrap();
    assert_eq!((vault.ytd_revenue_cents, vault.ytd_deductible_expense_cents, vault.ytd_taxable_profit_cents), (5_167_166, 9_126_236, -3_959_070));

    let q = query_ledger(&conn, book_id, &json!({ "scope": "transactions", "limit": 20 }), &owner_ctx()).unwrap();
    let items = q["items"].as_array().unwrap();
    let by_id = |id: &str| items.iter().find(|x| x["id"].as_str() == Some(id)).unwrap();
    assert_eq!(by_id("jm:tx_eq_draw")["categoryCode"].as_str(), Some("3200"));
    assert_eq!(by_id("jm:tx_eq_draw")["categoryName"].as_str(), Some("Owner Draws"));
    assert_eq!(by_id("jm:tx_eq_draw")["accountCode"].as_str(), Some("1010"));
    assert_eq!(by_id("jm:tx_eq_draw")["bookKind"].as_str(), Some("equity"));
    assert_eq!(by_id("jm:tx_loan_in")["categoryCode"].as_str(), Some("2400"));
    assert_eq!(by_id("jm:tx_loan_in")["categoryName"].as_str(), Some("Loans & Credit Lines"));
    assert_eq!(by_id("jm:tx_loan_in")["bookKind"].as_str(), Some("loan"));
    assert_eq!(by_id("jm:tx_oven")["categoryCode"].as_str(), Some("1500"));
    assert_eq!(by_id("jm:tx_oven")["categoryName"].as_str(), Some("Equipment & Fixed Assets"));

    assert_eq!(heal_imported_joshmoney_books(&conn).unwrap(), 0);
}

#[test]
fn dirty_legacy_sample_kitchen_self_heals_idempotently_with_zero_silent_writes_on_clean_books() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();

    create_book_with_defaults(&conn, "b-clean", "Clean Studio", "CA", "ON", "CAD", true, 100_000, NOW).unwrap();
    let clean_before = conn.serialize().unwrap();
    bootstrap_database(&conn).unwrap();
    assert_eq!(conn.serialize().unwrap(), clean_before, "clean book must incur 0 SQLite writes");

    let bid = "jm-17a8cb7c-dirty";
    create_book_with_defaults(&conn, bid, "Sample Kitchen Co", "CA", "ON", "CAD", true, 50_000_000, NOW).unwrap();
    conn.execute(
        "UPDATE books SET metadata_json = ? WHERE id = ?",
        &[json!({ "importedFrom": "joshmoney", "jmBusinessId": "biz_jk" }).to_string().into(), bid.into()],
    ).unwrap();

    let legacy_accounts = [
        ("4101", "Catering Sales", "revenue", "credit", "8000", 0i64, 0i64),
        ("4102", "Non-operating in (not on the tax return)", "revenue", "credit", "", 1, 1),
        ("4103", "Income (JoshMoney)", "revenue", "credit", "", 1, 1),
        ("6001", "Kitchen Supplies", "expense", "debit", "9130", 1, 1),
        ("6002", "非营业支出（不进税表）", "expense", "debit", "", 1, 1),
        ("6003", "Expense (JoshMoney)", "expense", "debit", "", 1, 1),
    ];
    for (code, name, kind, side, rline, ded, itc) in legacy_accounts {
        conn.execute(
            r#"INSERT INTO accounts (id, book_id, code, name, kind, sub_kind, normal_side, report_line, deductible,
                 itc_eligible, meals_percent, opening_balance_cents, balance_cents, is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'operating', ?, ?, ?, ?, 100, 0, 0, 0, 0, ?, ?)"#,
            &[format!("{bid}:{code}").into(), bid.into(), code.into(), name.into(), kind.into(), side.into(), rline.into(), ded.into(), itc.into(), NOW.into(), NOW.into()],
        ).unwrap();
    }

    let jl = |acc: &str, dr: i64, cr: i64| JournalLineInput {
        id: None, account: acc.to_string(), debit_cents: dr, credit_cents: cr,
        tax_code: String::new(), tax_rate_bps: 0, report_line_at_entry: String::new(),
        contact_id: None, description: String::new(),
    };
    let post = |id: &str, kind: &str, date: &str, prov: Value, tax: i64, lines: Vec<JournalLineInput>| {
        post_journal_entry(
            &conn,
            &JournalEntryInput {
                id: id.to_string(), book_id: bid.to_string(), entry_kind: kind.to_string(),
                date: date.to_string(), status: "posted".to_string(), memo: id.to_string(),
                contact_id: None, source_module_id: Some("joshmoney-import".to_string()),
                source_doc_id: None, drive_file_id: None, source_proposal_id: None,
                provenance_json: prov.to_string(), tax_cents: tax, lines,
            },
            "dev", NOW, false,
        ).unwrap();
    };

    post("jm:rev", "income", "2026-03-15", json!({"importedFrom":"joshmoney"}), 671_732,
         vec![jl("1000", 5_838_898, 0), jl("4101", 0, 5_167_166), jl("2200", 0, 671_732)]);
    post("jm:exp", "expense", "2026-04-10", json!({"importedFrom":"joshmoney"}), 420_000,
         vec![jl("6001", 9_126_236, 0), jl("1200", 420_000, 0), jl("1000", 0, 9_546_236)]);
    post("jm:eq", "expense", "2026-05-01", json!({"importedFrom":"joshmoney"}), 0,
         vec![jl("6003", 31_110_000, 0), jl("1000", 0, 31_110_000)]);
    post("jm:loan", "income", "2026-05-12", json!({"importedFrom":"joshmoney"}), 0,
         vec![jl("1000", 393_400, 0), jl("4103", 0, 393_400)]);
    post("jm:nonop_in", "income", "2026-06-01", json!({"importedFrom":"joshmoney"}), 0,
         vec![jl("1000", 13_158_105, 0), jl("4102", 0, 13_158_105)]);
    post("jm:nonop_out", "expense", "2026-06-20", json!({"importedFrom":"joshmoney"}), 0,
         vec![jl("6002", 7_922_161, 0), jl("1000", 0, 7_922_161)]);
    post("jm:oven", "expense", "2026-07-05", json!({"importedFrom":"joshmoney","bookKind":"asset"}), 65_000,
         vec![jl("6001", 500_000, 0), jl("1200", 65_000, 0), jl("1000", 0, 565_000)]);
    post("user:lunch", "expense", "2026-10-01", json!({"source":"obb-ui"}), 2_600,
         vec![jl("8523", 20_000, 0), jl("1200", 2_600, 0), jl("1000", 0, 22_600)]);

    conn.execute(
        r#"INSERT INTO jm_module_docs (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
             doc_date, subtotal_cents, tax_cents, total_cents, paid_cents, currency, summary, posted_transaction_id, payload_json, created_at, updated_at)
           VALUES ('jm-trip:1', ?, 'mod-mileage', 'mileage_claim', 'TRIP-1', 'archived', 1, 0, '2026-08-10', 5000, 0, 5000, 0, 'CAD', 'Historical trip', NULL, '{}', ?, ?)"#,
        &[bid.into(), NOW.into(), NOW.into()],
    ).unwrap();
    post("tx:doc:mile-2:v1", "mileage", "2026-09-01", json!({}), 0, vec![jl("9281", 3_000, 0), jl("3000", 0, 3_000)]);
    conn.execute(
        r#"INSERT INTO jm_module_docs (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
             doc_date, subtotal_cents, tax_cents, total_cents, paid_cents, currency, summary, posted_transaction_id, payload_json, created_at, updated_at)
           VALUES ('mile-2', ?, 'mod-mileage', 'mileage_claim', 'TRIP-2', 'issued', 1, 1, '2026-09-01', 3000, 0, 3000, 0, 'CAD', 'Posted trip', 'tx:doc:mile-2:v1', '{}', ?, ?)"#,
        &[bid.into(), NOW.into(), NOW.into()],
    ).unwrap();

    let dirty_snapshot = export_book_snapshot(&conn, bid, 10).unwrap();
    bootstrap_database(&conn).unwrap();

    let oplog_cnt = conn.query_i64("SELECT COUNT(*) FROM jm_oplog WHERE book_id = ?", &[bid.into()]).unwrap().unwrap();
    assert_eq!(oplog_cnt, 0, "self-heal must not flood jm_oplog");
    assert!(verify_and_repair_book_invariants(&conn, bid, false).unwrap().ok);
    let b1500 = conn.query_i64("SELECT balance_cents FROM accounts WHERE id = ?", &[format!("{bid}:1500").into()]).unwrap().unwrap();
    let b6001 = conn.query_i64("SELECT balance_cents FROM accounts WHERE id = ?", &[format!("{bid}:6001").into()]).unwrap().unwrap();
    assert_eq!((b1500, b6001), (500_000, 9_126_236));

    let bundle = generate_cpa_export_bundle(&conn, bid, 2026, AS_OF).unwrap();
    assert!(bundle.summary.trial_balance.is_balanced);
    assert_eq!((bundle.summary.revenue_cents, bundle.summary.expense_cents, bundle.summary.net_income_cents), (5_167_166, 9_144_236, -3_977_070));

    let vault = compute_safe_to_spend(&conn, bid, AS_OF).unwrap();
    assert_eq!((vault.ytd_revenue_cents, vault.ytd_deductible_expense_cents, vault.ytd_taxable_profit_cents), (5_167_166, 9_144_236, -3_977_070));

    let healed_bytes = conn.serialize().unwrap();
    assert_eq!(heal_imported_joshmoney_books(&conn).unwrap(), 0);
    bootstrap_database(&conn).unwrap();
    assert_eq!(conn.serialize().unwrap(), healed_bytes);

    let conn2 = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn2).unwrap();
    apply_pulled_sync_batch(&conn2, bid, Some(&dirty_snapshot), &[], 10, NOW).unwrap();
    let bundle2 = generate_cpa_export_bundle(&conn2, bid, 2026, AS_OF).unwrap();
    assert!(bundle2.summary.trial_balance.is_balanced);
    assert_eq!((bundle2.summary.revenue_cents, bundle2.summary.expense_cents, bundle2.summary.net_income_cents), (5_167_166, 9_144_236, -3_977_070));
}

#[test]
fn ca_corporation_october_fiscal_year_sample_kitchen_exact_minus_62746_78() {
    assert_eq!(fiscal_year_bounds(10, 2026), ("2025-11-01".to_string(), "2026-10-31".to_string()));
    assert_eq!(fiscal_year_bounds(10, 2027), ("2026-11-01".to_string(), "2027-10-31".to_string()));
    assert_eq!(fiscal_year_bounds(2, 2024), ("2023-03-01".to_string(), "2024-02-29".to_string()));
    assert_eq!(fiscal_year_bounds(2, 2026), ("2025-03-01".to_string(), "2026-02-28".to_string()));
    assert_eq!(fiscal_year_bounds(12, 2026), ("2026-01-01".to_string(), "2026-12-31".to_string()));

    // Exact multi-period Sample Kitchen Co CA corporation dataset (FYE = Oct / tax_filing_month = 10):
    // - 2025-11..12 (in FY 2026): rev $23,735.00 (+$2,000.00 HST), exp $43,613.16 (+$2,500.00 ITC) -> -$19,878.16
    // - 2026-01..10 (in FY 2026): rev $48,220.33 (+$4,138.62 HST), exp $91,088.95 (+$4,860.85 ITC) -> -$42,868.62
    //   => FY 2026 (2025-11-01..2026-10-31): rev $71,955.33, exp $134,702.11, net -$62,746.78;
    //      GST/HST collected $6,138.62, ITC $7,360.85, netTax -$1,222.23; GIFI #8000 = $71,955.33.
    // - 2026-11 (in FY 2027): rev $3,451.33 (+$448.67 HST), exp $173.41 (+$22.54 ITC) -> +$3,277.92.
    // Also exercises `fiscal_year_end_month: null` + `tax_filing_month: 10` fallback on CA corporation!
    let corp_fixture = json!({
        "schemaVersion": 2,
        "bookId": "biz_jk_corp",
        "tables": {
            "businesses": [{
                "id": "biz_jk_corp", "name": "Sample Kitchen Co", "legal_name": "Sample Kitchen Co Inc.",
                "province": "ON", "country": "CA", "currency": "CAD", "gst_registered": 1,
                "tax_method": "regular", "legal_form": "corporation", "gst_account": "888888888RT0001",
                "fiscal_year_end_month": null, "tax_filing_month": 10, "gst_reporting_period": "annual"
            }],
            "accounts": [{
                "id": "acc_td", "business_id": "biz_jk_corp", "name": "TD Chequing",
                "type": "chequing", "opening_balance": 500000.00, "balance": 184928.48, "archived": 0
            }],
            "categories": [
                { "id": "cat_sales", "name": "Kitchen Sales", "t2125_line": "8000", "deductible": 0, "itc_eligible": 0, "meals_percent": null, "is_system": 1 },
                { "id": "cat_supplies", "name": "Kitchen Supplies", "t2125_line": "9130", "deductible": 1, "itc_eligible": 1, "meals_percent": 100, "is_system": 1 },
                { "id": "biz_jk_corp-non-operating", "name": "Non-operating in (not on the tax return)", "t2125_line": null, "deductible": 1, "itc_eligible": 1, "meals_percent": null, "is_system": 0 },
                { "id": "biz_jk_corp-non-operating-expense", "name": "Non-operating out (not on the tax return)", "t2125_line": null, "deductible": 1, "itc_eligible": 1, "meals_percent": null, "is_system": 0 }
            ],
            "contacts": [],
            "transactions": [
                { "id": "tx_fy26_r1", "account_id": "acc_td", "type": "income", "date": "2025-11-20", "memo": "Nov-Dec sales", "review_status": "confirmed" },
                { "id": "tx_fy26_e1", "account_id": "acc_td", "type": "expense", "date": "2025-12-10", "memo": "Nov-Dec supplies", "review_status": "confirmed" },
                { "id": "tx_fy26_r2", "account_id": "acc_td", "type": "income", "date": "2026-03-15", "memo": "Jan-Oct sales", "review_status": "confirmed" },
                { "id": "tx_fy26_e2", "account_id": "acc_td", "type": "expense", "date": "2026-06-18", "memo": "Jan-Oct supplies", "review_status": "confirmed" },
                { "id": "tx_eq", "account_id": "acc_td", "type": "expense", "date": "2026-01-01", "memo": "Owner draw", "review_status": "confirmed" },
                { "id": "tx_loan", "account_id": "acc_td", "type": "income", "date": "2026-02-01", "memo": "Loan advance", "review_status": "confirmed" },
                { "id": "tx_nonop_i", "account_id": "acc_td", "type": "income", "date": "2026-05-01", "memo": "Non-op in", "review_status": "confirmed" },
                { "id": "tx_nonop_o", "account_id": "acc_td", "type": "expense", "date": "2026-05-20", "memo": "Non-op out", "review_status": "confirmed" },
                { "id": "tx_fy27_r", "account_id": "acc_td", "type": "income", "date": "2026-11-12", "memo": "Nov 2026 sales", "review_status": "confirmed" },
                { "id": "tx_fy27_e", "account_id": "acc_td", "type": "expense", "date": "2026-11-18", "memo": "Nov 2026 supplies", "review_status": "confirmed" }
            ],
            "transaction_lines": [
                { "id": "l1", "transaction_id": "tx_fy26_r1", "category_id": "cat_sales", "amount": 23735.00, "tax_amount": 2000.00, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l2", "transaction_id": "tx_fy26_e1", "category_id": "cat_supplies", "amount": 43613.16, "tax_amount": 0.0, "itc_amount": 2500.00, "book_kind": "operating" },
                { "id": "l3", "transaction_id": "tx_fy26_r2", "category_id": "cat_sales", "amount": 48220.33, "tax_amount": 4138.62, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l4", "transaction_id": "tx_fy26_e2", "category_id": "cat_supplies", "amount": 91088.95, "tax_amount": 0.0, "itc_amount": 4860.85, "book_kind": "operating" },
                { "id": "l5", "transaction_id": "tx_eq", "category_id": "", "amount": 311100.00, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "equity" },
                { "id": "l6", "transaction_id": "tx_loan", "category_id": "", "amount": 3934.00, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "loan" },
                { "id": "l7", "transaction_id": "tx_nonop_i", "category_id": "biz_jk_corp-non-operating", "amount": 131581.05, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l8", "transaction_id": "tx_nonop_o", "category_id": "biz_jk_corp-non-operating-expense", "amount": 79221.61, "tax_amount": 0.0, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l9", "transaction_id": "tx_fy27_r", "category_id": "cat_sales", "amount": 3451.33, "tax_amount": 448.67, "itc_amount": 0.0, "book_kind": "operating" },
                { "id": "l10", "transaction_id": "tx_fy27_e", "category_id": "cat_supplies", "amount": 173.41, "tax_amount": 0.0, "itc_amount": 22.54, "book_kind": "operating" }
            ],
            "invoices": [], "invoice_lines": [], "merchant_rules": []
        }
    });

    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    let bid = "jm-17a8cb7c-corp";
    let rep = migrate_joshmoney_book(&conn, bid, &corp_fixture, "dev-corp", NOW, false).unwrap();
    assert!(rep.all_balances_match, "corp migration must reconcile: {rep:?}");

    // 1) FY 2026 (2025-11-01 .. 2026-10-31): -$62,746.78 (-6,274,678 cents)
    let fy26 = generate_cpa_export_bundle(&conn, bid, 2026, AS_OF).unwrap();
    assert!(fy26.summary.trial_balance.is_balanced);
    assert_eq!(fy26.summary.fiscal_year_end_month, 10);
    assert_eq!((fy26.summary.period_start.as_str(), fy26.summary.period_end.as_str()), ("2025-11-01", "2026-10-31"));
    assert_eq!((fy26.summary.gst_period_start.as_str(), fy26.summary.gst_period_end.as_str()), ("2025-11-01", "2026-10-31"));
    assert_eq!(fy26.summary.revenue_cents, 7_195_533);
    assert_eq!(fy26.summary.expense_cents, 13_470_211);
    assert_eq!(fy26.summary.net_income_cents, -6_274_678);

    // Dashboard / "今年利润" must return the exact same fiscal-year, tax-return-basis number as
    // the CPA bundle: non-operating transfers out, deductible/meals applied, FY 2025-11-01..2026-10-31.
    let pl26 = get_tax_and_cashflow_status(&conn, bid, &json!({ "period": "year", "as_of": AS_OF }), &owner_ctx()).unwrap();
    assert_eq!(pl26["profitAndLoss"]["fiscalYear"], json!(2026));
    assert_eq!(pl26["profitAndLoss"]["periodStart"], json!("2025-11-01"));
    assert_eq!(pl26["profitAndLoss"]["periodEnd"], json!("2026-10-31"));
    assert_eq!(pl26["profitAndLoss"]["revenueCents"], json!(7_195_533));
    assert_eq!(pl26["profitAndLoss"]["expenseCents"], json!(13_470_211));
    assert_eq!(pl26["profitAndLoss"]["netCents"], json!(-6_274_678));
    // Explicit tax year override follows the same fiscal bounds (FY 2027 starts 2026-11-01).
    let pl27 = get_tax_and_cashflow_status(&conn, bid, &json!({ "period": "year", "as_of": AS_OF, "year": 2027 }), &owner_ctx()).unwrap();
    assert_eq!(pl27["profitAndLoss"]["fiscalYear"], json!(2027));
    assert_eq!(pl27["profitAndLoss"]["periodStart"], json!("2026-11-01"));
    assert_eq!(pl27["profitAndLoss"]["netCents"], json!(327_792));

    let gst26 = fy26.summary.gst_hst.as_ref().expect("FY26 GST/HST");
    assert_eq!(Cents::from_dollars(gst26.line101).0, 7_195_533);
    assert_eq!(Cents::from_dollars(gst26.line103).0, 613_862);
    assert_eq!(Cents::from_dollars(gst26.line106).0, 736_085);
    assert_eq!(Cents::from_dollars(gst26.net_tax).0, -122_223);

    let gifi_8000 = fy26.summary.tax_report_lines.iter().find(|l| l.line == "8000").expect("GIFI #8000 revenue line");
    assert_eq!(gifi_8000.label, "Trade sales of goods and services");
    assert_eq!(Cents::from_dollars(gifi_8000.amount).0, 7_195_533);
    let gifi_csv = fy26.files.iter().find(|f| f.filename == "gifi_summary_2026.csv").unwrap();
    assert!(gifi_csv.content.contains("8000,\"Trade sales of goods and services\",71955.33"));
    let memo26 = fy26.files.iter().find(|f| f.filename == "audit_memo_2026.md").unwrap();
    assert!(memo26.content.contains("- Report Period: 2025-11-01 .. 2026-10-31"));

    let wi26 = run_what_if_scenario(&conn, bid, &json!({ "scenario": "compare_gst_quick_vs_regular", "year": 2026 }), AS_OF).unwrap();
    assert_eq!(wi26["taxableRevenueCents"].as_i64(), Some(7_195_533));
    assert_eq!(wi26["hstCollectedCents"].as_i64(), Some(613_862));
    assert_eq!(wi26["itcTotalCents"].as_i64(), Some(736_085));
    assert_eq!(wi26["regularPayableCents"].as_i64(), Some(-122_223));

    // 2) FY 2027 (2026-11-01 .. 2027-10-31): +$3,277.92 (+327,792 cents)
    let fy27 = generate_cpa_export_bundle(&conn, bid, 2027, AS_OF).unwrap();
    assert!(fy27.summary.trial_balance.is_balanced);
    assert_eq!((fy27.summary.period_start.as_str(), fy27.summary.period_end.as_str()), ("2026-11-01", "2027-10-31"));
    assert_eq!((fy27.summary.revenue_cents, fy27.summary.expense_cents, fy27.summary.net_income_cents), (345_133, 17_341, 327_792));

    // 3) Sole proprietorship (even with fiscal_year_end_month = 10 or 12) keeps calendar-year income tax (2026-01-01..2026-12-31 -> -$39,590.70)
    for fye in [10i64, 12i64] {
        conn.execute("UPDATE books SET legal_form = 'sole_prop', fiscal_year_end_month = ? WHERE id = ?", &[fye.into(), bid.into()]).unwrap();
        let sp26 = generate_cpa_export_bundle(&conn, bid, 2026, AS_OF).unwrap();
        assert_eq!((sp26.summary.period_start.as_str(), sp26.summary.period_end.as_str()), ("2026-01-01", "2026-12-31"));
        assert_eq!((sp26.summary.revenue_cents, sp26.summary.expense_cents, sp26.summary.net_income_cents), (5_167_166, 9_126_236, -3_959_070));
    }
}
