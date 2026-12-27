//! Phase 1 Step 2 acceptance: system.manifest dynamic tool filtering, 11+1 semantic tools,
//! mod-invoicing / mod-mileage capsules, MCP guardrails, and the Local MCP stdio protocol.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults, snapshot_account_balances};
use obb_core::oplog_sync::pending_push_ops;
use obb_core::sqlite::DbConn;
use obb_core::taxpack::sha256_hex;
use obb_core::tools::{available_tools, call_tool, ToolContext};
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn catalog() -> Vec<CatalogCapsule> {
    load_capsule_catalog(&repo().join("modules")).unwrap()
}

fn setup(tax_registered: bool) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Test Co", "CA", "ON", "CAD", tax_registered, 500_000, NOW).unwrap();
    conn
}

fn mcp() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::ExternalMcp { client_id: "claude".into() },
        now_iso: NOW.into(),
        device_id: "mcp".into(),
        catalog: catalog(),
    }
}

fn owner() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "josh".into() },
        now_iso: NOW.into(),
        device_id: "phone".into(),
        catalog: catalog(),
    }
}

fn call(conn: &DbConn, ctx: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, "b1", name, &args, ctx).unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}

fn call_err(conn: &DbConn, ctx: &ToolContext, name: &str, args: Value) -> obb_core::errors::CoreError {
    match call_tool(conn, "b1", name, &args, ctx) {
        Ok(v) => panic!("{name} unexpectedly succeeded: {v}"),
        Err(e) => e,
    }
}

fn approve(conn: &DbConn, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call(conn, &owner(), "resolve_proposal", json!({ "proposal_id": id, "decision": "approve" }))
}

fn bal(conn: &DbConn, code: &str) -> i64 {
    snapshot_account_balances(conn, "b1").unwrap()[&format!("b1:{code}")].2
}

