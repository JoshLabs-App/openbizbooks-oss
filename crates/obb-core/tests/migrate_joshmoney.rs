//! JoshMoney → OpenBizBooks migration: preview has zero side effects; real run reconciles every
//! account to the cent with JoshMoney's own balance arithmetic; invoices are history (not
//! double-posted); unsupported records are archived, never dropped.

use obb_core::capsule_loader::load_capsule_catalog;
use obb_core::ledger_db::{bootstrap_database, snapshot_account_balances, verify_and_repair_book_invariants};
use obb_core::migrate_joshmoney::{migrate_joshmoney_book, upgrade_legacy_joshmoney_modules};
use obb_core::module_docs::list_module_docs;
use obb_core::module_registry::install_or_update_module;
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";

/// Shaped like real joshmoney-sync rows (dollar REALs, mixed int/float, NULLs).
fn jm_book() -> Value {
    json!({ "schemaVersion": 2, "bookId": "biz_1", "baseSeq": 40, "tables": {
        "businesses": [{ "id": "biz_1", "name": "Josh Renovation", "province": "ON", "country": "CA", "currency": "CAD",
                         "gst_registered": 1, "tax_method": "regular", "legal_form": "sole_prop", "gst_account": "123456789RT0001",
                         "fiscal_year_end_month": 12, "gst_reporting_period": "annual", "address": "1 Main St", "bn": null }],
        "accounts": [
            { "id": "acc_chq", "business_id": "biz_1", "name": "TD Chequing", "type": "chequing", "balance": 3147, "opening_balance": 1000, "archived": 0 },
            { "id": "acc_cc", "business_id": "biz_1", "name": "Visa", "type": "credit_card", "balance": -256.5, "opening_balance": -200, "archived": 0 },
            { "id": "acc_cash", "business_id": "biz_1", "name": "Petty Cash", "type": "cash", "balance": 50, "opening_balance": 40, "archived": 0 }
        ],
        "categories": [
            { "id": "cat_office", "name": "Office supplies", "t2125_line": "8810", "deductible": 1, "itc_eligible": 1, "meals_percent": null, "is_system": 1 },
            { "id": "cat_meals", "name": "Meals", "t2125_line": "8523", "deductible": 1, "itc_eligible": 1, "meals_percent": 50, "is_system": 1 },
            { "id": "cat_sales", "name": "Sales", "t2125_line": "8000", "deductible": 0, "itc_eligible": 0, "meals_percent": null, "is_system": 1 }
        ],
        "contacts": [
            { "id": "ct_acme", "name": "Acme Corp", "email": "ap@acme.example", "phone": "", "is_contractor": 0, "province": "ON" },
            { "id": "ct_staples", "name": "Staples", "is_contractor": 0 }
        ],
        "transactions": [
            { "id": "tx1", "account_id": "acc_chq", "type": "expense", "date": "2026-03-02", "memo": "Paper", "review_status": "confirmed" },
            { "id": "tx2", "account_id": "acc_cc", "type": "expense", "date": "2026-03-05", "memo": "Client lunch", "review_status": "confirmed" },
            { "id": "tx3", "account_id": "acc_chq", "type": "income", "date": "2026-04-10", "memo": "Acme job", "review_status": "confirmed" },
            { "id": "tx4", "account_id": "acc_chq", "type": "expense", "date": "2026-05-01", "memo": "Not reviewed yet", "review_status": "pending" },
            { "id": "tx5", "account_id": "acc_cash", "type": "income", "date": "2025-12-30", "memo": "Cash tip", "review_status": null }
        ],
        "transaction_lines": [
            { "id": "l1", "transaction_id": "tx1", "category_id": "cat_office", "amount": 100.0, "tax_amount": 0, "itc_amount": 13.0, "vendor_contact_id": "ct_staples" },
            { "id": "l2", "transaction_id": "tx2", "category_id": "cat_meals", "amount": 50.0, "tax_amount": 0, "itc_amount": 6.5 },
            { "id": "l3", "transaction_id": "tx3", "category_id": "cat_sales", "amount": 2000.0, "tax_amount": 260, "itc_amount": 0.0, "vendor_contact_id": "ct_acme" },
            { "id": "l4", "transaction_id": "tx4", "category_id": "cat_office", "amount": 999.0, "tax_amount": 0, "itc_amount": 0.0 },
            { "id": "l5", "transaction_id": "tx5", "category_id": "cat_sales", "amount": 10.0, "tax_amount": 0, "itc_amount": 0.0 }
        ],
        "invoices": [{ "id": "inv1", "contact_id": "ct_acme", "invoice_number": "INV-0007", "status": "paid", "issue_date": "2026-04-01",
                       "due_date": "2026-05-01", "subtotal": 2000, "tax_total": 260.0, "total": 2260.0, "amount_paid": 2260.0,
                       "notes": "Thanks", "linked_transaction_id": "tx3" }],
        "invoice_lines": [{ "id": "il1", "invoice_id": "inv1", "description": "Renovation", "quantity": 1, "unit_price": 2000, "tax_rate": 0.13, "tax_code": "HST", "line_total": 2000 }],
        "merchant_rules": [{ "id": "mr1", "merchant_key": "staples", "category_key": "cat_office", "hit_count": 4, "verified": 1 }],
        "employees": [{ "id": "emp1", "name": "Helper", "province": "ON", "pay_type": "hourly" }],
        "pay_runs": [{ "id": "pr1", "year": 2026, "month": 3, "status": "paid" }],
        "payslips": [{ "id": "ps1", "pay_run_id": "pr1", "employee_id": "emp1", "gross_pay": 800, "net_pay": 701.25 }],
        "book_reminders": [{ "id": "rem1", "title": "File HST" }]
    }})
}

