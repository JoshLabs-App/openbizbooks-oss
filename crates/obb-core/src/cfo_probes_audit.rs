//! 用途：CFO 巡检审计忽略/恢复管理及高复杂度探针的数据库查询与中英文文案构造辅助。

use crate::errors::CoreError;
use crate::money::Cents;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde_json::{json, Map, Value};

pub(super) struct ProbeBody {
    pub(super) severity: String,
    pub(super) title: String,
    pub(super) summary: String,
    pub(super) amount_cents: i64,
    pub(super) suggested_tool: Option<String>,
    pub(super) details: Value,
}

fn load_book_metadata(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT metadata_json FROM books WHERE id = ?",
        &[book_id.into()],
    )?;
    let Some(row) = rows.pop() else {
        return Err(CoreError::not_found(
            "BOOK_NOT_FOUND",
            format!("book '{book_id}' not found"),
        ));
    };
    let raw = row
        .get("metadata_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    let mut meta: Value = serde_json::from_str(raw).unwrap_or_else(|_| json!({}));
    if !meta.is_object() {
        meta = json!({});
    }
    Ok(meta)
}

fn save_book_metadata(
    conn: &DbConn,
    book_id: &str,
    meta: &Value,
    device_id: &str,
    now_iso: &str,
) -> Result<(), CoreError> {
    conn.execute(
        "UPDATE books SET metadata_json = ?, updated_at = ? WHERE id = ?",
        &[meta.to_string().into(), now_iso.into(), book_id.into()],
    )?;
    record_entity_mutation(conn, book_id, "book", book_id, "upsert", device_id, now_iso)?;
    Ok(())
}

/// Marks a deterministic audit probe item (`dup:{date}:{total_cents}` or `missing_receipt:{tx_id}`)
/// as dismissed/normal in `books.metadata_json.dismissedAudits` and records a `book` OpLog mutation.
pub fn dismiss_audit_alert(
    conn: &DbConn,
    book_id: &str,
    audit_key: &str,
    reason: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let key = audit_key.trim();
    if key.is_empty() {
        return Err(CoreError::invalid_input("auditKey must not be empty"));
    }
    let clean_reason = reason.trim().to_string();
    conn.in_transaction(|db| {
        let mut meta = load_book_metadata(db, book_id)?;
        let dismissed = meta
            .as_object_mut()
            .unwrap()
            .entry("dismissedAudits")
            .or_insert_with(|| json!({}));
        if !dismissed.is_object() {
            *dismissed = json!({});
        }
        dismissed.as_object_mut().unwrap().insert(
            key.to_string(),
            json!({
                "dismissedAt": now_iso,
                "reason": clean_reason
            }),
        );
        save_book_metadata(db, book_id, &meta, device_id, now_iso)?;
        Ok(())
    })?;
    Ok(json!({
        "bookId": book_id,
        "auditKey": key,
        "dismissedAt": now_iso,
        "reason": clean_reason,
        "dismissed": true
    }))
}

/// Restores a previously dismissed audit item so the probe can alert again, and records a `book` OpLog mutation.
pub fn restore_audit_alert(
    conn: &DbConn,
    book_id: &str,
    audit_key: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let key = audit_key.trim();
    if key.is_empty() {
        return Err(CoreError::invalid_input("auditKey must not be empty"));
    }
    let restored = conn.in_transaction(|db| {
        let mut meta = load_book_metadata(db, book_id)?;
        let removed = meta
            .get_mut("dismissedAudits")
            .and_then(|v| v.as_object_mut())
            .map(|m| m.remove(key).is_some())
            .unwrap_or(false);
        if removed {
            save_book_metadata(db, book_id, &meta, device_id, now_iso)?;
        }
        Ok(removed)
    })?;
    Ok(json!({
        "bookId": book_id,
        "auditKey": key,
        "restored": restored
    }))
}

