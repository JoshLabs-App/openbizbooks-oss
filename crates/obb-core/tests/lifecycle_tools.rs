//! 生命周期类工具（第三批·1）：提醒 / 账本 / 关账 / 合并重复 / 附小票 / 目标——写类全部先出确认卡，老板批准才变。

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
fn try_call(conn: &DbConn, name: &str, args: Value, external: bool) -> Result<Value, obb_core::errors::CoreError> { call_tool(conn, "b1", name, &args, &ctx(external)) }
fn call(conn: &DbConn, name: &str, args: Value, external: bool) -> Value { try_call(conn, name, args, external).unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message)) }
fn approve(conn: &DbConn, staged: &Value) -> Value { call(conn, "resolve_proposal", json!({ "proposal_id": staged["proposalId"], "decision": "approve" }), false) }
fn post(conn: &DbConn, key: &str, amount: &str, merchant: &str, date: &str) -> String {
    let s = call(conn, "propose_expense", json!({ "idempotency_key": key, "amount": amount, "merchant": merchant, "date": date }), true);
    approve(conn, &s)["proposal"]["resolvedEntityId"].as_str().unwrap().to_string()
}
fn n(conn: &DbConn, sql: &str) -> i64 { conn.query_i64(sql, &[]).unwrap().unwrap() }

#[test]
fn reminders_are_cards_then_listed_due_and_closable() {
    let conn = setup();
    let st = call(&conn, "create_reminder", json!({ "idempotency_key": "r1", "title": "给 Smith 催款", "due_date": "2026-12-20" }), true);
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_reminders"), 0, "批准前没有提醒");
    approve(&conn, &st);
    let l = call(&conn, "list_reminders", json!({}), true);
    assert_eq!(l["count"], 1);
    assert_eq!(l["reminders"][0]["overdue"], true);
    let m = call(&conn, "get_system_manifest", json!({}), true);
    assert!(m["suggestedActions"].as_array().unwrap().iter().any(|s| s["probeId"] == "reminders_due"), "{m}");
    let id = l["reminders"][0]["id"].as_str().unwrap().to_string();
    let done = call(&conn, "create_reminder", json!({ "idempotency_key": "r2", "action": "done", "reminder_id": id }), true);
    approve(&conn, &done);
    assert_eq!(call(&conn, "list_reminders", json!({}), true)["count"], 0);
    assert_eq!(try_call(&conn, "create_reminder", json!({ "idempotency_key": "r3", "title": "x", "due_date": "next friday" }), true).unwrap_err().code, "INVALID_DATE");
}

#[test]
fn books_list_switch_and_create_needs_the_owner() {
    let conn = setup();
    assert_eq!(call(&conn, "manage_book", json!({}), true)["books"].as_array().unwrap().len(), 1);
    let st = call(&conn, "manage_book", json!({ "idempotency_key": "b1k", "action": "create", "name": "Rental" }), true);
    assert_eq!(n(&conn, "SELECT count(*) FROM books"), 1, "批准前不建");
    let done = approve(&conn, &st);
    assert_eq!(n(&conn, "SELECT count(*) FROM books"), 2);
    assert!(done["proposal"]["resolvedEntityId"].as_str().unwrap().starts_with("bk_"));
    let sw = call(&conn, "manage_book", json!({ "action": "switch", "name": "rental" }), true);
    assert_eq!(sw["switchTo"]["name"], "Rental");
    assert_eq!(try_call(&conn, "manage_book", json!({ "idempotency_key": "dup", "action": "create", "name": "rental" }), true).unwrap_err().code, "INVALID_INPUT");
}

#[test]
fn close_period_is_rehearsed_and_its_own_card_does_not_block_itself() {
    let conn = setup();
    post(&conn, "e1", "30.00", "Shell", "2026-11-10");
    // 未来/当天不能关
    assert_eq!(try_call(&conn, "close_period", json!({ "idempotency_key": "c0", "lock_date": "2026-12-31" }), true).unwrap_err().code, "INVALID_INPUT");
    // 十一月里还有一张没确认的卡 → 硬门槛挡住，出卡前就报
    let pending = call(&conn, "propose_expense", json!({ "idempotency_key": "p", "amount": "9.00", "merchant": "Open", "date": "2026-11-20" }), true);
    let blocked = try_call(&conn, "close_period", json!({ "idempotency_key": "c1", "lock_date": "2026-11-30" }), true).unwrap_err();
    assert_eq!(blocked.code, "PERIOD_CLOSE_BLOCKED");
    approve(&conn, &pending);
    let st = call(&conn, "close_period", json!({ "idempotency_key": "c2", "lock_date": "2026-11-30", "force": true }), true);
    assert_eq!(st["needsConfirmation"], true);
    assert!(conn.query_string("SELECT metadata_json FROM books WHERE id='b1'", &[]).unwrap().unwrap().find("lockDate").is_none(), "批准前不锁");
    approve(&conn, &st);
    let late = try_call(&conn, "propose_expense", json!({ "idempotency_key": "x", "amount": "5.00", "date": "2026-11-15" }), true).unwrap_err();
    assert_eq!(late.code, "PERIOD_LOCKED");
}

#[test]
fn merge_duplicates_scans_validates_and_voids_only_true_duplicates() {
    let conn = setup();
    let a = post(&conn, "d1", "75.00", "DupShop", "2026-12-20");
    let b = post(&conn, "d2", "75.00", "DupShop", "2026-12-20");
    let other = post(&conn, "d3", "76.00", "DupShop", "2026-12-20");
    let scan = call(&conn, "merge_duplicates", json!({}), true);
    assert_eq!(scan["groups"].as_array().unwrap().len(), 1);
    let bad = try_call(&conn, "merge_duplicates", json!({ "idempotency_key": "m0", "keep_tx_id": a, "duplicate_tx_ids": [other] }), true).unwrap_err();
    assert!(bad.message.contains("not a duplicate"), "{}", bad.message);
    let st = call(&conn, "merge_duplicates", json!({ "idempotency_key": "m1", "keep_tx_id": a, "duplicate_tx_ids": [b] }), true);
    assert_eq!(n(&conn, "SELECT count(*) FROM transactions WHERE status='void'"), 0);
    approve(&conn, &st);
    assert_eq!(n(&conn, "SELECT count(*) FROM transactions WHERE status='void'"), 1);
}

#[test]
fn receipt_and_goal_cards_apply_only_after_approval() {
    let conn = setup();
    let tx = post(&conn, "h1", "50.00", "Home Depot", "2026-12-22");
    let st = call(&conn, "attach_receipt", json!({ "idempotency_key": "a1", "tx_id": tx, "drive_file_id": "drv_123" }), true);
    assert_eq!(n(&conn, "SELECT count(*) FROM transactions WHERE drive_file_id = 'drv_123'"), 0);
    approve(&conn, &st);
    assert_eq!(n(&conn, "SELECT count(*) FROM transactions WHERE drive_file_id = 'drv_123'"), 1);
    let g = call(&conn, "set_goal", json!({ "idempotency_key": "g1", "kind": "annual_profit", "target_amount": "100000" }), true);
    approve(&conn, &g);
    let book = call(&conn, "get_system_manifest", json!({}), true);
    assert_eq!(book["book"]["id"], "b1");
    assert!(try_call(&conn, "set_goal", json!({ "idempotency_key": "g2", "kind": "nope", "target_amount": "5" }), true).is_err());
}
