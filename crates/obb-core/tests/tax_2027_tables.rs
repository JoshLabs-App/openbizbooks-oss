//! O-19：2027 税表的版本选择与年份提示（地区税表）测试。
//! 数字对官方的黄金样例在 golden_2027.rs；这里只测「哪一天用哪一版」和「还没升级的部分怎么提示」。

use obb_core::rpc::invoke_json;
use obb_core::tax_year_guard::{mileage_table_year, payroll_table_year, payroll_year_warning};
use obb_core::taxpack::active_taxpack;
use serde_json::{json, Value};

fn rpc(params: Value) -> Value {
    let raw = invoke_json(None, &json!({ "method": "payroll.calculate", "params": params }).to_string());
    let v: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(v["ok"], true, "{raw}");
    v["data"].clone()
}

#[test]
fn canada_edition_follows_the_pay_date_year() {
    let t = &active_taxpack().payroll;
    let id = |d: &str| t.ca_edition_for_pay_date(d).id.clone();
    assert_eq!(id("2026-03-01"), "2026-jan");
    assert_eq!(id("2026-07-01"), "2026-jul");
    assert_eq!(id("2026-12-31"), "2026-jul");
    assert_eq!(id("2027-01-01"), "2027-jan");
    assert_eq!(id("2027-07-01"), "2027-jan", "2027 还没有 7 月版，整年用 1 月版");
    assert_eq!(id("2027-12-31"), "2027-jan");
    assert_eq!(id("2028-03-01"), "2027-jan", "税表之后的年份沿用最新一版，不外推");
    assert_eq!(id("2025-08-01"), "2026-jul", "早于所有税表时沿用旧行为（最早的一年）");
    assert_eq!(id("bad"), "2026-jan");
    assert_eq!(t.ca_edition_for_year(2026).id, "2026-jul");
    assert_eq!(t.ca_edition_for_year(2027).id, "2027-jan");
}

#[test]
fn us_federal_tables_follow_the_pay_date_year() {
    let t = &active_taxpack().payroll;
    let f26 = t.us_federal_for_pay_date("2026-12-31");
    assert_eq!(f26.fica.edition, "2026");
    assert_eq!(f26.fica.ss_wage_base, 176_100.0);
    let f27 = t.us_federal_for_pay_date("2027-01-01");
    assert_eq!(f27.fica.edition, "2027");
    assert_eq!(f27.fica.ss_wage_base, 192_300.0, "Pub 15 (2027) 社保基数");
    assert_eq!(f27.wage_adjustment.other, 8_600.0);
    assert_eq!(t.us_federal_for_pay_date("2028-06-01").fica.edition, "2027", "不外推");
    assert_eq!(t.us_federal_for_pay_date("2020-06-01").fica.edition, "2026");
    assert_eq!(active_taxpack().version, "2026.4.0");
}

#[test]
fn table_years_payroll_2027_mileage_still_2026() {
    let p = active_taxpack();
    assert_eq!(payroll_table_year(&p.payroll), 2027);
    assert_eq!(mileage_table_year(&p.mileage), 2026, "IRS 2027 里程费率尚未公布，不录入、不外推");
}

#[test]
fn regional_tables_still_on_2026_keep_a_strong_warning() {
    let t = &active_taxpack().payroll;
    // 美国：联邦 / FICA 已是 2027，州税表仍是 2026 → 有州所得税的州给地区提示，无州所得税的州不提示
    let ca = payroll_year_warning(t, "US", "CA", Some("2027-03-01"), Some("2027-03-01")).expect("CA 州税表是 2026，2027 年要提示");
    assert_eq!(ca["code"], "TAX_TABLE_YEAR_STALE");
    assert_eq!(ca["reason"], "regional_tables_stale");
    assert_eq!(ca["tableYear"], 2026);
    assert_eq!(ca["effectiveYear"], 2027);
    assert_eq!(ca["blocking"], false);
    assert!(ca["messageZh"].as_str().unwrap().contains("2026") && ca["messageEn"].as_str().unwrap().contains("2027"));
    assert!(payroll_year_warning(t, "US", "TX", Some("2027-03-01"), Some("2027-03-01")).is_none(), "无州所得税的州不提示");
    assert!(payroll_year_warning(t, "US", "CA", Some("2026-12-31"), Some("2026-12-31")).is_none(), "2026 年内不提示");
    // 魁省：省税不在 T4127（Revenu Québec），仍是 2026
    let qc = payroll_year_warning(t, "CA", "QC", Some("2027-03-01"), Some("2027-03-01")).expect("魁省省税 2026，2027 年要提示");
    assert_eq!(qc["reason"], "regional_tables_stale");
    assert!(payroll_year_warning(t, "CA", "ON", Some("2027-03-01"), Some("2027-03-01")).is_none(), "安省 2027 已是官方税表");
    // 2028 起主税表也过期 → 给「主税表过期」提示（优先于地区提示）
    let late = payroll_year_warning(t, "US", "CA", Some("2028-01-01"), Some("2028-01-01")).unwrap();
    assert_eq!(late["reason"], "date_after_table_year");
    assert_eq!(late["tableYear"], 2027);
}

#[test]
fn payroll_rpc_carries_the_regional_warning_for_quebec_and_us_states() {
    let qc = rpc(json!({ "req": { "country": "CA", "province": "QC", "frequency": "weekly", "payDate": "2027-03-12", "grossPay": 1000.0 }, "today": "2027-03-12" }));
    assert_eq!(qc["yearWarning"]["reason"], "regional_tables_stale", "{qc}");
    let us = rpc(json!({ "req": { "country": "US", "state": "NY", "frequency": "weekly", "payDate": "2027-03-12", "grossPay": 1000.0 }, "today": "2027-03-12" }));
    assert_eq!(us["yearWarning"]["reason"], "regional_tables_stale", "{us}");
    let tx = rpc(json!({ "req": { "country": "US", "state": "TX", "frequency": "weekly", "payDate": "2027-03-12", "grossPay": 1000.0 }, "today": "2027-03-12" }));
    assert!(tx.get("yearWarning").is_none(), "{tx}");
    let on = rpc(json!({ "req": { "country": "CA", "province": "ON", "frequency": "weekly", "payDate": "2027-03-12", "grossPay": 1000.0 }, "today": "2027-03-12" }));
    assert!(on.get("yearWarning").is_none(), "{on}");
}
