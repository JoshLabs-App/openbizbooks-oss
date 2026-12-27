//! End-to-end acceptance tests for the `mod-payroll` 5-in-1 capsule:
//! CA/ON & US/NY statutory payroll, Tier 2 draft -> issue -> ISSUED_DOCUMENT_LOCKED,
//! exact cent-level Dr 9060 / Cr 2300 / Cr 1000 double-entry postings, revert_to_draft reversal,
//! `draft_payroll_runs` CFO probe gating, non-CA/US generic template, and uninstall preservation.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::cfo_probes::evaluate_cfo_probes;
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, snapshot_account_balances,
    verify_and_repair_book_invariants,
};
use obb_core::module_docs::upsert_module_doc;
use obb_core::payroll_engine::{calculate_payroll, map_breakdown_to_payslip, PayrollRequest, UsW4Claims};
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

fn setup_book(book_id: &str, country: &str, region: &str, currency: &str, opening_bank_cents: i64) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        book_id,
        &format!("Test {country}/{region}"),
        country,
        region,
        currency,
        true,
        opening_bank_cents,
        NOW,
    )
    .unwrap();
    conn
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
    call_tool(conn, book_id, name, &args, ctx).unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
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

fn install_payroll(conn: &DbConn, book_id: &str) {
    let s = call(
        conn,
        book_id,
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": format!("inst-{book_id}"), "module_id": "mod-payroll", "operation": "install" }),
    );
    assert_eq!(approve(conn, book_id, &s)["proposal"]["status"], "approved");
}

