//! 用途：美国法定工资扣缴引擎（FICA 社保医保、IRS Pub 15-T 联邦预扣、50 州与城市地方税）。

use crate::money::{js_round, non_neg, round2};
use crate::payroll_engine::{PayrollYtd, UsBreakdown, UsW4Claims};
use crate::taxpack::{PayrollTables, StateBracketProfile, StateBracketSchedule};

pub(crate) fn normalize_us_state(code: &str, tables: &PayrollTables) -> String {
    let u = code.trim().to_ascii_uppercase();
    if tables.us_state_flat_rate.contains_key(&u) {
        u
    } else {
        "CA".to_string()
    }
}

fn normalize_filing_status(s: Option<&str>) -> &'static str {
    match s.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("married_joint" | "married" | "married_filing_jointly" | "mfj") => "married_joint",
        Some("head_of_household" | "head" | "hoh") => "head_of_household",
        _ => "single",
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn calculate_us_payroll(
    state: &str,
    pay_date: &str,
    raw_periodic: f64,
    raw_non_periodic: f64,
    p: f64,
    ytd: &PayrollYtd,
    w4: Option<&UsW4Claims>,
    local_tax_code: Option<&str>,
    tables: &PayrollTables,
) -> UsBreakdown {
    let periodic_gross = non_neg(raw_periodic);
    let non_periodic_gross = non_neg(raw_non_periodic);
    let taxable_gross = round2(periodic_gross + non_periodic_gross);

    // FICA
    // 联邦税表与 FICA 按发薪日年份取（2027 起有自己的一版）；州 / 地方税表仍是 2026 数据。
    let fed = tables.us_federal_for_pay_date(pay_date);
    let c = fed.fica;
    let ytd_gross = non_neg(ytd.pensionable_earnings);
    let ss_remaining = (c.ss_wage_base - ytd_gross).max(0.0);
    let ss_taxable = taxable_gross.min(ss_remaining);
    let ss_employee = round2(ss_taxable * c.ss_employee_rate);
    let ss_employer = round2(ss_taxable * c.ss_employer_rate);
    let medicare_employee = round2(taxable_gross * c.medicare_employee_rate);
    let medicare_employer = round2(taxable_gross * c.medicare_employer_rate);

    let ytd_medicare = ytd_gross + taxable_gross;
    let prior_over = (ytd_gross - c.add_medicare_threshold).max(0.0);
    let new_over = (ytd_medicare - c.add_medicare_threshold).max(0.0);
    let add_medicare = round2((new_over - prior_over).max(0.0) * c.add_medicare_rate);

    // W-4 & Pub 15-T Federal
    let filing_status = normalize_filing_status(w4.and_then(|w| w.filing_status.as_deref()));
    let multiple_jobs = w4.and_then(|w| w.multiple_jobs).unwrap_or(false);
    let dependents_credit = non_neg(w4.and_then(|w| w.dependents_credit).unwrap_or(0.0));
    let other_income = non_neg(w4.and_then(|w| w.other_income).unwrap_or(0.0));
    let deductions = non_neg(w4.and_then(|w| w.deductions).unwrap_or(0.0));
    let extra_per_period = non_neg(w4.and_then(|w| w.extra_per_period).unwrap_or(0.0));

    let periods = p.max(1.0);
    let adjustment = if multiple_jobs {
        0.0
    } else if filing_status == "married_joint" {
        fed.wage_adjustment.married_joint
    } else {
        fed.wage_adjustment.other
    };
    let adjusted = non_neg(periodic_gross * periods + other_income - deductions - adjustment);
    let schedule = if multiple_jobs {
        fed.checkbox
    } else {
        fed.standard
    };
    let mut tentative = 0.0;
    if let Some(rows) = schedule.get(filing_status) {
        for row in rows {
            if adjusted >= row.at_least
                && row.but_less_than.map(|lt| adjusted < lt).unwrap_or(true)
            {
                tentative = round2(row.base + (adjusted - row.excess_over) * row.rate);
                break;
            }
        }
    }
    let periodic_fed = round2(non_neg(tentative - dependents_credit) / periods);
    let bonus_fed = if non_periodic_gross > 0.0 {
        round2(non_periodic_gross * 0.22)
    } else {
        0.0
    };
    let federal_tax = round2(periodic_fed + bonus_fed + extra_per_period);

    // State & Local
    let state_tax = if let Some(sched) = tables.us_state_brackets.get(state) {
        round2(us_bracket_withholding(
            periodic_gross,
            non_periodic_gross,
            periods,
            filing_status,
            sched,
        ))
    } else {
        let rate = tables.us_state_flat_rate.get(state).copied().unwrap_or(0.0);
        round2(taxable_gross * rate)
    };

    let local_tax = compute_us_local_withholding(
        state,
        taxable_gross,
        periodic_gross,
        non_periodic_gross,
        periods,
        filing_status,
        local_tax_code,
        tables,
    );

    let income_tax = round2(federal_tax + state_tax + local_tax);
    let net_pay = round2(
        taxable_gross - ss_employee - medicare_employee - add_medicare - income_tax,
    );

    UsBreakdown {
        edition: c.edition.clone(),
        pensionable_earnings: taxable_gross,
        insurable_earnings: taxable_gross,
        periodic_gross,
        non_periodic_gross,
        taxable_gross,
        social_security_employee: ss_employee,
        social_security_employer: ss_employer,
        medicare_employee,
        medicare_employer,
        additional_medicare_employee: add_medicare,
        federal_tax,
        state_tax,
        local_tax,
        income_tax,
        net_pay,
        annual_taxable_income: round2(periodic_gross * periods + non_periodic_gross),
    }
}

