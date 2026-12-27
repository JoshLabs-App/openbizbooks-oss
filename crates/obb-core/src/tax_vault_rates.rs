//! 用途：按国家/地区与公司形态（CA/US 独资或公司及通用保守税率）估算所得税与自雇税预备金及分期预缴日历。

use crate::errors::CoreError;
use crate::money::Cents;
use crate::payroll_engine::{
    bracket_tax, default_provincial_tcp, federal_basic_personal_amount, normalize_us_state,
    us_annual_progressive_tax,
};
use crate::tax_calendar::filing_period;
use crate::taxpack::TaxPack;
use crate::tools::common::BookProfile;

const CA_INSTALLMENT_THRESHOLD_CENTS: i64 = 300_000; // $3,000.00
const US_INSTALLMENT_THRESHOLD_CENTS: i64 = 100_000; // $1,000.00
const GENERIC_CONSERVATIVE_BPS: i64 = 2_500; // 25.00%

#[derive(Debug, Default)]
pub(super) struct IncomeTaxEstimate {
    pub(super) estimated_mode: String,
    pub(super) federal_income_tax_cents: i64,
    pub(super) provincial_or_state_income_tax_cents: i64,
    pub(super) income_tax_reserve_cents: i64,
    pub(super) self_employment_tax_cents: i64,
    pub(super) quarterly_installment_required: bool,
    pub(super) installment_threshold_cents: Option<i64>,
    pub(super) installment_dates: Vec<String>,
    pub(super) next_tax_deadline_date: Option<String>,
    pub(super) next_tax_deadline_label_zh: String,
    pub(super) next_tax_deadline_label_en: String,
    pub(super) installment_reminder_zh: Option<String>,
    pub(super) installment_reminder_en: Option<String>,
    pub(super) assumptions_zh: String,
    pub(super) assumptions_en: String,
}

fn mul_bps(cents: i64, bps: i64) -> Result<i64, CoreError> {
    Cents(cents)
        .checked_mul_bps(bps)
        .map(|c| c.0)
        .map_err(|e| CoreError::new("INTERNAL_ERROR", e))
}

fn next_due_from_calendar(dates: &[String], as_of_date: &str, rollover: String) -> String {
    dates
        .iter()
        .find(|d| d.as_str() >= as_of_date)
        .cloned()
        .unwrap_or(rollover)
}

pub(super) fn estimate_income_and_se_taxes(
    book: &BookProfile,
    year: i64,
    as_of_date: &str,
    taxable_profit_cents: i64,
    pack: &TaxPack,
) -> Result<IncomeTaxEstimate, CoreError> {
    let country = book.country.trim().to_ascii_uppercase();
    let legal_form = book.legal_form.trim().to_ascii_lowercase();
    let is_corp = legal_form == "corporation";

    match (country.as_str(), is_corp) {
        ("CA", false) => estimate_ca_sole_prop(book, year, as_of_date, taxable_profit_cents, pack),
        ("CA", true) => estimate_ca_corporation(book, as_of_date, taxable_profit_cents),
        ("US", false) => estimate_us_sole_prop(book, year, as_of_date, taxable_profit_cents, pack),
        ("US", true) => estimate_us_corporation(book, year, as_of_date, taxable_profit_cents, pack),
        _ => estimate_generic_conservative(book, year, taxable_profit_cents),
    }
}