#[test]
fn ca_on_payroll_lifecycle_locks_reverts_and_preserves_history() {
    let opening = 2_000_000i64; // $20,000.00
    let conn = setup_book("b_ca", "CA", "ON", "CAD", opening);

    // Before installing mod-payroll, payroll tools are gated cleanly.
    let e = call_err(&conn, "b_ca", &mcp(), "propose_pay_run", json!({}));
    assert_eq!(e.code, "TOOL_NOT_AVAILABLE");
    assert_eq!(e.suggested_tool.as_deref(), Some("propose_module_toggle"));

    // Installing mod-payroll validates dependency on built-in `taxpack-2026` and exposes both tools.
    install_payroll(&conn, "b_ca");
    let tool_names: Vec<String> = available_tools(&conn, "b_ca", &mcp().caller)
        .unwrap()
        .into_iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect();
    assert!(tool_names.contains(&"propose_employee".to_string()));
    assert!(tool_names.contains(&"propose_pay_run".to_string()));

    // 1. Propose employee with dry_run + idempotency.
    let emp_args = json!({
        "idempotency_key": "emp-alice",
        "name": "Alice Chen",
        "role": "Engineer",
        "province": "ON",
        "frequency": "biweekly",
        "gross_pay": "3000.00"
    });
    let mut emp_dry = emp_args.clone();
    emp_dry["dry_run"] = json!(true);
    let d = call(&conn, "b_ca", &mcp(), "propose_employee", emp_dry);
    assert_eq!(d["dryRun"], true);
    assert!(d["proposalId"].is_null());

    let e1 = call(&conn, "b_ca", &mcp(), "propose_employee", emp_args.clone());
    let e2 = call(&conn, "b_ca", &mcp(), "propose_employee", emp_args);
    assert_eq!(e1["proposalId"], e2["proposalId"]);
    assert_eq!(e2["deduplicated"], true);
    approve(&conn, "b_ca", &e1);
    let emp_id = e1["details"]["employeeId"].as_str().unwrap().to_string();
    assert_eq!(bal(&conn, "b_ca", "1000"), opening, "employee profile must not touch bank");

    // 2. Dry-run pay run matches `payroll_engine::calculate_payroll` to the exact cent.
    let pay_date = "2026-03-15";
    let expected_req = PayrollRequest {
        country: "CA".into(),
        province: Some("ON".into()),
        state: None,
        frequency: "biweekly".into(),
        pay_date: pay_date.into(),
        gross_pay: 3000.0,
        one_time: None,
        periods_in_year: None,
        remaining_periods: None,
        ytd: None,
        td1: None,
        w4: None,
        local_tax_code: None,
        pensionable_months: None,
    };
    let expected_bd = calculate_payroll(&expected_req);
    let expected_slip = map_breakdown_to_payslip(&expected_bd, 0.0);
    let gross_cents = 300_000i64;
    let withheld_cents = ((expected_slip.cpp_employee
        + expected_slip.ei_employee
        + expected_slip.qpip_employee
        + expected_slip.income_tax)
        * 100.0)
        .round() as i64;
    let employer_cents = ((expected_slip.cpp_employer
        + expected_slip.ei_employer
        + expected_slip.qpip_employer)
        * 100.0)
        .round() as i64;
    let net_cents = gross_cents - withheld_cents;
    let liab_cents = withheld_cents + employer_cents;
    let total_exp_cents = gross_cents + employer_cents;

    let run_args = json!({
        "idempotency_key": "run-ca-1",
        "pay_date": pay_date,
        "employee_ids": [emp_id]
    });
    let mut run_dry = run_args.clone();
    run_dry["dry_run"] = json!(true);
    let pr_dry = call(&conn, "b_ca", &mcp(), "propose_pay_run", run_dry);
    assert_eq!(pr_dry["dryRun"], true);
    assert_eq!(pr_dry["card"]["tier"], 2);
    assert_eq!(pr_dry["card"]["colorRole"], "expense_red");
    assert_eq!(pr_dry["details"]["netPayCents"], net_cents);
    assert_eq!(pr_dry["details"]["payrollLiabilitiesCents"], liab_cents);
    assert_eq!(pr_dry["details"]["totalExpenseCents"], total_exp_cents);

    // 2b. calculate_payroll（只读试算）：数字与 dry-run 一致，且不留下发薪单 / 待确认卡
    let calc = call(&conn, "b_ca", &mcp(), "calculate_payroll", json!({ "pay_date": pay_date, "employee_ids": [emp_id] }));
    assert_eq!(calc["ok"], true);
    assert_eq!(calc["calculation"]["netPayCents"], net_cents);
    assert_eq!(call(&conn, "b_ca", &mcp(), "list_pending_proposals", json!({}))["count"], 0);

    // 3. Stage Tier 2 pay_run proposal -> owner approves -> creates DRAFT pay_run.
    let pr_staged = call(&conn, "b_ca", &mcp(), "propose_pay_run", run_args);
    assert_eq!(pr_staged["card"]["tier"], 2);
    approve(&conn, "b_ca", &pr_staged);
    let pay_run_id = pr_staged["details"]["payRunId"].as_str().unwrap().to_string();

    // Draft does not touch GL yet, and triggers `draft_payroll_runs` CFO probe.
    assert_eq!(bal(&conn, "b_ca", "9060"), 0);
    assert_eq!(bal(&conn, "b_ca", "2300"), 0);
    assert_eq!(bal(&conn, "b_ca", "1000"), opening);

    let probes_enabled = evaluate_cfo_probes(&conn, "b_ca", "2026-03-16").unwrap();
    let draft_probe = probes_enabled
        .iter()
        .find(|p| p.probe_id == "draft_payroll_runs")
        .expect("draft_payroll_runs probe must fire when mod-payroll enabled and draft exists");
    assert_eq!(draft_probe.amount_cents, total_exp_cents);

    // Disabling mod-payroll silences `draft_payroll_runs`, re-enabling restores it.
    let dis = call(
        &conn,
        "b_ca",
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": "dis-1", "module_id": "mod-payroll", "operation": "disable" }),
    );
    approve(&conn, "b_ca", &dis);
    let probes_disabled = evaluate_cfo_probes(&conn, "b_ca", "2026-03-16").unwrap();
    assert!(!probes_disabled.iter().any(|p| p.probe_id == "draft_payroll_runs"));

    let ena = call(
        &conn,
        "b_ca",
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": "ena-1", "module_id": "mod-payroll", "operation": "enable" }),
    );
    approve(&conn, "b_ca", &ena);
    assert!(evaluate_cfo_probes(&conn, "b_ca", "2026-03-16")
        .unwrap()
        .iter()
        .any(|p| p.probe_id == "draft_payroll_runs"));

    // 4. Issue the draft pay_run (Tier 2 transition) -> locks doc + posts Dr 9060 / Cr 2300 / Cr 1000.
    let issue_prop = call(
        &conn,
        "b_ca",
        &mcp(),
        "propose_document_transition",
        json!({ "idempotency_key": "issue-ca-1", "doc_id": pay_run_id, "action": "issue" }),
    );
    assert_eq!(issue_prop["card"]["tier"], 2);
    // Dry-run diff on transition already shows exact account balance deltas.
    let diffs = issue_prop["diff"]["accountBalanceDiffs"].as_array().unwrap();
    assert_eq!(diffs.len(), 3);
    approve(&conn, "b_ca", &issue_prop);

    assert_eq!(bal(&conn, "b_ca", "9060"), total_exp_cents);
    assert_eq!(bal(&conn, "b_ca", "2300"), liab_cents);
    assert_eq!(bal(&conn, "b_ca", "1000"), opening - net_cents);

    // Check debit == credit to the cent on the posted transaction and book invariants.
    let detail = call(&conn, "b_ca", &mcp(), "get_document_detail", json!({ "id": pay_run_id }));
    assert_eq!(detail["document"]["status"], "issued");
    assert_eq!(detail["document"]["isLocked"], true);
    let lines = detail["postedLines"].as_array().unwrap();
    let sum_dr: i64 = lines.iter().map(|l| l["debit_cents"].as_i64().unwrap()).sum();
    let sum_cr: i64 = lines.iter().map(|l| l["credit_cents"].as_i64().unwrap()).sum();
    assert_eq!(sum_dr, total_exp_cents);
    assert_eq!(sum_cr, total_exp_cents);
    assert!(verify_and_repair_book_invariants(&conn, "b_ca", false).unwrap().ok);

    // Probe clears once issued.
    assert!(!evaluate_cfo_probes(&conn, "b_ca", "2026-03-16")
        .unwrap()
        .iter()
        .any(|p| p.probe_id == "draft_payroll_runs"));

    // 5. Direct SQLite edit or tool edit on issued pay_run MUST fail with ISSUED_DOCUMENT_LOCKED.
    let sql_err = conn
        .execute(
            &format!("UPDATE jm_module_docs SET total_cents = 1 WHERE id = '{pay_run_id}'"),
            &[],
        )
        .unwrap_err();
    assert_eq!(sql_err.code, "ISSUED_DOCUMENT_LOCKED");

    let tool_err = call_err(
        &conn,
        "b_ca",
        &mcp(),
        "propose_pay_run",
        json!({ "idempotency_key": "edit-locked", "pay_run_id": pay_run_id }),
    );
    assert_eq!(tool_err.code, "ISSUED_DOCUMENT_LOCKED");
    assert_eq!(tool_err.suggested_tool.as_deref(), Some("propose_document_transition"));

    // 6. Revert to draft automatically voids the posted journal entry and restores balances to 0.
    let rev_prop = call(
        &conn,
        "b_ca",
        &mcp(),
        "propose_document_transition",
        json!({ "idempotency_key": "rev-ca-1", "doc_id": pay_run_id, "action": "revert_to_draft" }),
    );
    approve(&conn, "b_ca", &rev_prop);
    assert_eq!(bal(&conn, "b_ca", "9060"), 0);
    assert_eq!(bal(&conn, "b_ca", "2300"), 0);
    assert_eq!(bal(&conn, "b_ca", "1000"), opening);

    // Re-issue with a bonus -> locks again and posts updated amounts.
    let upd_prop = call(
        &conn,
        "b_ca",
        &mcp(),
        "propose_pay_run",
        json!({
            "idempotency_key": "recalc-ca-1",
            "pay_run_id": pay_run_id,
            "pay_date": pay_date,
            "items": [{ "employee_id": emp_id, "bonus_pay": "500.00" }]
        }),
    );
    approve(&conn, "b_ca", &upd_prop);
    let new_total = upd_prop["details"]["totalExpenseCents"].as_i64().unwrap();
    let new_liab = upd_prop["details"]["payrollLiabilitiesCents"].as_i64().unwrap();
    let new_net = upd_prop["details"]["netPayCents"].as_i64().unwrap();
    assert!(new_total > total_exp_cents);

    let re_issue = call(
        &conn,
        "b_ca",
        &mcp(),
        "propose_document_transition",
        json!({ "idempotency_key": "issue-ca-2", "doc_id": pay_run_id, "action": "issue" }),
    );
    approve(&conn, "b_ca", &re_issue);
    assert_eq!(bal(&conn, "b_ca", "9060"), new_total);
    assert_eq!(bal(&conn, "b_ca", "2300"), new_liab);
    assert_eq!(bal(&conn, "b_ca", "1000"), opening - new_net);

    // 7. Uninstalling `mod-payroll` leaves posted ledger transactions and balances intact!
    let uninst = call(
        &conn,
        "b_ca",
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": "uninst-ca", "module_id": "mod-payroll", "operation": "uninstall" }),
    );
    approve(&conn, "b_ca", &uninst);
    assert_eq!(bal(&conn, "b_ca", "9060"), new_total);
    assert_eq!(bal(&conn, "b_ca", "2300"), new_liab);
    assert_eq!(bal(&conn, "b_ca", "1000"), opening - new_net);
    assert!(verify_and_repair_book_invariants(&conn, "b_ca", false).unwrap().ok);
}

