use obb_core::ai_proposals::{
    resolve_proposal, stage_ai_proposal, CallerOrigin, ProposalDecision, StageProposalRequest,
};
use obb_core::cfo_probes::dismiss_audit_alert;
use obb_core::errors::CoreError;
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, create_book_with_defaults, post_journal_entry,
    snapshot_account_balances, verify_and_repair_book_invariants, void_journal_entry,
    JournalEntryInput, JournalLineInput,
};
use obb_core::module_docs::{
    delete_draft_module_doc, transition_module_doc_status, upsert_module_doc, UpsertModuleDocInput,
};
use obb_core::oplog_sync::{
    apply_pulled_sync_batch, export_book_snapshot, mark_ops_pushed, pending_push_ops,
};
use obb_core::period_close::{
    close_accounting_period, evaluate_month_end_checklist, get_period_lock_date,
    list_period_close_history, post_adjusting_entry, reopen_accounting_period,
};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_db_path(label: &str) -> (PathBuf, String) {
    let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "obb-period-close-test-{label}-{}-{n}",
        std::process::id()
    ));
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
        "Period Close Co",
        "CA",
        "ON",
        "CAD",
        true,
        1_000_000,
        "2026-10-01T00:00:00Z",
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
    post_journal_entry(conn, &input, "dev_a", "2026-10-31T12:00:00Z", true).unwrap();
}

fn stage_expense_proposal(conn: &DbConn, book_id: &str, key: &str, date: &str, cents: i64) -> String {
    let outcome = stage_ai_proposal(
        conn,
        &StageProposalRequest {
            book_id: book_id.to_string(),
            idempotency_key: key.to_string(),
            tier: 1,
            tool_name: "propose_expense".to_string(),
            module_id: "core".to_string(),
            action_kind: "post_journal".to_string(),
            actor: "ai_colleague".to_string(),
            source_ref: "test".to_string(),
            reasoning: "Test staged expense".to_string(),
            confidence_bps: 9500,
            currency: "CAD".to_string(),
            subtotal_cents: cents,
            tax_cents: 0,
            total_cents: cents,
            color_role: "expense_red".to_string(),
            payload: json!({
                "entryKind": "expense",
                "date": date,
                "amountCents": cents,
                "amountIsGross": true,
                "expenseAccount": "8810",
                "paymentAccount": "1000",
                "memo": format!("Staged {key}")
            }),
        },
        false,
        "2026-10-25T10:00:00Z",
    )
    .unwrap();
    outcome.proposal.unwrap().id
}

fn upsert_draft_invoice(conn: &DbConn, book_id: &str, doc_id: &str, doc_date: &str, cents: i64) {
    upsert_module_doc(
        conn,
        &UpsertModuleDocInput {
            id: doc_id.to_string(),
            book_id: book_id.to_string(),
            module_id: "mod-invoicing".to_string(),
            doc_type: "invoice".to_string(),
            doc_number: format!("INV-{doc_id}"),
            doc_date: doc_date.to_string(),
            due_date: Some(doc_date.to_string()),
            contact_id: None,
            subtotal_cents: cents,
            tax_cents: 0,
            total_cents: cents,
            currency: "CAD".to_string(),
            summary: format!("Invoice {doc_id}"),
            drive_file_id: None,
            payload: json!({ "customerName": "Acme" }),
            require_enabled_module: false,
        },
        "dev_a",
        "2026-10-20T00:00:00Z",
        true,
    )
    .unwrap();
}