fn estimate_ca_sole_prop(
    book: &BookProfile,
    year: i64,
    as_of_date: &str,
    taxable_profit_cents: i64,
    pack: &TaxPack,
) -> Result<IncomeTaxEstimate, CoreError> {
    let edition = pack
        .payroll
        .ca_editions
        .get("2026-jul")
        .or_else(|| pack.payroll.ca_editions.values().next())
        .ok_or_else(|| CoreError::new("TAXPACK_ERROR", "missing CA payroll edition in active TaxPack"))?;

    let raw_prov = book.region.trim().to_ascii_uppercase();
    let province = if raw_prov == "QC" || edition.provincial.contains_key(&raw_prov) {
        raw_prov
    } else {
        "ON".to_string()
    };

    let cra_dates = vec![
        format!("{year:04}-03-15"),
        format!("{year:04}-06-15"),
        format!("{year:04}-09-15"),
        format!("{year:04}-12-15"),
    ];
    let next_cra_q = next_due_from_calendar(&cra_dates, as_of_date, format!("{:04}-03-15", year + 1));
    let annual_balance_due = format!("{:04}-04-30", year + 1);

    let (fed_cents, prov_cents, se_cents) = if taxable_profit_cents > 0 {
        let net = Cents(taxable_profit_cents).to_dollars();

        let fed_gross = bracket_tax(
            net,
            &edition.federal.thresholds,
            &edition.federal.rates,
            &edition.federal.constants,
        );
        let fed_bpa = federal_basic_personal_amount(net);
        let t3 = (fed_gross - edition.federal_lowest_rate * fed_bpa).max(0.0);

        let (fed_tax, prov_tax) = if province == "QC" {
            let t1 = (t3 - edition.qc_federal_abatement * t3).max(0.0);
            let qc = &pack.payroll.qc;
            let lowest_qc = qc.rates.first().copied().unwrap_or(0.0);
            let qc_gross = bracket_tax(net, &qc.thresholds, &qc.rates, &qc.constants);
            let t2_qc = (qc_gross - lowest_qc * qc.basic_personal).max(0.0);
            (t1, t2_qc)
        } else {
            let prov_table = &edition.provincial[&province];
            let lowest_prov = prov_table.rates.first().copied().unwrap_or(0.0);
            let prov_bpa = default_provincial_tcp(&province, net, edition);
            let prov_gross = bracket_tax(
                net,
                &prov_table.thresholds,
                &prov_table.rates,
                &prov_table.constants,
            );
            let t2 = (prov_gross - lowest_prov * prov_bpa).max(0.0);
            (t3, t2)
        };

        let (se_rate, se_cap) = if province == "QC" {
            (edition.qpp_total_rate * 2.0, edition.qpp_max_total * 2.0)
        } else {
            (edition.cpp_total_rate * 2.0, edition.cpp_max_total * 2.0)
        };
        let contributory = (net - edition.cpp_basic_exemption).max(0.0);
        let se_cpp = (contributory * se_rate).min(se_cap).max(0.0);

        (
            Cents::from_dollars(fed_tax).0,
            Cents::from_dollars(prov_tax).0,
            Cents::from_dollars(se_cpp).0,
        )
    } else {
        (0, 0, 0)
    };

    let income_tax_cents = fed_cents + prov_cents;
    let total_personal_tax = income_tax_cents + se_cents;
    let installment_required = total_personal_tax >= CA_INSTALLMENT_THRESHOLD_CENTS;

    let (next_date, label_zh, label_en, rem_zh, rem_en) = if installment_required {
        (
            Some(next_cra_q.clone()),
            "CRA 季度预缴截止日".to_string(),
            "Next CRA quarterly instalment due".to_string(),
            Some(format!(
                "预估本年所得税与自雇 CPP 合计已达到 $3,000 门槛，按 CRA 规定需季度预缴（3/15、6/15、9/15、12/15），下一次截止日为 {next_cra_q}。"
            )),
            Some(format!(
                "Estimated net income tax + self-employed CPP is >= $3,000; CRA quarterly instalments apply (Mar 15, Jun 15, Sep 15, Dec 15). Next due: {next_cra_q}."
            )),
        )
    } else {
        (
            Some(annual_balance_due.clone()),
            "CRA 年度清缴截止日（申报截止 6/15）".to_string(),
            "CRA T1 balance payment due (return due Jun 15)".to_string(),
            None,
            None,
        )
    };

    let cpp_label = if province == "QC" { "QPP" } else { "CPP" };
    Ok(IncomeTaxEstimate {
        estimated_mode: "ca_sole_prop_2026_jul".to_string(),
        federal_income_tax_cents: fed_cents,
        provincial_or_state_income_tax_cents: prov_cents,
        income_tax_reserve_cents: income_tax_cents,
        self_employment_tax_cents: se_cents,
        quarterly_installment_required: installment_required,
        installment_threshold_cents: Some(CA_INSTALLMENT_THRESHOLD_CENTS),
        installment_dates: cra_dates,
        next_tax_deadline_date: next_date,
        next_tax_deadline_label_zh: label_zh,
        next_tax_deadline_label_en: label_en,
        installment_reminder_zh: rem_zh,
        installment_reminder_en: rem_en,
        assumptions_zh: format!(
            "基于 TaxPack 2026-jul 联邦与 {province} 累进税阶（扣除基本个人免税额 BPA）估算所得税，并按自雇双倍 {cpp_label}（受年度上限约束）计提。"
        ),
        assumptions_en: format!(
            "Estimated using TaxPack 2026-jul federal & {province} progressive brackets (net of BPA) plus self-employed double {cpp_label} up to the annual maximum."
        ),
    })
}

