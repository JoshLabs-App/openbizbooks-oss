use obb_core::ai_proposals::{stage_ai_proposal, StageProposalRequest};
use obb_core::cfo_probes::{
    dismiss_audit_alert, evaluate_cfo_probes, evaluate_cfo_probes_localized, list_dismissed_audits,
    restore_audit_alert,
};
use obb_core::errors::CoreError;
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, build_income_journal_input,
    create_book_with_defaults, post_journal_entry,
};
use obb_core::module_docs::{
    transition_module_doc_status, upsert_module_doc, UpsertModuleDocInput,
};
use obb_core::module_registry::{install_or_update_module, ModuleCapsuleSpec};
use obb_core::oplog_sync::{apply_pulled_sync_batch, export_book_snapshot, pending_push_ops};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_db_path(label: &str) -> (PathBuf, String) {
    let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("obb-audit-test-{label}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("test.sqlite").to_string_lossy().into_owned();
    (dir, db)
}

fn rpc_call(db: &str, method: &str, params: Value) -> Value {
    let raw = invoke_json(Some(db), &json!({ "method": method, "params": params }).to_string());
    serde_json::from_str(&raw).unwrap()
}

fn setup_book(book_id: &str) -> DbConn {
    let conn = DbConn::open(":memory:").unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        book_id,
        "Audit Test Co",
        "CA",
        "ON",
        "CAD",
        true,
        1_000_000,
        "2026-11-01T00:00:00Z",
    )
    .unwrap();
    conn
}

