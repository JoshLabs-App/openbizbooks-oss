//! 用途：加拿大法定工资扣缴引擎（CRA T4127 联邦/省税、CPP/CPP2、EI 及魁省 QPP/QPIP）。

use crate::money::{js_round, non_neg, round2};
use crate::payroll_engine::{CaBreakdown, PayrollYtd, Td1Claims};
use crate::taxpack::{CaEdition, PayrollTables, ProvincialMeta};

/// 按发薪日挑 T4127 版本（年份 + 1 月版 / 7 月版）；规则见 `PayrollTables::ca_edition_for_pay_date`。
fn select_ca_edition<'a>(pay_date: &str, tables: &'a PayrollTables) -> &'a CaEdition {
    tables.ca_edition_for_pay_date(pay_date)
}

pub(crate) fn bracket_tax(annual_income: f64, thresholds: &[f64], rates: &[f64], constants: &[f64]) -> f64 {
    let mut idx = 0;
    for &t in thresholds {
        if annual_income > t {
            idx += 1;
        } else {
            break;
        }
    }
    let r = rates.get(idx).or_else(|| rates.last()).copied().unwrap_or(0.0);
    let k = constants
        .get(idx)
        .or_else(|| constants.last())
        .copied()
        .unwrap_or(0.0);
    r * annual_income - k
}

fn basic_cpp_exemption_per_period(p: f64, edition: &CaEdition) -> f64 {
    if (p - 52.0).abs() < 1e-9 {
        67.3
    } else if (p - 26.0).abs() < 1e-9 {
        134.61
    } else if (p - 24.0).abs() < 1e-9 {
        145.83
    } else if (p - 12.0).abs() < 1e-9 {
        291.66
    } else {
        js_round((edition.cpp_basic_exemption / p) * 100.0) / 100.0
    }
}

/// 联邦基本个人免税额（2026 公式，常数写死；税表自带 `bpaf` 的年份走 `federal_bpa`）。
pub(crate) fn federal_basic_personal_amount(ni: f64) -> f64 {
    if ni <= 181_440.0 {
        16_452.0
    } else if ni >= 258_482.0 {
        14_829.0
    } else {
        16_452.0 - (ni - 181_440.0) * (1_623.0 / 77_042.0)
    }
}

/// T4127：BPAF / BPAMB 小数超过两位时，第三位 ≥5 则第二位加一，丢掉第三位。
/// 分以下的半分一律进位（CRA 公式口径）：2.675 这类二进制小数误差不能把它舍下去。
fn round_half_up_cent(v: f64) -> f64 {
    if v <= 0.0 {
        return 0.0;
    }
    ((v * 100.0) + 0.5 + 1e-7).floor() / 100.0
}

fn round_to_cent(v: f64) -> f64 {
    js_round(v * 100.0) / 100.0
}

/// 按税表版本取联邦基本个人免税额：税表带 `bpaf` 参数（2027 起）就用官方公式并四舍五入到分，否则沿用 2026 公式。
pub(crate) fn federal_bpa(ni: f64, edition: &CaEdition) -> f64 {
    match &edition.bpaf {
        Some(b) => {
            if ni <= b.lower_ni {
                b.max
            } else if ni >= b.upper_ni {
                b.min
            } else {
                round_to_cent(b.max - (ni - b.lower_ni) * (b.slope_numerator / b.slope_denominator))
            }
        }
        None => federal_basic_personal_amount(ni),
    }
}

fn manitoba_basic_personal_amount(ni: f64, edition: &CaEdition) -> f64 {
    match &edition.bpamb {
        Some(b) => {
            if ni <= b.lower_ni {
                b.max
            } else if ni >= b.upper_ni {
                0.0
            } else {
                round_to_cent(b.max - (ni - b.lower_ni) * (b.max / (b.upper_ni - b.lower_ni)))
            }
        }
        None => {
            if ni <= 200_000.0 {
                15_780.0
            } else if ni >= 400_000.0 {
                0.0
            } else {
                15_780.0 - (ni - 200_000.0) * (15_780.0 / 200_000.0)
            }
        }
    }
}