#[test]
fn checklist_five_checks_hard_gates_and_force_close() {
    let conn = setup_book("b1");

    // Populate blockers/warnings for 2026-10-31:
    // 1. Pending AI proposal in October (hard gate) + one in November (should NOT block Oct!)
    let oct_prop_id = stage_expense_proposal(&conn, "b1", "prop_oct", "2026-10-20", 4_500);
    let _nov_prop_id = stage_expense_proposal(&conn, "b1", "prop_nov", "2026-11-05", 3_000);

    // 3. Duplicate expenses on 2026-10-12 ($45.00 each, with receipts so check 4 stays isolated)
    post_expense(&conn, "b1", "tx_dup_1", "2026-10-12", 4_500, "Courier A", Some("drv_1"));
    post_expense(&conn, "b1", "tx_dup_2", "2026-10-12", 4_500, "Courier B", Some("drv_2"));

    // 4. Large expense >= $100 without receipt photo
    post_expense(&conn, "b1", "tx_no_rcpt", "2026-10-14", 15_000, "Hardware", None);

    // 5. Draft invoice in October
    upsert_draft_invoice(&conn, "b1", "inv_oct_1", "2026-10-18", 50_000);

    let checklist = evaluate_month_end_checklist(&conn, "b1", "2026-10-31").unwrap();
    assert_eq!(checklist.checks.len(), 5);
    assert!(!checklist.ready_to_close);
    assert!(!checklist.hard_gate_passed);
    assert!(!checklist.can_force_close);
    assert_eq!(checklist.warning_count, 3);

    let by_id = |id: &str| {
        checklist
            .checks
            .iter()
            .find(|c| c.check_id == id)
            .cloned()
            .unwrap()
    };
    assert!(!by_id("pending_proposals_cleared").passed);
    assert_eq!(by_id("pending_proposals_cleared").blocker_count, 1);
    assert!(by_id("pending_proposals_cleared").hard_gate);
    assert!(by_id("trial_balance_balanced").passed);
    assert!(by_id("trial_balance_balanced").hard_gate);
    assert!(!by_id("duplicates_reviewed").passed);
    assert_eq!(by_id("duplicates_reviewed").blocker_count, 1);
    assert!(!by_id("duplicates_reviewed").hard_gate);
    assert!(!by_id("receipts_checked").passed);
    assert_eq!(by_id("receipts_checked").blocker_count, 1);
    assert!(!by_id("receipts_checked").hard_gate);
    assert!(!by_id("draft_docs_reviewed").passed);
    assert_eq!(by_id("draft_docs_reviewed").blocker_count, 1);
    assert!(!by_id("draft_docs_reviewed").hard_gate);

    // Even with force=true, hard gate failure blocks closing!
    let err_hard = close_accounting_period(
        &conn,
        "b1",
        "2026-10-31",
        true,
        "owner_josh",
        "dev_a",
        "2026-11-01T09:00:00Z",
    )
    .unwrap_err();
    assert_eq!(err_hard.code, "PERIOD_CLOSE_BLOCKED");

    // Resolve the October pending proposal -> hard gates pass, but 3 warnings remain.
    resolve_proposal(
        &conn,
        "b1",
        &oct_prop_id,
        &CallerOrigin::InAppOwner {
            actor_id: "josh".to_string(),
        },
        ProposalDecision::Reject {
            reason: "Duplicate".to_string(),
        },
        "dev_a",
        "2026-11-01T09:05:00Z",
    )
    .unwrap();

    // Corrupt an account balance to verify trial_balance_balanced hard gate catches it!
    conn.execute("UPDATE accounts SET balance_cents = balance_cents + 1 WHERE code = '1000' AND book_id = 'b1'", &[]).unwrap();
    let corrupt_chk = evaluate_month_end_checklist(&conn, "b1", "2026-10-31").unwrap();
    assert!(!corrupt_chk.hard_gate_passed);
    assert!(
        !corrupt_chk
            .checks
            .iter()
            .find(|c| c.check_id == "trial_balance_balanced")
            .unwrap()
            .passed
    );
    let err_bal = close_accounting_period(
        &conn,
        "b1",
        "2026-10-31",
        true,
        "owner_josh",
        "dev_a",
        "2026-11-01T09:06:00Z",
    )
    .unwrap_err();
    assert_eq!(err_bal.code, "PERIOD_CLOSE_BLOCKED");

    // Repair invariants so hard gates pass again
    verify_and_repair_book_invariants(&conn, "b1", true).unwrap();

    let warn_chk = evaluate_month_end_checklist(&conn, "b1", "2026-10-31").unwrap();
    assert!(warn_chk.hard_gate_passed);
    assert!(warn_chk.can_force_close);
    assert!(!warn_chk.ready_to_close);
    assert_eq!(warn_chk.warning_count, 3);

    // force=false rejects when warnings remain
    let err_warn = close_accounting_period(
        &conn,
        "b1",
        "2026-10-31",
        false,
        "owner_josh",
        "dev_a",
        "2026-11-01T09:10:00Z",
    )
    .unwrap_err();
    assert_eq!(err_warn.code, "PERIOD_CLOSE_WARNINGS");

    // Clear all 3 warnings (dismiss dup + missing receipt, issue draft invoice)
    dismiss_audit_alert(
        &conn,
        "b1",
        "dup:2026-10-12:4500",
        "Two separate trips",
        "dev_a",
        "2026-11-01T09:11:00Z",
    )
    .unwrap();
    dismiss_audit_alert(
        &conn,
        "b1",
        "missing_receipt:tx_no_rcpt",
        "Vendor emailed PDF later",
        "dev_a",
        "2026-11-01T09:12:00Z",
    )
    .unwrap();
    transition_module_doc_status(
        &conn,
        "b1",
        "inv_oct_1",
        "issued",
        None,
        "dev_a",
        "2026-11-01T09:13:00Z",
        true,
    )
    .unwrap();

    let clean_chk = evaluate_month_end_checklist(&conn, "b1", "2026-10-31").unwrap();
    assert!(clean_chk.ready_to_close);
    assert!(clean_chk.hard_gate_passed);
    assert_eq!(clean_chk.warning_count, 0);

    // Now force=false succeeds!
    let closed = close_accounting_period(
        &conn,
        "b1",
        "2026-10-31",
        false,
        "owner_josh",
        "dev_a",
        "2026-11-01T09:15:00Z",
    )
    .unwrap();
    assert_eq!(closed.lock_date, "2026-10-31");
    assert!(!closed.force);
    assert_eq!(get_period_lock_date(&conn, "b1").unwrap(), Some("2026-10-31".to_string()));

    // Verify force=true on a separate book with unreviewed warning succeeds
    let conn2 = setup_book("b2");
    post_expense(&conn2, "b2", "tx_big", "2026-10-10", 20_000, "No receipt", None);
    let forced = close_accounting_period(
        &conn2,
        "b2",
        "2026-10-31",
        true,
        "owner_josh",
        "dev_a",
        "2026-11-01T10:00:00Z",
    )
    .unwrap();
    assert!(forced.force);
    assert_eq!(forced.lock_date, "2026-10-31");
}

