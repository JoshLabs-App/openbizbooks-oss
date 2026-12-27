//! 用途：加美销售税（GST/HST/PST/QST）、CRA/IRS 分档里程抵扣与税务汇总计算引擎。
//! Authoritative Sales Tax, CRA/IRS Mileage, GST Threshold & Tax Report Engine.
//! Driven by the active `TaxPack` so annual rate updates require zero client code changes.

use crate::money::{format_fixed2, js_round, round2};
use crate::taxpack::{active_taxpack, TaxPack};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaxComponent {
    #[serde(rename = "type")]
    pub tax_type: String,
    pub rate: f64,
    pub amount: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaxCalculation {
    pub taxes: Vec<TaxComponent>,
    pub total: f64,
}

/// Sales tax by component for a province. An unknown province is an explicit
/// error — never a silent Ontario fallback (the posting layer agrees).
pub fn calculate_sales_tax(
    subtotal: f64,
    province: &str,
    pack: &TaxPack,
) -> Result<TaxCalculation, crate::errors::CoreError> {
    let normalized = province.trim().to_ascii_uppercase();
    let Some(list) = pack.sales_tax.ca_provinces.get(&normalized) else {
        return Err(crate::sales_tax::unknown_region_error("CA", province));
    };
    let mut taxes = Vec::new();
    let mut tax_sum = 0.0;
    for c in list {
        let amount = round2(subtotal * c.rate);
        tax_sum += amount;
        taxes.push(TaxComponent {
            tax_type: c.tax_type.clone(),
            rate: c.rate,
            amount,
        });
    }
    Ok(TaxCalculation {
        taxes,
        total: round2(subtotal + tax_sum),
    })
}

pub fn calculate_quick_method_remittance(
    gross_taxable_sales: f64,
    province: &str,
    pack: &TaxPack,
) -> f64 {
    let rate = pack
        .reports
        .quick_method_rates
        .get(province)
        .copied()
        .unwrap_or(0.088);
    round2(gross_taxable_sales * rate)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuickVsRegular {
    pub quick: f64,
    pub regular: f64,
    pub recommended: String,
}

pub fn compare_quick_vs_regular(
    gross_sales: f64,
    hst_collected: f64,
    itc_total: f64,
    province: &str,
    pack: &TaxPack,
) -> QuickVsRegular {
    let quick = calculate_quick_method_remittance(gross_sales, province, pack);
    let regular = round2(hst_collected - itc_total);
    let recommended = if quick <= regular { "quick" } else { "regular" }.to_string();
    QuickVsRegular {
        quick,
        regular,
        recommended,
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct RevenueEntry {
    pub date: String,
    pub amount: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThresholdStatus {
    pub rolling_total: f64,
    pub threshold: f64,
    pub percent_of_threshold: f64,
    pub must_register: bool,
    pub approaching: bool,
}

/// Computes exact 1-year-prior ISO cutoff (`YYYY-MM-DD`), handling Feb 29 -> Mar 01 like JS `Date.setFullYear(y - 1)`.
pub fn gst_threshold_cutoff_iso(as_of: &str) -> String {
    let parts: Vec<&str> = as_of.trim().split('-').collect();
    if parts.len() >= 3 {
        let y = parts[0].parse::<i32>().unwrap_or(2026) - 1;
        let m = parts[1].parse::<u32>().unwrap_or(1);
        let d = parts[2]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse::<u32>()
            .unwrap_or(1);
        let is_leap = (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
        if m == 2 && d == 29 && !is_leap {
            return format!("{y:04}-03-01");
        }
        return format!("{y:04}-{m:02}-{d:02}");
    }
    as_of.to_string()
}

pub fn compute_gst_threshold_status(
    entries: &[RevenueEntry],
    as_of: &str,
    pack: &TaxPack,
) -> ThresholdStatus {
    let cutoff = gst_threshold_cutoff_iso(as_of);
    let threshold = pack.sales_tax.gst_registration_threshold;
    let raw_sum: f64 = entries
        .iter()
        .filter(|e| e.date.as_str() >= cutoff.as_str())
        .map(|e| e.amount)
        .sum();
    let rounded = round2(raw_sum);
    let pct_raw = ((rounded / threshold) * 100.0).min(100.0);
    let percent_of_threshold = js_round(pct_raw * 10.0) / 10.0;
    ThresholdStatus {
        rolling_total: rounded,
        threshold,
        percent_of_threshold,
        must_register: rounded >= threshold,
        approaching: rounded >= threshold * 0.8,
    }
}

pub fn assigned_gst_reporting_period(annual_taxable_supplies: f64, pack: &TaxPack) -> &'static str {
    if annual_taxable_supplies > pack.sales_tax.gst_reporting_quarterly_max {
        "monthly"
    } else if annual_taxable_supplies > pack.sales_tax.gst_reporting_annual_max {
        "quarterly"
    } else {
        "annual"
    }
}

// ---------------------------------------------------------------------------
// Mileage (CRA tiered + territorial bonus / IRS flat per-mile)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MileageTier {
    pub up_to: Option<f64>,
    pub rate: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MileageSchedule {
    pub country: String,
    pub year: i32,
    pub unit: String,
    pub currency: String,
    pub tiers: Vec<MileageTier>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MileageSegment {
    pub distance: f64,
    pub rate: f64,
    pub amount: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MileageDeduction {
    pub amount: f64,
    pub segments: Vec<MileageSegment>,
    pub schedule: MileageSchedule,
}

fn nearest_year<'a>(keys: impl Iterator<Item = &'a String>, year: i32) -> i32 {
    let mut yrs: Vec<i32> = keys.filter_map(|k| k.parse::<i32>().ok()).collect();
    yrs.sort_unstable();
    yrs.iter()
        .copied()
        .rfind(|&y| y <= year)
        .unwrap_or_else(|| yrs.first().copied().unwrap_or(year))
}

pub fn get_mileage_schedule(
    country: &str,
    year: i32,
    province: Option<&str>,
    pack: &TaxPack,
) -> MileageSchedule {
    get_mileage_schedule_on(country, year, province, None, pack)
}

/// 带行程日期的费率表：美国费率年内有改动时（2026 年 7 月 1 日起 76 美分）按日期分段取；
/// 日期缺省、或日期年份不是所取税表年份时，仍用该年的全年费率（不外推）。已入账的行程在保存时就存了金额与分段，不会被重算。
pub fn get_mileage_schedule_on(
    country: &str,
    year: i32,
    province: Option<&str>,
    date: Option<&str>,
    pack: &TaxPack,
) -> MileageSchedule {
    if country == "US" {
        let y = nearest_year(pack.mileage.us_flat_rates.keys(), year);
        let mut rate = pack
            .mileage
            .us_flat_rates
            .get(&y.to_string())
            .copied()
            .unwrap_or(0.725);
        if let (Some(d), Some(changes)) = (date, pack.mileage.us_rate_changes.get(&y.to_string())) {
            let d = d.trim();
            if d.len() >= 10 && d.get(0..4) == Some(y.to_string().as_str()) {
                for c in changes {
                    if d.get(0..10).map(|x| x >= c.from.as_str()).unwrap_or(false) {
                        rate = c.rate;
                    }
                }
            }
        }
        return MileageSchedule {
            country: country.to_string(),
            year: y,
            unit: "mile".to_string(),
            currency: "USD".to_string(),
            tiers: vec![MileageTier { up_to: None, rate }],
        };
    }

    let y = nearest_year(pack.mileage.ca_tier_rates.keys(), year);
    let [first, rest] = pack
        .mileage
        .ca_tier_rates
        .get(&y.to_string())
        .copied()
        .unwrap_or([0.73, 0.67]);
    let bonus = if province
        .map(|p| pack.mileage.ca_territories.iter().any(|t| t == p))
        .unwrap_or(false)
    {
        pack.mileage.ca_territory_bonus
    } else {
        0.0
    };

    MileageSchedule {
        country: country.to_string(),
        year: y,
        unit: "km".to_string(),
        currency: "CAD".to_string(),
        tiers: vec![
            MileageTier {
                up_to: Some(pack.mileage.ca_first_tier_km),
                rate: round2(first + bonus),
            },
            MileageTier {
                up_to: None,
                rate: round2(rest + bonus),
            },
        ],
    }
}

pub fn calc_mileage_deduction_with_schedule(
    distance: f64,
    prior_ytd: f64,
    schedule: MileageSchedule,
) -> MileageDeduction {
    let mut segments = Vec::new();
    let mut cursor = prior_ytd.max(0.0);
    let mut remaining = distance.max(0.0);
    let mut raw_total = 0.0;

    for tier in &schedule.tiers {
        if remaining <= 0.0 {
            break;
        }
        let cap = tier.up_to.unwrap_or(f64::INFINITY);
        if cursor >= cap {
            continue;
        }
        let take = remaining.min(cap - cursor);
        if take <= 0.0 {
            continue;
        }
        raw_total += take * tier.rate;
        segments.push(MileageSegment {
            distance: take,
            rate: tier.rate,
            amount: round2(take * tier.rate),
        });
        remaining -= take;
        cursor += take;
    }

    MileageDeduction {
        amount: round2(raw_total),
        segments,
        schedule,
    }
}

pub fn calc_mileage_deduction(
    country: &str,
    year: i32,
    province: Option<&str>,
    distance: f64,
    prior_ytd: f64,
    pack: &TaxPack,
) -> MileageDeduction {
    let schedule = get_mileage_schedule(country, year, province, pack);
    calc_mileage_deduction_with_schedule(distance, prior_ytd, schedule)
}

// ---------------------------------------------------------------------------
// Tax Reports (T2125, GIFI, Schedule C, GST/HST, 1099-NEC)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseReportRow {
    #[serde(default)]
    pub category_id: String,
    pub t2125_line: Option<String>,
    pub amount: f64,
    pub meals_percent: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCRow {
    #[serde(rename = "scheduleCLine")]
    pub schedule_c_line: String,
    pub amount: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LineSummary {
    pub line: String,
    pub label: String,
    pub amount: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomeReportRow {
    pub amount: f64,
    pub hst_amount: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GstHstSummary {
    pub line101: f64,
    pub line103: f64,
    /// Line 104 adjustments (bad debts etc.); not tracked in ledger yet, owner enters on return.
    #[serde(default)]
    pub line104: f64,
    /// Line 105 = 103 + 104.
    #[serde(default)]
    pub line105: f64,
    pub line106: f64,
    /// Line 107 ITC adjustments; not tracked in ledger yet, owner enters on return.
    #[serde(default)]
    pub line107: f64,
    /// Line 108 = 106 + 107 (total ITCs and adjustments), NOT collected tax.
    pub line108: f64,
    /// Line 109 net tax = 105 - 108.
    #[serde(default)]
    pub line109: f64,
    pub net_tax: f64,
    /// QST is filed separately with Revenu Québec (collected / ITR / net).
    #[serde(default)]
    pub qst_collected: f64,
    #[serde(default)]
    pub qst_itr: f64,
    #[serde(default)]
    pub qst_net: f64,
    /// PST collected (BC/MB/SK), filed on the provincial PST return.
    #[serde(default)]
    pub pst_collected: f64,
    /// Pre-split combined-tax cents still inside the GST/HST figures above
    /// (legacy entries are flagged, never silently rewritten).
    #[serde(default)]
    pub legacy_combined_tax: f64,
    /// Pre-split meals ITC claimed at 100% instead of 50%.
    #[serde(default)]
    pub legacy_meals_itc: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NecRow {
    pub payee_name: String,
    pub payee_tin: String,
    pub payee_address: String,
    pub amount: f64,
    pub requires1099: bool,
}

fn meals_factor(meals_percent: Option<f64>) -> f64 {
    match meals_percent {
        Some(p) if p.is_finite() => (p / 100.0).clamp(0.0, 1.0),
        _ => 1.0,
    }
}

fn split_num(s: &str) -> (Option<u64>, &str) {
    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        (None, s)
    } else {
        (digits.parse::<u64>().ok(), &s[digits.len()..])
    }
}

fn natural_cmp(a: &str, b: &str) -> Ordering {
    match (split_num(a), split_num(b)) {
        ((Some(na), ra), (Some(nb), rb)) => na.cmp(&nb).then_with(|| ra.cmp(rb)),
        _ => a.cmp(b),
    }
}

fn build_line_summary(
    rows: &[ExpenseReportRow],
    labels: &HashMap<String, String>,
) -> Vec<LineSummary> {
    let mut order: Vec<String> = Vec::new();
    let mut by_line: HashMap<String, f64> = HashMap::new();
    for row in rows {
        let Some(line) = row.t2125_line.as_ref().filter(|s| !s.is_empty()) else {
            continue;
        };
        let adjusted = row.amount * meals_factor(row.meals_percent);
        if !by_line.contains_key(line) {
            order.push(line.clone());
        }
        *by_line.entry(line.clone()).or_insert(0.0) += adjusted;
    }
    let mut out: Vec<LineSummary> = order
        .into_iter()
        .map(|line| {
            let label = labels.get(&line).cloned().unwrap_or_else(|| line.clone());
            let amount = round2(*by_line.get(&line).unwrap_or(&0.0));
            LineSummary {
                line,
                label,
                amount,
            }
        })
        .collect();
    out.sort_by(|a, b| a.line.cmp(&b.line));
    out
}

pub fn build_t2125_summary(rows: &[ExpenseReportRow], pack: &TaxPack) -> Vec<LineSummary> {
    build_line_summary(rows, &pack.reports.t2125_labels)
}

pub fn build_gifi_summary(rows: &[ExpenseReportRow], pack: &TaxPack) -> Vec<LineSummary> {
    build_line_summary(rows, &pack.reports.gifi_labels)
}

pub fn build_schedule_c_summary(rows: &[ScheduleCRow], pack: &TaxPack) -> Vec<LineSummary> {
    let mut order: Vec<String> = Vec::new();
    let mut by_line: HashMap<String, f64> = HashMap::new();
    for row in rows {
        if !by_line.contains_key(&row.schedule_c_line) {
            order.push(row.schedule_c_line.clone());
        }
        *by_line.entry(row.schedule_c_line.clone()).or_insert(0.0) += row.amount;
    }
    let mut out: Vec<LineSummary> = order
        .into_iter()
        .map(|line| {
            let label = pack
                .reports
                .schedule_c_labels
                .get(&line)
                .cloned()
                .unwrap_or_else(|| line.clone());
            let amount = round2(*by_line.get(&line).unwrap_or(&0.0));
            LineSummary {
                line,
                label,
                amount,
            }
        })
        .collect();
    out.sort_by(|a, b| natural_cmp(&a.line, &b.line));
    out
}

pub fn build_schedule_c_income_summary(rows: &[ScheduleCRow]) -> Vec<LineSummary> {
    let income_labels: HashMap<&str, &str> = HashMap::from([
        ("1", "Gross receipts or sales"),
        ("2", "Returns and allowances"),
        ("6", "Other income"),
    ]);
    let mut order: Vec<String> = Vec::new();
    let mut by_line: HashMap<String, f64> = HashMap::new();
    for row in rows {
        if !by_line.contains_key(&row.schedule_c_line) {
            order.push(row.schedule_c_line.clone());
        }
        *by_line.entry(row.schedule_c_line.clone()).or_insert(0.0) += row.amount;
    }
    let mut out: Vec<LineSummary> = order
        .into_iter()
        .map(|line| {
            let label = income_labels
                .get(line.as_str())
                .map(|s| (*s).to_string())
                .unwrap_or_else(|| line.clone());
            let amount = round2(*by_line.get(&line).unwrap_or(&0.0));
            LineSummary {
                line,
                label,
                amount,
            }
        })
        .collect();
    out.sort_by(|a, b| natural_cmp(&a.line, &b.line));
    out
}

pub fn build_gst_hst_summary(income: &[IncomeReportRow], itc_total: f64) -> GstHstSummary {
    let line101: f64 = income.iter().map(|r| r.amount).sum();
    let line103: f64 = income.iter().map(|r| r.hst_amount).sum();
    let line106 = round2(itc_total);
    GstHstSummary {
        line101,
        line103,
        line104: 0.0,
        line105: round2(line103),
        line106,
        line107: 0.0,
        line108: line106,
        line109: round2(line103 - line106),
        net_tax: round2(line103 - line106),
        qst_collected: 0.0,
        qst_itr: 0.0,
        qst_net: 0.0,
        pst_collected: 0.0,
        legacy_combined_tax: 0.0,
        legacy_meals_itc: 0.0,
    }
}

fn csv_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

fn format_line_csv(header: &str, rows: &[LineSummary]) -> String {
    let body = rows
        .iter()
        .map(|r| format!("{},{},{}", r.line, csv_quote(&r.label), format_fixed2(r.amount)))
        .collect::<Vec<_>>()
        .join("\n");
    format!("{header}{body}")
}

pub fn format_t2125_csv(rows: &[LineSummary]) -> String {
    format_line_csv("T2125 Line,Description,Amount (CAD)\n", rows)
}

pub fn format_gifi_csv(rows: &[LineSummary]) -> String {
    format_line_csv("GIFI Code,Description,Amount (CAD)\n", rows)
}

pub fn format_schedule_c_csv(rows: &[LineSummary]) -> String {
    format_line_csv("Schedule C Line,Description,Amount (USD)\n", rows)
}

pub fn format_gst_hst_csv(s: &GstHstSummary) -> String {
    let mut rows = vec![
        "Line,Description,Amount (CAD)".to_string(),
        format!("101,Total sales and other revenue,{}", format_fixed2(s.line101)),
        format!("103,Total GST/HST collected,{}", format_fixed2(s.line103)),
        format!("104,Adjustments (enter on return if any),{}", format_fixed2(s.line104)),
        format!("105,Total GST/HST and adjustments (103 + 104),{}", format_fixed2(s.line105)),
        format!("106,Total ITCs,{}", format_fixed2(s.line106)),
        format!("107,ITC adjustments (enter on return if any),{}", format_fixed2(s.line107)),
        format!("108,Total ITCs and adjustments (106 + 107),{}", format_fixed2(s.line108)),
        format!("109,Net tax (105 - 108; positive = owing),{}", format_fixed2(s.line109)),
        "Status,Worksheet only - not filed; file through CRA NETFILE / My Business Account,".to_string(),
    ];
    if s.qst_collected != 0.0 || s.qst_itr != 0.0 {
        rows.push(format!("QST,QST collected (file with Revenu Quebec),{}", format_fixed2(s.qst_collected)));
        rows.push(format!("ITR,Total QST ITRs,{}", format_fixed2(s.qst_itr)));
        rows.push(format!("QST Net,Net QST (collected - ITR),{}", format_fixed2(s.qst_net)));
    }
    if s.pst_collected != 0.0 {
        rows.push(format!("PST,PST collected (provincial PST return),{}", format_fixed2(s.pst_collected)));
    }
    if s.legacy_combined_tax != 0.0 {
        rows.push(format!(
            "Note,Legacy combined-tax entries included above (PST/QST not yet split; restate before filing),{}",
            format_fixed2(s.legacy_combined_tax)
        ));
    }
    if s.legacy_meals_itc != 0.0 {
        rows.push(format!(
            "Note,Legacy meals ITC claimed at 100% (only 50% is claimable; restate before filing),{}",
            format_fixed2(s.legacy_meals_itc)
        ));
    }
    rows.join("\n")
}

pub fn format_1099_nec_csv(rows: &[NecRow], year: i32) -> String {
    let mut lines =
        vec!["Form,Year,Payee Name,TIN,Address,Nonemployee Compensation (USD),Requires 1099".to_string()];
    for r in rows {
        lines.push(format!(
            "1099-NEC,{year},{},{},{},{},{}",
            csv_quote(&r.payee_name),
            csv_quote(&r.payee_tin),
            csv_quote(&r.payee_address),
            format_fixed2(r.amount),
            if r.requires1099 { "YES" } else { "NO" }
        ));
    }
    lines.join("\n")
}

/// Convenience entry using the currently active `TaxPack`.
pub fn current_mileage_deduction(
    country: &str,
    year: i32,
    province: Option<&str>,
    distance: f64,
    prior_ytd: f64,
) -> MileageDeduction {
    let pack = active_taxpack();
    calc_mileage_deduction(country, year, province, distance, prior_ytd, &pack)
}
