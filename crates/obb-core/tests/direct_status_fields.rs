//! Integration tests for additive `get_tax_and_cashflow_status` fields:
//! `cashflow.taxSetAsideCents`, `cashflow.safeToSpendCents`, `cashflow.safeToSpend`,
//! `salesTax.gstThreshold`, `accountBalances`, and `duplicateSuspects`.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn catalog() -> Vec<CatalogCapsule> {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    load_capsule_catalog(&repo.join("modules")).unwrap()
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

fn approve(conn: &DbConn, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call(conn, &owner(), "resolve_proposal", json!({ "proposal_id": id, "decision": "approve" }))
}

#[test]
fn registered_on_book_computes_tax_set_aside_safe_to_spend_and_account_balances() {
    let conn = setup(true);

    let inc = call(&conn, &mcp(), "propose_income_or_payment", json!({
        "idempotency_key": "inc-1",
        "amount": "2260.00",
        "customer": "Acme Corp",
        "date": "2026-11-10"
    }));
    approve(&conn, &inc);

    let exp = call(&conn, &mcp(), "propose_expense", json!({
        "idempotency_key": "exp-1",
        "amount": "226.00",
        "merchant": "Office Supplies",
        "date": "2026-11-12"
    }));
    approve(&conn, &exp);

    let status = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }));

    assert_eq!(status["salesTax"]["collectedCents"], 26_000);
    assert_eq!(status["salesTax"]["inputTaxCreditsCents"], 2_600);
    assert!(status["salesTax"]["gstThreshold"].is_null());

    assert_eq!(status["cashflow"]["taxSetAsideCents"], 23_400);
    let cash = status["cashflow"]["cashCents"].as_i64().unwrap();
    let card = status["cashflow"]["creditCardOwingCents"].as_i64().unwrap();
    assert_eq!(status["cashflow"]["safeToSpendCents"], cash - card - 23_400);
    assert_eq!(status["cashflow"]["safeToSpend"], "6800.00");

    let accounts = status["accountBalances"].as_array().unwrap();
    assert!(accounts.iter().any(|a| a["code"] == "1000" && a["balanceCents"] == cash));
    assert!(accounts.iter().any(|a| a["code"] == "2200" && a["balanceCents"] == 26_000));
    assert_eq!(status["duplicateSuspects"]["groupCount"], 0);
    assert_eq!(status["duplicateSuspects"]["redundantCents"], 0);
}

#[test]
fn unregistered_ca_book_reports_gst_threshold_and_zero_tax_set_aside() {
    let conn = setup(false);

    let inc = call(&conn, &mcp(), "propose_income_or_payment", json!({
        "idempotency_key": "inc-unreg-1",
        "amount": "28000.00",
        "customer": "Client B",
        "date": "2026-11-10"
    }));
    approve(&conn, &inc);

    let status = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }));

    assert_eq!(status["cashflow"]["taxSetAsideCents"], 0);
    let cash = status["cashflow"]["cashCents"].as_i64().unwrap();
    let card = status["cashflow"]["creditCardOwingCents"].as_i64().unwrap();
    assert_eq!(status["cashflow"]["safeToSpendCents"], cash - card);

    let gst = &status["salesTax"]["gstThreshold"];
    assert_eq!(gst["rollingRevenueCents"], 2_800_000);
    assert_eq!(gst["thresholdCents"], 3_000_000);
    assert_eq!(gst["remainingCents"], 200_000);
    assert_eq!(gst["approaching"], true);
    assert_eq!(gst["mustRegister"], false);
}

#[test]
fn duplicate_expenses_appear_in_duplicate_suspects() {
    let conn = setup(true);

    for key in ["dup-1", "dup-2"] {
        let exp = call(&conn, &mcp(), "propose_expense", json!({
            "idempotency_key": key,
            "amount": "50.00",
            "merchant": "Coffee Shop",
            "date": "2026-11-15"
        }));
        approve(&conn, &exp);
    }

    let status = call(&conn, &mcp(), "get_tax_and_cashflow_status", json!({ "as_of": "2026-11-21" }));

    assert_eq!(status["duplicateSuspects"]["groupCount"], 1);
    assert_eq!(status["duplicateSuspects"]["redundantCents"], 5_000);
    let groups = status["duplicateSuspects"]["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["date"], "2026-11-15");
    assert_eq!(groups[0]["count"], 2);
    assert_eq!(groups[0]["eachCents"], 5_000);
    assert_eq!(groups[0]["redundantCents"], 5_000);
}
