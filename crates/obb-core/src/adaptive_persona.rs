//! 用途：第一性原理千人千面自适应内核（看账识人自推断、商户历史基线与3倍反常防呆、行业第一算账单位、动态点子/目标与熟练度蜕皮）。

#[path = "adaptive_goals.rs"]
mod goals;

pub use goals::{delete_owner_goal, evaluate_persona_insights, upsert_owner_goal};

use crate::book_admin::get_book;
use crate::errors::CoreError;
use crate::industry_pack::{find_pack, INDUSTRY_PACKS};
use crate::merchant_rules::normalize_merchant_pattern;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MerchantBaseline {
    pub merchant_pattern: String,
    pub sample_count: usize,
    pub median_cents: i64,
    pub max_cents: i64,
    pub preferred_payment_account: Option<String>,
    pub preferred_expense_account: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmountAnomaly {
    pub merchant_pattern: String,
    pub sample_count: usize,
    pub median_cents: i64,
    pub candidate_cents: i64,
    pub ratio_x10: i64,
}

pub(crate) fn bps_ratio(num: i64, den: i64) -> i64 {
    if den <= 0 {
        return 0;
    }
    ((num as i128 * 10_000 + (den as i128 / 2)) / den as i128) as i64
}

pub(crate) fn fmt_bps_pct(bps: i64) -> String {
    let sign = if bps < 0 { "-" } else { "" };
    let abs = bps.abs();
    format!("{sign}{}.{}%", abs / 100, (abs % 100) / 10)
}

pub(crate) fn fmt_dollars(cents: i64) -> String {
    let neg = cents < 0;
    let abs = cents.unsigned_abs();
    let whole = abs / 100;
    let frac = abs % 100;
    let s = format!("${whole}.{frac:02}");
    if neg { format!("-{s}") } else { s }
}

/// Computes historical baseline for a merchant from posted expenses in SQLite.
pub fn compute_merchant_baseline(
    conn: &DbConn,
    book_id: &str,
    merchant: &str,
) -> Result<Option<MerchantBaseline>, CoreError> {
    let pat = normalize_merchant_pattern(merchant);
    if pat.len() < 2 {
        return Ok(None);
    }
    let like_pat = format!("%{pat}%");
    let rows = conn.query_json_rows(
        r#"SELECT t.id AS tx_id, t.total_cents AS total_cents,
                  MAX(CASE WHEN a.kind = 'expense' THEN a.code ELSE '' END) AS exp_code,
                  MAX(CASE WHEN a.kind IN ('asset', 'liability') AND a.code NOT IN ('1200', '2200') THEN a.code ELSE '' END) AS pay_code
           FROM transactions t
           JOIN transaction_lines tl ON tl.transaction_id = t.id
           JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND t.entry_kind = 'expense'
             AND LOWER(t.memo) LIKE ?
           GROUP BY t.id
           ORDER BY t.date DESC
           LIMIT 40"#,
        &[book_id.into(), like_pat.into()],
    )?;
    if rows.is_empty() {
        return Ok(None);
    }
    let mut totals: Vec<i64> = Vec::with_capacity(rows.len());
    let mut pay_counts: HashMap<String, usize> = HashMap::new();
    let mut exp_counts: HashMap<String, usize> = HashMap::new();
    for r in &rows {
        let c = r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        if c > 0 {
            totals.push(c);
        }
        if let Some(p) = r.get("pay_code").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            *pay_counts.entry(p.to_string()).or_insert(0) += 1;
        }
        if let Some(e) = r.get("exp_code").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            *exp_counts.entry(e.to_string()).or_insert(0) += 1;
        }
    }
    if totals.is_empty() {
        return Ok(None);
    }
    totals.sort_unstable();
    let n = totals.len();
    let median_cents = if n % 2 == 1 {
        totals[n / 2]
    } else {
        (totals[n / 2 - 1] + totals[n / 2]) / 2
    };
    let max_cents = *totals.last().unwrap_or(&median_cents);
    let preferred_payment_account = if n >= 2 {
        pay_counts
            .into_iter()
            .max_by_key(|(_, cnt)| *cnt)
            .filter(|(_, cnt)| *cnt * 10 >= n * 6)
            .map(|(code, _)| code)
    } else {
        None
    };
    let preferred_expense_account = exp_counts
        .into_iter()
        .max_by_key(|(_, cnt)| *cnt)
        .map(|(code, _)| code);

    Ok(Some(MerchantBaseline {
        merchant_pattern: pat,
        sample_count: n,
        median_cents,
        max_cents,
        preferred_payment_account,
        preferred_expense_account,
    }))
}

