//! 用途：语义工具层共用参数解析（十进制转整数分、日期校验、商户规则匹配与错误提示）。
//! Shared helpers for the semantic tool layer: argument parsing (exact decimal → cents),
//! dates, book profile, and proposal staging with a uniform confirmation-card result.

use crate::ai_proposals::{stage_ai_proposal, CallerOrigin, StageProposalRequest};
use crate::capsule_loader::CatalogCapsule;
use crate::errors::CoreError;
use crate::money::Cents;
use crate::sqlite::DbConn;
use serde_json::{json, Map, Value};

/// Per-call context supplied by the host (Local MCP, in-app UI, Remote MCP Worker).
#[derive(Debug, Clone)]
pub struct ToolContext {
    pub caller: CallerOrigin,
    pub now_iso: String,
    pub device_id: String,
    /// Capsules the host can install on request (`propose_module_toggle`).
    pub catalog: Vec<CatalogCapsule>,
}

thread_local! {
    static LOCAL_DATE: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// 在本次调用期间让 `ToolContext::today()` 返回账本所在地的「今天」（宿主按账本时区算好传入 `localDate`）。
/// 只影响「缺省日期」，不影响时间戳 / OpLog；传入非法值则忽略。
pub fn with_local_date<T>(local_date: Option<&str>, f: impl FnOnce() -> T) -> T {
    let valid = local_date.filter(|d| parse_ymd(d).is_some()).map(String::from);
    let prev = LOCAL_DATE.with(|c| c.replace(valid));
    let out = f();
    LOCAL_DATE.with(|c| *c.borrow_mut() = prev);
    out
}

impl ToolContext {
    pub fn today(&self) -> String {
        LOCAL_DATE
            .with(|c| c.borrow().clone())
            .unwrap_or_else(|| self.now_iso.chars().take(10).collect())
    }
    pub fn actor(&self) -> String {
        match &self.caller {
            CallerOrigin::ExternalMcp { client_id } => format!("mcp:{client_id}"),
            CallerOrigin::InAppOwner { actor_id } => format!("owner:{actor_id}"),
        }
    }
    pub fn is_external(&self) -> bool {
        matches!(self.caller, CallerOrigin::ExternalMcp { .. })
    }
}

pub fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, CoreError> {
    opt_str(args, key).ok_or_else(|| {
        CoreError::with_recovery(
            "INVALID_INPUT",
            format!("missing required argument '{key}'"),
            format!("Call again with a non-empty '{key}'."),
            None,
        )
    })
}

pub fn opt_bool(args: &Value, key: &str, default: bool) -> bool {
    args.get(key).and_then(|v| v.as_bool()).unwrap_or(default)
}

pub fn opt_f64(args: &Value, key: &str) -> Option<f64> {
    match args.get(key) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// Parses a money amount in major units into exact integer cents.
/// Strings are parsed digit-by-digit (no float), e.g. `"$1,234.5"` → 123450.
pub fn parse_amount_cents(v: &Value, key: &str) -> Result<i64, CoreError> {
    let bad = |why: &str| {
        CoreError::with_recovery(
            "INVALID_AMOUNT",
            format!("'{key}' {why}"),
            format!("Pass '{key}' as a decimal string in major currency units with at most 2 decimals, e.g. \"113.00\"."),
            None,
        )
    };
    match v {
        Value::Number(n) => {
            let f = n.as_f64().ok_or_else(|| bad("is not a finite number"))?;
            if !f.is_finite() {
                return Err(bad("is not a finite number"));
            }
            // Reject more than 2 decimals instead of silently rounding.
            if ((f * 100.0) - (f * 100.0).round()).abs() > 1e-6 {
                return Err(bad("has more than 2 decimal places"));
            }
            Ok(Cents::from_dollars(f).0)
        }
        Value::String(s) => {
            let cleaned: String = s
                .trim()
                .chars()
                .filter(|c| !matches!(c, '$' | ',' | ' ' | '¥' | '€' | '£'))
                .collect();
            let (neg, body) = match cleaned.strip_prefix('-') {
                Some(rest) => (true, rest),
                None => (false, cleaned.as_str()),
            };
            let (int_part, frac_part) = match body.split_once('.') {
                Some((i, f)) => (i, f),
                None => (body, ""),
            };
            if int_part.is_empty() && frac_part.is_empty() {
                return Err(bad("is empty"));
            }
            if !int_part.chars().all(|c| c.is_ascii_digit())
                || !frac_part.chars().all(|c| c.is_ascii_digit())
            {
                return Err(bad("is not a decimal number"));
            }
            if frac_part.len() > 2 {
                return Err(bad("has more than 2 decimal places"));
            }
            let int_val: i64 = if int_part.is_empty() {
                0
            } else {
                int_part.parse().map_err(|_| bad("is too large"))?
            };
            let frac_val: i64 = match frac_part.len() {
                0 => 0,
                1 => frac_part.parse::<i64>().unwrap_or(0) * 10,
                _ => frac_part.parse::<i64>().unwrap_or(0),
            };
            let cents = int_val
                .checked_mul(100)
                .and_then(|c| c.checked_add(frac_val))
                .ok_or_else(|| bad("is too large"))?;
            Ok(if neg { -cents } else { cents })
        }
        Value::Null => Err(bad("is required")),
        _ => Err(bad("must be a string or number")),
    }
}

pub fn req_amount_cents(args: &Value, key: &str) -> Result<i64, CoreError> {
    let cents = parse_amount_cents(args.get(key).unwrap_or(&Value::Null), key)?;
    if cents <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_AMOUNT",
            format!("'{key}' must be positive"),
            "Amounts are always positive; direction comes from the tool (expense vs income).",
            None,
        ));
    }
    Ok(cents)
}