fn bal(conn: &DbConn, id: &str) -> i64 {
    snapshot_account_balances(conn, "obb1").unwrap()[id].2
}

#[test]
fn preview_has_no_side_effects_and_reports_reconciliation() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    let r = migrate_joshmoney_book(&conn, "obb1", &jm_book(), "t", NOW, true).unwrap();
    assert!(r.dry_run);
    assert_eq!(r.transactions_posted, 4);
    assert_eq!(r.transactions_skipped_pending, 1);
    assert!(r.all_balances_match, "{:#?}", r.account_checks);
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM books", &[]).unwrap(), Some(0), "preview must not create the book");
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM transactions", &[]).unwrap(), Some(0));
}

#[test]
fn migration_reconciles_to_the_cent_and_keeps_everything() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    let r = migrate_joshmoney_book(&conn, "obb1", &jm_book(), "t", NOW, false).unwrap();
    assert!(r.all_balances_match, "{:#?}", r.account_checks);
    for c in &r.account_checks {
        assert!(c.jm_internally_consistent, "{c:?}");
    }
    assert_eq!(r.accounts_created, 3);
    assert_eq!(r.contacts_imported, 2);
    assert_eq!(r.invoices_imported, 1);
    assert_eq!(r.merchant_rules_imported, 1);
    assert_eq!(r.archived_records["pay_runs"], 1);
    assert_eq!(r.archived_records["payslips"], 1);
    assert_eq!(r.archived_records["employees"], 1);
    assert_eq!(r.archived_records["book_reminders"], 1);
    assert_eq!(r.archived_records["pending_transactions"], 1);

    // Account balances (asset normal-debit, liability normal-credit).
    assert_eq!(bal(&conn, "obb1:1010"), 314_700, "TD Chequing = 1000 − 113 + 2260");
    assert_eq!(bal(&conn, "obb1:2010"), 25_650, "Visa owes 200 + 56.50");
    assert_eq!(bal(&conn, "obb1:1011"), 5_000, "cash 40 + 10");
    assert_eq!(bal(&conn, "obb1:1200"), 1_950, "ITC 13 + 6.50");
    assert_eq!(bal(&conn, "obb1:2200"), 26_000, "HST collected");

    // Categories became their own accounts with T2125 metadata.
    let meals = conn.query_json_rows("SELECT report_line, meals_percent, kind FROM accounts WHERE book_id = 'obb1' AND name = 'Meals'", &[]).unwrap();
    assert_eq!(meals[0]["report_line"], "8523");
    assert_eq!(meals[0]["meals_percent"], 50);
    assert_eq!(meals[0]["kind"], "expense");

    // Book profile.
    let b = conn.query_json_rows("SELECT name, region, tax_registered, tax_registration_number FROM books WHERE id = 'obb1'", &[]).unwrap();
    assert_eq!(b[0]["name"], "Josh Renovation");
    assert_eq!(b[0]["tax_registered"], 1);
    assert_eq!(b[0]["tax_registration_number"], "123456789RT0001");

    // Invoice is locked history, not a second revenue posting.
    let inv = conn.query_json_rows("SELECT status, is_locked, paid_cents, posted_transaction_id FROM jm_module_docs WHERE id = 'jm-inv:inv1'", &[]).unwrap();
    assert_eq!(inv[0]["status"], "paid");
    assert_eq!(inv[0]["is_locked"], 1);
    assert_eq!(inv[0]["paid_cents"], 226_000);
    assert_eq!(inv[0]["posted_transaction_id"], "jm:tx3");
    let revenue = conn.query_i64("SELECT COALESCE(SUM(balance_cents), 0) FROM accounts WHERE book_id = 'obb1' AND kind = 'revenue'", &[]).unwrap();
    assert_eq!(revenue, Some(201_000), "2000 sales + 10 tip, invoice not double-counted");

    // Year totals match JoshMoney's own arithmetic.
    assert!(r.year_totals.iter().all(|y| y.matches));
    assert_eq!(r.year_totals.len(), 2);

    // Kernel invariants hold; every imported entry is traceable to its JoshMoney id.
    assert!(verify_and_repair_book_invariants(&conn, "obb1", false).unwrap().ok);
    let prov = conn.query_string("SELECT provenance_json FROM transactions WHERE id = 'jm:tx1'", &[]).unwrap().unwrap();
    assert!(prov.contains("\"jmTransactionId\":\"tx1\""));

    // Re-running into the same book is refused.
    let again = migrate_joshmoney_book(&conn, "obb1", &jm_book(), "t", NOW, false).unwrap_err();
    assert_eq!(again.code, "MIGRATION_TARGET_EXISTS");
}

