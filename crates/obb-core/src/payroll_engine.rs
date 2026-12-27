//! 用途：加美法定工资统一调度入口与工资单列映射（payroll.calculate）。

use crate::errors::CoreError;
use crate::money::{round2, Cents};
use crate::payroll_ca::calculate_ca_payroll;
pub(crate) use crate::payroll_ca::{bracket_tax, default_provincial_tcp, federal_basic_personal_amount};
use crate::payroll_us::calculate_us_payroll;
pub(crate) use crate::payroll_us::{normalize_us_state, us_annual_progressive_tax};
use crate::taxpack::{active_taxpack, PayrollTables};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PayrollYtd {
    #[serde(default)]
    pub cpp_contributions: f64,
    #[serde(default)]
    pub cpp2_contributions: f64,
    #[serde(default)]
    pub qpp_contributions: f64,
    #[serde(default)]
    pub qpp2_contributions: f64,
    #[serde(default)]
    pub ei_premiums: f64,
    #[serde(default)]
    pub qpip_premiums: f64,
    #[serde(default)]
    pub pensionable_earnings: f64,
    #[serde(default)]
    pub insurable_earnings: f64,
    #[serde(default)]
    pub non_periodic_gross: f64,
    /// 本年已付奖金等一次性收入上已扣的 CPP 附加缴费（T4127 的 F5BYTD）；没记录就当 0。
    #[serde(default)]
    pub non_periodic_f5b: f64,
    #[serde(default)]
    pub income_tax: f64,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Td1Claims {
    pub federal_total_claim: Option<f64>,
    pub provincial_total_claim: Option<f64>,
    pub extra_tax_per_period: Option<f64>,
    pub ontario_dependant_credit: Option<f64>,
    pub lcp_contributions: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsW4Claims {
    pub filing_status: Option<String>,
    pub multiple_jobs: Option<bool>,
    pub dependents_credit: Option<f64>,
    pub other_income: Option<f64>,
    pub deductions: Option<f64>,
    pub extra_per_period: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OneTimeEarnings {
    pub bonus_pay: Option<f64>,
    pub vacation_pay: Option<f64>,
    pub overtime_pay: Option<f64>,
    pub commission_pay: Option<f64>,
    pub retro_pay: Option<f64>,
    pub allowance_pay: Option<f64>,
    pub other_taxable: Option<f64>,
    pub other_deduction: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PayrollRequest {
    #[serde(default = "default_ca")]
    pub country: String,
    pub province: Option<String>,
    pub state: Option<String>,
    pub frequency: String,
    pub pay_date: String,
    pub gross_pay: f64,
    pub one_time: Option<OneTimeEarnings>,
    pub periods_in_year: Option<f64>,
    pub remaining_periods: Option<f64>,
    pub ytd: Option<PayrollYtd>,
    pub td1: Option<Td1Claims>,
    pub w4: Option<UsW4Claims>,
    pub local_tax_code: Option<String>,
    pub pensionable_months: Option<f64>,
}

fn default_ca() -> String {
    "CA".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "country")]
pub enum PayrollBreakdown {
    #[serde(rename = "CA")]
    Ca(CaBreakdown),
    #[serde(rename = "US")]
    Us(UsBreakdown),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaBreakdown {
    pub edition: String,
    pub pensionable_earnings: f64,
    pub insurable_earnings: f64,
    pub periodic_gross: f64,
    pub non_periodic_gross: f64,
    pub taxable_gross: f64,
    pub cpp: f64,
    pub cpp2: f64,
    pub cpp_employer: f64,
    pub cpp2_employer: f64,
    pub ei_employee: f64,
    pub ei_employer: f64,
    pub qpip_employee: f64,
    pub qpip_employer: f64,
    pub federal_tax: f64,
    pub provincial_tax: f64,
    pub income_tax: f64,
    pub net_pay: f64,
    pub annual_taxable_income: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsBreakdown {
    pub edition: String,
    pub pensionable_earnings: f64,
    pub insurable_earnings: f64,
    pub periodic_gross: f64,
    pub non_periodic_gross: f64,
    pub taxable_gross: f64,
    pub social_security_employee: f64,
    pub social_security_employer: f64,
    pub medicare_employee: f64,
    pub medicare_employer: f64,
    pub additional_medicare_employee: f64,
    pub federal_tax: f64,
    pub state_tax: f64,
    pub local_tax: f64,
    pub income_tax: f64,
    pub net_pay: f64,
    pub annual_taxable_income: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PayslipColumns {
    pub taxable_gross: f64,
    pub cpp_employee: f64,
    pub cpp2_employee: f64,
    pub cpp_employer: f64,
    pub cpp2_employer: f64,
    pub ei_employee: f64,
    pub ei_employer: f64,
    pub qpip_employee: f64,
    pub qpip_employer: f64,
    pub income_tax: f64,
    pub federal_tax: f64,
    pub provincial_tax: f64,
    pub other_deduction: f64,
    pub net_pay: f64,
    pub edition: String,
    pub annual_taxable_income: f64,
    pub ss_employee: f64,
    pub ss_employer: f64,
    pub medicare_employee: f64,
    pub medicare_employer: f64,
    pub add_medicare_employee: f64,
    pub state_tax_withheld: f64,
    pub local_tax_withheld: f64,
}

fn periods_per_year(freq: &str) -> f64 {
    match freq {
        "weekly" => 52.0,
        "biweekly" => 26.0,
        _ => 12.0,
    }
}

fn split_periodic_non_periodic(one_time: Option<&OneTimeEarnings>) -> (f64, f64) {
    let Some(ot) = one_time else {
        return (0.0, 0.0);
    };
    let periodic_extra =
        ot.overtime_pay.unwrap_or(0.0).max(0.0) + ot.vacation_pay.unwrap_or(0.0).max(0.0);
    let non_periodic = ot.bonus_pay.unwrap_or(0.0)
        + ot.commission_pay.unwrap_or(0.0)
        + ot.retro_pay.unwrap_or(0.0)
        + ot.allowance_pay.unwrap_or(0.0)
        + ot.other_taxable.unwrap_or(0.0);
    (periodic_extra, non_periodic.max(0.0))
}

pub fn calculate_payroll(req: &PayrollRequest) -> PayrollBreakdown {
    let pack = active_taxpack();
    calculate_payroll_with_tables(req, &pack.payroll)
}

pub fn calculate_payroll_with_tables(
    req: &PayrollRequest,
    tables: &PayrollTables,
) -> PayrollBreakdown {
    let (periodic_extra, non_periodic) = split_periodic_non_periodic(req.one_time.as_ref());
    let periodic_gross = round2(req.gross_pay.max(0.0) + periodic_extra);
    let non_periodic_gross = round2(non_periodic);
    let p = req
        .periods_in_year
        .unwrap_or_else(|| periods_per_year(&req.frequency));
    let pr = req.remaining_periods.unwrap_or(p);
    let ytd = req.ytd.clone().unwrap_or_default();

    if req.country.eq_ignore_ascii_case("US") {
        let raw_state = req.state.as_deref().or(req.province.as_deref()).unwrap_or("CA");
        let state = normalize_us_state(raw_state, tables);
        PayrollBreakdown::Us(calculate_us_payroll(
            &state,
            &req.pay_date,
            periodic_gross,
            non_periodic_gross,
            p,
            &ytd,
            req.w4.as_ref(),
            req.local_tax_code.as_deref(),
            tables,
        ))
    } else {
        let province = req.province.as_deref().unwrap_or("ON");
        PayrollBreakdown::Ca(calculate_ca_payroll(
            province,
            &req.pay_date,
            periodic_gross,
            non_periodic_gross,
            p,
            pr,
            &ytd,
            req.td1.as_ref(),
            req.pensionable_months,
            tables,
        ))
    }
}

pub fn map_breakdown_to_payslip(
    breakdown: &PayrollBreakdown,
    other_deduction: f64,
) -> PayslipColumns {
    match breakdown {
        PayrollBreakdown::Us(b) => {
            let net_pay = round2(
                b.taxable_gross
                    - b.social_security_employee
                    - b.medicare_employee
                    - b.additional_medicare_employee
                    - b.income_tax
                    - other_deduction,
            );
            PayslipColumns {
                taxable_gross: b.taxable_gross,
                cpp_employee: b.social_security_employee,
                cpp2_employee: 0.0,
                cpp_employer: b.social_security_employer,
                cpp2_employer: 0.0,
                ei_employee: b.medicare_employee,
                ei_employer: b.medicare_employer,
                qpip_employee: b.additional_medicare_employee,
                qpip_employer: 0.0,
                income_tax: b.income_tax,
                federal_tax: b.federal_tax,
                provincial_tax: b.state_tax,
                other_deduction,
                net_pay,
                edition: b.edition.clone(),
                annual_taxable_income: b.annual_taxable_income,
                ss_employee: b.social_security_employee,
                ss_employer: b.social_security_employer,
                medicare_employee: b.medicare_employee,
                medicare_employer: b.medicare_employer,
                add_medicare_employee: b.additional_medicare_employee,
                state_tax_withheld: b.state_tax,
                local_tax_withheld: b.local_tax,
            }
        }
        PayrollBreakdown::Ca(b) => {
            let cpp_employee = round2(b.cpp + b.cpp2);
            let net_pay = round2(
                b.taxable_gross
                    - cpp_employee
                    - b.ei_employee
                    - b.qpip_employee
                    - b.income_tax
                    - other_deduction,
            );
            PayslipColumns {
                taxable_gross: b.taxable_gross,
                cpp_employee,
                cpp2_employee: b.cpp2,
                cpp_employer: round2(b.cpp_employer),
                cpp2_employer: b.cpp2_employer,
                ei_employee: b.ei_employee,
                ei_employer: b.ei_employer,
                qpip_employee: b.qpip_employee,
                qpip_employer: b.qpip_employer,
                income_tax: b.income_tax,
                federal_tax: b.federal_tax,
                provincial_tax: b.provincial_tax,
                other_deduction,
                net_pay,
                edition: b.edition.clone(),
                annual_taxable_income: b.annual_taxable_income,
                ss_employee: 0.0,
                ss_employer: 0.0,
                medicare_employee: 0.0,
                medicare_employer: 0.0,
                add_medicare_employee: 0.0,
                state_tax_withheld: 0.0,
                local_tax_withheld: 0.0,
            }
        }
    }
}

/// Exact integer-cent summary derived from `calculate_payroll` + `map_breakdown_to_payslip`
/// so double-entry payroll journal lines (`Dr 9060 / Cr 2300 / Cr 1000`) always balance to 1 cent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatutoryPayslipCents {
    pub country: String,
    pub edition: String,
    pub gross_cents: i64,
    pub periodic_gross_cents: i64,
    pub non_periodic_gross_cents: i64,
    pub income_tax_cents: i64,
    pub federal_tax_cents: i64,
    pub provincial_or_state_tax_cents: i64,
    pub local_tax_cents: i64,
    pub cpp_employee_cents: i64,
    pub cpp2_employee_cents: i64,
    pub cpp_employer_cents: i64,
    pub ei_employee_cents: i64,
    pub ei_employer_cents: i64,
    pub qpip_employee_cents: i64,
    pub qpip_employer_cents: i64,
    pub ss_employee_cents: i64,
    pub ss_employer_cents: i64,
    pub medicare_employee_cents: i64,
    pub medicare_employer_cents: i64,
    pub add_medicare_employee_cents: i64,
    pub other_deduction_cents: i64,
    pub employee_withheld_cents: i64,
    pub employer_contrib_cents: i64,
    pub payroll_liabilities_cents: i64,
    pub net_pay_cents: i64,
    pub total_expense_cents: i64,
    pub breakdown: PayrollBreakdown,
    pub payslip: PayslipColumns,
}

/// Computes statutory CA/US payroll and converts every component to exact integer cents.
/// Rejects non-CA/US jurisdictions so `calculate_payroll` never falls back to CRA rules.
pub fn calculate_statutory_payslip_cents(
    req: &PayrollRequest,
    other_deduction_cents: i64,
) -> Result<StatutoryPayslipCents, CoreError> {
    if !req.country.eq_ignore_ascii_case("CA") && !req.country.eq_ignore_ascii_case("US") {
        return Err(CoreError::with_recovery(
            "UNSUPPORTED_PAYROLL_COUNTRY",
            format!("statutory payroll engine is restricted to CA and US, got '{}'", req.country),
            "Use a generic payroll recording template for non-CA/US jurisdictions.",
            None,
        ));
    }
    let other_ded_cents = other_deduction_cents.max(0);
    let breakdown = calculate_payroll(req);
    let payslip = map_breakdown_to_payslip(&breakdown, Cents(other_ded_cents).to_dollars());

    let out = match &breakdown {
        PayrollBreakdown::Ca(b) => {
            let gross_cents = Cents::from_dollars(b.taxable_gross).0;
            let cpp_emp = Cents::from_dollars(payslip.cpp_employee).0;
            let ei_emp = Cents::from_dollars(payslip.ei_employee).0;
            let qpip_emp = Cents::from_dollars(payslip.qpip_employee).0;
            let income_tax = Cents::from_dollars(payslip.income_tax).0;
            let employee_withheld = cpp_emp + ei_emp + qpip_emp + income_tax + other_ded_cents;
            let cpp_er = Cents::from_dollars(payslip.cpp_employer).0;
            let ei_er = Cents::from_dollars(payslip.ei_employer).0;
            let qpip_er = Cents::from_dollars(payslip.qpip_employer).0;
            let employer_contrib = cpp_er + ei_er + qpip_er;
            let net_pay = gross_cents - employee_withheld;
            StatutoryPayslipCents {
                country: "CA".to_string(),
                edition: b.edition.clone(),
                gross_cents,
                periodic_gross_cents: Cents::from_dollars(b.periodic_gross).0,
                non_periodic_gross_cents: Cents::from_dollars(b.non_periodic_gross).0,
                income_tax_cents: income_tax,
                federal_tax_cents: Cents::from_dollars(b.federal_tax).0,
                provincial_or_state_tax_cents: Cents::from_dollars(b.provincial_tax).0,
                local_tax_cents: 0,
                cpp_employee_cents: cpp_emp,
                cpp2_employee_cents: Cents::from_dollars(b.cpp2).0,
                cpp_employer_cents: cpp_er,
                ei_employee_cents: ei_emp,
                ei_employer_cents: ei_er,
                qpip_employee_cents: qpip_emp,
                qpip_employer_cents: qpip_er,
                ss_employee_cents: 0,
                ss_employer_cents: 0,
                medicare_employee_cents: 0,
                medicare_employer_cents: 0,
                add_medicare_employee_cents: 0,
                other_deduction_cents: other_ded_cents,
                employee_withheld_cents: employee_withheld,
                employer_contrib_cents: employer_contrib,
                payroll_liabilities_cents: employee_withheld + employer_contrib,
                net_pay_cents: net_pay,
                total_expense_cents: gross_cents + employer_contrib,
                breakdown: breakdown.clone(),
                payslip,
            }
        }
        PayrollBreakdown::Us(b) => {
            let gross_cents = Cents::from_dollars(b.taxable_gross).0;
            let ss_emp = Cents::from_dollars(b.social_security_employee).0;
            let med_emp = Cents::from_dollars(b.medicare_employee).0;
            let add_med = Cents::from_dollars(b.additional_medicare_employee).0;
            let income_tax = Cents::from_dollars(b.income_tax).0;
            let employee_withheld = ss_emp + med_emp + add_med + income_tax + other_ded_cents;
            let ss_er = Cents::from_dollars(b.social_security_employer).0;
            let med_er = Cents::from_dollars(b.medicare_employer).0;
            let employer_contrib = ss_er + med_er;
            let net_pay = gross_cents - employee_withheld;
            StatutoryPayslipCents {
                country: "US".to_string(),
                edition: b.edition.clone(),
                gross_cents,
                periodic_gross_cents: Cents::from_dollars(b.periodic_gross).0,
                non_periodic_gross_cents: Cents::from_dollars(b.non_periodic_gross).0,
                income_tax_cents: income_tax,
                federal_tax_cents: Cents::from_dollars(b.federal_tax).0,
                provincial_or_state_tax_cents: Cents::from_dollars(b.state_tax).0,
                local_tax_cents: Cents::from_dollars(b.local_tax).0,
                cpp_employee_cents: 0,
                cpp2_employee_cents: 0,
                cpp_employer_cents: 0,
                ei_employee_cents: 0,
                ei_employer_cents: 0,
                qpip_employee_cents: 0,
                qpip_employer_cents: 0,
                ss_employee_cents: ss_emp,
                ss_employer_cents: ss_er,
                medicare_employee_cents: med_emp,
                medicare_employer_cents: med_er,
                add_medicare_employee_cents: add_med,
                other_deduction_cents: other_ded_cents,
                employee_withheld_cents: employee_withheld,
                employer_contrib_cents: employer_contrib,
                payroll_liabilities_cents: employee_withheld + employer_contrib,
                net_pay_cents: net_pay,
                total_expense_cents: gross_cents + employer_contrib,
                breakdown: breakdown.clone(),
                payslip,
            }
        }
    };

    if out.net_pay_cents < 0 {
        return Err(CoreError::with_recovery(
            "NEGATIVE_NET_PAY",
            format!(
                "computed deductions ({}) exceed gross pay ({})",
                Cents(out.employee_withheld_cents).to_fixed2(),
                Cents(out.gross_cents).to_fixed2()
            ),
            "Reduce other_deduction or extra tax withholding so net pay is >= 0.",
            None,
        ));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Canada (T4127 Option 1 + QC)
// ---------------------------------------------------------------------------
