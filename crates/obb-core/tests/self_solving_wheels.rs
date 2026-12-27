//! 用途：验证第一性原理「自解与造轮子」微内核沙盒（只读 SQL 三重防线、整数分算式表 VM、通用复式提案与自定义工具跨端同步）。

use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults, snapshot_account_balances};
use obb_core::oplog_sync::{apply_pulled_sync_batch, export_book_snapshot, pending_push_ops};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};

const NOW: &str = "2026-11-21T14:00:00.000Z";

fn rpc_ok(db_path: &str, method: &str, params: Value) -> Value {
    let raw = serde_json::to_string(&json!({ "method": method, "params": params })).unwrap();
    let out: Value = serde_json::from_str(&invoke_json(Some(db_path), &raw)).unwrap();
    assert_eq!(out["ok"], true, "{method} failed: {out}");
    out["data"].clone()
}

fn rpc_err(db_path: &str, method: &str, params: Value) -> Value {
    let raw = serde_json::to_string(&json!({ "method": method, "params": params })).unwrap();
    let out: Value = serde_json::from_str(&invoke_json(Some(db_path), &raw)).unwrap();
    assert_eq!(out["ok"], false, "{method} unexpectedly succeeded: {out}");
    out["errorDetail"].clone()
}

#[test]
fn readonly_sql_sandbox_computes_totals_and_blocks_escapes() {
    let dir = std::env::temp_dir().join(format!("obb_wheel_sql_{}.sqlite", std::process::id()));
    let db = dir.to_string_lossy().to_string();
    let _ = std::fs::remove_file(&db);

    rpc_ok(&db, "book.create", json!({
        "bookId": "b1", "name": "Wheel Co", "country": "CA", "region": "ON",
        "currency": "CAD", "taxRegistered": true, "openingBankCents": 200_000, "now": NOW
    }));
    rpc_ok(&db, "book.create", json!({
        "bookId": "b2", "name": "Secret Book", "country": "CA", "region": "ON",
        "currency": "CAD", "taxRegistered": false, "openingBankCents": 999_900, "now": NOW
    }));

    // Post a meal on Saturday 2026-11-21 and one on Wednesday 2026-11-18
    for (k, d, amt, memo) in [
        ("e1", "2026-11-21", "113.00", "Weekend Lunch"),
        ("e2", "2026-11-18", "226.00", "Weekday Client Dinner"),
    ] {
        let s = rpc_ok(&db, "tools.call", json!({
            "bookId": "b1",
            "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
            "name": "propose_expense",
            "arguments": { "idempotency_key": k, "amount": amt, "date": d, "expense_account": "8523", "memo": memo }
        }));
        rpc_ok(&db, "tools.call", json!({
            "bookId": "b1",
            "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
            "name": "resolve_proposal",
            "arguments": { "proposal_id": s["proposalId"], "decision": "approve" }
        }));
    }

    // Valid analytical query using :book_id and weekend strftime check
    let res = rpc_ok(&db, "wheel.readonlySql", json!({
        "bookId": "b1",
        "sql": "SELECT t.date, t.memo, (tl.debit_cents - tl.credit_cents) AS net_cents
                FROM transaction_lines tl
                JOIN transactions t ON t.id = tl.transaction_id
                JOIN accounts a ON a.id = tl.account_id
                WHERE t.book_id = :book_id AND a.book_id = ? AND t.status = 'posted' AND a.code = '8523'
                ORDER BY t.date ASC"
    }));
    assert_eq!(res["rowCount"], 2);
    assert_eq!(res["columnTotalsCents"]["net_cents"], 31_950); // meals expense incl. non-recoverable half HST: $106.50 + $213

    // Security red-team checks
    for bad_sql in [
        "DELETE FROM transactions WHERE book_id = :book_id",
        "UPDATE accounts SET balance_cents = 0 WHERE book_id = :book_id",
        "SELECT 1; DROP TABLE books",
        "PRAGMA table_info(books)",
        "SELECT * FROM jm_oplog WHERE book_id = :book_id",
        "SELECT * FROM accounts", // missing :book_id isolation!
    ] {
        let err = rpc_err(&db, "wheel.readonlySql", json!({ "bookId": "b1", "sql": bad_sql }));
        assert_eq!(err["code"], "SANDBOX_SQL_FORBIDDEN", "failed to block: {bad_sql}");
    }

    let _ = std::fs::remove_file(&db);
}

