//! 用途：确定性老板 What-If 经营沙盘（招人现金流跑道、GST 简易法对比、大额设备采购推演）。

use super::export_csv::{
    report_and_gst_periods, revenue_for_period, sales_tax_totals_for_period, validate_as_of_date,
    validate_year,
};
use crate::errors::CoreError;
use crate::ledger_db::default_sales_tax_rate_for_book;
use crate::money::{js_round, round2, tax_from_excluded_cents, tax_from_included_cents, Cents};
use crate::payroll_engine::{calculate_statutory_payslip_cents, PayrollRequest};
use crate::sqlite::DbConn;
use crate::tax_engine::compare_quick_vs_regular;
use crate::taxpack::active_taxpack;
use crate::tools::common::{add_days, book_profile, BookProfile};
use serde_json::{json, Value};

fn current_cash_cents(conn: &DbConn, book_id: &str) -> Result<i64, CoreError> {
    Ok(conn
        .query_i64(
            r#"SELECT COALESCE(SUM(balance_cents), 0) FROM accounts
               WHERE book_id = ? AND archived = 0 AND kind = 'asset'
                 AND (sub_kind IN ('bank', 'cash') OR code = '1000')"#,
            &[book_id.into()],
        )?
        .unwrap_or(0))
}

fn current_card_owing_cents(conn: &DbConn, book_id: &str) -> Result<i64, CoreError> {
    Ok(conn
        .query_i64(
            r#"SELECT COALESCE(SUM(balance_cents), 0) FROM accounts
               WHERE book_id = ? AND archived = 0 AND kind = 'liability'
                 AND (sub_kind = 'credit_card' OR code = '2000')"#,
            &[book_id.into()],
        )?
        .unwrap_or(0))
}

fn net_cashflow_90d_cents(conn: &DbConn, book_id: &str, as_of_date: &str) -> Result<i64, CoreError> {
    let start = add_days(as_of_date, -89);
    Ok(conn
        .query_i64(
            r#"SELECT COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0)
               FROM transaction_lines tl
               INNER JOIN transactions t ON t.id = tl.transaction_id
               INNER JOIN accounts a ON a.id = tl.account_id
               WHERE t.book_id = ? AND t.status = 'posted'
                 AND t.date >= ? AND t.date <= ?
                 AND a.archived = 0 AND a.kind = 'asset'
                 AND (a.sub_kind IN ('bank', 'cash') OR a.code = '1000')"#,
            &[book_id.into(), start.as_str().into(), as_of_date.into()],
        )?
        .unwrap_or(0))
}

fn compute_runway_months(cash_cents: i64, avg_monthly_net_cents: i64) -> Option<f64> {
    if cash_cents <= 0 {
        return Some(0.0);
    }
    if avg_monthly_net_cents >= 0 {
        return None;
    }
    let burn = (-avg_monthly_net_cents) as f64;
    Some(round2(cash_cents as f64 / burn))
}

fn req_opt_i64(req: &Value, keys: &[&str]) -> Option<i64> {
    for k in keys {
        if let Some(v) = req.get(*k).and_then(|x| x.as_i64()) {
            return Some(v);
        }
    }
    None
}

fn req_opt_str<'a>(req: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = req
            .get(*k)
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s);
        }
    }
    None
}

