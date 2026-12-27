//! 对外发送与批量类工具（第三批·1）：发送/会计链接/会计包永远先出卡、批准后只入发送队列；改已发出发票一张卡；导入银行流水一张卡并跳过已有。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::load_capsule_catalog;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-12-23T12:00:00.000Z";

fn ctx(external: bool) -> ToolContext {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    ToolContext {
        caller: if external { CallerOrigin::ExternalMcp { client_id: "ai".into() } } else { CallerOrigin::InAppOwner { actor_id: "josh".into() } },
        now_iso: NOW.into(), device_id: "dev".into(), catalog: load_capsule_catalog(&repo.join("modules")).unwrap(),
    }
}
fn try_call(conn: &DbConn, name: &str, args: Value, external: bool) -> Result<Value, obb_core::errors::CoreError> { call_tool(conn, "b1", name, &args, &ctx(external)) }
fn call(conn: &DbConn, name: &str, args: Value, external: bool) -> Value { try_call(conn, name, args, external).unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message)) }
fn approve(conn: &DbConn, staged: &Value) -> Value { call(conn, "resolve_proposal", json!({ "proposal_id": staged["proposalId"], "decision": "approve" }), false) }
fn n(conn: &DbConn, sql: &str) -> i64 { conn.query_i64(sql, &[]).unwrap().unwrap() }

fn setup() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Acme Reno", "CA", "ON", "CAD", true, 1_000_000, NOW).unwrap();
    let s = call(&conn, "propose_module_toggle", json!({ "idempotency_key": "inst", "module_id": "mod-invoicing", "operation": "install" }), true);
    approve(&conn, &s);
    conn
}

fn issued_invoice(conn: &DbConn) -> String {
    let st = call(conn, "propose_plan", json!({ "idempotency_key": "mk", "steps": [
        { "tool": "propose_invoice", "args": { "customer": "Smith Co", "customer_email": "ap@smith.example", "date": "2026-12-01", "lines": [{ "description": "Design", "quantity": 2, "unit_price": "100.00", "tax_rate": 0.13 }] } },
        { "tool": "propose_document_transition", "args": { "doc_id": "$1.documentId", "action": "issue" } }
    ] }), true);
    approve(conn, &st);
    conn.query_string("SELECT id FROM jm_module_docs WHERE doc_type = 'invoice'", &[]).unwrap().unwrap()
}

#[test]
fn sending_is_always_a_card_and_approval_only_queues() {
    let conn = setup();
    let id = issued_invoice(&conn);
    // 外部 AI 与 App 内调用都一样：永远出卡
    for (i, external) in [true, false].into_iter().enumerate() {
        let st = call(&conn, "deliver_document", json!({ "idempotency_key": format!("d{i}"), "doc_id": id }), external);
        assert_eq!(st["needsConfirmation"], true, "{st}");
        assert_eq!(st["externalSend"], true);
    }
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_outbox"), 0, "批准前不入队");
    let st = call(&conn, "deliver_document", json!({ "idempotency_key": "d0", "doc_id": id }), true);
    approve(&conn, &st);
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_outbox WHERE status = 'queued' AND channel = 'email_document' AND target = 'ap@smith.example'"), 1);
    assert_eq!(call(&conn, "list_deliveries", json!({}), true)["count"], 1);

    let link = call(&conn, "create_cpa_link", json!({ "idempotency_key": "l1", "accountant_name": "Lee CPA", "email": "lee@cpa.example" }), true);
    let pack = call(&conn, "export_cpa_pack", json!({ "idempotency_key": "p1", "year": 2026 }), true);
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_outbox"), 1);
    approve(&conn, &link);
    approve(&conn, &pack);
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_outbox"), 3);
    assert_eq!(try_call(&conn, "create_cpa_link", json!({ "idempotency_key": "l2", "email": "bad" }), true).unwrap_err().code, "INVALID_INPUT");
}

#[test]
fn drafts_and_missing_recipients_are_refused() {
    let conn = setup();
    let st = call(&conn, "propose_invoice", json!({ "idempotency_key": "dr", "customer": "NoMail", "date": "2026-12-01", "lines": [{ "description": "x", "quantity": 1, "unit_price": "10" }] }), true);
    approve(&conn, &st);
    let id = conn.query_string("SELECT id FROM jm_module_docs WHERE doc_type = 'invoice'", &[]).unwrap().unwrap();
    assert_eq!(try_call(&conn, "deliver_document", json!({ "idempotency_key": "x", "doc_id": id }), true).unwrap_err().code, "DOCUMENT_NOT_SENDABLE");
}

#[test]
fn amend_issued_invoice_is_one_card_and_all_or_nothing() {
    let conn = setup();
    let id = issued_invoice(&conn);
    let before = n(&conn, "SELECT total_cents FROM jm_module_docs WHERE doc_type = 'invoice'");
    let st = call(&conn, "amend_document", json!({ "idempotency_key": "am", "doc_id": id, "lines": [{ "description": "Design", "quantity": 3, "unit_price": "100.00", "tax_rate": 0.13 }] }), true);
    assert_eq!(st["needsConfirmation"], true, "{st}");
    assert_eq!(n(&conn, "SELECT count(*) FROM ai_proposals WHERE status = 'pending'"), 1);
    assert_eq!(n(&conn, "SELECT total_cents FROM jm_module_docs WHERE doc_type = 'invoice'"), before, "批准前不变");
    approve(&conn, &st);
    assert_eq!(n(&conn, "SELECT total_cents FROM jm_module_docs WHERE doc_type = 'invoice'"), 33900, "3 x 100 + 13%");
    assert_eq!(conn.query_string("SELECT status FROM jm_module_docs WHERE doc_type = 'invoice'", &[]).unwrap().unwrap(), "issued");
    assert_eq!(try_call(&conn, "amend_document", json!({ "idempotency_key": "am2", "doc_id": id }), true).unwrap_err().code, "INVALID_INPUT");
}