#[test]
fn formula_sheet_live_bindings_annuity_and_custom_journal_end_to_end() {
    let dir = std::env::temp_dir().join(format!("obb_wheel_formula_{}.sqlite", std::process::id()));
    let db = dir.to_string_lossy().to_string();
    let _ = std::fs::remove_file(&db);

    rpc_ok(&db, "book.create", json!({
        "bookId": "b1", "name": "Contractor Co", "country": "CA", "region": "ON",
        "currency": "CAD", "taxRegistered": false, "openingBankCents": 500_000, "now": NOW
    }));

    // Post $1,000.00 utilities expense to 8810
    let s = rpc_ok(&db, "tools.call", json!({
        "bookId": "b1",
        "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
        "name": "propose_expense",
        "arguments": { "idempotency_key": "util-1", "amount": "1000.00", "date": "2026-11-10", "expense_account": "8810", "memo": "Hydro & Internet" }
    }));
    rpc_ok(&db, "tools.call", json!({
        "bookId": "b1",
        "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
        "name": "resolve_proposal",
        "arguments": { "proposal_id": s["proposalId"], "decision": "approve" }
    }));

    // 1. Formula sheet with live ledger binding + annuity + margin pricing + journal template
    let spec = json!({
        "title": "居家办公抵税与车辆月供测算",
        "inputs": [
            { "key": "home_bps", "label": "居家面积占比", "kind": "bps", "defaultValue": 1800 },
            { "key": "loan_cents", "label": "车贷本金", "kind": "cents", "defaultCents": 3_000_000 },
            { "key": "rate_bps", "label": "年化利率", "kind": "bps", "defaultValue": 650 },
            { "key": "months", "label": "期数", "kind": "months", "defaultValue": 36 }
        ],
        "bindings": [
            { "key": "utilities_ytd", "label": "已记水电网支出", "kind": "expense_sum", "account": "8810", "dateFrom": "2026-01-01", "dateTo": "2026-12-31" }
        ],
        "rows": [
            { "key": "deductible_cents", "label": "可抵税居家办公金额", "expr": "pct(utilities_ytd, home_bps)", "unit": "cents", "tone": "tax", "highlight": true },
            { "key": "personal_cents", "label": "个人自担部分", "expr": "rem(utilities_ytd, deductible_cents)", "unit": "cents", "tone": "neutral" },
            { "key": "monthly_pmt", "label": "车贷月供", "expr": "pmt(loan_cents, rate_bps, months)", "unit": "cents", "tone": "expense" },
            { "key": "quote_price", "label": "成本 $800 留 35% 毛利报价", "expr": "div_bps(80000, 6500)", "unit": "cents", "tone": "income" }
        ],
        "journalTemplate": {
            "title": "居家办公个人部分调出至老板权益",
            "memo": "按面积比例调出个人水电",
            "lines": [
                { "account": "3000", "debitVar": "personal_cents", "memo": "个人承担部分" },
                { "account": "8810", "creditVar": "personal_cents", "memo": "冲减公账办公费" }
            ]
        }
    });

    let eval1 = rpc_ok(&db, "wheel.evalFormula", json!({ "bookId": "b1", "spec": spec }));
    assert_eq!(eval1["rows"][0]["value"], 18_000); // 18% of $1,000.00 = $180.00
    assert_eq!(eval1["rows"][1]["value"], 82_000); // exact remainder $820.00
    assert_eq!(eval1["rows"][2]["value"], 91_947); // $919.47 exact annuity
    assert_eq!(eval1["rows"][3]["value"], 123_077); // $800 / 0.65 = $1,230.77
    assert_eq!(eval1["readyJournal"]["lines"][0]["debit_cents"], 82_000);

    // Override home_bps from 18% -> 25% ("25%")
    let eval2 = rpc_ok(&db, "wheel.evalFormula", json!({
        "bookId": "b1", "spec": spec, "overrides": { "home_bps": "25%" }
    }));
    assert_eq!(eval2["rows"][0]["value"], 25_000);
    assert_eq!(eval2["rows"][1]["value"], 75_000);

    // 2. Unbalanced custom journal is rejected with self-healing hint
    let unbal = rpc_err(&db, "tools.call", json!({
        "bookId": "b1",
        "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
        "name": "propose_custom_journal",
        "arguments": {
            "idempotency_key": "bad-j1",
            "lines": [
                { "account": "1000", "debit": "500.00" },
                { "account": "3000", "credit": "499.99" }
            ]
        }
    }));
    assert_eq!(unbal["code"], "UNBALANCED_JOURNAL_ENTRY");

    // 3. Balanced custom journal (owner capital injection $2,500.00) stages & commits cleanly
    let staged = rpc_ok(&db, "tools.call", json!({
        "bookId": "b1",
        "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
        "name": "propose_custom_journal",
        "arguments": {
            "idempotency_key": "cap-1",
            "title": "老板注资备用金",
            "memo": "股东投入经营周转金",
            "date": "2026-11-21",
            "lines": [
                { "account": "银行账户", "debit": "2500.00" },
                { "account": "老板投入", "credit": "2500.00" }
            ]
        }
    }));
    rpc_ok(&db, "tools.call", json!({
        "bookId": "b1",
        "callerOrigin": { "type": "in_app_owner", "actor_id": "josh" },
        "name": "resolve_proposal",
        "arguments": { "proposal_id": staged["proposalId"], "decision": "approve" }
    }));

    // 4. Save the formula wheel into ai_custom_tools -> appears in system.manifest & syncs via OpLog!
    let saved = rpc_ok(&db, "wheel.save", json!({
        "bookId": "b1",
        "slug": "home_office_calc",
        "title": "居家办公抵税计算器",
        "description": "按面积比例实时测算水电网抵税额",
        "wheelKind": "formula_sheet",
        "triggers": ["居家办公抵税", "家里办公能抵多少"],
        "spec": spec,
        "now": NOW
    }));
    assert_eq!(saved["toolName"], "custom_home_office_calc");

    let manifest = rpc_ok(&db, "tools.call", json!({
        "bookId": "b1",
        "callerOrigin": { "type": "external_mcp", "client_id": "claude" },
        "name": "get_system_manifest",
        "arguments": {}
    }));
    let tool_names: Vec<&str> = manifest["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert!(tool_names.contains(&"custom_home_office_calc"));

    // Invoke dynamic custom tool via MCP!
    let invoked = rpc_ok(&db, "tools.call", json!({
        "bookId": "b1",
        "callerOrigin": { "type": "external_mcp", "client_id": "claude" },
        "name": "custom_home_office_calc",
        "arguments": { "overrides": { "home_bps": 3000 } }
    }));
    assert_eq!(invoked["result"]["rows"][0]["value"], 30_000);

    // Verify OpLog & BookSnapshot sync to a brand-new device DB
    let conn_src = DbConn::open(&db).unwrap();
    let ops = pending_push_ops(&conn_src, Some("b1"), 200).unwrap();
    assert!(ops.iter().any(|o| o.entity_type == "ai_custom_tools"));
    let snap = export_book_snapshot(&conn_src, "b1", 10).unwrap();

    let conn_dst = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn_dst).unwrap();
    create_book_with_defaults(&conn_dst, "b1", "Placeholder", "CA", "ON", "CAD", false, 0, NOW).unwrap();
    apply_pulled_sync_batch(&conn_dst, "b1", Some(&snap), &[], 10, NOW).unwrap();
    let dst_bal = snapshot_account_balances(&conn_dst, "b1").unwrap();
    assert_eq!(dst_bal["b1:1000"].2, 500_000 - 100_000 + 250_000); // $6,500.00
    let dst_tools = obb_core::custom_tools::list_custom_tools(&conn_dst, "b1", true).unwrap();
    assert_eq!(dst_tools.len(), 1);
    assert_eq!(dst_tools[0]["slug"], "home_office_calc");

    let _ = std::fs::remove_file(&db);
}
