//! 用途：动态千人千面【点子】与可量化【经营目标】计算、目标读写与 OpLog 跨端同步子模块。

use super::{
    bps_ratio, compute_maturity_stage, compute_unit_economics, fmt_bps_pct, fmt_dollars,
    infer_industry_from_ledger,
};
use crate::book_admin::{get_book, update_book};
use crate::cfo_export::run_what_if_scenario;
use crate::errors::CoreError;
use crate::money::Cents;
use crate::sqlite::DbConn;
use crate::tax_vault::compute_safe_to_spend;
use serde_json::{json, Value};

/// Evaluates live, personalized Ideas & Goals + Maturity + Inferred Industry + Unit Economics.
pub fn evaluate_persona_insights(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
) -> Result<Value, CoreError> {
    let book = get_book(conn, book_id)?;
    let ind = book["profile"]["industry"].as_str().unwrap_or("");
    let country = book["country"].as_str().unwrap_or("CA");
    let tax_reg = book["taxRegistered"].as_bool().unwrap_or(false);
    let yr = as_of_date.get(0..4).unwrap_or("2026");
    let y_start = format!("{yr}-01-01");
    let m_prefix = as_of_date.get(0..7).unwrap_or("2026-11");
    let m_start = format!("{m_prefix}-01");

    let maturity = compute_maturity_stage(conn, book_id)?;
    let inferred = infer_industry_from_ledger(conn, book_id)?;
    let unit_econ = compute_unit_economics(conn, book_id, as_of_date)?;

    let ytd_rev = conn.query_i64(
        r#"SELECT COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0)
           FROM transaction_lines tl JOIN transactions t ON t.id = tl.transaction_id JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND a.kind = 'revenue' AND t.date >= ? AND t.date <= ?"#,
        &[book_id.into(), y_start.as_str().into(), as_of_date.into()],
    )?.unwrap_or(0);
    let ytd_exp = conn.query_i64(
        r#"SELECT COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0)
           FROM transaction_lines tl JOIN transactions t ON t.id = tl.transaction_id JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND a.kind = 'expense' AND t.date >= ? AND t.date <= ?"#,
        &[book_id.into(), y_start.as_str().into(), as_of_date.into()],
    )?.unwrap_or(0);
    let m_exp = conn.query_i64(
        r#"SELECT COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0)
           FROM transaction_lines tl JOIN transactions t ON t.id = tl.transaction_id JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND a.kind = 'expense' AND t.date >= ? AND t.date <= ?"#,
        &[book_id.into(), m_start.as_str().into(), as_of_date.into()],
    )?.unwrap_or(0);
    let m_rev = conn.query_i64(
        r#"SELECT COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0)
           FROM transaction_lines tl JOIN transactions t ON t.id = tl.transaction_id JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND a.kind = 'revenue' AND t.date >= ? AND t.date <= ?"#,
        &[book_id.into(), m_start.as_str().into(), as_of_date.into()],
    )?.unwrap_or(0);

    let mut ideas: Vec<Value> = Vec::new();
    if let Some(ref inf) = inferred {
        let sig_str = inf["matchedSignals"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("、"))
            .unwrap_or_default();
        ideas.push(json!({
            "id": "inferred_industry",
            "tone": "income",
            "icon": "sparkles",
            "title": format!("看账识人：看你常记 {}，要切换成「{}」专属模式吗？", if sig_str.is_empty() { "同类业务收支" } else { &sig_str }, inf["industryLabel"].as_str().unwrap_or("")),
            "desc": "不用手工填表：一键为你补齐该行专属人话分类、常用抵税工具与行业看板。",
            "actionKind": "accept_inferred_industry",
            "actionPayload": inf["industry"],
        }));
    }

    let fuel_cents = conn.query_i64(
        r#"SELECT COALESCE(SUM(t.total_cents), 0) FROM transactions t
           JOIN transaction_lines tl ON tl.transaction_id = t.id
           JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND a.code IN ('9281', '9282')"#,
        &[book_id.into(), y_start.as_str().into()],
    )?.unwrap_or(0);
    let mileage_trips = conn.query_i64(
        "SELECT COUNT(*) FROM jm_module_docs WHERE book_id = ? AND module_id = 'mod-mileage' AND status != 'void' AND doc_date >= ?",
        &[book_id.into(), y_start.as_str().into()],
    )?.unwrap_or(0);
    if fuel_cents > 0 && mileage_trips == 0 {
        ideas.push(json!({
            "id": "fuel_without_mileage",
            "tone": "tax",
            "icon": "calculator",
            "title": format!("今年已记车辆油电养车 {}，但业务里程还是 0 趟", fmt_dollars(fuel_cents)),
            "desc": "跑工地、见客户或拉货进货的公里数可按税局分段标准抵税，顺手记下里程别白丢抵扣额。",
            "actionKind": "open_mileage",
            "actionPayload": "开车 35 公里 见客户",
        }));
    }

    if country == "CA" && tax_reg && ytd_rev >= 100_000 {
        if let Ok(qm) = run_what_if_scenario(
            conn,
            book_id,
            &json!({ "scenario": "compare_gst_quick_vs_regular" }),
            as_of_date,
        ) {
            let save = qm.get("estimatedSavingsCents").and_then(|v| v.as_i64()).unwrap_or(0);
            if qm.get("recommendedMethod").and_then(|v| v.as_str()) == Some("quick")
                && qm.get("eligibleUnder400kThreshold").and_then(|v| v.as_bool()) == Some(true)
                && save >= 5_000
            {
                ideas.push(json!({
                    "id": "quick_method_savings",
                    "tone": "income",
                    "icon": "sparkles",
                    "title": format!("省税测算：改用简易计税法预计今年直接少交销售税 {}", fmt_dollars(save)),
                    "desc": "你属于高附加值低进项结构，按实际账目测算简易法比常规法更划算，点击查看完整对比明细。",
                    "actionKind": "ask_query",
                    "actionPayload": "/简易法",
                }));
            }
        }
    }

    if let Some(ref ue) = unit_econ {
        ideas.push(json!({
            "id": "unit_economics_focus",
            "tone": if ue["tone"] == "expense" { "expense" } else { "tax" },
            "icon": "calculator",
            "title": format!("本行核心命门 · {}：{}", ue["labelZh"].as_str().unwrap_or(""), ue["valueFormatted"].as_str().unwrap_or("")),
            "desc": ue["summaryZh"].as_str().unwrap_or(""),
            "actionKind": "ask_query",
            "actionPayload": "今年钱花哪了？",
        }));
    }

    match ind {
        "rideshare" => ideas.push(json!({
            "id": "whatif_vehicle",
            "tone": "tax",
            "icon": "calculator",
            "title": "想换混动/电车或添行车设备？先试算抵回销售税后的净掏钱金额",
            "desc": "用你账上的真实安全现金测算买完还剩多少备用金，以及当季可直接抵回多少进项税。",
            "actionKind": "ask_query",
            "actionPayload": "/买设备 18000",
        })),
        "landlord" => ideas.push(json!({
            "id": "whatif_appliance",
            "tone": "tax",
            "icon": "calculator",
            "title": "打算换新电器或翻修出租屋？先测算现金余量与年度折旧抵税盾",
            "desc": "区分当期维修全额抵扣与大额改良固定资产折旧（CCA / Section 179），买前心里有底。",
            "actionKind": "ask_query",
            "actionPayload": "/买设备 3500",
        })),
        "food" | "beauty" | "retail" => {
            ideas.push(json!({
                "id": "whatif_store_equip",
                "tone": "tax",
                "icon": "calculator",
                "title": "添置门店新设备或大宗囤货前，先算抵税后净成本与剩余现金",
                "desc": "按当前地区真实税率测算扣除进项税后的实际净支出，避免压紧月底付房租现金流。",
                "actionKind": "ask_query",
                "actionPayload": "/买设备 4000",
            }));
            ideas.push(json!({
                "id": "whatif_store_hire",
                "tone": "income",
                "icon": "users",
                "title": "旺季想多招一名店员帮手？先算含雇主社保后的真实月总支出",
                "desc": "自动加上雇主法定 CPP/EI 或 FICA，算出账上安全现金够稳稳支撑几个月。",
                "actionKind": "ask_query",
                "actionPayload": "招个月薪 3600 的员工撑得住吗？",
            }));
        }
        "services" | "ecommerce" => ideas.push(json!({
            "id": "whatif_upgrade",
            "tone": "tax",
            "icon": "calculator",
            "title": "升级生产力设备或大额备货前，先算抵税净支出与安全余量",
            "desc": "扣除应留税款与卡债后，看看现在全款买稳不稳、当季能退回多少进项税。",
            "actionKind": "ask_query",
            "actionPayload": "/买设备 3200",
        })),
        _ => {
            ideas.push(json!({
                "id": "whatif_contractor_equip",
                "tone": "tax",
                "icon": "calculator",
                "title": "买新工具设备或工程车前，先替你算现金余量与可抵进项税",
                "desc": "按当前账上安全现金实时推演，算出抵回销售税后的实际净支出。",
                "actionKind": "ask_query",
                "actionPayload": "/买设备 5000",
            }));
            ideas.push(json!({
                "id": "whatif_contractor_hire",
                "tone": "income",
                "icon": "users",
                "title": "活忙不过来想招全职师傅或学徒？先算雇主真实月总成本",
                "desc": "叠加法定雇主社保税费与当前现金跑道，对比招全职 vs 按单外包哪个更稳。",
                "actionKind": "ask_query",
                "actionPayload": "招个月薪 4500 的师傅撑得住吗？",
            }));
        }
    }

    let safe = compute_safe_to_spend(conn, book_id, as_of_date).ok();
    let custom_goals = book["workspace"]["goals"]
        .as_array()
        .cloned()
        .unwrap_or_default();

    let mut goals: Vec<Value> = Vec::new();
    for g in &custom_goals {
        let gid = g.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let kind = g.get("kind").and_then(|v| v.as_str()).unwrap_or("annual_profit");
        let target = g.get("targetCents").and_then(|v| v.as_i64()).unwrap_or(10_000_000).max(100);
        let (cur, title, sub, done, is_cap) = match kind {
            "monthly_revenue" => {
                let c = m_rev;
                let pct = bps_ratio(c, target).clamp(0, 10_000);
                (
                    c,
                    g.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from)
                        .unwrap_or_else(|| format!("本月营收目标 {}", fmt_dollars(target))),
                    format!("已完成 {} / {}（{}）", fmt_dollars(c), fmt_dollars(target), fmt_bps_pct(pct)),
                    c >= target,
                    false,
                )
            }
            "monthly_expense_cap" => {
                let c = m_exp;
                let pct = bps_ratio(c, target).clamp(0, 15_000);
                let over = c > target;
                (
                    c,
                    g.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from)
                        .unwrap_or_else(|| format!("本月支出控制线 ≤ {}", fmt_dollars(target))),
                    if over {
                        format!("本月已花 {}，超出控制线 {}", fmt_dollars(c), fmt_dollars(c - target))
                    } else {
                        format!("本月已用 {}（{}），还剩额度 {}", fmt_dollars(c), fmt_bps_pct(pct), fmt_dollars(target - c))
                    },
                    !over,
                    true,
                )
            }
            _ => {
                let c = ytd_rev - ytd_exp;
                let pct = bps_ratio(c.max(0), target).clamp(0, 10_000);
                (
                    c,
                    g.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from)
                        .unwrap_or_else(|| format!("{yr} 年度净利润目标 {}", fmt_dollars(target))),
                    format!("本年累计净利 {} / 目标 {}（{}）", fmt_dollars(c), fmt_dollars(target), fmt_bps_pct(pct)),
                    c >= target,
                    false,
                )
            }
        };
        let progress_bps = bps_ratio(cur.max(0), target).clamp(0, 10_000);
        goals.push(json!({
            "id": gid,
            "kind": kind,
            "custom": true,
            "isCap": is_cap,
            "done": done,
            "title": title,
            "sub": sub,
            "currentCents": cur,
            "targetCents": target,
            "progressBps": progress_bps,
        }));
    }

    if !custom_goals.iter().any(|g| g.get("kind").and_then(|v| v.as_str()) == Some("annual_profit")) {
        let ytd_net = ytd_rev - ytd_exp;
        let auto_target = if ytd_net >= 8_000_000 { 15_000_000 } else { 8_000_000 };
        let pct = bps_ratio(ytd_net.max(0), auto_target).clamp(0, 10_000);
        goals.push(json!({
            "id": "auto-annual-profit",
            "kind": "annual_profit",
            "custom": false,
            "isCap": false,
            "done": ytd_net >= auto_target,
            "title": format!("{yr} 年净赚目标 {}（点此改成你的目标）", fmt_dollars(auto_target)),
            "sub": format!("当前本年净利 {} · 完成度 {}", fmt_dollars(ytd_net), fmt_bps_pct(pct)),
            "currentCents": ytd_net,
            "targetCents": auto_target,
            "progressBps": pct,
        }));
    }

    if let Some(ref s) = safe {
        let reserve_needed = s.total_tax_reserve_cents.max(0);
        let liquid = (s.cash_cents - s.credit_card_owing_cents).max(0);
        if reserve_needed > 0 {
            let pct = bps_ratio(liquid, reserve_needed).clamp(0, 10_000);
            let ready = liquid >= reserve_needed;
            goals.push(json!({
                "id": "auto-tax-vault",
                "kind": "tax_reserve_ready",
                "custom": false,
                "isCap": false,
                "done": ready,
                "title": format!("留足税款安全垫 {}", fmt_dollars(reserve_needed)),
                "sub": if ready {
                    format!("已备齐 100%（净现金 {} 足以覆盖应交销售税与预估所得税，额外可放心花 {}）", fmt_dollars(liquid), fmt_dollars(s.safe_to_spend_cents))
                } else {
                    format!("当前净现金覆盖 {}，还差 {} 留满税款池", fmt_bps_pct(pct), fmt_dollars(reserve_needed - liquid))
                },
                "currentCents": liquid,
                "targetCents": reserve_needed,
                "progressBps": pct,
            }));
        }
    }

    Ok(json!({
        "maturity": maturity,
        "inferredIndustry": inferred,
        "unitEconomics": unit_econ,
        "ideas": ideas,
        "goals": goals,
    }))
}

