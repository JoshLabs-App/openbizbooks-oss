use obb_core::ai_proposals::{
    list_proposals, resolve_proposal, stage_ai_proposal, CallerOrigin, ProposalDecision,
    StageProposalRequest,
};
use obb_core::cfo_probes::evaluate_cfo_probes;
use obb_core::drive_files::{
    lookup_google_drive_file_id, plan_google_drive_sync, record_google_drive_file_id,
};
use obb_core::ffi::{obb_wasm_dealloc, obb_wasm_invoke, obb_wasm_set_clock_ms};
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, match_merchant_rule, post_journal_entry,
    snapshot_account_balances, upsert_merchant_rule, verify_and_repair_book_invariants,
    JournalEntryInput, JournalLineInput,
};
use obb_core::module_docs::{
    delete_draft_module_doc, get_module_doc, record_module_doc_payment,
    transition_module_doc_status, upsert_module_doc, UpsertModuleDocInput,
};
use obb_core::module_registry::{
    install_or_update_module, is_module_enabled, list_modules, set_module_enabled,
    uninstall_module, ModuleCapsuleSpec,
};
use obb_core::oplog_sync::{
    apply_pulled_sync_batch, export_book_snapshot, mark_ops_pushed, pending_push_ops,
};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::taxpack::sha256_hex;
use serde_json::{json, Value};

fn sample_core_capsule() -> ModuleCapsuleSpec {
    ModuleCapsuleSpec {
        id: "core-ledger".to_string(),
        name: "Core Ledger".to_string(),
        kind: "core".to_string(),
        version: "0.1.0".to_string(),
        enabled: true,
        content_sha256: String::new(),
        package_sha256: String::new(),
        dependencies: vec![],
        manifest: json!({ "id": "core-ledger" }),
        posting_rules: json!({}),
        tools: json!([
            { "name": "get_system_manifest", "tier": 0 }
        ]),
        probes: json!([]),
        views: json!({}),
    }
}

fn sample_invoicing_capsule(raw_bytes: &[u8]) -> ModuleCapsuleSpec {
    ModuleCapsuleSpec {
        id: "mod-invoicing".to_string(),
        name: "Invoicing Capsule".to_string(),
        kind: "feature".to_string(),
        version: "0.1.0".to_string(),
        enabled: true,
        content_sha256: sha256_hex(raw_bytes),
        package_sha256: sha256_hex(raw_bytes),
        dependencies: vec!["core-ledger".to_string()],
        manifest: json!({ "id": "mod-invoicing", "docTypes": ["invoice"] }),
        posting_rules: json!({ "invoice": { "debit": "1100", "credit": ["4000", "2200"] } }),
        tools: json!([
            { "name": "propose_invoice", "tier": 1 }
        ]),
        probes: json!([
            { "id": "overdue_invoices", "moduleId": "mod-invoicing" }
        ]),
        views: json!({ "card": "invoice_v1" }),
    }
}

#[test]
fn double_entry_balance_enforcement_and_invariant_reconciliation() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        "b1",
        "Acme Studio",
        "CA",
        "ON",
        "CAD",
        true,
        100_000, // $1,000.00
        "2026-11-21T00:00:00Z",
    )
    .unwrap();

    // Out-of-balance by 1 cent must be rejected cleanly
    let bad = JournalEntryInput {
        id: "tx_bad".to_string(),
        book_id: "b1".to_string(),
        entry_kind: "expense".to_string(),
        date: "2026-11-21".to_string(),
        status: "posted".to_string(),
        memo: "Bad entry".to_string(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 1300,
        lines: vec![
            JournalLineInput {
                id: None,
                account: "8810".to_string(),
                debit_cents: 10_000,
                credit_cents: 0,
                tax_code: "TAX".to_string(),
                tax_rate_bps: 1300,
                report_line_at_entry: "8810".to_string(),
                contact_id: None,
                description: "Paper".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1200".to_string(),
                debit_cents: 1_300,
                credit_cents: 0,
                tax_code: "ITC".to_string(),
                tax_rate_bps: 1300,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "ITC".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1000".to_string(),
                debit_cents: 0,
                credit_cents: 11_299, // off by 1 cent
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Cash".to_string(),
            },
        ],
    };
    let err = post_journal_entry(&conn, &bad, "dev1", "2026-11-21T00:01:00Z", true).unwrap_err();
    assert_eq!(err.code, "UNBALANCED_JOURNAL_ENTRY");

    // Balanced entry: $100 expense + $13 ITC = $113 paid from bank
    let mut good = bad;
    good.id = "tx_good".to_string();
    good.lines[2].credit_cents = 11_300;
    let posted = post_journal_entry(&conn, &good, "dev1", "2026-11-21T00:02:00Z", true).unwrap();
    assert_eq!(posted.total_cents, 11_300);

    let bals = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bals["b1:1000"].2, 88_700); // $887.00
    assert_eq!(bals["b1:8810"].2, 10_000); // $100.00
    assert_eq!(bals["b1:1200"].2, 1_300); // $13.00

    let rep = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(rep.ok, "unexpected violations: {:?}", rep.violations);
}

