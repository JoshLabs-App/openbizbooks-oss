use obb_core::money::{evaluate_keypad_expression, Cents};
use obb_core::payroll_engine::{
    calculate_payroll, map_breakdown_to_payslip, PayrollRequest,
};
use obb_core::tax_engine::{
    assigned_gst_reporting_period, build_gifi_summary, build_gst_hst_summary,
    build_schedule_c_income_summary, build_schedule_c_summary, build_t2125_summary,
    calc_mileage_deduction_with_schedule, calculate_quick_method_remittance, calculate_sales_tax,
    compare_quick_vs_regular, compute_gst_threshold_status, format_1099_nec_csv, format_gifi_csv,
    format_gst_hst_csv, format_schedule_c_csv, format_t2125_csv, get_mileage_schedule,
    ExpenseReportRow, IncomeReportRow, MileageSchedule, NecRow, RevenueEntry, ScheduleCRow,
};
use obb_core::taxpack::{active_taxpack, hot_swap_taxpack, sha256_hex, TaxPackSignature};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn assert_json_close(actual: &Value, expected: &Value, ctx: &str) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            let fa = a.as_f64().unwrap_or(0.0);
            let fb = b.as_f64().unwrap_or(0.0);
            assert!(
                (fa - fb).abs() < 1e-6,
                "{ctx}: float mismatch actual={fa} vs expected={fb}"
            );
        }
        (Value::Object(ma), Value::Object(mb)) => {
            for (k, vb) in mb {
                let va = ma
                    .get(k)
                    .unwrap_or_else(|| panic!("{ctx}: missing key `{k}` in {actual}"));
                assert_json_close(va, vb, &format!("{ctx}.{k}"));
            }
        }
        (Value::Array(aa), Value::Array(ab)) => {
            assert_eq!(
                aa.len(),
                ab.len(),
                "{ctx}: array len mismatch {} vs {}",
                aa.len(),
                ab.len()
            );
            for (i, (va, vb)) in aa.iter().zip(ab.iter()).enumerate() {
                assert_json_close(va, vb, &format!("{ctx}[{i}]"));
            }
        }
        _ => assert_eq!(actual, expected, "{ctx}: value mismatch"),
    }
}

