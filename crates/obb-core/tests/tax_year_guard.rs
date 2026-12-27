//! 体检 2026-12-23 H3：税表年份护栏。税表之后的年份要给强提示、但不拦截、不外推：
//! 里程费率只到 2026（IRS 2027 费率尚未公布），工资税表已录入 2027（CRA T4127 2027 年 1 月版、IRS Pub 15-T 2027），
//! 所以里程 2027-01-01 起提示、工资 2028-01-01 起提示。时钟全部由测试注入（`today` / `now_iso`）。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}
fn catalog() -> Vec<CatalogCapsule> {
    load_capsule_catalog(&repo().join("modules")).unwrap()
}
fn ctx(now: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "josh".into() },
        now_iso: now.into(),
        device_id: "phone".into(),
        catalog: catalog(),
    }
}
fn rpc(method: &str, params: Value) -> Value {
    let raw = invoke_json(None, &json!({ "method": method, "params": params }).to_string());
    let v: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(v["ok"], true, "{method}: {raw}");
    v["data"].clone()
}
fn payroll_req(pay_date: &str) -> Value {
    json!({ "country": "CA", "province": "ON", "frequency": "weekly", "payDate": pay_date, "grossPay": 600.0 })
}

#[test]
fn payroll_rpc_warns_after_the_table_year_but_still_calculates() {
    // 2027 年税表（CRA T4127 2027 年 1 月版、IRS Pub 15-T 2027）录入后：2027 年内不再提示，数字按 2027 税表算；
    // 税表之后的年份（2028 起）仍给强提示、不拦截、沿用最新一版税表。
    let a = rpc("payroll.calculate", json!({ "req": payroll_req("2026-01-15"), "today": "2026-01-15" }));
    let b = rpc("payroll.calculate", json!({ "req": payroll_req("2027-01-15"), "today": "2027-01-15" }));
    let b2 = rpc("payroll.calculate", json!({ "req": payroll_req("2027-12-31"), "today": "2027-12-31" }));
    let c = rpc("payroll.calculate", json!({ "req": payroll_req("2028-01-15"), "today": "2028-01-15" }));
    let d = rpc("payroll.calculate", json!({ "req": payroll_req("2031-01-15"), "today": "2031-01-15" }));
    assert!(a.get("yearWarning").is_none(), "2026 年内不能误报: {a}");
    assert!(b.get("yearWarning").is_none(), "2027 税表已录入，2027 年内不再提示: {b}");
    assert!(b2.get("yearWarning").is_none(), "2027 全年都不提示: {b2}");
    assert_eq!(a["breakdown"]["edition"], "2026-jan");
    assert_eq!(b["breakdown"]["edition"], "2027-jan");
    assert_ne!(b["breakdown"], a["breakdown"], "2027 年按 2027 税表算，数字与 2026 不同");
    for (label, v, year) in [("2028", &c, 2028), ("2031", &d, 2031)] {
        let w = &v["yearWarning"];
        assert_eq!(w["code"], "TAX_TABLE_YEAR_STALE", "{label} 必须带强提示: {v}");
        assert_eq!(w["severity"], "strong");
        assert_eq!(w["blocking"], false, "只提示不拦截");
        assert_eq!(w["tableYear"], 2027);
        assert_eq!(w["effectiveYear"], year);
        assert!(w["messageZh"].as_str().unwrap().contains("2027"));
        assert!(w["messageEn"].as_str().unwrap().contains(&year.to_string()));
        // 不拦截、不外推：沿用最新一版（2027）税表，数字与 2027 年同
        assert_eq!(v["breakdown"], b["breakdown"], "{label} 沿用 2027 税表");
    }
}

#[test]
fn payroll_rpc_boundary_is_exactly_2028_01_01() {
    let dec31 = rpc("payroll.calculate", json!({ "req": payroll_req("2027-12-31"), "today": "2027-12-31T23:59:59Z" }));
    assert!(dec31.get("yearWarning").is_none());
    let jan1 = rpc("payroll.calculate", json!({ "req": payroll_req("2027-12-31"), "today": "2028-01-01T00:00:00Z" }));
    // 补录 2027 年的工资单、但今天已是 2028：按今天提示（税表可能已过期，需要核对）
    assert_eq!(jan1["yearWarning"]["reason"], "today_after_table_year");
    assert_eq!(jan1["yearWarning"]["effectiveYear"], 2028);
    let early = rpc("payroll.calculate", json!({ "req": payroll_req("2028-01-02"), "today": "2027-12-20" }));
    assert_eq!(early["yearWarning"]["reason"], "date_after_table_year", "提前做 1 月工资单也要提示");
}

#[test]
fn mileage_rpc_warns_when_year_or_today_is_past_the_rate_table() {
    let ok = rpc("mileage.calculate", json!({ "country": "CA", "year": 2026, "province": "ON", "distance": 100.0, "today": "2026-12-31" }));
    assert!(ok.get("yearWarning").is_none());
    let late = rpc("mileage.calculate", json!({ "country": "CA", "year": 2027, "province": "ON", "distance": 100.0, "today": "2027-01-01" }));
    assert_eq!(late["yearWarning"]["kind"], "mileage");
    assert_eq!(late["yearWarning"]["tableYear"], 2026);
    assert_eq!(late["yearWarning"]["effectiveYear"], 2027);
    assert_eq!(late["amount"], ok["amount"], "费率回落到 2026，数字不变（仅提示）");
    let us = rpc("mileage.calculate", json!({ "country": "US", "year": 2027, "distance": 100.0, "today": "2027-01-01" }));
    assert_eq!(us["yearWarning"]["code"], "TAX_TABLE_YEAR_STALE");
    let sched = rpc("mileage.calculate", json!({ "country": "CA", "year": 2027, "scheduleOnly": true, "today": "2027-01-01" }));
    assert_eq!(sched["yearWarning"]["effectiveYear"], 2027);
}