#[test]
fn us_ny_statutory_payroll_and_non_na_generic_template() {
    // 1. US/NY (with NYC local tax)
    let opening = 3_000_000i64; // $30,000.00
    let conn = setup_book("b_us", "US", "NY", "USD", opening);
    install_payroll(&conn, "b_us");

    let emp = call(
        &conn,
        "b_us",
        &mcp(),
        "propose_employee",
        json!({
            "idempotency_key": "emp-bob",
            "name": "Bob Miller",
            "state": "NY",
            "frequency": "biweekly",
            "gross_pay": "4000.00",
            "local_tax_code": "NYC",
            "w4": { "filing_status": "single", "multiple_jobs": false }
        }),
    );
    approve(&conn, "b_us", &emp);
    let emp_id = emp["details"]["employeeId"].as_str().unwrap().to_string();

    let pay_date = "2026-04-10";
    let expected_req = PayrollRequest {
        country: "US".into(),
        province: None,
        state: Some("NY".into()),
        frequency: "biweekly".into(),
        pay_date: pay_date.into(),
        gross_pay: 4000.0,
        one_time: None,
        periods_in_year: None,
        remaining_periods: None,
        ytd: None,
        td1: None,
        w4: Some(UsW4Claims {
            filing_status: Some("single".into()),
            multiple_jobs: Some(false),
            ..Default::default()
        }),
        local_tax_code: Some("NYC".into()),
        pensionable_months: None,
    };
    let expected_bd = calculate_payroll(&expected_req);
    let expected_slip = map_breakdown_to_payslip(&expected_bd, 0.0);
    let gross_cents = 400_000i64;
    let withheld_cents = ((expected_slip.ss_employee
        + expected_slip.medicare_employee
        + expected_slip.add_medicare_employee
        + expected_slip.income_tax)
        * 100.0)
        .round() as i64;
    let employer_cents =
        ((expected_slip.ss_employer + expected_slip.medicare_employer) * 100.0).round() as i64;
    let net_cents = gross_cents - withheld_cents;
    let liab_cents = withheld_cents + employer_cents;
    let total_exp_cents = gross_cents + employer_cents;

    let pr = call(
        &conn,
        "b_us",
        &mcp(),
        "propose_pay_run",
        json!({ "idempotency_key": "run-us-1", "pay_date": pay_date, "employee_ids": [emp_id] }),
    );
    assert_eq!(pr["details"]["statutory"], true);
    assert_eq!(pr["details"]["netPayCents"], net_cents);
    assert_eq!(pr["details"]["payrollLiabilitiesCents"], liab_cents);
    assert_eq!(pr["details"]["totalExpenseCents"], total_exp_cents);
    assert!(pr["details"]["payslips"][0]["localTaxCents"].as_i64().unwrap() > 0);
    approve(&conn, "b_us", &pr);
    let pr_id = pr["details"]["payRunId"].as_str().unwrap().to_string();

    let issue = call(
        &conn,
        "b_us",
        &mcp(),
        "propose_document_transition",
        json!({ "idempotency_key": "issue-us-1", "doc_id": pr_id, "action": "issue" }),
    );
    approve(&conn, "b_us", &issue);
    assert_eq!(bal(&conn, "b_us", "9060"), total_exp_cents);
    assert_eq!(bal(&conn, "b_us", "2300"), liab_cents);
    assert_eq!(bal(&conn, "b_us", "1000"), opening - net_cents);
    assert!(verify_and_repair_book_invariants(&conn, "b_us", false).unwrap().ok);

    // 2. Non-CA/US (DE) non-official taxpack MUST be hard-blocked from statutory payroll & T4/W-2 summary.
    let de_conn = setup_book("b_de", "DE", "BE", "EUR", 1_000_000);
    install_payroll(&de_conn, "b_de");
    let de_emp = call(
        &de_conn,
        "b_de",
        &mcp(),
        "propose_employee",
        json!({ "idempotency_key": "emp-de", "name": "Hans Weber", "frequency": "monthly", "gross_pay": "4500.00" }),
    );
    approve(&de_conn, "b_de", &de_emp);
    let de_emp_id = de_emp["details"]["employeeId"].as_str().unwrap().to_string();

    let de_err = call_tool(
        &de_conn,
        "b_de",
        "propose_pay_run",
        &json!({
            "idempotency_key": "run-de-1",
            "pay_date": "2026-04-30",
            "items": [{ "employee_id": de_emp_id, "manual_withholding": "1200.00", "manual_employer_contrib": "900.00" }]
        }),
        &mcp(),
    ).unwrap_err();
    assert_eq!(de_err.code, "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED");
    let ye_err = obb_core::jm_catalog::compute_payroll_year_end_summary(&de_conn, "b_de", 2026).unwrap_err();
    assert_eq!(ye_err.code, "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED");

    // Direct moduleDoc upsert for pay_run on non-official book MUST be blocked.
    let direct = obb_core::module_docs::UpsertModuleDocInput {
        id: "pay_direct_de".into(),
        book_id: "b_de".into(),
        module_id: "mod-payroll".into(),
        doc_type: "pay_run".into(),
        doc_number: "PAY-0099".into(),
        doc_date: "2026-05-31".into(),
        due_date: None,
        contact_id: None,
        subtotal_cents: 100_000,
        tax_cents: 20_000,
        total_cents: 120_000,
        currency: "EUR".into(),
        summary: "May DE payroll".into(),
        drive_file_id: None,
        payload: json!({}),
        require_enabled_module: true,
    };
    let direct_err = upsert_module_doc(&de_conn, &direct, "local", NOW, true).unwrap_err();
    assert_eq!(direct_err.code, "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED");

    // Draft pay_run created on CA book, then book switches country to GB or active_taxpack_id to custom pack:
    // both propose_document_transition(issue) and direct transition_module_doc_status("issued") MUST be blocked.
    let sw_conn = setup_book("b_sw", "CA", "ON", "CAD", 1_000_000);
    install_payroll(&sw_conn, "b_sw");
    let sw_emp_p = call_tool(&sw_conn, "b_sw", "propose_employee", &json!({
        "idempotency_key": "emp-sw-1",
        "name": "Switch Emp",
        "province": "ON",
        "frequency": "monthly",
        "gross_pay": "3000.00"
    }), &mcp()).unwrap();
    let sw_emp_id = sw_emp_p["details"]["employeeId"].as_str().unwrap().to_string();
    approve(&sw_conn, "b_sw", &sw_emp_p);
    let sw_run_p = call_tool(&sw_conn, "b_sw", "propose_pay_run", &json!({
        "idempotency_key": "run-sw-1",
        "pay_date": "2026-05-31",
        "items": [{ "employee_id": sw_emp_id }]
    }), &mcp()).unwrap();
    let sw_run_id = sw_run_p["details"]["payRunId"].as_str().unwrap().to_string();
    approve(&sw_conn, "b_sw", &sw_run_p);

    // Case A: custom active_taxpack_id starting with "taxpack-2026-" must NOT be treated as official.
    sw_conn.execute("UPDATE books SET active_taxpack_id = 'taxpack-2026-custom' WHERE id = 'b_sw'", &[]).unwrap();
    assert!(!obb_core::taxpack::is_official_taxpack_for_book(&sw_conn, "b_sw").unwrap().0);
    let custom_tr_err = call_tool(&sw_conn, "b_sw", "propose_document_transition", &json!({
        "idempotency_key": "issue-sw-custom",
        "doc_id": sw_run_id,
        "action": "issue"
    }), &mcp()).unwrap_err();
    assert_eq!(custom_tr_err.code, "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED");
    let custom_direct_err = obb_core::module_docs::transition_module_doc_status(
        &sw_conn, "b_sw", &sw_run_id, "issued", None, "local", NOW, true,
    ).unwrap_err();
    assert_eq!(custom_direct_err.code, "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED");

    // Case B: country switched to GB after draft created on CA.
    sw_conn.execute("UPDATE books SET country = 'GB', active_taxpack_id = 'taxpack-2026' WHERE id = 'b_sw'", &[]).unwrap();
    assert!(!obb_core::taxpack::is_official_taxpack_for_book(&sw_conn, "b_sw").unwrap().0);
    let gb_tr_err = call_tool(&sw_conn, "b_sw", "propose_document_transition", &json!({
        "idempotency_key": "issue-sw-gb",
        "doc_id": sw_run_id,
        "action": "issue"
    }), &mcp()).unwrap_err();
    assert_eq!(gb_tr_err.code, "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED");
    let gb_direct_err = obb_core::module_docs::transition_module_doc_status(
        &sw_conn, "b_sw", &sw_run_id, "issued", None, "local", NOW, true,
    ).unwrap_err();
    assert_eq!(gb_direct_err.code, "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED");
    assert!(verify_and_repair_book_invariants(&de_conn, "b_de", false).unwrap().ok);
}