#[test]
fn golden_mileage_all_30_cases() {
    let raw = fs::read_to_string(repo_root().join("fixtures/golden/mileage.json")).unwrap();
    let doc: Value = serde_json::from_str(&raw).unwrap();
    let pack = active_taxpack();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 30);

    for (idx, c) in cases.iter().enumerate() {
        let fn_name = c["fn"].as_str().unwrap();
        let inp = &c["input"];
        let out = &c["output"];
        if fn_name == "getMileageSchedule" {
            let country = inp["country"].as_str().unwrap_or("CA");
            let year = inp["year"].as_i64().unwrap_or(2026) as i32;
            let province = inp.get("province").and_then(|v| v.as_str());
            let actual =
                serde_json::to_value(get_mileage_schedule(country, year, province, &pack)).unwrap();
            assert_json_close(&actual, out, &format!("mileage[{idx}]"));
        } else {
            let distance = inp["distance"].as_f64().unwrap_or(0.0);
            let prior_ytd = inp
                .get("priorDistanceYtd")
                .or_else(|| inp.get("priorYtd"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let sched: MileageSchedule = serde_json::from_value(inp["schedule"].clone()).unwrap();
            let actual = serde_json::to_value(calc_mileage_deduction_with_schedule(
                distance, prior_ytd, sched,
            ))
            .unwrap();
            assert_json_close(&actual, out, &format!("mileage[{idx}]"));
        }
    }
}

#[test]
fn golden_sales_tax_all_101_cases() {
    let raw = fs::read_to_string(repo_root().join("fixtures/golden/sales-tax.json")).unwrap();
    let doc: Value = serde_json::from_str(&raw).unwrap();
    let pack = active_taxpack();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 101);

    for (idx, c) in cases.iter().enumerate() {
        let fn_name = c["fn"].as_str().unwrap();
        let inp = &c["input"];
        let out = &c["output"];

        match fn_name {
            "calculateTax+calculateTotal" => {
                let subtotal = inp["subtotal"].as_f64().unwrap();
                let province = inp["province"].as_str().unwrap();
                let actual =
                    serde_json::to_value(calculate_sales_tax(subtotal, province, &pack).unwrap()).unwrap();
                assert_json_close(&actual, out, &format!("sales-tax[{idx}]"));
            }
            "calculateQuickMethodRemittance" => {
                let gross = inp["grossTaxableSales"].as_f64().unwrap();
                let province = inp["province"].as_str().unwrap();
                let actual = json!(calculate_quick_method_remittance(gross, province, &pack));
                assert_json_close(&actual, out, &format!("quick[{idx}]"));
            }
            "compareQuickVsRegular" => {
                let gross = inp["grossSales"].as_f64().unwrap();
                let hst = inp["hstCollected"].as_f64().unwrap();
                let itc = inp["itcTotal"].as_f64().unwrap();
                let province = inp["province"].as_str().unwrap();
                let actual = serde_json::to_value(compare_quick_vs_regular(
                    gross, hst, itc, province, &pack,
                ))
                .unwrap();
                assert_json_close(&actual, out, &format!("compare[{idx}]"));
            }
            "computeGstThresholdStatus" => {
                let entries: Vec<RevenueEntry> =
                    serde_json::from_value(inp["entries"].clone()).unwrap();
                let as_of = inp["asOf"].as_str().unwrap();
                let actual =
                    serde_json::to_value(compute_gst_threshold_status(&entries, as_of, &pack))
                        .unwrap();
                assert_json_close(&actual, out, &format!("threshold[{idx}]"));
            }
            "assignedGstReportingPeriod" => {
                let supplies = inp.as_f64().unwrap();
                let actual = json!(assigned_gst_reporting_period(supplies, &pack));
                assert_json_close(&actual, out, &format!("period[{idx}]"));
            }
            "buildGstHstSummary+formatGstHstCsv" => {
                let income: Vec<IncomeReportRow> =
                    serde_json::from_value(inp["income"].clone()).unwrap();
                let itc = inp["itcTotal"].as_f64().unwrap();
                let summary = build_gst_hst_summary(&income, itc);
                let csv = format_gst_hst_csv(&summary);
                let actual = json!({ "summary": summary, "csv": csv });
                assert_json_close(&actual, out, &format!("gsthst[{idx}]"));
            }
            other => panic!("unexpected sales-tax fn: {other}"),
        }
    }
}

#[test]
fn golden_reports_all_5_cases() {
    let raw = fs::read_to_string(repo_root().join("fixtures/golden/reports.json")).unwrap();
    let doc: Value = serde_json::from_str(&raw).unwrap();
    let pack = active_taxpack();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 5);

    for (idx, c) in cases.iter().enumerate() {
        let fn_name = c["fn"].as_str().unwrap();
        let inp = &c["input"];
        let out = &c["output"];

        match fn_name {
            "buildT2125Summary+formatT2125Csv" => {
                let rows: Vec<ExpenseReportRow> = serde_json::from_value(inp.clone()).unwrap();
                let s = build_t2125_summary(&rows, &pack);
                let csv = format_t2125_csv(&s);
                assert_json_close(&json!({ "summary": s, "csv": csv }), out, &format!("rep[{idx}]"));
            }
            "buildGifiSummary+formatGifiCsv" => {
                let rows: Vec<ExpenseReportRow> = serde_json::from_value(inp.clone()).unwrap();
                let s = build_gifi_summary(&rows, &pack);
                let csv = format_gifi_csv(&s);
                assert_json_close(&json!({ "summary": s, "csv": csv }), out, &format!("rep[{idx}]"));
            }
            "buildScheduleCSummary+formatScheduleCCsv" => {
                let rows: Vec<ScheduleCRow> = serde_json::from_value(inp.clone()).unwrap();
                let s = build_schedule_c_summary(&rows, &pack);
                let csv = format_schedule_c_csv(&s);
                assert_json_close(&json!({ "summary": s, "csv": csv }), out, &format!("rep[{idx}]"));
            }
            "buildScheduleCIncomeSummary" => {
                let rows: Vec<ScheduleCRow> = serde_json::from_value(inp.clone()).unwrap();
                let s = build_schedule_c_income_summary(&rows);
                assert_json_close(&serde_json::to_value(s).unwrap(), out, &format!("rep[{idx}]"));
            }
            "format1099NecCsv" => {
                let rows: Vec<NecRow> = serde_json::from_value(inp["rows"].clone()).unwrap();
                let year = inp["year"].as_i64().unwrap() as i32;
                let csv = format_1099_nec_csv(&rows, year);
                assert_json_close(&json!(csv), out, &format!("rep[{idx}]"));
            }
            other => panic!("unexpected report fn: {other}"),
        }
    }
}