pub(crate) fn default_provincial_tcp(province: &str, annual_taxable_income: f64, edition: &CaEdition) -> f64 {
    if province == "MB" {
        return manitoba_basic_personal_amount(annual_taxable_income, edition);
    }
    if province == "YT" {
        return federal_bpa(annual_taxable_income, edition);
    }
    edition
        .provincial_meta
        .get(province)
        .map(|m| m.default_tcp)
        .unwrap_or(0.0)
}

fn ontario_health_premium(a: f64) -> f64 {
    if a <= 20_000.0 {
        0.0
    } else if a <= 36_000.0 {
        (0.06 * (a - 20_000.0)).min(300.0)
    } else if a <= 48_000.0 {
        (300.0 + 0.06 * (a - 36_000.0)).min(450.0)
    } else if a <= 72_000.0 {
        (450.0 + 0.25 * (a - 48_000.0)).min(600.0)
    } else if a <= 200_000.0 {
        (600.0 + 0.25 * (a - 72_000.0)).min(750.0)
    } else {
        (750.0 + 0.25 * (a - 200_000.0)).min(900.0)
    }
}

fn ontario_surtax(t4: f64, meta: &ProvincialMeta) -> f64 {
    let lower = meta.surtax_lower.unwrap_or(5_818.0);
    let upper = meta.surtax_upper.unwrap_or(7_446.0);
    if t4 <= lower {
        0.0
    } else if t4 <= upper {
        0.2 * (t4 - lower)
    } else {
        0.2 * (t4 - lower) + 0.36 * (t4 - upper)
    }
}

fn provincial_tax_reduction(
    province: &str,
    t4: f64,
    v1: f64,
    annual_taxable_income: f64,
    meta: &ProvincialMeta,
    dependant_y: f64,
) -> f64 {
    if province == "ON" {
        let base = meta.tax_reduction_base.unwrap_or(300.0);
        return (t4 + v1).min((2.0 * (base + dependant_y) - (t4 + v1)).max(0.0));
    }
    let base = meta.tax_reduction_base.unwrap_or(575.0);
    let cut = meta.tax_reduction_income_cutoff.unwrap_or(25_570.0);
    let end = meta.tax_reduction_phase_out_end.unwrap_or(41_722.0);
    if annual_taxable_income <= cut {
        t4.min(base)
    } else if annual_taxable_income <= end {
        t4.min(base - (annual_taxable_income - cut) * 0.0356)
    } else {
        0.0
    }
}

/// K2 / K2P 里「全年 CPP/QPP 基础部分 + EI + QPIP」的原始全年额（未乘税率、未封顶）。
#[derive(Clone, Copy)]
struct CreditBases {
    /// 全年 CPP/QPP 总缴费（乘基础占比之前）
    cpp_total: f64,
    ei: f64,
    qpip: f64,
    /// 奖金口径（T4127 官方例子）：每期 CPP 基础部分先取整到分再乘期数。
    /// 有值时直接当全年 CPP 基础部分用。
    cpp_base_rounded: Option<f64>,
}

/// 常规（无一次性收入）口径：本年已缴 + 剩余期数 × 本期。
fn regular_credit_bases(cpp: f64, ei: f64, qpip: f64, pr: f64, qc: bool, ytd: &PayrollYtd) -> CreditBases {
    let ytd_cpp = if qc { ytd.qpp_contributions } else { ytd.cpp_contributions };
    CreditBases {
        cpp_total: ytd_cpp + pr * cpp,
        ei: ytd.ei_premiums + pr * ei,
        qpip: ytd.qpip_premiums + pr * qpip,
        cpp_base_rounded: None,
    }
}