#[test]
fn module_docs_immutability_locks_and_status_transitions() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        "b1",
        "Acme Studio",
        "CA",
        "ON",
        "CAD",
        true,
        50_000,
        "2026-11-21T00:00:00Z",
    )
    .unwrap();

    let raw_mod = b"mod-invoicing-bundle-v0.1.0";
    install_or_update_module(
        &conn,
        "b1",
        &sample_core_capsule(),
        None,
        "dev1",
        "2026-11-21T00:00:00Z",
        true,
    )
    .unwrap();

    // Creating an invoice doc before `mod-invoicing` is installed must fail with MODULE_NOT_ENABLED
    let inv_draft = UpsertModuleDocInput {
        id: "inv_001".to_string(),
        book_id: "b1".to_string(),
        module_id: "mod-invoicing".to_string(),
        doc_type: "invoice".to_string(),
        doc_number: "INV-001".to_string(),
        doc_date: "2026-10-01".to_string(),
        due_date: Some("2026-10-31".to_string()),
        contact_id: Some("cust_1".to_string()),
        subtotal_cents: 100_000,
        tax_cents: 13_000,
        total_cents: 113_000,
        currency: "CAD".to_string(),
        summary: "Website redesign".to_string(),
        drive_file_id: None,
        payload: json!({ "lines": [{ "desc": "Design", "cents": 100000 }] }),
        require_enabled_module: true,
    };
    let mod_err = upsert_module_doc(&conn, &inv_draft, "dev1", "2026-11-21T00:01:00Z", true).unwrap_err();
    assert_eq!(mod_err.code, "MODULE_NOT_ENABLED");

    // Install mod-invoicing and create draft
    install_or_update_module(
        &conn,
        "b1",
        &sample_invoicing_capsule(raw_mod),
        Some(raw_mod),
        "dev1",
        "2026-11-21T00:02:00Z",
        true,
    )
    .unwrap();
    let draft = upsert_module_doc(&conn, &inv_draft, "dev1", "2026-11-21T00:03:00Z", true).unwrap();
    assert_eq!(draft.status, "draft");
    assert!(!draft.is_locked);
    assert!(draft.allowed_actions.contains(&"issue".to_string()));
    assert_eq!(draft.locked_reason, None);

    // Issue invoice -> locks document & posts AR/Revenue/Tax journal entry
    let issued = transition_module_doc_status(
        &conn,
        "b1",
        "inv_001",
        "issued",
        None,
        "dev1",
        "2026-11-21T00:04:00Z",
        true,
    )
    .unwrap();
    assert_eq!(issued.status, "issued");
    assert!(issued.is_locked);
    assert_eq!(issued.issued_version, 1);
    assert!(issued.posted_transaction_id.is_some());
    assert!(issued.allowed_actions.contains(&"record_payment".to_string()));
    assert!(issued.locked_reason.is_some());

    let bals_after_issue = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bals_after_issue["b1:1100"].2, 113_000); // AR +$1,130.00
    assert_eq!(bals_after_issue["b1:4000"].2, 100_000); // Revenue +$1,000.00
    assert_eq!(bals_after_issue["b1:2200"].2, 13_000); // Sales Tax Payable +$130.00

    // Direct SQLite UPDATE or DELETE on locked module doc MUST be blocked by SQLite trigger!
    let direct_upd = conn
        .execute(
            "UPDATE jm_module_docs SET total_cents = 999999 WHERE id = 'inv_001'",
            &[],
        )
        .unwrap_err();
    assert_eq!(direct_upd.code, "ISSUED_DOCUMENT_LOCKED");
    assert_eq!(
        direct_upd.suggested_tool.as_deref(),
        Some("propose_document_transition")
    );

    let direct_del = delete_draft_module_doc(
        &conn,
        "b1",
        "inv_001",
        "dev1",
        "2026-11-21T00:05:00Z",
        true,
    )
    .unwrap_err();
    assert_eq!(direct_del.code, "ISSUED_DOCUMENT_LOCKED");

    // Partial + full payment settlement
    let (partial_doc, _) = record_module_doc_payment(
        &conn,
        "b1",
        "inv_001",
        "tx_pay_1",
        50_000,
        "1000",
        "1100",
        "2026-11-21",
        None,
        "dev1",
        "2026-11-21T00:06:00Z",
        true,
    )
    .unwrap();
    assert_eq!(partial_doc.status, "partial");
    assert_eq!(partial_doc.paid_cents, 50_000);

    let bals_after_pay1 = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bals_after_pay1["b1:1000"].2, 100_000); // 50k + 50k
    assert_eq!(bals_after_pay1["b1:1100"].2, 63_000); // 113k - 50k

    // Revert to draft reverses posted invoice & payment entries and unlocks editing
    let reverted = transition_module_doc_status(
        &conn,
        "b1",
        "inv_001",
        "draft",
        None,
        "dev1",
        "2026-11-21T00:07:00Z",
        true,
    )
    .unwrap();
    assert_eq!(reverted.status, "draft");
    assert!(!reverted.is_locked);
    assert_eq!(reverted.paid_cents, 0);
    assert_eq!(reverted.posted_transaction_id, None);

    let bals_after_revert = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bals_after_revert["b1:1000"].2, 50_000);
    assert_eq!(bals_after_revert["b1:1100"].2, 0);
    assert_eq!(bals_after_revert["b1:4000"].2, 0);

    // Now editing draft succeeds cleanly!
    let mut edited = inv_draft;
    edited.summary = "Website redesign revised".to_string();
    let saved = upsert_module_doc(&conn, &edited, "dev1", "2026-11-21T00:08:00Z", true).unwrap();
    assert_eq!(saved.summary, "Website redesign revised");
}

