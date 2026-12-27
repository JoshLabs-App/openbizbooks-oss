//! 用途：Tier 0 只读工具（system.manifest 能力清单、流水聚合查询、单据详情与现金流/税况看板）。

use super::common::*;
use super::{available_tools, KERNEL_VERSION};
use crate::ai_proposals::{get_proposal, list_proposals};
use crate::cfo_probes::evaluate_cfo_probes_localized;
use crate::errors::CoreError;
use crate::ledger_db::snapshot_account_balances;
use crate::module_docs::{get_module_doc, ModuleDocView};
use crate::module_registry::{is_module_enabled, list_modules};
use crate::sqlite::{DbConn, SqlParam};
use serde_json::{json, Value};
use std::collections::HashMap;

fn balances_by_code(conn: &DbConn, book_id: &str) -> Result<HashMap<String, i64>, CoreError> {
    Ok(snapshot_account_balances(conn, book_id)?
        .into_values()
        .map(|(code, _name, bal)| (code, bal))
        .collect())
}

fn month_bounds(date: &str) -> (String, String) {
    let (y, m, _) = parse_ymd(date).unwrap_or((1970, 1, 1));
    (format!("{y:04}-{m:02}-01"), format!("{y:04}-{m:02}-{:02}", days_in_month(y, m)))
}

fn quarter_bounds(date: &str) -> (String, String) {
    let (y, m, _) = parse_ymd(date).unwrap_or((1970, 1, 1));
    let qs = ((m - 1) / 3) * 3 + 1;
    let qe = qs + 2;
    (format!("{y:04}-{qs:02}-01"), format!("{y:04}-{qe:02}-{:02}", days_in_month(y, qe)))
}

/// Period containing `date`: "month" | "quarter" | "year".
pub(crate) fn period_bounds(kind: &str, date: &str) -> (String, String) {
    let (y, _, _) = parse_ymd(date).unwrap_or((1970, 1, 1));
    match kind {
        "month" => month_bounds(date),
        "year" => (format!("{y:04}-01-01"), format!("{y:04}-12-31")),
        _ => quarter_bounds(date),
    }
}

fn previous_comparable(kind: &str, from: &str, as_of: &str) -> (String, String) {
    let (prev_from, prev_to) = period_bounds(kind, &add_days(from, -1));
    let elapsed = date_diff_days(from, as_of).max(0);
    let candidate = add_days(&prev_from, elapsed);
    let to = if candidate.as_str() > prev_to.as_str() { prev_to } else { candidate };
    (prev_from, to)
}

fn date_diff_days(from: &str, to: &str) -> i64 {
    let a = parse_ymd(from).map(|(y, m, d)| days_from_civil(y, m, d)).unwrap_or(0);
    let b = parse_ymd(to).map(|(y, m, d)| days_from_civil(y, m, d)).unwrap_or(0);
    b - a
}

/// Integer basis-point change (12.34% = 1234); None when the base is zero.
fn change_bps(current: i64, previous: i64) -> Option<i64> {
    if previous == 0 { return None; }
    let delta = (current - previous) as i128 * 10_000;
    let base = previous.unsigned_abs() as i128;
    // round half away from zero
    let q = (delta.abs() + base / 2) / base;
    Some(if delta < 0 { -(q as i64) } else { q as i64 })
}

/// Last day of the month after `period_end` (quarterly GST/HST/VAT filing convention).
fn filing_due_after(period_end: &str) -> String {
    let next = add_days(period_end, 1);
    month_bounds(&next).1
}

/// CA corporations whose fiscal year does not end in December report on a fiscal-year basis;
/// every other book keeps the calendar year.
fn custom_fiscal_end_month(book: &BookProfile) -> Option<u32> {
    if book.country.eq_ignore_ascii_case("CA")
        && book.legal_form.eq_ignore_ascii_case("corporation")
        && (1..=11).contains(&book.fiscal_year_end_month)
    {
        Some(book.fiscal_year_end_month)
    } else {
        None
    }
}

/// The fiscal year "this year" refers to. The just-closed year stays current through the six-month
/// filing window after its year end (matching the tax tab); afterwards the newly started year is used.
fn reporting_fiscal_year(fy_end: u32, as_of: &str) -> i32 {
    let (y, m, _) = parse_ymd(as_of).unwrap_or((1970, 1, 1));
    let cur_fy = if m > fy_end { y as i32 + 1 } else { y as i32 };
    let closed_due_idx = (cur_fy - 1) * 12 + (fy_end as i32 - 1) + 6;
    let cur_idx = y as i32 * 12 + (m as i32 - 1);
    if cur_idx <= closed_due_idx {
        cur_fy - 1
    } else {
        cur_fy
    }
}

fn expense_by_account(conn: &DbConn, book_id: &str, from: &str, to: &str) -> Result<HashMap<String, (String, i64)>, CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT a.code AS code, a.name AS name, COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0) AS net
           FROM transaction_lines tl
           JOIN transactions t ON t.id = tl.transaction_id
           JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ? AND a.kind = 'expense'
             AND a.sub_kind != 'non_operating'
           GROUP BY a.code, a.name"#,
        &[book_id.into(), from.into(), to.into()],
    )?;
    Ok(rows.into_iter().map(|r| (row_str(&r, "code"), (row_str(&r, "name"), row_i64(&r, "net")))).collect())
}

pub(crate) fn revenue_expense(conn: &DbConn, book_id: &str, from: &str, to: &str) -> Result<(i64, i64), CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT a.kind AS kind, COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0) AS net
           FROM transaction_lines tl
           JOIN transactions t ON t.id = tl.transaction_id
           JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ?
             AND a.kind IN ('revenue', 'expense')
           GROUP BY a.kind"#,
        &[book_id.into(), from.into(), to.into()],
    )?;
    let mut rev = 0;
    let mut exp = 0;
    for r in rows {
        match row_str(&r, "kind").as_str() {
            "revenue" => rev = row_i64(&r, "net"),
            "expense" => exp = -row_i64(&r, "net"),
            _ => {}
        }
    }
    Ok((rev, exp))
}

