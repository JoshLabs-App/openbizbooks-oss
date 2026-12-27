//! 只读分析类工具（第三批·1）：年末表单、工资试算、申报底稿、假设推演、对账、导出、催款草稿、多账本对比——都不写账。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-12-23T12:00:00.000Z";

fn ctx() -> ToolContext { ToolContext { caller: CallerOrigin::ExternalMcp { client_id: "ai".into() }, now_iso: NOW.into(), device_id: "d".into(), catalog: vec![] } }
fn owner() -> ToolContext { ToolContext { caller: CallerOrigin::InAppOwner { actor_id: "josh".into() }, now_iso: NOW.into(), device_id: "d".into(), catalog: vec![] } }
fn setup() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Acme Reno", "CA", "ON", "CAD", true, 1_000_000, NOW).unwrap();
    conn
}
fn call(conn: &DbConn, name: &str, args: Value) -> Value { call_tool(conn, "b1", name, &args, &ctx()).unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message)) }
fn post(conn: &DbConn, key: &str, amount: &str, merchant: &str, date: &str) -> String {
    let s = call(conn, "propose_expense", json!({ "idempotency_key": key, "amount": amount, "merchant": merchant, "date": date }));
    call_tool(conn, "b1", "resolve_proposal", &json!({ "proposal_id": s["proposalId"], "decision": "approve" }), &owner()).unwrap()["proposal"]["resolvedEntityId"].as_str().unwrap().to_string()
}

#[test]
fn read_tools_answer_from_the_ledger_and_write_nothing() {
    let conn = setup();
    post(&conn, "e1", "113.00", "Staples", "2026-12-10");
    let before: i64 = conn.query_i64("SELECT count(*) FROM transactions", &[]).unwrap().unwrap();

    let wi = call(&conn, "run_what_if", json!({ "kind": "purchase", "amount": "5000" }));
    assert_eq!(wi["before"]["cashCents"].as_i64().unwrap() - wi["after"]["cashCents"].as_i64().unwrap(), 500_000);
    assert!(wi["salesTaxCreditCents"].as_i64().unwrap() > 0 && wi["note"].as_str().unwrap().contains("not estimated"));

    let rb = call(&conn, "reconcile_bank", json!({ "statement_balance": "9000.00", "lines": [{ "date": "2026-12-11", "amount": "-113.00", "description": "STAPLES" }, { "date": "2026-12-12", "amount": "-48.20", "description": "MYSTERY" }] }));
    assert_eq!(rb["matched"].as_array().unwrap().len(), 1);
    assert_eq!(rb["unmatched"][0]["next"], "propose_expense");
    assert!(rb["differenceCents"].is_number());

    let ex = call(&conn, "export_ledger", json!({ "date_from": "2026-12-01" }));
    assert!(ex["csv"].as_str().unwrap().contains("Staples") && ex["truncated"] == false);

    let tr = call(&conn, "prepare_tax_return", json!({}));
    assert!(tr["lines"].as_array().unwrap().iter().any(|l| l["line"] == "109"), "{tr}");

    assert!(call(&conn, "draft_collection_message", json!({}))["summary"].as_str().unwrap().contains("不需要催款"));
    assert_eq!(call(&conn, "cross_book_report", json!({}))["books"].as_array().unwrap().len(), 1);
    let yf = call(&conn, "get_year_end_forms", json!({ "year": 2026 }));
    assert_eq!(yf["form"], "T4");
    assert_eq!(yf["employees"].as_array().unwrap().len(), 0);

    assert_eq!(conn.query_i64("SELECT count(*) FROM transactions", &[]).unwrap().unwrap(), before, "只读工具没写账");
    assert_eq!(conn.query_i64("SELECT count(*) FROM ai_proposals WHERE status='pending'", &[]).unwrap().unwrap(), 0);
}

#[test]
fn payroll_preview_without_employees_points_to_propose_employee() {
    let conn = setup();
    let e = call_tool(&conn, "b1", "calculate_payroll", &json!({ "pay_date": "2026-12-15" }), &ctx()).unwrap_err();
    assert!(!e.code.is_empty());
    assert_eq!(conn.query_i64("SELECT count(*) FROM jm_module_docs", &[]).unwrap().unwrap(), 0);
}

#[test]
fn proposal_status_is_the_receipt_an_external_ai_can_read() {
    let conn = setup();
    let none = call(&conn, "get_proposal_status", json!({ "idempotency_key": "k-none" }));
    assert_eq!(none["found"], false);
    assert_eq!(none["state"], "not_on_device_yet");
    let staged = call(&conn, "propose_expense", json!({ "idempotency_key": "k1", "amount": "20.00", "merchant": "Shell", "date": "2026-12-10" }));
    let st = call(&conn, "get_proposal_status", json!({ "idempotency_key": "k1" }));
    assert_eq!((st["found"].clone(), st["state"].clone()), (json!(true), json!("waiting_for_owner")), "{st}");
    call_tool(&conn, "b1", "resolve_proposal", &json!({ "proposal_id": staged["proposalId"], "decision": "reject", "reason": "不对" }), &owner()).unwrap();
    let st = call(&conn, "get_proposal_status", json!({ "proposal_id": staged["proposalId"] }));
    assert_eq!(st["state"], "rejected", "{st}");
    assert!(call_tool(&conn, "b1", "get_proposal_status", &json!({}), &ctx()).is_err());
    let s2 = call(&conn, "propose_expense", json!({ "idempotency_key": "k2", "amount": "9.00", "merchant": "Tim", "date": "2026-12-11" }));
    call_tool(&conn, "b1", "resolve_proposal", &json!({ "proposal_id": s2["proposalId"], "decision": "approve" }), &owner()).unwrap();
    assert_eq!(call(&conn, "get_proposal_status", json!({ "idempotency_key": "k2" }))["state"], "approved");
}
