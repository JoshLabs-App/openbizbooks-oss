//! Integration tests for `probe_policy` & `manage_probe_alert`:
//! - 468 migrated legacy missing-receipt expenses cleared in O(1) via `ignore_existing` while keeping tomorrow's new items active
//! - Complete mute, custom threshold ($500), snooze, restore, and 1-tap undo
//! - Cross-device OpLog sync of probe policies between Phone and Web

use obb_core::ai_proposals::CallerOrigin;
use obb_core::cfo_probes::evaluate_cfo_probes_localized;
use obb_core::ledger_db::{bootstrap_database, build_expense_journal_input, create_book_with_defaults, post_journal_entry};
use obb_core::oplog_sync::{apply_pulled_sync_batch, export_book_snapshot, mark_ops_pushed, pending_push_ops};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-11-21T16:00:00.000Z";

fn owner_ctx(device_id: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "josh".into() },
        now_iso: NOW.into(),
        device_id: device_id.into(),
        catalog: Vec::new(),
    }
}

fn post_expense(conn: &DbConn, tx_id: &str, date: &str, cents: i64) {
    let je = build_expense_journal_input(
        conn,
        tx_id,
        "b1",
        date,
        cents,
        true,
        None,
        "8810",
        "1000",
        None,
        "Legacy Expense",
        None,
        None,
        "{}".into(),
    )
    .unwrap();
    post_journal_entry(conn, &je, "phone", NOW, false).unwrap();
}

#[test]
fn bulk_468_missing_receipts_ignore_existing_threshold_mute_undo_and_oplog_sync() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Josh Co", "CA", "ON", "CAD", true, 5_000_000, NOW).unwrap();

    // Seed 468 expenses >= $100 without receipt photos (exact scenario from Joshua's phone)
    for i in 0..468i64 {
        let day = format!("2026-{:02}-{:02}", (i % 10) + 1, (i % 28) + 1);
        let cents = if i < 12 { 55_000 + i * 100 } else { 10_000 + i * 50 }; // 12 items >= $500, 456 items $100..$333
        post_expense(&conn, &format!("tx_leg_{i}"), &day, cents);
    }

    let alerts = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-21", Some("zh")).unwrap();
    let mr = alerts.iter().find(|a| a.probe_id == "missing_receipt_audit").expect("missing_receipt_audit present");
    assert_eq!(mr.details["missingCount"], 468);

    // 1. Owner says "忽略以前的缺小票" -> ignore_existing clears all 468 legacy items immediately
    let res = call_tool(
        &conn,
        "b1",
        "manage_probe_alert",
        &json!({ "probe_id": "缺小票", "operation": "ignore_existing", "as_of": "2026-11-21" }),
        &owner_ctx("phone"),
    )
    .unwrap();
    assert_eq!(res["probeId"], "missing_receipt_audit");
    assert_eq!(res["canUndo"], true);
    let after_ignore = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-21", Some("zh")).unwrap();
    assert!(!after_ignore.iter().any(|a| a.probe_id == "missing_receipt_audit"));

    // New expense tomorrow ($180, no receipt) STILL triggers alert (missingCount == 1)
    post_expense(&conn, "tx_new_tomorrow", "2026-11-22", 18_000);
    let tomorrow_alerts = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-22", Some("zh")).unwrap();
    let mr_new = tomorrow_alerts.iter().find(|a| a.probe_id == "missing_receipt_audit").expect("new item alerts");
    assert_eq!(mr_new.details["missingCount"], 1);

    // 2. Undo restores all 469 items
    call_tool(
        &conn,
        "b1",
        "manage_probe_alert",
        &json!({ "operation": "undo", "as_of": "2026-11-22" }),
        &owner_ctx("phone"),
    )
    .unwrap();
    let restored = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-22", Some("zh")).unwrap();
    let mr_restored = restored.iter().find(|a| a.probe_id == "missing_receipt_audit").unwrap();
    assert_eq!(mr_restored.details["missingCount"], 469);

    // 3. Raise threshold to $500.00 -> only the 12 items of $600 remain
    call_tool(
        &conn,
        "b1",
        "manage_probe_alert",
        &json!({ "probe_id": "missing_receipt_audit", "operation": "set_threshold", "threshold_amount": "500", "as_of": "2026-11-22" }),
        &owner_ctx("phone"),
    )
    .unwrap();
    let thr_alerts = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-22", Some("zh")).unwrap();
    let mr_thr = thr_alerts.iter().find(|a| a.probe_id == "missing_receipt_audit").unwrap();
    assert_eq!(mr_thr.details["missingCount"], 12);
    assert_eq!(mr_thr.details["thresholdCents"], 50_000);
    assert!(mr_thr.summary.contains("500.00"));

    // 4. Owner says "不要提醒" (auto-targets active alert & mutes completely) + OpLog syncs to device B
    let dev_b = DbConn::open_in_memory().unwrap();
    bootstrap_database(&dev_b).unwrap();
    let snap = export_book_snapshot(&conn, "b1", 1).unwrap();
    apply_pulled_sync_batch(&dev_b, "b1", Some(&snap), &[], 1, "2026-11-22T01:00:00Z").unwrap();
    assert!(
        evaluate_cfo_probes_localized(&dev_b, "b1", "2026-11-22", Some("zh"))
            .unwrap()
            .iter()
            .any(|a| a.probe_id == "missing_receipt_audit")
    );

    let pre_ops = pending_push_ops(&conn, Some("b1"), 2000).unwrap();
    let acks: Vec<(String, i64)> = pre_ops.iter().enumerate().map(|(i, o)| (o.op_id.clone(), (i + 1) as i64)).collect();
    mark_ops_pushed(&conn, &acks).unwrap();

    // Mute on phone using probe_id = "auto"
    let mute_res = call_tool(
        &conn,
        "b1",
        "manage_probe_alert",
        &json!({ "probe_id": "auto", "operation": "mute", "as_of": "2026-11-22" }),
        &owner_ctx("phone"),
    )
    .unwrap();
    assert_eq!(mute_res["probeId"], "missing_receipt_audit");
    assert!(
        !evaluate_cfo_probes_localized(&conn, "b1", "2026-11-22", Some("zh"))
            .unwrap()
            .iter()
            .any(|a| a.probe_id == "missing_receipt_audit")
    );

    // Sync delta to dev_b -> dev_b also suppresses missing_receipt_audit!
    let delta = pending_push_ops(&conn, Some("b1"), 100).unwrap();
    assert!(!delta.is_empty(), "mute must emit book OpLog upsert");
    apply_pulled_sync_batch(&dev_b, "b1", None, &delta, 2000, "2026-11-22T01:05:00Z").unwrap();
    assert!(
        !evaluate_cfo_probes_localized(&dev_b, "b1", "2026-11-22", Some("zh"))
            .unwrap()
            .iter()
            .any(|a| a.probe_id == "missing_receipt_audit")
    );
}