fn liquidity_and_receivable_totals(conn: &DbConn, book_id: &str, ar_gl_cents: i64) -> Result<(i64, i64, i64), CoreError> {
    let cash = conn.query_i64(
        r#"SELECT COALESCE(SUM(balance_cents), 0) FROM accounts
           WHERE book_id = ? AND archived = 0 AND kind = 'asset'
             AND (sub_kind IN ('bank', 'cash') OR code = '1000')"#,
        &[book_id.into()],
    )?.unwrap_or(0);
    let card = conn.query_i64(
        r#"SELECT COALESCE(SUM(balance_cents), 0) FROM accounts
           WHERE book_id = ? AND archived = 0 AND kind = 'liability'
             AND (sub_kind = 'credit_card' OR code = '2000')"#,
        &[book_id.into()],
    )?.unwrap_or(0);
    let open_docs_ar = conn.query_i64(
        r#"SELECT COALESCE(SUM(total_cents - paid_cents), 0) FROM jm_module_docs
           WHERE book_id = ? AND doc_type = 'invoice' AND status IN ('issued','sent','partial')
             AND total_cents > paid_cents"#,
        &[book_id.into()],
    )?.unwrap_or(0);
    Ok((cash, card, ar_gl_cents.max(open_docs_ar)))
}

/// 每条提醒配一个「下一步该调哪个工具」，外部 AI 不必自己猜：先读后改，写类一律出确认卡。
fn suggested_actions(alerts: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for a in alerts {
        let id = a.get("probeId").or_else(|| a.get("probe_id")).and_then(|v| v.as_str()).unwrap_or("");
        let (tool, args, zh) = match id {
            "pending_ai_proposals" => ("list_pending_proposals", json!({}), "有待确认的卡片：请老板在 App 里逐张确认或驳回"),
            "overdue_invoices" => ("query_ledger", json!({ "scope": "documents", "doc_type": "invoice", "open_only": true }), "看哪些发票已逾期，再决定怎么催款"),
            "duplicate_expense_suspect" => ("query_ledger", json!({ "scope": "transactions", "entry_kind": "expense", "limit": 50 }), "核对疑似重复的支出；确认重复后用 void_entry 提作废（老板确认）"),
            "missing_receipt_audit" => ("query_ledger", json!({ "scope": "transactions", "entry_kind": "expense", "limit": 50 }), "找出没有小票的支出，请老板补小票"),
            "sales_tax_filing_due" => ("get_tax_and_cashflow_status", json!({ "period": "quarter" }), "查看本期应交销售税和申报到期日"),
            "mileage_no_recent_trips" => ("propose_mileage_trip", json!({}), "最近没有里程记录：如有出行可补记（老板确认）"),
            "draft_payroll_runs" => ("query_ledger", json!({ "scope": "documents", "doc_type": "pay_run", "status": "draft" }), "有未完成的发薪单草稿"),
            "year_end_depreciation_reminder" => ("calculate_asset_depreciation", json!({}), "年底前核对固定资产折旧"),
            "project_budget_overrun" => ("get_project_profitability", json!({}), "项目预算已超支：查看项目利润"),
            _ => continue,
        };
        out.push(json!({ "probeId": id, "tool": tool, "args": args, "zh": zh }));
    }
    out
}

pub fn get_system_manifest(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let as_of = date_arg(args, "as_of", ctx)?;
    let (_, regional_rate) = crate::ledger_db::default_sales_tax_rate_for_book(conn, book_id)?;
    let bal = balances_by_code(conn, book_id)?;
    let b = |c: &str| bal.get(c).copied().unwrap_or(0);
    let (cash_cents, card_cents, receivable_cents) = liquidity_and_receivable_totals(conn, book_id, b("1100"))?;
    let (m_from, m_to) = month_bounds(&as_of);
    let (rev, exp) = revenue_expense(conn, book_id, &m_from, &m_to)?;
    let pending = list_proposals(conn, book_id, Some("pending"))?.len();

    let alerts: Vec<Value> = evaluate_cfo_probes_localized(conn, book_id, &as_of, opt_str(args, "locale"))?
        .into_iter()
        .map(|a| serde_json::to_value(a).unwrap_or_default())
        .collect();

    let enabled: Vec<Value> = list_modules(conn, book_id, true)?
        .into_iter()
        .map(|m| json!({ "id": m.module_id, "name": m.name, "kind": m.kind, "version": m.version }))
        .collect();
    let enabled_ids: Vec<String> = enabled.iter().filter_map(|m| m["id"].as_str().map(String::from)).collect();
    let installable: Vec<Value> = ctx
        .catalog
        .iter()
        .filter(|c| !enabled_ids.contains(&c.spec.id))
        .map(|c| {
            let tools: Vec<Value> = c.spec.tools.as_array().cloned().unwrap_or_default()
                .into_iter().filter_map(|t| t.get("name").cloned()).collect();
            let brief_sum: String = c.summary.chars().take(32).collect();
            json!({ "id": c.spec.id, "name": c.spec.name, "summary": brief_sum, "addsTools": tools })
        })
        .collect();

    let include_schemas = opt_bool(args, "include_schemas", false);
    let raw_tools = available_tools(conn, book_id, &ctx.caller)?;
    let tools: Vec<Value> = raw_tools
        .into_iter()
        .map(|t| {
            if include_schemas {
                t
            } else if t.get("origin").and_then(|v| v.as_str()) != Some("core") {
                let desc = t.get("description").and_then(|v| v.as_str()).unwrap_or("");
                let brief = desc.split('.').next().unwrap_or(desc).chars().take(64).collect::<String>();
                json!({ "name": t["name"], "tier": t["tier"], "origin": t["origin"], "brief": brief })
            } else {
                json!({ "name": t["name"], "tier": t["tier"], "origin": t["origin"] })
            }
        })
        .collect();
    let mut adaptations = crate::self_evolve::read_ui_adaptations(conn, book_id)?;
    if let Some(obj) = adaptations.as_object_mut() {
        obj.remove("history");
    }

    let meta_raw = conn.query_string("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?.unwrap_or_default();
    let meta_val: Value = serde_json::from_str(&meta_raw).unwrap_or_else(|_| json!({}));
    let ind = meta_val.get("profile").and_then(|p| p.get("industry")).and_then(|v| v.as_str()).unwrap_or("");
    let trade_lbl = meta_val.get("profile").and_then(|p| p.get("tradeLabel")).and_then(|v| v.as_str()).unwrap_or("");
    let mut suggested = suggested_actions(&alerts);
    let due = crate::tools::lifecycle::due_reminder_count(conn, book_id, &as_of);
    if due > 0 {
        suggested.push(json!({ "probeId": "reminders_due", "tool": "list_reminders", "args": { "due_on_or_before": as_of }, "zh": format!("有 {due} 条提醒到期") }));
    }
    Ok(json!({
        "schemaVersion": 1,
        "kernel": { "name": "obb-core", "version": KERNEL_VERSION },
        "asOf": as_of,
        "book": {
            "id": book.id, "name": book.name, "country": book.country, "region": book.region,
            "currency": book.currency, "legalForm": book.legal_form,
            "taxRegistered": book.tax_registered, "taxMethod": book.tax_method,
            "taxReportingPeriod": book.tax_reporting_period, "activeTaxpack": book.active_taxpack_id,
            "isOfficialTaxpack": crate::taxpack::is_official_taxpack_for_book(conn, book_id)?.0,
            "defaultSalesTaxRate": if book.tax_registered { regional_rate } else { 0.0 },
            "industry": ind, "tradeLabel": trade_lbl
        },
        "snapshot": {
            "cashCents": cash_cents,
            "creditCardOwingCents": card_cents,
            "receivableCents": receivable_cents,
            "payableCents": b("2100"),
            "salesTaxPayableCents": b("2200"),
            "taxRecoverableCents": b("1200"),
            "qstPayableCents": b("2210"), "qstRecoverableCents": b("1210"), "pstPayableCents": b("2220"),
            "monthToDate": { "from": m_from, "to": m_to, "revenueCents": rev, "expenseCents": exp, "netCents": rev - exp },
            "pendingProposals": pending
        },
        "alerts": alerts,
        "suggestedActions": suggested,
        "modules": { "enabled": enabled, "installable": installable },
        "tools": tools,
        "adaptations": adaptations,
        "rules": [
            "All money is kernel integer cents; never compute arithmetic.",
            "Writes stage proposals for in-app owner confirm; resolve_proposal is owner-only.",
            "Colours: income_green, expense_red, tax_blue. Follow recoveryHint on error."
        ],
        "notSupportedYet": ["邀请会计成为账本成员：暂不支持，只能分享会计链接（可批注/下载，见 CPA 协作）"]
    }))
}

fn tx_color(entry_kind: &str) -> &'static str {
    match entry_kind {
        "income" | "payment" => "income_green",
        "expense" | "mileage" | "payroll" | "bill" | "bill_payment" => "expense_red",
        _ => "neutral",
    }
}

