//! End-to-end acceptance tests for the `mod-recurring` five-in-one capsule:
//! capsule install → recurring_entry / bill / reminder creation → 7-day due & overdue probe →
//! bill settlement (accrued AP & direct expense) → uninstall preserves GL → jm_legacy_records upgrade.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::cfo_probes::evaluate_cfo_probes;
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, snapshot_account_balances,
    verify_and_repair_book_invariants,
};
use obb_core::migrate_joshmoney::{migrate_joshmoney_book, upgrade_legacy_recurring_records};
use obb_core::module_docs::list_module_docs;
use obb_core::oplog_sync::pending_push_ops;
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{available_tools, call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn catalog() -> Vec<CatalogCapsule> {
    load_capsule_catalog(&repo().join("modules")).unwrap()
}

fn mcp() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::ExternalMcp {
            client_id: "claude".into(),
        },
        now_iso: NOW.into(),
        device_id: "mcp".into(),
        catalog: catalog(),
    }
}

fn owner() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner {
            actor_id: "josh".into(),
        },
        now_iso: NOW.into(),
        device_id: "phone".into(),
        catalog: catalog(),
    }
}

fn call(conn: &DbConn, book_id: &str, ctx: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, book_id, name, &args, ctx)
        .unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}

fn call_err(
    conn: &DbConn,
    book_id: &str,
    ctx: &ToolContext,
    name: &str,
    args: Value,
) -> obb_core::errors::CoreError {
    match call_tool(conn, book_id, name, &args, ctx) {
        Ok(v) => panic!("{name} unexpectedly succeeded: {v}"),
        Err(e) => e,
    }
}

fn approve(conn: &DbConn, book_id: &str, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call(
        conn,
        book_id,
        &owner(),
        "resolve_proposal",
        json!({ "proposal_id": id, "decision": "approve" }),
    )
}

fn bal(conn: &DbConn, book_id: &str, code: &str) -> i64 {
    snapshot_account_balances(conn, book_id).unwrap()[&format!("{book_id}:{code}")].2
}

