//! 第四批：计划回执 / 待确认列表字段 / 改一笔撤销句柄 / 失败步骤（给界面线补齐的字段）。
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

fn plan(conn: &DbConn, key: &str, steps: Value) -> Value { call(conn, "propose_plan", json!({ "idempotency_key": key, "title": "整理", "steps": steps }), true) }

#[test]
fn plan_summary_is_plain_chinese_and_receipt_carries_every_steps_undo() {
    let conn = setup();
    let a = post(&conn, "e1", "40.00", "Shell", "2026-12-10");
    let b = post(&conn, "e2", "25.00", "Tim", "2026-12-11");
    let st = plan(&conn, "p1", json!([
        { "tool": "void_entry", "args": { "tx_id": a } },
        { "tool": "amend_entry", "args": { "tx_id": b, "amount": "30.00" } },
        { "tool": "propose_expense", "args": { "amount": "12.00", "merchant": "Staples", "date": "2026-12-12" } } ]));
    let summary = st["summary"].as_str().unwrap();
    for en in ["void_entry", "amend_entry", "propose_expense"] { assert!(!summary.contains(en), "摘要里不能有工具英文名：{summary}"); }
    assert!(summary.contains("作废一笔账") && summary.contains("修改一笔账"), "{summary}");
    assert_eq!(st["planTitle"], "整理");
    assert_eq!(st["steps"][0]["label"], "作废一笔账");
    // 待确认列表：预演、步骤、warnings、book、externalSend 都在顶层
    let pend = call(&conn, "list_pending_proposals", json!({}), false);
    let c = &pend["proposals"][0];
    assert_eq!(c["steps"].as_array().unwrap().len(), 3);
    assert_eq!(c["steps"][1]["step"], 2);
    assert_eq!(c["planTitle"], "整理");
    assert_eq!(c["book"]["name"], "Acme Reno");
    assert_eq!(c["externalSend"], false);
    assert!(c["warnings"].is_array());
    assert!(c["summary"].as_str().unwrap().contains("一次办 3 件事"));
    // 批准后：每步都有撤销句柄（作废→恢复、改一笔→改回原值、新记的账→作废）
    let done = approve(&conn, &st);
    let steps = done["undo"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 3, "{done}");
    assert_eq!(steps[0]["undo"]["call"]["tool"], "restore_entry");
    assert_eq!(steps[0]["undo"]["call"]["args"]["tx_id"], a);
    assert_eq!(steps[1]["undo"]["call"]["tool"], "amend_entry");
    assert_eq!(steps[1]["undo"]["call"]["args"]["amount"], "25.00", "改回原来的 25.00");
    assert_eq!(steps[2]["undo"]["call"]["tool"], "void_entry");
    assert_eq!(steps[0]["label"], "作废一笔账");
    assert_eq!(done["planTitle"], "整理");
}

#[test]
fn amend_entry_gives_a_one_tap_undo_that_really_restores_the_old_values() {
    let conn = setup();
    let b = post(&conn, "e2", "25.00", "Tim", "2026-12-11");
    let st = call(&conn, "amend_entry", json!({ "idempotency_key": "am", "tx_id": b, "amount": "33.00", "date": "2026-12-12", "memo": "Tim Hortons" }), true);
    let pend = call(&conn, "list_pending_proposals", json!({}), false);
    assert!(pend["proposals"][0]["preview"]["before"].as_str().unwrap().contains("Tim"), "待确认列表里要有原值：{pend}");
    assert_eq!(pend["proposals"][0]["preview"]["changes"]["amount"], "33.00");
    let done = approve(&conn, &st);
    assert_eq!(done["undo"]["available"], true, "{done}");
    let call_ = &done["undo"]["call"];
    assert_eq!(call_["tool"], "amend_entry");
    assert_eq!(call_["args"]["amount"], "25.00");
    assert_eq!(call_["args"]["date"], "2026-12-11");
    // 照着句柄再走一遍（仍是一张确认卡）：账回到原样
    let back = call(&conn, call_["tool"].as_str().unwrap(), { let mut a = call_["args"].clone(); a["idempotency_key"] = json!("am-undo"); a }, true);
    assert_eq!(back["needsConfirmation"], true);
    approve(&conn, &back);
    let row = conn.query_json_rows("SELECT total_cents, date, memo FROM transactions WHERE id = ?", &[b.as_str().into()]).unwrap();
    assert_eq!(row[0]["total_cents"], 2500);
    assert_eq!(row[0]["date"], "2026-12-11");
    assert!(row[0]["memo"].as_str().unwrap().contains("Tim"));
}