fn doc_json(doc: &ModuleDocView) -> Value {
    let mut v = serde_json::to_value(doc).unwrap_or_default();
    if let Some(o) = v.as_object_mut() {
        o.insert("openCents".into(), json!(doc.total_cents - doc.paid_cents));
        o.insert("total".into(), json!(money(doc.total_cents)));
    }
    v
}

/// `query_ledger` with `group_by`: income / expense totals (net of sales tax, from revenue and
/// expense account lines of posted entries) per month, per account ("category") or per
/// counterparty (contact, else memo). Same filters as the plain transaction query.
fn group_transactions(conn: &DbConn, book_id: &str, args: &Value) -> Result<Value, CoreError> {
    let group_by = opt_str(args, "group_by").unwrap_or("month");
    let (key_sql, label_sql) = match group_by {
        "month" => ("substr(t.date, 1, 7)", "substr(t.date, 1, 7)"),
        "category" => ("a.code", "a.name"),
        "counterparty" => (
            "COALESCE(NULLIF(c.name, ''), NULLIF(t.memo, ''), '(none)')",
            "COALESCE(NULLIF(c.name, ''), NULLIF(t.memo, ''), '(none)')",
        ),
        other => return Err(CoreError::with_recovery(
            "INVALID_ARGUMENT", format!("unknown group_by '{other}'"),
            "Use group_by month, category or counterparty.", None,
        )),
    };
    let mut params: Vec<SqlParam> = vec![book_id.into()];
    let mut sql = format!(
        r#"SELECT {key_sql} AS gkey, MIN({label_sql}) AS glabel,
                  COALESCE(SUM(CASE WHEN a.kind = 'revenue' THEN tl.credit_cents - tl.debit_cents ELSE 0 END), 0) AS income,
                  COALESCE(SUM(CASE WHEN a.kind = 'expense' THEN tl.debit_cents - tl.credit_cents ELSE 0 END), 0) AS expense,
                  COUNT(DISTINCT t.id) AS cnt
           FROM transactions t
           JOIN transaction_lines tl ON tl.transaction_id = t.id
           JOIN accounts a ON a.id = tl.account_id
           LEFT JOIN contacts c ON c.id = t.contact_id
           WHERE t.book_id = ? AND t.status = 'posted' AND a.kind IN ('revenue', 'expense')"#
    );
    if let Some(d) = opt_str(args, "date_from") { sql.push_str(" AND t.date >= ?"); params.push(d.into()); }
    if let Some(d) = opt_str(args, "date_to") { sql.push_str(" AND t.date <= ?"); params.push(d.into()); }
    if let Some(k) = opt_str(args, "entry_kind") { sql.push_str(" AND t.entry_kind = ?"); params.push(k.into()); }
    if let Some(t) = opt_str(args, "text").map(|t| format!("%{}%", t.to_lowercase())) {
        sql.push_str(" AND (lower(t.memo) LIKE ? OR lower(COALESCE(c.name, '')) LIKE ? OR lower(a.name) LIKE ?)");
        for _ in 0..3 { params.push(t.as_str().into()); }
    }
    if let Some(code) = opt_str(args, "account") { sql.push_str(" AND a.code = ?"); params.push(code.into()); }
    sql.push_str(" GROUP BY gkey");
    sql.push_str(if group_by == "month" { " ORDER BY gkey ASC" } else { " ORDER BY (income + expense) DESC, gkey ASC" });
    let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(50).clamp(1, 200);
    sql.push_str(" LIMIT ?");
    params.push(limit.into());
    let rows = conn.query_json_rows(&sql, &params)?;
    let (mut ti, mut te) = (0i64, 0i64);
    let groups: Vec<Value> = rows.iter().map(|r| {
        let (i, e) = (row_i64(r, "income"), row_i64(r, "expense"));
        ti += i; te += e;
        json!({ "key": row_str(r, "gkey"), "label": row_str(r, "glabel"), "incomeCents": i, "expenseCents": e, "netCents": i - e, "count": row_i64(r, "cnt") })
    }).collect();
    Ok(json!({
        "scope": "transactions", "groupBy": group_by, "count": groups.len(),
        "totals": { "incomeCents": ti, "expenseCents": te, "netCents": ti - te },
        "groups": groups,
        "note": "Amounts are net of sales tax (revenue / expense account lines of posted entries)."
    }))
}

