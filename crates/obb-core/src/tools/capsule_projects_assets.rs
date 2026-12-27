//! 用途：项目盈亏核算（mod-projects）与固定资产折旧建档（mod-assets）语义工具处理器。

use super::super::common::*;
use super::{contact_by_name, next_doc_number, resolve_account_code, stable_doc_id};
use crate::errors::CoreError;
use crate::fx_and_assets::{calculate_cca_schedule, calculate_us_section_179, mul_bps_cents};
use crate::module_docs::get_module_doc;
use crate::sqlite::DbConn;
use serde_json::{json, Value};

pub fn propose_project(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;

    let existing_doc = match opt_str(args, "project_id") {
        Some(pid_ref) => {
            let (resolved_id, _) = crate::projects::resolve_project_id(conn, book_id, pid_ref)?;
            Some(get_module_doc(conn, book_id, &resolved_id)?.ok_or_else(|| {
                CoreError::not_found("DOCUMENT_NOT_FOUND", format!("project '{pid_ref}' not found"))
            })?)
        }
        None => None,
    };

    let (doc_id, doc_number) = match &existing_doc {
        Some(doc) => (doc.id.clone(), doc.doc_number.clone()),
        None => (
            stable_doc_id("prj", book_id, idem),
            next_doc_number(conn, book_id, "project", "propose_project", "PRJ")?,
        ),
    };

    let existing_payload = existing_doc.as_ref().map(|d| &d.payload);
    let name = match opt_str(args, "name") {
        Some(n) => n.to_string(),
        None => existing_payload
            .and_then(|p| p.get("name").and_then(|v| v.as_str()))
            .filter(|s| !s.trim().is_empty())
            .map(String::from)
            .ok_or_else(|| {
                CoreError::with_recovery(
                    "INVALID_INPUT",
                    "missing required argument 'name'",
                    "Pass a non-empty project name when creating a new project.",
                    None,
                )
            })?,
    };

    let customer = match opt_str(args, "customer") {
        Some(c) => Some(c.to_string()),
        None => existing_payload
            .and_then(|p| p.get("customerName").and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
    };
    let contact_id = match customer.as_deref() {
        Some(c) => contact_by_name(conn, book_id, c)?,
        None => existing_doc.as_ref().and_then(|d| d.contact_id.clone()),
    };

    let budget_cents = match args.get("budget") {
        Some(v) if !v.is_null() => {
            let cents = parse_amount_cents(v, "budget")?;
            if cents < 0 {
                return Err(CoreError::with_recovery(
                    "INVALID_AMOUNT",
                    "'budget' must be >= 0",
                    "Pass a non-negative budget in major currency units.",
                    None,
                ));
            }
            cents
        }
        _ => existing_payload
            .and_then(|p| p.get("budgetCents").and_then(|v| v.as_i64()))
            .unwrap_or(0),
    };

    let start_date = if opt_str(args, "start_date").is_some() {
        date_arg(args, "start_date", ctx)?
    } else if let Some(d) = existing_doc.as_ref().map(|d| d.doc_date.clone()) {
        d
    } else {
        date_arg(args, "start_date", ctx)?
    };

    let end_date = if opt_str(args, "end_date").is_some() {
        let ed = date_arg(args, "end_date", ctx)?;
        if ed < start_date {
            return Err(CoreError::with_recovery(
                "INVALID_DATE",
                format!("end_date '{ed}' cannot be before start_date '{start_date}'"),
                "Pass an end_date on or after start_date.",
                None,
            ));
        }
        Some(ed)
    } else {
        existing_doc.as_ref().and_then(|d| d.due_date.clone())
    };

    let project_status = opt_str(args, "status")
        .or_else(|| {
            existing_payload
                .and_then(|p| p.get("projectStatus").and_then(|v| v.as_str()))
        })
        .unwrap_or("active");
    if !matches!(
        project_status,
        "active" | "on_hold" | "completed" | "cancelled"
    ) {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("unsupported project status '{project_status}'"),
            "Use one of: active, on_hold, completed, cancelled.",
            None,
        ));
    }

    let memo = opt_str(args, "memo")
        .map(String::from)
        .or_else(|| {
            existing_payload
                .and_then(|p| p.get("memo").and_then(|v| v.as_str()))
                .map(String::from)
        })
        .unwrap_or_default();

    let summary = match customer.as_deref() {
        Some(c) => format!("Project {doc_number} · {name} · {c}"),
        None => format!("Project {doc_number} · {name}"),
    };

    let payload = json!({
        "id": doc_id,
        "bookId": book_id,
        "moduleId": "mod-projects",
        "docType": "project",
        "docNumber": doc_number,
        "docDate": start_date,
        "dueDate": end_date,
        "contactId": contact_id,
        "subtotalCents": budget_cents,
        "taxCents": 0,
        "totalCents": budget_cents,
        "currency": book.currency,
        "summary": summary,
        "payload": {
            "name": name,
            "customerName": customer.as_deref().unwrap_or(""),
            "budgetCents": budget_cents,
            "startDate": start_date,
            "endDate": end_date,
            "projectStatus": project_status,
            "memo": memo
        }
    });

    let action_verb = if existing_doc.is_some() { "Update" } else { "Create" };
    stage(
        conn,
        book_id,
        args,
        ctx,
        StageSpec {
            tool_name: "propose_project",
            module_id: "mod-projects",
            action_kind: "upsert_module_doc",
            tier: 1,
            color_role: "neutral",
            title: format!("项目 {doc_number} · {name} · 预算 {}", money(budget_cents)),
            currency: book.currency,
            amounts: CardAmounts {
                subtotal_cents: budget_cents,
                tax_cents: 0,
                total_cents: budget_cents,
            },
            payload,
            default_reasoning: format!(
                "{action_verb} project {doc_number} '{name}' (status: {project_status}, budget {}).",
                money(budget_cents)
            ),
            extra: json!({
                "projectId": doc_id,
                "docNumber": doc_number,
                "name": name,
                "customerName": customer.unwrap_or_default(),
                "budgetCents": budget_cents,
                "startDate": start_date,
                "endDate": end_date,
                "projectStatus": project_status
            }),
        },
    )
}

