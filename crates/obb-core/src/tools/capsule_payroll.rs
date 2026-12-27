//! 用途：北美与通用薪酬模块（mod-payroll）员工建档与发薪单试算语义工具处理器。

use super::super::common::*;
use super::{next_doc_number, stable_doc_id};
use crate::errors::CoreError;
use crate::module_docs::{extract_sin_metadata, get_module_doc, ModuleDocView};
use crate::money::Cents;
use crate::payroll_engine::{
    calculate_statutory_payslip_cents, OneTimeEarnings, PayrollRequest, PayrollYtd, Td1Claims,
    UsW4Claims,
};
use crate::sqlite::DbConn;
use serde_json::{json, Value};

fn opt_f64_any(obj: &Value, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|k| opt_f64(obj, k))
}

fn opt_str_any<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| opt_str(obj, k))
}

fn opt_bool_any(obj: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter().find_map(|k| obj.get(k).and_then(|v| v.as_bool()))
}

fn parse_td1(v: Option<&Value>) -> Option<Td1Claims> {
    let obj = v.filter(|x| x.is_object())?;
    Some(Td1Claims {
        federal_total_claim: opt_f64_any(obj, &["federal_total_claim", "federalTotalClaim", "federal_claim_amount", "federalClaimAmount"]),
        provincial_total_claim: opt_f64_any(obj, &["provincial_total_claim", "provincialTotalClaim", "provincial_claim_amount", "provincialClaimAmount"]),
        extra_tax_per_period: opt_f64_any(obj, &["extra_tax_per_period", "extraTaxPerPeriod", "additional_tax_per_pay", "additionalTaxPerPay"]),
        ontario_dependant_credit: opt_f64_any(obj, &["ontario_dependant_credit", "ontarioDependantCredit"]),
        lcp_contributions: opt_f64_any(obj, &["lcp_contributions", "lcpContributions"]),
    })
}

fn parse_w4(v: Option<&Value>) -> Option<UsW4Claims> {
    let obj = v.filter(|x| x.is_object())?;
    Some(UsW4Claims {
        filing_status: opt_str_any(obj, &["filing_status", "filingStatus"]).map(String::from),
        multiple_jobs: opt_bool_any(obj, &["multiple_jobs", "multipleJobs"]),
        dependents_credit: opt_f64_any(obj, &["dependents_credit", "dependentsCredit"]),
        other_income: opt_f64_any(obj, &["other_income", "otherIncome"]),
        deductions: opt_f64_any(obj, &["deductions"]),
        extra_per_period: opt_f64_any(obj, &["extra_per_period", "extraPerPeriod", "extra_withholding", "extraWithholding"]),
    })
}

fn parse_ytd(v: Option<&Value>) -> PayrollYtd {
    let Some(obj) = v.filter(|x| x.is_object()) else {
        return PayrollYtd::default();
    };
    PayrollYtd {
        cpp_contributions: opt_f64_any(obj, &["cpp_contributions", "cppContributions"]).unwrap_or(0.0),
        cpp2_contributions: opt_f64_any(obj, &["cpp2_contributions", "cpp2Contributions"]).unwrap_or(0.0),
        qpp_contributions: opt_f64_any(obj, &["qpp_contributions", "qppContributions"]).unwrap_or(0.0),
        qpp2_contributions: opt_f64_any(obj, &["qpp2_contributions", "qpp2Contributions"]).unwrap_or(0.0),
        ei_premiums: opt_f64_any(obj, &["ei_premiums", "eiPremiums"]).unwrap_or(0.0),
        qpip_premiums: opt_f64_any(obj, &["qpip_premiums", "qpipPremiums"]).unwrap_or(0.0),
        pensionable_earnings: opt_f64_any(obj, &["pensionable_earnings", "pensionableEarnings"]).unwrap_or(0.0),
        insurable_earnings: opt_f64_any(obj, &["insurable_earnings", "insurableEarnings"]).unwrap_or(0.0),
        non_periodic_gross: opt_f64_any(obj, &["non_periodic_gross", "nonPeriodicGross"]).unwrap_or(0.0),
        non_periodic_f5b: opt_f64_any(obj, &["non_periodic_f5b", "nonPeriodicF5b"]).unwrap_or(0.0),
        income_tax: opt_f64_any(obj, &["income_tax", "incomeTax"]).unwrap_or(0.0),
    }
}

fn normalize_frequency(raw: Option<&str>) -> Result<String, CoreError> {
    let f = raw.unwrap_or("biweekly").trim().to_ascii_lowercase();
    if matches!(f.as_str(), "weekly" | "biweekly" | "semimonthly" | "monthly") {
        Ok(f)
    } else {
        Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("unsupported pay frequency '{f}'"),
            "Use one of: weekly, biweekly, semimonthly, monthly.",
            None,
        ))
    }
}

fn opt_non_neg_cents(obj: &Value, keys: &[&str]) -> Result<Option<i64>, CoreError> {
    for k in keys {
        if let Some(v) = obj.get(k).filter(|v| !v.is_null()) {
            let cents = parse_amount_cents(v, k)?;
            if cents < 0 {
                return Err(CoreError::with_recovery(
                    "INVALID_AMOUNT",
                    format!("'{k}' must be >= 0"),
                    "Pass non-negative amounts.",
                    None,
                ));
            }
            return Ok(Some(cents));
        }
    }
    Ok(None)
}