fn book(country: &str, region: &str, currency: &str) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Guard Co", country, region, currency, true, 1_000_000, "2026-11-01T00:00:00Z").unwrap();
    conn
}
fn call(conn: &DbConn, c: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, "b1", name, &args, c).unwrap_or_else(|e| panic!("{name}: {e:?}"))
}
fn approve(conn: &DbConn, staged: &Value) {
    let id = staged["proposalId"].as_str().unwrap();
    call(conn, &ctx("2026-11-21T12:00:00.000Z"), "resolve_proposal", json!({ "proposal_id": id, "decision": "approve" }));
}

#[test]
fn mileage_trip_card_carries_the_warning_from_2027_01_01() {
    let conn = book("CA", "ON", "CAD");
    let inst = call(&conn, &ctx("2026-11-21T12:00:00.000Z"), "propose_module_toggle", json!({ "idempotency_key": "i1", "module_id": "mod-mileage", "operation": "install" }));
    approve(&conn, &inst);
    let args = |key: &str, date: &str| json!({ "idempotency_key": key, "purpose": "Site", "distance": 100.0, "date": date, "dry_run": true });
    let fine = call(&conn, &ctx("2026-12-31T12:00:00.000Z"), "propose_mileage_trip", args("m1", "2026-12-31"));
    assert!(fine["details"]["yearWarning"].is_null(), "2026-12-31 不提示: {fine}");
    let late = call(&conn, &ctx("2027-01-01T09:00:00.000Z"), "propose_mileage_trip", args("m2", "2027-01-01"));
    assert_eq!(late["details"]["yearWarning"]["code"], "TAX_TABLE_YEAR_STALE", "{late}");
    assert_eq!(late["details"]["yearWarning"]["blocking"], false);
    assert_eq!(late["details"]["deductionCents"], fine["details"]["deductionCents"], "照旧计算，不拦截");
    assert!(late.to_string().contains("WARNING"), "卡片文字里要带提示");
    // 保存（非试算）后，提示随提案载荷一起存下来，确认卡片据此显示；确认入账不被拦截
    let mut real = args("m3", "2027-01-01");
    real["dry_run"] = json!(false);
    let staged = call(&conn, &ctx("2027-01-01T09:00:00.000Z"), "propose_mileage_trip", real);
    let listed = staged.to_string();
    assert!(listed.contains("TAX_TABLE_YEAR_STALE"), "{listed}");
    approve(&conn, &staged);
}

#[test]
fn pay_run_card_carries_the_warning_from_2028_01_01() {
    let conn = book("CA", "ON", "CAD");
    let owner = ctx("2026-11-21T12:00:00.000Z");
    let inst = call(&conn, &owner, "propose_module_toggle", json!({ "idempotency_key": "i1", "module_id": "mod-payroll", "operation": "install" }));
    approve(&conn, &inst);
    let emp = call(&conn, &owner, "propose_employee", json!({ "idempotency_key": "e1", "name": "Alice", "province": "ON", "frequency": "weekly", "gross_pay": "600.00" }));
    approve(&conn, &emp);
    let emp_id = emp["details"]["employeeId"].as_str().unwrap().to_string();
    let run = |key: &str, pay_date: &str, now: &str| {
        call(&conn, &ctx(now), "propose_pay_run", json!({ "idempotency_key": key, "pay_date": pay_date, "employee_ids": [emp_id], "dry_run": true }))
    };
    let y26 = run("r1", "2026-12-30", "2026-12-30T12:00:00.000Z");
    assert!(y26["details"]["yearWarning"].is_null(), "2026 年内不提示: {y26}");
    let y27 = run("r2", "2027-01-01", "2027-01-01T12:00:00.000Z");
    assert!(y27["details"]["yearWarning"].is_null(), "2027 税表已录入，2027 年内不提示: {y27}");
    let y28 = run("r2b", "2028-01-01", "2028-01-01T12:00:00.000Z");
    let w = &y28["details"]["yearWarning"];
    assert_eq!(w["code"], "TAX_TABLE_YEAR_STALE", "{y28}");
    assert_eq!(w["kind"], "payroll");
    assert_eq!(w["effectiveYear"], 2028);
    assert_eq!(w["blocking"], false, "不拦截：法定发薪仍可保存");
    assert!(y28["card"].is_object() && y28["details"]["netPayCents"].as_i64().unwrap() > 0);
    // 今天已是 2028、发薪日补录 2027：按今天提示
    let back = run("r3", "2027-12-30", "2028-01-02T12:00:00.000Z");
    assert_eq!(back["details"]["yearWarning"]["reason"], "today_after_table_year");
    // 保存后提示随载荷存下来，确认入账不被拦截
    let staged = call(&conn, &ctx("2028-01-01T12:00:00.000Z"), "propose_pay_run", json!({ "idempotency_key": "r4", "pay_date": "2028-01-01", "employee_ids": [emp_id] }));
    assert!(staged.to_string().contains("taxYearWarning"), "{staged}");
    approve(&conn, &staged);
}