pub fn get_project_profitability(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    _ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let project_id_opt = opt_str(args, "project_id");
    let include_void = opt_bool(args, "include_void", false);
    let sort_by = opt_str(args, "sort_by");
    let report = crate::projects::compute_project_profitability_with_options(
        conn,
        book_id,
        project_id_opt,
        include_void,
        sort_by,
    )?;
    serde_json::to_value(report)
        .map_err(|e| CoreError::new("INTERNAL_ERROR", format!("serialize project report failed: {e}")))
}

fn resolve_asset_cost_cents(args: &Value) -> Result<i64, CoreError> {
    if let Some(c) = args
        .get("cost_cents")
        .or_else(|| args.get("costCents"))
        .and_then(|v| v.as_i64())
    {
        if c <= 0 {
            return Err(CoreError::with_recovery(
                "INVALID_AMOUNT",
                "cost_cents must be positive",
                "Pass a positive asset cost in integer cents.",
                None,
            ));
        }
        return Ok(c);
    }
    req_amount_cents(args, "cost")
}

fn resolve_optional_non_neg_cents(
    args: &Value,
    cents_keys: &[&str],
    major_keys: &[&str],
) -> Result<Option<i64>, CoreError> {
    for k in cents_keys {
        if let Some(v) = args.get(*k).filter(|v| !v.is_null()) {
            let c = v.as_i64().ok_or_else(|| {
                CoreError::invalid_input(format!("'{k}' must be an integer in cents"))
            })?;
            if c < 0 {
                return Err(CoreError::invalid_input(format!("'{k}' must be >= 0")));
            }
            return Ok(Some(c));
        }
    }
    for k in major_keys {
        if let Some(v) = args.get(*k).filter(|v| !v.is_null()) {
            let c = parse_amount_cents(v, k)?;
            if c < 0 {
                return Err(CoreError::invalid_input(format!("'{k}' must be >= 0")));
            }
            return Ok(Some(c));
        }
    }
    Ok(None)
}