/// Lists all dismissed audit items stored in `books.metadata_json.dismissedAudits`.
pub fn list_dismissed_audits(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let meta = load_book_metadata(conn, book_id)?;
    let map = meta
        .get("dismissedAudits")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let mut keys: Vec<&String> = map.keys().collect();
    keys.sort();
    let items: Vec<Value> = keys
        .into_iter()
        .map(|k| {
            let entry = &map[k];
            json!({
                "auditKey": k,
                "dismissedAt": entry.get("dismissedAt").and_then(|v| v.as_str()).unwrap_or(""),
                "reason": entry.get("reason").and_then(|v| v.as_str()).unwrap_or("")
            })
        })
        .collect();
    Ok(json!({
        "bookId": book_id,
        "dismissedAudits": Value::Object(map),
        "items": items
    }))
}

pub(super) fn dismissed_map_from_meta(meta: &Value) -> Map<String, Value> {
    meta.get("dismissedAudits")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default()
}

pub(super) fn collect_sales_tax_due_probe(
    conn: &DbConn,
    book_id: &str,
    book: &Map<String, Value>,
    as_of_date: &str,
    zh: bool,
) -> Result<Option<ProbeBody>, CoreError> {
    let tax_reg = book.get("tax_registered").and_then(|v| v.as_i64()).unwrap_or(0) != 0;
    if !tax_reg {
        return Ok(None);
    }
    let freq = book.get("tax_reporting_period").and_then(|v| v.as_str()).unwrap_or("auto");
    let fye = book.get("fiscal_year_end_month").and_then(|v| v.as_i64()).unwrap_or(12) as u32;
    let form = book.get("legal_form").and_then(|v| v.as_str()).unwrap_or("sole_prop");
    let prev = crate::tax_calendar::filing_period(freq, fye, form, as_of_date, 1);
    let (q_from, q_to, due) = (prev.start.clone(), prev.end.clone(), prev.due.clone());
    let days_left = conn
        .query_i64("SELECT CAST(julianday(?) - julianday(?) AS INTEGER)", &[due.as_str().into(), as_of_date.into()])?
        .unwrap_or(-1);
    if !(0..=30).contains(&days_left) {
        return Ok(None);
    }
    let net = conn
        .query_i64(
            // Net cash owed across the separate filings: GST/HST (2200-1200),
            // QST (2210-1210) and PST (2220).
            r#"SELECT COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0)
               FROM transaction_lines tl
               JOIN transactions t ON t.id = tl.transaction_id
               JOIN accounts a ON a.id = tl.account_id
               WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ?
                 AND a.code IN ('2200', '1200', '2210', '1210', '2220')"#,
            &[book_id.into(), q_from.as_str().into(), q_to.as_str().into()],
        )?
        .unwrap_or(0);
    if net == 0 {
        return Ok(None);
    }
    let (title, summary) = if zh {
        let freq_zh = match prev.frequency {
            "monthly" => "按月",
            "quarterly" => "按季",
            "annual" => "按年",
            other => other,
        };
        (
            format!("{q_from} 至 {q_to} 消费税申报截止 {due}"),
            format!(
                "本期{} ${}，距离申报截止还剩 {days_left} 天（{freq_zh}申报{}）。",
                if net > 0 { "应缴税额" } else { "可退税额" },
                Cents(net.abs()).to_fixed2(),
                if prev.assumed { "，默认周期" } else { "" }
            ),
        )
    } else {
        (
            format!("Sales tax return for {q_from}..{q_to} due {due}"),
            format!(
                "Net sales tax {} ${} for the period; {days_left} day(s) left ({} filer{}).",
                if net > 0 { "payable" } else { "refund" },
                Cents(net.abs()).to_fixed2(),
                prev.frequency,
                if prev.assumed { ", assumed" } else { "" }
            ),
        )
    };
    Ok(Some(ProbeBody {
        severity: if days_left <= 7 { "action_required" } else { "warning" }.to_string(),
        title,
        summary,
        amount_cents: net,
        suggested_tool: Some("get_tax_and_cashflow_status".to_string()),
        details: json!({ "periodStart": q_from, "periodEnd": q_to, "dueDate": due, "daysLeft": days_left, "netPayableCents": net, "frequency": prev.frequency, "frequencyAssumed": prev.assumed }),
    }))
}

