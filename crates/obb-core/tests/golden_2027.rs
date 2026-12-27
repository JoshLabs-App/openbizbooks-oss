//! 2027 年税表黄金样例（O-19）。期望值全部来自官方出处，不是引擎自己算的：
//! - 加拿大：CRA 官方在线计算器 PDOC（2027 年 1 月 1 日版）的结果，`fixtures/golden/payroll-2027-ca.json`；
//! - 美国：IRS Publication 15-T (2027) 官方工资档查表、Pub 15 (2027) 社保基数与官方例子，`fixtures/golden/payroll-2027-us.json`。
//! 每一项逐分对照；有任何一项对不上就把全部差异列出来后失败（不调参凑数）。
//! 与 2026 的 446 项黄金分开放，2026 黄金一个都没动。

use obb_core::payroll_engine::{calculate_payroll, PayrollRequest};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().to_path_buf()
}

fn run_file(file: &str, expected_len: usize) {
    let raw = fs::read_to_string(repo_root().join("fixtures/golden").join(file)).unwrap();
    let doc: Value = serde_json::from_str(&raw).unwrap();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), expected_len, "{file}: 样例数量变了");
    let mut bad: Vec<String> = Vec::new();
    for c in cases {
        let name = c["name"].as_str().unwrap_or("");
        let req: PayrollRequest = serde_json::from_value(c["input"]["req"].clone()).unwrap();
        let actual = serde_json::to_value(calculate_payroll(&req)).unwrap();
        // 默认逐分一致；个别样例标了 roundingToleranceCents（见 fixtures 里的 roundingNote），最多允许差这么多分。
        let tol = c.get("roundingToleranceCents").and_then(|v| v.as_f64()).unwrap_or(0.0) / 100.0 + 0.0049;
        for (k, want) in c["expected"].as_object().unwrap() {
            let w = want.as_f64().unwrap();
            let a = actual.get(k).and_then(|v| v.as_f64());
            match a {
                Some(a) if (a - w).abs() < tol => {}
                other => bad.push(format!("{file} [{name}] {k}: 引擎 {other:?} / 官方 {w}")),
            }
        }
        // 官方工资档表（Pub 15-T 第 2 节）按档中点取整到美元：引擎联邦预扣与之相差不超过 1 美元。
        if let Some(t) = c.get("officialWageBracketTable") {
            let official = t["tentativeAmount"].as_f64().unwrap();
            let fed = actual.get("federalTax").and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
            if !((fed - official).abs() <= 1.0 + 1e-9) {
                bad.push(format!("{file} [{name}] 官方工资档表 {official}，引擎联邦预扣 {fed}，相差超过 1 美元"));
            }
        }
        if let Some(ed) = c.get("expectedEdition").and_then(|v| v.as_str()) {
            if actual["edition"] != ed {
                bad.push(format!("{file} [{name}] 税表版本 引擎 {} / 期望 {ed}", actual["edition"]));
            }
        }
    }
    assert!(bad.is_empty(), "{} 项与官方不一致:\n{}", bad.len(), bad.join("\n"));
}

#[test]
fn golden_2027_canada_matches_cra_pdoc() {
    run_file("payroll-2027-ca.json", 29);
}

#[test]
fn golden_2027_us_matches_irs_pub_15t_and_pub_15() {
    run_file("payroll-2027-us.json", 45);
}

#[test]
fn golden_ca_bonus_matches_cra_pdoc() {
    // 奖金 / 佣金一次性收入：T4127 奖金公式，逐分对 CRA 在线计算器（2026、2027 两个税表版本都有）
    run_file("payroll-ca-bonus-pdoc.json", 13);
}

#[test]
fn golden_2026_canada_matches_cra_pdoc() {
    // 2026 税表对 PDOC 22 条逐分一致（取整口径：联邦、省分别取整再相加）
    run_file("payroll-ca-2026-pdoc.json", 22);
}
