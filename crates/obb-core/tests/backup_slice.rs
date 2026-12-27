//! 用途：云端备份切片（格式 v2）回归：只含当前账本、切片能还原并继续记账、旧的整库备份仍能还原、范围检查能认出多余账本。

use obb_core::rpc::{export_db, import_db, invoke_json};
use serde_json::{json, Value};

const NOW: &str = "2026-12-23T12:00:00.000Z";

fn call(db: &str, method: &str, params: Value) -> Value {
    let raw = serde_json::to_string(&json!({ "method": method, "params": params })).unwrap();
    serde_json::from_str(&invoke_json(Some(db), &raw)).unwrap()
}
fn ok(db: &str, method: &str, params: Value) -> Value {
    let out = call(db, method, params);
    assert_eq!(out["ok"], true, "{method} failed: {out}");
    out["data"].clone()
}
fn post_expense(db: &str, book: &str, key: &str, memo: &str) {
    let owner = json!({ "type": "in_app_owner", "actor_id": "josh" });
    let s = ok(db, "tools.call", json!({ "bookId": book, "callerOrigin": owner, "name": "propose_expense",
        "arguments": { "idempotency_key": key, "amount": "50.00", "date": "2026-12-01", "expense_account": "8523", "memo": memo } }));
    ok(db, "tools.call", json!({ "bookId": book, "callerOrigin": owner, "name": "resolve_proposal",
        "arguments": { "proposal_id": s["proposalId"], "decision": "approve" } }));
}
fn tmp(tag: &str) -> String {
    let p = std::env::temp_dir().join(format!("obb_slice_{tag}_{}.sqlite", std::process::id()));
    let s = p.to_string_lossy().to_string();
    let _ = std::fs::remove_file(&s);
    s
}
fn b64_decode(s: &str) -> Vec<u8> {
    let val = |c: u8| match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, b'/' => 63, _ => 0 };
    let b = s.as_bytes();
    let mut out = Vec::new();
    for ch in b.chunks(4) {
        let n = (val(ch[0]) as u32) << 18 | (val(ch[1]) as u32) << 12 | (val(ch[2]) as u32) << 6 | val(ch[3]) as u32;
        out.push((n >> 16) as u8);
        if ch[2] != b'=' { out.push((n >> 8) as u8); }
        if ch[3] != b'=' { out.push(n as u8); }
    }
    out
}
fn contains(hay: &[u8], needle: &str) -> bool {
    hay.windows(needle.len()).any(|w| w == needle.as_bytes())
}

#[test]
fn slice_keeps_only_the_book_restores_and_old_full_backups_still_restore() {
    let src = tmp("src");
    for (id, name) in [("b1", "Book A"), ("b2", "Book B Secret Name")] {
        ok(&src, "book.create", json!({ "bookId": id, "name": name, "country": "CA", "region": "ON",
            "currency": "CAD", "taxRegistered": false, "openingBankCents": 100_000, "now": NOW }));
    }
    post_expense(&src, "b1", "k1", "OnlyInB1");
    post_expense(&src, "b2", "k2", "OnlyInB2Memo");

    // Scope check sees a legacy full image as v1 with two books.
    let full = export_db(&src).unwrap();
    let scope = ok(&src, "backup.scope", json!({}));
    assert_eq!(scope["bookIds"], json!(["b1", "b2"]));
    assert_eq!(scope["format"], 1);

    let sl = ok(&src, "backup.bookSlice", json!({ "bookId": "b1" }));
    assert_eq!(sl["format"], 2);
    assert_eq!(sl["scope"], "book");
    let bytes = b64_decode(sl["bytesBase64"].as_str().unwrap());
    assert_eq!(bytes.len() as u64, sl["sizeBytes"].as_u64().unwrap());
    assert!(&bytes[..15] == b"SQLite format 3");
    assert!(contains(&bytes, "OnlyInB1"));
    assert!(!contains(&bytes, "OnlyInB2Memo") && !contains(&bytes, "Book B Secret Name"), "other book's data must not survive in the slice bytes");
    assert!(bytes.len() < full.len());
    assert!(call(&src, "backup.bookSlice", json!({ "bookId": "nope" }))["ok"] == false);

    // The slice restores like any backup, holds exactly one book, keeps its ledger and keeps working.
    let dst = tmp("dst");
    import_db(&dst, &bytes).unwrap();
    let scope = ok(&dst, "backup.scope", json!({}));
    assert_eq!(scope["bookIds"], json!(["b1"]));
    assert_eq!(scope["format"], 2);
    let q = ok(&dst, "tools.call", json!({ "bookId": "b1", "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
        "name": "query_ledger", "arguments": { "text": "OnlyInB1" } }));
    assert_eq!(q["count"], 1);
    post_expense(&dst, "b1", "k3", "AfterRestore");
    // Ledger rows survive and new entries post after restore.
    let sql = ok(&dst, "wheel.readonlySql", json!({ "bookId": "b1", "sql": "SELECT count(*) AS n FROM transactions WHERE book_id = :book_id" }));
    assert!(sql["rows"][0]["n"].as_i64().unwrap() >= 2);

    // Old full-image backups still restore and keep every book (backward compatible, no migration needed).
    let old = tmp("old");
    import_db(&old, &full).unwrap();
    assert_eq!(ok(&old, "backup.scope", json!({}))["bookIds"], json!(["b1", "b2"]));
    post_expense(&old, "b2", "k4", "StillWorks");

    for p in [src, dst, old] { let _ = std::fs::remove_file(p); }
}