#[test]
fn module_registry_sha256_deps_probes_and_ledger_preservation() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        "b1",
        "Maple Trades",
        "CA",
        "ON",
        "CAD",
        true,
        10_000,
        "2026-11-21T00:00:00Z",
    )
    .unwrap();

    // Missing dependency (`core-ledger` not installed yet)
    let raw_mod = b"invoicing-v1";
    let cap_inv = sample_invoicing_capsule(raw_mod);
    let dep_err = install_or_update_module(
        &conn,
        "b1",
        &cap_inv,
        Some(raw_mod),
        "dev1",
        "2026-11-21T00:00:00Z",
        true,
    )
    .unwrap_err();
    assert_eq!(dep_err.code, "MODULE_DEPENDENCY_ERROR");

    // Tampered SHA-256 must fail
    install_or_update_module(
        &conn,
        "b1",
        &sample_core_capsule(),
        None,
        "dev1",
        "2026-11-21T00:00:00Z",
        true,
    )
    .unwrap();
    let hash_err = install_or_update_module(
        &conn,
        "b1",
        &cap_inv,
        Some(b"tampered-bytes"),
        "dev1",
        "2026-11-21T00:00:00Z",
        true,
    )
    .unwrap_err();
    assert_eq!(hash_err.code, "HASH_MISMATCH");

    // Valid install succeeds
    install_or_update_module(
        &conn,
        "b1",
        &cap_inv,
        Some(raw_mod),
        "dev1",
        "2026-11-21T00:00:00Z",
        true,
    )
    .unwrap();

    // Create & issue an overdue invoice so `overdue_invoices` probe triggers
    let overdue_doc = UpsertModuleDocInput {
        id: "inv_overdue".to_string(),
        book_id: "b1".to_string(),
        module_id: "mod-invoicing".to_string(),
        doc_type: "invoice".to_string(),
        doc_number: "INV-900".to_string(),
        doc_date: "2026-09-01".to_string(),
        due_date: Some("2026-10-01".to_string()),
        contact_id: None,
        subtotal_cents: 20_000,
        tax_cents: 2_600,
        total_cents: 22_600,
        currency: "CAD".to_string(),
        summary: "Consulting".to_string(),
        drive_file_id: None,
        payload: json!({}),
        require_enabled_module: true,
    };
    upsert_module_doc(&conn, &overdue_doc, "dev1", "2026-11-21T00:01:00Z", true).unwrap();
    transition_module_doc_status(
        &conn,
        "b1",
        "inv_overdue",
        "issued",
        None,
        "dev1",
        "2026-11-21T00:02:00Z",
        true,
    )
    .unwrap();

    let alerts_enabled = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(
        alerts_enabled
            .iter()
            .any(|a| a.probe_id == "overdue_invoices" && a.amount_cents == 22_600),
        "expected overdue_invoices alert when mod-invoicing is enabled"
    );

    // Disable and then uninstall `mod-invoicing`:
    // 1. Overdue invoice probe disappears cleanly (zero noise when disabled)
    // 2. Posted general ledger balances (AR 22,600, Revenue 20,000, Tax 2,600) remain 100% intact!
    set_module_enabled(
        &conn,
        "b1",
        "mod-invoicing",
        false,
        "dev1",
        "2026-11-21T00:03:00Z",
        true,
    )
    .unwrap();
    assert!(!is_module_enabled(&conn, "b1", "mod-invoicing").unwrap());
    let alerts_disabled = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(
        !alerts_disabled.iter().any(|a| a.probe_id == "overdue_invoices"),
        "disabled module probes must be suppressed"
    );

    uninstall_module(
        &conn,
        "b1",
        "mod-invoicing",
        "dev1",
        "2026-11-21T00:04:00Z",
        true,
    )
    .unwrap();
    assert_eq!(list_modules(&conn, "b1", false).unwrap().len(), 1);

    let bals = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bals["b1:1100"].2, 22_600);
    assert_eq!(bals["b1:4000"].2, 20_000);
    assert_eq!(bals["b1:2200"].2, 2_600);
    let rep = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(rep.ok);
}