fn resolve_asset_method(args: &Value, book_country: &str) -> Result<&'static str, CoreError> {
    match opt_str(args, "method").or_else(|| opt_str(args, "depreciation_method")) {
        Some(m) if m.eq_ignore_ascii_case("cca") => Ok("cca"),
        Some(m)
            if m.eq_ignore_ascii_case("section179")
                || m.eq_ignore_ascii_case("section_179")
                || m.eq_ignore_ascii_case("179") =>
        {
            Ok("section179")
        }
        Some(other) => Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("unsupported depreciation method '{other}'"),
            "Use 'cca' (Canada CRA) or 'section179' (US IRS).",
            None,
        )),
        None => {
            if opt_str(args, "cca_class")
                .or_else(|| opt_str(args, "ccaClass"))
                .is_some()
            {
                Ok("cca")
            } else if book_country.eq_ignore_ascii_case("US") {
                Ok("section179")
            } else {
                Ok("cca")
            }
        }
    }
}

fn resolve_business_use_bps(args: &Value) -> Result<i64, CoreError> {
    if let Some(bps) = args
        .get("business_use_bps")
        .or_else(|| args.get("businessUseBps"))
        .and_then(|v| v.as_i64())
    {
        return Ok(bps);
    }
    if let Some(pct) = opt_f64(args, "business_use_percent")
        .or_else(|| opt_f64(args, "businessUsePercent"))
    {
        if !pct.is_finite() || !(0.0..=100.0).contains(&pct) {
            return Err(CoreError::invalid_input(
                "business_use_percent must be between 0 and 100",
            ));
        }
        return Ok((pct * 100.0).round() as i64);
    }
    Ok(10_000)
}

