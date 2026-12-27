//! 用途：D-332——①S063 核销：最老发票优先、余额进预收款、卡上逐张写明、先预演后确认；②S097 挪账：个人与公司之间记股东往来（不记费用）、两边留痕、可撤销、大额 Tier 2；
//! ③S094 往另一本账记支出：只允许老板本人在 App 内，外部令牌一律拒绝。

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
fn setup() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Company Co", "CA", "ON", "CAD", true, 5_000_000, NOW).unwrap();
    create_book_with_defaults(&conn, "b2", "Personal", "CA", "ON", "CAD", false, 5_000_000, NOW).unwrap();
    conn
}
fn mcp() -> ToolContext {
    ToolContext { caller: CallerOrigin::ExternalMcp { client_id: "claude".into() }, now_iso: NOW.into(), device_id: "mcp".into(), catalog: catalog() }
}
fn owner() -> ToolContext {
    ToolContext { caller: CallerOrigin::InAppOwner { actor_id: "josh".into() }, now_iso: NOW.into(), device_id: "phone".into(), catalog: catalog() }
}
fn call_b(conn: &DbConn, book: &str, ctx: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, book, name, &args, ctx).unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}
fn call_err(conn: &DbConn, book: &str, ctx: &ToolContext, name: &str, args: Value) -> obb_core::errors::CoreError {
    match call_tool(conn, book, name, &args, ctx) {
        Ok(v) => panic!("{name} unexpectedly succeeded: {v}"),
        Err(e) => e,
    }
}
fn approve(conn: &DbConn, book: &str, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call_b(conn, book, &owner(), "resolve_proposal", json!({ "proposal_id": id, "decision": "approve" }))
}
fn bal(conn: &DbConn, book: &str, code: &str) -> i64 {
    snapshot_account_balances(conn, book).unwrap().get(&format!("{book}:{code}")).map(|x| x.2).unwrap_or(0)
}
fn count_tx(conn: &DbConn, book: &str) -> i64 {
    conn.query_i64("SELECT COUNT(*) FROM transactions WHERE book_id = ? AND status = 'posted'", &[book.into()]).unwrap().unwrap()
}
fn install(conn: &DbConn, module: &str, key: &str) {
    let s = call_b(conn, "b1", &mcp(), "propose_module_toggle", json!({ "idempotency_key": key, "module_id": module, "operation": "install" }));
    approve(conn, "b1", &s);
}
/// 三张 Smith 发票：2026-09-01 INV-0001 $800.00、2026-10-01 INV-0002 $700.00、2026-11-01 INV-0003 $1,000.00（故意乱序开出，验证按日期而不是按开出顺序）
fn three_invoices(conn: &DbConn) {
    install(conn, "mod-invoicing", "m-inv");
    for (i, (date, price)) in [("2026-10-01", "700"), ("2026-09-01", "800"), ("2026-11-01", "1000")].iter().enumerate() {
        let s = call_b(conn, "b1", &mcp(), "propose_invoice", json!({ "idempotency_key": format!("inv-{i}"), "customer": "Smith", "date": date, "lines": [{ "description": "Work", "unit_price": price }] }));
        approve(conn, "b1", &s);
        let inv = s["details"]["invoiceId"].as_str().unwrap().to_string();
        let t = call_b(conn, "b1", &mcp(), "propose_document_transition", json!({ "idempotency_key": format!("t-{i}"), "doc_id": inv, "action": "issue" }));
        approve(conn, "b1", &t);
    }
}
fn open_total(conn: &DbConn) -> i64 {
    conn.query_i64("SELECT COALESCE(SUM(total_cents - paid_cents),0) FROM jm_module_docs WHERE book_id='b1' AND doc_type='invoice'", &[]).unwrap().unwrap()
}