pub fn upsert_owner_goal(
    conn: &DbConn,
    book_id: &str,
    p: &Value,
    device_id: &str,
    now: &str,
) -> Result<Value, CoreError> {
    let kind = p.get("kind").and_then(|v| v.as_str()).unwrap_or("annual_profit");
    if !matches!(kind, "annual_profit" | "monthly_revenue" | "monthly_expense_cap") {
        return Err(CoreError::invalid_input(
            "goal kind must be annual_profit, monthly_revenue, or monthly_expense_cap",
        ));
    }
    let target_cents = if let Some(c) = p.get("targetCents").and_then(|v| v.as_i64()) {
        c
    } else if let Some(amt) = p.get("amount").and_then(|v| v.as_str()) {
        let f: f64 = amt.trim().replace(',', "").parse().map_err(|_| CoreError::invalid_input("invalid goal amount"))?;
        Cents::from_dollars(f).0
    } else if let Some(amt) = p.get("amount").and_then(|v| v.as_f64()) {
        Cents::from_dollars(amt).0
    } else {
        return Err(CoreError::invalid_input("missing targetCents or amount"));
    };
    if target_cents <= 0 {
        return Err(CoreError::invalid_input("goal target must be positive"));
    }
    let title = p.get("title").and_then(|v| v.as_str()).unwrap_or("").trim().chars().take(60).collect::<String>();
    let goal_id = p
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && !s.starts_with("auto-"))
        .map(String::from)
        .unwrap_or_else(|| format!("goal-{kind}"));

    let current = get_book(conn, book_id)?;
    let mut goals: Vec<Value> = current["workspace"]["goals"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.get("id").and_then(|v| v.as_str()) != Some(&goal_id) && g.get("kind").and_then(|v| v.as_str()) != Some(kind))
        .collect();
    goals.push(json!({
        "id": goal_id,
        "kind": kind,
        "title": title,
        "targetCents": target_cents,
        "updatedAt": now,
    }));
    update_book(conn, book_id, &json!({ "workspace": { "goals": goals } }), device_id, now)
}

pub fn delete_owner_goal(
    conn: &DbConn,
    book_id: &str,
    goal_id: &str,
    device_id: &str,
    now: &str,
) -> Result<Value, CoreError> {
    let current = get_book(conn, book_id)?;
    let goals: Vec<Value> = current["workspace"]["goals"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.get("id").and_then(|v| v.as_str()) != Some(goal_id))
        .collect();
    update_book(conn, book_id, &json!({ "workspace": { "goals": goals } }), device_id, now)
}
