//! End-to-end acceptance tests for the `mod-projects` five-in-one capsule:
//! uninstalled gating -> capsule install -> create/update projects -> revenue & cost attribution
//! (invoices, direct income, tagged expenses, materials, labor, mileage) -> exact cent P&L,
//! margin bps, budget utilization & rankings -> >=85% budget overrun probe -> RPC & OpLog sync ->
//! uninstall preserves GL & silences probes.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::book_admin::upsert_contact;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::cfo_probes::{evaluate_cfo_probes, evaluate_cfo_probes_localized};
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, post_journal_entry, snapshot_account_balances,
    verify_and_repair_book_invariants, JournalEntryInput, JournalLineInput,
};
use obb_core::oplog_sync::{
    apply_pulled_sync_batch, mark_ops_pushed, pending_push_ops,
};
use obb_core::projects::{compute_project_profitability, tag_transaction_project};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{available_tools, call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn catalog() -> Vec<CatalogCapsule> {
    load_capsule_catalog(&repo().join("modules")).unwrap()
}

fn mcp(device: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::ExternalMcp {
            client_id: "claude".into(),
        },
        now_iso: NOW.into(),
        device_id: device.into(),
        catalog: catalog(),
    }
}

fn owner(device: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner {
            actor_id: "josh".into(),
        },
        now_iso: NOW.into(),
        device_id: device.into(),
        catalog: catalog(),
    }
}

fn call(conn: &DbConn, book_id: &str, ctx: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, book_id, name, &args, ctx)
        .unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}

fn call_err(
    conn: &DbConn,
    book_id: &str,
    ctx: &ToolContext,
    name: &str,
    args: Value,
) -> obb_core::errors::CoreError {
    match call_tool(conn, book_id, name, &args, ctx) {
        Ok(v) => panic!("{name} unexpectedly succeeded: {v}"),
        Err(e) => e,
    }
}

fn approve(conn: &DbConn, book_id: &str, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call(
        conn,
        book_id,
        &owner("phone"),
        "resolve_proposal",
        json!({ "proposal_id": id, "decision": "approve" }),
    )
}