pub fn money(cents: i64) -> String {
    Cents(cents).to_fixed2()
}

/// Validates `YYYY-MM-DD`; defaults to today.
pub fn date_arg(args: &Value, key: &str, ctx: &ToolContext) -> Result<String, CoreError> {
    let d = opt_str(args, key).map(String::from).unwrap_or_else(|| ctx.today());
    if parse_ymd(&d).is_none() {
        return Err(CoreError::with_recovery(
            "INVALID_DATE",
            format!("'{key}' must be a date YYYY-MM-DD, got '{d}'"),
            "Resolve relative dates (\"yesterday\") to an absolute YYYY-MM-DD before calling.",
            None,
        ));
    }
    Ok(d)
}

pub fn parse_ymd(s: &str) -> Option<(i64, u32, u32)> {
    if s.len() != 10 || &s[4..5] != "-" || &s[7..8] != "-" {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: u32 = s[5..7].parse().ok()?;
    let d: u32 = s[8..10].parse().ok()?;
    if !(1..=12).contains(&m) || d == 0 || d > days_in_month(y, m) {
        return None;
    }
    Some((y, m, d))
}

pub fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 {
                29
            } else {
                28
            }
        }
    }
}

/// Days since 1970-01-01 (Howard Hinnant's civil algorithm).
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn add_days(date: &str, days: i64) -> String {
    let (y, m, d) = parse_ymd(date).unwrap_or((1970, 1, 1));
    let (y2, m2, d2) = civil_from_days(days_from_civil(y, m, d) + days);
    format!("{y2:04}-{m2:02}-{d2:02}")
}

#[derive(Debug, Clone)]
pub struct BookProfile {
    pub id: String,
    pub name: String,
    pub country: String,
    pub region: String,
    pub currency: String,
    pub legal_form: String,
    pub tax_registered: bool,
    pub tax_method: String,
    pub tax_reporting_period: String,
    pub fiscal_year_end_month: u32,
    pub active_taxpack_id: String,
}

pub fn book_profile(conn: &DbConn, book_id: &str) -> Result<BookProfile, CoreError> {
    let mut rows = conn.query_json_rows("SELECT * FROM books WHERE id = ?", &[book_id.into()])?;
    let Some(r) = rows.pop() else {
        return Err(CoreError::with_recovery(
            "BOOK_NOT_FOUND",
            format!("book '{book_id}' not found"),
            "Create the book first (host: `obb init`, RPC: book.create).",
            None,
        ));
    };
    let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    Ok(BookProfile {
        id: s("id"),
        name: s("name"),
        country: s("country"),
        region: s("region"),
        currency: s("currency"),
        legal_form: s("legal_form"),
        tax_registered: r.get("tax_registered").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
        tax_method: s("tax_method"),
        tax_reporting_period: s("tax_reporting_period"),
        fiscal_year_end_month: r.get("fiscal_year_end_month").and_then(|v| v.as_i64()).unwrap_or(12) as u32,
        active_taxpack_id: s("active_taxpack_id"),
    })
}

pub fn row_str(r: &Map<String, Value>, k: &str) -> String {
    r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

pub fn row_i64(r: &Map<String, Value>, k: &str) -> i64 {
    r.get(k).and_then(|v| v.as_i64()).unwrap_or(0)
}

/// Amounts shown on a confirmation card (all integer cents, kernel-computed).
pub struct CardAmounts {
    pub subtotal_cents: i64,
    pub tax_cents: i64,
    pub total_cents: i64,
}

/// 把「看起来不对劲但没有违规」的地方告诉 AI 和老板（日期离今天太远、金额异常大）。不拦截，只提示。
pub fn entry_warnings(ctx: &ToolContext, payload: &Value, total_cents: i64) -> Vec<Value> {
    let mut out = Vec::new();
    let today = ctx.today();
    let date = payload.get("date").or_else(|| payload.get("docDate")).and_then(|v| v.as_str());
    if let (Some(d), Some((ty, tm, td)), Some((y, m, dd))) = (date, parse_ymd(&today).map(|t| t), date.and_then(parse_ymd)) {
        let diff = days_from_civil(y, m, dd) - days_from_civil(ty, tm, td);
        if diff > 1 {
            out.push(json!({ "code": "FUTURE_DATE", "message": format!("日期 {d} 比今天（{today}）晚 {diff} 天，请确认不是年份或月份写错。") }));
        } else if diff < -400 {
            out.push(json!({ "code": "VERY_OLD_DATE", "message": format!("日期 {d} 比今天早 {} 天，可能落在已申报的旧年度。", -diff) }));
        } else if y != ty && diff < -45 {
            out.push(json!({ "code": "PRIOR_YEAR_DATE", "message": format!("日期 {d} 属于上一年度，请确认该年度尚未申报。") }));
        }
    }
    if total_cents >= 100_000_000 {
        out.push(json!({ "code": "LARGE_AMOUNT", "message": format!("金额 {} 异常大（≥ 1,000,000），请核对小数点和单位。", money(total_cents)) }));
    }
    out
}

pub struct StageSpec<'a> {
    pub tool_name: &'a str,
    pub module_id: &'a str,
    pub action_kind: &'a str,
    pub tier: i64,
    pub color_role: &'a str,
    pub title: String,
    pub amounts: CardAmounts,
    pub currency: String,
    pub payload: Value,
    pub default_reasoning: String,
    pub extra: Value,
}