pub(super) fn collect_overdue_invoices_probe(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
    zh: bool,
) -> Result<Option<ProbeBody>, CoreError> {
    let overdue = conn.query_json_rows(
        r#"SELECT id, doc_number, due_date, (total_cents - paid_cents) AS owing_cents,
                  json_extract(payload_json, '$.customerName') AS customer_name,
                  CAST(julianday(?) - julianday(due_date) AS INTEGER) AS days_overdue
           FROM jm_module_docs
           WHERE book_id = ?
             AND module_id = 'mod-invoicing'
             AND doc_type = 'invoice'
             AND status IN ('issued', 'sent', 'partial')
             AND due_date IS NOT NULL
             AND due_date < ?
             AND total_cents > paid_cents
           ORDER BY owing_cents DESC, due_date ASC"#,
        &[as_of_date.into(), book_id.into(), as_of_date.into()],
    )?;
    if overdue.is_empty() {
        return Ok(None);
    }
    let mut sum_owing: i64 = 0;
    let mut doc_ids = Vec::with_capacity(overdue.len());
    let mut items = Vec::with_capacity(overdue.len());
    for row in &overdue {
        let owing = row.get("owing_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        sum_owing += owing;
        if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
            doc_ids.push(id.to_string());
        }
        items.push(json!({
            "docId": row.get("id"),
            "docNumber": row.get("doc_number"),
            "customerName": row.get("customer_name"),
            "dueDate": row.get("due_date"),
            "daysOverdue": row.get("days_overdue").and_then(|v| v.as_i64()).unwrap_or(0),
            "owingCents": owing
        }));
    }
    let (title, summary) = if zh {
        (
            format!("{} 张客户账单已逾期待催收", overdue.len()),
            format!(
                "截至 {as_of_date}，共有 ${} 应收款已过到期日，建议及时跟进。",
                Cents(sum_owing).to_fixed2()
            ),
        )
    } else {
        (
            format!("{} overdue invoice(s) need follow-up", overdue.len()),
            format!(
                "${} in overdue receivables past due as of {as_of_date}.",
                Cents(sum_owing).to_fixed2()
            ),
        )
    };
    Ok(Some(ProbeBody {
        severity: "action_required".to_string(),
        title,
        summary,
        amount_cents: sum_owing,
        suggested_tool: Some("query_ledger".to_string()),
        details: json!({
            "overdueCount": overdue.len(),
            "owingCents": sum_owing,
            "documentIds": doc_ids,
            "items": items
        }),
    }))
}