fn ca_provincial_sbd_bps(region: &str) -> i64 {
    match region.trim().to_ascii_uppercase().as_str() {
        "ON" => 320,
        "BC" => 200,
        "AB" => 200,
        "QC" => 320,
        _ => 300,
    }
}

fn estimate_ca_corporation(
    book: &BookProfile,
    as_of_date: &str,
    taxable_profit_cents: i64,
) -> Result<IncomeTaxEstimate, CoreError> {
    let prov = book.region.trim().to_ascii_uppercase();
    let fed_bps: i64 = 900;
    let prov_bps = ca_provincial_sbd_bps(&prov);
    let total_bps = fed_bps + prov_bps;

    let (fed_cents, prov_cents, total_cents) = if taxable_profit_cents > 0 {
        let total = mul_bps(taxable_profit_cents, total_bps)?;
        let fed = mul_bps(taxable_profit_cents, fed_bps)?;
        (fed, total - fed, total)
    } else {
        (0, 0, 0)
    };

    let ccpc_due = filing_period(
        "annual",
        book.fiscal_year_end_month,
        "corporation",
        as_of_date,
        0,
    )
    .due;
    let installment_required = total_cents >= CA_INSTALLMENT_THRESHOLD_CENTS;
    let (rem_zh, rem_en) = if installment_required {
        (
            Some(format!(
                "预估企业所得税已达到 $3,000 门槛，按 CRA CCPC 规定通常需按月/按季分期预缴，年度清缴截止日为 {ccpc_due}。"
            )),
            Some(format!(
                "Estimated CCPC tax is >= $3,000; CRA corporate instalments may apply prior to the balance-due date {ccpc_due}."
            )),
        )
    } else {
        (None, None)
    };

    Ok(IncomeTaxEstimate {
        estimated_mode: "ca_ccpc_small_business".to_string(),
        federal_income_tax_cents: fed_cents,
        provincial_or_state_income_tax_cents: prov_cents,
        income_tax_reserve_cents: total_cents,
        self_employment_tax_cents: 0,
        quarterly_installment_required: installment_required,
        installment_threshold_cents: Some(CA_INSTALLMENT_THRESHOLD_CENTS),
        installment_dates: vec![],
        next_tax_deadline_date: Some(ccpc_due),
        next_tax_deadline_label_zh: "CCPC 企业所得税清缴截止日（财年后 3 个月）".to_string(),
        next_tax_deadline_label_en: "CCPC corporate tax balance due (3 months after FYE)".to_string(),
        installment_reminder_zh: rem_zh,
        installment_reminder_en: rem_en,
        assumptions_zh: format!(
            "按加拿大 CCPC 小企业优惠税率计算：联邦 9.0% + {} 省 {:.1}%（合计 {:.1}%）。",
            if prov.is_empty() { "ON" } else { &prov },
            prov_bps as f64 / 100.0,
            total_bps as f64 / 100.0,
        ),
        assumptions_en: format!(
            "Estimated using Canadian CCPC small business rate: 9.0% federal + {:.1}% {} provincial ({:.1}% combined).",
            prov_bps as f64 / 100.0,
            if prov.is_empty() { "ON" } else { &prov },
            total_bps as f64 / 100.0,
        ),
    })
}

