//! 用途：P0-7 内核回归——删单本账只删这一本（他账一行不动）、从备份切片精确还原
//! 单本账（笔数/余额对上、还原后新增的账被换掉、同步游标对齐新代次）、
//! 外部身份调 book.delete / backup.restoreBook 被 rpc_gate 拒绝。

use obb_core::rpc::invoke_json;
use serde_json::{json, Value};

const NOW: &str = "2026-12-26T12:00:00.000Z";
const OWNER: fn() -> Value = || json!({ "type": "in_app_owner", "actor_id": "josh" });

fn call(db: &str, method: &str, params: Value) -> Value {
    let raw = serde_json::to_string(&json!({ "method": method, "params": params })).unwrap();
    serde_json::from_str(&invoke_json(Some(db), &raw)).unwrap()
}
fn ok(db: &str, method: &str, params: Value) -> Value {
    let out = call(db, method, params);
    assert_eq!(out["ok"], true, "{method} failed: {out}");
    out["data"].clone()
}
fn tmp(tag: &str) -> String {
    let p = std::env::temp_dir().join(format!("obb_lifecycle_{tag}_{}.sqlite", std::process::id()));
    let s = p.to_string_lossy().to_string();
    let _ = std::fs::remove_file(&s);
    s
}
fn make_book(db: &str, id: &str, name: &str) {
    ok(db, "book.create", json!({ "bookId": id, "name": name, "country": "CA", "region": "ON",
        "currency": "CAD", "taxRegistered": false, "openingBankCents": 100_000, "now": NOW }));
}
fn post_expense(db: &str, book: &str, key: &str, amount: &str, memo: &str) {
    let s = ok(db, "tools.call", json!({ "bookId": book, "callerOrigin": OWNER(), "name": "propose_expense",
        "arguments": { "idempotency_key": key, "amount": amount, "date": "2026-12-01", "expense_account": "8523", "memo": memo } }));
    ok(db, "tools.call", json!({ "bookId": book, "callerOrigin": OWNER(), "name": "resolve_proposal",
        "arguments": { "proposal_id": s["proposalId"], "decision": "approve" } }));
}
fn balances(db: &str, book: &str) -> Vec<(String, i64)> {
    let r = ok(db, "ledger.accountBalances", json!({ "bookId": book }));
    let mut v: Vec<(String, i64)> = r["accounts"].as_array().unwrap().iter()
        .map(|a| (a["code"].as_str().unwrap().to_string(), a["balanceCents"].as_i64().unwrap()))
        .collect();
    v.sort();
    v
}

#[test]
fn delete_book_removes_only_that_book() {
    let db = tmp("delete");
    make_book(&db, "b1", "Book A");
    make_book(&db, "b2", "Book B");
    post_expense(&db, "b1", "k1", "50.00", "OnlyInB1");
    post_expense(&db, "b2", "k2", "70.00", "OnlyInB2");
    let b2_before = balances(&db, "b2");

    let r = ok(&db, "book.delete", json!({ "bookId": "b1" }));
    assert_eq!(r["deleted"], true);
    assert_eq!(ok(&db, "backup.scope", json!({}))["bookIds"], json!(["b2"]));
    assert_eq!(balances(&db, "b2"), b2_before, "other book untouched");
    assert_eq!(ok(&db, "book.get", json!({ "bookId": "b2" }))["transactionCount"], 1);
    // 再删一次明确报错，不静默成功。
    assert_eq!(call(&db, "book.delete", json!({ "bookId": "b1" }))["ok"], false);
    // 删掉的账不再出现在同步清单里（不会被重新推上云）。
    let prep = ok(&db, "sync.preparePush", json!({ "limit": 0, "includeLocalOnly": true }));
    let ids: Vec<&str> = prep["books"].as_array().unwrap().iter().filter_map(|b| b["id"].as_str()).collect();
    assert_eq!(ids, vec!["b2"]);
}

#[test]
fn restore_book_from_slice_replaces_current_state_and_aligns_cursor() {
    let db = tmp("restore");
    make_book(&db, "b1", "Book A");
    make_book(&db, "b2", "Book B");
    post_expense(&db, "b1", "k1", "50.00", "BeforeBackup");
    post_expense(&db, "b2", "k2", "70.00", "OtherBook");
    let slice = ok(&db, "backup.bookSlice", json!({ "bookId": "b1" }));
    let at_backup = balances(&db, "b1");
    let b2_before = balances(&db, "b2");

    // 备份之后又记了一笔，还原后这一笔应消失、余额回到备份时。
    post_expense(&db, "b1", "k3", "999.00", "AfterBackupMistake");
    assert_ne!(balances(&db, "b1"), at_backup);

    let r = ok(&db, "backup.restoreBook", json!({
        "bookId": "b1", "bytesBase64": slice["bytesBase64"], "headSeq": 42, "now": NOW }));
    assert_eq!(r["restored"], true);
    assert_eq!(balances(&db, "b1"), at_backup, "balances match the backup exactly");
    assert_eq!(balances(&db, "b2"), b2_before, "other book untouched by restore");
    assert_eq!(ok(&db, "book.get", json!({ "bookId": "b1" }))["transactionCount"], 1);
    // 同步游标对齐新代次，备份里的旧流水不再待推。
    let prep = ok(&db, "sync.preparePush", json!({ "limit": 0, "includeLocalOnly": true }));
    assert_eq!(prep["cursors"]["b1"], 42);
    let pending_b1 = prep["ops"].as_array().unwrap().iter().filter(|o| o["bookId"] == "b1").count();
    assert_eq!(pending_b1, 0, "restored ops are marked already-synced");
    // 还原后能继续记账。
    post_expense(&db, "b1", "k4", "10.00", "AfterRestore");
    assert_eq!(ok(&db, "book.get", json!({ "bookId": "b1" }))["transactionCount"], 2);
}

#[test]
fn restore_rejects_wrong_book_and_garbage() {
    let db = tmp("restore_bad");
    make_book(&db, "b1", "Book A");
    make_book(&db, "b2", "Book B");
    let slice_b2 = ok(&db, "backup.bookSlice", json!({ "bookId": "b2" }));
    // 拿 b2 的备份还原 b1：明确拒绝，b1 不动。
    let out = call(&db, "backup.restoreBook", json!({
        "bookId": "b1", "bytesBase64": slice_b2["bytesBase64"], "headSeq": 9, "now": NOW }));
    assert_eq!(out["ok"], false, "{out}");
    assert_eq!(ok(&db, "book.get", json!({ "bookId": "b1" }))["name"], "Book A");
    // 垃圾字节拒绝。
    let out = call(&db, "backup.restoreBook", json!({
        "bookId": "b1", "bytesBase64": "aGVsbG8=", "headSeq": 9, "now": NOW }));
    assert_eq!(out["ok"], false);
}

#[test]
fn external_identity_cannot_delete_or_restore() {
    let db = tmp("gate");
    make_book(&db, "b1", "Book A");
    for method in ["book.delete", "backup.restoreBook"] {
        let out = call(&db, method, json!({ "bookId": "b1", "bytesBase64": "",
            "callerOrigin": { "type": "external_mcp", "client_id": "remote" } }));
        assert_eq!(out["ok"], false, "{method}: {out}");
        assert_eq!(out["errorDetail"]["code"], "DIRECT_RPC_FORBIDDEN", "{method}: {out}");
    }
    assert_eq!(ok(&db, "backup.scope", json!({}))["bookIds"], json!(["b1"]));
}