#[test]
fn inconsistent_jm_stored_balance_is_reported_not_hidden() {
    let mut src = jm_book();
    src["tables"]["accounts"][0]["balance"] = json!(3000); // JoshMoney's cached balance drifted
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    let r = migrate_joshmoney_book(&conn, "obb1", &src, "t", NOW, true).unwrap();
    let chq = r.account_checks.iter().find(|c| c.jm_account_id == "acc_chq").unwrap();
    assert!(!chq.jm_internally_consistent);
    assert!(chq.matches, "OpenBizBooks follows JoshMoney's transactions");
    assert!(r.warnings.iter().any(|w| w.contains("differs from the sum of its own transactions")));
}

#[test]
fn upgrade_all_five_modules_is_lossless_idempotent_and_zero_gl_drift() {
    let mut src = jm_book();
    let tbls = src["tables"].as_object_mut().unwrap();
    tbls.insert(
        "invoice_service_items".into(),
        json!([
            { "id": "svc1", "name": "橱柜", "unit_price": 0, "pick_count": 28, "created_at": "2026-08-01T05:07:30Z" },
            { "id": "svc2", "name": "台面", "unit_price": 2200, "pick_count": 24, "created_at": "2026-08-01T05:07:36Z" }
        ]),
    );
    tbls.insert(
        "employees".into(),
        json!([
            { "id": "emp1", "name": "Qiuchen Li", "province": "ON", "pay_type": "hourly", "pay_rate": 0, "hourly_rate": 26, "default_hours": 126, "pay_frequency": "monthly", "active": 1, "sin": "965507239", "hire_date": "2025-06-01" },
            { "id": "emp2", "name": "Chaoyu Li", "province": "ON", "pay_type": "hourly", "pay_rate": 0, "hourly_rate": 20, "default_hours": 140, "pay_frequency": "monthly", "active": 0, "hire_date": "2025-03-01" }
        ]),
    );
    tbls.insert(
        "pay_runs".into(),
        json!([
            { "id": "pr1", "year": 2026, "month": 8, "period_start": "2026-08-01", "period_end": "2026-08-31", "frequency": "monthly", "pay_date": "2026-09-01", "status": "issued" }
        ]),
    );
    tbls.insert(
        "payslips".into(),
        json!([
            { "id": "ps1", "pay_run_id": "pr1", "employee_id": "emp1", "hours": 126, "gross_pay": 3276, "vacation_pay": 131.04, "cpp_employee": 185.37, "cpp_employer": 185.37, "ei_employee": 55.53, "ei_employer": 77.74, "income_tax": 379.25, "federal_tax": 235.8, "provincial_tax": 143.45, "net_pay": 2786.89 }
        ]),
    );
    tbls.insert(
        "recurring_entries".into(),
        json!([
            { "id": "rec1", "name": "租金", "type": "expense", "amount": 2085.15, "tax_amount": 239.87, "amount_is_gross": 1, "tax_included": 1, "frequency": "monthly", "day_of_month": 1, "starts_on": "2026-01", "active": 1 }
        ]),
    );
    tbls.insert(
        "bills".into(),
        json!([
            { "id": "bill1", "vendor_name": "WINNEC INC", "status": "open", "issue_date": "2026-08-31", "subtotal": 800, "tax_total": 0, "total": 800, "amount_paid": 0 }
        ]),
    );
    tbls.insert(
        "book_reminders".into(),
        json!([
            { "id": "rem1", "title": "Alan 橱柜厂", "frequency": "once", "due_date": "2026-09-12", "priority": "important_urgent", "active": 1 }
        ]),
    );
    // Add an asset-kind expense transaction ("买奔驰车") like JoshMoney's FixedAssets.swift
    tbls["transactions"].as_array_mut().unwrap().push(json!({
        "id": "tx_benz", "account_id": "acc_chq", "type": "expense", "date": "2024-02-21", "memo": "买奔驰车", "review_status": "confirmed"
    }));
    tbls["transaction_lines"].as_array_mut().unwrap().push(json!({
        "id": "l_benz", "transaction_id": "tx_benz", "category_id": "cat_office", "amount": 11700.0, "tax_amount": 0, "itc_amount": 0.0, "book_kind": "asset", "report_line_at_entry": "9281"
    }));
    tbls["accounts"][0]["balance"] = json!(3147.0 - 11700.0);

    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    let mrep = migrate_joshmoney_book(&conn, "obb1", &src, "dev", NOW, false).unwrap();
    assert!(mrep.all_balances_match);

    // Contact roles inferred cleanly (ct_acme -> customer, ct_staples -> vendor).
    let roles = conn.query_json_rows("SELECT id, role FROM contacts WHERE book_id = 'obb1' ORDER BY id ASC", &[]).unwrap();
    assert_eq!(roles[0]["role"], "customer");
    assert_eq!(roles[1]["role"], "vendor");

    let bals_before = snapshot_account_balances(&conn, "obb1").unwrap();

    // Enable all 5 modules from builtin capsules.
    let caps = load_capsule_catalog(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../modules")).unwrap();
    for mid in ["mod-clients-map", "mod-invoicing", "mod-payroll", "mod-recurring", "mod-assets"] {
        let c = caps.iter().find(|x| x.spec.id == mid).unwrap();
        install_or_update_module(&conn, "obb1", &c.spec, Some(c.raw_content.as_bytes()), "dev", NOW, true).unwrap();
    }

    // Simulate a cloud-restored book without jm_legacy_records, then backfill via `source`.
    conn.execute("DELETE FROM jm_legacy_records WHERE book_id = 'obb1'", &[]).unwrap();
    let up = upgrade_legacy_joshmoney_modules(&conn, "obb1", Some(&src), "dev", NOW, false).unwrap();
    assert_eq!(up.service_items_imported, 2);
    assert_eq!(up.employees_imported, 2);
    assert_eq!(up.pay_runs_imported, 1);
    assert_eq!(up.recurring_imported, 1);
    assert_eq!(up.bills_imported, 1);
    assert_eq!(up.reminders_imported, 1);
    assert_eq!(up.fixed_assets_imported, 1);
    assert_eq!(up.total_imported, 9);

    // Verify SIN was scrubbed from employee payload while hourly*hours grossPayCents = $3,276.00.
    let payroll_docs = list_module_docs(&conn, "obb1", Some("mod-payroll"), None).unwrap();
    let emp1 = payroll_docs.iter().find(|d| d.id == "jm-emp:emp1").unwrap();
    assert_eq!(emp1.status, "issued");
    assert_eq!(emp1.payload["grossPayCents"], 327_600);
    assert!(!emp1.payload.to_string().contains("965507239"), "SIN must never leak into module_doc payload");

    let pay1 = payroll_docs.iter().find(|d| d.doc_type == "pay_run").unwrap();
    assert_eq!(pay1.payload["grossCents"], 340_704);
    assert_eq!(pay1.payload["netPayCents"], 278_689);

    let rec_docs = list_module_docs(&conn, "obb1", Some("mod-recurring"), None).unwrap();
    let rec1 = rec_docs.iter().find(|d| d.doc_type == "recurring_entry").unwrap();
    assert_eq!(rec1.doc_date, "2026-01-01", "YYYY-MM normalized to YYYY-MM-01");

    let rem1 = rec_docs.iter().find(|d| d.doc_type == "reminder").unwrap();
    assert_eq!(rem1.payload["priority"], "urgent_important");

    let ast1 = list_module_docs(&conn, "obb1", Some("mod-assets"), None).unwrap();
    assert_eq!(ast1.len(), 1);
    assert_eq!(ast1[0].total_cents, 1_170_000);
    assert_eq!(ast1[0].payload["ccaClass"], "10");
    assert_eq!(ast1[0].posted_transaction_id.as_deref(), Some("jm:tx_benz"));

    // Zero GL drift!
    let bals_after = snapshot_account_balances(&conn, "obb1").unwrap();
    assert_eq!(bals_before, bals_after, "module upgrade must never double-post to GL");
    assert!(verify_and_repair_book_invariants(&conn, "obb1", false).unwrap().ok);

    // Idempotent second run imports 0 and skips 9.
    let up2 = upgrade_legacy_joshmoney_modules(&conn, "obb1", Some(&src), "dev", NOW, false).unwrap();
    assert_eq!(up2.total_imported, 0);
    assert_eq!(up2.skipped_existing, 9);
}