/// Flags an expense when it is >= 3x the owner's historical median at this merchant (and +$50+).
pub fn check_expense_anomaly(baseline: &MerchantBaseline, candidate_cents: i64) -> Option<AmountAnomaly> {
    if baseline.sample_count < 2 || baseline.median_cents < 1_000 {
        return None;
    }
    if candidate_cents >= baseline.median_cents.saturating_mul(3)
        && candidate_cents - baseline.median_cents >= 5_000
    {
        let ratio_x10 = ((candidate_cents as i128 * 10 + (baseline.median_cents as i128 / 2))
            / baseline.median_cents as i128) as i64;
        return Some(AmountAnomaly {
            merchant_pattern: baseline.merchant_pattern.clone(),
            sample_count: baseline.sample_count,
            median_cents: baseline.median_cents,
            candidate_cents,
            ratio_x10,
        });
    }
    None
}

/// Computes owner maturity stage (`starter` -> `seasoned` -> `veteran`) with manual override.
pub fn compute_maturity_stage(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let book = get_book(conn, book_id)?;
    let pref = book["profile"]["verbosity"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");
    let posted_cnt = conn
        .query_i64(
            "SELECT COUNT(*) FROM transactions WHERE book_id = ? AND status = 'posted'",
            &[book_id.into()],
        )?
        .unwrap_or(0);
    let verified_rules = conn
        .query_i64(
            "SELECT COUNT(*) FROM merchant_rules WHERE book_id = ? AND verified = 1",
            &[book_id.into()],
        )?
        .unwrap_or(0);
    let stage = match pref {
        "guided" => "starter",
        "concise" => "veteran",
        _ if posted_cnt >= 50 || (posted_cnt >= 25 && verified_rules >= 5) => "veteran",
        _ if posted_cnt >= 15 => "seasoned",
        _ => "starter",
    };
    let label_zh = match stage {
        "veteran" => "老手极简模式（只报硬数字与异常）",
        "seasoned" => "熟手干练模式（收起基础术语解释）",
        _ => "新手带教模式（附一句抵税与规则说明）",
    };
    Ok(json!({
        "stage": stage,
        "verbosity": pref,
        "postedTxCount": posted_cnt,
        "verifiedRulesCount": verified_rules,
        "stageLabelZh": label_zh,
    }))
}

pub fn tax_coach_hint_for_expense(
    exp_code: &str,
    tax_cents: i64,
    tax_registered: bool,
    maturity_stage: &str,
) -> Option<String> {
    if maturity_stage != "starter" {
        return None;
    }
    if exp_code == "8523" {
        return Some("带教提示：餐饮招待按税规按 50% 折算可抵成本与进项税，系统已自动处理。".to_string());
    }
    if tax_registered && tax_cents > 0 {
        return Some("带教提示：这笔含可抵扣销售税（ITC），留好小票照片即可在报税时直接抵减应交税款。".to_string());
    }
    if !tax_registered {
        return Some("带教提示：未登记销售税期间，含税全额计入经营成本，年底直接抵减所得税。".to_string());
    }
    None
}

/// Behavioral Fingerprinting: infers the owner's industry from actual ledger activity when unset.
pub fn infer_industry_from_ledger(conn: &DbConn, book_id: &str) -> Result<Option<Value>, CoreError> {
    let book = get_book(conn, book_id)?;
    let cur_ind = book["profile"]["industry"].as_str().unwrap_or("");
    let dismissed = book["profile"]["dismissedIndustrySuggest"].as_bool().unwrap_or(false);
    if !cur_ind.is_empty() || dismissed {
        return Ok(None);
    }
    let tx_rows = conn.query_json_rows(
        "SELECT entry_kind, memo, total_cents FROM transactions WHERE book_id = ? AND status = 'posted' ORDER BY date DESC LIMIT 120",
        &[book_id.into()],
    )?;
    if tx_rows.len() < 3 {
        return Ok(None);
    }

    let mut scores: HashMap<&'static str, i64> = HashMap::new();
    let mut signals: HashMap<&'static str, Vec<String>> = HashMap::new();

    for spec in INDUSTRY_PACKS {
        if spec.id == "other" {
            continue;
        }
        let mut s = 0i64;
        let mut matched: Vec<String> = Vec::new();
        for (m_pat, _) in spec.merchants {
            let hits = tx_rows
                .iter()
                .filter(|r| {
                    r.get("memo")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&m_pat.to_lowercase())
                })
                .count();
            if hits > 0 {
                s += (hits as i64 * 2).min(6);
                if matched.len() < 3 {
                    matched.push(format!("{m_pat} ({hits} 笔)"));
                }
            }
        }
        for (kw, _) in spec.keywords {
            if matches!(*kw, "加油" | "油费" | "房租" | "水电" | "外包" | "广告" | "推广") {
                continue;
            }
            let hits = tx_rows
                .iter()
                .filter(|r| {
                    r.get("memo")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&kw.to_lowercase())
                })
                .count();
            if hits > 0 {
                s += (hits as i64).min(4);
                if matched.len() < 3 {
                    matched.push(format!("「{kw}」({hits} 笔)"));
                }
            }
        }
        if s > 0 {
            scores.insert(spec.id, s);
            signals.insert(spec.id, matched);
        }
    }

    let inv_cnt = conn
        .query_i64(
            "SELECT COUNT(*) FROM jm_module_docs WHERE book_id = ? AND doc_type = 'invoice'",
            &[book_id.into()],
        )?
        .unwrap_or(0);
    if inv_cnt >= 2 {
        *scores.entry("contractor").or_insert(0) += 1;
        *scores.entry("services").or_insert(0) += 2;
    }

    let mut ranked: Vec<(&'static str, i64)> = scores.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1));
    let Some((best_id, best_score)) = ranked.first().copied() else {
        return Ok(None);
    };
    let runner_up = ranked.get(1).map(|x| x.1).unwrap_or(0);
    if best_score < 3 || best_score <= runner_up {
        return Ok(None);
    }
    let pack = find_pack(best_id);
    let sigs = signals.remove(best_id).unwrap_or_default();
    let confidence_bps = (6_500 + (best_score - runner_up) * 700).clamp(6_500, 9_500);

    Ok(Some(json!({
        "industry": pack.id,
        "industryLabel": pack.label,
        "confidenceBps": confidence_bps,
        "matchedSignals": sigs,
        "recommendedModules": pack.recommended_modules,
    })))
}

