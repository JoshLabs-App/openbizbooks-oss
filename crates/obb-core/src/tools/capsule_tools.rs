//! 用途：已启用业务胶囊注入的语义工具总入口与发票/里程工具处理器。
//! Kernel handlers for capsule-injected tools (only reachable when the capsule is enabled):
//! `invoicing.propose_invoice` (mod-invoicing), `mileage.propose_trip` (mod-mileage),
//! `recurring.propose_recurring_or_bill` & `recurring.propose_pay_bill` (mod-recurring),
//! `payroll.propose_employee` & `payroll.propose_pay_run` (mod-payroll),
//! `clients_map.list_pins` & `clients_map.save_geocode` (mod-clients-map),
//! `projects.*` (mod-projects), `assets.*` (mod-assets).

#[path = "capsule_contracts.rs"]
mod contracts;
#[path = "capsule_payroll.rs"]
mod payroll;
#[path = "capsule_projects_assets.rs"]
mod projects_assets;
#[path = "capsule_recurring_map.rs"]
mod recurring_map;

pub use contracts::{compute_doc_lines_and_taxes, convert_contract_to_invoice, propose_contract};
pub use payroll::{propose_employee, propose_pay_run};
pub use projects_assets::{
    calculate_asset_depreciation, get_project_profitability, propose_fixed_asset, propose_project,
};
pub use recurring_map::{
    list_client_map_pins, propose_pay_bill, propose_recurring_or_bill, save_client_geocode,
};

use super::common::*;
use crate::errors::CoreError;
use crate::ledger_db::resolve_account_meta;
use crate::module_docs::get_module_doc;
use crate::money::Cents;
use crate::sqlite::DbConn;
use crate::tax_engine::{calc_mileage_deduction_with_schedule, get_mileage_schedule_on};
use crate::taxpack::{active_taxpack, sha256_hex};
use serde_json::{json, Value};

/// Next sequential number `PREFIX-0001`, considering existing documents and pending proposals.
pub(super) fn next_doc_number(conn: &DbConn, book_id: &str, doc_type: &str, tool: &str, prefix: &str) -> Result<String, CoreError> {
    let mut max_n = 0i64;
    let parse = |s: &str| -> i64 {
        s.strip_prefix(&format!("{prefix}-")).and_then(|n| n.parse::<i64>().ok()).unwrap_or(0)
    };
    for r in conn.query_json_rows(
        "SELECT doc_number FROM jm_module_docs WHERE book_id = ? AND doc_type = ?",
        &[book_id.into(), doc_type.into()],
    )? {
        max_n = max_n.max(parse(&row_str(&r, "doc_number")));
    }
    for r in conn.query_json_rows(
        "SELECT payload_json FROM ai_proposals WHERE book_id = ? AND tool_name = ? AND status = 'pending'",
        &[book_id.into(), tool.into()],
    )? {
        let p: Value = serde_json::from_str(&row_str(&r, "payload_json")).unwrap_or_default();
        if let Some(n) = p.get("docNumber").and_then(|v| v.as_str()) {
            max_n = max_n.max(parse(n));
        }
    }
    Ok(format!("{prefix}-{:04}", max_n + 1))
}

pub(super) fn stable_doc_id(prefix: &str, book_id: &str, idem: &str) -> String {
    format!("{prefix}_{}", &sha256_hex(format!("{book_id}:{idem}").as_bytes())[..16])
}

pub(super) fn contact_by_name(conn: &DbConn, book_id: &str, name: &str) -> Result<Option<String>, CoreError> {
    conn.query_string(
        "SELECT id FROM contacts WHERE book_id = ? AND lower(name) = lower(?) LIMIT 1",
        &[book_id.into(), name.into()],
    )
}

pub(super) fn resolve_account_code(conn: &DbConn, book_id: &str, r: &str, role: &str) -> Result<String, CoreError> {
    resolve_account_meta(conn, book_id, r).map(|m| m.code).map_err(|_| {
        CoreError::with_recovery(
            "ACCOUNT_NOT_FOUND",
            format!("{role} account '{r}' does not exist in this book"),
            "Use a valid chart code: 1000 bank, 2000 credit card, 2100 accounts payable, 4000 sales, 8810 office supplies, 8811 software, 9270 other.",
            None,
        )
    })
}

