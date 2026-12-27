//! 用途：税表年份护栏（体检 2026-12-23 H3）。内置税表只有一个年份；当「发薪日 / 行程日」或「今天」的年份
//! 超过税表年份时，工资与里程费率照旧计算（不拦截），但同时返回强提示 `yearWarning`，由界面显眼展示。
//! 只做提示，不含任何税表数据；2027 税表到位后税表年份自动跟着变，提示随之消失。
//! 时钟可注入：所有入口都接收 `today`（日期或 ISO 时间字符串），缺省才读内核时钟。

use crate::oplog_sync::current_epoch_ms;
use crate::taxpack::{MileageConfig, PayrollTables};
use serde_json::{json, Value};

pub const TAX_TABLE_YEAR_STALE: &str = "TAX_TABLE_YEAR_STALE";

/// 取字符串前 4 位作年份（`2027-01-01`、`2027-01-01T00:00:00Z` 都行）。
pub fn year_of(s: &str) -> Option<i32> {
    let head = s.trim().get(0..4)?;
    if !head.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    head.parse().ok()
}

/// 公历年份（UTC），由毫秒时间戳换算（Howard Hinnant 的 civil_from_days）。
pub fn epoch_ms_year(ms: u64) -> i32 {
    let z = (ms / 86_400_000) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }) as i32
}

/// 没有传入 `today` 时用的内核时钟年份。
pub fn clock_year() -> i32 {
    epoch_ms_year(current_epoch_ms())
}

/// 工资税表覆盖到哪一年：加拿大、美国联邦两边各自最新年份里较小的那个（任何一边没升级就继续提示）。
/// 加拿大看税表版本键（如 `2027-jan`）；美国联邦看顶层 2026 版和 `usEditions` 里最大的年份。
pub fn payroll_table_year(t: &PayrollTables) -> i32 {
    let ca = t.ca_editions.keys().filter_map(|k| year_of(k)).max().unwrap_or(0);
    let us_base = year_of(&t.us_fica.edition).unwrap_or(0);
    let us = t.us_editions.keys().filter_map(|k| year_of(k)).chain(std::iter::once(us_base)).max().unwrap_or(0);
    if ca == 0 || us == 0 { ca.max(us) } else { ca.min(us) }
}

/// 地区税表（美国州 / 地方、魁省省税）还停在旧年份时的提示。联邦 / FICA / CPP / EI 已是新一年，
/// 但这些地区的预扣仍按旧年份税表算，所以不能让「税表过期」提示整个消失。
/// `country`：CA / US；`region`：省或州代码；返回与 `year_warning` 同形状（同一个 code，界面照常显示）。
pub fn payroll_regional_warning(
    t: &PayrollTables,
    country: &str,
    region: &str,
    subject_date: Option<&str>,
    today: Option<&str>,
) -> Option<Value> {
    let region = region.trim().to_ascii_uppercase();
    let (key, label_en, label_zh) = match (country.to_ascii_uppercase().as_str(), region.as_str()) {
        ("CA", "QC") => ("qcProvincial", "Quebec provincial income tax", "魁省省税"),
        ("US", st) => {
            let has_tax = t.us_state_brackets.contains_key(st)
                || t.us_state_flat_rate.get(st).copied().unwrap_or(0.0) > 0.0;
            if !has_tax {
                return None;
            }
            ("usState", "state and local income tax withholding", "州和地方所得税预扣")
        }
        _ => return None,
    };
    let regional_year = *t.regional_table_years.get(key)?;
    let federal_year = payroll_table_year(t);
    if regional_year >= federal_year {
        return None;
    }
    let subject_year = subject_date.and_then(year_of);
    let today_year = today.and_then(year_of).unwrap_or_else(clock_year);
    let effective = subject_year.unwrap_or(today_year).max(today_year);
    if effective <= regional_year {
        return None;
    }
    let en = format!("The {label_en} tables built into this app only go up to {regional_year}. Federal, social security and pension/EI amounts use the {federal_year} tables, but the {label_en} part is still calculated with {regional_year} tables and may be wrong. Check it against the {effective} official tables before you remit.");
    let zh = format!("本应用内置的{label_zh}税表只到 {regional_year} 年。联邦、社保、养老金 / 失业保险部分已按 {federal_year} 年税表计算，但{label_zh}部分仍按 {regional_year} 年税表，可能不准。缴款前请对照 {effective} 年官方税表核对。");
    Some(json!({
        "code": TAX_TABLE_YEAR_STALE,
        "kind": "payroll",
        "severity": "strong",
        "blocking": false,
        "reason": "regional_tables_stale",
        "region": key,
        "tableYear": regional_year,
        "effectiveYear": effective,
        "messageEn": en,
        "messageZh": zh,
    }))
}

