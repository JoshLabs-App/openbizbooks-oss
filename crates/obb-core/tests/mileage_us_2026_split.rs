//! O-27：美国 2026 年商务里程费率按日期分段（7 月 1 日起 76 美分，IRS Announcement 2026-11）。
//! 已入账的行程保存时就存了金额，之后新费率不会改动它们；不带日期的调用仍用全年费率（72.5 美分），2026 的旧黄金不变。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::load_capsule_catalog;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}
fn rpc(params: Value) -> Value {
    let raw = invoke_json(None, &json!({ "method": "mileage.calculate", "params": params }).to_string());
    let v: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(v["ok"], true, "{raw}");
    v["data"].clone()
}

#[test]
fn us_2026_rate_splits_on_july_1_official_cases() {
    let raw = std::fs::read_to_string(repo().join("fixtures/golden/mileage-us-2026-split.json")).unwrap();
    let doc: Value = serde_json::from_str(&raw).unwrap();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 7);
    for c in cases {
        let mut p = c["input"].clone();
        p["today"] = json!("2026-12-31");
        let out = rpc(p);
        let name = c["name"].as_str().unwrap();
        assert_eq!(out["amount"].as_f64().unwrap(), c["expectedAmount"].as_f64().unwrap(), "{name}: {out}");
        assert_eq!(out["segments"][0]["rate"].as_f64().unwrap(), c["expectedRate"].as_f64().unwrap(), "{name}");
        assert!(out.get("yearWarning").is_none(), "{name}: 2026 年内不提示");
    }
}

#[test]
fn undated_calls_and_other_years_keep_the_full_year_rate() {
    // 不带日期：沿用全年费率 0.725（2026 的旧黄金依赖它）
    let a = rpc(json!({ "country": "US", "year": 2026, "distance": 100.0, "today": "2026-12-31" }));
    assert_eq!(a["amount"].as_f64().unwrap(), 72.5);
    // 2027：官方没发布，不外推——日期年份不是税表年份，不套用 2026 年内的调整，仍回落到 2026 全年费率并提示
    let b = rpc(json!({ "country": "US", "year": 2027, "date": "2027-03-01", "distance": 100.0, "today": "2027-03-01" }));
    assert_eq!(b["amount"].as_f64().unwrap(), 72.5);
    assert_eq!(b["yearWarning"]["code"], "TAX_TABLE_YEAR_STALE");
    // 加拿大不受影响
    let c = rpc(json!({ "country": "CA", "year": 2026, "date": "2026-09-01", "province": "ON", "distance": 100.0, "today": "2026-12-31" }));
    assert_eq!(c["amount"].as_f64().unwrap(), 73.0);
}

fn ctx(now: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "josh".into() },
        now_iso: now.into(),
        device_id: "phone".into(),
        catalog: load_capsule_catalog(&repo().join("modules")).unwrap(),
    }
}
fn call(conn: &DbConn, name: &str, args: Value, now: &str) -> Value {
    call_tool(conn, "b1", name, &args, &ctx(now)).unwrap_or_else(|e| panic!("{name}: {e:?}"))
}
fn approve(conn: &DbConn, staged: &Value) {
    let id = staged["proposalId"].as_str().unwrap();
    call(conn, "resolve_proposal", json!({ "proposal_id": id, "decision": "approve" }), "2026-11-21T12:00:00.000Z");
}

#[test]
fn trip_proposals_use_the_date_rate_and_saved_trips_are_not_recomputed() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Rate Co", "US", "NY", "USD", true, 1_000_000, "2026-01-01T00:00:00Z").unwrap();
    let inst = call(&conn, "propose_module_toggle", json!({ "idempotency_key": "i1", "module_id": "mod-mileage", "operation": "install" }), "2026-06-01T12:00:00.000Z");
    approve(&conn, &inst);
    let trip = |key: &str, date: &str, now: &str, dry: bool| {
        call(&conn, "propose_mileage_trip", json!({ "idempotency_key": key, "purpose": "Site", "distance": 100.0, "date": date, "dry_run": dry }), now)
    };
    let june = trip("m1", "2026-06-30", "2026-06-30T12:00:00.000Z", false);
    assert_eq!(june["details"]["deductionCents"], 7250);
    approve(&conn, &june);
    let july = trip("m2", "2026-07-01", "2026-07-01T12:00:00.000Z", false);
    assert_eq!(july["details"]["deductionCents"], 7600, "{july}");
    approve(&conn, &july);
    // 7 月 1 日起的新费率不会改动 6 月 30 日已入账的行程
    let rows = conn
        .query_json_rows("SELECT doc_date, total_cents FROM jm_module_docs WHERE doc_type = 'mileage_claim' ORDER BY doc_date", &[])
        .unwrap();
    let got: Vec<(String, i64)> = rows
        .iter()
        .map(|r| (r["doc_date"].as_str().unwrap().to_string(), r["total_cents"].as_i64().unwrap()))
        .collect();
    assert_eq!(got, vec![("2026-06-30".to_string(), 7250), ("2026-07-01".to_string(), 7600)]);
}