pub fn calculate_asset_depreciation(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let cost_cents = resolve_asset_cost_cents(args)?;
    let method = resolve_asset_method(args, &book.country)?;
    let marginal_tax_rate_bps = args
        .get("marginal_tax_rate_bps")
        .or_else(|| args.get("marginalTaxRateBps"))
        .and_then(|v| v.as_i64())
        .unwrap_or(2_500)
        .clamp(0, 10_000);

    if method == "cca" {
        let cca_class = opt_str(args, "cca_class")
            .or_else(|| opt_str(args, "ccaClass"))
            .unwrap_or("8");
        let default_year: i32 = ctx.today()[..4].parse().unwrap_or(2026);
        let purchase_year = args
            .get("purchase_year")
            .or_else(|| args.get("purchaseYear"))
            .and_then(|v| v.as_i64())
            .map(|y| y as i32)
            .unwrap_or(default_year);
        let years = args
            .get("years")
            .or_else(|| args.get("years_to_project"))
            .or_else(|| args.get("yearsToProject"))
            .and_then(|v| v.as_u64())
            .unwrap_or(5) as usize;
        let half_year_rule = args
            .get("half_year_rule")
            .or_else(|| args.get("halfYearRule"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let sched =
            calculate_cca_schedule(cost_cents, cca_class, purchase_year, years, half_year_rule)?;
        let year1_deduction_cents = sched
            .schedule
            .first()
            .map(|r| r.cca_deduction_cents)
            .unwrap_or(0);
        let year1_tax_shield_cents = mul_bps_cents(year1_deduction_cents, marginal_tax_rate_bps)?;
        let total_tax_shield_cents =
            mul_bps_cents(sched.total_deducted_cents, marginal_tax_rate_bps)?;

        Ok(json!({
            "method": "cca",
            "currency": book.currency,
            "costCents": cost_cents,
            "marginalTaxRateBps": marginal_tax_rate_bps,
            "year1DeductionCents": year1_deduction_cents,
            "year1TaxShieldCents": year1_tax_shield_cents,
            "totalDeductedCents": sched.total_deducted_cents,
            "totalTaxShieldCents": total_tax_shield_cents,
            "endingUccCents": sched.ending_ucc_cents,
            "schedule": sched
        }))
    } else {
        let business_use_bps = resolve_business_use_bps(args)?;
        let taxable_income_cap_cents = resolve_optional_non_neg_cents(
            args,
            &["taxable_income_cap_cents", "taxableIncomeCapCents"],
            &["taxable_income_cap", "taxableIncomeCap"],
        )?
        .unwrap_or(cost_cents);

        let sec179 =
            calculate_us_section_179(cost_cents, business_use_bps, taxable_income_cap_cents)?;
        let year1_tax_shield_cents =
            mul_bps_cents(sec179.deductible_year1_cents, marginal_tax_rate_bps)?;

        Ok(json!({
            "method": "section179",
            "currency": book.currency,
            "costCents": cost_cents,
            "marginalTaxRateBps": marginal_tax_rate_bps,
            "year1DeductionCents": sec179.deductible_year1_cents,
            "year1TaxShieldCents": year1_tax_shield_cents,
            "carryforwardCents": sec179.carryforward_cents,
            "section179": sec179
        }))
    }
}

pub fn propose_fixed_asset(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;
    let name = req_str(args, "name")?;
    let purchase_date = date_arg(args, "purchase_date", ctx)?;
    let cost_cents = resolve_asset_cost_cents(args)?;
    let method = resolve_asset_method(args, &book.country)?;

    let salvage_value_cents = resolve_optional_non_neg_cents(
        args,
        &["salvage_value_cents", "salvageValueCents"],
        &["salvage_value", "salvageValue"],
    )?
    .unwrap_or(0);
    let disposal_date = match opt_str(args, "disposal_date").or_else(|| opt_str(args, "disposalDate")) {
        Some(d) => {
            if parse_ymd(d).is_none() {
                return Err(CoreError::with_recovery(
                    "INVALID_DATE",
                    format!("disposal_date must be YYYY-MM-DD, got '{d}'"),
                    "Pass disposal_date in YYYY-MM-DD format.",
                    None,
                ));
            }
            Some(d.to_string())
        }
        None => None,
    };
    let disposal_amount_cents = resolve_optional_non_neg_cents(
        args,
        &["disposal_amount_cents", "disposalAmountCents"],
        &["disposal_amount", "disposalAmount"],
    )?;

    let post_acquisition = opt_bool(args, "post_acquisition", false);
    let asset_account = opt_str(args, "asset_account").unwrap_or("1500").to_string();
    let payment_account = resolve_account_code(
        conn,
        book_id,
        opt_str(args, "payment_account").unwrap_or("1000"),
        "payment",
    )?;
    let memo = opt_str(args, "memo").unwrap_or("");

    let (doc_id, doc_number) = match opt_str(args, "asset_id") {
        Some(id) => {
            let existing = get_module_doc(conn, book_id, id)?.ok_or_else(|| {
                CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    format!("fixed asset '{id}' not found"),
                    "Omit asset_id to register a new asset, or query existing assets with query_ledger.",
                    Some("query_ledger"),
                )
            })?;
            if existing.doc_type != "fixed_asset" {
                return Err(CoreError::invalid_input(format!(
                    "document '{id}' has type '{}', expected 'fixed_asset'",
                    existing.doc_type
                )));
            }
            (existing.id, existing.doc_number)
        }
        None => (
            stable_doc_id("ast", book_id, idem),
            next_doc_number(conn, book_id, "fixed_asset", "propose_fixed_asset", "AST")?,
        ),
    };

    let purchase_year: i32 = purchase_date[..4].parse().unwrap_or(2026);
    let (cca_class, half_year_rule, business_use_bps, taxable_income_cap_cents, schedule_val, sec179_val, year1_deduction_cents) =
        if method == "cca" {
            let cls = opt_str(args, "cca_class")
                .or_else(|| opt_str(args, "ccaClass"))
                .unwrap_or("8");
            let years = args
                .get("years")
                .and_then(|v| v.as_u64())
                .unwrap_or(5) as usize;
            let half_year = args
                .get("half_year_rule")
                .or_else(|| args.get("halfYearRule"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let sched = calculate_cca_schedule(cost_cents, cls, purchase_year, years, half_year)?;
            let y1 = sched
                .schedule
                .first()
                .map(|r| r.cca_deduction_cents)
                .unwrap_or(0);
            (
                Some(sched.cca_class.clone()),
                half_year,
                10_000i64,
                None,
                serde_json::to_value(&sched).unwrap_or_default(),
                Value::Null,
                y1,
            )
        } else {
            let bps = resolve_business_use_bps(args)?;
            let cap_cents = resolve_optional_non_neg_cents(
                args,
                &["taxable_income_cap_cents", "taxableIncomeCapCents"],
                &["taxable_income_cap", "taxableIncomeCap"],
            )?
            .unwrap_or(cost_cents);
            let s179 = calculate_us_section_179(cost_cents, bps, cap_cents)?;
            let y1 = s179.deductible_year1_cents;
            (
                None,
                false,
                bps,
                Some(cap_cents),
                Value::Null,
                serde_json::to_value(&s179).unwrap_or_default(),
                y1,
            )
        };

    let summary = format!("Fixed Asset {doc_number} · {name} · {}", money(cost_cents));
    let payload = json!({
        "id": doc_id,
        "bookId": book_id,
        "moduleId": "mod-assets",
        "docType": "fixed_asset",
        "docNumber": doc_number,
        "docDate": purchase_date,
        "subtotalCents": cost_cents,
        "taxCents": 0,
        "totalCents": cost_cents,
        "currency": book.currency,
        "summary": summary,
        "payload": {
            "name": name,
            "purchaseDate": purchase_date,
            "costCents": cost_cents,
            "depreciationMethod": method,
            "ccaClass": cca_class,
            "halfYearRule": half_year_rule,
            "businessUseBps": business_use_bps,
            "taxableIncomeCapCents": taxable_income_cap_cents,
            "section179": sec179_val,
            "salvageValueCents": salvage_value_cents,
            "disposalDate": disposal_date,
            "disposalAmountCents": disposal_amount_cents,
            "postAcquisition": post_acquisition,
            "assetAccount": asset_account,
            "paymentAccount": payment_account,
            "schedule": schedule_val,
            "year1DeductionCents": year1_deduction_cents,
            "memo": memo
        }
    });

    let method_label = match (&cca_class, method) {
        (Some(c), _) => format!("CRA Class {c}"),
        (None, _) => "US Section 179".to_string(),
    };

    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_fixed_asset",
        module_id: "mod-assets",
        action_kind: "upsert_module_doc",
        tier: 1,
        color_role: "expense_red",
        title: format!("固定资产 {doc_number} · {name} · {}", money(cost_cents)),
        currency: book.currency,
        amounts: CardAmounts {
            subtotal_cents: cost_cents,
            tax_cents: 0,
            total_cents: cost_cents,
        },
        payload,
        default_reasoning: format!(
            "Register fixed asset '{name}' ({method_label}, cost {}, year-1 deduction {}).",
            money(cost_cents),
            money(year1_deduction_cents)
        ),
        extra: json!({
            "assetId": doc_id,
            "docNumber": doc_number,
            "name": name,
            "purchaseDate": purchase_date,
            "costCents": cost_cents,
            "method": method,
            "ccaClass": cca_class,
            "year1DeductionCents": year1_deduction_cents,
            "salvageValueCents": salvage_value_cents,
            "disposalDate": disposal_date,
            "disposalAmountCents": disposal_amount_cents,
            "postAcquisition": post_acquisition
        }),
    })
}