#[test]
fn period_lock_blocks_october_writes_allows_november_and_bilingual_error() {
    let conn = setup_book("b1");

    // Seed October records before locking
    post_expense(&conn, "b1", "tx_oct_posted", "2026-10-15", 11_300, "Supplies", Some("drv_s"));
    upsert_draft_invoice(&conn, "b1", "inv_oct_draft", "2026-10-20", 25_000);
    // (Note: inv_oct_draft will trigger a warning, so we force-close after hard gates pass)
    let closed = close_accounting_period(
        &conn,
        "b1",
        "2026-10-31",
        true,
        "owner_josh",
        "dev_a",
        "2026-11-01T09:00:00Z",
    )
    .unwrap();
    assert_eq!(closed.lock_date, "2026-10-31");

    // 1. New journal entry on 2026-10-15 or boundary 2026-10-31 -> PERIOD_LOCKED
    for blocked_date in ["2026-10-15", "2026-10-31"] {
        let je = build_expense_journal_input(
            &conn,
            "tx_oct_new",
            "b1",
            blocked_date,
            5_000,
            true,
            None,
            "8810",
            "1000",
            None,
            "Blocked Oct expense",
            None,
            None,
            "{}".to_string(),
        )
        .unwrap();
        let err = post_journal_entry(&conn, &je, "dev_a", "2026-11-02T00:00:00Z", true).unwrap_err();
        assert_eq!(err.code, "PERIOD_LOCKED");
        assert_eq!(err.suggested_tool.as_deref(), Some("propose_expense"));
        let (zh_msg, zh_hint) = err.localized_message("zh-CN");
        assert!(zh_msg.contains("该会计期间已关账锁定，不可直接修改历史记录，请在开放账期录入调整分录或由老板先解封账期"));
        assert!(zh_hint.is_some());
    }

    // 2. Void existing October transaction -> PERIOD_LOCKED
    let err_void = void_journal_entry(&conn, "b1", "tx_oct_posted", "dev_a", "2026-11-02T00:00:00Z", true)
        .unwrap_err();
    assert_eq!(err_void.code, "PERIOD_LOCKED");

    // 3. Upsert new module doc in October -> PERIOD_LOCKED
    let err_doc_new = upsert_module_doc(
        &conn,
        &UpsertModuleDocInput {
            id: "inv_oct_blocked".to_string(),
            book_id: "b1".to_string(),
            module_id: "mod-invoicing".to_string(),
            doc_type: "invoice".to_string(),
            doc_number: "INV-999".to_string(),
            doc_date: "2026-10-28".to_string(),
            due_date: Some("2026-11-28".to_string()),
            contact_id: None,
            subtotal_cents: 10_000,
            tax_cents: 0,
            total_cents: 10_000,
            currency: "CAD".to_string(),
            summary: "Blocked".to_string(),
            drive_file_id: None,
            payload: json!({}),
            require_enabled_module: false,
        },
        "dev_a",
        "2026-11-02T00:00:00Z",
        true,
    )
    .unwrap_err();
    assert_eq!(err_doc_new.code, "PERIOD_LOCKED");

    // 4. Attempting to edit/move an existing October draft doc into November -> PERIOD_LOCKED
    let err_doc_move = upsert_module_doc(
        &conn,
        &UpsertModuleDocInput {
            id: "inv_oct_draft".to_string(),
            book_id: "b1".to_string(),
            module_id: "mod-invoicing".to_string(),
            doc_type: "invoice".to_string(),
            doc_number: "INV-oct".to_string(),
            doc_date: "2026-11-05".to_string(),
            due_date: Some("2026-11-05".to_string()),
            contact_id: None,
            subtotal_cents: 25_000,
            tax_cents: 0,
            total_cents: 25_000,
            currency: "CAD".to_string(),
            summary: "Try move".to_string(),
            drive_file_id: None,
            payload: json!({}),
            require_enabled_module: false,
        },
        "dev_a",
        "2026-11-02T00:00:00Z",
        true,
    )
    .unwrap_err();
    assert_eq!(err_doc_move.code, "PERIOD_LOCKED");

    // 5. Transition status of October doc -> PERIOD_LOCKED
    let err_trans = transition_module_doc_status(
        &conn,
        "b1",
        "inv_oct_draft",
        "issued",
        None,
        "dev_a",
        "2026-11-02T00:00:00Z",
        true,
    )
    .unwrap_err();
    assert_eq!(err_trans.code, "PERIOD_LOCKED");

    // 6. Delete October draft doc -> PERIOD_LOCKED
    let err_del = delete_draft_module_doc(
        &conn,
        "b1",
        "inv_oct_draft",
        "dev_a",
        "2026-11-02T00:00:00Z",
        true,
    )
    .unwrap_err();
    assert_eq!(err_del.code, "PERIOD_LOCKED");

    // 7. November writes succeed normally!
    post_expense(&conn, "b1", "tx_nov_ok", "2026-11-01", 6_780, "Nov internet", Some("drv_nov"));
    upsert_draft_invoice(&conn, "b1", "inv_nov_ok", "2026-11-03", 40_000);
    let issued_nov = transition_module_doc_status(
        &conn,
        "b1",
        "inv_nov_ok",
        "issued",
        None,
        "dev_a",
        "2026-11-03T10:00:00Z",
        true,
    )
    .unwrap();
    assert_eq!(issued_nov.status, "issued");

    // Verify bilingual error contract compiles cleanly for CoreError
    let _ = CoreError::new("PERIOD_LOCKED", "locked");
}

