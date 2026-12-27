//! 用途：第六批——「付了发票的一半」：收款工具按单据剩余金额乘比例取数，金额由内核算，卡上写明算法；支持单号、%、分数、小数。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults, snapshot_account_balances};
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

fn setup(tax_registered: bool) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Test Co", "CA", "ON", "CAD", tax_registered, 500_000, NOW).unwrap();
    conn
}

fn mcp() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::ExternalMcp { client_id: "claude".into() },
        now_iso: NOW.into(),
        device_id: "mcp".into(),
        catalog: catalog(),
    }
}

fn owner() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "josh".into() },
        now_iso: NOW.into(),
        device_id: "phone".into(),
        catalog: catalog(),
    }
}

fn call(conn: &DbConn, ctx: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, "b1", name, &args, ctx).unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}

fn call_err(conn: &DbConn, ctx: &ToolContext, name: &str, args: Value) -> obb_core::errors::CoreError {
    match call_tool(conn, "b1", name, &args, ctx) {
        Ok(v) => panic!("{name} unexpectedly succeeded: {v}"),
        Err(e) => e,
    }
}

fn approve(conn: &DbConn, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call(conn, &owner(), "resolve_proposal", json!({ "proposal_id": id, "decision": "approve" }))
}

fn bal(conn: &DbConn, code: &str) -> i64 {
    snapshot_account_balances(conn, "b1").unwrap()[&format!("b1:{code}")].2
}

fn install(conn: &DbConn, module: &str, key: &str) {
    let s = call(conn, &mcp(), "propose_module_toggle", json!({ "idempotency_key": key, "module_id": module, "operation": "install" }));
    assert_eq!(approve(conn, &s)["proposal"]["status"], "approved");
}


fn issued_invoice(conn: &DbConn) -> String {
    install(conn, "mod-invoicing", "m-inv");
    let s = call(conn, &mcp(), "propose_invoice", json!({
        "idempotency_key": "inv-1", "customer": "Smith", "date": "2026-10-01",
        "lines": [{ "description": "Design", "quantity": 2, "unit_price": "1000" }, { "description": "Hosting", "unit_price": "250.50" }]
    }));
    approve(conn, &s);
    let inv = s["details"]["invoiceId"].as_str().unwrap().to_string();
    let t = call(conn, &mcp(), "propose_document_transition", json!({ "idempotency_key": "t1", "doc_id": inv, "action": "issue" }));
    approve(conn, &t);
    inv
}

#[test]
fn half_payment_is_computed_by_kernel_and_stated_on_the_card() {
    let conn = setup(true);
    let inv = issued_invoice(&conn);
    assert_eq!(bal(&conn, "1100"), 254_307);

    // 单号 + 「一半」：254307 / 2 = 127153.5 -> 四舍五入到 127154（$1,271.54），卡上写明
    let p = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "h1", "invoice_id": "INV-0001", "fraction": "一半", "customer": "Smith" }));
    assert_eq!(p["card"]["totalCents"], 127_154);
    assert_eq!(p["details"]["kind"], "invoice_payment");
    assert_eq!(p["details"]["fraction"]["computedCents"], 127_154);
    assert_eq!(p["details"]["fraction"]["ofOpenCents"], 254_307);
    assert_eq!(p["details"]["fraction"]["text"], "1/2");
    let title = p["card"]["title"].as_str().unwrap();
    assert!(title.contains("1271.54") && title.contains("一半") && title.contains("INV-0001"), "{title}");
    assert!(p["details"]["fraction"]["explain"].as_str().unwrap().contains("2543.07"));
    approve(&conn, &p);
    assert_eq!(bal(&conn, "1100"), 254_307 - 127_154);

    // 同一个意思的各种写法得到同一个数：对剩余 127153 的一半 = 63576.5 -> 63577
    for (i, f) in [json!("1/2"), json!("50%"), json!(0.5), json!("half")].iter().enumerate() {
        let p = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": format!("h2-{i}"), "invoice_id": inv, "fraction": f, "dry_run": true }));
        assert_eq!(p["card"]["totalCents"], 63_577, "{f}");
    }
    // 30%：127153 * 0.3 = 38145.9 -> 38146
    let p = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "h3", "invoice_id": inv, "fraction": "30%", "dry_run": true }));
    assert_eq!(p["card"]["totalCents"], 38_146);
}

#[test]
fn fraction_guards_and_exact_amount_unchanged() {
    let conn = setup(true);
    let inv = issued_invoice(&conn);
    // 没有发票：比例没有意义
    let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "g1", "fraction": "1/2", "customer": "Smith" }));
    assert_eq!(e.code, "INVOICE_REQUIRED_FOR_FRACTION");
    // 金额和比例不能同时给
    let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "g2", "fraction": "1/2", "amount": "100", "invoice_id": inv }));
    assert_eq!(e.code, "AMOUNT_AND_FRACTION");
    // 比例超出 0..1 / 看不懂
    for bad in ["2", "0", "-1/2", "abc", "3/2"] {
        let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": format!("g3{bad}"), "fraction": bad, "invoice_id": inv }));
        assert_eq!(e.code, "INVALID_FRACTION", "{bad}");
    }
    // 找不到的单号
    let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "g4", "fraction": "1/2", "invoice_id": "INV-9999" }));
    assert_eq!(e.code, "DOCUMENT_NOT_FOUND");
    // 老用法（给确切金额）不变
    let p = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "g5", "amount": "500", "invoice_id": inv }));
    assert_eq!(p["card"]["totalCents"], 50_000);
    assert!(p["details"].get("fraction").is_none());
    // 没金额也没比例：照旧报错
    let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "g6", "customer": "Walk-in" }));
    assert_eq!(e.code, "INVALID_AMOUNT");
}
