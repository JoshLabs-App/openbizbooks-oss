//! Acceptance tests for deterministic duplicate expense detection, 1-tap merge (with richest-row
//! preservation, savepoint dry-run, and 1-tap undo), and cross-device "not duplicate" dismissal.

use obb_core::cfo_probes::evaluate_cfo_probes;
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, create_book_with_defaults, post_journal_entry,
    snapshot_account_balances, verify_and_repair_book_invariants,
};
use obb_core::oplog_sync::pending_push_ops;
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};

const NOW: &str = "2026-11-21T13:00:00Z";

fn rpc_file(path: &str, method: &str, params: Value) -> Value {
    let raw = invoke_json(Some(path), &json!({ "method": method, "params": params }).to_string());
    let parsed: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(parsed["ok"], true, "{method} failed: {parsed}");
    parsed["data"].clone()
}

#[test]
fn five_identical_expenses_auto_merge_keeps_richest_and_supports_one_tap_undo() {
    let tmp = std::env::temp_dir().join(format!("obb_dup_test_{}.sqlite", std::process::id()));
    let path = tmp.to_str().unwrap();
    let _ = std::fs::remove_file(&tmp);

    {
        let conn = DbConn::open(path).unwrap();
        bootstrap_database(&conn).unwrap();
        create_book_with_defaults(&conn, "b1", "Sample Kitchen Co", "CA", "ON", "CAD", true, 500_000, NOW).unwrap();

        // Post 5 expenses of $813.60 (81360 cents) on 2025-08-11; row #3 carries a receipt & memo.
        for i in 1..=5 {
            let id = format!("tx:dup:{i}");
            let memo = if i == 3 { "Facebook Ads" } else { "" };
            let drive = if i == 3 { Some("drv_receipt_3".to_string()) } else { None };
            let je = build_expense_journal_input(
                &conn, &id, "b1", "2025-08-11", 81_360, true, Some(0.0), "8810", "1000",
                None, memo, drive, None, "{}".into(),
            )
            .unwrap();
            post_journal_entry(&conn, &je, "phone", NOW, true).unwrap();
        }

        let alerts = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
        let dup = alerts
            .iter()
            .find(|a| a.probe_id == "duplicate_expense_suspect")
            .expect("duplicate probe should fire");
        assert_eq!(dup.details["count"], 5);
        assert_eq!(dup.details["redundantCount"], 4);
        assert_eq!(dup.details["redundantTotalCents"], 325_440);
        assert_eq!(dup.details["canAutoMerge"], true);
        assert_eq!(dup.details["allSameCategory"], true);
        assert_eq!(dup.details["label"], "Facebook Ads");
        assert_eq!(snapshot_account_balances(&conn, "b1").unwrap()["b1:1000"].2, 500_000 - 5 * 81_360);
    }

    // Dry-run keeping 2 of 5 leaves DB untouched
    let dry = rpc_file(
        path,
        "ledger.mergeDuplicates",
        json!({
            "bookId": "b1",
            "date": "2025-08-11",
            "totalCents": 81_360,
            "keepTxIds": ["tx:dup:1", "tx:dup:3"],
            "dryRun": true
        }),
    );
    assert_eq!(dry["voidedCount"], 3);
    assert_eq!(dry["savedTotalCents"], 244_080);

    // 1-tap auto-merge (keepTxIds omitted): keeps tx:dup:3 (has receipt + memo), voids the other 4
    let merged = rpc_file(
        path,
        "ledger.mergeDuplicates",
        json!({
            "bookId": "b1",
            "date": "2025-08-11",
            "totalCents": 81_360,
            "deviceId": "s23-ultra",
            "now": NOW
        }),
    );
    assert_eq!(merged["keptIds"], json!(["tx:dup:3"]));
    assert_eq!(merged["voidedCount"], 4);
    assert_eq!(merged["savedTotalCents"], 325_440);

    {
        let conn = DbConn::open(path).unwrap();
        assert_eq!(snapshot_account_balances(&conn, "b1").unwrap()["b1:1000"].2, 500_000 - 81_360);
        let alerts = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
        assert!(alerts.iter().all(|a| a.probe_id != "duplicate_expense_suspect"));
        assert!(verify_and_repair_book_invariants(&conn, "b1", false).unwrap().ok);
    }

    // 1-tap Undo restores the 4 voided entries and exact balances
    let voided_ids = merged["voidedIds"].clone();
    let restored = rpc_file(
        path,
        "ledger.restoreTransactions",
        json!({
            "bookId": "b1",
            "txIds": voided_ids,
            "deviceId": "s23-ultra",
            "now": NOW
        }),
    );
    assert_eq!(restored["count"], 4);

    {
        let conn = DbConn::open(path).unwrap();
        assert_eq!(snapshot_account_balances(&conn, "b1").unwrap()["b1:1000"].2, 500_000 - 5 * 81_360);
        let alerts = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
        assert!(alerts.iter().any(|a| a.probe_id == "duplicate_expense_suspect"));
    }

    let _ = std::fs::remove_file(&tmp);
}

#[test]
fn conflicting_categories_disable_blind_auto_merge_and_dismiss_retriggers_on_new_entry() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Sample Kitchen Co", "CA", "ON", "CAD", true, 200_000, NOW).unwrap();

    // Two $100.00 expenses on 2025-08-01 in DIFFERENT categories (Vehicle 9281 vs Office 8810)
    let je1 = build_expense_journal_input(
        &conn, "tx:100:a", "b1", "2025-08-01", 10_000, true, Some(0.0), "9281", "1000",
        None, "", None, None, "{}".into(),
    ).unwrap();
    let je2 = build_expense_journal_input(
        &conn, "tx:100:b", "b1", "2025-08-01", 10_000, true, Some(0.0), "8810", "1000",
        None, "", None, None, "{}".into(),
    ).unwrap();
    post_journal_entry(&conn, &je1, "phone", NOW, true).unwrap();
    post_journal_entry(&conn, &je2, "phone", NOW, true).unwrap();

    let alerts = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    let dup = alerts.iter().find(|a| a.probe_id == "duplicate_expense_suspect").unwrap();
    assert_eq!(dup.details["allSameCategory"], false);
    assert_eq!(dup.details["canAutoMerge"], false);
    assert_eq!(dup.details["categories"].as_array().unwrap().len(), 2);

    // Owner marks "不是重复": alert disappears and OpLog records book update for cloud sync
    let ops_before = pending_push_ops(&conn, Some("b1"), 100).unwrap().len();
    obb_core::duplicate_expenses::dismiss_duplicate_group(
        &conn, "b1", "2025-08-01", 10_000, false, "phone", NOW,
    ).unwrap();
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap().iter().all(|a| a.probe_id != "duplicate_expense_suspect"));
    assert!(pending_push_ops(&conn, Some("b1"), 100).unwrap().len() > ops_before);

    // Later, a 3rd $100.00 expense on the same date arrives → probe alerts again!
    let je3 = build_expense_journal_input(
        &conn, "tx:100:c", "b1", "2025-08-01", 10_000, true, Some(0.0), "8810", "1000",
        None, "", None, None, "{}".into(),
    ).unwrap();
    post_journal_entry(&conn, &je3, "phone", NOW, true).unwrap();
    let alerts_after = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(alerts_after.iter().any(|a| a.probe_id == "duplicate_expense_suspect"));
}
