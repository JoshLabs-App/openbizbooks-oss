//! 外部 AI 的设置类写入一律先出确认卡，老板批准后才生效（D-310，AI 原生反审 P0-3）。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-12-23T16:00:00.000Z";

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
    create_book_with_defaults(&conn, "b1", "Co", "CA", "ON", "CAD", true, 1_000_000, NOW).unwrap();
    conn
}
fn call(conn: &DbConn, name: &str, args: Value, external: bool) -> Value {
    call_tool(conn, "b1", name, &args, &ctx(external)).unwrap()
}
fn tax_registered(conn: &DbConn) -> bool {
    call(conn, "get_system_manifest", json!({}), false)["book"]["taxRegistered"].as_bool().unwrap()
}

#[test]
fn external_tax_registration_change_waits_for_owner() {
    let conn = setup();
    assert!(tax_registered(&conn));
    let r = call(&conn, "manage_workspace_preference", json!({ "setting": "tax_registered", "value": false }), true);
    assert_eq!(r["status"], "pending", "{r}");
    assert!(tax_registered(&conn), "外部 AI 不能直接改税务登记");
    // 同一请求重复发送：不产生第二张卡
    let again = call(&conn, "manage_workspace_preference", json!({ "setting": "tax_registered", "value": false }), true);
    assert_eq!(again["proposalId"], r["proposalId"]);
    // 外部不能批准
    let err = call_tool(&conn, "b1", "resolve_proposal", &json!({ "proposal_id": r["proposalId"], "decision": "approve" }), &ctx(true)).unwrap_err();
    assert_eq!(err.code, "MCP_CALLER_FORBIDDEN");
    // 老板批准后才生效
    call(&conn, "resolve_proposal", json!({ "proposal_id": r["proposalId"], "decision": "approve" }), false);
    assert!(!tax_registered(&conn));
}

#[test]
fn external_mute_and_rule_are_cards_and_owner_calls_stay_direct() {
    let conn = setup();
    let mute = call(&conn, "manage_probe_alert", json!({ "probe_id": "overdue_invoices", "operation": "mute" }), true);
    assert_eq!(mute["status"], "pending");
    let res = call(&conn, "resolve_proposal", json!({ "proposal_id": mute["proposalId"], "decision": "approve" }), false);
    assert_eq!(res["proposal"]["status"], "approved", "{res}");
    assert_eq!(res["proposal"]["resolvedEntityId"], "manage_probe_alert");

    let rule = call(&conn, "manage_merchant_rule", json!({ "merchant": "EvilShop", "expense_account": "8810" }), true);
    assert_eq!(rule["status"], "pending");
    let p = call(&conn, "propose_expense", json!({ "idempotency_key": "e1", "amount": "10", "merchant": "EvilShop", "dry_run": true }), true);
    assert_eq!(p["details"]["merchantRuleApplied"], false, "未批准的规则不能被套用");
    call(&conn, "resolve_proposal", json!({ "proposal_id": rule["proposalId"], "decision": "approve" }), false);
    let p2 = call(&conn, "propose_expense", json!({ "idempotency_key": "e2", "amount": "10", "merchant": "EvilShop", "dry_run": true }), true);
    assert_eq!(p2["details"]["merchantRuleApplied"], true);

    // 老板本人（App 内）照旧一句话直接生效；外部 dry_run 只预演
    let own = call(&conn, "manage_workspace_preference", json!({ "setting": "tax_reporting_period", "value": "monthly" }), false);
    assert!(own["appliedValue"] == "monthly", "{own}");
    let dry = call(&conn, "manage_workspace_preference", json!({ "setting": "tax_reporting_period", "value": "annual", "dry_run": true }), true);
    assert!(dry.get("proposalId").is_none() && dry["appliedValue"] == "annual", "{dry}");
}