fn names(conn: &DbConn, ctx: &ToolContext) -> Vec<String> {
    available_tools(conn, "b1", &ctx.caller)
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

fn install(conn: &DbConn, module: &str, key: &str) {
    let s = call(conn, &mcp(), "propose_module_toggle", json!({ "idempotency_key": key, "module_id": module, "operation": "install" }));
    assert_eq!(approve(conn, &s)["proposal"]["status"], "approved");
}

#[test]
fn capsules_load_with_sha256_matching_packager_contract() {
    let cat = catalog();
    let ids: Vec<&str> = cat.iter().map(|c| c.spec.id.as_str()).collect();
    assert!(ids.contains(&"mod-invoicing") && ids.contains(&"mod-mileage") && ids.contains(&"mod-holdback"));
    for c in &cat {
        assert_eq!(c.spec.content_sha256, sha256_hex(c.raw_content.as_bytes()));
        assert!(!c.spec.tools.as_array().unwrap().is_empty());
        assert!(!c.spec.probes.as_array().unwrap().is_empty());
        assert!(c.spec.posting_rules.is_object());
        assert!(c.spec.views.get("cards").is_some());
    }
}

#[test]
fn manifest_tool_filtering_follows_modules_and_caller() {
    let conn = setup(true);
    let core_mcp = names(&conn, &mcp());
    let core_total = obb_core::tools::defs::core_tool_definitions().len();
    assert_eq!(core_mcp.len(), core_total - obb_core::tools::OWNER_ONLY_TOOLS.len(), "all core tools minus the owner-only ones for external MCP");
    assert!(!core_mcp.contains(&"resolve_proposal".to_string()));
    assert_eq!(names(&conn, &owner()).len(), core_total);

    install(&conn, "mod-invoicing", "m-inv");
    let with_inv = names(&conn, &owner());
    assert_eq!(with_inv.len(), core_total + 1, "core+1");
    assert!(with_inv.contains(&"propose_invoice".to_string()));

    install(&conn, "mod-mileage", "m-mil");
    assert!(names(&conn, &mcp()).contains(&"propose_mileage_trip".to_string()));

    // Disable invoicing via proposal → tool disappears from the manifest.
    let s = call(&conn, &mcp(), "propose_module_toggle", json!({ "idempotency_key": "m-off", "module_id": "mod-invoicing", "operation": "disable" }));
    approve(&conn, &s);
    let after = names(&conn, &mcp());
    assert!(!after.contains(&"propose_invoice".to_string()));
    assert!(after.contains(&"propose_mileage_trip".to_string()));

    let m = call(&conn, &mcp(), "get_system_manifest", json!({}));
    assert_eq!(m["book"]["country"], "CA");
    assert_eq!(m["snapshot"]["cashCents"], 500_000);
    let tool_names: Vec<&str> = m["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(tool_names.len(), after.len());
    let installable: Vec<&str> = m["modules"]["installable"].as_array().unwrap().iter().map(|x| x["id"].as_str().unwrap()).collect();
    assert!(installable.contains(&"mod-invoicing") && installable.contains(&"mod-holdback"));
    // L0 stays compact (including progressive capabilityDirectory); budget 6 KB now that there are ~40 core tools (each ~45 bytes).
    assert!(serde_json::to_string(&m).unwrap().len() < 6144, "len={}", serde_json::to_string(&m).unwrap().len());
}

#[test]
fn unavailable_and_forbidden_tools_self_heal() {
    let conn = setup(true);
    let e = call_err(&conn, &mcp(), "propose_invoice", json!({}));
    assert_eq!(e.code, "TOOL_NOT_AVAILABLE");
    assert_eq!(e.suggested_tool.as_deref(), Some("propose_module_toggle"));
    assert!(e.recovery_hint.unwrap().contains("mod-invoicing"));

    let e = call_err(&conn, &mcp(), "resolve_proposal", json!({ "proposal_id": "x", "decision": "approve" }));
    assert_eq!(e.code, "MCP_CALLER_FORBIDDEN");

    let e = call_err(&conn, &mcp(), "drop_tables", json!({}));
    assert_eq!(e.code, "UNKNOWN_TOOL");

    let e = call_err(&conn, &mcp(), "propose_expense", json!({ "amount": "10" }));
    assert_eq!(e.code, "IDEMPOTENCY_KEY_REQUIRED");

    let e = call_err(&conn, &mcp(), "propose_expense", json!({ "idempotency_key": "k", "amount": "10.005" }));
    assert_eq!(e.code, "INVALID_AMOUNT");
}

#[test]
fn expense_dry_run_idempotency_merchant_rule_and_owner_override() {
    let conn = setup(true);
    // D-310：外部 AI 写商家规则先出确认卡；老板批准后才生效（并视为已验证）。
    let r = call(&conn, &mcp(), "manage_merchant_rule", json!({ "merchant": "Adobe", "expense_account": "8811" }));
    assert_eq!(r["status"], "pending");
    approve(&conn, &r);
    let oplog_base = pending_push_ops(&conn, Some("b1"), 100).unwrap().len(); // merchant rule syncs

    let args = json!({ "idempotency_key": "rcpt-1", "amount": "$1,130.00", "merchant": "ADOBE *CREATIVE", "date": "2026-11-20", "drive_file_id": "gd_abc" });
    let mut dry = args.clone();
    dry["dry_run"] = json!(true);
    let d = call(&conn, &mcp(), "propose_expense", dry);
    assert_eq!(d["dryRun"], true);
    assert!(d["proposalId"].is_null());
    assert_eq!(d["card"]["taxCents"], 13_000);
    assert_eq!(d["card"]["subtotalCents"], 100_000);
    assert_eq!(d["details"]["expenseAccount"], "8811");
    assert_eq!(d["details"]["merchantRuleApplied"], true);
    assert_eq!(bal(&conn, "1000"), 500_000);
    assert!(call(&conn, &mcp(), "list_pending_proposals", json!({}))["count"] == 0);

    let s1 = call(&conn, &mcp(), "propose_expense", args.clone());
    let s2 = call(&conn, &mcp(), "propose_expense", args);
    assert_eq!(s1["proposalId"], s2["proposalId"]);
    assert_eq!(s2["deduplicated"], true);
    assert_eq!(s1["card"]["colorRole"], "expense_red");
    // Proposals never touch the ledger or the OpLog.
    assert_eq!(bal(&conn, "1000"), 500_000);
    assert_eq!(pending_push_ops(&conn, Some("b1"), 100).unwrap().len(), oplog_base);

    let pending = call(&conn, &mcp(), "list_pending_proposals", json!({}));
    assert_eq!(pending["count"], 1);
    assert_eq!(pending["proposals"][0]["allowedActions"], json!([]));

    // Owner edits the amount on the card (1-second override) and approves.
    let id = s1["proposalId"].as_str().unwrap();
    let res = call(&conn, &owner(), "resolve_proposal", json!({ "proposal_id": id, "decision": "approve", "override": { "amountCents": 56_500 } }));
    assert_eq!(res["proposal"]["status"], "approved");
    assert_eq!(bal(&conn, "1000"), 500_000 - 56_500);
    assert_eq!(bal(&conn, "8811"), 50_000);
    assert_eq!(bal(&conn, "1200"), 6_500);
    assert_eq!(pending_push_ops(&conn, Some("b1"), 100).unwrap().len(), oplog_base + 1);

    let q = call(&conn, &mcp(), "query_ledger", json!({ "text": "adobe" }));
    assert_eq!(q["count"], 1);
    let item = &q["items"][0];
    assert_eq!(item["driveFileId"], "gd_abc");
    assert!(item["lockedReason"].as_str().unwrap().contains("immutable"));
    let detail = call(&conn, &mcp(), "get_document_detail", json!({ "id": item["id"] }));
    assert_eq!(detail["entityType"], "transaction");
    assert_eq!(detail["lines"].as_array().unwrap().len(), 3);
    assert_eq!(detail["provenance"]["actor"], "mcp:claude");
}

#[test]
fn invoice_issue_lock_payment_match_and_cashflow() {
    let conn = setup(true);
    install(&conn, "mod-invoicing", "m-inv");

    let s = call(&conn, &mcp(), "propose_invoice", json!({
        "idempotency_key": "inv-acme-1", "customer": "Acme Corp", "date": "2026-10-01",
        "lines": [{ "description": "Design", "quantity": 2, "unit_price": "1000" }, { "description": "Hosting", "unit_price": "250.50" }]
    }));
    assert_eq!(s["card"]["subtotalCents"], 225_050);
    assert_eq!(s["card"]["taxCents"], 29_257); // 13% of 2250.50 = 292.565 → kernel rounding
    assert_eq!(s["card"]["totalCents"], 254_307);
    assert_eq!(s["details"]["docNumber"], "INV-0001");
    assert_eq!(s["details"]["dueDate"], "2026-10-31");
    approve(&conn, &s);
    let inv = s["details"]["invoiceId"].as_str().unwrap().to_string();
    assert_eq!(bal(&conn, "1100"), 0, "draft invoices do not post");

    // Second invoice numbering skips pending ones.
    let s2 = call(&conn, &mcp(), "propose_invoice", json!({ "idempotency_key": "inv-b", "customer": "Beta", "lines": [{ "description": "x", "unit_price": "100" }] }));
    assert_eq!(s2["details"]["docNumber"], "INV-0002");

    // Not-allowed transition is explained.
    let e = call_err(&conn, &mcp(), "propose_document_transition", json!({ "idempotency_key": "t0", "doc_id": inv, "action": "archive" }));
    assert_eq!(e.code, "TRANSITION_NOT_ALLOWED");
    assert!(e.recovery_hint.unwrap().contains("issue"));

    let t = call(&conn, &mcp(), "propose_document_transition", json!({ "idempotency_key": "t1", "doc_id": inv, "action": "issue" }));
    assert_eq!(t["card"]["tier"], 2);
    approve(&conn, &t);
    assert_eq!(bal(&conn, "1100"), 254_307);
    assert_eq!(bal(&conn, "2200"), 29_257);

    // Editing an issued invoice hits the SQLite hard lock with a self-healing hint.
    let e = call_err(&conn, &mcp(), "propose_invoice", json!({ "idempotency_key": "edit", "invoice_id": inv, "customer": "Acme Corp", "lines": [{ "description": "x", "unit_price": "1" }] }));
    assert_eq!(e.code, "ISSUED_DOCUMENT_LOCKED");
    assert_eq!(e.suggested_tool.as_deref(), Some("propose_document_transition"));

    // Customer has an open invoice but amount differs → must disambiguate, never double-count revenue.
    let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "p0", "amount": "500", "customer": "acme" }));
    assert_eq!(e.code, "INVOICE_MATCH_REQUIRED");

    // Partial payment by invoice_id (Tier 1 under 1,000.00).
    let p1 = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "p1", "amount": "500", "invoice_id": inv }));
    assert_eq!(p1["card"]["tier"], 1);
    approve(&conn, &p1);
    // Remaining balance matched automatically by customer + exact open amount (Tier 2).
    let p2 = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "p2", "amount": "2043.07", "customer": "ACME" }));
    assert_eq!(p2["details"]["kind"], "invoice_payment");
    assert_eq!(p2["card"]["tier"], 2);
    approve(&conn, &p2);
    assert_eq!(bal(&conn, "1100"), 0);
    assert_eq!(bal(&conn, "1000"), 500_000 + 254_307);
    let doc = call(&conn, &mcp(), "get_document_detail", json!({ "id": inv }));
    assert_eq!(doc["document"]["status"], "paid");

    let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "p3", "amount": "10", "invoice_id": inv }));
    assert_eq!(e.code, "INVOICE_NOT_PAYABLE");

    // Unrelated income.
    let inc = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "p4", "amount": "113", "customer": "Walk-in", "date": "2026-11-02" }));
    assert_eq!(inc["details"]["kind"], "new_income");
    assert_eq!(inc["card"]["colorRole"], "income_green");
    approve(&conn, &inc);

    let tax = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }));
    assert_eq!(tax["salesTax"]["periodStart"], "2026-10-01");
    assert_eq!(tax["salesTax"]["collectedCents"], 29_257 + 1_300);
    assert_eq!(tax["salesTax"]["colorRole"], "tax_blue");
    assert_eq!(tax["cashflow"]["cashCents"], 500_000 + 254_307 + 11_300);
}