fn post_expense(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    date: &str,
    cents: i64,
    memo: &str,
    drive_file_id: Option<&str>,
) {
    let input = build_expense_journal_input(
        conn,
        tx_id,
        book_id,
        date,
        cents,
        true,
        None,
        "8810",
        "1000",
        None,
        memo,
        drive_file_id.map(String::from),
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(conn, &input, "dev1", "2026-11-21T00:00:00Z", true).unwrap();
}

#[test]
fn duplicate_expense_dismiss_restore_and_oplog_sync() {
    let dev_a = setup_book("b1");
    let dev_b = DbConn::open(":memory:").unwrap();
    bootstrap_database(&dev_b).unwrap();

    // Post two identical $50.00 expenses on 2026-11-10 -> triggers duplicate_expense_suspect
    post_expense(&dev_a, "b1", "tx_dup_1", "2026-11-10", 5_000, "Coffee", Some("drv_1"));
    post_expense(&dev_a, "b1", "tx_dup_2", "2026-11-10", 5_000, "Coffee", Some("drv_2"));

    // Initial full snapshot sync to dev_b
    let snap = export_book_snapshot(&dev_a, "b1", 0).unwrap();
    apply_pulled_sync_batch(&dev_b, "b1", Some(&snap), &[], 1, "2026-11-21T00:00:00Z").unwrap();

    // Mark already-emitted ops as pushed so we isolate the audit dismiss OpLog
    let pre_ops = pending_push_ops(&dev_a, Some("b1"), 100).unwrap();
    let acked: Vec<(String, i64)> = pre_ops
        .iter()
        .enumerate()
        .map(|(i, op)| (op.op_id.clone(), (i + 1) as i64))
        .collect();
    obb_core::oplog_sync::mark_ops_pushed(&dev_a, &acked).unwrap();

    // Both devices detect duplicate_expense_suspect with stable auditKey
    let alerts_a = evaluate_cfo_probes(&dev_a, "b1", "2026-11-21").unwrap();
    let dup_a = alerts_a
        .iter()
        .find(|a| a.probe_id == "duplicate_expense_suspect")
        .expect("duplicate alert on dev_a");
    let audit_key = dup_a.details["auditKey"].as_str().unwrap().to_string();
    assert_eq!(audit_key, "dup:2026-11-10:5000");

    // Dismiss on dev_a
    let dismissed = dismiss_audit_alert(
        &dev_a,
        "b1",
        &audit_key,
        "Two separate team coffee orders",
        "dev_a",
        "2026-11-21T01:00:00Z",
    )
    .unwrap();
    assert_eq!(dismissed["dismissed"], true);

    // Alert disappears immediately on dev_a & appears in list_dismissed_audits
    let alerts_after = evaluate_cfo_probes(&dev_a, "b1", "2026-11-21").unwrap();
    assert!(!alerts_after
        .iter()
        .any(|a| a.probe_id == "duplicate_expense_suspect"));

    let listed = list_dismissed_audits(&dev_a, "b1").unwrap();
    assert_eq!(
        listed["dismissedAudits"][&audit_key]["reason"],
        "Two separate team coffee orders"
    );
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);

    // Dismiss produced a `book` OpLog op; syncing it to dev_b suppresses the alert on dev_b too
    let ops = pending_push_ops(&dev_a, Some("b1"), 50).unwrap();
    assert!(
        ops.iter().any(|op| op.entity_type == "book" && op.entity_id == "b1"),
        "expected book OpLog mutation for dismiss: {ops:?}"
    );
    apply_pulled_sync_batch(&dev_b, "b1", None, &ops, 10, "2026-11-21T01:05:00Z").unwrap();
    let alerts_b = evaluate_cfo_probes(&dev_b, "b1", "2026-11-21").unwrap();
    assert!(!alerts_b
        .iter()
        .any(|a| a.probe_id == "duplicate_expense_suspect"));

    // Mark pushed and restore on dev_a
    let acked2: Vec<(String, i64)> = ops
        .iter()
        .enumerate()
        .map(|(i, op)| (op.op_id.clone(), (20 + i) as i64))
        .collect();
    obb_core::oplog_sync::mark_ops_pushed(&dev_a, &acked2).unwrap();

    let res = restore_audit_alert(&dev_a, "b1", &audit_key, "dev_a", "2026-11-21T02:00:00Z")
        .unwrap();
    assert_eq!(res["restored"], true);
    // Restoring a non-dismissed key is a no-op
    let res2 = restore_audit_alert(&dev_a, "b1", &audit_key, "dev_a", "2026-11-21T02:01:00Z")
        .unwrap();
    assert_eq!(res2["restored"], false);

    // Alert reappears on dev_a and after sync on dev_b
    let alerts_restored = evaluate_cfo_probes(&dev_a, "b1", "2026-11-21").unwrap();
    assert!(alerts_restored
        .iter()
        .any(|a| a.probe_id == "duplicate_expense_suspect"));

    let restore_ops = pending_push_ops(&dev_a, Some("b1"), 50).unwrap();
    assert_eq!(restore_ops.len(), 1);
    apply_pulled_sync_batch(&dev_b, "b1", None, &restore_ops, 30, "2026-11-21T02:05:00Z")
        .unwrap();
    let alerts_b_restored = evaluate_cfo_probes(&dev_b, "b1", "2026-11-21").unwrap();
    assert!(alerts_b_restored
        .iter()
        .any(|a| a.probe_id == "duplicate_expense_suspect"));
}

