//! P2-4 贷款台账 / credit note / 多币种分录。
use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::load_capsule_catalog;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults, snapshot_account_balances};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;
const NOW: &str = "2026-11-21T12:00:00.000Z";
fn ctx(owner: bool) -> ToolContext {
    ToolContext { caller: if owner { CallerOrigin::InAppOwner { actor_id: "josh".into() } } else { CallerOrigin::ExternalMcp { client_id: "claude".into() } },
        now_iso: NOW.into(), device_id: "phone".into(),
        catalog: load_capsule_catalog(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../modules")).unwrap() }
}
fn call(conn: &DbConn, owner: bool, name: &str, args: Value) -> Value {
    call_tool(conn, "b1", name, &args, &ctx(owner)).unwrap_or_else(|e| panic!("{name}: {e:?}"))
}
fn approve(conn: &DbConn, staged: &Value) { call(conn, true, "resolve_proposal", json!({ "proposal_id": staged["proposalId"], "decision": "approve" })); }
fn bal(conn: &DbConn, code: &str) -> i64 { snapshot_account_balances(conn, "b1").unwrap()[&format!("b1:{code}")].2 }

#[test]
fn loan_credit_fx() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Test", "CA", "ON", "CAD", true, 5_000_000, NOW).unwrap();
    // 贷款 $12,000, 12% 年利率, 12 期 → 月供约 $1,066.19
    let loan = call(&conn, false, "propose_loan", json!({ "idempotency_key": "loan1", "name": "Truck loan", "principal": "12000", "annual_rate_percent": 12, "term_months": 12 }));
    let pmt = loan["details"]["monthlyPaymentCents"].as_i64().unwrap();
    assert!((106_000..107_000).contains(&pmt), "pmt {pmt}");
    assert_eq!(loan["details"]["schedule"].as_array().unwrap().len(), 12);
    assert_eq!(loan["details"]["schedule"][11]["balanceCents"], 0);
    approve(&conn, &loan);
    let loan_id = loan["details"]["loanId"].as_str().unwrap().to_string();
    // 借入入账 + 第一期还款：利息 = 12000*1% = $120
    let borrow = call(&conn, false, "propose_income_or_payment", json!({ "idempotency_key": "borrow", "amount": "12000", "book_kind": "loan", "memo": "Truck loan advance" }));
    approve(&conn, &borrow);
    let pay = call(&conn, false, "propose_loan_payment", json!({ "idempotency_key": "pay1", "loan_id": loan_id }));
    assert_eq!(pay["loan"]["interestCents"], 12_000);
    approve(&conn, &pay);
    let st = call(&conn, false, "get_loan_status", json!({ "loan_id": loan_id }));
    assert_eq!(st["loans"][0]["balanceCents"], 1_200_000 - pay["loan"]["principalCents"].as_i64().unwrap());
    // FX 分录 USD 100 @1.36
    let fx = call(&conn, false, "propose_fx_journal", json!({ "idempotency_key": "fx1", "currency": "USD", "fx_rate": 1.36, "memo": "US sale",
        "lines": [{ "account": "1000", "debit_cents": 10000 }, { "account": "4000", "credit_cents": 10000 }] }));
    approve(&conn, &fx);
    assert!(bal(&conn, "4000") != 0);
}