pub fn query_ledger(conn: &DbConn, book_id: &str, args: &Value, _ctx: &ToolContext) -> Result<Value, CoreError> {
    book_profile(conn, book_id)?;
    let scope = opt_str(args, "scope").unwrap_or("transactions");
    let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(50).clamp(1, 200);
    let text = opt_str(args, "text").map(|t| format!("%{}%", t.to_lowercase()));
    let mut params: Vec<SqlParam> = vec![book_id.into()];

    match scope {
        "transactions" if opt_str(args, "group_by").is_some() => group_transactions(conn, book_id, args),
        "transactions" => {
            let mut sql = String::from(
                r#"SELECT t.id, t.date, t.created_at, t.status, t.memo, t.entry_kind, t.total_cents, t.tax_cents,
                          t.contact_id, c.name AS contact_name, t.source_module_id, t.source_doc_id,
                          t.drive_file_id, t.source_proposal_id, t.provenance_json,
                          COALESCE((SELECT a.code FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                           WHERE tl.transaction_id = t.id AND a.kind IN ('expense', 'revenue') ORDER BY (tl.debit_cents + tl.credit_cents) DESC LIMIT 1),
                           (SELECT a.code FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                           WHERE tl.transaction_id = t.id AND a.kind IN ('asset', 'liability', 'equity') AND a.code NOT IN ('1000', '1200', '2000', '2200') AND a.sub_kind NOT IN ('bank', 'cash', 'credit_card')
                           ORDER BY (tl.debit_cents + tl.credit_cents) DESC LIMIT 1)) AS category_code,
                          COALESCE((SELECT a.name FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                           WHERE tl.transaction_id = t.id AND a.kind IN ('expense', 'revenue') ORDER BY (tl.debit_cents + tl.credit_cents) DESC LIMIT 1),
                           (SELECT a.name FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                           WHERE tl.transaction_id = t.id AND a.kind IN ('asset', 'liability', 'equity') AND a.code NOT IN ('1000', '1200', '2000', '2200') AND a.sub_kind NOT IN ('bank', 'cash', 'credit_card')
                           ORDER BY (tl.debit_cents + tl.credit_cents) DESC LIMIT 1)) AS category_name,
                          (SELECT a.code FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                           WHERE tl.transaction_id = t.id AND a.kind IN ('asset', 'liability', 'equity') AND a.code != '1200' AND a.code != '2200'
                           ORDER BY CASE WHEN a.sub_kind IN ('bank', 'cash', 'credit_card') OR a.code IN ('1000', '2000') THEN 0 ELSE 1 END, (tl.debit_cents + tl.credit_cents) DESC LIMIT 1) AS account_code,
                          (SELECT a.name FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                           WHERE tl.transaction_id = t.id AND a.kind IN ('asset', 'liability', 'equity') AND a.code != '1200' AND a.code != '2200'
                           ORDER BY CASE WHEN a.sub_kind IN ('bank', 'cash', 'credit_card') OR a.code IN ('1000', '2000') THEN 0 ELSE 1 END, (tl.debit_cents + tl.credit_cents) DESC LIMIT 1) AS account_name
                   FROM transactions t LEFT JOIN contacts c ON c.id = t.contact_id
                   WHERE t.book_id = ?"#,
            );
            if let Some(d) = opt_str(args, "date_from") { sql.push_str(" AND t.date >= ?"); params.push(d.into()); }
            if let Some(d) = opt_str(args, "date_to") { sql.push_str(" AND t.date <= ?"); params.push(d.into()); }
            if let Some(s) = opt_str(args, "status") { sql.push_str(" AND t.status = ?"); params.push(s.into()); }
            if let Some(k) = opt_str(args, "entry_kind") { sql.push_str(" AND t.entry_kind = ?"); params.push(k.into()); }
            if let Some(t) = &text {
                sql.push_str(" AND (lower(t.memo) LIKE ? OR lower(COALESCE(c.name, '')) LIKE ?)");
                params.push(t.as_str().into());
                params.push(t.as_str().into());
            }
            if let Some(a) = opt_str(args, "account") {
                sql.push_str(" AND EXISTS (SELECT 1 FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id WHERE tl.transaction_id = t.id AND a.code = ?)");
                params.push(a.into());
            }
            if let Some(sd) = opt_str(args, "source_doc_id") { sql.push_str(" AND t.source_doc_id = ?"); params.push(sd.into()); }
            if let Some(ci) = opt_str(args, "cost_invoice_id") { sql.push_str(" AND json_extract(t.provenance_json, '$.costInvoiceId') = ?"); params.push(ci.into()); }
            if let Some(ct) = opt_str(args, "contract_id") { sql.push_str(" AND json_extract(t.provenance_json, '$.contractId') = ?"); params.push(ct.into()); }
            sql.push_str(" ORDER BY t.date DESC, t.created_at DESC LIMIT ?");
            params.push(limit.into());
            let rows = conn.query_json_rows(&sql, &params)?;
            let (mut income, mut expense) = (0i64, 0i64);
            let items: Vec<Value> = rows.iter().map(|r| {
                let kind = row_str(r, "entry_kind");
                let total = row_i64(r, "total_cents");
                let posted = row_str(r, "status") == "posted";
                if posted {
                    match tx_color(&kind) { "income_green" => income += total, "expense_red" => expense += total, _ => {} }
                }
                let prov: Value = serde_json::from_str(&row_str(r, "provenance_json")).unwrap_or_else(|_| json!({}));
                json!({
                    "id": row_str(r, "id"), "date": row_str(r, "date"), "createdAt": row_str(r, "created_at"),
                    "status": row_str(r, "status"),
                    "entryKind": kind, "memo": row_str(r, "memo"), "contact": r.get("contact_name"),
                    "categoryCode": row_str(r, "category_code"), "categoryName": row_str(r, "category_name"),
                    "accountCode": row_str(r, "account_code"), "accountName": row_str(r, "account_name"),
                    "totalCents": total, "taxCents": row_i64(r, "tax_cents"), "total": money(total),
                    "colorRole": tx_color(&kind),
                    "driveFileId": r.get("drive_file_id"), "sourceModuleId": r.get("source_module_id"),
                    "sourceDocId": r.get("source_doc_id"), "sourceProposalId": r.get("source_proposal_id"),
                    "costInvoiceId": prov.get("costInvoiceId"), "contractId": prov.get("contractId"), "bookKind": prov.get("bookKind"),
                    "allowedActions": ["get_document_detail"],
                    "lockedReason": if posted {
                        "Posted journal entries are immutable. If it came from a module document, use propose_document_transition (revert_to_draft or void) on that document."
                    } else { "Voided entry; kept for audit." }
                })
            }).collect();
            Ok(json!({
                "scope": "transactions", "count": items.len(),
                "totals": { "incomeCents": income, "expenseCents": expense, "income": money(income), "expense": money(expense) },
                "items": items
            }))
        }
        "documents" => {
            let mut sql = String::from("SELECT id FROM jm_module_docs WHERE book_id = ?");
            if let Some(m) = opt_str(args, "module_id") { sql.push_str(" AND module_id = ?"); params.push(m.into()); }
            if let Some(d) = opt_str(args, "doc_type") { sql.push_str(" AND doc_type = ?"); params.push(d.into()); }
            if let Some(s) = opt_str(args, "status") { sql.push_str(" AND status = ?"); params.push(s.into()); }
            if let Some(d) = opt_str(args, "date_from") { sql.push_str(" AND doc_date >= ?"); params.push(d.into()); }
            if let Some(d) = opt_str(args, "date_to") { sql.push_str(" AND doc_date <= ?"); params.push(d.into()); }
            if opt_bool(args, "open_only", false) {
                sql.push_str(" AND status IN ('issued','sent','partial') AND total_cents > paid_cents");
            }
            if let Some(t) = &text {
                sql.push_str(" AND (lower(summary) LIKE ? OR lower(doc_number) LIKE ? OR lower(payload_json) LIKE ?)");
                for _ in 0..3 { params.push(t.as_str().into()); }
            }
            sql.push_str(" ORDER BY doc_date DESC, created_at DESC LIMIT ?");
            params.push(limit.into());
            let ids = conn.query_json_rows(&sql, &params)?;
            let (mut total, mut open) = (0i64, 0i64);
            let mut items = Vec::with_capacity(ids.len());
            for r in ids {
                if let Some(doc) = get_module_doc(conn, book_id, &row_str(&r, "id"))? {
                    if doc.status != "void" && doc.status != "draft" {
                        total += doc.total_cents;
                        open += doc.total_cents - doc.paid_cents;
                    }
                    items.push(doc_json(&doc));
                }
            }
            Ok(json!({
                "scope": "documents", "count": items.len(),
                "totals": { "totalCents": total, "openCents": open, "total": money(total), "open": money(open) },
                "items": items
            }))
        }
        other => Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("unknown scope '{other}'"),
            "Use scope 'transactions' or 'documents'.",
            None,
        )),
    }
}

