//! Self-growing regional TaxPack: validation guardrails + install-as-module + kernel tax use.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{capsule_from_parts, regional_pack_capsule};
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults, snapshot_account_balances};
use obb_core::regional_pack::validate_regional_pack;
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn de_pack() -> Value {
    json!({
        "schema": "obb.regional-taxpack/v1",
        "country": "DE",
        "currency": "EUR",
        "effectiveYear": 2026,
        "salesTaxes": [
            { "code": "USt", "name": "Umsatzsteuer (Regelsatz)", "rateBps": 1900, "appliesTo": "standard" },
            { "code": "USt-ermaessigt", "name": "Umsatzsteuer (ermäßigt)", "rateBps": 700, "appliesTo": "reduced" }
        ],
        "registrationThresholdMinor": 2500000,
        "filing": [{ "name": "Umsatzsteuer-Voranmeldung", "frequency": "quarterly", "dueDaysAfterPeriod": 10 }],
        "expenseRules": [{ "category": "Bewirtungskosten", "deductiblePercent": 70 }],
        "sources": [{ "url": "https://www.bzst.de/DE/Unternehmen/Umsatzsteuer/umsatzsteuer_node.html", "title": "BZSt Umsatzsteuer", "publisher": "Bundeszentralamt für Steuern" }],
        "status": "draft"
    })
}

fn err_code(raw: &str) -> String {
    validate_regional_pack(raw).err().map(|e| e.code).unwrap_or_else(|| "OK".into())
}

#[test]
fn validator_rejects_unsafe_or_unsourced_drafts() {
    let ok = validate_regional_pack(&de_pack().to_string()).unwrap();
    assert_eq!(ok.module_id, "taxpack-de-2026");
    assert_eq!(ok.standard_rate_bps, 1900);
    assert!(ok.warnings.iter().any(|w| w.contains("AI-drafted")));
    assert!(!ok.warnings.iter().any(|w| w.contains("government")), "bzst.de is a government source");

    let mut p = de_pack();
    p["payroll"] = json!({ "incomeTax": [0.14] });
    assert_eq!(err_code(&p.to_string()), "TAXPACK_INVALID", "payroll smuggling must be rejected");

    let mut p = de_pack();
    p["salesTaxes"][0]["rateBps"] = json!(6000);
    assert_eq!(err_code(&p.to_string()), "TAXPACK_INVALID");

    let mut p = de_pack();
    p["salesTaxes"][0]["rateBps"] = json!(0.19);
    assert_eq!(err_code(&p.to_string()), "TAXPACK_INVALID", "fractional rates are not allowed; use bps");

    let mut p = de_pack();
    p["sources"] = json!([{ "url": "http://example.com/vat", "title": "blog" }]);
    assert_eq!(err_code(&p.to_string()), "TAXPACK_INVALID");

    let mut p = de_pack();
    p["sources"] = json!([]);
    assert_eq!(err_code(&p.to_string()), "TAXPACK_INVALID");

    let mut p = de_pack();
    p["sources"] = json!([{ "url": "https://vat-rates.example.com/de", "title": "rates site" }]);
    let w = validate_regional_pack(&p.to_string()).unwrap().warnings;
    assert!(w.iter().any(|x| x.contains("government")));

    let mut p = de_pack();
    p["country"] = json!("CA");
    assert_eq!(err_code(&p.to_string()), "TAXPACK_INVALID", "CA needs a region (built-in pack covers provinces)");
}

#[test]
fn installed_regional_pack_drives_kernel_tax_split() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Berlin GmbH", "DE", "BE", "EUR", true, 100_000, NOW).unwrap();

    let raw = de_pack().to_string();
    let (capsule, _) = regional_pack_capsule(&raw).unwrap();
    let parts: Vec<(String, String)> = capsule["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["name"].as_str().unwrap().to_string(), p["raw"].as_str().unwrap().to_string()))
        .collect();
    let cat = capsule_from_parts(capsule["manifest"].as_str().unwrap(), &parts).unwrap();
    assert_eq!(cat.spec.kind, "taxpack");
    assert!(cat.spec.manifest.get("regionalPack").is_some());

    let ctx = |caller: CallerOrigin| ToolContext { caller, now_iso: NOW.into(), device_id: "t".into(), catalog: vec![cat.clone()] };
    let owner = ctx(CallerOrigin::InAppOwner { actor_id: "o".into() });
    let mcp = ctx(CallerOrigin::ExternalMcp { client_id: "c".into() });
    let call = |c: &ToolContext, n: &str, a: Value| call_tool(&conn, "b1", n, &a, c).unwrap();

    let before = call(&mcp, "propose_expense", json!({ "idempotency_key": "e0", "dry_run": true, "amount": "119.00", "expense_account": "8810" }));
    assert_eq!(before["card"]["taxCents"], 0, "no pack yet → no tax split");

    let m = call(&mcp, "get_system_manifest", json!({}));
    assert!(m["modules"]["installable"].as_array().unwrap().iter().any(|x| x["id"] == "taxpack-de-2026"));
    let s = call(&mcp, "propose_module_toggle", json!({ "idempotency_key": "tp", "module_id": "taxpack-de-2026", "operation": "install" }));
    call(&owner, "resolve_proposal", json!({ "proposal_id": s["proposalId"], "decision": "approve" }));

    let m = call(&mcp, "get_system_manifest", json!({}));
    assert_eq!(m["book"]["defaultSalesTaxRate"], 0.19);

    let e = call(&mcp, "propose_expense", json!({ "idempotency_key": "e1", "amount": "119.00", "expense_account": "8810" }));
    assert_eq!(e["card"]["taxCents"], 1_900);
    assert_eq!(e["card"]["subtotalCents"], 10_000);
    call(&owner, "resolve_proposal", json!({ "proposal_id": e["proposalId"], "decision": "approve" }));
    let bals = snapshot_account_balances(&conn, "b1").unwrap();
    assert_eq!(bals["b1:1200"].2, 1_900, "VAT on purchases recoverable for a registered business");
    assert_eq!(bals["b1:8810"].2, 10_000);

    // Disabling the pack stops future splits; history stays.
    let d = call(&mcp, "propose_module_toggle", json!({ "idempotency_key": "tp-off", "module_id": "taxpack-de-2026", "operation": "disable" }));
    call(&owner, "resolve_proposal", json!({ "proposal_id": d["proposalId"], "decision": "approve" }));
    let after = call(&mcp, "propose_expense", json!({ "idempotency_key": "e2", "dry_run": true, "amount": "119.00", "expense_account": "8810" }));
    assert_eq!(after["card"]["taxCents"], 0);
    assert_eq!(snapshot_account_balances(&conn, "b1").unwrap()["b1:1200"].2, 1_900);
}