#[test]
fn adjusting_entry_reverses_locked_tx_without_mutating_history_and_cancels_balances() {
    let conn = setup_book("b1");
    let before = snapshot_account_balances(&conn, "b1").unwrap();

    // Post a $113.00 CA-ON tax-inclusive expense in October:
    // 8810 Office Expense +10000, 1200 GST/HST ITC +1300, 1000 Bank -11300
    post_expense(
        &conn,
        "b1",
        "tx_oct_err",
        "2026-10-15",
        11_300,
        "Wrong category purchase",
        Some("drv_oct"),
    );

    let bal_by_code = |snap: &std::collections::HashMap<String, (String, String, i64)>, code: &str| {
        snap.values()
            .find(|(c, _, _)| c == code)
            .map(|(_, _, b)| *b)
            .unwrap()
    };

    let after_oct = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bal_by_code(&after_oct, "1000"), bal_by_code(&before, "1000") - 11_300);
    assert_eq!(bal_by_code(&after_oct, "8810"), bal_by_code(&before, "8810") + 10_000);
    assert_eq!(bal_by_code(&after_oct, "1200"), bal_by_code(&before, "1200") + 1_300);

    // Lock October
    close_accounting_period(
        &conn,
        "b1",
        "2026-10-31",
        false,
        "owner_josh",
        "dev_a",
        "2026-11-01T00:00:00Z",
    )
    .unwrap();

    // Adjusting entry inside locked October must be rejected!
    let err_oct_adj = post_adjusting_entry(
        &conn,
        "b1",
        "tx_oct_err",
        "2026-10-31",
        "Cannot backdate into locked Oct",
        "dev_a",
        "2026-11-02T00:00:00Z",
    )
    .unwrap_err();
    assert_eq!(err_oct_adj.code, "PERIOD_LOCKED");

    // Adjusting entry in open November reverses tx_oct_err cleanly
    let adj = post_adjusting_entry(
        &conn,
        "b1",
        "tx_oct_err",
        "2026-11-02",
        "Reverse wrong Oct expense in Nov",
        "dev_a",
        "2026-11-02T10:00:00Z",
    )
    .unwrap();
    assert_eq!(adj.original_transaction_id, "tx_oct_err");
    assert_eq!(adj.original_date, "2026-10-15");
    assert_eq!(adj.adjusting_date, "2026-11-02");
    assert_eq!(adj.adjusting_transaction.entry_kind, "adjusting");
    assert_eq!(adj.adjusting_transaction.total_cents, 11_300);
    assert_eq!(adj.adjusting_transaction.tax_cents, -1_300);

    // Historical October transaction remains completely untouched!
    let orig_rows = conn
        .query_json_rows(
            "SELECT status, date, total_cents FROM transactions WHERE id = 'tx_oct_err'",
            &[],
        )
        .unwrap();
    assert_eq!(orig_rows[0]["status"], "posted");
    assert_eq!(orig_rows[0]["date"], "2026-10-15");
    assert_eq!(orig_rows[0]["total_cents"], 11_300);

    // Account balances across 1000, 8810, 1200 are restored to exact pre-expense cents!
    let after_adj = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(after_adj, before);

    // Book invariants remain 100% balanced
    let inv = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(inv.ok);

    // Prevent accidental double-reversal of the same posted transaction
    let err_dup_adj = post_adjusting_entry(
        &conn,
        "b1",
        "tx_oct_err",
        "2026-11-03",
        "Second reversal attempt",
        "dev_a",
        "2026-11-03T10:00:00Z",
    )
    .unwrap_err();
    assert_eq!(err_dup_adj.code, "INVALID_INPUT");

    // Re-post corrected entry in November (e.g. a custom balanced journal entry)
    let corrected = JournalEntryInput {
        id: "tx_nov_reclass".to_string(),
        book_id: "b1".to_string(),
        entry_kind: "journal".to_string(),
        date: "2026-11-02".to_string(),
        status: "posted".to_string(),
        memo: "Reclassified equipment".to_string(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: Some("drv_oct".to_string()),
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 0,
        lines: vec![
            JournalLineInput {
                id: None,
                account: "8811".to_string(),
                debit_cents: 11_300,
                credit_cents: 0,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Software".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1000".to_string(),
                debit_cents: 0,
                credit_cents: 11_300,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Bank".to_string(),
            },
        ],
    };
    post_journal_entry(&conn, &corrected, "dev_a", "2026-11-02T10:05:00Z", true).unwrap();
    let final_bal = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bal_by_code(&final_bal, "8811"), bal_by_code(&before, "8811") + 11_300);
    assert_eq!(bal_by_code(&final_bal, "1000"), bal_by_code(&before, "1000") - 11_300);
    assert_eq!(bal_by_code(&final_bal, "8810"), bal_by_code(&before, "8810"));
}