pub(super) fn collect_upcoming_bills_reminders_probe(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
    zh: bool,
) -> Result<Option<ProbeBody>, CoreError> {
    let horizon_7d = crate::tools::common::add_days(as_of_date, 7);
    let upcoming = conn.query_json_rows(
        r#"SELECT id, doc_type, doc_number, status, due_date, total_cents, paid_cents, summary,
                  json_extract(payload_json, '$.vendorName') AS vendor_name,
                  json_extract(payload_json, '$.title') AS rem_title,
                  json_extract(payload_json, '$.priority') AS priority,
                  CAST(julianday(due_date) - julianday(?) AS INTEGER) AS days_until
           FROM jm_module_docs
           WHERE book_id = ?
             AND module_id = 'mod-recurring'
             AND doc_type IN ('bill', 'reminder')
             AND status IN ('draft', 'issued', 'sent', 'partial')
             AND due_date IS NOT NULL
             AND due_date != ''
             AND due_date <= ?
             AND (
               (doc_type = 'bill' AND total_cents > paid_cents)
               OR (
                 doc_type = 'reminder'
                 AND COALESCE(json_extract(payload_json, '$.active'), 1) != 0
                 AND COALESCE(json_extract(payload_json, '$.completedAt'), '') = ''
               )
             )
           ORDER BY due_date ASC, (total_cents - paid_cents) DESC"#,
        &[as_of_date.into(), book_id.into(), horizon_7d.as_str().into()],
    )?;
    if upcoming.is_empty() {
        return Ok(None);
    }

    let mut sum_bill_owing: i64 = 0;
    let mut bill_count: usize = 0;
    let mut reminder_count: usize = 0;
    let mut overdue_count: usize = 0;
    let mut due_soon_count: usize = 0;
    let mut doc_ids = Vec::with_capacity(upcoming.len());
    let mut items = Vec::with_capacity(upcoming.len());
    for row in &upcoming {
        let doc_type = row.get("doc_type").and_then(|v| v.as_str()).unwrap_or("");
        let total = row.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let paid = row.get("paid_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let open = (total - paid).max(0);
        let days_until = row.get("days_until").and_then(|v| v.as_i64()).unwrap_or(0);
        let is_overdue = days_until < 0;
        if is_overdue {
            overdue_count += 1;
        } else {
            due_soon_count += 1;
        }
        if doc_type == "bill" {
            bill_count += 1;
            sum_bill_owing += open;
        } else {
            reminder_count += 1;
        }
        if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
            doc_ids.push(id.to_string());
        }
        let label = row
            .get("rem_title")
            .and_then(|v| v.as_str())
            .or_else(|| row.get("vendor_name").and_then(|v| v.as_str()))
            .or_else(|| row.get("summary").and_then(|v| v.as_str()))
            .unwrap_or("");
        items.push(json!({
            "docId": row.get("id"),
            "docType": doc_type,
            "docNumber": row.get("doc_number"),
            "status": row.get("status"),
            "label": label,
            "vendorName": row.get("vendor_name"),
            "dueDate": row.get("due_date"),
            "daysUntilDue": days_until,
            "isOverdue": is_overdue,
            "daysOverdue": if is_overdue { -days_until } else { 0 },
            "owingCents": if doc_type == "bill" { open } else { 0 },
            "amountCents": open,
            "priority": row.get("priority")
        }));
    }
    let severity = if overdue_count > 0 {
        "action_required"
    } else {
        "warning"
    };
    let (title, summary) = if zh {
        (
            format!(
                "{} 项近期或逾期应付/提醒：{} 笔账单、{} 条提醒",
                upcoming.len(),
                bill_count,
                reminder_count
            ),
            format!(
                "截至 {as_of_date}，已有 {overdue_count} 项逾期、{due_soon_count} 项将在 7 天内到期；未付账单合计 ${}。",
                Cents(sum_bill_owing).to_fixed2()
            ),
        )
    } else {
        (
            format!(
                "{} upcoming/overdue item(s): {} bill(s), {} reminder(s)",
                upcoming.len(),
                bill_count,
                reminder_count
            ),
            format!(
                "{} overdue and {} due within 7 days of {as_of_date}; unpaid bills total ${}.",
                overdue_count,
                due_soon_count,
                Cents(sum_bill_owing).to_fixed2()
            ),
        )
    };
    Ok(Some(ProbeBody {
        severity: severity.to_string(),
        title,
        summary,
        amount_cents: sum_bill_owing,
        suggested_tool: Some(if bill_count > 0 {
            "propose_pay_bill".to_string()
        } else {
            "query_ledger".to_string()
        }),
        details: json!({
            "totalCount": upcoming.len(),
            "billCount": bill_count,
            "reminderCount": reminder_count,
            "overdueCount": overdue_count,
            "dueSoonCount": due_soon_count,
            "owingCents": sum_bill_owing,
            "horizonDays": 7,
            "asOf": as_of_date,
            "documentIds": doc_ids,
            "items": items
        }),
    }))
}

