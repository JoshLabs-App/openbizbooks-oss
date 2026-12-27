//! 改账类意图工具（AI 原生反审批 6）：作废/恢复/改一笔/批量改分类/联系人——全部先预演、出确认卡、老板批准后才变。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-12-23T12:00:00.000Z";

fn ctx(external: bool) -> ToolContext {
    ToolContext {
        caller: if external { CallerOrigin::ExternalMcp { client_id: "ai".into() } } else { CallerOrigin::InAppOwner { actor_id: "josh".into() } },
        now_iso: NOW.into(),
        device_id: "dev".into(),
        catalog: Vec::new(),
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
fn approve(conn: &DbConn, staged: &Value) -> Value {
    call(conn, "resolve_proposal", json!({ "proposal_id": staged["proposalId"], "decision": "approve" }), false)
}
fn post(conn: &DbConn, key: &str, amount: &str, merchant: &str, date: &str) -> String {
    let s = call(conn, "propose_expense", json!({ "idempotency_key": key, "amount": amount, "merchant": merchant, "date": date }), true);
    approve(conn, &s)["proposal"]["resolvedEntityId"].as_str().unwrap().to_string()
}
fn tx_status(conn: &DbConn, id: &str) -> (String, i64) {
    let r = conn.query_json_rows("SELECT status, total_cents FROM transactions WHERE id = ?", &[id.into()]).unwrap();
    (r[0]["status"].as_str().unwrap().to_string(), r[0]["total_cents"].as_i64().unwrap())
}

#[test]
fn void_and_restore_need_the_owner_and_can_be_undone() {
    let conn = setup();
    let tx = post(&conn, "e1", "40.00", "Staples", "2026-12-20");
    // 预演：不出卡
    let dry = call(&conn, "void_entry", json!({ "idempotency_key": "v0", "tx_id": tx, "dry_run": true }), true);
    assert_eq!(dry["needsConfirmation"], false);
    // 外部 AI 只能出卡，账不变
    let staged = call(&conn, "void_entry", json!({ "idempotency_key": "v1", "tx_id": tx, "reason": "重复" }), true);
    assert_eq!(staged["needsConfirmation"], true);
    assert!(staged["summary"].as_str().unwrap().contains("作废"), "{staged}");
    assert_eq!(tx_status(&conn, &tx).0, "posted");
    // 老板批准 → 作废；回执里的撤销句柄是 restore_entry
    let done = approve(&conn, &staged);
    assert_eq!(tx_status(&conn, &tx).0, "void");
    assert_eq!(done["undo"]["kind"], "restore_entry");
    // 已作废的不能再作废；恢复同样先出卡
    assert_eq!(try_call(&conn, "void_entry", json!({ "idempotency_key": "v2", "tx_id": tx }), true).unwrap_err().code, "INVALID_INPUT");
    let back = call(&conn, "restore_entry", json!({ "idempotency_key": "r1", "tx_id": tx }), true);
    assert_eq!(tx_status(&conn, &tx).0, "void");
    approve(&conn, &back);
    assert_eq!(tx_status(&conn, &tx).0, "posted");
    // 不存在的 id：带恢复建议
    let e = try_call(&conn, "void_entry", json!({ "idempotency_key": "v3", "tx_id": "tx:nope" }), true).unwrap_err();
    assert_eq!(e.code, "TRANSACTION_NOT_FOUND");
    assert!(e.recovery_hint.unwrap_or_default().contains("query_ledger"));
}

#[test]
fn amend_rehearses_then_applies_only_after_approval() {
    let conn = setup();
    let tx = post(&conn, "e1", "50.00", "Shell", "2026-12-20");
    let (_, before) = tx_status(&conn, &tx);
    let e = try_call(&conn, "amend_entry", json!({ "idempotency_key": "a0", "tx_id": tx }), true).unwrap_err();
    assert_eq!(e.code, "INVALID_INPUT"); // 什么都没改
    let bad = try_call(&conn, "amend_entry", json!({ "idempotency_key": "a1", "tx_id": tx, "expense_account": "0000" }), true);
    assert!(bad.is_err(), "不存在的科目当场报错，不出卡");
    let staged = call(&conn, "amend_entry", json!({ "idempotency_key": "a2", "tx_id": tx, "amount": "80.00", "memo": "Shell 加油" }), true);
    assert_eq!(staged["needsConfirmation"], true);
    assert_eq!(tx_status(&conn, &tx).1, before, "批准前账不变");
    approve(&conn, &staged);
    assert_ne!(tx_status(&conn, &tx).1, before);
}

#[test]
fn bulk_recategorize_previews_exact_ids_and_refuses_broad_filters() {
    let conn = setup();
    let ids: Vec<String> = (0..3).map(|i| post(&conn, &format!("u{i}"), "20.00", "Uber ride", &format!("2026-12-1{i}"))).collect();
    post(&conn, "other", "9.00", "Staples", "2026-12-15");
    let broad = try_call(&conn, "bulk_recategorize", json!({ "idempotency_key": "b0", "filter": {}, "to_account": "8523" }), true).unwrap_err();
    assert!(broad.message.contains("too broad"), "{}", broad.message);
    let dry = call(&conn, "bulk_recategorize", json!({ "idempotency_key": "b1", "filter": { "text": "uber" }, "to_account": "8523", "dry_run": true }), true);
    assert_eq!(dry["needsConfirmation"], false);
    let staged = call(&conn, "bulk_recategorize", json!({ "idempotency_key": "b2", "filter": { "text": "uber" }, "to_account": "8523" }), true);
    assert_eq!(staged["preview"]["count"], 3, "{staged}");
    assert_eq!(staged["preview"]["txIds"].as_array().unwrap().len(), 3);
    let done = approve(&conn, &staged);
    assert_eq!(done["proposal"]["status"], "approved");
    for id in &ids {
        let code = conn.query_string("SELECT a.code FROM transaction_lines l JOIN accounts a ON a.id = l.account_id WHERE l.transaction_id = ? AND a.code = '8523'", &[id.as_str().into()]).unwrap();
        assert_eq!(code.as_deref(), Some("8523"), "{id} 应已改到 8523");
    }
    // Staples 没动
    let moved: i64 = conn.query_i64("SELECT count(*) FROM transaction_lines l JOIN accounts a ON a.id = l.account_id WHERE a.code = '8523'", &[]).unwrap().unwrap();
    assert_eq!(moved, 3);
}

#[test]
fn manage_contact_stages_a_card_and_same_name_updates() {
    let conn = setup();
    let staged = call(&conn, "manage_contact", json!({ "idempotency_key": "c1", "name": "Maple Corp", "role": "customer", "email": "ap@maple.test" }), true);
    assert!(staged["summary"].as_str().unwrap().contains("新建联系人"), "{staged}");
    let n: i64 = conn.query_i64("SELECT count(*) FROM contacts WHERE name = 'Maple Corp'", &[]).unwrap().unwrap();
    assert_eq!(n, 0, "批准前没有联系人");
    approve(&conn, &staged);
    let again = call(&conn, "manage_contact", json!({ "idempotency_key": "c2", "name": "maple corp", "phone": "555" }), true);
    assert!(again["summary"].as_str().unwrap().contains("更新联系人"));
    approve(&conn, &again);
    let n: i64 = conn.query_i64("SELECT count(*) FROM contacts WHERE lower(name) = 'maple corp'", &[]).unwrap().unwrap();
    assert_eq!(n, 1, "同名不重复");
    assert!(try_call(&conn, "manage_contact", json!({ "idempotency_key": "c3", "name": "X", "email": "nope" }), true).is_err());
}

#[test]
fn period_checklist_is_readable_by_external_ai() {
    let conn = setup();
    let r = call(&conn, "get_period_checklist", json!({ "period_end": "2026-11-30" }), true);
    assert_eq!(r["ok"], true);
    assert!(r["checklist"]["checks"].as_array().unwrap().len() > 1);
}