#[test]
fn reopen_audit_trail_oplog_sync_and_rpc_end_to_end() {
    let (dir, db_a) = temp_db_path("rpc-sync");
    let dev_b = DbConn::open(":memory:").unwrap();
    bootstrap_database(&dev_b).unwrap();

    // Bootstrap book on dev_a via RPC with zh-CN locale
    let created = rpc_call(
        &db_a,
        "book.create",
        json!({
            "bookId": "b1",
            "name": "Sync Close Co",
            "country": "CA",
            "region": "ON",
            "currency": "CAD",
            "taxRegistered": true,
            "openingBankCents": 500_000,
            "now": "2026-10-01T00:00:00Z"
        }),
    );
    assert_eq!(created["ok"], true);
    let upd_locale = rpc_call(
        &db_a,
        "book.update",
        json!({ "bookId": "b1", "locale": "zh-CN", "now": "2026-10-01T00:01:00Z" }),
    );
    assert_eq!(upd_locale["ok"], true);

    // Post an October expense via RPC
    let posted_oct = rpc_call(
        &db_a,
        "ledger.postJournal",
        json!({
            "entry": {
                "id": "tx_oct_1",
                "bookId": "b1",
                "entryKind": "expense",
                "date": "2026-10-10",
                "memo": "Oct rent",
                "lines": [
                    { "account": "8810", "debitCents": 5_000, "creditCents": 0 },
                    { "account": "1000", "debitCents": 0, "creditCents": 5_000 }
                ]
            },
            "deviceId": "dev_a",
            "now": "2026-10-10T10:00:00Z"
        }),
    );
    assert_eq!(posted_oct["ok"], true);

    // Initial snapshot sync to dev_b
    let snap_res = rpc_call(&db_a, "sync.exportSnapshot", json!({ "bookId": "b1" }));
    assert_eq!(snap_res["ok"], true);
    let snap: obb_core::oplog_sync::BookSnapshot =
        serde_json::from_value(snap_res["data"].clone()).unwrap();
    apply_pulled_sync_batch(&dev_b, "b1", Some(&snap), &[], 1, "2026-10-15T00:00:00Z").unwrap();

    // Mark pre-close ops on dev_a as pushed so we verify the close OpLog delta cleanly
    let prep = rpc_call(&db_a, "sync.preparePush", json!({ "bookId": "b1" }));
    let acked: Vec<Value> = prep["data"]["ops"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, op)| json!({ "opId": op["opId"], "seq": (i + 2) as i64 }))
        .collect();
    let ack_res = rpc_call(&db_a, "sync.markPushed", json!({ "acked": acked }));
    assert_eq!(ack_res["ok"], true);

    // 1. RPC period.checklist
    let chk_res = rpc_call(
        &db_a,
        "period.checklist",
        json!({ "bookId": "b1", "periodEndDate": "2026-10-31" }),
    );
    assert_eq!(chk_res["ok"], true);
    assert_eq!(chk_res["data"]["readyToClose"], true);
    assert_eq!(chk_res["data"]["checks"].as_array().unwrap().len(), 5);

    // 2. RPC period.close
    let close_res = rpc_call(
        &db_a,
        "period.close",
        json!({
            "bookId": "b1",
            "lockDate": "2026-10-31",
            "force": false,
            "closedBy": "boss_josh",
            "deviceId": "dev_a",
            "now": "2026-11-01T08:00:00Z"
        }),
    );
    assert_eq!(close_res["ok"], true);
    assert_eq!(close_res["data"]["lockDate"], "2026-10-31");
    assert_eq!(close_res["data"]["historyCount"], 1);

    // 3. RPC write in locked October returns localized Chinese PERIOD_LOCKED error!
    let blocked_rpc = rpc_call(
        &db_a,
        "ledger.postJournal",
        json!({
            "entry": {
                "id": "tx_oct_blocked_rpc",
                "bookId": "b1",
                "date": "2026-10-22",
                "lines": [
                    { "account": "8810", "debitCents": 1_000, "creditCents": 0 },
                    { "account": "1000", "debitCents": 0, "creditCents": 1_000 }
                ]
            }
        }),
    );
    assert_eq!(blocked_rpc["ok"], false);
    assert_eq!(blocked_rpc["errorDetail"]["code"], "PERIOD_LOCKED");
    assert_eq!(blocked_rpc["errorDetail"]["suggestedTool"], "propose_expense");
    assert!(blocked_rpc["error"]
        .as_str()
        .unwrap()
        .contains("该会计期间已关账锁定，不可直接修改历史记录，请在开放账期录入调整分录或由老板先解封账期"));

    // 4. RPC period.adjustEntry generates November reversal
    let adj_rpc = rpc_call(
        &db_a,
        "period.adjustEntry",
        json!({
            "bookId": "b1",
            "originalTxId": "tx_oct_1",
            "adjustingDate": "2026-11-02",
            "memo": "Reverse Oct rent via RPC",
            "deviceId": "dev_a",
            "now": "2026-11-02T09:00:00Z"
        }),
    );
    assert_eq!(adj_rpc["ok"], true);
    assert_eq!(adj_rpc["data"]["adjustingTransaction"]["entryKind"], "adjusting");
    assert_eq!(adj_rpc["data"]["adjustingTransaction"]["totalCents"], 5_000);

    // 5. Sync close + adjusting entry OpLog delta to dev_b -> dev_b enforces lock!
    let delta_1 = rpc_call(&db_a, "sync.preparePush", json!({ "bookId": "b1" }));
    let ops_1: Vec<obb_core::oplog_sync::OpEnvelope> =
        serde_json::from_value(delta_1["data"]["ops"].clone()).unwrap();
    assert!(ops_1.iter().any(|o| o.entity_type == "book"));
    assert!(ops_1.iter().any(|o| o.entity_type == "transaction"));
    apply_pulled_sync_batch(&dev_b, "b1", None, &ops_1, 100, "2026-11-02T09:05:00Z").unwrap();

    assert_eq!(
        get_period_lock_date(&dev_b, "b1").unwrap(),
        Some("2026-10-31".to_string())
    );
    let dev_b_blocked = build_expense_journal_input(
        &dev_b,
        "tx_b_blocked",
        "b1",
        "2026-10-25",
        2_000,
        true,
        None,
        "8810",
        "1000",
        None,
        "Blocked on dev_b",
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    let err_b = post_journal_entry(&dev_b, &dev_b_blocked, "dev_b", "2026-11-02T09:10:00Z", true)
        .unwrap_err();
    assert_eq!(err_b.code, "PERIOD_LOCKED");

    // Mark delta_1 pushed on dev_a
    let acked_1: Vec<Value> = delta_1["data"]["ops"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, op)| json!({ "opId": op["opId"], "seq": (i + 100) as i64 }))
        .collect();
    rpc_call(&db_a, "sync.markPushed", json!({ "acked": acked_1 }));

    // 6. Owner reopens October back to 2026-09-30 via RPC period.reopen
    let reopen_missing_reason = rpc_call(
        &db_a,
        "period.reopen",
        json!({ "bookId": "b1", "newLockDate": "2026-09-30", "reason": "" }),
    );
    assert_eq!(reopen_missing_reason["ok"], false);
    assert_eq!(reopen_missing_reason["errorDetail"]["code"], "INVALID_INPUT");

    let reopen_res = rpc_call(
        &db_a,
        "period.reopen",
        json!({
            "bookId": "b1",
            "newLockDate": "2026-09-30",
            "reason": "CPA requested Oct reclassification",
            "reopenedBy": "boss_josh",
            "deviceId": "dev_a",
            "now": "2026-11-03T11:00:00Z"
        }),
    );
    assert_eq!(reopen_res["ok"], true);
    assert_eq!(reopen_res["data"]["previousLockDate"], "2026-10-31");
    assert_eq!(reopen_res["data"]["newLockDate"], "2026-09-30");
    assert_eq!(reopen_res["data"]["historyCount"], 2);

    // Sync reopen OpLog to dev_b
    let delta_2 = rpc_call(&db_a, "sync.preparePush", json!({ "bookId": "b1" }));
    let ops_2: Vec<obb_core::oplog_sync::OpEnvelope> =
        serde_json::from_value(delta_2["data"]["ops"].clone()).unwrap();
    assert!(ops_2.iter().any(|o| o.entity_type == "book"));
    apply_pulled_sync_batch(&dev_b, "b1", None, &ops_2, 200, "2026-11-03T11:05:00Z").unwrap();

    // Verify dev_b sees updated lockDate = 2026-09-30 and full 2-entry audit history!
    assert_eq!(
        get_period_lock_date(&dev_b, "b1").unwrap(),
        Some("2026-09-30".to_string())
    );
    let hist = list_period_close_history(&dev_b, "b1").unwrap();
    assert_eq!(hist.len(), 2);
    assert_eq!(hist[0]["action"], "close");
    assert_eq!(hist[0]["lockDate"], "2026-10-31");
    assert_eq!(hist[1]["action"], "reopen");
    assert_eq!(hist[1]["previousLockDate"], "2026-10-31");
    assert_eq!(hist[1]["newLockDate"], "2026-09-30");
    assert_eq!(hist[1]["reason"], "CPA requested Oct reclassification");
    assert_eq!(hist[1]["actor"], "boss_josh");

    // October is now writable on dev_b, while September remains locked!
    let dev_b_sep = build_expense_journal_input(
        &dev_b,
        "tx_sep_blocked",
        "b1",
        "2026-09-30",
        1_000,
        true,
        None,
        "8810",
        "1000",
        None,
        "Sep blocked",
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    assert_eq!(
        post_journal_entry(&dev_b, &dev_b_sep, "dev_b", "2026-11-03T11:10:00Z", true)
            .unwrap_err()
            .code,
        "PERIOD_LOCKED"
    );
    let dev_b_oct = build_expense_journal_input(
        &dev_b,
        "tx_oct_reopened_ok",
        "b1",
        "2026-10-25",
        1_000,
        true,
        None,
        "8810",
        "1000",
        None,
        "Oct allowed after reopen",
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(&dev_b, &dev_b_oct, "dev_b", "2026-11-03T11:15:00Z", true).unwrap();

    // Full unlock (new_lock_date = None) clears lockDate and appends 3rd audit record
    let unlock = reopen_accounting_period(
        &dev_b,
        "b1",
        None,
        "Full audit unlock",
        "boss_josh",
        "dev_b",
        "2026-11-04T09:00:00Z",
    )
    .unwrap();
    assert_eq!(unlock.new_lock_date, None);
    assert_eq!(unlock.history_count, 3);
    assert_eq!(get_period_lock_date(&dev_b, "b1").unwrap(), None);

    // Unused imports guard check for OpLog helpers
    let _ = mark_ops_pushed;
    let _ = pending_push_ops;
    let _ = export_book_snapshot;
    let _ = std::fs::remove_dir_all(&dir);
}
