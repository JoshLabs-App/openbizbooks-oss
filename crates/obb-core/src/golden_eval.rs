//! 用途：跨宿主黄金测试执行器（golden.eval），让 WASM 与 Native 跑完全一致的 446 项断言。
//! Host-independent golden case evaluator: `golden.eval { file, fn, input }` returns the
//! kernel's output for one `fixtures/golden/*.json` case, so the same 446 cases can be
//! replayed against Native, WASM-in-browser, WASM-in-Worker and Node builds.

use crate::errors::CoreError;
use crate::payroll_engine::{calculate_payroll, map_breakdown_to_payslip, PayrollRequest};
use crate::tax_engine::{
    assigned_gst_reporting_period, build_gifi_summary, build_gst_hst_summary,
    build_schedule_c_income_summary, build_schedule_c_summary, build_t2125_summary,
    calc_mileage_deduction_with_schedule, calculate_quick_method_remittance, calculate_sales_tax,
    compare_quick_vs_regular, compute_gst_threshold_status, format_1099_nec_csv, format_gifi_csv,
    format_gst_hst_csv, format_schedule_c_csv, format_t2125_csv, get_mileage_schedule,
    ExpenseReportRow, IncomeReportRow, MileageSchedule, NecRow, RevenueEntry, ScheduleCRow,
};
use crate::taxpack::active_taxpack;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

fn de<T: DeserializeOwned>(v: &Value, what: &str) -> Result<T, CoreError> {
    serde_json::from_value(v.clone()).map_err(|e| CoreError::invalid_input(format!("golden {what}: {e}")))
}

fn f64_of(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0)
}

fn str_of<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("")
}

pub fn eval_golden_case(file: &str, func: &str, inp: &Value) -> Result<Value, CoreError> {
    let pack = active_taxpack();
    let to = |v: serde_json::Result<Value>| v.map_err(|e| CoreError::new("INTERNAL_ERROR", e.to_string()));
    if file.starts_with("payroll-") {
        let req: PayrollRequest = de(&inp["req"], "PayrollRequest")?;
        let other = inp.get("otherDeduction").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let breakdown = calculate_payroll(&req);
        let payslip = map_breakdown_to_payslip(&breakdown, other);
        return Ok(json!({ "breakdown": breakdown, "payslip": payslip }));
    }
    Ok(match func {
        "getMileageSchedule" => to(serde_json::to_value(get_mileage_schedule(
            inp.get("country").and_then(|v| v.as_str()).unwrap_or("CA"),
            inp.get("year").and_then(|v| v.as_i64()).unwrap_or(2026) as i32,
            inp.get("province").and_then(|v| v.as_str()),
            &pack,
        )))?,
        _ if file == "mileage" => {
            let prior = inp
                .get("priorDistanceYtd")
                .or_else(|| inp.get("priorYtd"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let sched: MileageSchedule = de(&inp["schedule"], "MileageSchedule")?;
            to(serde_json::to_value(calc_mileage_deduction_with_schedule(f64_of(inp, "distance"), prior, sched)))?
        }
        "calculateTax+calculateTotal" => {
            to(serde_json::to_value(calculate_sales_tax(f64_of(inp, "subtotal"), str_of(inp, "province"), &pack)?))?
        }
        "calculateQuickMethodRemittance" => json!(calculate_quick_method_remittance(
            f64_of(inp, "grossTaxableSales"),
            str_of(inp, "province"),
            &pack
        )),
        "compareQuickVsRegular" => to(serde_json::to_value(compare_quick_vs_regular(
            f64_of(inp, "grossSales"),
            f64_of(inp, "hstCollected"),
            f64_of(inp, "itcTotal"),
            str_of(inp, "province"),
            &pack,
        )))?,
        "computeGstThresholdStatus" => {
            let entries: Vec<RevenueEntry> = de(&inp["entries"], "entries")?;
            to(serde_json::to_value(compute_gst_threshold_status(&entries, str_of(inp, "asOf"), &pack)))?
        }
        "assignedGstReportingPeriod" => json!(assigned_gst_reporting_period(inp.as_f64().unwrap_or(0.0), &pack)),
        "buildGstHstSummary+formatGstHstCsv" => {
            let income: Vec<IncomeReportRow> = de(&inp["income"], "income")?;
            let s = build_gst_hst_summary(&income, f64_of(inp, "itcTotal"));
            let csv = format_gst_hst_csv(&s);
            json!({ "summary": s, "csv": csv })
        }
        "buildT2125Summary+formatT2125Csv" => {
            let rows: Vec<ExpenseReportRow> = de(inp, "rows")?;
            let s = build_t2125_summary(&rows, &pack);
            let csv = format_t2125_csv(&s);
            json!({ "summary": s, "csv": csv })
        }
        "buildGifiSummary+formatGifiCsv" => {
            let rows: Vec<ExpenseReportRow> = de(inp, "rows")?;
            let s = build_gifi_summary(&rows, &pack);
            let csv = format_gifi_csv(&s);
            json!({ "summary": s, "csv": csv })
        }
        "buildScheduleCSummary+formatScheduleCCsv" => {
            let rows: Vec<ScheduleCRow> = de(inp, "rows")?;
            let s = build_schedule_c_summary(&rows, &pack);
            let csv = format_schedule_c_csv(&s);
            json!({ "summary": s, "csv": csv })
        }
        "buildScheduleCIncomeSummary" => {
            let rows: Vec<ScheduleCRow> = de(inp, "rows")?;
            to(serde_json::to_value(build_schedule_c_income_summary(&rows)))?
        }
        "format1099NecCsv" => {
            let rows: Vec<NecRow> = de(&inp["rows"], "rows")?;
            json!(format_1099_nec_csv(&rows, inp.get("year").and_then(|v| v.as_i64()).unwrap_or(2026) as i32))
        }
        other => return Err(CoreError::invalid_input(format!("unknown golden fn '{other}' in '{file}'"))),
    })
}