fn tool_names(conn: &DbConn, book_id: &str, ctx: &ToolContext) -> Vec<String> {
    available_tools(conn, book_id, &ctx.caller)
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

fn install_recurring(conn: &DbConn, book_id: &str, key: &str) {
    let s = call(
        conn,
        book_id,
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": key, "module_id": "mod-recurring", "operation": "install" }),
    );
    assert_eq!(approve(conn, book_id, &s)["proposal"]["status"], "approved");
}

#[test]
fn recurring_capsule_install_create_probe_pay_and_uninstall_preserves_ledger() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Test Co", "CA", "ON", "CAD", true, 500_000, NOW)
        .unwrap();

    // 1. Before install: mod-recurring tools are hidden and self-heal with install hint; probe silent.
    assert!(!tool_names(&conn, "b1", &mcp()).contains(&"propose_recurring_or_bill".to_string()));
    let err = call_err(&conn, "b1", &mcp(), "propose_recurring_or_bill", json!({}));
    assert_eq!(err.code, "TOOL_NOT_AVAILABLE");
    assert_eq!(err.suggested_tool.as_deref(), Some("propose_module_toggle"));
    assert!(err.recovery_hint.unwrap().contains("mod-recurring"));
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .all(|a| a.probe_id != "upcoming_bills_and_reminders"));

    // 2. Install mod-recurring capsule → both tools dynamically appear.
    install_recurring(&conn, "b1", "inst-rec");
    let names = tool_names(&conn, "b1", &mcp());
    assert!(names.contains(&"propose_recurring_or_bill".to_string()));
    assert!(names.contains(&"propose_pay_bill".to_string()));

    // 3. Create recurring_entry (monthly software expense), dry_run + idempotency + draft edit.
    let dry_rec = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "rec-1",
            "dry_run": true,
            "doc_type": "recurring_entry",
            "title": "Adobe Creative Cloud",
            "direction": "expense",
            "frequency": "monthly",
            "amount": "113.00",
            "category_account": "8811",
            "date": "2026-11-01"
        }),
    );
    assert_eq!(dry_rec["dryRun"], true);
    assert_eq!(dry_rec["card"]["subtotalCents"], 10_000);
    assert_eq!(dry_rec["card"]["taxCents"], 1_300);
    assert_eq!(dry_rec["card"]["totalCents"], 11_300);
    assert!(list_module_docs(&conn, "b1", Some("mod-recurring"), None)
        .unwrap()
        .is_empty());

    let s_rec = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "rec-1",
            "doc_type": "recurring_entry",
            "title": "Adobe Creative Cloud",
            "direction": "expense",
            "frequency": "monthly",
            "amount": "113.00",
            "category_account": "8811",
            "date": "2026-11-01"
        }),
    );
    let s_rec_dup = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "rec-1",
            "doc_type": "recurring_entry",
            "title": "Adobe Creative Cloud",
            "direction": "expense",
            "frequency": "monthly",
            "amount": "113.00",
            "category_account": "8811",
            "date": "2026-11-01"
        }),
    );
    assert_eq!(s_rec["proposalId"], s_rec_dup["proposalId"]);
    assert_eq!(s_rec_dup["deduplicated"], true);
    approve(&conn, "b1", &s_rec);
    let rec_id = s_rec["details"]["docId"].as_str().unwrap().to_string();

    // Issuing a recurring template locks it without posting to GL.
    let rec_issue = call(
        &conn,
        "b1",
        &mcp(),
        "propose_document_transition",
        json!({ "idempotency_key": "rec-iss", "doc_id": rec_id, "action": "issue" }),
    );
    approve(&conn, "b1", &rec_issue);
    assert_eq!(bal(&conn, "b1", "8811"), 0);

    // 4. Create Bills:
    //    Bill 1: Rogers Internet $113.00, due in 3 days (2026-11-24) -> issued to AP (2100).
    let s_bill1 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "bill-rogers",
            "doc_type": "bill",
            "vendor": "Rogers Wireless",
            "bill_number": "ROG-991",
            "amount": "113.00",
            "expense_account": "8811",
            "date": "2026-11-10",
            "due_date": "2026-11-24"
        }),
    );
    assert_eq!(s_bill1["card"]["colorRole"], "expense_red");
    assert_eq!(s_bill1["card"]["subtotalCents"], 10_000);
    assert_eq!(s_bill1["card"]["taxCents"], 1_300);
    assert_eq!(s_bill1["card"]["totalCents"], 11_300);
    approve(&conn, "b1", &s_bill1);
    let bill1_id = s_bill1["details"]["docId"].as_str().unwrap().to_string();

    // Update draft bill1 before issue -> allowed.
    let s_bill1_upd = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "bill-rogers-upd",
            "doc_type": "bill",
            "doc_id": bill1_id,
            "vendor": "Rogers Wireless",
            "bill_number": "ROG-991",
            "amount": "113.00",
            "expense_account": "8811",
            "date": "2026-11-10",
            "due_date": "2026-11-24",
            "memo": "Fiber internet"
        }),
    );
    approve(&conn, "b1", &s_bill1_upd);

    // Issue bill1 -> locks it and posts Dr 8811 (10_000) + Dr 1200 (1_300) / Cr 2100 (11_300).
    let t_bill1 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_document_transition",
        json!({ "idempotency_key": "bill-iss-1", "doc_id": bill1_id, "action": "issue" }),
    );
    approve(&conn, "b1", &t_bill1);
    assert_eq!(bal(&conn, "b1", "8811"), 10_000);
    assert_eq!(bal(&conn, "b1", "1200"), 1_300);
    assert_eq!(bal(&conn, "b1", "2100"), 11_300);

    // Editing locked bill1 must fail with ISSUED_DOCUMENT_LOCKED.
    let lock_err = call_err(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "bill-rogers-locked",
            "doc_type": "bill",
            "doc_id": bill1_id,
            "vendor": "Rogers Wireless",
            "amount": "226.00"
        }),
    );
    assert_eq!(lock_err.code, "ISSUED_DOCUMENT_LOCKED");
    assert_eq!(
        lock_err.suggested_tool.as_deref(),
        Some("propose_document_transition")
    );

    // Bill 2: Hydro One $226.00, due in 20 days (2026-12-11, outside 7-day probe window), left as draft.
    let s_bill2 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "bill-hydro",
            "doc_type": "bill",
            "vendor": "Hydro One",
            "amount": "226.00",
            "expense_account": "9270",
            "date": "2026-11-21",
            "due_date": "2026-12-11"
        }),
    );
    approve(&conn, "b1", &s_bill2);
    let bill2_id = s_bill2["details"]["docId"].as_str().unwrap().to_string();

    // 5. Create Reminders:
    //    Reminder 1: overdue (2026-11-18) -> triggers probe!
    let s_rem1 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "rem-cra",
            "doc_type": "reminder",
            "title": "File Q3 HST Return",
            "priority": "urgent_important",
            "due_date": "2026-11-18"
        }),
    );
    approve(&conn, "b1", &s_rem1);

    //    Reminder 2: due in 30 days (2026-12-21) -> must NOT trigger 7-day probe.
    let s_rem2 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_recurring_or_bill",
        json!({
            "idempotency_key": "rem-later",
            "doc_type": "reminder",
            "title": "Renew Insurance",
            "due_date": "2026-12-21"
        }),
    );
    approve(&conn, "b1", &s_rem2);

    // 6. Probe check via get_system_manifest as of 2026-11-21:
    let manifest = call(
        &conn,
        "b1",
        &mcp(),
        "get_system_manifest",
        json!({ "as_of": "2026-11-21" }),
    );
    let alert = manifest["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["probeId"] == "upcoming_bills_and_reminders")
        .expect("upcoming_bills_and_reminders alert expected");
    assert_eq!(alert["moduleId"], "mod-recurring");
    assert_eq!(alert["severity"], "action_required");
    assert_eq!(alert["amountCents"], 11_300);
    assert_eq!(alert["details"]["billCount"], 1);
    assert_eq!(alert["details"]["reminderCount"], 1);
    assert_eq!(alert["details"]["overdueCount"], 1);
    assert_eq!(alert["details"]["dueSoonCount"], 1);
    let alert_items = alert["details"]["items"].as_array().unwrap();
    assert_eq!(alert_items.len(), 2);
    assert_eq!(alert_items[0]["docType"], "reminder");
    assert_eq!(alert_items[0]["isOverdue"], true);
    assert_eq!(alert_items[0]["daysOverdue"], 3);
    assert_eq!(alert_items[1]["docType"], "bill");
    assert_eq!(alert_items[1]["daysUntilDue"], 3);

    // 7. Settle Bill 1 (issued AP bill): dry-run + partial + vendor-matched final settlement.
    let dry_pay = call(
        &conn,
        "b1",
        &mcp(),
        "propose_pay_bill",
        json!({
            "idempotency_key": "pay-b1-dry",
            "dry_run": true,
            "bill_id": bill1_id,
            "amount": "50.00",
            "date": "2026-11-21"
        }),
    );
    assert_eq!(dry_pay["dryRun"], true);
    assert_eq!(dry_pay["details"]["postingMode"], "payable_settlement");
    let diffs = dry_pay["diff"]["accountBalanceDiffs"].as_array().unwrap();
    assert!(diffs
        .iter()
        .any(|d| d["code"] == "2100" && d["deltaCents"] == -5_000));
    assert!(diffs
        .iter()
        .any(|d| d["code"] == "1000" && d["deltaCents"] == -5_000));
    assert_eq!(bal(&conn, "b1", "1000"), 500_000);

    // Partial payment $50.00
    let p1 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_pay_bill",
        json!({
            "idempotency_key": "pay-b1-1",
            "bill_id": bill1_id,
            "amount": "50.00",
            "date": "2026-11-21"
        }),
    );
    approve(&conn, "b1", &p1);
    assert_eq!(bal(&conn, "b1", "2100"), 6_300);
    assert_eq!(bal(&conn, "b1", "1000"), 495_000);

    // Overpayment rejected cleanly.
    let over_err = call_err(
        &conn,
        "b1",
        &mcp(),
        "propose_pay_bill",
        json!({ "idempotency_key": "pay-over", "bill_id": bill1_id, "amount": "100.00" }),
    );
    assert_eq!(over_err.code, "OVERPAYMENT");

    // Final payment $63.00 matched automatically by vendor + exact open balance.
    let p2 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_pay_bill",
        json!({
            "idempotency_key": "pay-b1-2",
            "vendor": "rogers",
            "amount": "63.00",
            "date": "2026-11-21"
        }),
    );
    approve(&conn, "b1", &p2);
    assert_eq!(bal(&conn, "b1", "2100"), 0);
    assert_eq!(bal(&conn, "b1", "1000"), 488_700);

    // Bill 1 is now paid -> paying again is rejected.
    let paid_err = call_err(
        &conn,
        "b1",
        &mcp(),
        "propose_pay_bill",
        json!({ "idempotency_key": "pay-again", "bill_id": bill1_id, "amount": "1.00" }),
    );
    assert_eq!(paid_err.code, "BILL_NOT_PAYABLE");

    // 8. Pay unissued draft Bill 2 directly -> direct_expense mode (Dr 9270 + Dr 1200 / Cr 1000).
    let p_b2 = call(
        &conn,
        "b1",
        &mcp(),
        "propose_pay_bill",
        json!({
            "idempotency_key": "pay-b2",
            "bill_id": bill2_id,
            "date": "2026-11-21"
        }),
    );
    assert_eq!(p_b2["details"]["postingMode"], "direct_expense");
    assert_eq!(p_b2["card"]["totalCents"], 22_600);
    approve(&conn, "b1", &p_b2);
    assert_eq!(bal(&conn, "b1", "9270"), 20_000);
    assert_eq!(bal(&conn, "b1", "1200"), 1_300 + 2_600);
    assert_eq!(bal(&conn, "b1", "1000"), 488_700 - 22_600);

    // Verify all double-entry & paid_cents invariants hold.
    assert!(verify_and_repair_book_invariants(&conn, "b1", false).unwrap().ok);

    // After paying Bill 1, probe only shows the overdue reminder (billCount = 0).
    let alerts_after_pay = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    let rem_alert = alerts_after_pay
        .iter()
        .find(|a| a.probe_id == "upcoming_bills_and_reminders")
        .unwrap();
    assert_eq!(rem_alert.details["billCount"], 0);
    assert_eq!(rem_alert.details["reminderCount"], 1);

    // 9. Uninstall mod-recurring -> tools & probe vanish, historical GL balances remain untouched!
    let before_uninstall = snapshot_account_balances(&conn, "b1").unwrap();
    let uninst = call(
        &conn,
        "b1",
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": "uninst-rec", "module_id": "mod-recurring", "operation": "uninstall" }),
    );
    approve(&conn, "b1", &uninst);
    assert!(!tool_names(&conn, "b1", &mcp()).contains(&"propose_recurring_or_bill".to_string()));
    assert!(!tool_names(&conn, "b1", &mcp()).contains(&"propose_pay_bill".to_string()));
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .all(|a| a.probe_id != "upcoming_bills_and_reminders"));
    let after_uninstall = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(before_uninstall, after_uninstall);
}

