//! 用途：验证付款方式语义消解（现金/1010/信用卡/银行）、按需建 Cash 科目（含 jm_oplog 同步）、JoshMoney 迁移本 1010 银行占用避让与 dry_run 零副作用回滚。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, verify_and_repair_book_invariants,
};
use obb_core::oplog_sync::pending_push_ops;
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-11-23T18:00:00Z";

fn owner_ctx() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner {
            actor_id: "owner".to_string(),
        },
        now_iso: NOW.to_string(),
        device_id: "dev1".to_string(),
        catalog: vec![],
    }
}

fn rpc(path: &str, method: &str, params: Value) -> Value {
    let raw = invoke_json(Some(path), &json!({ "method": method, "params": params }).to_string());
    serde_json::from_str(&raw).expect("valid rpc json")
}

fn temp_db_path(tag: &str) -> String {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let p = std::env::temp_dir().join(format!("obb_cash_pay_{tag}_{ts}.sqlite"));
    let _ = std::fs::remove_file(&p);
    p.to_string_lossy().to_string()
}

#[test]
fn cash_payment_auto_creates_1010_with_oplog_and_dry_run_leaves_zero_side_effects() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Shop", "CA", "ON", "CAD", true, 50_000, NOW).unwrap();
    let ctx = owner_ctx();

    assert_eq!(
        conn.query_i64("SELECT COUNT(*) FROM accounts WHERE id = 'b1:1010'", &[])
            .unwrap()
            .unwrap_or(0),
        0
    );
    let ops_before = pending_push_ops(&conn, Some("b1"), 200).unwrap().len();

    let dry = call_tool(
        &conn,
        "b1",
        "propose_expense",
        &json!({
            "idempotency_key": "dry-cash-1",
            "amount": "22.60",
            "date": "2026-11-23",
            "merchant": "Tim Hortons",
            "payment_account": "现金",
            "dry_run": true
        }),
        &ctx,
    )
    .expect("dry_run cash expense");
    assert_eq!(dry["dryRun"], true);
    assert_eq!(
        conn.query_i64("SELECT COUNT(*) FROM accounts WHERE id = 'b1:1010'", &[])
            .unwrap()
            .unwrap_or(0),
        0
    );
    assert_eq!(
        pending_push_ops(&conn, Some("b1"), 200).unwrap().len(),
        ops_before
    );

    let staged = call_tool(
        &conn,
        "b1",
        "propose_expense",
        &json!({
            "idempotency_key": "real-cash-1",
            "amount": "22.60",
            "date": "2026-11-23",
            "merchant": "Tim Hortons",
            "payment_account": "现金"
        }),
        &ctx,
    )
    .expect("stage cash expense");
    let resolved = call_tool(
        &conn,
        "b1",
        "resolve_proposal",
        &json!({ "proposal_id": staged["proposalId"], "decision": "approve" }),
        &ctx,
    )
    .expect("approve cash expense");
    assert_eq!(resolved["proposal"]["status"], "approved");

    assert_eq!(
        conn.query_string("SELECT sub_kind FROM accounts WHERE id = 'b1:1010'", &[])
            .unwrap()
            .unwrap_or_default(),
        "cash"
    );
    assert_eq!(
        conn.query_i64("SELECT balance_cents FROM accounts WHERE id = 'b1:1010'", &[])
            .unwrap()
            .unwrap_or(0),
        -2_260
    );
    assert!(pending_push_ops(&conn, Some("b1"), 200)
        .unwrap()
        .iter()
        .any(|o| o.entity_type == "account" && o.entity_id == "b1:1010"));
    assert!(verify_and_repair_book_invariants(&conn, "b1", false).unwrap().ok);

    let pref = call_tool(
        &conn,
        "b1",
        "manage_workspace_preference",
        &json!({ "setting": "default_payment_account", "value": "现金" }),
        &ctx,
    )
    .expect("set default payment to cash");
    assert_eq!(pref["appliedValue"], "1010");
}

#[test]
fn joshmoney_migrated_book_where_1010_is_bank_allocates_separate_cash_account_on_amend() {
    let db_path = temp_db_path("jm_bank_1010");
    rpc(
        &db_path,
        "book.create",
        json!({
            "bookId": "obb1",
            "name": "Migrated Co",
            "country": "CA",
            "region": "ON",
            "currency": "CAD",
            "taxRegistered": true,
            "openingBankCents": 100_000,
            "now": NOW
        }),
    );

    {
        let conn = DbConn::open(&db_path).unwrap();
        conn.execute(
            r#"INSERT INTO accounts (id, book_id, code, name, kind, sub_kind, normal_side, opening_balance_cents, balance_cents, archived, created_at, updated_at)
               VALUES ('obb1:1010', 'obb1', '1010', 'TD Chequing', 'asset', 'bank', 'debit', 25000, 25000, 0, ?, ?)"#,
            &[NOW.into(), NOW.into()],
        )
        .unwrap();
    }

    let staged = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "obb1",
            "name": "propose_expense",
            "arguments": {
                "idempotency_key": "rcpt-bank-1",
                "amount": "11.30",
                "date": "2026-11-23",
                "merchant": "Corner Mart",
                "drive_file_id": "local:rcpt_cm_1"
            },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let resolved = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "obb1",
            "name": "resolve_proposal",
            "arguments": { "proposal_id": staged["data"]["proposalId"], "decision": "approve" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let tx_id = resolved["data"]["proposal"]["resolvedEntityId"]
        .as_str()
        .unwrap()
        .to_string();

    let amended = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({
            "bookId": "obb1",
            "txId": tx_id,
            "paymentAccountCode": "现金",
            "now": "2026-11-23T18:05:00Z",
            "deviceId": "phone"
        }),
    );
    assert_eq!(amended["ok"], true, "{amended}");
    let cash_code = amended["data"]["paymentAccountCode"].as_str().unwrap();
    assert_eq!(cash_code, "1020");
    assert_eq!(amended["data"]["driveFileId"], "local:rcpt_cm_1");

    let conn = DbConn::open(&db_path).unwrap();
    assert_eq!(
        conn.query_i64("SELECT balance_cents FROM accounts WHERE id = 'obb1:1010'", &[])
            .unwrap()
            .unwrap_or(0),
        25_000
    );
    assert_eq!(
        conn.query_i64("SELECT balance_cents FROM accounts WHERE id = 'obb1:1000'", &[])
            .unwrap()
            .unwrap_or(0),
        100_000
    );
    assert_eq!(
        conn.query_i64("SELECT balance_cents FROM accounts WHERE id = 'obb1:1020'", &[])
            .unwrap()
            .unwrap_or(0),
        -1_130
    );
    assert!(verify_and_repair_book_invariants(&conn, "obb1", false).unwrap().ok);

    let cat = rpc(
        &db_path,
        "ledger.ensureCatalog",
        json!({ "bookId": "obb1", "includeCash": true, "now": NOW }),
    );
    assert_eq!(cat["data"]["cashAccountCode"], "1020");

    let _ = std::fs::remove_file(&db_path);
}
