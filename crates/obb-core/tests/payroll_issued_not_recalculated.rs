//! O-28 / O-29 合并保护：奖金预扣算法改了以后，**已经发过（issued）的工资单不会被重算**，
//! 只有之后新算 / 新建的发薪单用新算法。证据：已发薪单的存档内容与过账金额在后续任何新算之后逐字节不变，
//! 且改动它仍被锁拒绝；之后的同日期试算和新发薪单不会回头碰它。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, snapshot_account_balances, verify_and_repair_book_invariants,
};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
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

fn stored_payload(conn: &DbConn, id: &str) -> String {
    let rows = conn
        .query_json_rows("SELECT payload_json FROM jm_module_docs WHERE id = ?", &[id.into()])
        .unwrap();
    rows[0]["payload_json"].as_str().unwrap().to_string()
}

fn gl(conn: &DbConn, book_id: &str) -> Vec<i64> {
    ["1000", "2300", "9060"].iter().map(|c| bal(conn, book_id, c)).collect()
}

#[test]
fn issued_payslips_are_never_recalculated_only_new_runs_use_the_current_method() {
    let conn = setup_book("b_frozen", "CA", "ON", "CAD", 5_000_000);
    install_payroll(&conn, "b_frozen");
    let emp_p = call(&conn, "b_frozen", &mcp(), "propose_employee", json!({
        "idempotency_key": "emp-f", "name": "Frozen Emp", "province": "ON",
        "frequency": "biweekly", "gross_pay": "3000.00"
    }));
    let emp_id = emp_p["details"]["employeeId"].as_str().unwrap().to_string();
    approve(&conn, "b_frozen", &emp_p);

    // 3 月发一张带 2000 元奖金的工资单并过账（已发）。
    let run1_p = call(&conn, "b_frozen", &mcp(), "propose_pay_run", json!({
        "idempotency_key": "run-f1", "pay_date": "2026-03-15",
        "items": [{ "employee_id": emp_id, "bonus_pay": "2000.00" }]
    }));
    let run1_id = run1_p["details"]["payRunId"].as_str().unwrap().to_string();
    approve(&conn, "b_frozen", &run1_p);
    let issue = call(&conn, "b_frozen", &mcp(), "propose_document_transition", json!({
        "idempotency_key": "issue-f1", "doc_id": run1_id, "action": "issue"
    }));
    approve(&conn, "b_frozen", &issue);

    let payload_before = stored_payload(&conn, &run1_id);
    let gl_before = gl(&conn, "b_frozen");
    let slip_tax_before = run1_p["details"]["payslips"][0]["incomeTaxCents"].as_i64().unwrap();
    assert!(gl_before[2] > 0 && gl_before[1] > 0, "issued run must be posted");
    assert!(payload_before.contains("payslips"));

    // 之后任何「新算」：同日期同奖金的只读试算、另一个日期的 dry-run、4 月新发薪单（草稿并发出）。
    let calc = call(&conn, "b_frozen", &mcp(), "calculate_payroll", json!({
        "pay_date": "2026-03-15", "items": [{ "employee_id": emp_id, "bonus_pay": "2000.00" }]
    }));
    assert_eq!(calc["ok"], true);
    call(&conn, "b_frozen", &mcp(), "propose_pay_run", json!({
        "idempotency_key": "run-f-dry", "pay_date": "2026-03-29", "dry_run": true,
        "items": [{ "employee_id": emp_id, "bonus_pay": "2000.00" }]
    }));
    let run2_p = call(&conn, "b_frozen", &mcp(), "propose_pay_run", json!({
        "idempotency_key": "run-f2", "pay_date": "2026-04-15",
        "items": [{ "employee_id": emp_id, "bonus_pay": "2000.00" }]
    }));
    let run2_id = run2_p["details"]["payRunId"].as_str().unwrap().to_string();
    approve(&conn, "b_frozen", &run2_p);
    assert_ne!(run1_id, run2_id);

    // 已发那张：存档内容逐字节不变；过账金额里只多出新单的部分（run1 部分不变）。
    assert_eq!(stored_payload(&conn, &run1_id), payload_before, "issued pay run payload must not be rewritten");
    assert_eq!(gl(&conn, "b_frozen"), gl_before, "a draft run posts nothing; issued run's postings stay as they were");
    let detail = call(&conn, "b_frozen", &mcp(), "get_document_detail", json!({ "id": run1_id }));
    assert_eq!(detail["document"]["status"], "issued");
    assert_eq!(detail["document"]["isLocked"], true);
    let stored: Value = serde_json::from_str(&payload_before).unwrap();
    assert_eq!(
        (stored["payslips"][0]["breakdown"]["incomeTax"].as_f64().unwrap() * 100.0).round() as i64,
        slip_tax_before,
        "stored slip keeps the withholding computed when it was issued"
    );

    // 没有任何路径能改它：直接改库、重新提议同一张都被锁拒绝。
    let sql_err = conn
        .execute(&format!("UPDATE jm_module_docs SET total_cents = 1 WHERE id = '{run1_id}'"), &[])
        .unwrap_err();
    assert_eq!(sql_err.code, "ISSUED_DOCUMENT_LOCKED");
    let tool_err = call_tool(&conn, "b_frozen", "propose_pay_run", &json!({
        "idempotency_key": "edit-f1", "pay_run_id": run1_id
    }), &mcp()).unwrap_err();
    assert_eq!(tool_err.code, "ISSUED_DOCUMENT_LOCKED");

    // 对账/修复流程也不会重算已发工资单。
    assert!(verify_and_repair_book_invariants(&conn, "b_frozen", false).unwrap().ok);
    assert_eq!(stored_payload(&conn, &run1_id), payload_before);

    // 新单（4 月）是用当前方法新算的：存在于草稿里，不影响 3 月那张。
    let run2_payload: Value = serde_json::from_str(&stored_payload(&conn, &run2_id)).unwrap();
    assert!(run2_payload["payslips"][0]["breakdown"]["incomeTax"].as_f64().unwrap() > 0.0);
}
