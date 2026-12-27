//! End-to-end verification for the Declarative Capsule VM, 6-gate sandbox verifier,
//! L1→L0 parameterized intent distillation (with multi-device OpLog sync), and reversible UI adaptations.

use obb_core::ai_proposals::{resolve_proposal, CallerOrigin, ProposalDecision};
use obb_core::capsule_loader::load_capsule_catalog;
use obb_core::capsule_sandbox::validate_and_dry_run_capsule;
use obb_core::cfo_probes::evaluate_cfo_probes;
use obb_core::ledger_db::verify_and_repair_book_invariants;
use obb_core::ledger_schema::{bootstrap_database, create_book_with_defaults};
use obb_core::oplog_sync::{apply_pulled_sync_batch, pending_push_ops};
use obb_core::self_evolve::{
    apply_ui_adaptation, export_redacted_evolution_digest, inspect_evolution_state,
    learn_intent_rule, match_learned_intent, record_friction_event,
};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

fn catalog() -> Vec<obb_core::capsule_loader::CatalogCapsule> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../modules");
    load_capsule_catalog(&dir).unwrap()
}

fn setup_book() -> (DbConn, ToolContext) {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        "b1",
        "Contractor Co",
        "CA",
        "ON",
        "CAD",
        true,
        500_000,
        "2026-11-21T09:00:00Z",
    )
    .unwrap();
    let ctx = ToolContext {
        caller: CallerOrigin::InAppOwner {
            actor_id: "owner".into(),
        },
        now_iso: "2026-11-21T09:00:00Z".into(),
        device_id: "dev-a".into(),
        catalog: catalog(),
    };
    (conn, ctx)
}

#[test]
fn declarative_holdback_capsule_posts_balanced_entries_and_fires_probe() {
    let (conn, ctx) = setup_book();

    // 1. Install `mod-holdback` (purely declarative, zero custom Rust handlers)
    let tog = call_tool(
        &conn,
        "b1",
        "propose_module_toggle",
        &json!({ "idempotency_key": "inst-hb", "module_id": "mod-holdback", "operation": "install" }),
        &ctx,
    )
    .unwrap();
    resolve_proposal(
        &conn,
        "b1",
        tog["proposalId"].as_str().unwrap(),
        &ctx.caller,
        ProposalDecision::Approve { override_payload: None },
        "dev-a",
        &ctx.now_iso,
    )
    .unwrap();

    // 2. Propose a $10,000.00 progress claim in ON (13% HST = $1,300.00, 10% holdback = $1,000.00)
    let staged = call_tool(
        &conn,
        "b1",
        "propose_progress_claim",
        &json!({
            "idempotency_key": "prg-1",
            "customerName": "Apex Builders",
            "projectName": "Kitchen Remodel",
            "progressAmount": "10000.00",
            "holdbackBps": 1000,
            "date": "2026-10-01",
            "terms_days": 15
        }),
        &ctx,
    )
    .unwrap();
    assert_eq!(staged["card"]["subtotalCents"], 1_000_000);
    assert_eq!(staged["card"]["taxCents"], 130_000);
    assert_eq!(staged["card"]["totalCents"], 1_130_000);
    assert_eq!(staged["details"]["computed"]["holdback_cents"], 100_000);
    assert_eq!(staged["details"]["computed"]["payable_now_cents"], 1_030_000);

    resolve_proposal(
        &conn,
        "b1",
        staged["proposalId"].as_str().unwrap(),
        &ctx.caller,
        ProposalDecision::Approve { override_payload: None },
        "dev-a",
        &ctx.now_iso,
    )
    .unwrap();

    // 3. Issue the progress claim via Tier-2 transition → posts balanced journal entry & locks doc
    let doc_id = staged["details"]["docId"].as_str().unwrap();
    let tr = call_tool(
        &conn,
        "b1",
        "propose_document_transition",
        &json!({ "idempotency_key": "iss-prg-1", "doc_id": doc_id, "action": "issue" }),
        &ctx,
    )
    .unwrap();
    resolve_proposal(
        &conn,
        "b1",
        tr["proposalId"].as_str().unwrap(),
        &ctx.caller,
        ProposalDecision::Approve { override_payload: None },
        "dev-a",
        &ctx.now_iso,
    )
    .unwrap();

    let inv = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert_eq!(inv.unbalanced_transactions, 0);

    // 4. Declarative probe fires because due_date (2026-10-16) < as_of (2026-11-21)
    let probes = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    assert!(probes.iter().any(|p| p.probe_id == "overdue_progress_claims" && p.amount_cents == 1_130_000));

    // 5. Read-only capsule query tool returns open balance
    let q = call_tool(&conn, "b1", "query_progress_claims", &json!({}), &ctx).unwrap();
    assert_eq!(q["count"], 1);
    assert_eq!(q["totals"]["openCents"], 1_130_000);
}