#[test]
fn settlement_goes_oldest_first_and_remainder_to_prepayment() {
    let conn = setup();
    three_invoices(&conn);
    let before_open = open_total(&conn);
    let ar_before = bal(&conn, "b1", "1100");
    let bank_before = bal(&conn, "b1", "1000");

    // 先预演：不写任何东西
    let dry = call_b(&conn, "b1", &mcp(), "settle_customer_payment", json!({ "idempotency_key": "s1", "customer": "Smith", "amount": "1700", "date": "2026-11-21", "dry_run": true }));
    assert_eq!(dry["dryRun"], true);
    assert_eq!(open_total(&conn), before_open);

    // 3000：三张共 2500 全部还清，余额 500 进预收款
    let p = call_b(&conn, "b1", &mcp(), "settle_customer_payment", json!({ "idempotency_key": "s2", "customer": "Smith", "amount": "3000", "date": "2026-11-21" }));
    let pv = &p["preview"];
    let allocs = pv["allocations"].as_array().unwrap();
    assert_eq!(allocs.len(), 3);
    assert_eq!(allocs[0]["docNumber"], "INV-0002"); // 2026-09-01 的 800 最老（开出顺序是第二张）
    // 含 13% HST：800 -> 904.00、700 -> 791.00、1000 -> 1130.00，合计 2825.00；3000 全清后余 175.00 进预收款
    assert_eq!(allocs[0]["applyCents"], 90_400);
    assert_eq!(allocs[1]["docNumber"], "INV-0001");
    assert_eq!(allocs[1]["applyCents"], 79_100);
    assert_eq!(allocs[2]["docNumber"], "INV-0003");
    assert_eq!(allocs[2]["applyCents"], 113_000);
    assert_eq!(pv["prepaymentCents"], 17_500);
    assert!(p["card"]["title"].as_str().unwrap().contains("预收款"));
    assert_eq!(p["card"]["tier"], 2, "3000 超过大额阈值，必须是 Tier 2");
    // 批准前账不动
    assert_eq!(open_total(&conn), before_open);
    assert_eq!(bal(&conn, "b1", "1000"), bank_before);

    let r = approve(&conn, "b1", &p);
    assert_eq!(r["proposal"]["status"], "approved");
    assert_eq!(open_total(&conn), 0);
    assert_eq!(bal(&conn, "b1", "1100"), ar_before - 282_500);
    assert_eq!(bal(&conn, "b1", "1000"), bank_before + 300_000);
    assert_eq!(bal(&conn, "b1", PREPAY), 17_500);
}
const PREPAY: &str = "2150";

#[test]
fn partial_settlement_stops_at_the_amount_with_no_prepayment() {
    let conn = setup();
    three_invoices(&conn);
    let p = call_b(&conn, "b1", &mcp(), "settle_customer_payment", json!({ "idempotency_key": "s3", "customer": "Smith", "amount": "1000", "date": "2026-11-21" }));
    let allocs = p["preview"]["allocations"].as_array().unwrap();
    assert_eq!(allocs.len(), 2);
    assert_eq!(allocs[0]["applyCents"], 90_400);
    assert_eq!(allocs[1]["applyCents"], 9_600);
    assert_eq!(allocs[1]["openAfterCents"], 69_500);
    assert_eq!(p["preview"]["prepaymentCents"], 0);
    approve(&conn, "b1", &p);
    assert_eq!(open_total(&conn), 282_500 - 100_000);
}

#[test]
fn settlement_unknown_customer_asks_instead_of_guessing() {
    let conn = setup();
    three_invoices(&conn);
    let e = call_err(&conn, "b1", &mcp(), "settle_customer_payment", json!({ "idempotency_key": "s4", "customer": "Nobody", "amount": "100" }));
    assert_eq!(e.code, "CUSTOMER_HAS_NO_OPEN_INVOICE");
}