#[test]
fn payroll_td1_w4_and_manual_override_contract() {
    // CA TD1 + manual tax override
    let ca = setup_book("b_td1", "CA", "ON", "CAD", 5_000_000);
    install_payroll(&ca, "b_td1");
    let e_def_p = call_tool(&ca, "b_td1", "propose_employee", &json!({
        "idempotency_key": "emp-td1-def", "name": "Default TD1", "province": "ON",
        "frequency": "biweekly", "gross_pay": "5000.00"
    }), &mcp()).unwrap();
    let e_def_id = e_def_p["details"]["employeeId"].as_str().unwrap().to_string();
    approve(&ca, "b_td1", &e_def_p);

    let e_hi_p = call_tool(&ca, "b_td1", "propose_employee", &json!({
        "idempotency_key": "emp-td1-hi", "name": "High TD1", "province": "ON",
        "frequency": "biweekly", "gross_pay": "5000.00",
        "td1": { "federalClaimAmount": 30000, "provincialClaimAmount": 25000 }
    }), &mcp()).unwrap();
    let e_hi_id = e_hi_p["details"]["employeeId"].as_str().unwrap().to_string();
    approve(&ca, "b_td1", &e_hi_p);

    let run_cmp = call_tool(&ca, "b_td1", "propose_pay_run", &json!({
        "idempotency_key": "run-td1-cmp", "pay_date": "2026-06-15", "dry_run": true,
        "items": [{ "employee_id": e_def_id }, { "employee_id": e_hi_id }]
    }), &mcp()).unwrap();
    let slips = run_cmp["details"]["payslips"].as_array().unwrap();
    assert!(
        slips[1]["incomeTaxCents"].as_i64().unwrap() < slips[0]["incomeTaxCents"].as_i64().unwrap(),
        "Higher TD1 claims must reduce Canadian income tax withholding"
    );

    // Manual override with bonus + vacation on $5,000 + $500 + $200 = $5,700 gross
    let run_ovr = call_tool(&ca, "b_td1", "propose_pay_run", &json!({
        "idempotency_key": "run-ovr-1", "pay_date": "2026-06-15", "dry_run": true,
        "items": [{
            "employee_id": e_def_id,
            "bonus_pay": "500.00", "vacation_pay": "200.00",
            "override_federal_tax": "100.00", "override_provincial_tax": "50.00",
            "override_cpp_employee": "80.00", "override_ei_employee": "20.00"
        }]
    }), &mcp()).unwrap();
    let ov = &run_ovr["details"]["payslips"][0];
    assert_eq!(ov["manualTaxOverride"], json!(true));
    assert_eq!(ov["incomeTaxCents"], json!(15000));
    assert_eq!(ov["cppEmployeeCents"], json!(8000));
    assert_eq!(ov["eiEmployeeCents"], json!(2000));
    assert_eq!(ov["netPayCents"], json!(545000));
    assert_eq!(ov["oneTimeCents"]["bonus"], json!(50000));
    assert_eq!(ov["oneTimeCents"]["vacation"], json!(20000));

    // US W-4 married/head_of_household + extra withholding
    let us = setup_book("b_w4", "US", "CA", "USD", 5_000_000);
    install_payroll(&us, "b_w4");
    let u_single_p = call_tool(&us, "b_w4", "propose_employee", &json!({
        "idempotency_key": "emp-us-s", "name": "US Single", "country": "US", "state": "CA",
        "frequency": "biweekly", "gross_pay": "5000.00",
        "w4": { "filingStatus": "single", "extraPerPeriod": 0 }
    }), &mcp()).unwrap();
    let u_single_id = u_single_p["details"]["employeeId"].as_str().unwrap().to_string();
    approve(&us, "b_w4", &u_single_p);

    let u_mfj_p = call_tool(&us, "b_w4", "propose_employee", &json!({
        "idempotency_key": "emp-us-m", "name": "US Married", "country": "US", "state": "CA",
        "frequency": "biweekly", "gross_pay": "5000.00",
        "w4": { "filingStatus": "married", "extraWithholding": 150 }
    }), &mcp()).unwrap();
    let u_mfj_id = u_mfj_p["details"]["employeeId"].as_str().unwrap().to_string();
    approve(&us, "b_w4", &u_mfj_p);

    let us_run = call_tool(&us, "b_w4", "propose_pay_run", &json!({
        "idempotency_key": "run-us-w4", "pay_date": "2026-06-15", "dry_run": true,
        "items": [{ "employee_id": u_single_id }, { "employee_id": u_mfj_id }]
    }), &mcp()).unwrap();
    let us_slips = us_run["details"]["payslips"].as_array().unwrap();
    assert_ne!(
        us_slips[0]["federalTaxCents"].as_i64().unwrap(),
        us_slips[1]["federalTaxCents"].as_i64().unwrap(),
        "US married filing status + extra withholding must differ from single + $0"
    );
    assert!(
        us_slips[1]["provincialOrStateTaxCents"].as_i64().unwrap() < us_slips[0]["provincialOrStateTaxCents"].as_i64().unwrap(),
        "Married joint state tax in CA must be lower than single"
    );
}