pub(super) fn collect_ungeocoded_clients_probe(
    conn: &DbConn,
    book_id: &str,
    zh: bool,
) -> Result<Option<ProbeBody>, CoreError> {
    let pins = crate::clients_map::load_client_map_pins(conn, book_id)?;
    let miss_pins: Vec<_> = pins.iter().filter(|p| p.status == "miss").collect();
    if miss_pins.is_empty() {
        return Ok(None);
    }
    let (ok_count, _miss_count, fail_count) =
        crate::clients_map::count_client_map_pin_statuses(&pins);
    let contact_ids: Vec<&str> = miss_pins.iter().map(|p| p.id.as_str()).collect();
    let sample_names: Vec<&str> = miss_pins.iter().take(5).map(|p| p.name.as_str()).collect();
    let (title, summary) = if zh {
        (
            format!("{} 位客户地址待生成地图坐标", miss_pins.len()),
            format!(
                "共有 {} 个已填地址的联系人尚未缓存地图坐标（已缓存 {} 个，失败 {} 个）。",
                miss_pins.len(),
                ok_count,
                fail_count
            ),
        )
    } else {
        (
            format!(
                "{} client address(es) need map geocoding",
                miss_pins.len()
            ),
            format!(
                "{} contact(s) with addresses do not have cached map coordinates yet ({} cached, {} failed).",
                miss_pins.len(),
                ok_count,
                fail_count
            ),
        )
    };
    Ok(Some(ProbeBody {
        severity: "info".to_string(),
        title,
        summary,
        amount_cents: 0,
        suggested_tool: Some("list_client_map_pins".to_string()),
        details: json!({
            "missCount": miss_pins.len(),
            "okCount": ok_count,
            "failCount": fail_count,
            "totalWithAddress": pins.len(),
            "contactIds": contact_ids,
            "sampleNames": sample_names
        }),
    }))
}

pub(super) fn collect_project_budget_probe(
    conn: &DbConn,
    book_id: &str,
    zh: bool,
) -> Result<Option<ProbeBody>, CoreError> {
    let report = crate::projects::compute_project_profitability(conn, book_id, None)?;
    let flagged: Vec<_> = report
        .projects
        .into_iter()
        .filter(|p| {
            p.budget_cents > 0
                && p.doc_status != "void"
                && p.doc_status != "archived"
                && p.project_status != "cancelled"
                && crate::projects::is_budget_warning(p.cost_cents, p.budget_cents)
        })
        .collect();
    if flagged.is_empty() {
        return Ok(None);
    }
    let over_count = flagged.iter().filter(|p| p.over_budget).count();
    let total_cost: i64 = flagged.iter().map(|p| p.cost_cents).sum();
    let project_ids: Vec<&str> = flagged.iter().map(|p| p.project_id.as_str()).collect();
    let items: Vec<Value> = flagged
        .iter()
        .map(|p| {
            json!({
                "projectId": p.project_id,
                "docNumber": p.doc_number,
                "name": p.name,
                "budgetCents": p.budget_cents,
                "costCents": p.cost_cents,
                "revenueCents": p.revenue_cents,
                "grossProfitCents": p.gross_profit_cents,
                "budgetUsedBps": p.budget_used_bps,
                "overBudget": p.over_budget
            })
        })
        .collect();
    let severity = if over_count > 0 {
        "action_required"
    } else {
        "warning"
    };
    let (title, summary) = if zh {
        (
            format!("{} 个项目实际支出已达预算 85% 及以上", flagged.len()),
            format!(
                "共有 {} 个项目接近或超出预算（其中 {} 个已超支），当前累计支出 ${}。",
                flagged.len(),
                over_count,
                Cents(total_cost).to_fixed2()
            ),
        )
    } else {
        (
            format!("{} project(s) at or above 85% of budget", flagged.len()),
            format!(
                "{} project(s) reached >= 85% budget usage ({} over budget), with ${} in actual costs.",
                flagged.len(),
                over_count,
                Cents(total_cost).to_fixed2()
            ),
        )
    };
    Ok(Some(ProbeBody {
        severity: severity.to_string(),
        title,
        summary,
        amount_cents: total_cost,
        suggested_tool: Some("get_project_profitability".to_string()),
        details: json!({
            "thresholdPct": 85,
            "flaggedCount": flagged.len(),
            "overBudgetCount": over_count,
            "totalCostCents": total_cost,
            "projectIds": project_ids,
            "items": items
        }),
    }))
}