pub fn propose_invoice(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;
    let customer = req_str(args, "customer")?;
    let date = date_arg(args, "date", ctx)?;
    let terms = args.get("terms_days").and_then(|v| v.as_i64()).unwrap_or(30).max(0);
    let due = match opt_str(args, "due_date") { Some(_) => date_arg(args, "due_date", ctx)?, None => add_days(&date, terms) };

    let raw_lines = args.get("lines").and_then(|v| v.as_array()).filter(|a| !a.is_empty()).ok_or_else(|| {
        CoreError::with_recovery("INVALID_INPUT", "invoice needs at least one line",
            "Pass lines: [{description, quantity, unit_price}]; the kernel computes amounts.", None)
    })?;
    let prices_include_tax = opt_bool(args, "prices_include_tax", false);
    let tax_exempt = opt_bool(args, "tax_exempt", false);
    let (lines, subtotal, tax, total, default_bps, tax_summaries) = compute_doc_lines_and_taxes(
        conn,
        book_id,
        raw_lines,
        prices_include_tax,
        tax_exempt,
        opt_f64(args, "tax_rate"),
    )?;
    let rate = default_bps as f64 / 10_000.0;

    let (doc_id, doc_number) = match opt_str(args, "invoice_id") {
        Some(id) => {
            let existing = get_module_doc(conn, book_id, id)?.ok_or_else(|| CoreError::with_recovery(
                "DOCUMENT_NOT_FOUND", format!("invoice '{id}' not found"),
                "Omit invoice_id to create a new invoice, or find it with query_ledger.", Some("query_ledger")))?;
            (existing.id, existing.doc_number)
        }
        None => (stable_doc_id("inv", book_id, idem), next_doc_number(conn, book_id, "invoice", "propose_invoice", "INV")?),
    };
    let project_id = match opt_str(args, "project_id") {
        Some(p) => Some(crate::projects::resolve_project_id(conn, book_id, p)?.0),
        None => None,
    };
    let summary = format!("Invoice {doc_number} · {customer}");
    let notes_txt = opt_str(args, "notes").or_else(|| opt_str(args, "memo")).unwrap_or("");
    let mut inner_payload = json!({
        "customerName": customer,
        "customerEmail": opt_str(args, "customer_email"),
        "customerPhone": opt_str(args, "customer_phone"),
        "customerAddress": opt_str(args, "customer_address"),
        "lines": lines,
        "pricesIncludeTax": prices_include_tax,
        "taxRateBps": default_bps,
        "taxSummaries": tax_summaries,
        "termsDays": terms,
        "memo": notes_txt,
        "notes": notes_txt,
        "merchantNote": opt_str(args, "merchant_note").unwrap_or(""),
        "documentLocale": opt_str(args, "document_locale").unwrap_or("zh"),
        "etransferEmail": opt_str(args, "etransfer_email").unwrap_or("")
    });
    if let Some(ref pid) = project_id {
        inner_payload["projectId"] = json!(pid);
    }
    if let Some(cid) = opt_str(args, "contract_id") {
        inner_payload["contractId"] = json!(cid);
    }
    if let Some(comp) = args.get("company_snapshot").filter(|v| v.is_object()) {
        inner_payload["companySnapshot"] = comp.clone();
    }
    let payload = json!({
        "id": doc_id, "bookId": book_id, "moduleId": "mod-invoicing", "docType": "invoice", "docNumber": doc_number,
        "docDate": date, "dueDate": due, "contactId": contact_by_name(conn, book_id, customer)?,
        "subtotalCents": subtotal, "taxCents": tax, "totalCents": total, "currency": book.currency,
        "summary": summary,
        "payload": inner_payload
    });
    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_invoice", module_id: "mod-invoicing", action_kind: "upsert_module_doc", tier: 1,
        color_role: "income_green",
        title: format!("发票 {doc_number} · {customer} · {}", money(total)),
        currency: book.currency.clone(),
        amounts: CardAmounts { subtotal_cents: subtotal, tax_cents: tax, total_cents: total },
        payload,
        default_reasoning: format!("Draft invoice for {customer}: {} line(s), tax rate {:.2}%. Issue it afterwards with propose_document_transition.", lines.len(), rate * 100.0),
        extra: json!({ "invoiceId": doc_id, "docNumber": doc_number, "dueDate": due, "lines": lines, "taxRate": rate }),
    })
}