#[test]
fn recorded_actual_withholdings_feed_later_ytd_and_t4() {
    // 按「实际已发」金额手工覆盖 CPP / EI / 所得税并入账后：下一期的年内累计与年终汇总都取实际扣的，不取引擎当时算的。
    let conn = setup_book("b_actual", "CA", "ON", "CAD", 5_000_000);
    install_payroll(&conn, "b_actual");
    let emp = call(&conn, "b_actual", &mcp(), "propose_employee", json!({
        "idempotency_key": "emp-actual", "name": "Qiuchen Li", "province": "ON",
        "frequency": "monthly", "gross_pay": "3276.00", "pay_type": "hourly", "hourly_rate": "26.00"
    }));
    let emp_id = emp["details"]["employeeId"].as_str().unwrap().to_string();
    approve(&conn, "b_actual", &emp);

    let item = |ovr: bool| {
        let mut o = json!({ "employee_id": emp_id, "pay_mode": "hourly", "hours": 126, "hourly_rate": "26", "auto_vacation": true });
        if ovr {
            o["override_federal_tax"] = json!("247.51");
            o["override_provincial_tax"] = json!("151.09");
            o["override_cpp_employee"] = json!("185.37");
            o["override_ei_employee"] = json!("55.88");
        }
        o
    };
    let staged = call(&conn, "b_actual", &mcp(), "propose_pay_run", json!({
        "idempotency_key": "actual-jan", "pay_date": "2026-02-01", "period_start": "2026-01-01", "period_end": "2026-01-31",
        "items": [item(true)]
    }));
    let slip = &staged["details"]["payslips"][0];
    assert_eq!(slip["grossCents"], json!(340704));
    assert_eq!(slip["eiEmployeeCents"], json!(5588));
    assert_eq!(slip["incomeTaxCents"], json!(39860));
    assert_eq!(slip["employeeWithheldCents"], json!(63985));
    assert_eq!(slip["netPayCents"], json!(276719), "实发必须是实际发的数，不被引擎重算覆盖");
    let resolved = approve(&conn, "b_actual", &staged);
    let run_id = resolved["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let issue = call(&conn, "b_actual", &mcp(), "propose_document_transition", json!({
        "idempotency_key": "actual-issue-jan", "doc_id": run_id, "action": "issue"
    }));
    approve(&conn, "b_actual", &issue);

    // 下一期试算：累计带的是实际扣的 185.37 / 55.88 / 398.60
    let feb = call(&conn, "b_actual", &mcp(), "propose_pay_run", json!({
        "idempotency_key": "actual-feb-dry", "dry_run": true, "pay_date": "2026-03-01",
        "period_start": "2026-02-01", "period_end": "2026-02-28", "items": [item(false)]
    }));
    let ytd = &feb["details"]["payslips"][0]["ytdPrior"];
    assert_eq!(ytd["cppContributions"].as_f64().unwrap(), 185.37);
    assert_eq!(ytd["eiPremiums"].as_f64().unwrap(), 55.88);
    assert_eq!(ytd["incomeTax"].as_f64().unwrap(), 398.60);
}