fn run_hire_employee(
    conn: &DbConn,
    book: &BookProfile,
    req: &Value,
    as_of_date: &str,
) -> Result<Value, CoreError> {
    let frequency = req_opt_str(req, &["frequency"])
        .unwrap_or("monthly")
        .to_ascii_lowercase();
    let (periods_per_year, periods_per_month, periods_override) = match frequency.as_str() {
        "monthly" => (12.0_f64, 1.0_f64, None),
        "semimonthly" => (24.0_f64, 2.0_f64, Some(24.0_f64)),
        "biweekly" => (26.0_f64, 26.0_f64 / 12.0, None),
        "weekly" => (52.0_f64, 52.0_f64 / 12.0, None),
        other => {
            return Err(CoreError::invalid_input(format!(
                "unsupported payroll frequency '{other}'; use monthly, semimonthly, biweekly, or weekly"
            )));
        }
    };

    let annual_input = req_opt_i64(req, &["annualSalaryCents", "annual_salary_cents"]);
    let monthly_input = req_opt_i64(req, &["monthlyGrossCents", "monthly_gross_cents"]);
    let (annual_salary_cents, per_period_gross_cents) = match (annual_input, monthly_input) {
        (Some(ann), _) if ann > 0 => {
            let per_period = js_round(ann as f64 / periods_per_year) as i64;
            (ann, per_period)
        }
        (None, Some(mon)) if mon > 0 => {
            let ann = mon * 12;
            let per_period = if frequency == "monthly" {
                mon
            } else {
                js_round(ann as f64 / periods_per_year) as i64
            };
            (ann, per_period)
        }
        _ => {
            return Err(CoreError::invalid_input(
                "hire_employee requires positive annualSalaryCents or monthlyGrossCents",
            ));
        }
    };

    let country = req_opt_str(req, &["country"])
        .unwrap_or(&book.country)
        .to_ascii_uppercase();
    let default_region = if book.region.is_empty() {
        if country == "US" { "NY" } else { "ON" }
    } else {
        book.region.as_str()
    };
    let region = if country == "US" {
        req_opt_str(req, &["state", "province", "region"])
            .unwrap_or(default_region)
            .to_ascii_uppercase()
    } else {
        req_opt_str(req, &["province", "state", "region"])
            .unwrap_or(default_region)
            .to_ascii_uppercase()
    };

    let payroll_req = PayrollRequest {
        country: country.clone(),
        province: (country == "CA").then(|| region.clone()),
        state: (country == "US").then(|| region.clone()),
        frequency: frequency.clone(),
        pay_date: as_of_date.to_string(),
        gross_pay: Cents(per_period_gross_cents).to_dollars(),
        one_time: None,
        periods_in_year: periods_override,
        remaining_periods: None,
        ytd: None,
        td1: None,
        w4: None,
        local_tax_code: req_opt_str(req, &["localTaxCode", "local_tax_code"]).map(String::from),
        pensionable_months: None,
    };

    let slip = calculate_statutory_payslip_cents(&payroll_req, 0)?;

    let (monthly_gross_cents, monthly_employer_contrib_cents, monthly_total_cost_cents) =
        if frequency == "monthly" {
            (
                slip.gross_cents,
                slip.employer_contrib_cents,
                slip.total_expense_cents,
            )
        } else {
            let mg = monthly_input.unwrap_or_else(|| {
                js_round(slip.gross_cents as f64 * periods_per_month) as i64
            });
            let mec = js_round(slip.employer_contrib_cents as f64 * periods_per_month) as i64;
            (mg, mec, mg + mec)
        };

    let cash_cents = current_cash_cents(conn, &book.id)?;
    let cf_90d_cents = net_cashflow_90d_cents(conn, &book.id, as_of_date)?;
    let avg_monthly_before = js_round(cf_90d_cents as f64 / 3.0) as i64;
    let avg_monthly_after = avg_monthly_before - monthly_total_cost_cents;

    let runway_before = compute_runway_months(cash_cents, avg_monthly_before);
    let runway_after = compute_runway_months(cash_cents, avg_monthly_after);

    let mut risk_warnings = Vec::new();
    let risk_level = if cash_cents <= 0 {
        risk_warnings.push("Current cash balance is zero or negative; hiring immediately creates a cash shortfall.".to_string());
        "high"
    } else if runway_after.is_some_and(|r| r < 3.0) {
        risk_warnings.push(format!(
            "Cash runway drops to {:.2} months (< 3 months) after this hire.",
            runway_after.unwrap_or(0.0)
        ));
        "high"
    } else if runway_after.is_some_and(|r| r < 6.0) {
        risk_warnings.push(format!(
            "Cash runway narrows to {:.2} months (< 6 months) after this hire.",
            runway_after.unwrap_or(0.0)
        ));
        "medium"
    } else if avg_monthly_before >= 0 && avg_monthly_after < 0 {
        risk_warnings.push(
            "Hiring flips average 90-day monthly net cash flow from positive to negative."
                .to_string(),
        );
        "medium"
    } else {
        "low"
    };

    if cf_90d_cents == 0 {
        risk_warnings.push(
            "No bank/cash transactions in the last 90 days; baseline monthly cash flow is $0.00."
                .to_string(),
        );
    }

    let employer_breakdown = if country == "CA" {
        json!({
            "cppEmployerCents": slip.cpp_employer_cents,
            "eiEmployerCents": slip.ei_employer_cents,
            "qpipEmployerCents": slip.qpip_employer_cents
        })
    } else {
        json!({
            "socialSecurityEmployerCents": slip.ss_employer_cents,
            "medicareEmployerCents": slip.medicare_employer_cents
        })
    };

    Ok(json!({
        "scenario": "hire_employee",
        "bookId": book.id,
        "asOfDate": as_of_date,
        "country": country,
        "region": region,
        "currency": book.currency,
        "frequency": frequency,
        "edition": slip.edition,
        "annualSalaryCents": annual_salary_cents,
        "perPeriodGrossCents": slip.gross_cents,
        "perPeriodNetPayCents": slip.net_pay_cents,
        "perPeriodEmployeeWithheldCents": slip.employee_withheld_cents,
        "perPeriodEmployerContribCents": slip.employer_contrib_cents,
        "perPeriodTotalCostCents": slip.total_expense_cents,
        "monthlyGrossCents": monthly_gross_cents,
        "monthlyEmployerContribCents": monthly_employer_contrib_cents,
        "monthlyAdditionalOutflowCents": monthly_total_cost_cents,
        "employerTaxBreakdown": employer_breakdown,
        "currentCashCents": cash_cents,
        "cashFlow90DaysCents": cf_90d_cents,
        "avgMonthlyNetCashFlowBeforeCents": avg_monthly_before,
        "avgMonthlyNetCashFlowAfterCents": avg_monthly_after,
        "runwayMonthsBefore": runway_before,
        "runwayMonthsAfter": runway_after,
        "isCashFlowPositiveBefore": avg_monthly_before >= 0 && cash_cents > 0,
        "isCashFlowPositiveAfter": avg_monthly_after >= 0 && cash_cents > 0,
        "riskLevel": risk_level,
        "riskWarnings": risk_warnings
    }))
}