/// 工资结果的年份提示：先看联邦 / 加拿大主税表是否过期，没过期再看地区税表。
pub fn payroll_year_warning(
    t: &PayrollTables,
    country: &str,
    region: &str,
    subject_date: Option<&str>,
    today: Option<&str>,
) -> Option<Value> {
    year_warning("payroll", payroll_table_year(t), subject_date, today)
        .or_else(|| payroll_regional_warning(t, country, region, subject_date, today))
}

/// 里程费率表覆盖到哪一年：加拿大、美国费率键里最大的年份。
pub fn mileage_table_year(m: &MileageConfig) -> i32 {
    m.ca_tier_rates
        .keys()
        .chain(m.us_flat_rates.keys())
        .filter_map(|k| year_of(k))
        .max()
        .unwrap_or(0)
}

/// 当「发薪日 / 行程日」或「今天」的年份大于税表年份时返回强提示，否则 None。
/// `kind`：`payroll` 或 `mileage`。`subject_date` 是单据日期，`today` 是今天（日期或 ISO 时间，缺省读内核时钟）。
pub fn year_warning(kind: &str, table_year: i32, subject_date: Option<&str>, today: Option<&str>) -> Option<Value> {
    if table_year <= 0 {
        return None;
    }
    let subject_year = subject_date.and_then(year_of);
    let today_year = today.and_then(year_of).unwrap_or_else(clock_year);
    let effective = subject_year.unwrap_or(today_year).max(today_year);
    if effective <= table_year {
        return None;
    }
    let by_date = subject_year.map(|y| y > table_year).unwrap_or(false);
    let reason = if by_date { "date_after_table_year" } else { "today_after_table_year" };
    let (en, zh) = match (kind, by_date) {
        ("mileage", true) => (
            format!("The mileage rates built into this app only go up to {table_year}. This trip is dated {effective}, so it is calculated at the {table_year} rate and the deduction may be wrong. Check the {effective} CRA/IRS rate before you claim it."),
            format!("本应用内置的里程费率只到 {table_year} 年。这趟行程是 {effective} 年的，仍按 {table_year} 年的费率计算，抵扣金额可能不对。申报前请对照 {effective} 年 CRA / IRS 公布的费率。"),
        ),
        ("mileage", false) => (
            format!("The mileage rates built into this app only go up to {table_year}, but today is in {effective}. New trips are calculated at the {table_year} rate and the deduction may be wrong. Check the {effective} CRA/IRS rate before you claim it."),
            format!("本应用内置的里程费率只到 {table_year} 年，现在已是 {effective} 年。新记的行程仍按 {table_year} 年的费率计算，抵扣金额可能不对。申报前请对照 {effective} 年 CRA / IRS 公布的费率。"),
        ),
        (_, true) => (
            format!("The payroll tax tables built into this app only go up to {table_year}. This pay date is in {effective}, so CPP/EI/income-tax withholdings are still calculated with {table_year} tables and may be wrong. Do not remit or file T4/W-2 from these numbers until the {effective} tables are installed."),
            format!("本应用内置的工资税表只到 {table_year} 年。这个发薪日是 {effective} 年的，CPP / EI / 所得税等代扣仍按 {table_year} 年税表计算，可能不准。{effective} 年税表装好之前，不要据此缴款或申报 T4 / W-2。"),
        ),
        (_, false) => (
            format!("The payroll tax tables built into this app only go up to {table_year}, but today is in {effective}. New pay runs are still calculated with {table_year} tables and the withholdings may be wrong. Do not remit or file T4/W-2 from these numbers until the {effective} tables are installed."),
            format!("本应用内置的工资税表只到 {table_year} 年，现在已是 {effective} 年。新做的工资单仍按 {table_year} 年税表计算，代扣可能不准。{effective} 年税表装好之前，不要据此缴款或申报 T4 / W-2。"),
        ),
    };
    Some(json!({
        "code": TAX_TABLE_YEAR_STALE,
        "kind": kind,
        "severity": "strong",
        "blocking": false,
        "reason": reason,
        "tableYear": table_year,
        "effectiveYear": effective,
        "messageEn": en,
        "messageZh": zh,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_ms_year_handles_year_boundary() {
        // 2026-12-31T23:59:59Z / 2027-01-01T00:00:00Z / 2027-01-01 of a leap neighbourhood
        assert_eq!(epoch_ms_year(1_798_761_599_000), 2026);
        assert_eq!(epoch_ms_year(1_798_761_600_000), 2027);
        assert_eq!(epoch_ms_year(0), 1970);
        assert_eq!(epoch_ms_year(951_782_400_000), 2000); // 2000-02-29
    }

    #[test]
    fn year_of_parses_dates_and_iso() {
        assert_eq!(year_of("2027-01-01"), Some(2027));
        assert_eq!(year_of("2027-01-01T00:00:00Z"), Some(2027));
        assert_eq!(year_of("bad"), None);
        assert_eq!(year_of("20"), None);
    }

    #[test]
    fn warns_from_2027_01_01_but_not_before() {
        // 注入时钟：2026-12-31 不提示，2027-01-01 起提示（税表年份 2026）
        assert!(year_warning("payroll", 2026, Some("2026-12-31"), Some("2026-12-31")).is_none());
        let w = year_warning("payroll", 2026, None, Some("2027-01-01")).expect("2027-01-01 must warn");
        assert_eq!(w["code"], TAX_TABLE_YEAR_STALE);
        assert_eq!(w["reason"], "today_after_table_year");
        assert_eq!(w["tableYear"], 2026);
        assert_eq!(w["effectiveYear"], 2027);
        assert_eq!(w["blocking"], false);
        // 发薪日在 2027 即使今天还在 2026（提前做 1 月工资单）也提示
        let w = year_warning("payroll", 2026, Some("2027-01-15"), Some("2026-12-20")).unwrap();
        assert_eq!(w["reason"], "date_after_table_year");
        // 今天已是 2027，补录 2026 年工资单：仍提示（按今天），但原因标明是今天
        let w = year_warning("payroll", 2026, Some("2026-12-30"), Some("2027-01-02")).unwrap();
        assert_eq!(w["reason"], "today_after_table_year");
        // 税表更新到 2027 后提示消失
        assert!(year_warning("payroll", 2027, Some("2027-01-15"), Some("2027-01-15")).is_none());
        assert!(year_warning("mileage", 2026, Some("2027-03-01"), Some("2027-03-01")).is_some());
        assert!(year_warning("mileage", 0, None, Some("2027-03-01")).is_none());
    }

    #[test]
    fn messages_are_bilingual_and_name_both_years() {
        for kind in ["payroll", "mileage"] {
            for subject in [Some("2027-05-01"), None] {
                let w = year_warning(kind, 2026, subject, Some("2027-05-01")).unwrap();
                for k in ["messageEn", "messageZh"] {
                    let m = w[k].as_str().unwrap();
                    assert!(m.contains("2026") && m.contains("2027"), "{kind} {k}: {m}");
                }
            }
        }
    }
}