pub fn get_document_detail(conn: &DbConn, book_id: &str, args: &Value, _ctx: &ToolContext) -> Result<Value, CoreError> {
    let id = req_str(args, "id")?;
    let mut tx = conn.query_json_rows("SELECT * FROM transactions WHERE id = ? AND book_id = ?", &[id.into(), book_id.into()])?;
    if let Some(t) = tx.pop() {
        let lines = conn.query_json_rows(
            r#"SELECT tl.line_no, a.code, a.name, tl.debit_cents, tl.credit_cents, tl.tax_code,
                      tl.tax_rate_bps, tl.description
               FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
               WHERE tl.transaction_id = ? ORDER BY tl.line_no"#,
            &[id.into()],
        )?;
        let provenance: Value = serde_json::from_str(&row_str(&t, "provenance_json")).unwrap_or_default();
        return Ok(json!({
            "entityType": "transaction",
            "transaction": t,
            "lines": lines,
            "provenance": provenance,
            "driveFileId": t.get("drive_file_id"),
            "colorRole": tx_color(&row_str(&t, "entry_kind")),
            "allowedActions": ["query_ledger"],
            "lockedReason": "Posted journal entries are immutable."
        }));
    }
    if let Some(doc) = get_module_doc(conn, book_id, id)? {
        let posted = match &doc.posted_transaction_id {
            Some(pid) => conn.query_json_rows(
                r#"SELECT a.code, a.name, tl.debit_cents, tl.credit_cents
                   FROM transaction_lines tl JOIN accounts a ON a.id = tl.account_id
                   WHERE tl.transaction_id = ? ORDER BY tl.line_no"#,
                &[pid.as_str().into()],
            )?,
            None => vec![],
        };
        return Ok(json!({
            "entityType": "module_doc",
            "document": doc_json(&doc),
            "postedLines": posted,
            "driveFileId": doc.drive_file_id
        }));
    }
    if let Some(p) = get_proposal(conn, book_id, id)? {
        return Ok(json!({ "entityType": "proposal", "proposal": p }));
    }
    Err(CoreError::with_recovery(
        "DOCUMENT_NOT_FOUND",
        format!("no transaction, document or proposal '{id}' in this book"),
        "Find the id with query_ledger (scope transactions or documents) or list_pending_proposals.",
        Some("query_ledger"),
    ))
}