#[test]
fn overdue_invoice_briefing_and_ambiguous_match() {
    let conn = setup(true);
    install(&conn, "mod-invoicing", "m-inv");
    for (k, c) in [("a", "Acme"), ("b", "Acme")] {
        let s = call(&conn, &mcp(), "propose_invoice", json!({ "idempotency_key": k, "customer": c, "date": "2026-09-01", "lines": [{ "description": "x", "unit_price": "100" }] }));
        approve(&conn, &s);
        let id = s["details"]["invoiceId"].as_str().unwrap();
        let t = call(&conn, &mcp(), "propose_document_transition", json!({ "idempotency_key": format!("t{k}"), "doc_id": id, "action": "issue" }));
        approve(&conn, &t);
    }
    let e = call_err(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "p", "amount": "113", "customer": "acme" }));
    assert_eq!(e.code, "AMBIGUOUS_INVOICE_MATCH");

    let m = call(&conn, &mcp(), "get_system_manifest", json!({ "as_of": "2026-11-21" }));
    let probe_ids: Vec<&str> = m["alerts"].as_array().unwrap().iter().map(|a| a["probeId"].as_str().unwrap()).collect();
    assert!(probe_ids.contains(&"overdue_invoices"), "{probe_ids:?}");
    let od = m["alerts"].as_array().unwrap().iter().find(|a| a["probeId"] == "overdue_invoices").unwrap();
    let items = od["details"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["customerName"], "Acme");
    assert!(items[0]["daysOverdue"].as_i64().unwrap() > 0);
    assert_eq!(items[0]["owingCents"], 11_300);
    let docs = call(&conn, &mcp(), "query_ledger", json!({ "scope": "documents", "open_only": true }));
    assert_eq!(docs["totals"]["openCents"], 22_600);
}

