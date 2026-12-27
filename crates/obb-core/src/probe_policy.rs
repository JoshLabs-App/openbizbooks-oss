//! 用途：CFO 巡检探针策略管控（彻底关闭、暂停提醒、截至日期忽略旧账、金额门槛调节与一键撤销，随 OpLog 跨端同步）。

use crate::cfo_probes::{evaluate_cfo_probes_localized, CfoProbeAlert};
use crate::errors::CoreError;
use crate::money::Cents;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use crate::tools::common::{opt_bool, opt_str, parse_amount_cents, ToolContext};
use serde_json::{json, Map, Value};

pub const DEFAULT_MISSING_RECEIPT_THRESHOLD_CENTS: i64 = 10_000;

pub fn probe_policies_from_meta(meta: &Value) -> Map<String, Value> {
    meta.get("probePolicies")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default()
}

pub fn is_probe_suppressed(policies: &Map<String, Value>, probe_id: &str, as_of_date: &str) -> bool {
    if probe_id == "pending_ai_proposals" {
        return false;
    }
    let Some(p) = policies.get(probe_id).and_then(|v| v.as_object()) else {
        return false;
    };
    if p.get("muted").and_then(|v| v.as_bool()).unwrap_or(false) {
        return true;
    }
    if let Some(until) = p.get("snoozeUntil").and_then(|v| v.as_str()) {
        let u = until.trim();
        if !u.is_empty() && !as_of_date.trim().is_empty() && as_of_date <= u {
            return true;
        }
    }
    false
}