/// Computes the book's industry-specific Primary North-Star Unit Economics metric in integer bps.
pub fn compute_unit_economics(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
) -> Result<Option<Value>, CoreError> {
    let book = get_book(conn, book_id)?;
    let ind = book["profile"]["industry"].as_str().unwrap_or("");
    let yr = as_of_date.get(0..4).unwrap_or("2026");
    let y_start = format!("{yr}-01-01");

    let rows = conn.query_json_rows(
        r#"SELECT a.kind AS kind, a.code AS code, a.sub_kind AS sub_kind, a.report_line AS report_line,
                  COALESCE(SUM(CASE WHEN a.kind = 'revenue' THEN tl.credit_cents - tl.debit_cents
                                    WHEN a.kind = 'expense' THEN tl.debit_cents - tl.credit_cents
                                    ELSE 0 END), 0) AS net_cents
           FROM transaction_lines tl
           JOIN transactions t ON t.id = tl.transaction_id
           JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ?
             AND a.kind IN ('revenue', 'expense')
           GROUP BY a.kind, a.code, a.sub_kind, a.report_line"#,
        &[book_id.into(), y_start.as_str().into(), as_of_date.into()],
    )?;

    let mut rev_cents = 0i64;
    let mut exp_cents = 0i64;
    let mut by_code: HashMap<String, i64> = HashMap::new();
    for r in rows {
        let kind = r.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let code = r.get("code").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let net = r.get("net_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        if kind == "revenue" {
            rev_cents += net;
        } else if kind == "expense" {
            exp_cents += net;
            *by_code.entry(code).or_insert(0) += net;
        }
    }
    if rev_cents <= 0 && exp_cents <= 0 {
        return Ok(None);
    }

    let sum_codes = |codes: &[&str]| -> i64 {
        codes.iter().map(|c| by_code.get(*c).copied().unwrap_or(0)).sum()
    };

    match ind {
        "food" | "retail" | "ecommerce" => {
            let direct = sum_codes(&["8320", "8812", "9275", "8521"]);
            if rev_cents <= 0 {
                return Ok(None);
            }
            let cost_bps = bps_ratio(direct, rev_cents);
            let gross_bps = 10_000 - cost_bps;
            let warn_line = if ind == "food" { 4_200 } else { 6_000 };
            let tone = if cost_bps > warn_line { "expense" } else { "income" };
            let kind_name = if ind == "food" { "食材打包与抽成率" } else if ind == "ecommerce" { "拿货物流与佣金率" } else { "商品进货成本率" };
            Ok(Some(json!({
                "metricId": "gross_margin_and_cogs",
                "labelZh": "本年经营毛利率",
                "valueFormatted": fmt_bps_pct(gross_bps),
                "valueBps": gross_bps,
                "secondaryLabelZh": kind_name,
                "secondaryBps": cost_bps,
                "tone": tone,
                "summaryZh": format!("本年毛利率 {}（{} {}，{}）", fmt_bps_pct(gross_bps), kind_name, fmt_bps_pct(cost_bps), if cost_bps > warn_line { "成本占比偏高，留意进货涨价或损耗" } else { "处于健康水位" }),
            })))
        }
        "contractor" | "beauty" => {
            let direct = sum_codes(&["8320", "8518", "8911"]);
            if rev_cents <= 0 {
                return Ok(None);
            }
            let cost_bps = bps_ratio(direct, rev_cents);
            let gross_bps = 10_000 - cost_bps;
            let tone = if gross_bps < 3_500 { "expense" } else { "income" };
            let label_sub = if ind == "contractor" { "主材与分包占营收" } else { "耗材与技师提成占营收" };
            Ok(Some(json!({
                "metricId": "job_gross_margin",
                "labelZh": if ind == "contractor" { "工程项目毛利率" } else { "门店服务毛利率" },
                "valueFormatted": fmt_bps_pct(gross_bps),
                "valueBps": gross_bps,
                "secondaryLabelZh": label_sub,
                "secondaryBps": cost_bps,
                "tone": tone,
                "summaryZh": format!("本年毛利率 {}（{} {}）", fmt_bps_pct(gross_bps), label_sub, fmt_bps_pct(cost_bps)),
            })))
        }
        "rideshare" => {
            if rev_cents <= 0 {
                return Ok(None);
            }
            let vehicle = sum_codes(&["9281", "9282", "8690", "8710"]);
            let cost_bps = bps_ratio(vehicle, rev_cents);
            let keep_bps = 10_000 - cost_bps;
            let tone = if keep_bps < 5_500 { "expense" } else { "income" };
            Ok(Some(json!({
                "metricId": "rideshare_take_home",
                "labelZh": "跑车净落袋率",
                "valueFormatted": fmt_bps_pct(keep_bps),
                "valueBps": keep_bps,
                "secondaryLabelZh": "油电车险抽成占比",
                "secondaryBps": cost_bps,
                "tone": tone,
                "summaryZh": format!("每收 $100 扣掉油电车险抽成后净留 {}（养车与平台成本占 {}）", fmt_bps_pct(keep_bps), fmt_bps_pct(cost_bps)),
            })))
        }
        "services" => {
            if rev_cents <= 0 {
                return Ok(None);
            }
            let top_rows = conn.query_json_rows(
                r#"SELECT COALESCE(NULLIF(TRIM(c.name), ''), NULLIF(TRIM(t.memo), ''), '未署名客户') AS party,
                          COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0) AS rev
                   FROM transaction_lines tl
                   JOIN transactions t ON t.id = tl.transaction_id
                   JOIN accounts a ON a.id = tl.account_id
                   LEFT JOIN contacts c ON c.id = t.contact_id
                   WHERE t.book_id = ? AND t.status = 'posted' AND a.kind = 'revenue'
                     AND t.date >= ? AND t.date <= ?
                   GROUP BY party
                   ORDER BY rev DESC
                   LIMIT 3"#,
                &[book_id.into(), y_start.as_str().into(), as_of_date.into()],
            )?;
            let top_party = top_rows.first().and_then(|r| r.get("party")).and_then(|v| v.as_str()).unwrap_or("第一大客户");
            let top_rev = top_rows.first().and_then(|r| r.get("rev")).and_then(|v| v.as_i64()).unwrap_or(rev_cents);
            let share_bps = bps_ratio(top_rev, rev_cents).clamp(0, 10_000);
            let risky = top_rows.len() >= 2 && share_bps >= 6_500;
            Ok(Some(json!({
                "metricId": "client_concentration",
                "labelZh": "第一大客户占比",
                "valueFormatted": fmt_bps_pct(share_bps),
                "valueBps": share_bps,
                "secondaryLabelZh": top_party,
                "secondaryBps": bps_ratio(rev_cents - exp_cents, rev_cents),
                "tone": if risky { "expense" } else { "income" },
                "summaryZh": format!("最大收入来源「{}」占本年营收 {}{}", top_party, fmt_bps_pct(share_bps), if risky { "（单一客户依赖偏高，留意分散客源）" } else { "（客源结构稳健）" }),
            })))
        }
        "landlord" => {
            if rev_cents <= 0 {
                return Ok(None);
            }
            let prop_cost = sum_codes(&["8960", "8910", "8690", "8518"]);
            let noi_bps = 10_000 - bps_ratio(prop_cost, rev_cents);
            Ok(Some(json!({
                "metricId": "landlord_noi",
                "labelZh": "净租金留存率 (NOI)",
                "valueFormatted": fmt_bps_pct(noi_bps),
                "valueBps": noi_bps,
                "secondaryLabelZh": "维修物业保险占比",
                "secondaryBps": bps_ratio(prop_cost, rev_cents),
                "tone": if noi_bps < 4_000 { "expense" } else { "income" },
                "summaryZh": format!("本年租金扣除维修、物业地税与保险后净留存 {}", fmt_bps_pct(noi_bps)),
            })))
        }
        _ => {
            if rev_cents <= 0 {
                return Ok(None);
            }
            let net_bps = bps_ratio(rev_cents - exp_cents, rev_cents);
            Ok(Some(json!({
                "metricId": "net_profit_margin",
                "labelZh": "本年净利率",
                "valueFormatted": fmt_bps_pct(net_bps),
                "valueBps": net_bps,
                "secondaryLabelZh": "总支出占营收",
                "secondaryBps": bps_ratio(exp_cents, rev_cents),
                "tone": if net_bps < 0 { "expense" } else { "income" },
                "summaryZh": format!("本年净利率 {}（总支出占营收 {}）", fmt_bps_pct(net_bps), fmt_bps_pct(bps_ratio(exp_cents, rev_cents))),
            })))
        }
    }
}