#[test]
fn conversational_mileage_install_and_one_card_posting() {
    let conn = setup(true);
    // "I drove 80 km to a client" → tool not available → AI proposes the module.
    let e = call_err(&conn, &mcp(), "propose_mileage_trip", json!({}));
    assert_eq!(e.code, "TOOL_NOT_AVAILABLE");
    install(&conn, "mod-mileage", "m-mil");
    // Fresh 0-tx book (<7 days old): periodic mileage nag is suppressed!
    let m_fresh = call(&conn, &mcp(), "get_system_manifest", json!({ "as_of": "2026-11-21" }));
    assert!(!m_fresh["alerts"].as_array().unwrap().iter().any(|a| a["probeId"] == "mileage_no_recent_trips"));
    // Once the book has >=1 posted tx and is >=7 days old, the 14-day mileage probe activates.
    let exp0 = call(&conn, &mcp(), "propose_expense", json!({ "idempotency_key": "e-mil-seed", "amount": "50.00", "expense_account": "8810", "date": "2026-11-22" }));
    approve(&conn, &exp0);
    let m_mature = call(&conn, &mcp(), "get_system_manifest", json!({ "as_of": "2026-11-30" }));
    assert!(m_mature["alerts"].as_array().unwrap().iter().any(|a| a["probeId"] == "mileage_no_recent_trips"));

    let dry = call(&conn, &mcp(), "propose_mileage_trip", json!({ "idempotency_key": "trip-1", "dry_run": true, "distance": 80, "purpose": "client visit", "date": "2026-11-20" }));
    assert_eq!(dry["card"]["totalCents"], 5_840); // 80 km × $0.73 (CA 2026 first tier)
    let diffs: Vec<(String, i64)> = dry["diff"]["accountBalanceDiffs"].as_array().unwrap().iter()
        .map(|d| (d["code"].as_str().unwrap().to_string(), d["deltaCents"].as_i64().unwrap())).collect();
    assert!(diffs.contains(&("9281".to_string(), 5_840)));

    let s = call(&conn, &mcp(), "propose_mileage_trip", json!({ "idempotency_key": "trip-1", "distance": 80, "purpose": "client visit", "date": "2026-11-20" }));
    assert_eq!(s["card"]["colorRole"], "expense_red");
    approve(&conn, &s);
    assert_eq!(bal(&conn, "9281"), 5_840);

    // Crossing the 5,000 km tier boundary uses the second rate for the excess.
    let s = call(&conn, &mcp(), "propose_mileage_trip", json!({ "idempotency_key": "trip-2", "distance": 5000, "purpose": "season", "date": "2026-11-21" }));
    assert_eq!(s["details"]["priorYtd"], 80.0);
    assert_eq!(s["card"]["totalCents"], 4_920 * 73 + 80 * 67);
    approve(&conn, &s);

    let st = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }));
    assert_eq!(st["mileage"]["trips"], 2);
    assert_eq!(st["mileage"]["distance"], 5080.0);
    let m = call(&conn, &mcp(), "get_system_manifest", json!({ "as_of": "2026-11-21" }));
    assert!(!m["alerts"].as_array().unwrap().iter().any(|a| a["probeId"] == "mileage_no_recent_trips"));

    // Uninstalling keeps posted history intact.
    let u = call(&conn, &mcp(), "propose_module_toggle", json!({ "idempotency_key": "m-un", "module_id": "mod-mileage", "operation": "uninstall" }));
    approve(&conn, &u);
    assert_eq!(bal(&conn, "9281"), 5_840 + 4_920 * 73 + 80 * 67);
    assert!(!names(&conn, &mcp()).contains(&"propose_mileage_trip".to_string()));
}