#[test]
fn a_failing_plan_reports_failed_step_as_data() {
    let conn = setup();
    let a = post(&conn, "e1", "10.00", "Shell", "2026-12-10");
    let e = try_call(&conn, "propose_plan", json!({ "idempotency_key": "pf", "steps": [
        { "tool": "void_entry", "args": { "tx_id": a } },
        { "tool": "amend_entry", "args": { "tx_id": "$1.transactionId", "expense_account": "0000" } } ] }), true).unwrap_err();
    let j = serde_json::to_value(&e).unwrap();
    let f = e.failed_step.clone().expect("failedStep");
    assert_eq!(f["step"], 2);
    assert_eq!(f["tool"], "amend_entry");
    assert!(f["reason"].as_str().unwrap().len() > 3);
    assert_eq!(j["failedStep"]["step"], 2, "序列化给界面的字段名是 failedStep");
}

#[test]
fn import_card_keeps_skipped_rows_in_pending_list_and_receipt() {
    let conn = setup();
    post(&conn, "e1", "40.00", "Staples", "2026-12-02");
    let rows = json!([
        { "date": "2026-12-02", "description": "Staples", "amount": "-40.00" },
        { "date": "2026-12-03", "description": "Shell fuel", "amount": "-60.00" }]);
    let st = call(&conn, "import_bank_statement", json!({ "idempotency_key": "imp", "rows": rows }), true);
    assert_eq!(st["importCount"], 1);
    let pend = call(&conn, "list_pending_proposals", json!({}), false);
    assert_eq!(pend["proposals"][0]["importCount"], 1);
    assert_eq!(pend["proposals"][0]["skippedDuplicates"].as_array().unwrap().len(), 1);
    let done = approve(&conn, &st);
    assert_eq!(done["importCount"], 1);
    assert_eq!(done["skippedDuplicates"].as_array().unwrap().len(), 1);
}

#[test]
fn send_cards_are_flagged_and_receipt_status_never_says_sent() {
    use obb_core::capsule_loader::load_capsule_catalog;
    let conn = setup();
    let repo = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let owner = ToolContext { caller: CallerOrigin::InAppOwner { actor_id: "josh".into() }, now_iso: NOW.into(), device_id: "dev".into(), catalog: load_capsule_catalog(&repo.join("modules")).unwrap() };
    let st = call(&conn, "create_cpa_link", json!({ "idempotency_key": "l1", "email": "lee@cpa.example" }), true);
    let pend = call(&conn, "list_pending_proposals", json!({}), false);
    assert_eq!(pend["proposals"][0]["externalSend"], true);
    assert!(pend["proposals"][0]["preview"]["email"].as_str().unwrap().contains("lee@"));
    let done = approve(&conn, &st);
    assert_eq!(done["delivery"]["status"], "queued");
    assert!(done["delivery"]["statusText"].as_str().unwrap().contains("待老板"));
    assert!(done["summary"].as_str().unwrap().contains("还没有发出"));
    assert_eq!(done["undo"]["call"]["tool"], "mark_delivery");
    let did = done["delivery"]["deliveryId"].as_str().unwrap();
    let handed = call_tool(&conn, "b1", "mark_delivery", &json!({ "delivery_id": did, "status": "handed_off" }), &owner).unwrap();
    assert!(handed["statusText"].as_str().unwrap().contains("已交给系统分享"));
    let cancelled = call_tool(&conn, "b1", "mark_delivery", &json!({ "delivery_id": did, "status": "cancelled" }), &owner).unwrap();
    assert!(cancelled["statusText"].as_str().unwrap().contains("没有发出"));
}
