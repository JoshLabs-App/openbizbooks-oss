//! 统一返回信封（AI 原生反审批 3）：一句人话摘要、账本回报、warnings、撤销句柄、幂等冲突报错、账本本地日。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::common::with_local_date;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-12-24T02:00:00.000Z"; // 多伦多 12-23 21:00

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
fn call(conn: &DbConn, name: &str, args: Value, external: bool) -> Value {
    call_tool(conn, "b1", name, &args, &ctx(external)).unwrap()
}

#[test]
fn staged_result_has_envelope() {
    let conn = setup();
    let r = call(&conn, "propose_expense", json!({ "idempotency_key": "k1", "amount": "50.00", "merchant": "Shell", "date": "2026-12-20" }), true);
    assert_eq!(r["ok"], true);
    assert_eq!(r["book"]["name"], "Acme Reno");
    assert_eq!(r["needsConfirmation"], true);
    assert!(r["summary"].as_str().unwrap().contains("Shell"), "{r}");
    assert_eq!(r["undo"]["kind"], "reject_card");
    assert_eq!(r["warnings"], json!([]));
    let dry = call(&conn, "propose_expense", json!({ "idempotency_key": "k2", "amount": "50.00", "dry_run": true }), true);
    assert_eq!(dry["needsConfirmation"], false);
    assert_eq!(dry["undo"]["available"], false);
}

#[test]
fn approval_returns_undo_handle() {
    let conn = setup();
    let r = call(&conn, "propose_expense", json!({ "idempotency_key": "k1", "amount": "50.00", "merchant": "Shell", "date": "2026-12-20" }), true);
    let ap = call(&conn, "resolve_proposal", json!({ "proposal_id": r["proposalId"], "decision": "approve" }), false);
    assert_eq!(ap["undo"]["kind"], "void_entry");
    assert!(ap["undo"]["transactionId"].as_str().unwrap().starts_with("tx:"), "{ap}");
    assert_eq!(ap["book"]["id"], "b1");
    assert!(ap["summary"].as_str().unwrap().starts_with("已确认入账"));
}

#[test]
fn same_key_different_request_is_an_error_identical_retry_is_deduplicated() {
    let conn = setup();
    let a = json!({ "idempotency_key": "same", "amount": "10.00", "merchant": "K", "date": "2026-12-20" });
    let first = call(&conn, "propose_expense", a.clone(), true);
    let retry = call(&conn, "propose_expense", a, true);
    assert_eq!(retry["deduplicated"], true);
    assert_eq!(retry["proposalId"], first["proposalId"]);
    let err = call_tool(&conn, "b1", "propose_expense", &json!({ "idempotency_key": "same", "amount": "99.00", "merchant": "K", "date": "2026-12-20" }), &ctx(true)).unwrap_err();
    assert_eq!(err.code, "IDEMPOTENCY_KEY_REUSED");
    assert!(err.message.contains(first["proposalId"].as_str().unwrap()));
}

#[test]
fn odd_dates_and_amounts_carry_warnings_and_local_date_fixes_late_evening() {
    let conn = setup();
    let fut = call(&conn, "propose_expense", json!({ "idempotency_key": "f", "amount": "20", "date": "2099-01-01" }), true);
    assert_eq!(fut["warnings"][0]["code"], "FUTURE_DATE");
    let old = call(&conn, "propose_expense", json!({ "idempotency_key": "o", "amount": "20", "date": "1999-01-01" }), true);
    assert_eq!(old["warnings"][0]["code"], "VERY_OLD_DATE");
    let big = call(&conn, "propose_expense", json!({ "idempotency_key": "b", "amount": "99999999999", "date": "2026-12-20" }), true);
    assert!(big["warnings"].as_array().unwrap().iter().any(|w| w["code"] == "LARGE_AMOUNT"));

    // 不传日期：默认按 UTC 是 12-24；宿主传入账本所在地的今天后，应是 12-23
    let utc = call(&conn, "propose_expense", json!({ "idempotency_key": "u", "amount": "20", "dry_run": true }), true);
    assert_eq!(utc["diff"]["action"]["date"], "2026-12-24");
    let local = with_local_date(Some("2026-12-23"), || call(&conn, "propose_expense", json!({ "idempotency_key": "l", "amount": "20", "dry_run": true }), true));
    assert_eq!(local["diff"]["action"]["date"], "2026-12-23");
    assert!(local["warnings"].as_array().unwrap().is_empty());
    // 非法 localDate 被忽略
    let bad = with_local_date(Some("not-a-date"), || call(&conn, "propose_expense", json!({ "idempotency_key": "x", "amount": "20", "dry_run": true }), true));
    assert_eq!(bad["diff"]["action"]["date"], "2026-12-24");
}