fn base_cpp_credit_annual(
    edition: &CaEdition,
    province: &str,
    pm: f64,
    bases: CreditBases,
    lowest: f64,
) -> f64 {
    let qc = province == "QC";
    let total_rate = if qc {
        edition.qpp_total_rate
    } else {
        edition.cpp_total_rate
    };
    let base_rate = if qc {
        edition.qpp_base_rate
    } else {
        edition.cpp_base_rate
    };
    let max_base = if qc {
        edition.qpp_max_base
    } else {
        edition.cpp_max_base
    };
    let base_ratio = base_rate / total_rate;
    let cpp_base_annual = (max_base * (pm / 12.0))
        .min(bases.cpp_base_rounded.unwrap_or(bases.cpp_total * base_ratio));

    let k2 = if qc {
        let ei_annual = edition.ei_qc_max_employee.min(bases.ei);
        let qpip_annual = edition.qpip_max_employee.min(bases.qpip);
        lowest * cpp_base_annual + lowest * ei_annual + lowest * qpip_annual
    } else {
        let ei_annual = edition.ei_max_employee.min(bases.ei);
        lowest * cpp_base_annual + lowest * ei_annual
    };
    // 奖金口径下省 / 地区的 K2P 取整到分（联邦 K2 不取整，T4127 官方例子就是这样）。
    // 省的这一步 CRA 没有文字说明，是对 PDOC 13 条奖金样例反推的取整方式，见 docs/OPEN-ITEMS.md O-28。
    let is_fed = (lowest - edition.federal_lowest_rate).abs() < 1e-12;
    if bases.cpp_base_rounded.is_some() && !is_fed {
        round_half_up_cent(k2)
    } else {
        k2
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn calculate_ca_payroll(
    raw_province: &str,
    pay_date: &str,
    raw_periodic: f64,
    raw_non_periodic: f64,
    p: f64,
    pr: f64,
    ytd: &PayrollYtd,
    td1: Option<&Td1Claims>,
    pensionable_months: Option<f64>,
    tables: &PayrollTables,
) -> CaBreakdown {
    let edition = select_ca_edition(pay_date, tables);
    let province = if raw_province == "QC" || edition.provincial.contains_key(raw_province) {
        raw_province
    } else {
        "ON"
    };
    let pm = pensionable_months.unwrap_or(12.0);
    let periodic_gross = raw_periodic.max(0.0);
    let non_periodic_gross = raw_non_periodic.max(0.0);
    let pensionable_earnings = periodic_gross + non_periodic_gross;
    let insurable_earnings = pensionable_earnings;
    let non_periodic_only = periodic_gross <= 0.0 && non_periodic_gross > 0.0;

    let qc = province == "QC";
    let total_rate = if qc {
        edition.qpp_total_rate
    } else {
        edition.cpp_total_rate
    };
    let max_total = if qc {
        edition.qpp_max_total
    } else {
        edition.cpp_max_total
    };
    let ytd_cpp = if qc {
        ytd.qpp_contributions
    } else {
        ytd.cpp_contributions
    };
    let ytd_cpp2 = if qc {
        ytd.qpp2_contributions
    } else {
        ytd.cpp2_contributions
    };

    let exemption = if non_periodic_only || non_periodic_gross >= pensionable_earnings {
        0.0
    } else {
        basic_cpp_exemption_per_period(p, edition)
    };
    let cpp_from_earnings = total_rate * (pensionable_earnings - exemption).max(0.0);
    let cpp_cap = (max_total * (pm / 12.0) - ytd_cpp).max(0.0);
    let cpp = round_half_up_cent(non_neg(cpp_cap.min(cpp_from_earnings)));

    let pi_ytd = ytd.pensionable_earnings;
    let w = pi_ytd.max(edition.ympe * (pm / 12.0));
    let cpp2_cap = (edition.cpp_max2 * (pm / 12.0) - ytd_cpp2).max(0.0);
    let cpp2_raw = (pi_ytd + pensionable_earnings - w).max(0.0) * edition.cpp2_rate;
    let cpp2 = round2(non_neg(cpp2_cap.min(cpp2_raw)));

    let ei_rate = if qc {
        edition.ei_qc_employee_rate
    } else {
        edition.ei_employee_rate
    };
    let ei_max = if qc {
        edition.ei_qc_max_employee
    } else {
        edition.ei_max_employee
    };
    let ei = round_half_up_cent(non_neg((ei_max - ytd.ei_premiums).min(ei_rate * insurable_earnings)));

    let qpip = if qc {
        round_half_up_cent(non_neg(
            (edition.qpip_max_employee - ytd.qpip_premiums)
                .min(edition.qpip_employee_rate * insurable_earnings),
        ))
    } else {
        0.0
    };

    let first_additional_ratio = 0.01 / total_rate;
    let f5 = round2(cpp * first_additional_ratio + cpp2);
    let periodic_portion = (pensionable_earnings - non_periodic_gross).max(0.0);
    let (f5a, f5b) = if pensionable_earnings > 0.0 && non_periodic_gross > 0.0 {
        let a = round2(f5 * (periodic_portion / pensionable_earnings));
        (a, round2(f5 - a))
    } else if non_periodic_only {
        (0.0, f5)
    } else {
        (f5, 0.0)
    };

    let periodic_net = (periodic_gross - f5a).max(0.0);
    let non_periodic_net = (non_periodic_gross - f5b).max(0.0);
    // 本年已付奖金：扣掉当时已扣的 CPP 附加缴费（F5BYTD）后并入全年应税收入（B1 - F4 - F5BYTD）
    let prev_np_net = (ytd.non_periodic_gross.max(0.0) - ytd.non_periodic_f5b.max(0.0)).max(0.0);
    let periodic_annual = non_neg(p * periodic_net);
    let has_bonus = non_periodic_net > 0.0;

    let calc_annual_pair = |a: f64, bases: CreditBases| -> (f64, f64) {
        let tc = td1
            .and_then(|t| t.federal_total_claim)
            .unwrap_or_else(|| federal_bpa(a, edition));
        let k1 = edition.federal_lowest_rate * tc;
        let k2 = base_cpp_credit_annual(edition, province, pm, bases, edition.federal_lowest_rate);
        let k4 = (edition.federal_lowest_rate * a).min(edition.federal_lowest_rate * edition.cea);
        let fed_gross = bracket_tax(
            a,
            &edition.federal.thresholds,
            &edition.federal.rates,
            &edition.federal.constants,
        );
        let t3 = non_neg(fed_gross - k1 - k2 - k4);

        if qc {
            let t1 = non_neg(t3 - edition.qc_federal_abatement * t3);
            let qc_table = &tables.qc;
            let lowest_prov = qc_table.rates.first().copied().unwrap_or(0.0);
            let tcp = td1
                .and_then(|t| t.provincial_total_claim)
                .unwrap_or(qc_table.basic_personal);
            let k1p = lowest_prov * tcp;
            let k2p = base_cpp_credit_annual(edition, "QC", pm, bases, lowest_prov);
            let qc_gross = bracket_tax(a, &qc_table.thresholds, &qc_table.rates, &qc_table.constants);
            let t2_qc = non_neg(qc_gross - k1p - k2p);
            return (t1, t2_qc);
        }

        let prov_table = &edition.provincial[province];
        let meta = &edition.provincial_meta[province];
        let lowest_prov = prov_table.rates.first().copied().unwrap_or(0.0);
        let tcp = td1
            .and_then(|t| t.provincial_total_claim)
            .unwrap_or_else(|| default_provincial_tcp(province, a, edition));
        let k1p = lowest_prov * tcp;
        let k2p = base_cpp_credit_annual(edition, province, pm, bases, lowest_prov);
        let lcp = match (meta.lcp_max, meta.lcp_rate) {
            (Some(lcp_max), Some(lcp_rate)) => {
                lcp_max.min(non_neg(td1.and_then(|t| t.lcp_contributions).unwrap_or(0.0)))
                    * lcp_rate
            }
            _ => 0.0,
        };
        let cea = if meta.uses_provincial_cea == Some(true) {
            (lowest_prov * a).min(lowest_prov * edition.cea)
        } else {
            0.0
        };
        let extra_ab = match (province == "AB", meta.k5p_threshold, meta.k5p_rate) {
            (true, Some(thresh), Some(rate)) => non_neg((k1p + k2p - thresh) * rate),
            _ => 0.0,
        };
        let prov_gross = bracket_tax(
            a,
            &prov_table.thresholds,
            &prov_table.rates,
            &prov_table.constants,
        );
        let t4_val = non_neg(prov_gross - (k1p + k2p + cea + lcp) - extra_ab);

        let t2_val = match province {
            "ON" => {
                let v1 = ontario_surtax(t4_val, meta);
                let v2 = ontario_health_premium(a);
                let s = provincial_tax_reduction(
                    "ON",
                    t4_val,
                    v1,
                    a,
                    meta,
                    td1.and_then(|t| t.ontario_dependant_credit).unwrap_or(0.0),
                );
                non_neg(t4_val + v1 + v2 - s)
            }
            "BC" => {
                let s = provincial_tax_reduction("BC", t4_val, 0.0, a, meta, 0.0);
                non_neg(t4_val - s)
            }
            _ => non_neg(t4_val),
        };
        (t3, t2_val)
    };

    // 本期常规收入的税（T4127 选项 1：A = P × (I - F5A ...)，不含奖金与往期奖金）
    // 有奖金时，K2 里的 CPP/EI 只算常规收入那一份（把奖金的那份拆出去单独算），和 PDOC 一致。
    let ei_rate_total = ei_rate;
    let qpip_rate = if qc { edition.qpip_employee_rate } else { 0.0 };
    let bonus_cpp = cpp.min(total_rate * non_periodic_gross);
    let bonus_ei = ei.min(ei_rate_total * non_periodic_gross);
    let bonus_qpip = qpip.min(qpip_rate * non_periodic_gross);
    let base_ratio_k2 = if qc {
        edition.qpp_base_rate / edition.qpp_total_rate
    } else {
        edition.cpp_base_rate / edition.cpp_total_rate
    };
    let base_piece = |cpp_amount: f64| round_half_up_cent(cpp_amount * base_ratio_k2);
    let prev_np = ytd.non_periodic_gross.max(0.0);
    let regular_bases = if has_bonus {
        CreditBases {
            cpp_total: p * (cpp - bonus_cpp),
            ei: p * (ei - bonus_ei),
            qpip: p * (qpip - bonus_qpip),
            cpp_base_rounded: Some(p * base_piece(cpp - bonus_cpp)),
        }
    } else {
        regular_credit_bases(cpp, ei, qpip, pr, qc, ytd)
    };
    let (fed_regular, prov_regular) = calc_annual_pair(periodic_annual, regular_bases);
    let mut federal_cents_tax = round_half_up_cent(fed_regular / p);
    let mut provincial_cents_tax = round_half_up_cent(prov_regular / p);
    let mut annual_taxable = periodic_annual;

    if has_bonus {
        // T4127「奖金 / 追溯加薪」公式：TB = 含本次奖金的全年税 - 不含本次奖金的全年税，本期一次扣完。
        let prev_cpp = round_half_up_cent(total_rate * prev_np);
        let prev_bases = CreditBases {
            cpp_total: prev_cpp,
            ei: round_half_up_cent(ei_rate_total * prev_np),
            qpip: round_half_up_cent(qpip_rate * prev_np),
            cpp_base_rounded: Some(base_piece(prev_cpp)),
        };
        let without_bases = CreditBases {
            cpp_total: regular_bases.cpp_total + prev_bases.cpp_total,
            ei: regular_bases.ei + prev_bases.ei,
            qpip: regular_bases.qpip + prev_bases.qpip,
            cpp_base_rounded: Some(
                regular_bases.cpp_base_rounded.unwrap_or(0.0)
                    + prev_bases.cpp_base_rounded.unwrap_or(0.0),
            ),
        };
        let with_bases = CreditBases {
            cpp_total: without_bases.cpp_total + bonus_cpp,
            ei: without_bases.ei + bonus_ei,
            qpip: without_bases.qpip + bonus_qpip,
            cpp_base_rounded: Some(
                without_bases.cpp_base_rounded.unwrap_or(0.0) + base_piece(bonus_cpp),
            ),
        };
        let annual_with = periodic_annual + non_periodic_net + prev_np_net;
        let annual_without = periodic_annual + prev_np_net;
        annual_taxable = annual_with;
        let (fed_tb, prov_tb) = if annual_with <= 5_000.0 {
            // 全年应税收入不超过 5000：奖金直接按 15%（魁北克 10%）扣。
            // PDOC 的拆法：联邦 10%、省 5%；魁北克的 10% 全是联邦，省税由魁北克税务局另管。
            (non_periodic_gross * 0.10, if qc { 0.0 } else { non_periodic_gross * 0.05 })
        } else {
            let w = calc_annual_pair(annual_with, with_bases);
            let wo = calc_annual_pair(annual_without, without_bases);
            // 官方例子里两个全年税都先取整到分再相减（4706.77 - 4382.56 = 324.21）
            (
                non_neg(round_half_up_cent(w.0) - round_half_up_cent(wo.0)),
                non_neg(round_half_up_cent(w.1) - round_half_up_cent(wo.1)),
            )
        };
        federal_cents_tax += round_half_up_cent(fed_tb);
        provincial_cents_tax += round_half_up_cent(prov_tb);
    }

    // 联邦、省分别取整再相加（PDOC 口径）；员工要求的额外扣税只进总额。
    let extra = td1.and_then(|t| t.extra_tax_per_period).unwrap_or(0.0);
    let federal_tax = round2(federal_cents_tax);
    let provincial_tax = round2(provincial_cents_tax);
    let income_tax = round2(non_neg(federal_tax + provincial_tax + extra));
    let annual_with_bonus = annual_taxable;

    let ei_emp_rate = if qc {
        edition.ei_qc_employer_rate
    } else {
        edition.ei_employer_rate
    };
    let ei_employer = if ei_rate > 0.0 {
        round2(ei * (ei_emp_rate / ei_rate))
    } else {
        0.0
    };
    let qpip_employer = if qpip > 0.0 {
        round2(qpip * (edition.qpip_employer_rate / edition.qpip_employee_rate))
    } else {
        0.0
    };

    let total_cpp = cpp + cpp2;
    let net_pay = round2(non_neg(pensionable_earnings - total_cpp - ei - qpip - income_tax));

    CaBreakdown {
        edition: edition.id.clone(),
        pensionable_earnings,
        insurable_earnings,
        periodic_gross,
        non_periodic_gross,
        taxable_gross: pensionable_earnings,
        cpp,
        cpp2,
        cpp_employer: cpp + cpp2,
        cpp2_employer: cpp2,
        ei_employee: ei,
        ei_employer,
        qpip_employee: qpip,
        qpip_employer,
        federal_tax,
        provincial_tax,
        income_tax,
        net_pay,
        annual_taxable_income: annual_with_bonus,
    }
}

#[cfg(test)]
mod tests_2027 {
    use super::*;
    use crate::taxpack::active_taxpack;

    /// T4127 2027 年 1 月版第 2 章 BPAF / BPAMB 公式：边界值与官方一致，中间值四舍五入到分。
    #[test]
    fn bpaf_and_bpamb_follow_the_2027_formulas() {
        let pack = active_taxpack();
        let e = pack.payroll.ca_edition_for_pay_date("2027-03-01");
        assert_eq!(federal_bpa(100_000.0, e), 16_879.0);
        assert_eq!(federal_bpa(186_157.0, e), 16_879.0);
        assert_eq!(federal_bpa(265_203.0, e), 15_214.0);
        assert_eq!(federal_bpa(900_000.0, e), 15_214.0);
        // 区间内：16,879 − (NI − 186,157) × (1,665 / 79,046)，到分
        let mid = 225_680.0;
        let want = round_to_cent(16_879.0 - (mid - 186_157.0) * (1_665.0 / 79_046.0));
        assert_eq!(federal_bpa(mid, e), want);
        assert!(want > 15_214.0 && want < 16_879.0);
        assert_eq!(manitoba_basic_personal_amount(200_000.0, e), 15_780.0);
        assert_eq!(manitoba_basic_personal_amount(400_000.0, e), 0.0);
        assert_eq!(manitoba_basic_personal_amount(300_000.0, e), 7_890.0);
        // 育空沿用联邦公式
        assert_eq!(default_provincial_tcp("YT", 265_203.0, e), 15_214.0);
        assert_eq!(default_provincial_tcp("ON", 50_000.0, e), 13_261.0);
        // 2026 版没有 bpaf 参数，沿用写死的 2026 公式
        let e26 = pack.payroll.ca_edition_for_pay_date("2026-03-01");
        assert_eq!(federal_bpa(100_000.0, e26), 16_452.0);
        assert_eq!(federal_bpa(300_000.0, e26), 14_829.0);
    }
}