fn resolve_employee_sin_fields(args: &Value, existing_payload: Option<&Value>) -> (bool, Option<String>, Option<String>) {
    let clear_sin = opt_bool_any(args, &["clear_sin", "clearSin"]).unwrap_or(false)
        || opt_bool_any(args, &["has_sin_on_file", "hasSinOnFile"]) == Some(false);
    if clear_sin {
        return (false, None, None);
    }
    if let Some(raw) = opt_str_any(
        args,
        &[
            "sin",
            "ssn",
            "sin_number",
            "ssn_number",
            "social_insurance_number",
            "social_security_number",
        ],
    ) {
        return extract_sin_metadata(Some(raw));
    }
    if let Some(explicit_last3) = opt_str_any(args, &["sin_last3", "sinLast3"]) {
        let chars: Vec<char> = explicit_last3.trim().chars().collect();
        if !chars.is_empty() {
            let start = chars.len().saturating_sub(3);
            let tail: String = chars[start..].iter().collect();
            return (true, Some(tail.clone()), Some(format!("***-***-{tail}")));
        }
    }
    if let Some(explicit_masked) = opt_str_any(args, &["sin_masked", "sinMasked"]) {
        return extract_sin_metadata(Some(explicit_masked));
    }
    if let Some(prev) = existing_payload {
        let prev_last3 = prev
            .get("sinLast3")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let prev_masked = prev
            .get("sinMasked")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| prev_last3.as_ref().map(|t| format!("***-***-{t}")));
        let prev_has = prev
            .get("hasSinOnFile")
            .and_then(|v| v.as_bool())
            .unwrap_or(prev_last3.is_some());
        return (prev_has, prev_last3, prev_masked);
    }
    (
        opt_bool_any(args, &["has_sin_on_file", "hasSinOnFile"]).unwrap_or(false),
        None,
        None,
    )
}