fn estimate_us_sole_prop(
    book: &BookProfile,
    year: i64,
    as_of_date: &str,
    taxable_profit_cents: i64,
    pack: &TaxPack,
) -> Result<IncomeTaxEstimate, CoreError> {
    let state = normalize_us_state(&book.region, &pack.payroll);
    let irs_dates = vec![
        format!("{year:04}-04-15"),
        format!("{year:04}-06-15"),
        format!("{year:04}-09-15"),
        format!("{:04}-01-15", year + 1),
    ];
    let next_irs_q = next_due_from_calendar(
        &irs_dates,
        as_of_date,
        format!("{:04}-04-15", year + 1),
    );
    let annual_due = format!("{:04}-04-15", year + 1);

    let (fed_cents, state_cents, se_cents) = if taxable_profit_cents > 0 {
        let net = Cents(taxable_profit_cents).to_dollars();
        let fica = &pack.payroll.us_fica;
        let se_earnings = net * 0.9235;
        let ss_rate = fica.ss_employee_rate + fica.ss_employer_rate;
        let med_rate = fica.medicare_employee_rate + fica.medicare_employer_rate;
        let ss_tax = se_earnings.min(fica.ss_wage_base) * ss_rate;
        let med_tax = se_earnings * med_rate;
        let add_med_tax =
            (se_earnings - fica.add_medicare_threshold).max(0.0) * fica.add_medicare_rate;
        let se_tax_cents = Cents::from_dollars(ss_tax + med_tax + add_med_tax).0;

        let half_se = Cents(se_tax_cents).to_dollars() * 0.5;
        let agi = (net - half_se).max(0.0);
        let adjusted = (agi - pack.payroll.pub15t_wage_adjustment.other).max(0.0);

        let mut fed_tax = 0.0;
        if let Some(rows) = pack.payroll.pub15t_standard.get("single") {
            for row in rows {
                if adjusted >= row.at_least
                    && row.but_less_than.map(|lt| adjusted < lt).unwrap_or(true)
                {
                    fed_tax = (row.base + (adjusted - row.excess_over) * row.rate).max(0.0);
                    break;
                }
            }
        }

        let state_tax = if let Some(sched) = pack.payroll.us_state_brackets.get(&state) {
            if let Some(profile) = sched.get("single") {
                us_annual_progressive_tax(agi, profile)
            } else {
                0.0
            }
        } else {
            let rate = pack
                .payroll
                .us_state_flat_rate
                .get(&state)
                .copied()
                .unwrap_or(0.0);
            (agi * rate).max(0.0)
        };

        (
            Cents::from_dollars(fed_tax).0,
            Cents::from_dollars(state_tax).0,
            se_tax_cents,
        )
    } else {
        (0, 0, 0)
    };

    let income_tax_cents = fed_cents + state_cents;
    let total_irs_tax = income_tax_cents + se_cents;
    let installment_required = total_irs_tax >= US_INSTALLMENT_THRESHOLD_CENTS;

    let (next_date, label_zh, label_en, rem_zh, rem_en) = if installment_required {
        (
            Some(next_irs_q.clone()),
            "IRS 季度预缴截止日".to_string(),
            "Next IRS quarterly estimated tax due".to_string(),
            Some(format!(
                "预估联邦/州所得税与自雇税（SE Tax）已达 $1,000 门槛，按 IRS Form 1040-ES 日历（4/15、6/15、9/15、次年 1/15）下次预缴截止日为 {next_irs_q}。"
            )),
            Some(format!(
                "Estimated income + SE tax is >= $1,000; IRS Form 1040-ES quarterly schedule applies (Apr 15, Jun 15, Sep 15, Jan 15). Next due: {next_irs_q}."
            )),
        )
    } else {
        (
            Some(annual_due),
            "IRS 年度报税与清缴截止日".to_string(),
            "IRS annual tax return & payment due".to_string(),
            None,
            None,
        )
    };

    Ok(IncomeTaxEstimate {
        estimated_mode: "us_sole_prop_se_pub15t".to_string(),
        federal_income_tax_cents: fed_cents,
        provincial_or_state_income_tax_cents: state_cents,
        income_tax_reserve_cents: income_tax_cents,
        self_employment_tax_cents: se_cents,
        quarterly_installment_required: installment_required,
        installment_threshold_cents: Some(US_INSTALLMENT_THRESHOLD_CENTS),
        installment_dates: irs_dates,
        next_tax_deadline_date: next_date,
        next_tax_deadline_label_zh: label_zh,
        next_tax_deadline_label_en: label_en,
        installment_reminder_zh: rem_zh,
        installment_reminder_en: rem_en,
        assumptions_zh: format!(
            "按 IRS 自雇税（应税利润 × 92.35% × 15.3%，含社保工资上限）计提，扣减 50% SE Tax 后复用 Pub 15-T Single 税阶与 {state} 州税表估算。"
        ),
        assumptions_en: format!(
            "Estimated using IRS Self-Employment Tax (net × 92.35% × 15.3% with SS wage cap), then 50% SE deduction + Pub 15-T single brackets + {state} state tax table."
        ),
    })
}

