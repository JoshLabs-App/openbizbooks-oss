//! P1-7：假期工龄进阶生效 + ROE/T4A 数据包。
use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::load_capsule_catalog;
use obb_core::jm_catalog::compute_payroll_year_end_summary;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";
fn ctx(owner: bool) -> ToolContext {
    ToolContext {
        caller: if owner { CallerOrigin::InAppOwner { actor_id: "josh".into() } } else { CallerOrigin::ExternalMcp { client_id: "claude".into() } },
        now_iso: NOW.into(), device_id: "phone".into(),
        catalog: load_capsule_catalog(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../modules")).unwrap(),
    }
}
fn call(conn: &DbConn, owner: bool, name: &str, args: Value) -> Value {
    call_tool(conn, "b1", name, &args, &ctx(owner)).unwrap_or_else(|e| panic!("{name}: {e:?}"))
}
fn approve(conn: &DbConn, staged: &Value) {
    call(conn, true, "resolve_proposal", json!({ "proposal_id": staged["proposalId"], "decision": "approve" }));
}

#[test]
fn vacation_seniority_and_roe_t4a() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Test CA", "CA", "ON", "CAD", true, 5_000_000, NOW).unwrap();
    let s = call(&conn, false, "propose_module_toggle", json!({ "idempotency_key": "inst", "module_id": "mod-payroll", "operation": "install" }));
    approve(&conn, &s);
    // 入职 2020-01-15，发薪 2026-03-15：工龄 6 年 ≥5 → 假期率 6%
    let e = call(&conn, false, "propose_employee", json!({
        "idempotency_key": "emp-vet", "name": "Vera Vet", "province": "ON", "frequency": "biweekly",
        "pay_type": "hourly", "hourly_rate": "25.00", "default_hours": 80,
        "hire_date": "2020-01-15", "vacation_rate_early": 4, "vacation_rate_late": 6
    }));
    approve(&conn, &e);
    let emp_id = e["details"]["employeeId"].as_str().unwrap().to_string();
    let run = call(&conn, false, "propose_pay_run", json!({
        "idempotency_key": "run-1", "pay_date": "2026-03-15",
        "items": [{ "employee_id": emp_id, "hours": 80 }]
    }));
    let slip = &run["details"]["payslips"][0];
    assert_eq!(slip["vacationSeniorityApplied"], true, "{slip}");
    assert_eq!(slip["yearsOfService"], 6.0);
    assert!((slip["vacationRateApplied"].as_f64().unwrap() - 0.06).abs() < 1e-9);
    // 常规 80h×$25=$2000，假期 6%=$120
    assert_eq!(slip["oneTimeCents"]["vacation"], 12_000);
    approve(&conn, &run);
    let doc_id = run["proposal"]["resolvedEntityId"].as_str().unwrap_or("").to_string();
    if !doc_id.is_empty() {
        let _ = call_tool(&conn, "b1", "propose_document_transition", &json!({ "idempotency_key": "issue-1", "doc_id": doc_id, "action": "issue" }), &ctx(true));
    }
    let ye = compute_payroll_year_end_summary(&conn, "b1", 2026).unwrap();
    assert!(ye["roe"].is_array() && ye["t4a"].is_array() && ye["t4Summary"].is_object(), "{ye}");
    assert!(ye["remittanceByMonth"].is_array());
    if let Some(roe) = ye["roe"].as_array().and_then(|a| a.first()) {
        assert_eq!(roe["firstDayWorked"], "2020-01-15");
        assert!(roe["missingFields"].as_array().unwrap().iter().any(|x| x.as_str().unwrap().contains("SIN")));
    }
}