fn run_compare_gst_quick_vs_regular(
    conn: &DbConn,
    book: &BookProfile,
    req: &Value,
    as_of_date: &str,
) -> Result<Value, CoreError> {
    if !book.country.eq_ignore_ascii_case("CA") {
        return Err(CoreError::with_recovery(
            "UNSUPPORTED_COUNTRY",
            format!(
                "GST/HST Quick Method comparison is only applicable to CA books, got '{}'",
                book.country
            ),
            "Use this scenario on a Canadian GST/HST-registered book.",
            None,
        ));
    }

    let default_year = as_of_date[0..4].parse::<i32>().unwrap_or(2026);
    let year = req
        .get("year")
        .and_then(|v| v.as_i64())
        .map(|y| y as i32)
        .unwrap_or(default_year);
    let _ = validate_year(year)?;
    let (_, _, (gst_start, gst_end)) = report_and_gst_periods(book, year);
    let province = req_opt_str(req, &["province", "region"])
        .unwrap_or(if book.region.is_empty() { "ON" } else { book.region.as_str() })
        .to_ascii_uppercase();

    let taxable_revenue_cents = revenue_for_period(conn, &book.id, &gst_start, &gst_end)?;
    let tax_totals = sales_tax_totals_for_period(conn, &book.id, &gst_start, &gst_end)?;
    let (hst_collected_cents, itc_total_cents) =
        (tax_totals.gst_collected_cents, tax_totals.itc_cents);
    let gross_sales_cents = taxable_revenue_cents + hst_collected_cents;

    // Unknown province: explicit error, never a silent default quick rate.
    crate::sales_tax::ca_province_components(&province)?;
    let pack = active_taxpack();
    let quick_rate = pack
        .reports
        .quick_method_rates
        .get(&province)
        .copied()
        .unwrap_or(0.088);

    let cmp = compare_quick_vs_regular(
        Cents(gross_sales_cents).to_dollars(),
        Cents(hst_collected_cents).to_dollars(),
        Cents(itc_total_cents).to_dollars(),
        &province,
        &pack,
    );

    let quick_cents = Cents::from_dollars(cmp.quick).0;
    let regular_cents = hst_collected_cents - itc_total_cents;
    let savings_cents = (regular_cents - quick_cents).abs();
    let eligible_under_400k = gross_sales_cents <= 40_000_000;

    let mut notes = Vec::new();
    if !book.tax_registered {
        notes.push("Book is currently marked not GST/HST-registered.".to_string());
    }
    if !eligible_under_400k {
        notes.push(
            "Gross taxable sales exceed CRA's $400,000 Quick Method eligibility ceiling."
                .to_string(),
        );
    }

    Ok(json!({
        "scenario": "compare_gst_quick_vs_regular",
        "bookId": book.id,
        "year": year,
        "periodStart": gst_start,
        "periodEnd": gst_end,
        "asOfDate": as_of_date,
        "province": province,
        "currency": book.currency,
        "currentBookTaxMethod": book.tax_method,
        "quickMethodRate": quick_rate,
        "taxableRevenueCents": taxable_revenue_cents,
        "hstCollectedCents": hst_collected_cents,
        "grossTaxableSalesCents": gross_sales_cents,
        "itcTotalCents": itc_total_cents,
        "quickPayableCents": quick_cents,
        "regularPayableCents": regular_cents,
        "recommendedMethod": cmp.recommended,
        "estimatedSavingsCents": savings_cents,
        "quickPayable": Cents(quick_cents).to_fixed2(),
        "regularPayable": Cents(regular_cents).to_fixed2(),
        "estimatedSavings": Cents(savings_cents).to_fixed2(),
        "eligibleUnder400kThreshold": eligible_under_400k,
        "notes": notes
    }))
}