#[test]
fn sandbox_verifier_passes_valid_ai_capsule_and_rejects_unbalanced_posting() {
    let manifest = json!({
        "id": "mod-rental-deposit",
        "name": "租客押金台账",
        "summary": "记录收取租客押金并挂账应付负债",
        "kind": "feature",
        "version": "0.1.0",
        "parts": ["schema.json", "tools.json", "probes.json", "views.json"]
    })
    .to_string();

    let make_schema = |credit_expr: &str| {
        json!({
            "docTypes": {
                "deposit_receipt": {
                    "docPrefix": "DEP",
                    "taxable": false,
                    "colorRole": "neutral",
                    "issueOnApprove": true,
                    "fields": {
                        "tenantName": { "type": "string", "required": true },
                        "depositAmount": { "type": "money", "required": true }
                    },
                    "formulas": {
                        "subtotal_cents": "depositAmount_cents",
                        "tax_cents": "0",
                        "total_cents": "subtotal_cents"
                    }
                }
            },
            "posting": {
                "deposit_receipt.issue": {
                    "debit": [{ "account": "1000", "amount": "total_cents" }],
                    "credit": [{ "account": "2100", "amount": credit_expr }]
                }
            }
        })
        .to_string()
    };

    let tools = json!([{
        "name": "propose_deposit_receipt",
        "handler": "capsule.propose_doc",
        "docType": "deposit_receipt",
        "tier": 1,
        "description": "Record a refundable tenant deposit.",
        "inputSchema": { "type": "object", "required": ["idempotency_key", "tenantName", "depositAmount"] }
    }])
    .to_string();
    let probes = json!([{ "id": "open_deposits", "when": "open_balance", "severity": "info", "title": "在押租客押金" }]).to_string();
    let views = json!({ "cards": { "deposit_receipt": { "schema": "ViewCardSchema/v1", "title": "{{docNumber}} · {{payload.tenantName}}" } } }).to_string();
    let sample = json!({ "tenantName": "Alice", "depositAmount": "1500.00" });

    // Valid balanced capsule passes all 6 gates
    let ok = validate_and_dry_run_capsule(
        &manifest,
        &[
            ("schema.json".into(), make_schema("total_cents")),
            ("tools.json".into(), tools.clone()),
            ("probes.json".into(), probes.clone()),
            ("views.json".into(), views.clone()),
        ],
        Some(&sample),
    )
    .unwrap();
    assert_eq!(ok["valid"], true);
    assert_eq!(ok["gatesPassed"].as_array().unwrap().len(), 6);

    // Unbalanced capsule (credit = bps(total_cents, 5000) != debit) is caught and rejected!
    let bad = validate_and_dry_run_capsule(
        &manifest,
        &[
            ("schema.json".into(), make_schema("bps(total_cents, 5000)")),
            ("tools.json".into(), tools),
            ("probes.json".into(), probes),
            ("views.json".into(), views),
        ],
        Some(&sample),
    )
    .unwrap_err();
    assert_eq!(bad.code, "CAPSULE_INVALID");
    assert!(bad.recovery_hint.is_some());
}

#[test]
fn learned_intents_distill_slots_sync_across_devices_and_adapt_ui_reversibly() {
    let (conn_a, _) = setup_book();

    // Learn a parameterized phrase on Device A
    let rule = learn_intent_rule(
        &conn_a,
        "b1",
        "退老张场地押金 $500.00",
        "propose_expense",
        &json!({ "amount": "500.00", "memo": "退老张场地押金", "expense_account": "9270" }),
        "dev-a",
        "2026-11-21T10:00:00Z",
    )
    .unwrap();
    assert_eq!(rule.pattern_key, "退老张场地押金 {num_0}");

    // Match with a new amount ($1,280.50) at 0 tokens
    let hit: Value = match_learned_intent(&conn_a, "b1", "退老张场地押金 $1,280.50", "2026-11-21T10:05:00Z")
        .unwrap()
        .unwrap();
    assert_eq!(hit["tool"], "propose_expense");
    assert_eq!(hit["args"]["amount"], "1280.50");
    assert_eq!(hit["args"]["memo"], "退老张场地押金");
    assert_eq!(hit["hitCount"], 2);

    // Sync Device A's OpLog to a brand-new Device B and verify 0-token match works there too!
    let (conn_b, _) = setup_book();
    let mut ops = pending_push_ops(&conn_a, Some("b1"), 50).unwrap();
    for (idx, op) in ops.iter_mut().enumerate() {
        op.server_seq = Some((idx + 1) as i64);
    }
    apply_pulled_sync_batch(&conn_b, "b1", None, &ops, ops.len() as i64, "2026-11-21T10:06:00Z").unwrap();
    let hit_b = match_learned_intent(&conn_b, "b1", "退老张场地押金 320", "2026-11-21T10:07:00Z")
        .unwrap()
        .unwrap();
    assert_eq!(hit_b["args"]["amount"], "320");

    // Record friction & inspect suggestions → apply adaptation → undo adaptation
    record_friction_event(
        &conn_a,
        "b1",
        "proposal_override",
        "Home Depot",
        &json!({ "expenseAccount": "8810" }),
        "2026-11-21T10:08:00Z",
    )
    .unwrap();
    record_friction_event(
        &conn_a,
        "b1",
        "proposal_override",
        "Home Depot",
        &json!({ "expenseAccount": "8810" }),
        "2026-11-21T10:09:00Z",
    )
    .unwrap();

    let state = inspect_evolution_state(&conn_a, "b1").unwrap();
    assert_eq!(state["savedAiCalls"], 1);
    assert!(state["suggestions"].as_array().unwrap().len() >= 2);

    let adapted = apply_ui_adaptation(
        &conn_a,
        "b1",
        &json!({ "addChip": { "label": "退场地押金", "command": "退老张场地押金 500" } }),
        false,
        "dev-a",
        "2026-11-21T10:10:00Z",
    )
    .unwrap();
    assert_eq!(adapted["quickChips"].as_array().unwrap().len(), 1);

    let undone = apply_ui_adaptation(&conn_a, "b1", &json!({}), true, "dev-a", "2026-11-21T10:11:00Z").unwrap();
    assert_eq!(undone["quickChips"].as_array().unwrap().len(), 0);

    let digest = export_redacted_evolution_digest(&conn_a, "b1").unwrap();
    assert_eq!(digest["piiStripped"], true);
}
