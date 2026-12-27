//! 用途：将 JoshMoney 归档的员工档案与历史工资单（含工资条与年初至今扣缴明细）无损迁入 mod-payroll。

use super::modules::{doc_exists, load_legacy_table};
use super::{cents, f, i, opt_s, s, Row};
use crate::errors::CoreError;
use crate::money::Cents;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde_json::{json, Value};
use std::collections::HashMap;

fn row_bool_default_true(r: &Row, k: &str) -> bool {
    match r.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(1) != 0,
        Some(Value::String(st)) => st.trim() != "0" && !st.trim().eq_ignore_ascii_case("false"),
        _ => true,
    }
}

fn normalize_pay_freq(raw: Option<String>) -> &'static str {
    match raw.as_deref().unwrap_or("monthly").trim().to_ascii_lowercase().as_str() {
        "weekly" => "weekly",
        "biweekly" | "bi-weekly" => "biweekly",
        "semimonthly" | "semi-monthly" | "semi_monthly" => "semimonthly",
        _ => "monthly",
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn run_upgrade_payroll(
    db: &DbConn,
    book_id: &str,
    country: &str,
    region: &str,
    currency: &str,
    today: &str,
    device_id: &str,
    now_iso: &str,
    dry_run: bool,
) -> Result<(usize, usize, usize), CoreError> {
    let mut employees_imported = 0usize;
    let mut pay_runs_imported = 0usize;
    let mut skipped_existing = 0usize;

    let emps = load_legacy_table(db, book_id, "employees")?;
    let mut emp_meta: HashMap<String, (String, String, String, String)> = HashMap::new();
    for (seq, (sid, rec)) in emps.into_iter().enumerate() {
        let doc_id = format!("jm-emp:{sid}");
        let doc_num = format!("EMP-JM-{:04}", seq + 1);
        let name = opt_s(&rec, "name").unwrap_or_else(|| "Employee".to_string());
        let prov = opt_s(&rec, "province").unwrap_or_else(|| region.to_string()).to_uppercase();
        emp_meta.insert(sid.clone(), (doc_id.clone(), doc_num.clone(), name.clone(), prov.clone()));
        if doc_exists(db, book_id, &doc_id)? {
            skipped_existing += 1;
            continue;
        }
        let pay_rate_cents = cents(&rec, "pay_rate");
        let hourly_rate = f(&rec, "hourly_rate");
        let default_hours = f(&rec, "default_hours");
        let gross_cents = if pay_rate_cents > 0 {
            pay_rate_cents
        } else {
            Cents::from_dollars(hourly_rate * default_hours).0.max(0)
        };
        let freq = normalize_pay_freq(opt_s(&rec, "pay_frequency"));
        let active = row_bool_default_true(&rec, "active");
        let status = if active { "issued" } else { "archived" };
        let created_at = opt_s(&rec, "created_at").unwrap_or_else(|| now_iso.to_string());
        let doc_date = opt_s(&rec, "hire_date")
            .unwrap_or_else(|| created_at.chars().take(10).collect::<String>());
        let doc_date = if doc_date.len() == 10 { doc_date } else { today.to_string() };
        let safe_legacy = super::sanitize_legacy_row(&rec);
        let raw_tax_id = opt_s(&rec, "sin").or_else(|| opt_s(&rec, "ssn"));
        let (extracted_has_sin, sin_last3, sin_masked) =
            crate::module_docs::extract_sin_metadata(raw_tax_id.as_deref());
        let has_sin = safe_legacy.get("has_sin_on_file").and_then(|v| v.as_bool()).unwrap_or(false)
            || extracted_has_sin;
        let payload = json!({
            "name": name,
            "email": opt_s(&rec, "email"),
            "role": opt_s(&rec, "job_title"),
            "country": country,
            "province": if country == "CA" { Some(prov.clone()) } else { None },
            "state": if country == "US" { Some(prov.clone()) } else { None },
            "frequency": freq,
            "payType": opt_s(&rec, "pay_type").unwrap_or_else(|| "monthly".to_string()),
            "monthlyRateCents": pay_rate_cents,
            "hourlyRate": hourly_rate,
            "hourlyRateCents": Cents::from_dollars(hourly_rate).0.max(0),
            "defaultHours": default_hours,
            "grossPayCents": gross_cents,
            "grossPay": Cents(gross_cents).to_dollars(),
            "hireDate": opt_s(&rec, "hire_date"),
            "vacationPayRateEarly": f(&rec, "vacation_pay_rate_early"),
            "vacationPayRateLate": f(&rec, "vacation_pay_rate_late"),
            "active": active,
            "hasSinOnFile": has_sin,
            "sinLast3": sin_last3,
            "sinMasked": sin_masked,
            "importedFrom": "joshmoney",
            "sourceTable": "employees",
            "sourceId": sid,
            "legacyRecord": Value::Object(safe_legacy)
        });
        db.execute(
            r#"INSERT INTO jm_module_docs
               (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
               VALUES (?, ?, 'mod-payroll', 'employee', ?, ?, 0, 0, ?, NULL, NULL, 0, 0, 0, 0, ?, ?, NULL, NULL, ?, ?, ?)"#,
            &[
                doc_id.as_str().into(),
                book_id.into(),
                doc_num.as_str().into(),
                status.into(),
                doc_date.into(),
                currency.into(),
                format!("Employee {doc_num} · {name} ({freq} ${})", Cents(gross_cents).to_fixed2()).into(),
                payload.to_string().into(),
                created_at.into(),
                now_iso.into(),
            ],
        )?;
        if !dry_run {
            record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
        }
        employees_imported += 1;
    }

    let mut slips_by_run: HashMap<String, Vec<Row>> = HashMap::new();
    for (_, sl) in load_legacy_table(db, book_id, "payslips")? {
        slips_by_run.entry(s(&sl, "pay_run_id")).or_default().push(sl);
    }
    let mut runs = load_legacy_table(db, book_id, "pay_runs")?;
    runs.sort_by(|a, b| {
        s(&a.1, "pay_date")
            .cmp(&s(&b.1, "pay_date"))
            .then_with(|| i(&a.1, "year").cmp(&i(&b.1, "year")))
            .then_with(|| i(&a.1, "month").cmp(&i(&b.1, "month")))
            .then_with(|| a.0.cmp(&b.0))
    });

    for (seq, (sid, run_rec)) in runs.into_iter().enumerate() {
        let doc_id = format!("jm-pay:{sid}");
        if doc_exists(db, book_id, &doc_id)? {
            skipped_existing += 1;
            continue;
        }
        let year = i(&run_rec, "year");
        let month = i(&run_rec, "month");
        let pay_date_raw = opt_s(&run_rec, "pay_date").unwrap_or_else(|| {
            if year > 2000 && (1..=12).contains(&month) {
                format!("{year:04}-{month:02}-01")
            } else {
                today.to_string()
            }
        });
        let pay_date = pay_date_raw.chars().take(10).collect::<String>();
        let freq = normalize_pay_freq(opt_s(&run_rec, "frequency"));
        let jm_status = s(&run_rec, "status");
        let status = if jm_status == "draft" { "draft" } else { "issued" };
        let is_locked = status != "draft";
        let doc_num = if year > 2000 && (1..=12).contains(&month) {
            format!("PAY-{year:04}{month:02}-{:02}", seq + 1)
        } else {
            format!("PAY-JM-{:04}", seq + 1)
        };

        let raw_slips = slips_by_run.get(&sid).cloned().unwrap_or_default();
        let mut built_slips = Vec::with_capacity(raw_slips.len());
        let (mut tot_gross, mut tot_withheld, mut tot_net, mut tot_er, mut tot_exp) = (0i64, 0i64, 0i64, 0i64, 0i64);

        for sl in &raw_slips {
            let emp_jm_id = s(sl, "employee_id");
            let (emp_doc_id, emp_doc_num, emp_name, emp_prov) = emp_meta
                .get(&emp_jm_id)
                .cloned()
                .unwrap_or_else(|| (format!("jm-emp:{emp_jm_id}"), "EMP-JM".into(), "员工".into(), region.to_string()));
            let base_gross = cents(sl, "gross_pay");
            let vac = cents(sl, "vacation_pay");
            let non_per = cents(sl, "bonus_pay") + cents(sl, "commission_pay") + cents(sl, "retro_pay");
            let other_earn = cents(sl, "overtime_pay") + cents(sl, "allowance_pay") + cents(sl, "other_taxable");
            let gross = base_gross + vac + non_per + other_earn;

            let cpp_ee = cents(sl, "cpp_employee");
            let cpp_er = cents(sl, "cpp_employer");
            let ei_ee = cents(sl, "ei_employee");
            let ei_er = cents(sl, "ei_employer");
            let qpip_ee = cents(sl, "qpip_employee");
            let qpip_er = cents(sl, "qpip_employer");
            let ss_ee = cents(sl, "ss_employee");
            let ss_er = cents(sl, "ss_employer");
            let med_ee = cents(sl, "medicare_employee");
            let med_er = cents(sl, "medicare_employer");
            let add_med_ee = cents(sl, "add_medicare_employee");
            let fed_tax = cents(sl, "federal_tax");
            let prov_tax = cents(sl, "provincial_tax") + cents(sl, "state_tax_withheld");
            let local_tax = cents(sl, "local_tax_withheld");
            let inc_tax = cents(sl, "income_tax");
            let other_ded = cents(sl, "other_deduction");

            let combined_only = fed_tax == 0 && prov_tax == 0 && inc_tax > 0;
            let eff_inc_tax = if inc_tax > 0 { inc_tax } else { fed_tax + prov_tax };
            let withheld = cpp_ee + ei_ee + qpip_ee + ss_ee + med_ee + add_med_ee + eff_inc_tax + local_tax + other_ded;
            let net_raw = cents(sl, "net_pay");
            let net = if net_raw > 0 { net_raw } else { (gross - withheld).max(0) };
            let er_contrib = cpp_er + ei_er + qpip_er + ss_er + med_er;
            let exp = gross + er_contrib;

            tot_gross += gross;
            tot_withheld += withheld;
            tot_net += net;
            tot_er += er_contrib;
            tot_exp += exp;

            let mut slip_v = json!({
                "employeeId": emp_doc_id,
                "employeeDocNumber": emp_doc_num,
                "employeeName": emp_name,
                "country": country,
                "province": if country == "CA" { Some(emp_prov.clone()) } else { None },
                "state": if country == "US" { Some(emp_prov) } else { None },
                "frequency": freq,
                "hours": f(sl, "hours"),
                "baseGrossCents": base_gross,
                "vacationPayCents": vac,
                "grossCents": gross,
                "federalTaxCents": fed_tax,
                "provincialOrStateTaxCents": prov_tax,
                "incomeTaxCombinedCents": if combined_only { inc_tax } else { 0 },
                "localTaxCents": local_tax,
                "cppEmployeeCents": cpp_ee,
                "cpp2EmployeeCents": 0,
                "eiEmployeeCents": ei_ee,
                "qpipEmployeeCents": qpip_ee,
                "ssEmployeeCents": ss_ee,
                "medicareEmployeeCents": med_ee,
                "addMedicareEmployeeCents": add_med_ee,
                "otherDeductionCents": other_ded,
                "cppEmployerCents": cpp_er,
                "eiEmployerCents": ei_er,
                "qpipEmployerCents": qpip_er,
                "ssEmployerCents": ss_er,
                "medicareEmployerCents": med_er,
                "employeeWithheldCents": withheld,
                "employerContribCents": er_contrib,
                "netPayCents": net,
                "totalExpenseCents": exp,
                "breakdown": {
                    "taxableGross": Cents(gross).to_dollars(),
                    "nonPeriodicGross": Cents(non_per).to_dollars(),
                    "cpp": Cents(cpp_ee).to_dollars(),
                    "cpp2": 0.0,
                    "eiEmployee": Cents(ei_ee).to_dollars(),
                    "qpipEmployee": Cents(qpip_ee).to_dollars(),
                    "incomeTax": Cents(eff_inc_tax).to_dollars()
                }
            });
            if let Some(m) = slip_v.as_object_mut() {
                m.insert("incomeTaxCents".into(), json!(eff_inc_tax));
                m.insert("payrollLiabilitiesCents".into(), json!(withheld + er_contrib));
            }
            built_slips.push(slip_v);
        }

        let created_at = opt_s(&run_rec, "created_at").unwrap_or_else(|| now_iso.to_string());
        let summary = format!(
            "Pay Run {doc_num} · {pay_date} · {} emp · net ${}",
            built_slips.len(),
            Cents(tot_net).to_fixed2()
        );
        let payload = json!({
            "docNumber": doc_num,
            "payDate": pay_date,
            "periodStart": opt_s(&run_rec, "period_start"),
            "periodEnd": opt_s(&run_rec, "period_end"),
            "frequency": freq,
            "country": country,
            "grossCents": tot_gross,
            "employeeWithheldCents": tot_withheld,
            "employerContribCents": tot_er,
            "netPayCents": tot_net,
            "totalExpenseCents": tot_exp,
            "payslips": built_slips,
            "importedFrom": "joshmoney",
            "sourceTable": "pay_runs",
            "sourceId": sid,
            "historical": true,
            "legacyRecord": Value::Object(run_rec)
        });
        db.execute(
            r#"INSERT INTO jm_module_docs
               (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
               VALUES (?, ?, 'mod-payroll', 'pay_run', ?, ?, ?, 0, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)"#,
            &[
                doc_id.as_str().into(),
                book_id.into(),
                doc_num.as_str().into(),
                status.into(),
                is_locked.into(),
                pay_date.into(),
                tot_net.into(),
                tot_withheld.into(),
                tot_exp.into(),
                (if is_locked { tot_exp } else { 0 }).into(),
                currency.into(),
                summary.into(),
                payload.to_string().into(),
                created_at.into(),
                now_iso.into(),
            ],
        )?;
        if !dry_run {
            record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
        }
        pay_runs_imported += 1;
    }

    Ok((employees_imported, pay_runs_imported, skipped_existing))
}