#[test]
fn missing_receipt_audit_threshold_top10_and_dismissal() {
    let conn = setup_book("b1");

    // 1. Below $100 ($99.99) without receipt -> must NOT trigger
    post_expense(&conn, "b1", "tx_small", "2026-11-01", 9_999, "Small supply", None);
    // 2. >= $100 ($250.00) WITH drive_file_id -> must NOT trigger
    post_expense(&conn, "b1", "tx_with_doc", "2026-11-02", 25_000, "Laptop stand", Some("drv_ok"));
    // 3. Draft expense >= $100 without receipt -> must NOT trigger
    conn.execute(
        r#"INSERT INTO transactions
           (id, book_id, entry_kind, date, status, memo, total_cents, tax_cents, created_at, updated_at)
           VALUES ('tx_draft', 'b1', 'expense', '2026-11-03', 'draft', 'Draft', 50000, 0, '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z')"#,
        &[],
    )
    .unwrap();

    let empty_alerts = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(!empty_alerts
        .iter()
        .any(|a| a.probe_id == "missing_receipt_audit"));

    // 4. Insert 12 posted expenses >= $100 without drive_file_id (distinct dates/amounts to avoid dup alert)
    let mut expected_total = 0i64;
    for i in 1..=12 {
        let cents = 10_000 + (i as i64) * 100; // $101.00 .. $112.00
        expected_total += cents;
        let date = format!("2026-11-{:02}", i);
        post_expense(&conn, "b1", &format!("tx_big_{i:02}"), &date, cents, "Hardware", None);
    }

    let alerts = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    let mr = alerts
        .iter()
        .find(|a| a.probe_id == "missing_receipt_audit")
        .expect("missing_receipt_audit should trigger");
    assert_eq!(mr.severity, "info");
    assert_eq!(mr.amount_cents, expected_total);
    assert_eq!(mr.details["missingCount"], 12);
    assert_eq!(mr.details["totalCents"], expected_total);
    let top_ids = mr.details["transactionIds"].as_array().unwrap();
    assert_eq!(top_ids.len(), 10, "should cap transactionIds at 10");
    // Ordered by date DESC -> tx_big_12 is first
    assert_eq!(top_ids[0], "tx_big_12");

    // Dismiss one item -> count drops to 11
    dismiss_audit_alert(
        &conn,
        "b1",
        "missing_receipt:tx_big_12",
        "Paper receipt lost, bank statement ok",
        "dev1",
        "2026-11-21T03:00:00Z",
    )
    .unwrap();
    let alerts2 = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    let mr2 = alerts2
        .iter()
        .find(|a| a.probe_id == "missing_receipt_audit")
        .unwrap();
    assert_eq!(mr2.details["missingCount"], 11);
    assert_eq!(mr2.amount_cents, expected_total - 11_200);
    assert!(!mr2.details["transactionIds"]
        .as_array()
        .unwrap()
        .iter()
        .any(|id| id == "tx_big_12"));

    // Dismiss remaining 11 -> alert disappears completely
    for i in 1..=11 {
        dismiss_audit_alert(
            &conn,
            "b1",
            &format!("missing_receipt:tx_big_{i:02}"),
            "Exempt",
            "dev1",
            "2026-11-21T03:01:00Z",
        )
        .unwrap();
    }
    let alerts3 = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(!alerts3
        .iter()
        .any(|a| a.probe_id == "missing_receipt_audit"));

    // Restore one -> alert returns with count 1
    restore_audit_alert(&conn, "b1", "missing_receipt:tx_big_01", "dev1", "2026-11-21T03:02:00Z")
        .unwrap();
    let alerts4 = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    let mr4 = alerts4
        .iter()
        .find(|a| a.probe_id == "missing_receipt_audit")
        .unwrap();
    assert_eq!(mr4.details["missingCount"], 1);
    assert_eq!(mr4.amount_cents, 10_100);
}