#[test]
fn unregistered_book_tax_is_expensed_not_recovered() {
    let conn = setup(false);
    let s = call(&conn, &mcp(), "propose_expense", json!({ "idempotency_key": "e", "amount": "113", "expense_account": "8810" }));
    approve(&conn, &s);
    assert_eq!(bal(&conn, "1200"), 0);
    assert_eq!(bal(&conn, "8810"), 11_300);
}

// ------------------------------------------------------------------ Local MCP stdio protocol

#[test]
fn local_mcp_stdio_protocol_end_to_end() {
    let dir = std::env::temp_dir().join(format!("obb-mcp-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("obb.sqlite");
    let bin = env!("CARGO_BIN_EXE_obb");
    let modules = repo().join("modules");

    let run = |args: &[&str]| -> Value {
        let out = Command::new(bin).args(args).env("OBB_DB", &db).env("OBB_BOOK", "b1").env("OBB_MODULES", &modules).output().unwrap();
        serde_json::from_slice(&out.stdout).unwrap_or_else(|_| panic!("bad output: {}", String::from_utf8_lossy(&out.stdout)))
    };
    assert_eq!(run(&["init", "--name", "Test", "--opening-bank", "100"])["created"], true);

    let mut child = Command::new(bin)
        .arg("mcp")
        .env("OBB_DB", &db).env("OBB_BOOK", "b1").env("OBB_MODULES", &modules).env("OBB_CLIENT", "test")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut reader = std::io::BufReader::new(child.stdout.take().unwrap());
    let mut send = |m: Value| writeln!(stdin, "{m}").unwrap();
    let recv = |r: &mut std::io::BufReader<std::process::ChildStdout>| -> Value {
        let mut line = String::new();
        std::io::BufRead::read_line(r, &mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };

    send(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } } }));
    let init = recv(&mut reader);
    assert_eq!(init["result"]["serverInfo"]["name"], "openbizbooks");
    assert_eq!(init["result"]["capabilities"]["tools"]["listChanged"], true);
    send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));

    send(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }));
    let list = recv(&mut reader);
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), obb_core::tools::defs::core_tool_definitions().len() - obb_core::tools::OWNER_ONLY_TOOLS.len());

    send(json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "propose_module_toggle", "arguments": { "idempotency_key": "m1", "module_id": "mod-invoicing", "operation": "install" } } }));
    let staged = recv(&mut reader);
    assert_eq!(staged["result"]["isError"], false);
    let pid = staged["result"]["structuredContent"]["proposalId"].as_str().unwrap().to_string();

    // Owner approves from the owner console (separate process = "in-app").
    assert_eq!(run(&["owner", "approve", &pid])["proposal"]["status"], "approved");

    send(json!({ "jsonrpc": "2.0", "id": 4, "method": "ping" }));
    assert_eq!(recv(&mut reader)["id"], 4);
    let notif = recv(&mut reader);
    assert_eq!(notif["method"], "notifications/tools/list_changed");

    send(json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/list" }));
    let list = recv(&mut reader);
    assert!(list["result"]["tools"].as_array().unwrap().iter().any(|t| t["name"] == "propose_invoice"));

    send(json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": { "name": "resolve_proposal", "arguments": { "proposal_id": pid, "decision": "approve" } } }));
    let forbidden = recv(&mut reader);
    assert_eq!(forbidden["result"]["isError"], true);
    assert_eq!(forbidden["result"]["structuredContent"]["error"]["code"], "MCP_CALLER_FORBIDDEN");

    send(json!({ "jsonrpc": "2.0", "id": 7, "method": "nope" }));
    assert_eq!(recv(&mut reader)["error"]["code"], -32601);

    drop(send);
    drop(stdin);
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn owner_dashboard_period_comparison_and_tax_due_probe() {
    let conn = setup(true);
    let exp = |k: &str, amt: &str, date: &str| {
        let s = call(&conn, &mcp(), "propose_expense", json!({ "idempotency_key": k, "amount": amt, "merchant": "Home Depot", "expense_account": "8811", "date": date }));
        approve(&conn, &s);
    };
    exp("e-sep", "113", "2026-09-10");
    exp("e-oct", "113", "2026-10-05");
    exp("e-nov", "226", "2026-11-05");
    exp("e-nov-late", "500", "2026-11-25"); // after as_of: must not count
    let inc = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "i-nov", "amount": "1130", "customer": "Walk-in", "date": "2026-11-10" }));
    approve(&conn, &inc);

    // Month-to-date vs the same elapsed days of last month (Oct 1–21).
    let st = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21", "period": "month" }));
    let pl = &st["profitAndLoss"];
    assert_eq!(pl["period"], "month");
    assert_eq!(pl["periodStart"], "2026-11-01");
    assert_eq!(pl["periodEnd"], "2026-11-21");
    assert_eq!(pl["previous"]["periodStart"], "2026-10-01");
    assert_eq!(pl["previous"]["periodEnd"], "2026-10-21");
    assert_eq!(pl["revenueCents"], 100_000);
    assert_eq!(pl["expenseCents"], 20_000);
    assert_eq!(pl["previous"]["expenseCents"], 10_000);
    assert_eq!(pl["changeBps"]["expense"], 10_000);
    assert!(pl["changeBps"]["revenue"].is_null());
    assert_eq!(pl["expenseDrivers"][0]["code"], "8811");
    assert_eq!(pl["expenseDrivers"][0]["deltaCents"], 10_000);
    assert_eq!(st["salesTax"]["filingDueDate"], "2027-01-31");

    // Default (no period) keeps quarter-to-date behaviour.
    let q = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }));
    assert_eq!(q["profitAndLoss"]["period"], "quarter");
    assert_eq!(q["profitAndLoss"]["periodStart"], "2026-10-01");
    assert_eq!(q["profitAndLoss"]["expenseCents"], 30_000);
    let e = call_err(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "period": "week" }));
    assert_eq!(e.code, "INVALID_ARGUMENT");

    // Oct 20: Q3 return (Jul–Sep) is due Oct 31 → 11 days left; Q3 only had a $13 ITC → refund.
    let m = call(&conn, &mcp(), "get_system_manifest", json!({ "as_of": "2026-10-20" }));
    let a = m["alerts"].as_array().unwrap().iter().find(|a| a["probeId"] == "sales_tax_filing_due").expect("tax due probe");
    assert_eq!(a["details"]["dueDate"], "2026-10-31");
    assert_eq!(a["details"]["daysLeft"], 11);
    assert_eq!(a["details"]["netPayableCents"], -1_300);
    assert_eq!(a["severity"], "warning");
    // Nov 21: next deadline is Jan 31 → no alert yet.
    let m = call(&conn, &mcp(), "get_system_manifest", json!({ "as_of": "2026-11-21" }));
    assert!(!m["alerts"].as_array().unwrap().iter().any(|a| a["probeId"] == "sales_tax_filing_due"));
}