#[test]
fn ai_proposals_dry_run_isolation_mcp_guard_and_one_second_override() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        "b1",
        "North Contractor",
        "CA",
        "ON",
        "CAD",
        true,
        200_000, // $2,000.00
        "2026-11-21T00:00:00Z",
    )
    .unwrap();

    let req = StageProposalRequest {
        book_id: "b1".to_string(),
        idempotency_key: "receipt_staples_20261121".to_string(),
        tier: 1,
        tool_name: "propose_expense".to_string(),
        module_id: "core".to_string(),
        action_kind: "post_journal".to_string(),
        actor: "external_mcp:claude".to_string(),
        source_ref: "drive:gdrive_file_777".to_string(),
        reasoning: "Staples paper receipt matches Office Supplies (8810)".to_string(),
        confidence_bps: 9600,
        currency: "CAD".to_string(),
        subtotal_cents: 10_000,
        tax_cents: 1_300,
        total_cents: 11_300,
        color_role: "expense_red".to_string(),
        payload: json!({
            "entryKind": "expense",
            "date": "2026-11-21",
            "amountCents": 11300,
            "amountIsGross": true,
            "taxRate": 0.13,
            "expenseAccount": "8810",
            "paymentAccount": "1000",
            "memo": "Staples Printer Paper",
            "driveFileId": "gdrive_file_777"
        }),
    };

    // 1. Dry-run must compute exact account diffs while leaving zero rows in ai_proposals, transactions, or jm_oplog
    let dry = stage_ai_proposal(&conn, &req, true, "2026-11-21T01:00:00Z").unwrap();
    assert!(dry.dry_run);
    assert!(dry.proposal.is_none());
    let diffs = dry.diff["accountBalanceDiffs"].as_array().unwrap();
    assert_eq!(diffs.len(), 3); // 1000 (-11300), 1200 (+1300), 8810 (+10000)

    assert_eq!(list_proposals(&conn, "b1", None).unwrap().len(), 0);
    assert_eq!(pending_push_ops(&conn, Some("b1"), 100).unwrap().len(), 0);
    assert_eq!(snapshot_account_balances(&conn, "b1").unwrap()["b1:1000"].2, 200_000);

    // 2. Stage proposal -> writes only to ai_proposals; ZERO OpLog or ledger balance pollution!
    let staged = stage_ai_proposal(&conn, &req, false, "2026-11-21T01:01:00Z").unwrap();
    assert!(!staged.dry_run);
    assert!(!staged.deduplicated);
    let prop = staged.proposal.unwrap();
    assert_eq!(prop.status, "pending");

    // Re-staging same idempotency_key deduplicates cleanly
    let staged_dup = stage_ai_proposal(&conn, &req, false, "2026-11-21T01:01:05Z").unwrap();
    assert!(staged_dup.deduplicated);
    assert_eq!(list_proposals(&conn, "b1", None).unwrap().len(), 1);
    assert_eq!(pending_push_ops(&conn, Some("b1"), 100).unwrap().len(), 0);
    assert_eq!(snapshot_account_balances(&conn, "b1").unwrap()["b1:1000"].2, 200_000);

    // 3. External MCP caller is physically blocked from resolving proposals!
    let mcp_err = resolve_proposal(
        &conn,
        "b1",
        &prop.id,
        &CallerOrigin::ExternalMcp {
            client_id: "claude-desktop".to_string(),
        },
        ProposalDecision::Approve {
            override_payload: None,
        },
        "mcp",
        "2026-11-21T01:02:00Z",
    )
    .unwrap_err();
    assert_eq!(mcp_err.code, "MCP_CALLER_FORBIDDEN");

    // 4. In-app owner resolves with 1-second card override (changes amount to $226.00 & account to 8811)
    let res = resolve_proposal(
        &conn,
        "b1",
        &prop.id,
        &CallerOrigin::InAppOwner {
            actor_id: "owner_josh".to_string(),
        },
        ProposalDecision::Approve {
            override_payload: Some(json!({
                "amountCents": 22600,
                "expenseAccount": "8811"
            })),
        },
        "iphone_josh",
        "2026-11-21T01:03:00Z",
    )
    .unwrap();
    assert_eq!(res.proposal.status, "approved");
    assert_eq!(res.proposal.resolved_entity_type.as_deref(), Some("transaction"));
    assert!(res.proposal.resolved_op_id.is_some());

    // Ledger updated to overridden exact cents: 2000.00 - 226.00 = 1774.00, ITC = 26.00, 8811 = 200.00
    let bals = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bals["b1:1000"].2, 177_400);
    assert_eq!(bals["b1:1200"].2, 2_600);
    assert_eq!(bals["b1:8811"].2, 20_000);
    assert_eq!(bals["b1:8810"].2, 0);
    assert_eq!(pending_push_ops(&conn, Some("b1"), 100).unwrap().len(), 1);

    // 5. Re-approving an already resolved proposal is blocked (no double-posting!)
    let second_err = resolve_proposal(
        &conn,
        "b1",
        &prop.id,
        &CallerOrigin::InAppOwner {
            actor_id: "owner_josh".to_string(),
        },
        ProposalDecision::Approve {
            override_payload: None,
        },
        "iphone_josh",
        "2026-11-21T01:04:00Z",
    )
    .unwrap_err();
    assert_eq!(second_err.code, "PROPOSAL_ALREADY_RESOLVED");
}