#[test]
fn legacy_jm_records_upgrade_import_lossless_and_idempotent() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();

    let jm_export = json!({
        "schemaVersion": 2,
        "bookId": "biz_1",
        "tables": {
            "businesses": [{
                "id": "biz_1",
                "name": "Legacy Shop",
                "province": "ON",
                "country": "CA",
                "currency": "CAD",
                "gst_registered": 1
            }],
            "accounts": [
                { "id": "acc_1", "business_id": "biz_1", "name": "Chequing", "type": "chequing", "balance": 1000.0, "opening_balance": 1000.0, "archived": 0 }
            ],
            "categories": [],
            "contacts": [
                { "id": "ct_bell", "name": "Bell Canada", "is_contractor": 0 }
            ],
            "transactions": [],
            "transaction_lines": [],
            "invoices": [],
            "invoice_lines": [],
            "merchant_rules": [],
            "recurring_entries": [
                {
                    "id": "r_rent",
                    "business_id": "biz_1",
                    "name": "Studio Rent",
                    "type": "expense",
                    "amount": 2260.0,
                    "category_id": "cat_rent",
                    "account_id": "acc_1",
                    "vendor_contact_id": "ct_bell",
                    "frequency": "monthly",
                    "day_of_month": 1,
                    "starts_on": "2026-12-01",
                    "amount_is_gross": 1,
                    "tax_included": 1,
                    "tax_amount": 260.0,
                    "active": 1,
                    "memo": "Unit 204",
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z"
                },
                {
                    "id": "r_old",
                    "business_id": "biz_1",
                    "name": "Retired Retainer",
                    "type": "income",
                    "amount": 500.0,
                    "account_id": "acc_1",
                    "frequency": "monthly",
                    "day_of_month": 15,
                    "active": 0,
                    "created_at": "2025-01-01T00:00:00Z",
                    "updated_at": "2025-06-01T00:00:00Z"
                }
            ],
            "bills": [
                {
                    "id": "b_open",
                    "business_id": "biz_1",
                    "vendor_name": "Bell Canada",
                    "vendor_contact_id": "ct_bell",
                    "bill_number": "BELL-2026-11",
                    "status": "open",
                    "issue_date": "2026-11-05",
                    "due_date": "2026-11-25",
                    "subtotal": 100.0,
                    "tax_total": 13.0,
                    "total": 113.0,
                    "amount_paid": 0.0,
                    "created_at": "2026-11-05T00:00:00Z"
                },
                {
                    "id": "b_paid",
                    "business_id": "biz_1",
                    "vendor_name": "Staples",
                    "bill_number": "STP-100",
                    "status": "paid",
                    "issue_date": "2026-10-01",
                    "due_date": "2026-10-31",
                    "subtotal": 50.0,
                    "tax_total": 6.5,
                    "total": 56.5,
                    "amount_paid": 56.5,
                    "created_at": "2026-10-01T00:00:00Z"
                }
            ],
            "book_reminders": [
                {
                    "id": "rem_due",
                    "business_id": "biz_1",
                    "title": "Pay WSIB Premium",
                    "frequency": "quarterly",
                    "lead_days": 14,
                    "active": 1,
                    "contact_id": "ct_bell",
                    "address": "100 King St W",
                    "priority": "urgent_important",
                    "due_date": "2026-11-20",
                    "reminder_hour": 9,
                    "reminder_minute": 30,
                    "created_at": "2026-09-01T00:00:00Z",
                    "updated_at": "2026-09-01T00:00:00Z"
                },
                {
                    "id": "rem_done",
                    "business_id": "biz_1",
                    "title": "Annual Return",
                    "frequency": "yearly",
                    "active": 1,
                    "due_date": "2026-11-22",
                    "completed_at": "2026-11-15T10:00:00Z",
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-11-15T10:00:00Z"
                }
            ]
        }
    });

    let rep = migrate_joshmoney_book(&conn, "obb1", &jm_export, "dev", NOW, false).unwrap();
    assert_eq!(rep.archived_records["recurring_entries"], 2);
    assert_eq!(rep.archived_records["bills"], 2);
    assert_eq!(rep.archived_records["book_reminders"], 2);

    // Must refuse until mod-recurring is enabled.
    let err = upgrade_legacy_recurring_records(&conn, "obb1", "dev", NOW, false).unwrap_err();
    assert_eq!(err.code, "MODULE_NOT_ENABLED");

    install_recurring(&conn, "obb1", "inst-rec-mig");

    // Dry run previews counts without writing jm_module_docs.
    let dry = upgrade_legacy_recurring_records(&conn, "obb1", "dev", NOW, true).unwrap();
    assert!(dry.dry_run);
    assert_eq!(dry.recurring_imported, 2);
    assert_eq!(dry.bills_imported, 2);
    assert_eq!(dry.reminders_imported, 2);
    assert_eq!(dry.total_imported, 6);
    assert!(list_module_docs(&conn, "obb1", Some("mod-recurring"), None)
        .unwrap()
        .is_empty());

    // Real upgrade import (via kernel function).
    let oplog_before = pending_push_ops(&conn, Some("obb1"), 100).unwrap().len();
    let upg = upgrade_legacy_recurring_records(&conn, "obb1", "dev", NOW, false).unwrap();
    assert!(!upg.dry_run);
    assert_eq!(upg.total_imported, 6);
    assert_eq!(upg.skipped_existing, 0);
    assert_eq!(
        pending_push_ops(&conn, Some("obb1"), 100).unwrap().len(),
        oplog_before + 6
    );

    let docs = list_module_docs(&conn, "obb1", Some("mod-recurring"), None).unwrap();
    assert_eq!(docs.len(), 6);

    // Zero data loss checks on each upgraded doc type.
    let rent = docs.iter().find(|d| d.id == "jm-rec:r_rent").unwrap();
    assert_eq!(rent.doc_type, "recurring_entry");
    assert_eq!(rent.status, "issued");
    assert_eq!(rent.subtotal_cents, 200_000);
    assert_eq!(rent.tax_cents, 26_000);
    assert_eq!(rent.total_cents, 226_000);
    assert_eq!(rent.contact_id.as_deref(), Some("obb1:c:ct_bell"));
    assert_eq!(rent.payload["legacyRecord"]["memo"], "Unit 204");

    let old_rec = docs.iter().find(|d| d.id == "jm-rec:r_old").unwrap();
    assert_eq!(old_rec.status, "archived");

    let rem_due = docs.iter().find(|d| d.id == "jm-rem:rem_due").unwrap();
    assert_eq!(rem_due.payload["legacyRecord"]["reminder_hour"], 9);
    assert_eq!(rem_due.payload["legacyRecord"]["address"], "100 King St W");

    let rem_done = docs.iter().find(|d| d.id == "jm-rem:rem_done").unwrap();
    assert_eq!(rem_done.status, "paid");

    // Probe fires for imported open bill (due 2026-11-25 <= +7d) & active overdue reminder (2026-11-20),
    // while ignoring the already-paid bill and completed reminder!
    let alerts = evaluate_cfo_probes(&conn, "obb1", "2026-11-21").unwrap();
    let alert = alerts
        .iter()
        .find(|a| a.probe_id == "upcoming_bills_and_reminders")
        .unwrap();
    assert_eq!(alert.details["billCount"], 1);
    assert_eq!(alert.details["reminderCount"], 1);
    assert_eq!(alert.amount_cents, 11_300);

    // Imported unposted open bill can be paid via propose_pay_bill (direct_expense onto 1010/1000).
    let pay_legacy = call(
        &conn,
        "obb1",
        &mcp(),
        "propose_pay_bill",
        json!({
            "idempotency_key": "pay-jm-bill",
            "bill_id": "jm-bill:b_open",
            "date": "2026-11-21"
        }),
    );
    assert_eq!(pay_legacy["details"]["postingMode"], "direct_expense");
    approve(&conn, "obb1", &pay_legacy);
    assert_eq!(bal(&conn, "obb1", "9270"), 10_000);
    assert_eq!(bal(&conn, "obb1", "1200"), 1_300);
    assert_eq!(bal(&conn, "obb1", "2100"), 0);

    // Idempotent re-run skips all 6 existing docs and leaves the newly paid bill status intact.
    let rerun = upgrade_legacy_recurring_records(&conn, "obb1", "dev", NOW, false).unwrap();
    assert_eq!(rerun.total_imported, 0);
    assert_eq!(rerun.skipped_existing, 6);
    let bill_after = list_module_docs(&conn, "obb1", Some("mod-recurring"), None)
        .unwrap()
        .into_iter()
        .find(|d| d.id == "jm-bill:b_open")
        .unwrap();
    assert_eq!(bill_after.status, "paid");
    assert_eq!(bill_after.paid_cents, 11_300);

    assert!(verify_and_repair_book_invariants(&conn, "obb1", false).unwrap().ok);

    // Also test RPC endpoint `migrate.upgradeRecurring` end-to-end on a persistent temp SQLite DB.
    let db_path = std::env::temp_dir().join(format!("obb-upgrade-rec-{}.sqlite", std::process::id()));
    let _ = std::fs::remove_file(&db_path);
    let db_str = db_path.to_str().unwrap();
    let rpc = |method: &str, params: Value| -> Value {
        serde_json::from_str(&invoke_json(Some(db_str), &json!({ "method": method, "params": params }).to_string())).unwrap()
    };
    assert_eq!(rpc("migrate.joshmoney", json!({ "bookId": "obb2", "source": jm_export, "dryRun": false, "now": NOW }))["ok"], true);
    let rec_cap = catalog().into_iter().find(|c| c.spec.id == "mod-recurring").unwrap();
    let inst_res = rpc("module.install", json!({ "bookId": "obb2", "capsule": rec_cap.spec, "rawContent": rec_cap.raw_content, "now": NOW }));
    assert_eq!(inst_res["ok"], true);
    let upg_rpc = rpc("migrate.upgradeRecurring", json!({ "bookId": "obb2", "dryRun": false, "now": NOW }));
    assert_eq!(upg_rpc["ok"], true);
    assert_eq!(upg_rpc["data"]["totalImported"], 6);
    let _ = std::fs::remove_file(&db_path);
}