#[test]
fn transfer_is_shareholder_account_in_both_books_not_expense_and_undoable() {
    let conn = setup();
    let bank1 = bal(&conn, "b1", "1000");
    let bank2 = bal(&conn, "b2", "1000");
    // 老板本人：从个人账本（b2）把 $300 垫给公司（b1）
    let s = call_b(&conn, "b2", &owner(), "transfer_between_books", json!({ "idempotency_key": "x1", "to_book": "Company Co", "kind": "owner_advance", "amount": "300", "date": "2026-11-20" }));
    assert_eq!(s["preview"]["recordedAsExpense"], false);
    assert_eq!(s["preview"]["treatment"], "shareholder_current_account");
    assert!(s["card"]["title"].as_str().unwrap().contains("股东往来"));
    assert_eq!(s["card"]["tier"], 1);
    // 批准前两边都没动
    assert_eq!(bal(&conn, "b1", "1000"), bank1);
    assert_eq!(bal(&conn, "b2", "1000"), bank2);

    let r = approve(&conn, "b2", &s);
    assert_eq!(r["proposal"]["status"], "approved");
    assert_eq!(bal(&conn, "b2", "1000"), bank2 - 30_000);
    assert_eq!(bal(&conn, "b2", "1450"), 30_000);
    assert_eq!(bal(&conn, "b1", "1000"), bank1 + 30_000);
    assert_eq!(bal(&conn, "b1", "2450"), 30_000);
    // 不碰任何费用科目
    for b in ["b1", "b2"] {
        assert_eq!(bal(&conn, b, "9270"), 0);
    }
    // 两边各留一笔，来源互相写明
    for b in ["b1", "b2"] {
        let n = conn.query_i64("SELECT COUNT(*) FROM transactions WHERE book_id = ? AND id LIKE 'tx:xbook:%' AND provenance_json LIKE '%shareholder_current_account%'", &[b.into()]).unwrap().unwrap();
        assert_eq!(n, 1, "{b} 应有一笔挪账分录");
    }
    let key = r["executionSummary"]["action"]["transferKey"].as_str().unwrap().to_string();
    assert_eq!(r["undo"]["kind"], "undo_book_transfer");

    // 撤销：先出卡，批准后两边一起作废
    let u = call_b(&conn, "b2", &owner(), "undo_book_transfer", json!({ "idempotency_key": "u1", "transfer_key": key }));
    assert_eq!(bal(&conn, "b2", "1000"), bank2 - 30_000, "撤销卡批准前不动");
    approve(&conn, "b2", &u);
    assert_eq!(bal(&conn, "b2", "1000"), bank2);
    assert_eq!(bal(&conn, "b1", "1000"), bank1);
    assert_eq!(bal(&conn, "b1", "2450"), 0);
    assert_eq!(bal(&conn, "b2", "1450"), 0);
    // 不能撤两次
    let e = call_err(&conn, "b2", &owner(), "undo_book_transfer", json!({ "idempotency_key": "u2", "transfer_key": key }));
    assert_eq!(e.code, "INVALID_INPUT");
}

#[test]
fn large_transfer_is_tier_two_and_company_loan_direction_names_accounts() {
    let conn = setup();
    let s = call_b(&conn, "b1", &owner(), "transfer_between_books", json!({ "idempotency_key": "x2", "to_book": "b2", "kind": "company_loan", "amount": "1000", "date": "2026-11-20" }));
    assert_eq!(s["card"]["tier"], 2, "等于阈值 1,000.00 起就是 Tier 2（多一次确认）");
    approve(&conn, "b1", &s);
    assert_eq!(bal(&conn, "b1", "1450"), 100_000, "公司借给老板：公司记应收");
    assert_eq!(bal(&conn, "b2", "2450"), 100_000, "老板个人记应付公司");
    let small = call_b(&conn, "b1", &owner(), "transfer_between_books", json!({ "idempotency_key": "x3", "to_book": "b2", "kind": "company_loan", "amount": "999.99", "date": "2026-11-20" }));
    assert_eq!(small["card"]["tier"], 1);
}