pub fn propose_mileage_trip(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;
    let purpose = req_str(args, "purpose")?;
    let date = date_arg(args, "date", ctx)?;
    let distance = opt_f64(args, "distance").filter(|d| d.is_finite() && *d > 0.0).ok_or_else(|| {
        CoreError::with_recovery("INVALID_INPUT", "distance must be a positive number",
            "Pass the trip distance in the book's unit (km for CA, miles for US).", None)
    })?;
    let year: i32 = date[..4].parse().unwrap_or(2026);
    let pack = active_taxpack();
    let schedule = get_mileage_schedule_on(&book.country, year, Some(&book.region), Some(&date), &pack);

    let mut prior = 0.0f64;
    for r in conn.query_json_rows(
        r#"SELECT payload_json FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-mileage' AND doc_type = 'mileage_claim'
             AND status IN ('issued', 'archived') AND substr(doc_date, 1, 4) = ?"#,
        &[book_id.into(), date[..4].into()],
    )? {
        let p: Value = serde_json::from_str(&row_str(&r, "payload_json")).unwrap_or_default();
        prior += p.get("distance").and_then(|v| v.as_f64()).unwrap_or(0.0);
    }
    let unit = schedule.unit.clone();
    // 体检 H3：行程年份或今天超过费率表年份时，卡片带强提示（不拦截）。
    let year_warning = crate::tax_year_guard::year_warning(
        "mileage",
        crate::tax_year_guard::mileage_table_year(&pack.mileage),
        Some(&date),
        Some(&ctx.today()),
    );
    let deduction = calc_mileage_deduction_with_schedule(distance, prior, schedule);
    let cents = Cents::from_dollars(deduction.amount).0;
    if cents <= 0 {
        return Err(CoreError::new("ZERO_DEDUCTION", "computed mileage deduction is zero"));
    }
    let doc_id = stable_doc_id("mil", book_id, idem);
    let doc_number = next_doc_number(conn, book_id, "mileage_claim", "propose_mileage_trip", "MIL")?;
    let project_id = match opt_str(args, "project_id") {
        Some(p) => Some(crate::projects::resolve_project_id(conn, book_id, p)?.0),
        None => None,
    };
    let summary = format!("Mileage {distance} {unit} · {purpose}");
    let mut inner_payload = json!({
        "distance": distance, "unit": unit, "purpose": purpose,
        "from": opt_str(args, "from"), "to": opt_str(args, "to"),
        "priorYtd": prior, "segments": deduction.segments, "schedule": deduction.schedule
    });
    if let Some(ref pid) = project_id {
        inner_payload["projectId"] = json!(pid);
    }
    if let Some(w) = &year_warning {
        inner_payload["taxYearWarning"] = w.clone();
    }
    let payload = json!({
        "id": doc_id, "bookId": book_id, "moduleId": "mod-mileage", "docType": "mileage_claim", "docNumber": doc_number,
        "docDate": date, "subtotalCents": cents, "taxCents": 0, "totalCents": cents, "currency": book.currency,
        "summary": summary,
        "issueOnApprove": true,
        "payload": inner_payload
    });
    let warn_text = year_warning.as_ref().and_then(|w| w["messageEn"].as_str()).map(|m| format!(" WARNING: {m}")).unwrap_or_default();
    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_mileage_trip", module_id: "mod-mileage", action_kind: "upsert_module_doc", tier: 1,
        color_role: "expense_red",
        title: format!("里程 {distance} {unit} · {purpose} · 抵扣 {}", money(cents)),
        currency: book.currency.clone(),
        amounts: CardAmounts { subtotal_cents: cents, tax_cents: 0, total_cents: cents },
        payload,
        default_reasoning: format!("{distance} {unit} at the {} {year} schedule; {prior} {unit} already claimed this year. Posts Dr 9281 / Cr 3000 on approval.{warn_text}", book.country),
        extra: json!({ "docNumber": doc_number, "distance": distance, "unit": unit, "priorYtd": prior,
                       "segments": deduction.segments, "deductionCents": cents, "yearWarning": year_warning }),
    })
}