#[test]
fn bilingual_cfo_probes_and_book_locale_rpc() {
    let (dir, db) = temp_db_path("probes-bilingual");

    assert_eq!(
        rpc_call(
            &db,
            "book.create",
            json!({ "bookId": "b1", "name": "Bilingual Co", "country": "CA", "region": "ON", "taxRegistered": false })
        )["ok"],
        true
    );

    // Seed: pending proposal + duplicate expense + missing receipt + GST threshold + overdue invoice + mileage
    let conn = DbConn::open(&db).unwrap();
    bootstrap_database(&conn).unwrap();

    // 1. Pending AI proposal
    let prop_je = build_expense_journal_input(
        &conn,
        "tx_prop_1",
        "b1",
        "2026-11-21",
        2_000,
        true,
        Some(0.0),
        "8810",
        "1000",
        None,
        "Pens",
        None,
        None,
        "{}".into(),
    )
    .unwrap();
    stage_ai_proposal(
        &conn,
        &StageProposalRequest {
            book_id: "b1".into(),
            idempotency_key: "prop_1".into(),
            tier: 1,
            tool_name: "propose_expense".into(),
            module_id: "core".into(),
            action_kind: "post_journal".into(),
            actor: "ai".into(),
            source_ref: String::new(),
            reasoning: "Test".into(),
            confidence_bps: 9000,
            currency: "CAD".into(),
            subtotal_cents: 2_000,
            tax_cents: 0,
            total_cents: 2_000,
            color_role: "expense_red".into(),
            payload: serde_json::to_value(&prop_je).unwrap(),
        },
        false,
        "2026-11-21T00:00:00Z",
    )
    .unwrap();

    // 2. Duplicate + large missing receipt
    post_expense(&conn, "b1", "tx_1", "2026-11-15", 12_000, "Printer", None);
    post_expense(&conn, "b1", "tx_2", "2026-11-15", 12_000, "Printer", None);

    // 3. Revenue approaching $30,000 GST threshold ($28,000)
    let rev = build_income_journal_input(
        &conn,
        "tx_rev",
        "b1",
        "2026-11-10",
        2_800_000,
        false,
        Some(0.0),
        "4000",
        "1000",
        None,
        "Consulting",
        None,
        None,
        "{}".into(),
    )
    .unwrap();
    post_journal_entry(&conn, &rev, "dev1", "2026-11-10T00:00:00Z", true).unwrap();

    // 4. Enable mod-invoicing and create an overdue invoice
    install_or_update_module(
        &conn,
        "b1",
        &ModuleCapsuleSpec {
            id: "mod-invoicing".into(),
            name: "Invoicing".into(),
            kind: "feature".into(),
            version: "1.0.0".into(),
            enabled: true,
            content_sha256: String::new(),
            package_sha256: String::new(),
            dependencies: vec![],
            manifest: json!({}),
            posting_rules: json!({}),
            tools: json!([]),
            probes: json!([]),
            views: json!({}),
        },
        None,
        "dev1",
        "2026-11-01T00:00:00Z",
        true,
    )
    .unwrap();
    upsert_module_doc(
        &conn,
        &UpsertModuleDocInput {
            id: "inv_1".into(),
            book_id: "b1".into(),
            module_id: "mod-invoicing".into(),
            doc_type: "invoice".into(),
            doc_number: "INV-1".into(),
            doc_date: "2026-10-01".into(),
            due_date: Some("2026-10-15".into()),
            contact_id: None,
            subtotal_cents: 10_000,
            tax_cents: 0,
            total_cents: 10_000,
            currency: "CAD".into(),
            summary: "Work".into(),
            drive_file_id: None,
            payload: json!({ "customerName": "Acme" }),
            require_enabled_module: true,
        },
        "dev1",
        "2026-10-01T00:00:00Z",
        true,
    )
    .unwrap();
    transition_module_doc_status(
        &conn,
        "b1",
        "inv_1",
        "issued",
        None,
        "dev1",
        "2026-10-01T01:00:00Z",
        true,
    )
    .unwrap();

    // Default (no locale) -> English
    let en_alerts = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(en_alerts
        .iter()
        .find(|a| a.probe_id == "duplicate_expense_suspect")
        .unwrap()
        .title
        .contains("Possible duplicate expense"));
    assert!(en_alerts
        .iter()
        .find(|a| a.probe_id == "missing_receipt_audit")
        .unwrap()
        .title
        .contains("missing receipt photo"));

    // Explicit Chinese locale via evaluate_cfo_probes_localized("zh-CN" / "zh" / "zh-Hans")
    for loc in ["zh", "zh-CN", "zh-Hans"] {
        let zh_alerts =
            evaluate_cfo_probes_localized(&conn, "b1", "2026-11-21", Some(loc)).unwrap();
        let dup = zh_alerts
            .iter()
            .find(|a| a.probe_id == "duplicate_expense_suspect")
            .unwrap();
        assert!(dup.title.contains("疑似有重复记账"), "loc={loc}: {}", dup.title);
        let mr = zh_alerts
            .iter()
            .find(|a| a.probe_id == "missing_receipt_audit")
            .unwrap();
        assert!(mr.title.contains("补拍小票"), "loc={loc}: {}", mr.title);
        let prop = zh_alerts
            .iter()
            .find(|a| a.probe_id == "pending_ai_proposals")
            .unwrap();
        assert!(prop.title.contains("待确认记账卡片"), "loc={loc}: {}", prop.title);
        let od = zh_alerts
            .iter()
            .find(|a| a.probe_id == "overdue_invoices")
            .unwrap();
        assert!(od.title.contains("逾期待催收"), "loc={loc}: {}", od.title);
    }

    // RPC `probes.evaluate` with `locale: "zh-CN"`
    let rpc_zh = rpc_call(
        &db,
        "probes.evaluate",
        json!({ "bookId": "b1", "asOfDate": "2026-11-21", "locale": "zh-CN" }),
    );
    assert_eq!(rpc_zh["ok"], true);
    let rpc_dup = rpc_zh["data"]["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["probeId"] == "duplicate_expense_suspect")
        .unwrap();
    assert!(rpc_dup["title"].as_str().unwrap().contains("疑似有重复记账"));

    // Update book metadata_json.locale = "zh-CN" -> default evaluate_cfo_probes auto-localizes to Chinese!
    let upd = rpc_call(
        &db,
        "book.update",
        json!({ "bookId": "b1", "changes": { "locale": "zh-CN" } }),
    );
    assert_eq!(upd["data"]["locale"], "zh-CN");

    let auto_zh = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(auto_zh
        .iter()
        .find(|a| a.probe_id == "missing_receipt_audit")
        .unwrap()
        .title
        .contains("补拍小票"));

    // Explicit locale: "en" overrides book locale back to English
    let rpc_en = rpc_call(
        &db,
        "probes.evaluate",
        json!({ "bookId": "b1", "asOfDate": "2026-11-21", "locale": "en" }),
    );
    let rpc_en_mr = rpc_en["data"]["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["probeId"] == "missing_receipt_audit")
        .unwrap();
    assert!(rpc_en_mr["title"].as_str().unwrap().contains("missing receipt photo"));

    // Also test audit.dismiss / audit.listDismissed / audit.restore via RPC
    let key = rpc_dup["details"]["auditKey"].as_str().unwrap();
    let d_res = rpc_call(
        &db,
        "audit.dismiss",
        json!({ "bookId": "b1", "auditKey": key, "reason": "正常重复采购" }),
    );
    assert_eq!(d_res["ok"], true);
    assert_eq!(d_res["data"]["dismissed"], true);

    let l_res = rpc_call(&db, "audit.listDismissed", json!({ "bookId": "b1" }));
    assert_eq!(
        l_res["data"]["dismissedAudits"][key]["reason"],
        "正常重复采购"
    );

    let eval_after_dismiss = rpc_call(
        &db,
        "probes.evaluate",
        json!({ "bookId": "b1", "asOfDate": "2026-11-21" }),
    );
    assert!(!eval_after_dismiss["data"]["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|a| a["probeId"] == "duplicate_expense_suspect"));

    let r_res = rpc_call(
        &db,
        "audit.restore",
        json!({ "bookId": "b1", "auditKey": key }),
    );
    assert_eq!(r_res["data"]["restored"], true);

    let eval_after_restore = rpc_call(
        &db,
        "probes.evaluate",
        json!({ "bookId": "b1", "asOfDate": "2026-11-21" }),
    );
    assert!(eval_after_restore["data"]["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|a| a["probeId"] == "duplicate_expense_suspect"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn bilingual_errors_and_rpc_error_detail_localization() {
    // 1. Unit tests on CoreError::localized_message
    let codes = [
        "ISSUED_DOCUMENT_LOCKED",
        "UNBALANCED_JOURNAL_ENTRY",
        "MCP_CALLER_FORBIDDEN",
        "MODULE_NOT_ENABLED",
        "INVALID_AMOUNT",
        "PROPOSAL_ALREADY_RESOLVED",
    ];
    for code in codes {
        let err = CoreError::with_recovery(code, "english message", "english hint", None);
        let (en_msg, en_hint) = err.localized_message("en");
        assert_eq!(en_msg, "english message");
        assert_eq!(en_hint.as_deref(), Some("english hint"));

        for zh_loc in ["zh", "zh-CN", "zh-Hans"] {
            let (zh_msg, zh_hint) = err.localized_message(zh_loc);
            assert_ne!(zh_msg, "english message", "code {code} not localized for {zh_loc}");
            assert!(zh_hint.is_some(), "code {code} missing Chinese recoveryHint");
        }
    }

    // 2. End-to-end RPC errorDetail localization via params.locale
    let (dir, db) = temp_db_path("errors-bilingual");
    assert_eq!(
        rpc_call(&db, "book.create", json!({ "bookId": "b1", "name": "Err Co" }))["ok"],
        true
    );

    // 2a. UNBALANCED_JOURNAL_ENTRY via RPC with params.locale = "zh-CN"
    let unbalanced = rpc_call(
        &db,
        "ledger.postJournal",
        json!({
            "locale": "zh-CN",
            "entry": {
                "id": "tx_bad",
                "bookId": "b1",
                "entryKind": "journal",
                "date": "2026-11-21",
                "memo": "Bad",
                "lines": [
                    { "account": "8810", "debitCents": 1000, "creditCents": 0 },
                    { "account": "1000", "debitCents": 0, "creditCents": 500 }
                ]
            }
        }),
    );
    assert_eq!(unbalanced["ok"], false);
    assert_eq!(unbalanced["errorDetail"]["code"], "UNBALANCED_JOURNAL_ENTRY");
    assert_eq!(unbalanced["errorDetail"]["locale"], "zh-CN");
    assert!(unbalanced["error"].as_str().unwrap().contains("借贷金额不平衡"));
    assert!(unbalanced["errorDetail"]["recoveryHint"]
        .as_str()
        .unwrap()
        .contains("借方总额"));

    // 2b. INVALID_AMOUNT via tools.call with params.locale = "zh-Hans"
    let bad_amt = rpc_call(
        &db,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "propose_expense",
            "locale": "zh-Hans",
            "arguments": { "idempotency_key": "k1", "amount": "-10" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" }
        }),
    );
    assert_eq!(bad_amt["errorDetail"]["code"], "INVALID_AMOUNT");
    assert!(bad_amt["errorDetail"]["message"]
        .as_str()
        .unwrap()
        .contains("金额"));

    // 2c. MCP_CALLER_FORBIDDEN & PROPOSAL_ALREADY_RESOLVED
    let staged = rpc_call(
        &db,
        "proposal.stage",
        json!({
            "bookId": "b1",
            "toolName": "propose_expense",
            "moduleId": "core",
            "actionKind": "post_journal",
            "actor": "ai",
            "tier": 1,
            "idempotencyKey": "p_err_1",
            "reasoning": "Test",
            "confidenceBps": 9000,
            "currency": "CAD",
            "subtotalCents": 1000,
            "taxCents": 0,
            "totalCents": 1000,
            "colorRole": "expense_red",
            "payload": {
                "id": "tx_p_err_1",
                "bookId": "b1",
                "entryKind": "expense",
                "date": "2026-11-21",
                "memo": "Test",
                "lines": [
                    { "account": "8810", "debitCents": 1000, "creditCents": 0 },
                    { "account": "1000", "debitCents": 0, "creditCents": 1000 }
                ]
            }
        }),
    );
    let pid = staged["data"]["proposal"]["id"].as_str().unwrap();

    let mcp_forbidden = rpc_call(
        &db,
        "proposal.resolve",
        json!({
            "bookId": "b1",
            "proposalId": pid,
            "locale": "zh",
            "callerOrigin": { "type": "external_mcp", "client_id": "claude" },
            "decision": { "decision": "reject" }
        }),
    );
    // P0-6：外部身份在直写 RPC 门禁层即被拒（proposal.resolve 是老板专用直写面）。
    assert_eq!(mcp_forbidden["errorDetail"]["code"], "DIRECT_RPC_FORBIDDEN");
    assert!(mcp_forbidden["errorDetail"]["message"]
        .as_str()
        .unwrap()
        .contains("外部 AI"));

    assert_eq!(
        rpc_call(
            &db,
            "proposal.resolve",
            json!({
                "bookId": "b1",
                "proposalId": pid,
                "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
                "decision": { "decision": "reject" }
            })
        )["ok"],
        true
    );

    let already = rpc_call(
        &db,
        "proposal.resolve",
        json!({
            "bookId": "b1",
            "proposalId": pid,
            "locale": "zh-CN",
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "decision": { "decision": "reject" }
        }),
    );
    assert_eq!(already["errorDetail"]["code"], "PROPOSAL_ALREADY_RESOLVED");
    assert!(already["errorDetail"]["message"]
        .as_str()
        .unwrap()
        .contains("已经处理过"));

    // 2d. ISSUED_DOCUMENT_LOCKED via book-level locale = "zh-CN" (even without params.locale!)
    assert_eq!(
        rpc_call(
            &db,
            "book.update",
            json!({ "bookId": "b1", "changes": { "locale": "zh-CN" } })
        )["ok"],
        true
    );
    assert_eq!(
        rpc_call(
            &db,
            "module.install",
            json!({
                "bookId": "b1",
                "capsule": {
                    "id": "mod-invoicing",
                    "name": "Invoicing",
                    "kind": "feature",
                    "version": "1.0.0",
                    "minKernelVersion": "0.1.0",
                    "sha256": "abc"
                }
            })
        )["ok"],
        true
    );
    assert_eq!(
        rpc_call(
            &db,
            "moduleDoc.upsert",
            json!({
                "bookId": "b1",
                "doc": {
                    "id": "inv_lock",
                    "bookId": "b1",
                    "moduleId": "mod-invoicing",
                    "docType": "invoice",
                    "docNumber": "INV-LOCK",
                    "docDate": "2026-11-01",
                    "subtotalCents": 10000,
                    "taxCents": 0,
                    "totalCents": 10000,
                    "currency": "CAD",
                    "summary": "Lock test"
                }
            })
        )["ok"],
        true
    );
    assert_eq!(
        rpc_call(
            &db,
            "moduleDoc.transitionStatus",
            json!({ "bookId": "b1", "docId": "inv_lock", "targetStatus": "issued" })
        )["ok"],
        true
    );

    let locked = rpc_call(
        &db,
        "moduleDoc.deleteDraft",
        json!({ "bookId": "b1", "docId": "inv_lock" }),
    );
    assert_eq!(locked["errorDetail"]["code"], "ISSUED_DOCUMENT_LOCKED");
    assert_eq!(locked["errorDetail"]["locale"], "zh-CN");
    assert!(locked["errorDetail"]["message"]
        .as_str()
        .unwrap()
        .contains("已发放并锁定"));
    assert!(locked["errorDetail"]["recoveryHint"]
        .as_str()
        .unwrap()
        .contains("草稿"));

    // Explicit params.locale = "en" overrides book locale back to English
    let locked_en = rpc_call(
        &db,
        "moduleDoc.deleteDraft",
        json!({ "bookId": "b1", "docId": "inv_lock", "locale": "en" }),
    );
    assert_eq!(locked_en["errorDetail"]["code"], "ISSUED_DOCUMENT_LOCKED");
    assert_eq!(locked_en["errorDetail"]["locale"], "en");
    assert!(locked_en["errorDetail"]["recoveryHint"]
        .as_str()
        .unwrap()
        .contains("Issued or locked"));

    let _ = std::fs::remove_dir_all(&dir);
}