#[test]
fn golden_payroll_ca_138_and_us_172_cases() {
    for (file, expected_len) in [("payroll-ca.json", 138usize), ("payroll-us.json", 172usize)] {
        let raw = fs::read_to_string(repo_root().join("fixtures/golden").join(file)).unwrap();
        let doc: Value = serde_json::from_str(&raw).unwrap();
        let cases = doc["cases"].as_array().unwrap();
        assert_eq!(cases.len(), expected_len);

        for (idx, c) in cases.iter().enumerate() {
            let name = c["name"].as_str().unwrap_or("");
            let req: PayrollRequest = serde_json::from_value(c["input"]["req"].clone()).unwrap();
            let other_ded = c["input"]
                .get("otherDeduction")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let breakdown = calculate_payroll(&req);
            let payslip = map_breakdown_to_payslip(&breakdown, other_ded);
            let actual = json!({
                "breakdown": breakdown,
                "payslip": payslip
            });
            assert_json_close(&actual, &c["output"], &format!("{file}[{idx}:{name}]"));
        }
    }
}

#[test]
fn keypad_and_hot_taxpack_sha256_verification() {
    assert_eq!(
        evaluate_keypad_expression("12.50+7.5*2"),
        Some(Cents(2750))
    );
    assert_eq!(evaluate_keypad_expression("10/0"), None);

    let pack_raw =
        fs::read_to_string(repo_root().join("modules/taxpacks/ca-us-2026/taxpack.json")).unwrap();
    let manifest_raw =
        fs::read_to_string(repo_root().join("modules/taxpacks/ca-us-2026/manifest.json")).unwrap();
    let manifest: Value = serde_json::from_str(&manifest_raw).unwrap();
    let expected_sha = manifest["contentSha256"].as_str().unwrap();

    let signature: TaxPackSignature =
        serde_json::from_value(manifest["signature"].clone()).unwrap();
    assert!(
        hot_swap_taxpack(&pack_raw, Some("0000badhash"), Some(&signature)).is_err(),
        "tampered SHA-256 must be rejected"
    );
    // P0-6：无官方签名一律拒绝，自带自验的哈希不再是信任依据。
    assert!(
        hot_swap_taxpack(&pack_raw, Some(expected_sha), None).is_err(),
        "unsigned taxpack must be rejected even with a matching self-reported hash"
    );
    let real_sha = sha256_hex(pack_raw.as_bytes());
    assert_eq!(real_sha, expected_sha);
    let ok_ver = hot_swap_taxpack(&pack_raw, Some(&real_sha), Some(&signature)).unwrap();
    assert_eq!(ok_ver, "taxpack-2026@2026.4.0");
    assert!(active_taxpack().is_official, "verified official pack must be official");
}