fn run_equipment_purchase(
    conn: &DbConn,
    book: &BookProfile,
    req: &Value,
    as_of_date: &str,
) -> Result<Value, CoreError> {
    let purchase_cents = req_opt_i64(req, &["purchaseCents", "purchase_cents"]).unwrap_or(0);
    if purchase_cents <= 0 {
        return Err(CoreError::invalid_input(
            "equipment_purchase requires positive purchaseCents",
        ));
    }
    let amount_is_gross = req
        .get("amountIsGross")
        .or_else(|| req.get("amount_is_gross"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let (tax_registered, default_rate) = default_sales_tax_rate_for_book(conn, &book.id)?;
    let tax_rate = req
        .get("taxRate")
        .or_else(|| req.get("tax_rate"))
        .and_then(|v| v.as_f64())
        .unwrap_or(default_rate);
    if !tax_rate.is_finite() || tax_rate < 0.0 {
        return Err(CoreError::invalid_input(
            "taxRate must be a finite non-negative fraction",
        ));
    }

    let raw_tax = if amount_is_gross {
        tax_from_included_cents(Cents(purchase_cents), tax_rate)
    } else {
        tax_from_excluded_cents(Cents(purchase_cents), tax_rate)
    };
    let pre_tax_cents = if amount_is_gross {
        purchase_cents - raw_tax.0
    } else {
        purchase_cents
    };
    let gross_outflow_cents = pre_tax_cents + raw_tax.0;

    // Only the GST/HST component is an ITC; QST comes back as ITR and PST
    // never does, so the cash recovery is the recoverable share only.
    let book_tax = crate::sales_tax::sales_tax_for_book(conn, &book.id)?;
    let allocated = crate::sales_tax::allocate_tax_cents_for_rate(
        raw_tax.0,
        &book_tax.components,
        tax_rate,
    );
    let (mut itc_recovery_cents, mut itr_recovery_cents) = (0i64, 0i64);
    for (spec, cents) in book_tax.components.iter().zip(allocated.iter()) {
        let (_, code, recoverable) =
            crate::sales_tax::recoverable_part(&spec.tax_type, *cents, tax_registered, true, 100);
        if code == "ITR" {
            itr_recovery_cents += recoverable;
        } else {
            itc_recovery_cents += recoverable;
        }
    }
    let itc_recovery = Cents(itc_recovery_cents + itr_recovery_cents);
    let non_recoverable_tax = Cents(raw_tax.0 - itc_recovery.0);
    let net_cash_outflow_cents = gross_outflow_cents - itc_recovery.0;

    let cash_before_cents = current_cash_cents(conn, &book.id)?;
    let card_owing_cents = current_card_owing_cents(conn, &book.id)?;
    let horizon = add_days(as_of_date, 30);
    let due_soon_ar_cents = conn
        .query_i64(
            r#"SELECT COALESCE(SUM(total_cents - paid_cents), 0) FROM jm_module_docs
               WHERE book_id = ? AND doc_type = 'invoice'
                 AND status IN ('issued', 'sent', 'partial')
                 AND total_cents > paid_cents
                 AND due_date >= ? AND due_date <= ?"#,
            &[
                book.id.as_str().into(),
                as_of_date.into(),
                horizon.as_str().into(),
            ],
        )?
        .unwrap_or(0);

    let cash_after_purchase_cents = cash_before_cents - gross_outflow_cents;
    let cash_after_itc_recovery_cents = cash_before_cents - net_cash_outflow_cents;

    let projected_30d_before_cents = cash_before_cents - card_owing_cents + due_soon_ar_cents;
    let projected_30d_after_cents = projected_30d_before_cents - gross_outflow_cents;
    let projected_30d_after_itc_cents = projected_30d_before_cents - net_cash_outflow_cents;
    let cash_buffer_delta_30d_cents = projected_30d_after_cents - projected_30d_before_cents;

    let mut risk_warnings = Vec::new();
    let risk_level = if cash_after_purchase_cents < 0 {
        risk_warnings.push(
            "Purchase exceeds current bank/cash balance and would overdraw cash."
                .to_string(),
        );
        "high"
    } else if projected_30d_after_cents < 0 {
        risk_warnings.push(
            "30-day projected cash buffer turns negative after accounting for credit card balances."
                .to_string(),
        );
        "high"
    } else if cash_after_purchase_cents < 200_000 {
        risk_warnings.push(
            "Post-purchase cash buffer falls below $2,000.00; consider financing or staggering spend."
                .to_string(),
        );
        "medium"
    } else {
        "low"
    };

    Ok(json!({
        "scenario": "equipment_purchase",
        "bookId": book.id,
        "asOfDate": as_of_date,
        "currency": book.currency,
        "taxRegistered": tax_registered,
        "taxRate": tax_rate,
        "amountIsGross": amount_is_gross,
        "preTaxPurchaseCents": pre_tax_cents,
        "salesTaxCents": raw_tax.0,
        "itcDeductionCents": itc_recovery_cents,
        "itrDeductionCents": itr_recovery_cents,
        "nonRecoverableTaxCents": non_recoverable_tax.0,
        "grossOutflowCents": gross_outflow_cents,
        "netCashOutflowCents": net_cash_outflow_cents,
        "cashBeforeCents": cash_before_cents,
        "cashAfterPurchaseCents": cash_after_purchase_cents,
        "cashAfterItcRecoveryCents": cash_after_itc_recovery_cents,
        "creditCardOwingCents": card_owing_cents,
        "receivableDueNext30DaysCents": due_soon_ar_cents,
        "projectedCash30DaysBeforeCents": projected_30d_before_cents,
        "projectedCash30DaysAfterCents": projected_30d_after_cents,
        "projectedCash30DaysAfterItcCents": projected_30d_after_itc_cents,
        "cashBufferDelta30DaysCents": cash_buffer_delta_30d_cents,
        "riskLevel": risk_level,
        "riskWarnings": risk_warnings
    }))
}

/// Runs a deterministic What-If scenario against the book's live SQLite state.
///
/// Supported scenarios:
/// - `"hire_employee"`
/// - `"compare_gst_quick_vs_regular"`
/// - `"equipment_purchase"`
pub fn run_what_if_scenario(
    conn: &DbConn,
    book_id: &str,
    req: &Value,
    as_of_date: &str,
) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    validate_as_of_date(as_of_date)?;
    let scenario = req_opt_str(req, &["scenario"]).unwrap_or("");
    match scenario {
        "hire_employee" => run_hire_employee(conn, &book, req, as_of_date),
        "compare_gst_quick_vs_regular" => {
            run_compare_gst_quick_vs_regular(conn, &book, req, as_of_date)
        }
        "equipment_purchase" => run_equipment_purchase(conn, &book, req, as_of_date),
        other => Err(CoreError::with_recovery(
            "INVALID_SCENARIO",
            format!("unknown What-If scenario '{other}'"),
            "Use scenario 'hire_employee', 'compare_gst_quick_vs_regular', or 'equipment_purchase'.",
            None,
        )),
    }
}