pub fn propose_employee(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;
    let name = req_str(args, "name")?;
    let pay_type = opt_str(args, "pay_type")
        .or_else(|| opt_str(args, "payType"))
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "monthly" | "hourly"))
        .unwrap_or_else(|| "monthly".to_string());
    let hourly_rate_cents = opt_non_neg_cents(args, &["hourly_rate", "hourlyRate"])?.unwrap_or(0);
    let default_hours = opt_f64_any(args, &["default_hours", "defaultHours"]).unwrap_or(0.0).max(0.0);
    let monthly_rate_cents = opt_non_neg_cents(args, &["monthly_rate", "monthlyRate"])?;
    let gross_cents = if args.get("gross_pay").filter(|v| !v.is_null()).is_some() {
        req_amount_cents(args, "gross_pay")?
    } else if pay_type == "hourly" && hourly_rate_cents > 0 {
        let hrs = if default_hours > 0.0 { default_hours } else { 80.0 };
        ((hourly_rate_cents as f64) * hrs).round() as i64
    } else if let Some(mc) = monthly_rate_cents.filter(|&c| c > 0) {
        mc
    } else {
        req_amount_cents(args, "gross_pay")?
    };
    let freq = normalize_frequency(opt_str(args, "frequency"))?;
    let active = opt_bool_any(args, &["active"]).unwrap_or(true);
    let norm_vac = |r: f64| (if r > 1.0 { r / 100.0 } else { r }).clamp(0.0, 0.5);
    let vac_early = norm_vac(opt_f64_any(args, &["vacation_rate_early", "vacationRateEarly", "vacation_pay_rate_early", "vacationPayRateEarly"]).unwrap_or(0.04));
    let vac_late = norm_vac(opt_f64_any(args, &["vacation_rate_late", "vacationRateLate", "vacation_pay_rate_late", "vacationPayRateLate"]).unwrap_or(0.06));
    // P1-7 假期工龄进阶门槛（年）：默认 5 年（ON/BC/AB 等 4%→6% 常见口径），档案可改；0 = 立即用进阶率。
    let vac_seniority_years = opt_f64_any(args, &["vacation_seniority_years", "vacationSeniorityYears"]).unwrap_or(5.0).clamp(0.0, 50.0);

    let country = opt_str(args, "country")
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_else(|| book.country.to_ascii_uppercase());
    let province = if country == "CA" {
        Some(
            opt_str(args, "province")
                .map(|s| s.to_ascii_uppercase())
                .unwrap_or_else(|| {
                    if book.country.eq_ignore_ascii_case("CA") && !book.region.is_empty() {
                        book.region.to_ascii_uppercase()
                    } else {
                        "ON".to_string()
                    }
                }),
        )
    } else {
        opt_str(args, "province").map(|s| s.to_ascii_uppercase())
    };
    let state = if country == "US" {
        Some(
            opt_str(args, "state")
                .map(|s| s.to_ascii_uppercase())
                .unwrap_or_else(|| {
                    if book.country.eq_ignore_ascii_case("US") && !book.region.is_empty() {
                        book.region.to_ascii_uppercase()
                    } else {
                        "NY".to_string()
                    }
                }),
        )
    } else {
        opt_str(args, "state").map(|s| s.to_ascii_uppercase())
    };

    let td1 = parse_td1(args.get("td1"));
    let w4 = parse_w4(args.get("w4"));
    let ytd = args.get("ytd").filter(|v| v.is_object()).map(|v| parse_ytd(Some(v)));
    let local_tax_code = opt_str(args, "local_tax_code").map(|s| s.to_ascii_uppercase());

    let (doc_id, doc_number, existing_payload) = match opt_str(args, "employee_id") {
        Some(id) => {
            let existing = get_module_doc(conn, book_id, id)?.ok_or_else(|| {
                CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    format!("employee '{id}' not found"),
                    "Omit employee_id to create a new employee, or list employees with query_ledger {scope:'documents', doc_type:'employee'}.",
                    Some("query_ledger"),
                )
            })?;
            if existing.doc_type != "employee" {
                return Err(CoreError::invalid_input(format!(
                    "document '{id}' has type '{}', expected 'employee'",
                    existing.doc_type
                )));
            }
            (existing.id, existing.doc_number, Some(existing.payload))
        }
        None => (
            stable_doc_id("emp", book_id, idem),
            next_doc_number(conn, book_id, "employee", "propose_employee", "EMP")?,
            None,
        ),
    };

    let (has_sin_on_file, sin_last3, sin_masked) =
        resolve_employee_sin_fields(args, existing_payload.as_ref());
    let gross_dollars = Cents(gross_cents).to_dollars();
    let region_label = province.as_deref().or(state.as_deref()).unwrap_or("");
    let summary = format!("Employee {doc_number} · {name} ({freq} {})", money(gross_cents));
    let role_str = opt_str_any(args, &["role", "job_title", "jobTitle"]);
    // 工资直存档案：只存掩码识别信息（机构号/分行号/账号后 4 位），绝不存完整银行账号。
    let digits_only = |v: Option<&str>| v.map(|x| x.chars().filter(|c| c.is_ascii_digit()).collect::<String>()).filter(|x| !x.is_empty());
    let payment_method = opt_str_any(args, &["payment_method", "paymentMethod"])
        .map(|x| x.to_ascii_lowercase())
        .filter(|x| matches!(x.as_str(), "direct_deposit" | "cheque" | "cash" | "other"));
    let bank_institution = digits_only(opt_str_any(args, &["bank_institution", "bankInstitution"])).filter(|x| x.len() == 3);
    let bank_transit = digits_only(opt_str_any(args, &["bank_transit", "bankTransit"])).filter(|x| x.len() == 5);
    let bank_account_last4 = digits_only(opt_str_any(args, &["bank_account_last4", "bankAccountLast4"]))
        .map(|x| if x.len() > 4 { x[x.len() - 4..].to_string() } else { x });
    let dd_authorized_date = opt_str_any(args, &["direct_deposit_authorized_date", "directDepositAuthorizedDate"]);
    let payload = json!({
        "id": doc_id, "bookId": book_id, "moduleId": "mod-payroll", "docType": "employee",
        "docNumber": doc_number, "docDate": ctx.today(),
        "subtotalCents": 0, "taxCents": 0, "totalCents": 0,
        "currency": book.currency, "summary": summary,
        "payload": {
            "name": name, "email": opt_str(args, "email"), "phone": opt_str(args, "phone"),
            "hasSinOnFile": has_sin_on_file, "sinLast3": sin_last3, "sinMasked": sin_masked,
            "address": opt_str(args, "address"),
            "role": role_str, "jobTitle": role_str,
            "employeeNumber": opt_str_any(args, &["employee_number", "employeeNumber"]),
            "hireDate": opt_str_any(args, &["hire_date", "hireDate"]),
            "note": opt_str(args, "note"),
            "country": country, "province": province, "state": state,
            "frequency": freq, "payType": pay_type,
            "monthlyRateCents": monthly_rate_cents.unwrap_or(gross_cents),
            "hourlyRateCents": hourly_rate_cents, "defaultHours": default_hours,
            "vacationRateEarly": vac_early, "vacationRateLate": vac_late,
            "active": active,
            "grossPayCents": gross_cents, "grossPay": gross_dollars,
            "localTaxCode": local_tax_code, "td1": td1, "w4": w4, "ytd": ytd,
        }
    });

    let mut payload = payload;
    payload["payload"]["vacationSeniorityYears"] = json!(vac_seniority_years);
    payload["payload"]["paymentMethod"] = json!(payment_method);
    payload["payload"]["bankInstitution"] = json!(bank_institution);
    payload["payload"]["bankTransit"] = json!(bank_transit);
    payload["payload"]["bankAccountLast4"] = json!(bank_account_last4);
    payload["payload"]["directDepositAuthorizedDate"] = json!(dd_authorized_date);
    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_employee",
        module_id: "mod-payroll",
        action_kind: "upsert_module_doc",
        tier: 1,
        color_role: "neutral",
        title: format!("员工建档 {doc_number} · {name} · {} / {freq}", money(gross_cents)),
        currency: book.currency.clone(),
        amounts: CardAmounts { subtotal_cents: 0, tax_cents: 0, total_cents: 0 },
        payload,
        default_reasoning: format!(
            "Employee {doc_number} ({name}, {country}/{region_label}): regular gross {} ({freq}). Profile only; does not post to the ledger.",
            money(gross_cents)
        ),
        extra: json!({
            "employeeId": doc_id, "docNumber": doc_number, "name": name,
            "country": country, "province": province, "state": state,
            "frequency": freq, "grossPayCents": gross_cents,
            "hasSinOnFile": has_sin_on_file, "sinLast3": sin_last3, "sinMasked": sin_masked
        }),
    })
}

fn load_active_employees(conn: &DbConn, book_id: &str) -> Result<Vec<ModuleDocView>, CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT id FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-payroll' AND doc_type = 'employee'
             AND status NOT IN ('void', 'archived')
           ORDER BY doc_number ASC, created_at ASC"#,
        &[book_id.into()],
    )?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        if let Some(doc) = get_module_doc(conn, book_id, &row_str(&r, "id"))? {
            if doc.payload.get("active").and_then(|v| v.as_bool()) == Some(false) {
                continue;
            }
            out.push(doc);
        }
    }
    Ok(out)
}