pub fn probe_ignore_through_date(policies: &Map<String, Value>, probe_id: &str) -> Option<String> {
    policies
        .get(probe_id)
        .and_then(|v| v.get("ignoreThroughDate"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub fn missing_receipt_threshold_cents(policies: &Map<String, Value>) -> i64 {
    policies
        .get("missing_receipt_audit")
        .and_then(|v| v.get("thresholdCents"))
        .and_then(|v| v.as_i64())
        .filter(|&c| c >= 100)
        .unwrap_or(DEFAULT_MISSING_RECEIPT_THRESHOLD_CENTS)
}

pub fn probe_label_zh(probe_id: &str) -> &'static str {
    match probe_id {
        "missing_receipt_audit" => "大额支出缺小票照片提醒",
        "duplicate_expense_suspect" => "疑似重复记账支出提醒",
        "mileage_no_recent_trips" => "近期未记行车里程提醒",
        "overdue_invoices" => "逾期未收发票催款提醒",
        "sales_tax_filing_due" => "销售税申报截止倒计时",
        "ca_gst_registration_threshold" => "GST/HST $30,000 登记线提醒",
        "draft_payroll_runs" => "工资单草稿待发放提醒",
        "upcoming_bills_and_reminders" => "近期到期账单提醒",
        "ungeocoded_client_addresses" => "客户地址待地图定位提醒",
        "project_budget_overrun" => "工程项目预算超支预警",
        "year_end_depreciation_reminder" => "年末固定资产折旧提醒",
        _ => "主动巡检卡片提醒",
    }
}

fn add_days_iso(iso: &str, days: i64) -> String {
    let parts: Vec<i32> = iso.split('-').filter_map(|p| p.parse::<i32>().ok()).collect();
    if parts.len() != 3 {
        return iso.to_string();
    }
    let (y, m, d) = (parts[0] as i64, parts[1] as i64, parts[2] as i64);
    // Civil-from-days / days-from-civil (Howard Hinnant algorithm, exact proleptic Gregorian)
    let y_adj = y - if m <= 2 { 1 } else { 0 };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let z = era * 146_097 + doe + days;
    let era2 = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe2 = z - era2 * 146_097;
    let yoe2 = (doe2 - doe2 / 1460 + doe2 / 36_524 - doe2 / 146_096) / 365;
    let y2 = yoe2 + era2 * 400;
    let doy2 = doe2 - (365 * yoe2 + yoe2 / 4 - yoe2 / 100);
    let mp = (5 * doy2 + 2) / 153;
    let d2 = doy2 - (153 * mp + 2) / 5 + 1;
    let m2 = mp + if mp < 10 { 3 } else { -9 };
    let y_final = y2 + if m2 <= 2 { 1 } else { 0 };
    format!("{y_final:04}-{m2:02}-{d2:02}")
}

pub fn resolve_probe_id(raw: &str, active_alerts: &[CfoProbeAlert]) -> Result<String, CoreError> {
    let s = raw.trim().to_lowercase();
    let known = [
        "missing_receipt_audit",
        "duplicate_expense_suspect",
        "mileage_no_recent_trips",
        "overdue_invoices",
        "sales_tax_filing_due",
        "ca_gst_registration_threshold",
        "draft_payroll_runs",
        "upcoming_bills_and_reminders",
        "ungeocoded_client_addresses",
        "project_budget_overrun",
        "year_end_depreciation_reminder",
    ];
    if known.contains(&s.as_str()) || s.starts_with("probe_") {
        return Ok(s);
    }
    if s.contains("receipt") || s.contains("小票") || s.contains("发票照片") || s.contains("收据") || s.contains("凭据") {
        return Ok("missing_receipt_audit".into());
    }
    if s.contains("dup") || s.contains("重复") || s.contains("查重") {
        return Ok("duplicate_expense_suspect".into());
    }
    if s.contains("mile") || s.contains("里程") || s.contains("行车") || s.contains("开车") {
        return Ok("mileage_no_recent_trips".into());
    }
    if s.contains("overdue") || s.contains("催款") || s.contains("逾期") || s.contains("欠款") {
        return Ok("overdue_invoices".into());
    }
    if s.contains("gst") || s.contains("30000") || s.contains("3万") || s.contains("登记") {
        return Ok("ca_gst_registration_threshold".into());
    }
    if s.contains("tax") || s.contains("报税") || s.contains("申报") {
        return Ok("sales_tax_filing_due".into());
    }
    if s.contains("payroll") || s.contains("工资") || s.contains("发薪") {
        return Ok("draft_payroll_runs".into());
    }
    if s.contains("bill") || s.contains("账单") || s.contains("周期") {
        return Ok("upcoming_bills_and_reminders".into());
    }
    if s.contains("map") || s.contains("地图") || s.contains("定位") || s.contains("地址") {
        return Ok("ungeocoded_client_addresses".into());
    }
    if s.contains("project") || s.contains("预算") || s.contains("工程") {
        return Ok("project_budget_overrun".into());
    }
    if s.contains("asset") || s.contains("折旧") {
        return Ok("year_end_depreciation_reminder".into());
    }
    if s.is_empty() || s == "auto" || s == "current" || s == "top" {
        if let Some(first) = active_alerts.iter().find(|a| a.probe_id != "pending_ai_proposals") {
            return Ok(first.probe_id.clone());
        }
        return Ok("missing_receipt_audit".into());
    }
    // If `raw` was fallback `source_ref` sentence without a known keyword, pick top active alert instead of erroring
    if raw.chars().count() > 6 || raw.contains('不') || raw.contains('别') || raw.contains("don't") {
        if let Some(first) = active_alerts.iter().find(|a| a.probe_id != "pending_ai_proposals") {
            return Ok(first.probe_id.clone());
        }
        return Ok("missing_receipt_audit".into());
    }
    Err(CoreError::with_recovery(
        "INVALID_INPUT",
        format!("unknown probe_id '{raw}'"),
        "Pass one of: missing_receipt_audit, duplicate_expense_suspect, mileage_no_recent_trips, overdue_invoices, sales_tax_filing_due, ca_gst_registration_threshold, draft_payroll_runs, or 'auto'.",
        None,
    ))
}

pub struct ProbePolicyUpdate<'a> {
    pub probe_id: &'a str,
    pub operation: &'a str,
    pub as_of_date: &'a str,
    pub through_date: Option<&'a str>,
    pub snooze_days: Option<i64>,
    pub snooze_until: Option<&'a str>,
    pub threshold_cents: Option<i64>,
    pub reason: &'a str,
    pub dry_run: bool,
    pub device_id: &'a str,
    pub now_iso: &'a str,
}

pub fn update_probe_policy(
    conn: &DbConn,
    book_id: &str,
    req: ProbePolicyUpdate<'_>,
) -> Result<Value, CoreError> {
    let raw_meta = conn
        .query_string("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?
        .ok_or_else(|| CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")))?;
    let mut meta: Map<String, Value> = serde_json::from_str(&raw_meta).unwrap_or_default();
    let active_before = evaluate_cfo_probes_localized(conn, book_id, req.as_of_date, Some("zh"))?;

    let op = req.operation.trim().to_lowercase();
    let mut policies = meta
        .get("probePolicies")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let mut history: Vec<Value> = meta
        .get("probePolicyHistory")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let (resolved_id, summary_zh) = if op == "undo" {
        let Some(prev) = history.pop() else {
            return Ok(json!({
                "bookId": book_id,
                "probeId": "",
                "operation": "undo",
                "undone": false,
                "summaryZh": "当前没有可撤销的提醒设置变更。",
                "canUndo": false,
                "remainingAlertsCount": active_before.len(),
            }));
        };
        policies = prev.as_object().cloned().unwrap_or_default();
        ("".to_string(), "已撤销上一次提醒设置变更，恢复原状。".to_string())
    } else if op == "restore_all" {
        history.push(Value::Object(policies.clone()));
        if history.len() > 10 {
            history.remove(0);
        }
        policies.clear();
        ("all".to_string(), "已重新开启全部主动巡检提醒。".to_string())
    } else {
        let pid = resolve_probe_id(req.probe_id, &active_before)?;
        let label = probe_label_zh(&pid);
        history.push(Value::Object(policies.clone()));
        if history.len() > 10 {
            history.remove(0);
        }
        let mut entry = policies
            .get(&pid)
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if let Some(matched) = active_before.iter().find(|a| a.probe_id == pid) {
            entry.insert("archivedTitle".into(), json!(matched.title));
            entry.insert("archivedSummary".into(), json!(matched.summary));
            entry.insert("archivedAmountCents".into(), json!(matched.amount_cents));
        }
        let display_title = entry
            .get("archivedTitle")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(label)
            .to_string();

        let msg = match op.as_str() {
            "mute" | "dismiss" | "off" | "disable" => {
                entry.insert("muted".into(), json!(true));
                entry.remove("snoozeUntil");
                format!("已将「{display_title}」移入归档区（不再提醒），随时可在「已归档提醒」中找回。")
            }
            "ignore_existing" | "ignore_history" | "acknowledge_existing" => {
                let cutoff = req
                    .through_date
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(req.as_of_date);
                entry.insert("muted".into(), json!(false));
                entry.remove("snoozeUntil");
                entry.insert("ignoreThroughDate".into(), json!(cutoff));
                format!("已将截至 {cutoff} 的存量旧账归档（不再提醒）；仅对之后新发生的记录继续提醒。")
            }
            "snooze" => {
                let until = match req.snooze_until.map(str::trim).filter(|s| !s.is_empty()) {
                    Some(u) => u.to_string(),
                    None => add_days_iso(req.as_of_date, req.snooze_days.unwrap_or(30).clamp(1, 365)),
                };
                entry.insert("muted".into(), json!(false));
                entry.insert("snoozeUntil".into(), json!(until));
                format!("已将「{display_title}」暂存归档，{until} 前不再提醒。")
            }
            "set_threshold" => {
                let cents = req.threshold_cents.ok_or_else(|| {
                    CoreError::invalid_input("threshold_cents or threshold_amount is required for set_threshold")
                })?;
                if cents < 100 {
                    return Err(CoreError::invalid_input("threshold must be at least $1.00 (100 cents)"));
                }
                entry.insert("muted".into(), json!(false));
                entry.remove("snoozeUntil");
                entry.insert("thresholdCents".into(), json!(cents));
                format!(
                    "已将「{label}」触发门槛调整为满 ${} 才提醒。",
                    Cents(cents).to_fixed2()
                )
            }
            "restore" | "enable" | "on" => {
                entry.clear();
                format!("已从归档区恢复「{label}」。")
            }
            other => {
                return Err(CoreError::with_recovery(
                    "INVALID_INPUT",
                    format!("unknown operation '{other}'"),
                    "Use one of: mute, ignore_existing, snooze, set_threshold, restore, restore_all, undo.",
                    None,
                ));
            }
        };

        if entry.is_empty() {
            policies.remove(&pid);
        } else {
            entry.insert("updatedAt".into(), json!(req.now_iso));
            if !req.reason.trim().is_empty() {
                entry.insert("reason".into(), json!(req.reason.trim()));
            }
            policies.insert(pid.clone(), Value::Object(entry));
        }
        (pid, msg)
    };

    if req.dry_run {
        return Ok(json!({
            "dryRun": true,
            "bookId": book_id,
            "probeId": resolved_id,
            "probeLabelZh": probe_label_zh(&resolved_id),
            "operation": op,
            "summaryZh": summary_zh,
            "policy": policies.get(&resolved_id).cloned().unwrap_or(Value::Null),
        }));
    }

    meta.insert("probePolicies".into(), Value::Object(policies.clone()));
    meta.insert("probePolicyHistory".into(), Value::Array(history.clone()));

    conn.in_transaction(|db| {
        db.execute(
            "UPDATE books SET metadata_json = ?, updated_at = ? WHERE id = ?",
            &[Value::Object(meta.clone()).to_string().into(), req.now_iso.into(), book_id.into()],
        )?;
        record_entity_mutation(db, book_id, "book", book_id, "upsert", req.device_id, req.now_iso)?;
        Ok(())
    })?;

    let active_after = evaluate_cfo_probes_localized(conn, book_id, req.as_of_date, Some("zh"))?;
    Ok(json!({
        "bookId": book_id,
        "probeId": resolved_id,
        "probeLabelZh": probe_label_zh(&resolved_id),
        "operation": op,
        "summaryZh": summary_zh,
        "policy": policies.get(&resolved_id).cloned().unwrap_or(Value::Null),
        "canUndo": !history.is_empty(),
        "beforeAlertsCount": active_before.len(),
        "remainingAlertsCount": active_after.len(),
    }))
}

pub fn get_probe_policies(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let raw = conn
        .query_string("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?
        .ok_or_else(|| CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")))?;
    let meta: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    let policies = probe_policies_from_meta(&meta);
    let can_undo = meta
        .get("probePolicyHistory")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    let mut keys: Vec<&String> = policies.keys().collect();
    keys.sort();
    let mut items: Vec<Value> = keys
        .into_iter()
        .map(|k| {
            let v = &policies[k];
            let muted = v.get("muted").and_then(|x| x.as_bool()).unwrap_or(false);
            let snooze = v.get("snoozeUntil").and_then(|x| x.as_str()).unwrap_or("");
            let through = v.get("ignoreThroughDate").and_then(|x| x.as_str()).unwrap_or("");
            let thr = v.get("thresholdCents").and_then(|x| x.as_i64());
            let archived_title = v.get("archivedTitle").and_then(|x| x.as_str()).unwrap_or("");
            let archived_summary = v.get("archivedSummary").and_then(|x| x.as_str()).unwrap_or("");
            let updated_at = v.get("updatedAt").and_then(|x| x.as_str()).unwrap_or("");
            let mut parts = Vec::new();
            if muted {
                parts.push("已归档 · 不再提醒".to_string());
            } else if !snooze.is_empty() {
                parts.push(format!("已归档 · 暂停至 {snooze}"));
            }
            if !through.is_empty() {
                parts.push(format!("已归档 {through} 及之前的旧账"));
            }
            if let Some(c) = thr {
                parts.push(format!("满 ${} 才提醒", Cents(c).to_fixed2()));
            }
            json!({
                "itemKind": "probe_policy",
                "probeId": k,
                "labelZh": probe_label_zh(k),
                "archivedTitle": if archived_title.is_empty() { probe_label_zh(k) } else { archived_title },
                "archivedSummary": archived_summary,
                "updatedAt": updated_at,
                "statusZh": if parts.is_empty() { "默认规则".to_string() } else { parts.join(" · ") },
                "policy": v,
            })
        })
        .collect();

    if let Some(dismissed_map) = meta.get("dismissedAudits").and_then(|v| v.as_object()) {
        let mut dkeys: Vec<&String> = dismissed_map.keys().collect();
        dkeys.sort();
        for dk in dkeys {
            let dv = &dismissed_map[dk];
            let dismissed_at = dv.get("dismissedAt").and_then(|x| x.as_str()).unwrap_or("");
            let reason = dv.get("reason").and_then(|x| x.as_str()).unwrap_or("");
            let (title_zh, sub_zh) = if let Some(rest) = dk.strip_prefix("dup:") {
                let segs: Vec<&str> = rest.split(':').collect();
                let dt = segs.first().copied().unwrap_or("");
                let cents: i64 = segs.get(1).and_then(|c| c.parse().ok()).unwrap_or(0);
                (
                    format!("{dt} 疑似重复支出（${}）", Cents(cents).to_fixed2()),
                    if reason.is_empty() { "已标为不是重复，归档不再提醒".to_string() } else { format!("已归档：{reason}") },
                )
            } else if let Some(tx_id) = dk.strip_prefix("missing_receipt:") {
                (
                    format!("单笔缺小票记录（{tx_id}）"),
                    if reason.is_empty() { "已归档不再提醒".to_string() } else { format!("已归档：{reason}") },
                )
            } else {
                (dk.to_string(), "已归档不再提醒".to_string())
            };
            items.push(json!({
                "itemKind": "dismissed_audit",
                "auditKey": dk,
                "probeId": dk,
                "labelZh": title_zh,
                "archivedTitle": title_zh,
                "archivedSummary": sub_zh,
                "updatedAt": dismissed_at,
                "statusZh": "已归档 · 不再提醒",
            }));
        }
    }

    Ok(json!({
        "bookId": book_id,
        "count": items.len(),
        "canUndo": can_undo,
        "items": items,
        "policies": policies,
    }))
}

pub fn manage_probe_alert_tool(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let op = opt_str(args, "operation").unwrap_or("mute");
    let reason = opt_str(args, "reason")
        .or_else(|| opt_str(args, "source_ref"))
        .unwrap_or("");
    let raw_probe = match opt_str(args, "probe_id").or_else(|| opt_str(args, "target_hint")) {
        Some(p) if !matches!(p.trim().to_lowercase().as_str(), "" | "auto" | "current" | "top") => p,
        _ if !reason.is_empty() => reason,
        _ => "auto",
    };
    let as_of = opt_str(args, "as_of").map(String::from).unwrap_or_else(|| ctx.today());
    let through_date = opt_str(args, "through_date");
    let snooze_until = opt_str(args, "snooze_until");
    let snooze_days = args.get("snooze_days").and_then(|v| v.as_i64());
    let threshold_cents = if let Some(v) = args.get("threshold_amount") {
        if v.is_null() { None } else { Some(parse_amount_cents(v, "threshold_amount")?) }
    } else {
        args.get("threshold_cents").and_then(|v| v.as_i64())
    };
    let dry_run = opt_bool(args, "dry_run", false);

    update_probe_policy(
        conn,
        book_id,
        ProbePolicyUpdate {
            probe_id: raw_probe,
            operation: op,
            as_of_date: &as_of,
            through_date,
            snooze_days,
            snooze_until,
            threshold_cents,
            reason,
            dry_run,
            device_id: &ctx.device_id,
            now_iso: &ctx.now_iso,
        },
    )
}