#[test]
fn transfer_can_take_amount_from_an_existing_entry_without_touching_it() {
    let conn = setup();
    let e = call_b(&conn, "b2", &owner(), "propose_expense", json!({ "idempotency_key": "e1", "amount": "60", "merchant": "Esso", "date": "2026-11-19" }));
    let r = approve(&conn, "b2", &e);
    let tx = r["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let n_before = count_tx(&conn, "b2");
    let s = call_b(&conn, "b2", &owner(), "transfer_between_books", json!({ "idempotency_key": "x4", "to_book": "Company", "kind": "owner_advance", "source_tx_id": tx }));
    assert_eq!(s["card"]["totalCents"], 6_000);
    assert_eq!(s["preview"]["date"], "2026-11-19");
    approve(&conn, "b2", &s);
    assert_eq!(count_tx(&conn, "b2"), n_before + 1, "原分录没被作废，只多了挪账一笔");
}

#[test]
fn external_tokens_cannot_cross_books() {
    let conn = setup();
    // 外部令牌：挪账工具看不到、调不了
    let e = call_err(&conn, "b1", &mcp(), "transfer_between_books", json!({ "idempotency_key": "x5", "to_book": "b2", "kind": "owner_advance", "amount": "10" }));
    assert!(matches!(e.code.as_str(), "OWNER_ONLY" | "TOOL_UNAVAILABLE" | "UNKNOWN_TOOL" | "MCP_CALLER_FORBIDDEN"), "实际错误码 {}", e.code);
    let tools = obb_core::tools::available_tools(&conn, "b1", &CallerOrigin::ExternalMcp { client_id: "claude".into() }).unwrap();
    assert!(!tools.iter().any(|t| t["name"] == "transfer_between_books" || t["name"] == "undo_book_transfer"));
    // 外部令牌带别的账本记支出：拒绝，且什么都没写
    let n2 = count_tx(&conn, "b2");
    let e = call_err(&conn, "b1", &mcp(), "propose_expense", json!({ "idempotency_key": "e2", "amount": "60", "merchant": "Esso", "book": "Personal" }));
    assert_eq!(e.code, "CROSS_BOOK_FORBIDDEN");
    assert_eq!(count_tx(&conn, "b2"), n2);
    let pending = conn.query_i64("SELECT COUNT(*) FROM ai_proposals WHERE book_id = 'b2'", &[]).unwrap().unwrap();
    assert_eq!(pending, 0);
    // 带的是当前账本：照常（不算跨账本）
    let ok = call_b(&conn, "b1", &mcp(), "propose_expense", json!({ "idempotency_key": "e3", "amount": "60", "merchant": "Esso", "book": "Company Co" }));
    assert_eq!(ok["ok"], true);
}

#[test]
fn owner_can_record_an_expense_in_another_book_after_a_card_naming_that_book() {
    let conn = setup();
    let c = call_b(&conn, "b1", &owner(), "propose_expense", json!({ "idempotency_key": "e4", "amount": "60", "merchant": "Esso", "date": "2026-11-20", "book": "Personal" }));
    assert!(c["card"]["title"].as_str().unwrap().contains("Personal"), "卡上写明写进哪一本");
    assert_eq!(c["preview"]["writesTo"], "Personal");
    // 批准前两本都没变
    assert_eq!(count_tx(&conn, "b2"), 0);
    let r = approve(&conn, "b1", &c);
    assert_eq!(r["proposal"]["status"], "approved");
    assert_eq!(count_tx(&conn, "b2"), 1);
    assert_eq!(count_tx(&conn, "b1"), 0);
    // 目标账本里留下已批准的提案（有迹可查）
    let n = conn.query_i64("SELECT COUNT(*) FROM ai_proposals WHERE book_id = 'b2' AND status = 'approved'", &[]).unwrap().unwrap();
    assert_eq!(n, 1);
}

#[test]
fn last_entry_other_book_wording_and_wrong_paying_book() {
    let conn = setup();
    let e = call_b(&conn, "b2", &owner(), "propose_expense", json!({ "idempotency_key": "e5", "amount": "60", "merchant": "Esso", "date": "2026-11-19" }));
    approve(&conn, "b2", &e);
    // 「这笔」= last；「公司账本 / 另一本」口语都能找到对方账本
    let s = call_b(&conn, "b2", &owner(), "transfer_between_books", json!({ "idempotency_key": "x6", "to_book": "另一个账本", "from_book": "Personal", "kind": "owner_advance", "source_tx_id": "last" }));
    assert_eq!(s["card"]["totalCents"], 6_000);
    // 付出的账本不是当前账本：不猜，让切换
    let err = call_err(&conn, "b2", &owner(), "transfer_between_books", json!({ "idempotency_key": "x7", "to_book": "Personal", "from_book": "Company Co", "kind": "owner_advance", "amount": "5" }));
    assert_eq!(err.code, "BOOK_MISMATCH");
    // 自己挪给自己
    let err = call_err(&conn, "b2", &owner(), "transfer_between_books", json!({ "idempotency_key": "x8", "to_book": "Personal", "kind": "owner_advance", "amount": "5" }));
    assert_eq!(err.code, "INVALID_INPUT");
    // 「第二个账本」记支出（只有两本）
    let c = call_b(&conn, "b2", &owner(), "propose_expense", json!({ "idempotency_key": "e6", "amount": "60", "merchant": "Esso", "book": "第二个账本" }));
    assert_eq!(c["preview"]["writesTo"], "Company Co");
}