fn find_employee<'a>(employees: &'a [ModuleDocView], key: &str) -> Option<&'a ModuleDocView> {
    let needle = key.trim();
    employees.iter().find(|e| {
        e.id == needle
            || e.doc_number.eq_ignore_ascii_case(needle)
            || e.payload
                .get("name")
                .and_then(|v| v.as_str())
                .map(|n| n.trim().eq_ignore_ascii_case(needle))
                .unwrap_or(false)
    })
}

fn accumulate_employee_ytd(
    conn: &DbConn,
    book_id: &str,
    emp: &ModuleDocView,
    pay_date: &str,
    exclude_pay_run_id: &str,
) -> Result<PayrollYtd, CoreError> {
    let mut ytd = parse_ytd(emp.payload.get("ytd"));
    let year = &pay_date[..4];
    let rows = conn.query_json_rows(
        r#"SELECT id, payload_json FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-payroll' AND doc_type = 'pay_run'
             AND status IN ('issued', 'paid', 'partial')
             AND substr(doc_date, 1, 4) = ? AND doc_date <= ? AND id != ?
           ORDER BY doc_date ASC, created_at ASC"#,
        &[book_id.into(), year.into(), pay_date.into(), exclude_pay_run_id.into()],
    )?;
    for r in rows {
        let p: Value = serde_json::from_str(&row_str(&r, "payload_json")).unwrap_or_default();
        let Some(slips) = p.get("payslips").and_then(|v| v.as_array()) else {
            continue;
        };
        for slip in slips {
            if slip.get("employeeId").and_then(|v| v.as_str()) != Some(emp.id.as_str()) {
                continue;
            }
            let country = slip.get("country").and_then(|v| v.as_str()).unwrap_or("");
            let prov = slip.get("province").and_then(|v| v.as_str()).unwrap_or("");
            // 手工覆盖过的工资条：累计取「实际扣的」整分，不取引擎当时算的 breakdown（否则年内累计与真实代扣对不上）。
            let manual = slip.get("manualTaxOverride").and_then(|v| v.as_bool()).unwrap_or(false);
            let pick = |cents_key: &str, breakdown_ptr: &str| -> f64 {
                if manual {
                    if let Some(c) = slip.get(cents_key).and_then(|v| v.as_i64()) {
                        return c as f64 / 100.0;
                    }
                }
                slip.pointer(breakdown_ptr).and_then(|v| v.as_f64()).unwrap_or(0.0)
            };
            if country == "CA" {
                let cpp = pick("cppEmployeeCents", "/breakdown/cpp");
                let cpp2 = pick("cpp2EmployeeCents", "/breakdown/cpp2");
                let ei = pick("eiEmployeeCents", "/breakdown/eiEmployee");
                let qpip = pick("qpipEmployeeCents", "/breakdown/qpipEmployee");
                if prov == "QC" {
                    ytd.qpp_contributions += cpp;
                    ytd.qpp2_contributions += cpp2;
                    ytd.qpip_premiums += qpip;
                } else {
                    ytd.cpp_contributions += cpp;
                    ytd.cpp2_contributions += cpp2;
                }
                ytd.ei_premiums += ei;
            }
            let gross = slip.pointer("/breakdown/taxableGross").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let non_per = slip.pointer("/breakdown/nonPeriodicGross").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let inc_tax = pick("incomeTaxCents", "/breakdown/incomeTax");
            ytd.pensionable_earnings += gross;
            ytd.insurable_earnings += gross;
            ytd.non_periodic_gross += non_per;
            ytd.income_tax += inc_tax;
        }
    }
    Ok(ytd)
}