fn estimate_us_corporation(
    book: &BookProfile,
    year: i64,
    as_of_date: &str,
    taxable_profit_cents: i64,
    pack: &TaxPack,
) -> Result<IncomeTaxEstimate, CoreError> {
    let state = normalize_us_state(&book.region, &pack.payroll);
    let state_rate_bps =
        (pack.payroll.us_state_flat_rate.get(&state).copied().unwrap_or(0.0) * 10_000.0).round()
            as i64;
    let (fed_cents, state_cents) = if taxable_profit_cents > 0 {
        (
            mul_bps(taxable_profit_cents, 2_100)?,
            mul_bps(taxable_profit_cents, state_rate_bps)?,
        )
    } else {
        (0, 0)
    };
    let corp_dates = vec![
        format!("{year:04}-04-15"),
        format!("{year:04}-06-15"),
        format!("{year:04}-09-15"),
        format!("{year:04}-12-15"),
    ];
    let next_due = next_due_from_calendar(&corp_dates, as_of_date, format!("{:04}-04-15", year + 1));
    let total_cents = fed_cents + state_cents;
    let installment_required = total_cents >= 50_000;

    Ok(IncomeTaxEstimate {
        estimated_mode: "us_corp_21pct".to_string(),
        federal_income_tax_cents: fed_cents,
        provincial_or_state_income_tax_cents: state_cents,
        income_tax_reserve_cents: total_cents,
        self_employment_tax_cents: 0,
        quarterly_installment_required: installment_required,
        installment_threshold_cents: Some(50_000),
        installment_dates: corp_dates,
        next_tax_deadline_date: Some(next_due),
        next_tax_deadline_label_zh: "IRS 企业所得税预缴截止日".to_string(),
        next_tax_deadline_label_en: "IRS corporate estimated tax due".to_string(),
        installment_reminder_zh: None,
        installment_reminder_en: None,
        assumptions_zh: format!(
            "按美国联邦企业所得税 21% + {state} 州参考税率（{:.2}%）保守预估。",
            state_rate_bps as f64 / 100.0
        ),
        assumptions_en: format!(
            "Estimated using 21% US federal corporate rate + {state} state reference rate ({:.2}%).",
            state_rate_bps as f64 / 100.0
        ),
    })
}

fn estimate_generic_conservative(
    book: &BookProfile,
    year: i64,
    taxable_profit_cents: i64,
) -> Result<IncomeTaxEstimate, CoreError> {
    let reserve = if taxable_profit_cents > 0 {
        mul_bps(taxable_profit_cents, GENERIC_CONSERVATIVE_BPS)?
    } else {
        0
    };
    Ok(IncomeTaxEstimate {
        estimated_mode: "generic_conservative".to_string(),
        federal_income_tax_cents: reserve,
        provincial_or_state_income_tax_cents: 0,
        income_tax_reserve_cents: reserve,
        self_employment_tax_cents: 0,
        quarterly_installment_required: false,
        installment_threshold_cents: None,
        installment_dates: vec![],
        next_tax_deadline_date: Some(format!("{:04}-04-30", year + 1)),
        next_tax_deadline_label_zh: "参考年度所得税申报窗口".to_string(),
        next_tax_deadline_label_en: "Reference annual tax filing window".to_string(),
        installment_reminder_zh: Some(format!(
            "当前账本国家（{}）未内置本地所得税阶，已按保守默认预备率 25% 预留所得税预备金；建议安装或核对本地税包。",
            book.country
        )),
        installment_reminder_en: Some(format!(
            "No statutory income tax schedule is bundled for {}; reserving a conservative 25% default rate.",
            book.country
        )),
        assumptions_zh: format!(
            "当前国家（{}）采用保守默认 25% 所得税预备率估算（generic_conservative）。",
            book.country
        ),
        assumptions_en: format!(
            "Country {} uses a conservative 25% default income tax reserve rate (generic_conservative).",
            book.country
        ),
    })
}