#[test]
fn oplog_multi_device_idempotency_snapshot_drive_merchant_and_wasm_ffi() {
    let dev_a = DbConn::open_in_memory().unwrap();
    let dev_b = DbConn::open_in_memory().unwrap();
    bootstrap_database(&dev_a).unwrap();
    bootstrap_database(&dev_b).unwrap();

    create_book_with_defaults(
        &dev_a,
        "b1",
        "Sync Book",
        "CA",
        "ON",
        "CAD",
        true,
        100_000,
        "2026-11-21T00:00:00Z",
    )
    .unwrap();

    // Merchant rules + Google Drive file ID plan
    upsert_merchant_rule(
        &dev_a,
        "b1",
        "Tim Hortons",
        "8523",
        Some("2000"),
        "HST",
        true,
        "devA",
        "2026-11-21T00:01:00Z",
    )
    .unwrap();
    let matched = match_merchant_rule(&dev_a, "b1", "TIM HORTONS #1042 TORONTO").unwrap();
    assert_eq!(matched.unwrap().expense_account_id, "b1:8523");

    let p1 = plan_google_drive_sync(
        &dev_a,
        "rcpt_1.jpg",
        "Receipts",
        "sha_111",
        &["2026".into(), "Expense".into()],
        "2026-11-21_TimHortons_11.30.jpg",
    )
    .unwrap();
    assert_eq!(p1.action, "upload_new");
    record_google_drive_file_id(
        &dev_a,
        "rcpt_1.jpg",
        "Receipts",
        "sha_111",
        "gd_123",
        "2026/Expense",
        "2026-11-21_TimHortons_11.30.jpg",
        "2026-11-21T00:02:00Z",
    )
    .unwrap();
    let p2 = plan_google_drive_sync(
        &dev_a,
        "rcpt_1.jpg",
        "Receipts",
        "sha_111",
        &["2026".into(), "Expense".into()],
        "2026-11-21_TimHortons_12.00.jpg",
    )
    .unwrap();
    assert_eq!(p2.action, "patch_rename_or_move");
    assert_eq!(lookup_google_drive_file_id(&dev_a, "rcpt_1.jpg").unwrap().as_deref(), Some("gd_123"));

    // Stage a pending AI proposal on Device A (must NEVER appear in snapshot or OpLog!)
    let prop_req = StageProposalRequest {
        book_id: "b1".to_string(),
        idempotency_key: "local_only_prop".to_string(),
        tier: 1,
        tool_name: "propose_expense".to_string(),
        module_id: "core".to_string(),
        action_kind: "post_journal".to_string(),
        actor: "built_in_ai".to_string(),
        source_ref: "voice".to_string(),
        reasoning: "coffee".to_string(),
        confidence_bps: 9000,
        currency: "CAD".to_string(),
        subtotal_cents: 1_000,
        tax_cents: 130,
        total_cents: 1_130,
        color_role: "expense_red".to_string(),
        payload: json!({
            "entryKind": "expense",
            "date": "2026-11-21",
            "amountCents": 1130,
            "taxRate": 0.13,
            "expenseAccount": "8523",
            "paymentAccount": "1000",
            "memo": "Coffee"
        }),
    };
    stage_ai_proposal(&dev_a, &prop_req, false, "2026-11-21T00:03:00Z").unwrap();

    // Install module, create + issue doc, post & overwrite a transaction on Device A
    install_or_update_module(
        &dev_a,
        "b1",
        &sample_core_capsule(),
        None,
        "devA",
        "2026-11-21T00:04:00Z",
        true,
    )
    .unwrap();
    let doc_in = UpsertModuleDocInput {
        id: "doc_sync_1".to_string(),
        book_id: "b1".to_string(),
        module_id: "core-ledger".to_string(),
        doc_type: "mileage_claim".to_string(),
        doc_number: "ML-001".to_string(),
        doc_date: "2026-11-21".to_string(),
        due_date: None,
        contact_id: None,
        subtotal_cents: 5_000,
        tax_cents: 0,
        total_cents: 5_000,
        currency: "CAD".to_string(),
        summary: "Client site drive".to_string(),
        drive_file_id: None,
        payload: json!({ "km": 68.5 }),
        require_enabled_module: true,
    };
    upsert_module_doc(&dev_a, &doc_in, "devA", "2026-11-21T00:05:00Z", true).unwrap();
    transition_module_doc_status(
        &dev_a,
        "b1",
        "doc_sync_1",
        "issued",
        None,
        "devA",
        "2026-11-21T00:06:00Z",
        true,
    )
    .unwrap();

    // Snapshot restore from Device A -> Device B (ai_proposals must remain isolated & absent!)
    let snap = export_book_snapshot(&dev_a, "b1", 5).unwrap();
    assert!(!snap.tables.contains_key("ai_proposals"));
    apply_pulled_sync_batch(&dev_b, "b1", Some(&snap), &[], 5, "2026-11-21T00:07:00Z").unwrap();
    assert_eq!(list_proposals(&dev_b, "b1", None).unwrap().len(), 0);
    assert_eq!(snapshot_account_balances(&dev_b, "b1").unwrap()["b1:9281"].2, 5_000);
    assert!(get_module_doc(&dev_b, "b1", "doc_sync_1").unwrap().unwrap().is_locked);

    // Post + update transaction on Device A and sync incrementally to Device B twice
    let mut tx_in = JournalEntryInput {
        id: "tx_sync_1".to_string(),
        book_id: "b1".to_string(),
        entry_kind: "expense".to_string(),
        date: "2026-11-21".to_string(),
        status: "posted".to_string(),
        memo: "Initial".to_string(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 0,
        lines: vec![
            JournalLineInput {
                id: None,
                account: "8810".to_string(),
                debit_cents: 2_000,
                credit_cents: 0,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "First".to_string(),
            },
            JournalLineInput {
                id: None,
                account: "1000".to_string(),
                debit_cents: 0,
                credit_cents: 2_000,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: None,
                description: "Cash".to_string(),
            },
        ],
    };
    post_journal_entry(&dev_a, &tx_in, "devA", "2026-11-21T00:08:00Z", true).unwrap();
    // Overwrite same transaction id with $35.00
    tx_in.lines[0].debit_cents = 3_500;
    tx_in.lines[1].credit_cents = 3_500;
    post_journal_entry(&dev_a, &tx_in, "devA", "2026-11-21T00:09:00Z", true).unwrap();

    let mut ops = pending_push_ops(&dev_a, Some("b1"), 100).unwrap();
    let mut acks = Vec::new();
    for (i, op) in ops.iter_mut().enumerate() {
        let seq = (i + 6) as i64;
        op.server_seq = Some(seq);
        acks.push((op.op_id.clone(), seq));
    }
    mark_ops_pushed(&dev_a, &acks).unwrap();

    let applied_1 = apply_pulled_sync_batch(&dev_b, "b1", None, &ops, 20, "2026-11-21T00:10:00Z").unwrap();
    assert_eq!(applied_1, ops.len());
    let applied_2 = apply_pulled_sync_batch(&dev_b, "b1", None, &ops, 20, "2026-11-21T00:11:00Z").unwrap();
    assert_eq!(applied_2, 0);

    // Device B must have exact 2 lines on tx_sync_1 and bank balance 100,000 - 3,500 = 96,500
    let b_lines = dev_b
        .query_i64(
            "SELECT COUNT(*) FROM transaction_lines WHERE transaction_id = 'tx_sync_1'",
            &[],
        )
        .unwrap()
        .unwrap();
    assert_eq!(b_lines, 2);
    assert_eq!(snapshot_account_balances(&dev_b, "b1").unwrap()["b1:1000"].2, 96_500);

    // Verify RPC + WASM linear memory invocation roundtrip
    let rpc_resp: Value = serde_json::from_str(&invoke_json(
        None,
        r#"{"method":"core.info","params":{}}"#,
    ))
    .unwrap();
    assert_eq!(rpc_resp["ok"], json!(true));
    assert_eq!(rpc_resp["data"]["product"], json!("OpenBizBooks"));

    obb_wasm_set_clock_ms(1_795_200_123_000);
    let req_bytes = br#"{"method":"keypad.evaluate","params":{"expression":"12.50+7.5*2"}}"#;
    let mut out_len: usize = 0;
    let out_ptr = unsafe {
        obb_wasm_invoke(
            std::ptr::null(),
            0,
            req_bytes.as_ptr(),
            req_bytes.len(),
            &mut out_len,
        )
    };
    let resp_str = unsafe {
        let slice = std::slice::from_raw_parts(out_ptr, out_len);
        let s = std::str::from_utf8(slice).unwrap().to_string();
        obb_wasm_dealloc(out_ptr, out_len);
        s
    };
    let wasm_val: Value = serde_json::from_str(&resp_str).unwrap();
    assert_eq!(wasm_val["ok"], json!(true));
    assert_eq!(wasm_val["data"]["cents"], json!(2750));
}