pub fn propose_pay_run(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let (is_official_tp, active_tp_id) = crate::taxpack::is_official_taxpack_for_book(conn, book_id)?;
    if !is_official_tp {
        return Err(CoreError::with_recovery(
            crate::errors::CODE_NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED,
            format!("statutory payroll is blocked for non-official taxpack '{active_tp_id}' (country '{}')", book.country),
            "Statutory payroll runs are restricted to official CA/US TaxPacks.",
            None,
        ));
    }
    let idem = req_str(args, "idempotency_key")?;
    let pay_date = match opt_str(args, "pay_date") {
        Some(_) => date_arg(args, "pay_date", ctx)?,
        None => date_arg(args, "date", ctx)?,
    };
    let period_start = opt_str(args, "period_start").map(|_| date_arg(args, "period_start", ctx)).transpose()?;
    let period_end = opt_str(args, "period_end").map(|_| date_arg(args, "period_end", ctx)).transpose()?;
    let run_freq_override = opt_str(args, "frequency").map(|f| normalize_frequency(Some(f))).transpose()?;

    let (doc_id, doc_number) = match opt_str(args, "pay_run_id") {
        Some(id) => {
            let existing = get_module_doc(conn, book_id, id)?.ok_or_else(|| {
                CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    format!("pay_run '{id}' not found"),
                    "Omit pay_run_id to create a new pay run, or find existing ones via query_ledger.",
                    Some("query_ledger"),
                )
            })?;
            if existing.doc_type != "pay_run" {
                return Err(CoreError::invalid_input(format!(
                    "document '{id}' has type '{}', expected 'pay_run'",
                    existing.doc_type
                )));
            }
            if existing.is_locked || existing.status != "draft" {
                return Err(CoreError::issued_document_locked(format!(
                    "pay_run '{}' has status '{}' and cannot be recalculated directly",
                    existing.doc_number, existing.status
                )));
            }
            (existing.id, existing.doc_number)
        }
        None => (
            stable_doc_id("pay", book_id, idem),
            next_doc_number(conn, book_id, "pay_run", "propose_pay_run", "PAY")?,
        ),
    };

    let all_employees = load_active_employees(conn, book_id)?;
    if all_employees.is_empty() {
        return Err(CoreError::with_recovery(
            "NO_EMPLOYEES_FOUND",
            "no active employees found in this book",
            "Add at least one employee with propose_employee before creating a pay run.",
            Some("propose_employee"),
        ));
    }

    // Normalize selection into a list of (employee_doc, item_override_value)
    let mut selected: Vec<(&ModuleDocView, Value)> = Vec::new();
    let entry_items = args.get("items").or_else(|| args.get("entries"));
    if let Some(items) = entry_items.and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        for item in items {
            let key = opt_str(item, "employee_id").ok_or_else(|| {
                CoreError::invalid_input("each item in items[] requires employee_id")
            })?;
            let emp = find_employee(&all_employees, key).ok_or_else(|| {
                CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    format!("employee '{key}' not found"),
                    "Create the employee with propose_employee or pass a valid employee_id / docNumber / name.",
                    Some("propose_employee"),
                )
            })?;
            selected.push((emp, item.clone()));
        }
    } else if let Some(ids) = args.get("employee_ids").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        for idv in ids {
            let key = idv.as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| {
                CoreError::invalid_input("employee_ids must contain non-empty strings")
            })?;
            let emp = find_employee(&all_employees, key).ok_or_else(|| {
                CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    format!("employee '{key}' not found"),
                    "Create the employee with propose_employee or pass a valid employee_id / docNumber / name.",
                    Some("propose_employee"),
                )
            })?;
            selected.push((emp, json!({})));
        }
    } else {
        for emp in &all_employees {
            selected.push((emp, json!({})));
        }
    }

    let country_upper = book.country.to_ascii_uppercase();
    let is_na = country_upper == "CA" || country_upper == "US";
    let compliance_notice = (!is_na).then(|| {
        format!(
            "Statutory payroll withholding is only computed by the kernel for CA and US books. Generated a generic payroll recording template for {country_upper}; confirm local income tax and social security deductions before issuing."
        )
    });

    // 体检 H3：发薪日年份或今天超过工资税表年份时，卡片带强提示（不拦截，法定发薪仍可保存）。
    let year_warning = if is_na {
        crate::tax_year_guard::year_warning(
            "payroll",
            crate::tax_year_guard::payroll_table_year(&crate::taxpack::active_taxpack().payroll),
            Some(&pay_date),
            Some(&ctx.today()),
        )
    } else {
        None
    };
    // 联邦 / 加拿大主税表没过期时，再按每位员工的省 / 州看地区税表（魁省省税、美国州税）是否还停在旧年份。
    let mut regional_warning: Option<serde_json::Value> = None;

    let mut payslips = Vec::with_capacity(selected.len());
    let (mut total_gross_cents, mut total_withheld_cents, mut total_employer_cents) = (0i64, 0i64, 0i64);
    let (mut total_liabilities_cents, mut total_net_cents, mut total_expense_cents) = (0i64, 0i64, 0i64);

    for (emp, item) in &selected {
        let ep = &emp.payload;
        let emp_name = ep.get("name").and_then(|v| v.as_str()).unwrap_or(&emp.doc_number);
        let default_gross_cents = ep.get("grossPayCents").and_then(|v| v.as_i64()).unwrap_or(0);
        // 早期导入的员工档案只有 hourlyRate（元），没有 hourlyRateCents：照样认。
        let emp_hourly_cents = ep.get("hourlyRateCents").and_then(|v| v.as_i64())
            .or_else(|| ep.get("hourlyRate").and_then(|v| v.as_f64()).map(|d| (d * 100.0).round() as i64))
            .unwrap_or(0);
        let slip_hours = opt_f64_any(item, &["hours"]);
        let slip_rate_cents = opt_non_neg_cents(item, &["hourly_rate", "hourlyRate"])?.unwrap_or(emp_hourly_cents);
        let pay_mode = opt_str_any(item, &["pay_mode", "payMode", "pay_type", "payType"])
            .or_else(|| ep.get("payType").and_then(|v| v.as_str()))
            .unwrap_or("monthly");
        let regular_gross_cents = if let Some(gc) = opt_non_neg_cents(item, &["gross_pay", "grossPay"])? {
            gc
        } else if pay_mode == "hourly" && slip_hours.unwrap_or(0.0) > 0.0 && slip_rate_cents > 0 {
            (slip_hours.unwrap_or(0.0) * slip_rate_cents as f64).round() as i64
        } else {
            default_gross_cents
        };
        let freq = match run_freq_override.as_deref() {
            Some(f) => f.to_string(),
            None => ep.get("frequency").and_then(|v| v.as_str()).unwrap_or("biweekly").to_string(),
        };

        let bonus_c = opt_non_neg_cents(item, &["bonus_pay", "bonusPay"])?.unwrap_or(0);
        // P1-7：按发薪日与入职日算工龄，满门槛自动用进阶假期率（此前 vacationRateLate 只存不用）。
        // 入职日缺失/不合法时保守用早期率并在工资条上明说，不猜工龄。
        let hire_date = ep.get("hireDate").and_then(|v| v.as_str()).unwrap_or("");
        let years_of_service = years_between(hire_date, &pay_date);
        let seniority_years = ep.get("vacationSeniorityYears").and_then(|v| v.as_f64()).unwrap_or(5.0).clamp(0.0, 50.0);
        let vac_late_raw = ep.get("vacationRateLate").or_else(|| ep.get("vacationPayRateLate")).and_then(|v| v.as_f64()).unwrap_or(0.0);
        let vac_late_rate = if vac_late_raw > 1.0 { vac_late_raw / 100.0 } else { vac_late_raw };
        let seniority_applied = years_of_service.map(|y| y >= seniority_years).unwrap_or(false) && vac_late_rate > 0.0;
        let raw_vr = if seniority_applied { vac_late_rate } else { ep.get("vacationRateEarly").or_else(|| ep.get("vacationPayRateEarly")).and_then(|v| v.as_f64()).unwrap_or(0.0) };
        let norm_vr = if raw_vr > 1.0 { raw_vr / 100.0 } else { raw_vr };
        let default_auto_vac = country_upper == "CA" && pay_mode == "hourly" && norm_vr > 0.0;
        let vacation_c = match opt_non_neg_cents(item, &["vacation_pay", "vacationPay"])? {
            Some(v) => v,
            None if opt_bool_any(item, &["auto_vacation", "autoVacation"]).unwrap_or(default_auto_vac) => {
                let vr = if norm_vr > 0.0 { norm_vr } else { 0.04 };
                (regular_gross_cents as f64 * vr).round() as i64
            }
            None => 0,
        };
        let overtime_c = opt_non_neg_cents(item, &["overtime_pay", "overtimePay"])?.unwrap_or(0);
        let commission_c = opt_non_neg_cents(item, &["commission_pay", "commissionPay"])?.unwrap_or(0);
        let retro_c = opt_non_neg_cents(item, &["retro_pay", "retroPay"])?.unwrap_or(0);
        let allowance_c = opt_non_neg_cents(item, &["allowance_pay", "allowancePay"])?.unwrap_or(0);
        let other_tax_c = opt_non_neg_cents(item, &["other_taxable", "otherTaxable"])?.unwrap_or(0);
        let other_ded_c = opt_non_neg_cents(item, &["other_deduction", "otherDeduction"])?.unwrap_or(0);

        if is_na {
            let province = (country_upper == "CA").then(|| {
                ep.get("province")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(if book.region.is_empty() { "ON" } else { book.region.as_str() })
                    .to_ascii_uppercase()
            });
            let state = (country_upper == "US").then(|| {
                ep.get("state")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(if book.region.is_empty() { "NY" } else { book.region.as_str() })
                    .to_ascii_uppercase()
            });
            let one_time = OneTimeEarnings {
                bonus_pay: (bonus_c > 0).then(|| Cents(bonus_c).to_dollars()),
                vacation_pay: (vacation_c > 0).then(|| Cents(vacation_c).to_dollars()),
                overtime_pay: (overtime_c > 0).then(|| Cents(overtime_c).to_dollars()),
                commission_pay: (commission_c > 0).then(|| Cents(commission_c).to_dollars()),
                retro_pay: (retro_c > 0).then(|| Cents(retro_c).to_dollars()),
                allowance_pay: (allowance_c > 0).then(|| Cents(allowance_c).to_dollars()),
                other_taxable: (other_tax_c > 0).then(|| Cents(other_tax_c).to_dollars()),
                other_deduction: (other_ded_c > 0).then(|| Cents(other_ded_c).to_dollars()),
            };
            let has_one_time = bonus_c + vacation_c + overtime_c + commission_c + retro_c + allowance_c + other_tax_c + other_ded_c > 0;
            let ytd = accumulate_employee_ytd(conn, book_id, emp, &pay_date, &doc_id)?;
            let req = PayrollRequest {
                country: country_upper.clone(),
                province: province.clone(),
                state: state.clone(),
                frequency: freq.clone(),
                pay_date: pay_date.clone(),
                gross_pay: Cents(regular_gross_cents).to_dollars(),
                one_time: has_one_time.then_some(one_time),
                periods_in_year: (freq == "semimonthly").then_some(24.0),
                remaining_periods: None,
                ytd: Some(ytd.clone()),
                td1: parse_td1(ep.get("td1")),
                w4: parse_w4(ep.get("w4")),
                local_tax_code: ep.get("localTaxCode").and_then(|v| v.as_str()).map(String::from),
                pensionable_months: None,
            };

            if year_warning.is_none() && regional_warning.is_none() {
                regional_warning = crate::tax_year_guard::payroll_regional_warning(
                    &crate::taxpack::active_taxpack().payroll,
                    &country_upper,
                    state.as_deref().or(province.as_deref()).unwrap_or(""),
                    Some(&pay_date),
                    Some(&ctx.today()),
                );
            }
            let mut slip = calculate_statutory_payslip_cents(&req, other_ded_c)?;
            let mut manual_override = false;
            if let Some(v) = opt_non_neg_cents(item, &["override_federal_tax", "overrideFederalTax", "federal_tax", "federalTax"])? {
                slip.federal_tax_cents = v; manual_override = true;
            }
            if let Some(v) = opt_non_neg_cents(item, &["override_provincial_tax", "overrideProvincialTax", "override_state_tax", "overrideStateTax", "provincial_tax", "provincialTax", "state_tax", "stateTax"])? {
                slip.provincial_or_state_tax_cents = v; manual_override = true;
            }
            if let Some(v) = opt_non_neg_cents(item, &["override_local_tax", "overrideLocalTax", "local_tax", "localTax"])? {
                slip.local_tax_cents = v; manual_override = true;
            }
            if let Some(v) = opt_non_neg_cents(item, &["override_cpp_employee", "overrideCppEmployee", "cpp_employee", "cppEmployee"])? {
                slip.cpp_employee_cents = v; slip.cpp_employer_cents = v; manual_override = true;
            }
            if let Some(v) = opt_non_neg_cents(item, &["override_ei_employee", "overrideEiEmployee", "ei_employee", "eiEmployee"])? {
                slip.ei_employee_cents = v;
                slip.ei_employer_cents = ((v as f64) * 1.4).round() as i64;
                manual_override = true;
            }
            if let Some(v) = opt_non_neg_cents(item, &["override_ss_employee", "overrideSsEmployee", "ss_employee", "ssEmployee"])? {
                slip.ss_employee_cents = v; slip.ss_employer_cents = v; manual_override = true;
            }
            if let Some(v) = opt_non_neg_cents(item, &["override_medicare_employee", "overrideMedicareEmployee", "medicare_employee", "medicareEmployee"])? {
                slip.medicare_employee_cents = v; slip.medicare_employer_cents = v; manual_override = true;
            }
            if manual_override {
                slip.income_tax_cents = slip.federal_tax_cents + slip.provincial_or_state_tax_cents;
                slip.employee_withheld_cents = slip.income_tax_cents + slip.local_tax_cents
                    + slip.cpp_employee_cents + slip.cpp2_employee_cents + slip.ei_employee_cents
                    + slip.qpip_employee_cents + slip.ss_employee_cents + slip.medicare_employee_cents
                    + slip.add_medicare_employee_cents + slip.other_deduction_cents;
                slip.employer_contrib_cents = slip.cpp_employer_cents + slip.ei_employer_cents
                    + slip.qpip_employer_cents + slip.ss_employer_cents + slip.medicare_employer_cents;
                slip.payroll_liabilities_cents = (slip.employee_withheld_cents - slip.other_deduction_cents) + slip.employer_contrib_cents;
                slip.net_pay_cents = slip.gross_cents - slip.employee_withheld_cents;
                if slip.net_pay_cents < 0 {
                    return Err(CoreError::with_recovery("NEGATIVE_NET_PAY", "withholdings exceed gross pay", "Reduce overridden tax amounts.", None));
                }
                slip.total_expense_cents = slip.gross_cents + slip.employer_contrib_cents;
            }
            total_gross_cents += slip.gross_cents;
            total_withheld_cents += slip.employee_withheld_cents;
            total_employer_cents += slip.employer_contrib_cents;
            total_liabilities_cents += slip.payroll_liabilities_cents;
            total_net_cents += slip.net_pay_cents;
            total_expense_cents += slip.total_expense_cents;

            let mut slip_json = json!({
                "employeeId": emp.id, "employeeDocNumber": emp.doc_number, "employeeName": emp_name,
                "country": slip.country, "province": province, "state": state,
                "frequency": freq, "payMode": pay_mode, "hours": slip_hours, "hourlyRateCents": slip_rate_cents,
                "regularGrossCents": regular_gross_cents,
                "oneTimeCents": {
                    "bonus": bonus_c, "vacation": vacation_c, "overtime": overtime_c, "commission": commission_c,
                    "retro": retro_c, "allowance": allowance_c, "otherTaxable": other_tax_c, "otherDeduction": other_ded_c
                },
                "manualTaxOverride": manual_override,
                "edition": slip.edition, "grossCents": slip.gross_cents,
                "incomeTaxCents": slip.income_tax_cents, "federalTaxCents": slip.federal_tax_cents,
                "provincialOrStateTaxCents": slip.provincial_or_state_tax_cents, "localTaxCents": slip.local_tax_cents,
                "cppEmployeeCents": slip.cpp_employee_cents, "cpp2EmployeeCents": slip.cpp2_employee_cents,
                "cppEmployerCents": slip.cpp_employer_cents, "eiEmployeeCents": slip.ei_employee_cents,
                "eiEmployerCents": slip.ei_employer_cents, "qpipEmployeeCents": slip.qpip_employee_cents,
                "qpipEmployerCents": slip.qpip_employer_cents, "ssEmployeeCents": slip.ss_employee_cents,
                "ssEmployerCents": slip.ss_employer_cents, "medicareEmployeeCents": slip.medicare_employee_cents,
                "medicareEmployerCents": slip.medicare_employer_cents, "addMedicareEmployeeCents": slip.add_medicare_employee_cents,
                "otherDeductionCents": slip.other_deduction_cents,
                "employeeWithheldCents": slip.employee_withheld_cents, "employerContribCents": slip.employer_contrib_cents,
                "payrollLiabilitiesCents": slip.payroll_liabilities_cents, "netPayCents": slip.net_pay_cents,
                "totalExpenseCents": slip.total_expense_cents, "breakdown": slip.breakdown,
                "payslip": slip.payslip, "ytdPrior": ytd
            });
            slip_json["vacationRateApplied"] = json!(norm_vr);
            slip_json["vacationSeniorityApplied"] = json!(seniority_applied);
            slip_json["yearsOfService"] = json!(years_of_service);
            slip_json["hireDate"] = json!(hire_date);
            payslips.push(slip_json);
        } else {
            let gross_cents = regular_gross_cents + bonus_c + vacation_c + overtime_c + commission_c + retro_c + allowance_c + other_tax_c;
            let manual_wh = opt_non_neg_cents(item, &["manual_withholding", "manualWithholding"])?.unwrap_or(0) + other_ded_c;
            let manual_er = opt_non_neg_cents(item, &["manual_employer_contrib", "manualEmployerContrib"])?.unwrap_or(0);
            let net_cents = gross_cents - manual_wh;
            if net_cents < 0 {
                return Err(CoreError::with_recovery(
                    "NEGATIVE_NET_PAY",
                    format!("manual deductions ({}) exceed gross pay ({}) for '{emp_name}'", money(manual_wh), money(gross_cents)),
                    "Reduce manual_withholding or other_deduction so net pay is >= 0.",
                    None,
                ));
            }
            let liab_cents = manual_wh + manual_er;
            let exp_cents = gross_cents + manual_er;
            total_gross_cents += gross_cents;
            total_withheld_cents += manual_wh;
            total_employer_cents += manual_er;
            total_liabilities_cents += liab_cents;
            total_net_cents += net_cents;
            total_expense_cents += exp_cents;

            payslips.push(json!({
                "employeeId": emp.id, "employeeDocNumber": emp.doc_number, "employeeName": emp_name,
                "country": country_upper, "frequency": freq, "statutory": false,
                "grossCents": gross_cents, "employeeWithheldCents": manual_wh,
                "employerContribCents": manual_er, "payrollLiabilitiesCents": liab_cents,
                "netPayCents": net_cents, "totalExpenseCents": exp_cents
            }));
        }
    }

    if total_expense_cents <= 0 {
        return Err(CoreError::invalid_input("pay run total expense must be positive"));
    }

    let summary = format!("Pay run {doc_number} · {} employee(s) · Net {}", payslips.len(), money(total_net_cents));
    let mut payload = json!({
        "id": doc_id, "bookId": book_id, "moduleId": "mod-payroll", "docType": "pay_run",
        "docNumber": doc_number, "docDate": pay_date,
        "subtotalCents": total_net_cents, "taxCents": total_liabilities_cents, "totalCents": total_expense_cents,
        "currency": book.currency, "summary": summary,
        "payload": {
            "payDate": pay_date, "periodStart": period_start, "periodEnd": period_end,
            "country": country_upper, "statutory": is_na,
            "mode": if is_na { "statutory_ca_us" } else { "generic_template" },
            "complianceNotice": compliance_notice, "payslips": payslips,
            "grossCents": total_gross_cents, "employeeWithheldCents": total_withheld_cents,
            "employerContribCents": total_employer_cents, "payrollLiabilitiesCents": total_liabilities_cents,
            "netPayCents": total_net_cents, "totalExpenseCents": total_expense_cents,
            "memo": opt_str(args, "memo").unwrap_or("")
        }
    });

    let year_warning = year_warning.or(regional_warning);
    if let Some(w) = &year_warning {
        payload["payload"]["taxYearWarning"] = w.clone();
    }

    let default_reasoning = if is_na {
        format!(
            "Statutory {country_upper} payroll for {} employee(s): gross {}, employee withholdings {}, employer taxes {}, net pay {}, total cost {}. Approving stages a DRAFT pay run; issue it via propose_document_transition to lock and post Dr 9060 / Cr 2300 / Cr 1000.{}",
            payslips.len(), money(total_gross_cents), money(total_withheld_cents),
            money(total_employer_cents), money(total_net_cents), money(total_expense_cents),
            year_warning.as_ref().and_then(|w| w["messageEn"].as_str()).map(|m| format!(" WARNING: {m}")).unwrap_or_default(),
        )
    } else {
        format!(
            "{} Approving stages a DRAFT pay run (gross {}, liabilities {}, net pay {}); verify local withholdings before issuing.",
            compliance_notice.as_deref().unwrap_or(""),
            money(total_gross_cents), money(total_liabilities_cents), money(total_net_cents),
        )
    };

    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_pay_run",
        module_id: "mod-payroll",
        action_kind: "upsert_module_doc",
        tier: 2,
        color_role: "expense_red",
        title: format!("发薪单 {doc_number} · {}人 · 实发 {} · 成本 {}", payslips.len(), money(total_net_cents), money(total_expense_cents)),
        currency: book.currency.clone(),
        amounts: CardAmounts { subtotal_cents: total_net_cents, tax_cents: total_liabilities_cents, total_cents: total_expense_cents },
        payload,
        default_reasoning,
        extra: json!({
            "payRunId": doc_id, "docNumber": doc_number, "payDate": pay_date,
            "country": country_upper, "statutory": is_na, "complianceNotice": compliance_notice,
            "yearWarning": year_warning, "employeeCount": payslips.len(), "grossCents": total_gross_cents,
            "employeeWithheldCents": total_withheld_cents, "employerContribCents": total_employer_cents,
            "payrollLiabilitiesCents": total_liabilities_cents, "netPayCents": total_net_cents,
            "totalExpenseCents": total_expense_cents, "payslips": payslips
        }),
    })
}

/// 入职日到发薪日的整年工龄（周年口径）；日期不合法返回 None。
pub fn years_between(hire: &str, on: &str) -> Option<f64> {
    let parse = |s: &str| -> Option<(i32, u32, u32)> {
        let mut it = s.split('-');
        let y: i32 = it.next()?.parse().ok()?;
        let m: u32 = it.next()?.parse().ok()?;
        let d: u32 = it.next()?.parse().ok()?;
        if !(1..=12).contains(&m) || !(1..=31).contains(&d) { return None; }
        Some((y, m, d))
    };
    let (hy, hm, hd) = parse(hire)?;
    let (oy, om, od) = parse(on)?;
    if (oy, om, od) < (hy, hm, hd) { return Some(0.0); }
    let mut years = oy - hy;
    if (om, od) < (hm, hd) { years -= 1; }
    Some(years as f64)
}