#[test]
fn rpc_probe_policy_endpoints_roundtrip() {
    let dir = std::env::temp_dir().join(format!("obb-probe-pol-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_str = dir.join("pol.sqlite").to_string_lossy().into_owned();
    let rpc = |method: &str, params: Value| -> Value {
        let raw = invoke_json(Some(&db_str), &json!({ "method": method, "params": params }).to_string());
        let v: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["ok"], true, "RPC {method} failed: {v}");
        v["data"].clone()
    };
    rpc("db.bootstrap", json!({}));
    rpc("book.create", json!({ "bookId": "b1", "name": "RPC Co", "country": "CA", "region": "ON", "currency": "CAD", "taxRegistered": true }));

    let upd = rpc("audit.updateProbePolicy", json!({ "bookId": "b1", "probeId": "missing_receipt_audit", "operation": "mute", "now": NOW }));
    assert_eq!(upd["probeId"], "missing_receipt_audit");
    let listed = rpc("audit.getProbePolicies", json!({ "bookId": "b1" }));
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["items"][0]["probeId"], "missing_receipt_audit");

    rpc("audit.updateProbePolicy", json!({ "bookId": "b1", "probeId": "missing_receipt_audit", "operation": "restore", "now": NOW }));
    let after = rpc("audit.getProbePolicies", json!({ "bookId": "b1" }));
    assert_eq!(after["count"], 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cpa_contextual_resurfacing_workspace_control_plane_and_reopen_rejected() {
    let dir = std::env::temp_dir().join(format!("obb-d43-fp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_str = dir.join("fp.sqlite").to_string_lossy().into_owned();
    let rpc_raw = |method: &str, params: Value| -> Value {
        let raw = invoke_json(Some(&db_str), &json!({ "method": method, "params": params }).to_string());
        serde_json::from_str(&raw).unwrap()
    };
    let rpc = |method: &str, params: Value| -> Value {
        let v = rpc_raw(method, params);
        assert_eq!(v["ok"], true, "RPC {method} failed: {v}");
        v["data"].clone()
    };
    let owner_origin = json!({ "type": "in_app_owner", "actor_id": "josh" });
    let mcp_origin = json!({ "type": "external_mcp", "client_id": "claude" });

    rpc("db.bootstrap", json!({}));
    rpc("book.create", json!({
        "bookId": "b1", "name": "Josh FP Co", "country": "CA", "region": "ON",
        "currency": "CAD", "taxRegistered": true, "openingBankCents": 1_000_000, "now": NOW
    }));

    // 1. Evolution 3: Set default payment account to credit card (2000) via manage_workspace_preference
    let pref = rpc("tools.call", json!({
        "bookId": "b1",
        "name": "manage_workspace_preference",
        "arguments": { "setting": "default_payment_account", "value": "信用卡" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    assert_eq!(pref["appliedValue"], "2000");

    // Stage an expense without specifying payment_account -> automatically uses 2000 (Credit Card)!
    let staged = rpc("tools.call", json!({
        "bookId": "b1",
        "name": "propose_expense",
        "arguments": { "idempotency_key": "exp-cc-1", "amount": "226.00", "merchant": "Home Depot", "date": "2026-11-10" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    assert_eq!(staged["details"]["paymentAccount"], "2000");
    let pid = staged["proposalId"].as_str().unwrap().to_string();

    // 2. Evolution 2: Owner accidentally rejects the proposal card -> external MCP is forbidden from reopening, owner reopens it!
    rpc("tools.call", json!({
        "bookId": "b1",
        "name": "resolve_proposal",
        "arguments": { "proposal_id": pid, "decision": "reject", "reason": "手滑点错" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    assert_eq!(rpc("proposal.list", json!({ "bookId": "b1", "status": "pending" }))["proposals"].as_array().unwrap().len(), 0);
    assert_eq!(rpc("proposal.list", json!({ "bookId": "b1", "status": "rejected" }))["proposals"].as_array().unwrap().len(), 1);

    let mcp_reopen = rpc_raw("proposal.reopen", json!({ "bookId": "b1", "proposalId": "last", "callerOrigin": mcp_origin, "now": NOW }));
    assert_eq!(mcp_reopen["ok"], false);
    // P0-6：外部身份在直写 RPC 门禁层即被拒（proposal.reopen 是老板专用直写面）。
    assert_eq!(mcp_reopen["errorDetail"]["code"], "DIRECT_RPC_FORBIDDEN");

    let reopened = rpc("tools.call", json!({
        "bookId": "b1",
        "name": "manage_workspace_preference",
        "arguments": { "setting": "reopen_rejected_proposal", "value": "last" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    assert_eq!(reopened["appliedValue"], pid);
    assert_eq!(rpc("proposal.list", json!({ "bookId": "b1", "status": "pending" }))["proposals"].as_array().unwrap().len(), 1);

    // Approve the reopened expense ($226.00, no receipt image) + save a merchant rule & list rules
    rpc("tools.call", json!({
        "bookId": "b1",
        "name": "resolve_proposal",
        "arguments": { "proposal_id": pid, "decision": "approve" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    rpc("tools.call", json!({
        "bookId": "b1",
        "name": "manage_merchant_rule",
        "arguments": { "merchant": "Home Depot", "expense_account": "8810" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    let rules = rpc("merchant.listRules", json!({ "bookId": "b1" }));
    assert_eq!(rules["count"], 1);
    assert_eq!(rules["rules"][0]["verified"], true);

    // Update tax_reporting_period, owner_name, colleague_name via control plane
    rpc("tools.call", json!({
        "bookId": "b1",
        "name": "manage_workspace_preference",
        "arguments": { "setting": "tax_reporting_period", "value": "按月" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    rpc("tools.call", json!({
        "bookId": "b1",
        "name": "manage_workspace_preference",
        "arguments": { "setting": "owner_name", "value": "Josh" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    let book_after = rpc("book.get", json!({ "bookId": "b1" }));
    assert_eq!(book_after["taxReportingPeriod"], "monthly");
    assert_eq!(book_after["profile"]["ownerName"], "Josh");

    // 3. Evolution 1: Mute missing_receipt_audit day-to-day, then verify cfo.cpaExport contextual resurfacing!
    rpc("tools.call", json!({
        "bookId": "b1",
        "name": "manage_probe_alert",
        "arguments": { "probe_id": "missing_receipt_audit", "operation": "mute", "as_of": "2026-11-21" },
        "callerOrigin": owner_origin,
        "now": NOW
    }));
    let cpa = rpc("cfo.cpaExport", json!({ "bookId": "b1", "year": 2026, "asOfDate": "2026-11-21" }));
    let af = &cpa["summary"]["auditFindings"];
    assert_eq!(af["missingReceiptCount"], 0, "archived items are excluded from unreviewed red flags");
    assert_eq!(af["ownerArchivedMissingReceiptsCount"], 1);
    assert_eq!(af["ownerArchivedMissingReceiptsCents"], 22_600);
    assert!(af["ownerGovernanceNotesZh"][0].as_str().unwrap().contains("银行/信用卡对账单留底备查"));
    let memo = cpa["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["filename"] == "audit_memo_2026.md")
        .unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(memo.contains("Owner-Confirmed Archive & Substantiation Notes"));
    assert!(memo.contains("226.00"));

    let _ = std::fs::remove_dir_all(&dir);
}
