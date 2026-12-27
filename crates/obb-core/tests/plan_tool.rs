//! propose_plan（AI 原生反审批 7）：一句话多件事 → 一张计划卡，整套预演，老板一次「好」按顺序办完，后一步可引用前一步结果，失败整套回滚。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-12-23T12:00:00.000Z";

fn ctx(external: bool) -> ToolContext {
    ToolContext {
        caller: if external { CallerOrigin::ExternalMcp { client_id: "ai".into() } } else { CallerOrigin::InAppOwner { actor_id: "josh".into() } },
        now_iso: NOW.into(), device_id: "dev".into(), catalog: Vec::new(),
    }
}
fn setup() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Acme Reno", "CA", "ON", "CAD", true, 1_000_000, NOW).unwrap();
    conn
}
fn try_call(conn: &DbConn, name: &str, args: Value, external: bool) -> Result<Value, obb_core::errors::CoreError> {
    call_tool(conn, "b1", name, &args, &ctx(external))
}
fn call(conn: &DbConn, name: &str, args: Value, external: bool) -> Value {
    try_call(conn, name, args, external).unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message))
}
fn count(conn: &DbConn, sql: &str) -> i64 { conn.query_i64(sql, &[]).unwrap().unwrap() }

#[test]
fn plan_chains_steps_with_references_and_applies_only_on_approval() {
    let conn = setup();
    let plan = json!({ "idempotency_key": "p1", "title": "记一笔再改金额并查账", "steps": [
        { "tool": "propose_expense", "args": { "amount": "40.00", "merchant": "Staples", "date": "2026-12-20" } },
        { "tool": "amend_entry", "args": { "tx_id": "$1.transactionId", "amount": "55.00" } },
        { "tool": "query_ledger", "args": { "text": "Staples" } }
    ] });
    let dry = call(&conn, "propose_plan", json!({ "idempotency_key": "p0", "steps": plan["steps"] }).as_object().map(|o| { let mut o = o.clone(); o.insert("dry_run".into(), json!(true)); Value::Object(o) }).unwrap(), true);
    assert_eq!(dry["needsConfirmation"], false);
    assert_eq!(count(&conn, "SELECT count(*) FROM transactions WHERE memo LIKE '%Staples%'"), 0, "预演不留痕");

    let staged = call(&conn, "propose_plan", plan, true);
    assert_eq!(staged["needsConfirmation"], true);
    assert!(staged["summary"].as_str().unwrap().contains("一次办 3 件事"), "{staged}");
    assert_eq!(staged["steps"].as_array().unwrap().len(), 3);
    assert_eq!(count(&conn, "SELECT count(*) FROM transactions WHERE memo LIKE '%Staples%'"), 0, "批准前账不变");
    assert_eq!(count(&conn, "SELECT count(*) FROM ai_proposals WHERE status = 'pending'"), 1, "只有这一张计划卡，没有散落的小卡");

    let done = call(&conn, "resolve_proposal", json!({ "proposal_id": staged["proposalId"], "decision": "approve" }), false);
    assert_eq!(done["proposal"]["status"], "approved", "{done}");
    let total = count(&conn, "SELECT total_cents FROM transactions WHERE memo LIKE '%Staples%' AND status = 'posted'");
    assert_eq!(total, 5500, "第 2 步引用第 1 步的流水 id 改成 55.00");
    assert_eq!(count(&conn, "SELECT count(*) FROM ai_proposals WHERE status = 'pending'"), 0);
    assert_eq!(done["undo"]["kind"], "undo_steps");
}

#[test]
fn a_bad_step_is_reported_with_its_number_and_nothing_is_staged() {
    let conn = setup();
    let e = try_call(&conn, "propose_plan", json!({ "idempotency_key": "p2", "steps": [
        { "tool": "propose_expense", "args": { "amount": "10.00", "merchant": "Shell", "date": "2026-12-20" } },
        { "tool": "amend_entry", "args": { "tx_id": "$1.transactionId", "expense_account": "0000" } }
    ] }), true).unwrap_err();
    assert!(e.message.contains("step 2"), "{} {}", e.code, e.message);
    assert_eq!(count(&conn, "SELECT count(*) FROM ai_proposals"), 0, "什么都没留下");
    assert_eq!(count(&conn, "SELECT count(*) FROM transactions WHERE memo LIKE '%Shell%'"), 0);
}

#[test]
fn references_must_point_backwards_and_plans_cannot_nest_or_self_approve() {
    let conn = setup();
    let fwd = try_call(&conn, "propose_plan", json!({ "idempotency_key": "p3", "steps": [
        { "tool": "void_entry", "args": { "tx_id": "$2.transactionId" } },
        { "tool": "propose_expense", "args": { "amount": "1.00" } }
    ] }), true).unwrap_err();
    assert_eq!(fwd.code, "INVALID_PLAN");
    let nest = try_call(&conn, "propose_plan", json!({ "idempotency_key": "p4", "steps": [
        { "tool": "resolve_proposal", "args": {} }, { "tool": "propose_expense", "args": { "amount": "1.00" } }
    ] }), true).unwrap_err();
    assert_eq!(nest.code, "INVALID_PLAN");
    let one = try_call(&conn, "propose_plan", json!({ "idempotency_key": "p5", "steps": [{ "tool": "propose_expense", "args": { "amount": "1.00" } }] }), true).unwrap_err();
    assert_eq!(one.code, "INVALID_PLAN");
}