fn tool_names(conn: &DbConn, book_id: &str, ctx: &ToolContext) -> Vec<String> {
    available_tools(conn, book_id, &ctx.caller)
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

fn install_module(conn: &DbConn, book_id: &str, module_id: &str, key: &str) {
    let s = call(
        conn,
        book_id,
        &mcp("dev_a"),
        "propose_module_toggle",
        json!({ "idempotency_key": key, "module_id": module_id, "operation": "install" }),
    );
    assert_eq!(approve(conn, book_id, &s)["proposal"]["status"], "approved");
}

#[test]
fn projects_capsule_lifecycle_job_costing_probe_and_uninstall() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Studio Co", "CA", "ON", "CAD", true, 1_000_000, NOW)
        .unwrap();

    upsert_contact(
        &conn,
        "b1",
        &json!({ "name": "Acme Builders", "role": "customer" }),
        "dev_a",
        NOW,
    )
    .unwrap();
    upsert_contact(
        &conn,
        "b1",
        &json!({ "name": "Beta Homes", "role": "customer" }),
        "dev_a",
        NOW,
    )
    .unwrap();

    // 1. Before install: mod-projects tools hidden & self-heal; probe silent.
    let before = tool_names(&conn, "b1", &mcp("dev_a"));
    assert!(!before.contains(&"propose_project".to_string()));
    assert!(!before.contains(&"get_project_profitability".to_string()));
    for tool in ["propose_project", "get_project_profitability"] {
        let err = call_err(&conn, "b1", &mcp("dev_a"), tool, json!({}));
        assert_eq!(err.code, "TOOL_NOT_AVAILABLE");
        assert_eq!(err.suggested_tool.as_deref(), Some("propose_module_toggle"));
        assert!(err.recovery_hint.unwrap().contains("mod-projects"));
    }
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .all(|a| a.probe_id != "project_budget_overrun"));

    // 2. Install mod-projects (+ mod-invoicing & mod-mileage for cross-module job costing).
    install_module(&conn, "b1", "mod-projects", "inst-prj");
    install_module(&conn, "b1", "mod-invoicing", "inst-inv");
    install_module(&conn, "b1", "mod-mileage", "inst-mil");

    let tools = available_tools(&conn, "b1", &CallerOrigin::ExternalMcp { client_id: "claude".into() }).unwrap();
    let prop_tool = tools.iter().find(|t| t["name"] == "propose_project").expect("propose_project");
    assert_eq!(prop_tool["tier"], 1);
    assert_eq!(prop_tool["origin"], "mod-projects");
    assert_eq!(prop_tool["annotations"]["readOnlyHint"], false);
    let rep_tool = tools.iter().find(|t| t["name"] == "get_project_profitability").expect("get_project_profitability");
    assert_eq!(rep_tool["tier"], 0);
    assert_eq!(rep_tool["origin"], "mod-projects");
    assert_eq!(rep_tool["annotations"]["readOnlyHint"], true);

    // 3. Create two projects (dry_run + idempotency + owner approval + draft update).
    let oplog_before = pending_push_ops(&conn, Some("b1"), 500).unwrap().len();
    let dry_a = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_project",
        json!({
            "idempotency_key": "prj-a",
            "dry_run": true,
            "name": "Kitchen Remodel",
            "customer": "Acme Builders",
            "budget": "1000.00",
            "start_date": "2026-11-01",
            "end_date": "2026-12-15",
            "status": "active"
        }),
    );
    assert_eq!(dry_a["dryRun"], true);
    assert!(dry_a["proposalId"].is_null());
    assert_eq!(dry_a["card"]["totalCents"], 100_000);
    assert_eq!(pending_push_ops(&conn, Some("b1"), 500).unwrap().len(), oplog_before);

    let st_a1 = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_project",
        json!({
            "idempotency_key": "prj-a",
            "name": "Kitchen Remodel",
            "customer": "Acme Builders",
            "budget": "1000.00",
            "start_date": "2026-11-01",
            "end_date": "2026-12-15",
            "status": "active"
        }),
    );
    let st_a2 = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_project",
        json!({
            "idempotency_key": "prj-a",
            "name": "Kitchen Remodel",
            "customer": "Acme Builders",
            "budget": "1000.00"
        }),
    );
    assert_eq!(st_a1["proposalId"], st_a2["proposalId"]);
    assert_eq!(st_a2["deduplicated"], true);
    let pending = call(&conn, "b1", &owner("phone"), "list_pending_proposals", json!({}));
    assert!(pending["proposals"][0]["title"]
        .as_str()
        .unwrap()
        .contains("Kitchen Remodel"));
    let res_a = approve(&conn, "b1", &st_a1);
    let proj_a_id = res_a["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    // Update Project A memo while still in draft.
    let st_a_upd = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_project",
        json!({
            "idempotency_key": "prj-a-upd",
            "project_id": proj_a_id,
            "memo": "Phase 1 cabinets & plumbing"
        }),
    );
    approve(&conn, "b1", &st_a_upd);

    let st_b = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_project",
        json!({
            "idempotency_key": "prj-b",
            "name": "Deck Build",
            "customer": "Beta Homes",
            "budget": "2000.00",
            "start_date": "2026-11-05",
            "status": "active"
        }),
    );
    let res_b = approve(&conn, "b1", &st_b);
    let proj_b_id = res_b["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    // 4. Attribute revenue & expenses to Project A and Project B:
    // Project A Invoice ($2,000.00 subtotal + 13% HST = $2,260.00), issued + paid (must count $2,000.00 once!).
    let inv_a = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_invoice",
        json!({
            "idempotency_key": "inv-a",
            "customer": "Acme Builders",
            "date": "2026-11-10",
            "project_id": proj_a_id,
            "lines": [{ "description": "Kitchen labor & install", "quantity": 1, "unit_price": "2000.00" }]
        }),
    );
    let inv_a_id = approve(&conn, "b1", &inv_a)["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let iss_a = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_document_transition",
        json!({ "idempotency_key": "iss-inv-a", "doc_id": inv_a_id, "action": "issue" }),
    );
    approve(&conn, "b1", &iss_a);
    let pay_a = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_income_or_payment",
        json!({
            "idempotency_key": "pay-inv-a",
            "invoice_id": inv_a_id,
            "amount": "2260.00",
            "date": "2026-11-12"
        }),
    );
    approve(&conn, "b1", &pay_a);

    // Project A: post an untagged expense ($565.00 gross = $500.00 net + $65.00 ITC) then tag it via tag_transaction_project!
    let exp_untagged = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_expense",
        json!({
            "idempotency_key": "exp-a-direct",
            "amount": "565.00",
            "date": "2026-11-11",
            "merchant": "Hardware Depot",
            "expense_account": "8810"
        }),
    );
    let exp_tx_id = approve(&conn, "b1", &exp_untagged)["proposal"]["resolvedEntityId"]
        .as_str()
        .unwrap()
        .to_string();
    let tag_res = tag_transaction_project(&conn, "b1", &exp_tx_id, &proj_a_id, "dev_a", NOW).unwrap();
    assert_eq!(tag_res["projectId"], proj_a_id);
    assert_eq!(tag_res["provenance"]["projectId"], proj_a_id);
    assert!(tag_res["provenance"]["proposalId"].is_string());

    // Project A: materials expense ($226.00 gross = $200.00 net) created directly with project_id + cost_category="materials".
    let exp_mat = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_expense",
        json!({
            "idempotency_key": "exp-a-mat",
            "amount": "226.00",
            "date": "2026-11-13",
            "merchant": "Lumber Yard",
            "expense_account": "9270",
            "project_id": proj_a_id,
            "cost_category": "materials"
        }),
    );
    approve(&conn, "b1", &exp_mat);

    // Project A: mileage claim (100 km in ON 2026 @ $0.73/km = 7,300 cents).
    let mil_a = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_mileage_trip",
        json!({
            "idempotency_key": "mil-a",
            "purpose": "Site visit Kitchen Remodel",
            "distance": 100.0,
            "date": "2026-11-14",
            "project_id": proj_a_id
        }),
    );
    approve(&conn, "b1", &mil_a);

    // Project A: labor journal entry ($100.00 = 10,000 cents on 9060 Wages & Salaries), tagged via tag_transaction_project.
    conn.in_transaction(|db| {
        post_journal_entry(
            db,
            &JournalEntryInput {
                id: "tx-labor-a".into(),
                book_id: "b1".into(),
                entry_kind: "payroll".into(),
                date: "2026-11-15".into(),
                status: "posted".into(),
                memo: "Helper wages for Kitchen".into(),
                contact_id: None,
                source_module_id: None,
                source_doc_id: None,
                drive_file_id: None,
                source_proposal_id: None,
                provenance_json: "{}".into(),
                tax_cents: 0,
                lines: vec![
                    JournalLineInput {
                        id: None,
                        account: "9060".into(),
                        debit_cents: 10_000,
                        credit_cents: 0,
                        tax_code: String::new(),
                        tax_rate_bps: 0,
                        report_line_at_entry: "9060".into(),
                        contact_id: None,
                        description: "Kitchen helper".into(),
                    },
                    JournalLineInput {
                        id: None,
                        account: "1000".into(),
                        debit_cents: 0,
                        credit_cents: 10_000,
                        tax_code: String::new(),
                        tax_rate_bps: 0,
                        report_line_at_entry: String::new(),
                        contact_id: None,
                        description: "Cash paid".into(),
                    },
                ],
            },
            "dev_a",
            NOW,
            true,
        )
    })
    .unwrap();
    tag_transaction_project(&conn, "b1", "tx-labor-a", &proj_a_id, "dev_a", NOW).unwrap();

    // Project B: direct income $1,130.00 gross ($1,000.00 net = 100,000 cents) & overrun expense $2,486.00 gross ($2,200.00 net = 220,000 cents).
    let inc_b = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_income_or_payment",
        json!({
            "idempotency_key": "inc-b",
            "amount": "1130.00",
            "date": "2026-11-16",
            "customer": "Beta Homes",
            "treat_as_new_income": true,
            "project_id": proj_b_id
        }),
    );
    approve(&conn, "b1", &inc_b);

    let exp_b = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_expense",
        json!({
            "idempotency_key": "exp-b",
            "amount": "2486.00",
            "date": "2026-11-17",
            "merchant": "Cedar Wholesale",
            "expense_account": "8810",
            "project_id": proj_b_id
        }),
    );
    approve(&conn, "b1", &exp_b);

    // 5. Verify exact deterministic integer-cent P&L, margin bps, budget utilization & rankings!
    let report = compute_project_profitability(&conn, "b1", None).unwrap();
    assert_eq!(report.projects.len(), 2);

    let pa = report.projects.iter().find(|p| p.project_id == proj_a_id).unwrap();
    assert_eq!(pa.revenue_cents, 200_000);
    assert_eq!(pa.cost_breakdown.direct_expense_cents, 50_000);
    assert_eq!(pa.cost_breakdown.materials_cents, 20_000);
    assert_eq!(pa.cost_breakdown.labor_cents, 10_000);
    assert_eq!(pa.cost_breakdown.mileage_cents, 7_300);
    assert_eq!(pa.cost_cents, 87_300);
    assert_eq!(pa.gross_profit_cents, 112_700);
    assert_eq!(pa.margin_bps, 5_635); // 112_700 / 200_000 = 56.35%
    assert_eq!(pa.budget_used_bps, 8_730); // 87_300 / 100_000 = 87.30%
    assert!(!pa.over_budget);
    assert!(pa.budget_warning);

    let pb = report.projects.iter().find(|p| p.project_id == proj_b_id).unwrap();
    assert_eq!(pb.revenue_cents, 100_000);
    assert_eq!(pb.cost_cents, 220_000);
    assert_eq!(pb.gross_profit_cents, -120_000);
    assert_eq!(pb.margin_bps, -12_000); // -120.00%
    assert_eq!(pb.budget_used_bps, 11_000); // 110.00%
    assert!(pb.over_budget);
    assert!(pb.budget_warning);

    // Rankings: Project A most profitable; Project B #1 on over_budget ranking.
    assert_eq!(report.rankings.most_profitable[0].project_id, proj_a_id);
    assert_eq!(report.rankings.most_profitable[1].project_id, proj_b_id);
    assert_eq!(report.rankings.over_budget[0].project_id, proj_b_id);
    assert_eq!(report.rankings.over_budget[1].project_id, proj_a_id);
    assert_eq!(report.summary.total_revenue_cents, 300_000);
    assert_eq!(report.summary.total_cost_cents, 307_300);
    assert_eq!(report.summary.total_gross_profit_cents, -7_300);
    assert_eq!(report.summary.over_budget_count, 1);
    assert_eq!(report.summary.budget_warning_count, 2);

    // Semantic tool get_project_profitability matches Rust engine output.
    let tool_rep = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "get_project_profitability",
        json!({ "project_id": "PRJ-0001" }),
    );
    assert_eq!(tool_rep["projects"].as_array().unwrap().len(), 1);
    assert_eq!(tool_rep["projects"][0]["grossProfitCents"], 112_700);
    assert_eq!(tool_rep["projects"][0]["marginBps"], 5_635);

    // 6. Verify 85% budget overrun probe triggers (both EN and ZH).
    let probes_en = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-21", Some("en")).unwrap();
    let overrun_en = probes_en
        .iter()
        .find(|a| a.probe_id == "project_budget_overrun")
        .expect("project_budget_overrun probe must trigger");
    assert_eq!(overrun_en.module_id, "mod-projects");
    assert_eq!(overrun_en.severity, "action_required");
    assert_eq!(overrun_en.suggested_tool.as_deref(), Some("get_project_profitability"));
    assert_eq!(overrun_en.details["flaggedCount"], 2);
    assert_eq!(overrun_en.details["overBudgetCount"], 1);
    assert_eq!(overrun_en.amount_cents, 307_300);

    let probes_zh = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-21", Some("zh-CN")).unwrap();
    let overrun_zh = probes_zh
        .iter()
        .find(|a| a.probe_id == "project_budget_overrun")
        .unwrap();
    assert!(overrun_zh.title.contains("85%"));

    // 7. Verify RPC endpoints (`projects.report` and `projects.tagTransaction`) on a file DB.
    let tmp = std::env::temp_dir().join(format!("obb_projects_rpc_{}.sqlite", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let db_path = tmp.to_string_lossy().to_string();
    let rpc = |method: &str, params: Value| -> Value {
        let req = json!({ "method": method, "params": params }).to_string();
        let raw = invoke_json(Some(&db_path), &req);
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["ok"], true, "rpc {method} failed: {parsed}");
        parsed["data"].clone()
    };
    rpc("book.create", json!({ "bookId": "b_rpc", "name": "RPC Co", "openingBankCents": 500_000 }));
    let cat_prj = catalog().into_iter().find(|c| c.spec.id == "mod-projects").unwrap();
    rpc("module.install", json!({ "bookId": "b_rpc", "capsule": cat_prj.spec, "rawContent": cat_prj.raw_content }));
    let prj_rpc_id = "prj_rpc_1";
    rpc("moduleDoc.upsert", json!({
        "bookId": "b_rpc",
        "doc": {
            "id": prj_rpc_id,
            "bookId": "b_rpc",
            "moduleId": "mod-projects",
            "docType": "project",
            "docNumber": "PRJ-0001",
            "docDate": "2026-11-01",
            "subtotalCents": 10_000,
            "totalCents": 10_000,
            "payload": { "name": "Fence Repair", "budgetCents": 10_000, "projectStatus": "active" }
        }
    }));
    rpc("ledger.postJournal", json!({
        "entry": {
            "id": "tx_rpc_exp",
            "bookId": "b_rpc",
            "entryKind": "expense",
            "date": "2026-11-10",
            "memo": "Fence posts",
            "lines": [
                { "account": "8810", "debitCents": 8_500, "creditCents": 0 },
                { "account": "1000", "debitCents": 0, "creditCents": 8_500 }
            ]
        }
    }));
    let tagged_rpc = rpc("projects.tagTransaction", json!({
        "bookId": "b_rpc",
        "txId": "tx_rpc_exp",
        "projectId": "PRJ-0001"
    }));
    assert_eq!(tagged_rpc["projectId"], prj_rpc_id);
    let rep_rpc = rpc("projects.report", json!({ "bookId": "b_rpc" }));
    assert_eq!(rep_rpc["projects"][0]["costCents"], 8_500);
    assert_eq!(rep_rpc["projects"][0]["budgetUsedBps"], 8_500);
    assert_eq!(rep_rpc["projects"][0]["budgetWarning"], true);
    let _ = std::fs::remove_file(&tmp);

    // 8. Verify OpLog sync replicates tagged transactions & project docs to Device B.
    let conn_b = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn_b).unwrap();
    create_book_with_defaults(&conn_b, "b1", "Studio Co", "CA", "ON", "CAD", true, 1_000_000, NOW)
        .unwrap();
    let ops = pending_push_ops(&conn, Some("b1"), 500).unwrap();
    let acked: Vec<(String, i64)> = ops
        .iter()
        .enumerate()
        .map(|(i, o)| (o.op_id.clone(), (i + 1) as i64))
        .collect();
    mark_ops_pushed(&conn, &acked).unwrap();
    apply_pulled_sync_batch(&conn_b, "b1", None, &ops, ops.len() as i64, NOW).unwrap();
    let rep_b = compute_project_profitability(&conn_b, "b1", Some(&proj_a_id)).unwrap();
    assert_eq!(rep_b.projects[0].revenue_cents, 200_000);
    assert_eq!(rep_b.projects[0].cost_cents, 87_300);
    assert_eq!(rep_b.projects[0].gross_profit_cents, 112_700);

    // 9. Snapshot GL balances, uninstall mod-projects -> probe silent, tools hidden, GL 100% preserved!
    let balances_before_uninstall = snapshot_account_balances(&conn, "b1").unwrap();
    let inv_before = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(inv_before.ok);

    let uninst = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_module_toggle",
        json!({ "idempotency_key": "uninst-prj", "module_id": "mod-projects", "operation": "uninstall" }),
    );
    approve(&conn, "b1", &uninst);

    let after_tools = tool_names(&conn, "b1", &mcp("dev_a"));
    assert!(!after_tools.contains(&"propose_project".to_string()));
    assert!(!after_tools.contains(&"get_project_profitability".to_string()));
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .all(|a| a.probe_id != "project_budget_overrun"));

    let balances_after_uninstall = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(balances_before_uninstall, balances_after_uninstall);
    let inv_after = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(inv_after.ok);
}
