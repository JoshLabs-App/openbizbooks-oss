//! 用途：用户自定义 CFO 巡检探针（custom_probe）阈值求值、SQL/绑定指标计算与告警生成。

use crate::cfo_probes::{list_dismissed_audits, CfoProbeAlert};
use crate::errors::CoreError;
use crate::money::Cents;
use crate::sqlite::DbConn;
use crate::tools::common::parse_ymd;
use crate::wheel_sandbox::{eval_formula_sheet, run_readonly_sql};
use serde_json::{json, Map, Value};

fn format_usd_cents(cents: i64) -> String {
    let fixed = Cents(cents).to_fixed2();
    match fixed.strip_prefix('-') {
        Some(rest) => format!("-${rest}"),
        None => format!("${fixed}"),
    }
}

fn period_bounds(period: &str, as_of_date: &str) -> Result<(String, String), CoreError> {
    let (y, m, _) = parse_ymd(as_of_date).unwrap_or((2026, 11, 21));
    match period {
        "this_month" => Ok((format!("{y:04}-{m:02}-01"), as_of_date.to_string())),
        "this_quarter" => {
            let q_start = ((m - 1) / 3) * 3 + 1;
            Ok((format!("{y:04}-{q_start:02}-01"), as_of_date.to_string()))
        }
        "this_year" => Ok((format!("{y:04}-01-01"), as_of_date.to_string())),
        "all" => Ok(("0000-01-01".to_string(), "9999-12-31".to_string())),
        other => Err(CoreError::invalid_input(format!(
            "unsupported custom_probe period '{other}'; expected this_month, this_quarter, this_year, or all"
        ))),
    }
}

fn eval_metric_sql(conn: &DbConn, book_id: &str, sql: &str) -> Result<i64, CoreError> {
    let res = run_readonly_sql(conn, book_id, sql, Some(1))?;
    let Some(row0) = res.get("rows").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|v| v.as_object()) else {
        return Ok(0);
    };
    let cols: Vec<String> = res
        .get("columns")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|c| c.as_str().map(String::from)).collect())
        .unwrap_or_else(|| row0.keys().cloned().collect());

    let mut saw_null = false;
    for col in &cols {
        if let Some(v) = row0.get(col) {
            if let Some(n) = v.as_i64() {
                return Ok(n);
            }
            if let Some(f) = v.as_f64() {
                return Ok(f.round() as i64);
            }
            if v.is_null() {
                saw_null = true;
            }
        }
    }
    if saw_null || row0.is_empty() {
        Ok(0)
    } else {
        Err(CoreError::invalid_input("custom_probe metricSql must return a numeric column"))
    }
}

fn eval_metric_binding(conn: &DbConn, book_id: &str, title: &str, binding: &Value, as_of_date: &str) -> Result<i64, CoreError> {
    let mut b_obj: Map<String, Value> = binding
        .as_object()
        .cloned()
        .ok_or_else(|| CoreError::invalid_input("custom_probe metricBinding must be an object"))?;
    let kind = b_obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    if !matches!(kind, "expense_sum" | "income_sum" | "cash_balance" | "receivable_open" | "account_balance") {
        return Err(CoreError::invalid_input(format!("unsupported custom_probe metricBinding.kind '{kind}'")));
    }
    if let Some(period) = b_obj.get("period").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        let (from, to) = period_bounds(period, as_of_date)?;
        b_obj.entry("dateFrom".to_string()).or_insert_with(|| json!(from));
        b_obj.entry("dateTo".to_string()).or_insert_with(|| json!(to));
    }
    b_obj.insert("key".to_string(), json!("metric"));
    let sheet = json!({
        "title": title,
        "bindings": [Value::Object(b_obj)],
        "rows": [{ "key": "metric", "expr": "metric" }]
    });
    let evaluated = eval_formula_sheet(conn, book_id, &sheet, None)?;
    Ok(evaluated["rows"][0]["value"].as_i64().unwrap_or(0))
}