pub fn get_tax_and_cashflow_status(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let as_of = date_arg(args, "as_of", ctx)?;
    // Sales-tax period follows the book's filing frequency (tax_calendar); explicit dates override.
    let filing = crate::tax_calendar::filing_period(&book.tax_reporting_period, book.fiscal_year_end_month, &book.legal_form, &as_of, 0);
    let p_from = match opt_str(args, "period_start") { Some(_) => date_arg(args, "period_start", ctx)?, None => filing.start.clone() };
    let p_to = match opt_str(args, "period_end") { Some(_) => date_arg(args, "period_end", ctx)?, None => filing.end.clone() };

    let rows = conn.query_json_rows(
        r#"SELECT a.code AS code, COALESCE(SUM(tl.credit_cents), 0) AS cr, COALESCE(SUM(tl.debit_cents), 0) AS dr
           FROM transaction_lines tl
           JOIN transactions t ON t.id = tl.transaction_id
           JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ?
             AND a.code IN ('2200', '1200', '2210', '1210', '2220')
           GROUP BY a.code"#,
        &[book_id.into(), p_from.as_str().into(), p_to.as_str().into()],
    )?;
    // GST/HST (2200/1200) is the federal return; QST (2210/1210) and PST (2220) file separately.
    let (mut collected, mut itc) = (0i64, 0i64);
    let (mut qst_collected, mut itr, mut pst_collected) = (0i64, 0i64, 0i64);
    for r in rows {
        match row_str(&r, "code").as_str() {
            "2200" => collected = row_i64(&r, "cr") - row_i64(&r, "dr"),
            "1200" => itc = row_i64(&r, "dr") - row_i64(&r, "cr"),
            "2210" => qst_collected = row_i64(&r, "cr") - row_i64(&r, "dr"),
            "1210" => itr = row_i64(&r, "dr") - row_i64(&r, "cr"),
            "2220" => pst_collected = row_i64(&r, "cr") - row_i64(&r, "dr"),
            _ => {}
        }
    }
    let legacy = crate::sales_tax::legacy_tax_totals(conn, book_id, &p_from, &p_to)?;
    // Profit & loss: `period` (month|quarter|year, default quarter) to date, compared with the
    // same elapsed days of the previous period. Explicit period_start/end keep the old behaviour.
    let pl_kind = opt_str(args, "period").unwrap_or("quarter");
    if !matches!(pl_kind, "month" | "quarter" | "year") {
        return Err(CoreError::with_recovery("INVALID_ARGUMENT", format!("period must be month, quarter or year, got {pl_kind}"),
            "Use period=\"month\", \"quarter\" or \"year\".", None));
    }
    let explicit = opt_str(args, "period_start").is_some() || opt_str(args, "period_end").is_some();
    let fy_end = custom_fiscal_end_month(&book);
    let requested_year = args
        .get("year")
        .and_then(|v| v.as_i64())
        .filter(|v| (1900..=2100).contains(v))
        .map(|v| v as i32);
    // "今年" must use the book's fiscal year for a CA corporation with a non-December year end,
    // and the tax-return P&L basis (non-operating items out, deductible + meals honoured), so the
    // dashboard, the ledger overview and the tax tab all show the same auditable number.
    let (pl_from, pl_to, pl_fy) = if explicit {
        (p_from.clone(), p_to.clone(), None)
    } else if pl_kind == "year" {
        if let Some(end_month) = fy_end {
            let fy = requested_year.unwrap_or_else(|| reporting_fiscal_year(end_month, &as_of));
            let (fs, fe) = crate::cfo_export::fiscal_year_bounds(end_month, fy);
            let to = if as_of.as_str() >= fs.as_str() && as_of.as_str() < fe.as_str() {
                as_of.clone()
            } else {
                fe.clone()
            };
            (fs, to, Some(fy))
        } else if let Some(y) = requested_year {
            (format!("{y:04}-01-01"), format!("{y:04}-12-31"), None)
        } else {
            let (f, t) = period_bounds("year", &as_of);
            (f, if as_of.as_str() < t.as_str() { as_of.clone() } else { t }, None)
        }
    } else {
        let (f, t) = period_bounds(pl_kind, &as_of);
        (f, if as_of.as_str() < t.as_str() { as_of.clone() } else { t }, None)
    };
    let (rev, exp) = crate::cfo_export::taxable_profit_for_period(conn, book_id, &pl_from, &pl_to)?;
    let (prev_from, prev_to) = if let (Some(fy), Some(end_month)) = (pl_fy, fy_end) {
        let (pfs, pfe) = crate::cfo_export::fiscal_year_bounds(end_month, fy - 1);
        let elapsed = date_diff_days(&pl_from, &pl_to).max(0);
        let candidate = add_days(&pfs, elapsed);
        let to = if candidate.as_str() > pfe.as_str() { pfe } else { candidate };
        (pfs, to)
    } else {
        previous_comparable(pl_kind, &pl_from, &pl_to)
    };
    let (prev_rev, prev_exp) = crate::cfo_export::taxable_profit_for_period(conn, book_id, &prev_from, &prev_to)?;
    let cur_by = expense_by_account(conn, book_id, &pl_from, &pl_to)?;
    let prev_by = expense_by_account(conn, book_id, &prev_from, &prev_to)?;
    let mut drivers: Vec<(String, String, i64, i64)> = cur_by.keys().chain(prev_by.keys()).cloned()
        .collect::<std::collections::BTreeSet<_>>().into_iter()
        .map(|code| {
            let (name, cur) = cur_by.get(&code).cloned().unwrap_or_else(|| (prev_by.get(&code).map(|x| x.0.clone()).unwrap_or_default(), 0));
            let prev = prev_by.get(&code).map(|x| x.1).unwrap_or(0);
            (code, name, cur, prev)
        })
        .filter(|d| d.2 != d.3)
        .collect();
    drivers.sort_by(|a, b| (b.2 - b.3).abs().cmp(&(a.2 - a.3).abs()).then(a.0.cmp(&b.0)));
    let expense_drivers: Vec<Value> = drivers.into_iter().take(3).map(|(code, name, cur, prev)| json!({
        "code": code, "name": name, "currentCents": cur, "previousCents": prev, "deltaCents": cur - prev
    })).collect();
    let filing_due = if opt_str(args, "period_start").is_some() || opt_str(args, "period_end").is_some() {
        filing_due_after(&p_to)
    } else {
        filing.due.clone()
    };

    let mileage = if is_module_enabled(conn, book_id, "mod-mileage")? {
        let year = &as_of[..4];
        let docs = conn.query_json_rows(
            r#"SELECT payload_json, total_cents FROM jm_module_docs
               WHERE book_id = ? AND module_id = 'mod-mileage' AND doc_type = 'mileage_claim'
                 AND status IN ('issued', 'archived') AND substr(doc_date, 1, 4) = ?"#,
            &[book_id.into(), year.into()],
        )?;
        let mut dist = 0.0f64;
        let mut cents = 0i64;
        let mut unit = String::from(if book.country == "US" { "mile" } else { "km" });
        for d in &docs {
            let p: Value = serde_json::from_str(&row_str(d, "payload_json")).unwrap_or_default();
            dist += p.get("distance").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if let Some(u) = p.get("unit").and_then(|v| v.as_str()) { unit = u.to_string(); }
            cents += row_i64(d, "total_cents");
        }
        json!({ "enabled": true, "year": year, "trips": docs.len(), "distance": (dist * 100.0).round() / 100.0, "unit": unit, "deductionCents": cents, "deduction": money(cents) })
    } else {
        json!({ "enabled": false, "hint": "Install mod-mileage via propose_module_toggle to track vehicle deductions." })
    };

    let bal = balances_by_code(conn, book_id)?;
    let b = |c: &str| bal.get(c).copied().unwrap_or(0);
    let horizon = add_days(&as_of, 30);
    let ar_rows = conn.query_json_rows(
        r#"SELECT
             COALESCE(SUM(CASE WHEN due_date >= ? AND due_date <= ? THEN total_cents - paid_cents END), 0) AS due_soon,
             COALESCE(SUM(CASE WHEN due_date < ? THEN total_cents - paid_cents END), 0) AS overdue
           FROM jm_module_docs
           WHERE book_id = ? AND doc_type = 'invoice' AND status IN ('issued','sent','partial')
             AND total_cents > paid_cents"#,
        &[as_of.as_str().into(), horizon.as_str().into(), as_of.as_str().into(), book_id.into()],
    )?;
    let (due_soon, overdue) = ar_rows.first().map(|r| (row_i64(r, "due_soon"), row_i64(r, "overdue"))).unwrap_or((0, 0));
    let (cash, card, receivable) = liquidity_and_receivable_totals(conn, book_id, b("1100"))?;
    let projected = cash - card + due_soon;
    let tax_set_aside: i64 = if book.tax_registered {
        (collected - itc).max(0) + (qst_collected - itr).max(0) + pst_collected.max(0)
    } else { 0 };
    let safe_to_spend: i64 = cash - card - tax_set_aside;

    let gst_threshold = if book.country == "CA" && !book.tax_registered {
        let rev_rows = conn.query_json_rows(
            r#"SELECT t.date, tl.credit_cents
               FROM transaction_lines tl
               INNER JOIN transactions t ON t.id = tl.transaction_id
               INNER JOIN accounts a ON a.id = tl.account_id
               WHERE t.book_id = ? AND t.status = 'posted' AND a.kind = 'revenue' AND a.sub_kind != 'non_operating' AND tl.credit_cents > 0"#,
            &[book_id.into()],
        )?;
        let entries: Vec<crate::tax_engine::RevenueEntry> = rev_rows
            .into_iter()
            .map(|r| crate::tax_engine::RevenueEntry {
                date: row_str(&r, "date"),
                amount: crate::money::Cents(row_i64(&r, "credit_cents")).to_dollars(),
            })
            .collect();
        let pack = crate::taxpack::active_taxpack();
        let status = crate::tax_engine::compute_gst_threshold_status(&entries, &as_of, &pack);
        let rolling_cents = crate::money::Cents::from_dollars(status.rolling_total).0;
        let threshold_cents = crate::money::Cents::from_dollars(status.threshold).0;
        json!({
            "rollingRevenueCents": rolling_cents,
            "thresholdCents": threshold_cents,
            "remainingCents": (threshold_cents - rolling_cents).max(0),
            "percentOfThreshold": status.percent_of_threshold,
            "approaching": status.approaching,
            "mustRegister": status.must_register
        })
    } else {
        Value::Null
    };

    let acc_rows = conn.query_json_rows(
        "SELECT code, name, kind, sub_kind, balance_cents FROM accounts WHERE book_id = ? AND archived = 0 ORDER BY code ASC",
        &[book_id.into()],
    )?;
    let account_balances: Vec<Value> = acc_rows
        .iter()
        .filter_map(|r| {
            let code = row_str(r, "code");
            let bal_cents = row_i64(r, "balance_cents");
            if bal_cents != 0 || code == "1000" || code == "2000" || code == "2200" {
                Some(json!({
                    "code": code,
                    "name": row_str(r, "name"),
                    "kind": row_str(r, "kind"),
                    "subKind": r.get("sub_kind"),
                    "balanceCents": bal_cents
                }))
            } else {
                None
            }
        })
        .collect();

    let dup_groups = crate::duplicate_expenses::list_duplicate_expense_groups(conn, book_id)?;
    let duplicate_suspects = json!({
        "groupCount": dup_groups.len(),
        "redundantCents": dup_groups.iter().map(|g| g.redundant_total_cents).sum::<i64>(),
        "groups": dup_groups.iter().take(5).map(|g| json!({
            "date": g.date, "count": g.count, "eachCents": g.total_cents,
            "redundantCents": g.redundant_total_cents, "label": g.label, "categories": g.categories
        })).collect::<Vec<_>>()
    });

    // Receivables aging by due date (open invoices only).
    let aging_rows = conn.query_json_rows(
        r#"SELECT
             COALESCE(SUM(CASE WHEN due_date IS NULL OR due_date >= ? THEN total_cents - paid_cents END), 0) AS not_due,
             COALESCE(SUM(CASE WHEN due_date < ? AND julianday(?) - julianday(due_date) <= 30 THEN total_cents - paid_cents END), 0) AS d30,
             COALESCE(SUM(CASE WHEN julianday(?) - julianday(due_date) > 30 AND julianday(?) - julianday(due_date) <= 60 THEN total_cents - paid_cents END), 0) AS d60,
             COALESCE(SUM(CASE WHEN julianday(?) - julianday(due_date) > 60 THEN total_cents - paid_cents END), 0) AS d61
           FROM jm_module_docs
           WHERE book_id = ? AND doc_type = 'invoice' AND status IN ('issued','sent','partial') AND total_cents > paid_cents"#,
        &[as_of.as_str().into(), as_of.as_str().into(), as_of.as_str().into(), as_of.as_str().into(), as_of.as_str().into(), as_of.as_str().into(), book_id.into()],
    )?;
    let ag = aging_rows.first().cloned().unwrap_or_default();
    let aging = json!({ "notDueCents": row_i64(&ag, "not_due"), "overdue1To30Cents": row_i64(&ag, "d30"),
        "overdue31To60Cents": row_i64(&ag, "d60"), "overdue61PlusCents": row_i64(&ag, "d61") });

    // Optional weekly cash series: 13 weeks back (actual bank balance at each date) and 13 weeks
    // forward (cash - card owing + open invoices due by then, paid on time; same rule as the 30-day figure).
    let series = if opt_bool(args, "include_series", false) {
        let mut history = Vec::with_capacity(14);
        for w in (0..=13).rev() {
            let d = add_days(&as_of, -7 * w);
            let later = conn.query_i64(
                r#"SELECT COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0)
                   FROM transaction_lines tl JOIN transactions t ON t.id = tl.transaction_id JOIN accounts a ON a.id = tl.account_id
                   WHERE t.book_id = ? AND t.status = 'posted'
                     AND a.archived = 0 AND a.kind = 'asset' AND (a.sub_kind IN ('bank', 'cash') OR a.code = '1000')
                     AND t.date > ?"#,
                &[book_id.into(), d.as_str().into()],
            )?.unwrap_or(0);
            history.push(json!({ "date": d, "cashCents": cash - later }));
        }
        let mut forecast = Vec::with_capacity(13);
        let mut low: Option<(String, i64)> = None;
        for w in 1..=13 {
            let d = add_days(&as_of, 7 * w);
            let due_by = conn.query_i64(
                r#"SELECT COALESCE(SUM(total_cents - paid_cents), 0) FROM jm_module_docs
                   WHERE book_id = ? AND doc_type = 'invoice' AND status IN ('issued','sent','partial')
                     AND total_cents > paid_cents AND due_date >= ? AND due_date <= ?"#,
                &[book_id.into(), as_of.as_str().into(), d.as_str().into()],
            )?.unwrap_or(0);
            let v = cash - card + due_by;
            if low.as_ref().map_or(true, |(_, lv)| v < *lv) { low = Some((d.clone(), v)); }
            forecast.push(json!({ "date": d, "projectedCashCents": v }));
        }
        json!({
            "history": history, "forecast": forecast,
            "forecastLow": low.map(|(d, v)| json!({ "date": d, "projectedCashCents": v })),
            "assumptions": "history = bank account 1000 balance at each date; forecast = cash - credit card owing + open invoices due by that date (paid on time). Future expenses and overdue invoices are not included."
        })
    } else { Value::Null };

    Ok(json!({
        "book": { "country": book.country, "region": book.region, "currency": book.currency, "taxRegistered": book.tax_registered, "taxMethod": book.tax_method, "isOfficialTaxpack": crate::taxpack::is_official_taxpack_for_book(conn, book_id)?.0 },
        "salesTax": {
            "periodStart": p_from, "periodEnd": p_to,
            "collectedCents": collected, "inputTaxCreditsCents": itc, "netPayableCents": collected - itc,
            "collected": money(collected), "inputTaxCredits": money(itc), "netPayable": money(collected - itc),
            "qstCollectedCents": qst_collected, "qstItrCents": itr, "qstNetPayableCents": qst_collected - itr,
            "qstCollected": money(qst_collected), "qstItr": money(itr), "qstNetPayable": money(qst_collected - itr),
            "pstCollectedCents": pst_collected, "pstCollected": money(pst_collected),
            "legacyCombinedTaxCents": legacy.combined_cents, "legacyMealsItcCents": legacy.meals_itc_cents,
            "legacyEntryCount": legacy.entry_count,
            "legacyNote": if legacy.combined_cents != 0 || legacy.meals_itc_cents != 0 {
                "Some entries in this period were posted before sales tax was split by component (PST/QST inside the GST/HST figures, or meals ITC at 100%). They are flagged, not rewritten; restate them before filing." } else { "" },
            "filingDueDate": filing_due,
            "filingFrequency": filing.frequency, "filingFrequencyAssumed": filing.assumed,
            "filingDueAssumption": if filing.assumed { "Filing frequency not set on the book: assumed quarterly (due the last day of the month after the quarter)." } else { "From the book's filing frequency (monthly/quarterly: one month after period end; annual: three months after fiscal year end, sole proprietor with December year end: June 15)." },
            "gstThreshold": gst_threshold,
            "colorRole": "tax_blue",
            "note": if book.tax_registered { "Regular method; net = tax collected - ITCs posted in the period." } else { "Book is not tax-registered: no tax is collected and purchase tax is expensed." }
        },
        "profitAndLoss": {
            "period": if explicit { "custom" } else { pl_kind },
            "periodStart": pl_from, "periodEnd": pl_to,
            "fiscalYear": pl_fy, "taxBasis": true,
            "revenueCents": rev, "expenseCents": exp, "netCents": rev - exp,
            "previous": {
                "periodStart": prev_from, "periodEnd": prev_to,
                "revenueCents": prev_rev, "expenseCents": prev_exp, "netCents": prev_rev - prev_exp
            },
            "changeBps": {
                "revenue": change_bps(rev, prev_rev), "expense": change_bps(exp, prev_exp), "net": change_bps(rev - exp, prev_rev - prev_exp)
            },
            "expenseDrivers": expense_drivers,
            "note": "Tax-return basis: non_operating accounts excluded, deductible/meals_percent applied, unposted mileage included; a CA corporation's year is its fiscal year. previous = same number of elapsed days in the previous period; changeBps is null when the previous value is 0."
        },
        "mileage": mileage,
        "cashflow": {
            "asOf": as_of,
            "cashCents": cash, "creditCardOwingCents": card,
            "receivableCents": receivable, "payableCents": b("2100"), "salesTaxPayableBalanceCents": b("2200"),
            "taxSetAsideCents": tax_set_aside,
            "safeToSpendCents": safe_to_spend,
            "safeToSpend": money(safe_to_spend),
            "receivableDueNext30DaysCents": due_soon, "receivableOverdueCents": overdue,
            "projectedCash30DaysCents": projected, "projectedCash30Days": money(projected),
            "assumptions": "projected = cash - credit card owing + invoices due within 30 days (paid on time). Overdue invoices and future expenses are excluded.",
            "receivableAging": aging
        },
        "accountBalances": account_balances,
        "duplicateSuspects": duplicate_suspects,
        "cashSeries": series
    }))
}