#[test]
fn owner_dashboard_p2_groups_aging_series_and_filing_frequency() {
    let conn = setup(true);
    install(&conn, "mod-invoicing", "m-inv");
    let exp = |k: &str, amt: &str, acct: &str, merchant: &str, date: &str| {
        let s = call(&conn, &mcp(), "propose_expense", json!({ "idempotency_key": k, "amount": amt, "merchant": merchant, "expense_account": acct, "date": date }));
        approve(&conn, &s);
    };
    exp("e1", "113", "8811", "Staples", "2026-09-10");
    exp("e2", "226", "8811", "Staples", "2026-10-05");
    exp("e3", "339", "8810", "Home Depot", "2026-11-05");
    let inc = call(&conn, &mcp(), "propose_income_or_payment", json!({ "idempotency_key": "i1", "amount": "1130", "customer": "Walk-in", "date": "2026-11-10" }));
    approve(&conn, &inc);

    // Group by month: ascending, net of tax.
    let g = call(&conn, &mcp(), "query_ledger", json!({ "group_by": "month", "date_from": "2026-09-01", "date_to": "2026-11-30" }));
    let months: Vec<(&str, i64, i64)> = g["groups"].as_array().unwrap().iter()
        .map(|x| (x["key"].as_str().unwrap(), x["incomeCents"].as_i64().unwrap(), x["expenseCents"].as_i64().unwrap())).collect();
    assert_eq!(months, vec![("2026-09", 0, 10_000), ("2026-10", 0, 20_000), ("2026-11", 100_000, 30_000)]);
    assert_eq!(g["totals"]["expenseCents"], 60_000);

    // Group by category: largest first; 8811 = 30,000 (Sep + Oct), 8810 = 30,000 (Nov) → tie broken by code.
    let c = call(&conn, &mcp(), "query_ledger", json!({ "group_by": "category", "entry_kind": "expense" }));
    let cats: Vec<(&str, i64)> = c["groups"].as_array().unwrap().iter().map(|x| (x["key"].as_str().unwrap(), x["expenseCents"].as_i64().unwrap())).collect();
    assert_eq!(cats, vec![("8810", 30_000), ("8811", 30_000)]);
    let e = call_err(&conn, &mcp(), "query_ledger", json!({ "group_by": "week" }));
    assert_eq!(e.code, "INVALID_ARGUMENT");

    // Aging: one invoice 45 days overdue, one not yet due.
    for (k, date, due) in [("a", "2026-09-01", "2026-10-07"), ("b", "2026-11-15", "2026-12-15")] {
        let s = call(&conn, &mcp(), "propose_invoice", json!({ "idempotency_key": k, "customer": "Acme", "date": date, "due_date": due, "lines": [{ "description": "x", "unit_price": "100" }] }));
        approve(&conn, &s);
        let id = s["details"]["invoiceId"].as_str().unwrap();
        approve(&conn, &call(&conn, &mcp(), "propose_document_transition", json!({ "idempotency_key": format!("t{k}"), "doc_id": id, "action": "issue" })));
    }
    let st = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21", "include_series": true }));
    let ag = &st["cashflow"]["receivableAging"];
    let docs = call(&conn, &mcp(), "query_ledger", json!({ "scope": "documents", "open_only": true }));
    let dues: Vec<&str> = docs["items"].as_array().unwrap().iter().map(|d| d["dueDate"].as_str().unwrap_or("")).collect();
    assert_eq!(ag["overdue31To60Cents"], 11_300, "aging {ag} dues {dues:?}");
    assert_eq!(ag["notDueCents"], 11_300);
    assert_eq!(ag["overdue1To30Cents"], 0);

    // Cash series: today's point equals the cash balance; history goes back 13 weeks.
    let sr = &st["cashSeries"];
    let hist = sr["history"].as_array().unwrap();
    assert_eq!(hist.len(), 14);
    assert_eq!(hist.last().unwrap()["date"], "2026-11-21");
    assert_eq!(hist.last().unwrap()["cashCents"], st["cashflow"]["cashCents"]);
    assert_eq!(hist[0]["date"], "2026-08-22");
    assert_eq!(hist[0]["cashCents"], 500_000); // before any activity: opening balance
    let fc = sr["forecast"].as_array().unwrap();
    assert_eq!(fc.len(), 13);
    // The not-yet-due invoice (Dec 15) lands in the forecast from the week of Dec 19.
    let cash = st["cashflow"]["cashCents"].as_i64().unwrap();
    assert_eq!(fc[0]["projectedCashCents"], cash);
    assert_eq!(fc[3]["date"], "2026-12-19");
    assert_eq!(fc[3]["projectedCashCents"], cash + 11_300);
    assert!(call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }))["cashSeries"].is_null());

    // Filing frequency from the book: monthly → this month, due end of next month.
    assert_eq!(st["salesTax"]["filingFrequency"], "quarterly");
    assert_eq!(st["salesTax"]["filingFrequencyAssumed"], true);
    conn.execute("UPDATE books SET tax_reporting_period = 'monthly' WHERE id = 'b1'", &[]).unwrap();
    let m = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }));
    assert_eq!(m["salesTax"]["periodStart"], "2026-11-01");
    assert_eq!(m["salesTax"]["filingDueDate"], "2026-12-31");
    assert_eq!(m["salesTax"]["filingFrequencyAssumed"], false);
    // Monthly filer on Dec 10: November's return is due Dec 31 → probe fires.
    let man = call(&conn, &mcp(), "get_system_manifest", json!({ "as_of": "2026-12-10" }));
    let a = man["alerts"].as_array().unwrap().iter().find(|a| a["probeId"] == "sales_tax_filing_due").expect("monthly probe");
    assert_eq!(a["details"]["periodStart"], "2026-11-01");
    assert_eq!(a["details"]["dueDate"], "2026-12-31");
    assert_eq!(a["details"]["frequency"], "monthly");
}