fn eval_probe_core(
    conn: &DbConn,
    book_id: &str,
    slug: &str,
    title: &str,
    spec: &Value,
    as_of_date: &str,
) -> Result<(bool, i64, i64, String, CfoProbeAlert), CoreError> {
    if !spec.is_object() {
        return Err(CoreError::invalid_input("custom_probe spec must be a JSON object"));
    }
    let actual_cents = if let Some(sql) = spec.get("metricSql").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        eval_metric_sql(conn, book_id, sql)?
    } else if let Some(binding) = spec.get("metricBinding") {
        eval_metric_binding(conn, book_id, title, binding, as_of_date)?
    } else {
        return Err(CoreError::invalid_input("custom_probe spec requires either metricSql or metricBinding"));
    };

    let threshold_cents = spec
        .get("thresholdCents")
        .or_else(|| spec.get("threshold_cents"))
        .and_then(|v| v.as_i64())
        .ok_or_else(|| CoreError::invalid_input("custom_probe requires integer spec.thresholdCents"))?;

    let op = spec.get("operator").and_then(|v| v.as_str()).unwrap_or("gt").trim();
    let triggered = match op {
        "gt" => actual_cents > threshold_cents,
        "gte" => actual_cents >= threshold_cents,
        "lt" => actual_cents < threshold_cents,
        "lte" => actual_cents <= threshold_cents,
        other => return Err(CoreError::invalid_input(format!("unsupported custom_probe operator '{other}'"))),
    };

    let severity = spec.get("severity").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or("warning");
    if !matches!(severity, "warning" | "action_required" | "info") {
        return Err(CoreError::invalid_input(format!("unsupported custom_probe severity '{severity}'")));
    }

    let alert_title = spec
        .get("alertTitle")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(title)
        .to_string();

    let tpl = spec
        .get("summaryTemplate")
        .or_else(|| spec.get("summary"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("当前 {value}，已触发预设预警线 {threshold}");
    let summary = tpl
        .replace("{value}", &format_usd_cents(actual_cents))
        .replace("{threshold}", &format_usd_cents(threshold_cents));

    let alert = CfoProbeAlert {
        probe_id: format!("custom_probe_{slug}"),
        module_id: "core".to_string(),
        severity: severity.to_string(),
        title: alert_title,
        summary,
        amount_cents: actual_cents,
        suggested_tool: Some(format!("custom_{slug}")),
        details: json!({
            "auditKey": format!("custom_probe:{slug}"),
            "slug": slug,
            "actualCents": actual_cents,
            "thresholdCents": threshold_cents,
            "operator": op
        }),
    };
    Ok((triggered, actual_cents, threshold_cents, op.to_string(), alert))
}

/// Evaluates a single `custom_probe` spec (used by `save_custom_tool` dry-run and `wheel.run`).
pub fn eval_single_custom_probe(
    conn: &DbConn,
    book_id: &str,
    slug: &str,
    title: &str,
    spec: &Value,
    as_of_date: &str,
) -> Result<Value, CoreError> {
    let (triggered, actual_cents, threshold_cents, op, alert) =
        eval_probe_core(conn, book_id, slug, title, spec, as_of_date)?;
    Ok(json!({
        "wheelKind": "custom_probe",
        "slug": slug,
        "triggered": triggered,
        "actualCents": actual_cents,
        "thresholdCents": threshold_cents,
        "operator": op,
        "alert": if triggered { serde_json::to_value(&alert).ok() } else { None },
        "previewAlert": alert
    }))
}

/// Evaluates all enabled `custom_probe` rows for a book, skipping dismissed audit keys.
pub fn evaluate_custom_probes(conn: &DbConn, book_id: &str, as_of_date: &str) -> Result<Vec<CfoProbeAlert>, CoreError> {
    let dismissed_val = list_dismissed_audits(conn, book_id)?;
    let dismissed_map = dismissed_val.get("dismissedAudits").and_then(|v| v.as_object());
    let rows = conn.query_json_rows(
        r#"SELECT slug, title, spec_json FROM ai_custom_tools
           WHERE book_id = ? AND wheel_kind = 'custom_probe' AND enabled = 1
           ORDER BY updated_at DESC, slug ASC"#,
        &[book_id.into()],
    )?;
    let mut out = Vec::new();
    for r in rows {
        let slug = r.get("slug").and_then(|v| v.as_str()).unwrap_or("");
        if slug.is_empty() || dismissed_map.map(|m| m.contains_key(&format!("custom_probe:{slug}"))).unwrap_or(false) {
            continue;
        }
        let title = r.get("title").and_then(|v| v.as_str()).unwrap_or(slug);
        let spec: Value = serde_json::from_str(r.get("spec_json").and_then(|v| v.as_str()).unwrap_or("{}")).unwrap_or_else(|_| json!({}));
        let (triggered, _, _, _, alert) = eval_probe_core(conn, book_id, slug, title, &spec, as_of_date)?;
        if triggered {
            out.push(alert);
        }
    }
    Ok(out)
}