pub(super) fn collect_year_end_depreciation_probe(
    conn: &DbConn,
    book_id: &str,
    fye_month: u32,
    as_of_date: &str,
    zh: bool,
) -> Result<Option<ProbeBody>, CoreError> {
    let Some((y, m, d)) = crate::tools::common::parse_ymd(as_of_date) else {
        return Ok(None);
    };
    let fye_day_cur = crate::tools::common::days_in_month(y, fye_month);
    let (fye_y, fye_m, fye_d) = if m > fye_month || (m == fye_month && d > fye_day_cur) {
        (y + 1, fye_month, crate::tools::common::days_in_month(y + 1, fye_month))
    } else {
        (y, fye_month, fye_day_cur)
    };
    let days_until_fye = crate::tools::common::days_from_civil(fye_y, fye_m, fye_d)
        - crate::tools::common::days_from_civil(y, m, d);
    if !(0..=60).contains(&days_until_fye) {
        return Ok(None);
    }
    let assets = conn.query_json_rows(
        r#"SELECT id, doc_number, total_cents,
                  json_extract(payload_json, '$.name') AS asset_name,
                  json_extract(payload_json, '$.year1DeductionCents') AS y1_deduction_cents
           FROM jm_module_docs
           WHERE book_id = ?
             AND module_id = 'mod-assets'
             AND doc_type = 'fixed_asset'
             AND status NOT IN ('void', 'archived')
             AND COALESCE(json_extract(payload_json, '$.disposalDate'), '') = ''
           ORDER BY doc_date ASC"#,
        &[book_id.into()],
    )?;
    if assets.is_empty() {
        return Ok(None);
    }
    let mut total_cost_cents = 0i64;
    let mut est_deduction_cents = 0i64;
    let mut asset_ids = Vec::with_capacity(assets.len());
    for row in &assets {
        total_cost_cents += row
            .get("total_cents")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        est_deduction_cents += row
            .get("y1_deduction_cents")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
            asset_ids.push(id.to_string());
        }
    }
    let fye_date = format!("{fye_y:04}-{fye_m:02}-{fye_d:02}");
    let (title, summary) = if zh {
        (
            format!("{} 项固定资产年底折旧抵税提醒", assets.len()),
            format!(
                "财年将于 {fye_date} 结束（还剩 {days_until_fye} 天），名下 {} 项固定资产（原值 ${}）预计可申报折旧抵扣 ${}。",
                assets.len(),
                Cents(total_cost_cents).to_fixed2(),
                Cents(est_deduction_cents).to_fixed2()
            ),
        )
    } else {
        (
            format!("Year-end depreciation review for {} fixed asset(s)", assets.len()),
            format!(
                "Fiscal year ends {fye_date} ({days_until_fye} day(s) left); {} active asset(s) (cost ${}) have estimated depreciation deduction ${}.",
                assets.len(),
                Cents(total_cost_cents).to_fixed2(),
                Cents(est_deduction_cents).to_fixed2()
            ),
        )
    };
    Ok(Some(ProbeBody {
        severity: if days_until_fye <= 14 { "warning" } else { "info" }.to_string(),
        title,
        summary,
        amount_cents: est_deduction_cents,
        suggested_tool: Some("calculate_asset_depreciation".to_string()),
        details: json!({
            "assetCount": assets.len(),
            "totalCostCents": total_cost_cents,
            "estimatedDeductionCents": est_deduction_cents,
            "fiscalYearEndDate": fye_date,
            "daysUntilYearEnd": days_until_fye,
            "assetIds": asset_ids
        }),
    }))
}