#[test]
fn loan_and_equity_income_cannot_be_polluted_by_non_4000_revenue_account() {
    let conn = setup(true);
    obb_core::jm_catalog::seed_official_jm_accounts(&conn, "b1", NOW).unwrap();
    // Passing revenue_account="4020" with book_kind="loan" MUST route to 2400 (liability), NOT 4020!
    let p_loan = call(&conn, &owner(), "propose_income_or_payment", json!({
        "idempotency_key": "loan-4020-guard",
        "amount": "5000.00",
        "date": "2026-06-01",
        "book_kind": "loan",
        "revenue_account": "4020",
        "treat_as_new_income": true,
        "memo": "Bank business loan"
    }));
    assert_eq!(p_loan["details"]["revenueAccount"], "2400");
    call(&conn, &owner(), "resolve_proposal", json!({
        "proposal_id": p_loan["proposalId"],
        "decision": "approve"
    }));

    // Passing revenue_account="4020" with book_kind="equity" MUST route to 3000 (equity), NOT 4020!
    let p_eq = call(&conn, &owner(), "propose_income_or_payment", json!({
        "idempotency_key": "equity-4020-guard",
        "amount": "2500.00",
        "date": "2026-06-02",
        "book_kind": "equity",
        "revenue_account": "4020",
        "treat_as_new_income": true,
        "memo": "Owner capital injection"
    }));
    assert_eq!(p_eq["details"]["revenueAccount"], "3000");
    call(&conn, &owner(), "resolve_proposal", json!({
        "proposal_id": p_eq["proposalId"],
        "decision": "approve"
    }));

    let bal_4020 = conn.query_i64("SELECT balance_cents FROM accounts WHERE book_id = 'b1' AND code = '4020'", &[]).unwrap().unwrap_or(0);
    let bal_2400 = conn.query_i64("SELECT balance_cents FROM accounts WHERE book_id = 'b1' AND code = '2400'", &[]).unwrap().unwrap_or(0);
    let bal_3000 = conn.query_i64("SELECT balance_cents FROM accounts WHERE book_id = 'b1' AND code = '3000'", &[]).unwrap().unwrap_or(0);
    assert_eq!(bal_4020, 0, "4020 revenue account must not be polluted by loan/equity");
    assert_eq!(bal_2400, 500_000, "2400 loan liability should hold $5,000 credit balance");
    assert_eq!(bal_3000, 250_000, "3000 owner equity should hold $2,500 credit balance");
}