#[test]
fn import_statement_is_one_card_and_skips_what_already_exists() {
    let conn = setup();
    let s = call(&conn, "propose_expense", json!({ "idempotency_key": "e1", "amount": "40.00", "merchant": "Staples", "date": "2026-12-02" }), true);
    approve(&conn, &s);
    let rows = json!([
        { "date": "2026-12-02", "description": "Staples", "amount": "-40.00" },
        { "date": "2026-12-03", "description": "Shell fuel", "amount": "-60.00" },
        { "date": "2026-12-04", "description": "Client deposit", "amount": "250.00" }
    ]);
    let st = call(&conn, "import_bank_statement", json!({ "idempotency_key": "imp", "rows": rows }), true);
    assert_eq!(st["needsConfirmation"], true, "{st}");
    assert_eq!(st["importCount"], 2);
    assert_eq!(st["skippedDuplicates"].as_array().unwrap().len(), 1);
    assert_eq!(n(&conn, "SELECT count(*) FROM transactions WHERE status = 'posted'"), 1, "批准前账不变");
    approve(&conn, &st);
    assert_eq!(n(&conn, "SELECT count(*) FROM transactions WHERE status = 'posted'"), 3);
    // 再导一次：全部已有，不出卡
    let again = call(&conn, "import_bank_statement", json!({ "idempotency_key": "imp2", "rows": rows }), true);
    assert_eq!(again["imported"], 0);
    assert_eq!(try_call(&conn, "import_bank_statement", json!({ "idempotency_key": "imp3", "rows": [] }), true).unwrap_err().code, "INVALID_INPUT");
}

#[test]
fn only_the_owner_records_what_happened_and_ai_cannot_claim_it_was_sent() {
    let conn = setup();
    let id = issued_invoice(&conn);
    let st = call(&conn, "deliver_document", json!({ "idempotency_key": "dm1", "doc_id": id }), true);
    assert!(st.to_string().contains("确认后才会发出"), "{st}");
    approve(&conn, &st);
    let l = call(&conn, "list_deliveries", json!({ "status": "queued" }), true);
    let did = l["deliveries"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(l["deliveries"][0]["payload"]["doc_id"], id);
    assert!(l["deliveries"][0]["statusText"].as_str().unwrap().contains("待老板"));
    // 外部 AI 看不到也调不了 mark_delivery
    let e = try_call(&conn, "mark_delivery", json!({ "delivery_id": did, "status": "handed_off" }), true).unwrap_err();
    assert_eq!(e.code, "MCP_CALLER_FORBIDDEN");
    // 计划里也不能夹带对外发送 / 记录发送
    let p = try_call(&conn, "propose_plan", json!({ "idempotency_key": "pl", "steps": [
        { "tool": "deliver_document", "args": { "doc_id": id } }, { "tool": "mark_delivery", "args": { "delivery_id": did, "status": "handed_off" } } ] }), true);
    assert!(p.is_err());
    // 老板：已交给系统分享 → 文案不写「已发出」；再取消
    let r = call(&conn, "mark_delivery", json!({ "delivery_id": did, "status": "handed_off", "method": "share" }), false);
    assert!(r["summary"].as_str().unwrap().contains("待老板亲手点发送") && !r["summary"].as_str().unwrap().contains("已发出"), "{r}");
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_outbox WHERE status = 'handed_off'"), 1);
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_outbox WHERE status = 'sent'"), 0, "内核从不自己写 sent");
    call(&conn, "mark_delivery", json!({ "delivery_id": did, "status": "cancelled" }), false);
    assert_eq!(call(&conn, "list_deliveries", json!({}), true)["deliveries"][0]["status"], "cancelled");
    // sent 没有云端服务商证据一律拒绝（系统分享不能冒充已发出）
    assert_eq!(try_call(&conn, "mark_delivery", json!({ "delivery_id": did, "status": "sent" }), false).unwrap_err().code, "INVALID_INPUT");
    assert_eq!(try_call(&conn, "mark_delivery", json!({ "delivery_id": did, "status": "sent", "method": "share", "note": "x" }), false).unwrap_err().code, "INVALID_INPUT");
    // 带云端邮件服务商证据才可记 sent（老板在 App 确认后云端真发送）
    let sent = call(&conn, "mark_delivery", json!({ "delivery_id": did, "status": "sent", "method": "email_cloud", "note": "resend idl_test123" }), false);
    assert_eq!(sent["status"], "sent");
    assert_eq!(n(&conn, "SELECT count(*) FROM jm_outbox WHERE status = 'sent'"), 1);
}

#[test]
fn credit_note_reduces_invoice_open_balance() {
    let conn = setup();
    let id = issued_invoice(&conn); // 2 x 100 + 13% = 226.00
    let st = call(&conn, "propose_credit_note", json!({ "idempotency_key": "cn1", "invoice_id": id, "amount": "113.00", "date": "2026-12-20", "reason": "half returned" }), true);
    assert_eq!(st["needsConfirmation"], true, "{st}");
    approve(&conn, &st);
    assert_eq!(n(&conn, "SELECT paid_cents FROM jm_module_docs WHERE doc_type = 'invoice'"), 11300);
    assert_eq!(conn.query_string("SELECT status FROM jm_module_docs WHERE doc_type = 'invoice'", &[]).unwrap().unwrap(), "partial");
    // 超未付余额拒绝
    assert!(try_call(&conn, "propose_credit_note", json!({ "idempotency_key": "cn2", "invoice_id": id, "amount": "200.00" }), true).is_err());
}