/// Stages (or dry-runs) a proposal and returns the uniform tool result.
pub fn stage(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
    spec: StageSpec,
) -> Result<Value, CoreError> {
    let idem = opt_str(args, "idempotency_key").ok_or_else(|| {
        CoreError::with_recovery(
            "IDEMPOTENCY_KEY_REQUIRED",
            format!("'{}' requires an idempotency_key", spec.tool_name),
            "Generate one stable key per user intent (e.g. a hash of receipt id + amount) and reuse it on retries.",
            None,
        )
    })?;
    let dry_run = opt_bool(args, "dry_run", false);
    let confidence_bps = opt_f64(args, "confidence")
        .map(|c| (c.clamp(0.0, 1.0) * 10_000.0).round() as i64)
        .unwrap_or(10_000);
    let reasoning = opt_str(args, "reasoning")
        .map(String::from)
        .unwrap_or_else(|| spec.default_reasoning.clone());
    let req = StageProposalRequest {
        book_id: book_id.to_string(),
        idempotency_key: idem.to_string(),
        tier: spec.tier,
        tool_name: spec.tool_name.to_string(),
        module_id: spec.module_id.to_string(),
        action_kind: spec.action_kind.to_string(),
        actor: ctx.actor(),
        source_ref: opt_str(args, "source_ref").unwrap_or("").to_string(),
        reasoning: reasoning.clone(),
        confidence_bps,
        currency: spec.currency.clone(),
        subtotal_cents: spec.amounts.subtotal_cents,
        tax_cents: spec.amounts.tax_cents,
        total_cents: spec.amounts.total_cents,
        color_role: spec.color_role.to_string(),
        payload: spec.payload.clone(),
    };
    let spec_payload = spec.payload.clone();
    let out = stage_ai_proposal(conn, &req, dry_run, &ctx.now_iso)?;
    let card = json!({
        "title": spec.title,
        "tier": spec.tier,
        "colorRole": spec.color_role,
        "currency": spec.currency,
        "subtotal": money(spec.amounts.subtotal_cents),
        "tax": money(spec.amounts.tax_cents),
        "total": money(spec.amounts.total_cents),
        "subtotalCents": spec.amounts.subtotal_cents,
        "taxCents": spec.amounts.tax_cents,
        "totalCents": spec.amounts.total_cents,
        "reasoning": reasoning,
        "confidence": confidence_bps as f64 / 10_000.0,
    });
    let warnings = entry_warnings(ctx, &spec_payload, spec.amounts.total_cents);
    let book_name = book_profile(conn, book_id).map(|b| b.name).unwrap_or_default();
    let status_zh = if out.dry_run { "只是预演，没有写入任何东西" } else if out.deduplicated { "同一件事已有一张待确认卡，没有重复生成" } else { "已生成待确认卡，等老板在 App 内确认；确认前账本没有变化" };
    let proposal_id = out.proposal.as_ref().map(|p| p.id.clone());
    let next_step = if out.dry_run {
        "Dry run only: nothing was written. Call again without dry_run to stage the proposal."
    } else {
        "Staged as a pending proposal card. The owner confirms or edits it in-app (resolve_proposal is in-app only); the ledger is unchanged until then."
    };
    Ok(json!({
        "ok": true,
        "summary": format!("{} —— {}", spec.title, status_zh),
        "book": { "id": book_id, "name": book_name },
        "warnings": warnings,
        "needsConfirmation": !out.dry_run,
        "undo": match &proposal_id { Some(id) if !out.dry_run => json!({ "available": true, "kind": "reject_card", "proposalId": id, "note": "入账前老板可在待确认卡上驳回，账本不会有任何变化" }), _ => json!({ "available": false }) },
        "dryRun": out.dry_run,
        "deduplicated": out.deduplicated,
        "proposalId": out.proposal.as_ref().map(|p| p.id.clone()),
        "status": out.proposal.as_ref().map(|p| p.status.clone()).unwrap_or_else(|| "simulated".into()),
        "card": card,
        "details": spec.extra,
        "diff": out.diff,
        "nextStep": next_step
    }))
}