pub(crate) fn us_annual_progressive_tax(annual_income: f64, profile: &StateBracketProfile) -> f64 {
    let ti = non_neg(annual_income - profile.standard_deduction);
    let mut tax = 0.0;
    let mut prev = 0.0;
    for (i, &rate) in profile.rates.iter().enumerate() {
        let ceiling = profile.thresholds.get(i).copied().unwrap_or(f64::INFINITY);
        let slice = (ti - prev).max(0.0).min(ceiling - prev);
        if slice <= 0.0 {
            break;
        }
        tax += slice * rate;
        prev = ceiling;
        if ti <= ceiling {
            break;
        }
    }
    round2(tax)
}

fn us_bracket_withholding(
    periodic_gross: f64,
    non_periodic_gross: f64,
    periods: f64,
    filing_status: &str,
    schedule: &StateBracketSchedule,
) -> f64 {
    let Some(profile) = schedule.get(filing_status).or_else(|| schedule.get("single")) else {
        return 0.0;
    };
    let annual_tax = us_annual_progressive_tax(periodic_gross * periods, profile);
    let periodic_tax = round2(annual_tax / periods);
    let bonus_tax = if non_periodic_gross > 0.0 {
        round2(non_periodic_gross * profile.supplemental_rate)
    } else {
        0.0
    };
    round2(periodic_tax + bonus_tax)
}

fn parse_ohio_sd_rate(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.len() <= 5 || !trimmed[..5].eq_ignore_ascii_case("OHSD:") {
        return None;
    }
    let digits = &trimmed[5..];
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    let mut seen_dot = false;
    let mut prefix = String::new();
    for ch in digits.chars() {
        if ch == '.' {
            if seen_dot {
                break;
            }
            seen_dot = true;
        }
        prefix.push(ch);
    }
    let rate = prefix.parse::<f64>().ok()?;
    if !rate.is_finite() || rate <= 0.0 || rate > 10.0 {
        return None;
    }
    Some(js_round(rate * 10000.0) / 10000.0)
}

#[allow(clippy::too_many_arguments)]
fn compute_us_local_withholding(
    state: &str,
    taxable_gross: f64,
    periodic_gross: f64,
    non_periodic_gross: f64,
    periods: f64,
    filing_status: &str,
    local_tax_code: Option<&str>,
    tables: &PayrollTables,
) -> f64 {
    let Some(raw) = local_tax_code.map(str::trim).filter(|s| !s.is_empty()) else {
        return 0.0;
    };
    let code = raw.to_ascii_uppercase();
    match code.as_str() {
        "NYC" => us_bracket_withholding(
            periodic_gross,
            non_periodic_gross,
            periods,
            filing_status,
            &tables.us_nyc_schedule,
        ),
        "YONKERS" if state == "NY" => {
            if let Some(ny_sched) = tables.us_state_brackets.get("NY") {
                let ny = round2(us_bracket_withholding(
                    periodic_gross,
                    non_periodic_gross,
                    periods,
                    filing_status,
                    ny_sched,
                ));
                round2(ny * 0.1675)
            } else {
                0.0
            }
        }
        "PHILADELPHIA" if state == "PA" => round2(taxable_gross * 0.038398),
        "PITTSBURGH" if state == "PA" => round2(taxable_gross * 0.03),
        "DETROIT" if state == "MI" => round2(taxable_gross * 0.024),
        _ => {
            if state == "MD" && code.starts_with("MD_") {
                let county = code[3..].trim();
                if let Some(md) = tables.us_md_counties.iter().find(|m| m.code == county) {
                    return round2(taxable_gross * md.rate);
                }
            }
            if state == "OH" {
                if let Some(pct) = parse_ohio_sd_rate(&code) {
                    return round2(taxable_gross * (pct / 100.0));
                }
            }
            0.0
        }
    }
}