#[test]
fn imported_employee_with_only_hourly_rate_dollars_still_prices_hours() {
    // 早期导入的员工档案只有 hourlyRate（元）：按工时发薪不传时薪也要按档案里的 26 元算。
    let conn = setup_book("b_rate", "CA", "ON", "CAD", 1_000_000);
    install_payroll(&conn, "b_rate");
    let emp = call(&conn, "b_rate", &mcp(), "propose_employee", json!({
        "idempotency_key": "emp-rate", "name": "Imported Hourly", "province": "ON", "frequency": "monthly",
        "gross_pay": "3276.00", "pay_type": "hourly", "hourly_rate": "26.00"
    }));
    let emp_id = emp["details"]["employeeId"].as_str().unwrap().to_string();
    let resolved = approve(&conn, "b_rate", &emp);
    let doc_id = resolved["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    // 模拟早期导入：只留 hourlyRate，去掉 hourlyRateCents
    conn.execute(
        "UPDATE jm_module_docs SET payload_json = json_remove(json_set(payload_json, '$.hourlyRate', 26.0), '$.hourlyRateCents') WHERE id = ?",
        &[doc_id.as_str().into()],
    ).unwrap();
    let run = call(&conn, "b_rate", &mcp(), "propose_pay_run", json!({
        "idempotency_key": "rate-dry", "dry_run": true, "pay_date": "2026-02-01",
        "items": [{ "employee_id": emp_id, "pay_mode": "hourly", "hours": 126 }]
    }));
    let slip = &run["details"]["payslips"][0];
    assert_eq!(slip["hourlyRateCents"], json!(2600));
    assert_eq!(slip["regularGrossCents"], json!(327600));
}
