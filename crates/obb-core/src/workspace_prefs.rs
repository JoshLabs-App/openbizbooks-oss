//! 用途：双平面完备性内核控制层（一句话改默认付款账户、报税频率、计税方法、销售税状态、称呼/同事名及找回误驳回卡片）。

use crate::ai_proposals::reopen_rejected_proposal;
use crate::book_admin::update_book;
use crate::errors::CoreError;
use crate::jm_catalog::resolve_payment_account_meta;
use crate::self_evolve::{apply_ui_adaptation, read_ui_adaptations};
use crate::sqlite::DbConn;
use crate::tools::common::{opt_bool, opt_str, req_str, ToolContext};
use serde_json::{json, Value};

/// Reads `uiAdaptations.defaults.preferredPaymentAccount` for `propose_expense` fallback.
pub fn preferred_payment_account(conn: &DbConn, book_id: &str) -> Option<String> {
    let adapt = read_ui_adaptations(conn, book_id).ok()?;
    adapt
        .get("defaults")
        .and_then(|d| d.get("preferredPaymentAccount"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn normalize_payment_account(
    conn: &DbConn,
    book_id: &str,
    raw: &str,
    dry_run: bool,
    device_id: &str,
    now_iso: &str,
) -> Result<(String, String), CoreError> {
    let s = raw.trim().to_lowercase();
    if s == "2000" || s.contains("credit") || s.contains("card") || s.contains("信用") || s.contains("刷卡") {
        let m = resolve_payment_account_meta(conn, book_id, "credit_card", device_id, now_iso, !dry_run)?;
        return Ok((m.code.clone(), format!("信用卡（{}）", m.code)));
    }
    if s == "1010" || s.contains("cash") || s.contains("现金") || s.contains("零钱") {
        let code = if dry_run {
            conn.in_savepoint("obb_pref_cash_dry", false, |db| {
                Ok(resolve_payment_account_meta(db, book_id, "cash", device_id, now_iso, false)?.code)
            })?
        } else {
            resolve_payment_account_meta(conn, book_id, "cash", device_id, now_iso, true)?.code
        };
        return Ok((code.clone(), format!("备用现金（{code}）")));
    }
    if s == "1000" || s.contains("bank") || s.contains("debit") || s.contains("银行") || s.contains("储蓄") || s.contains("支票") {
        let m = resolve_payment_account_meta(conn, book_id, "bank", device_id, now_iso, !dry_run)?;
        return Ok((m.code.clone(), format!("银行账户（{}）", m.code)));
    }
    let m = resolve_payment_account_meta(conn, book_id, raw.trim(), device_id, now_iso, !dry_run)?;
    Ok((m.code.clone(), format!("指定付款账户（{}）", m.code)))
}

fn normalize_period(raw: &str) -> Result<(&'static str, &'static str), CoreError> {
    let s = raw.trim().to_lowercase();
    if s == "monthly" || s == "month" || s.contains("按月") || s.contains("每月") || s == "月" {
        return Ok(("monthly", "按月申报"));
    }
    if s == "quarterly" || s == "quarter" || s.contains("按季") || s.contains("季度") || s == "季" {
        return Ok(("quarterly", "按季度申报"));
    }
    if s == "annual" || s == "yearly" || s == "year" || s.contains("按年") || s.contains("年度") || s == "年" {
        return Ok(("annual", "按年申报"));
    }
    if s == "auto" || s.contains("自动") || s.contains("不确定") {
        return Ok(("auto", "自动估算（默认按季度）"));
    }
    Err(CoreError::with_recovery(
        "INVALID_INPUT",
        format!("unknown tax_reporting_period '{raw}'"),
        "Use monthly, quarterly, annual, or auto.",
        None,
    ))
}

fn normalize_tax_method(raw: &str) -> Result<(&'static str, &'static str), CoreError> {
    let s = raw.trim().to_lowercase();
    if s == "quick" || s.contains("简易") {
        return Ok(("quick", "简易计税法（Quick Method）"));
    }
    if s == "regular" || s.contains("常规") || s.contains("一般") || s.contains("实际") {
        return Ok(("regular", "常规实际进项抵扣法"));
    }
    Err(CoreError::with_recovery(
        "INVALID_INPUT",
        format!("unknown tax_method '{raw}'"),
        "Use regular or quick.",
        None,
    ))
}

pub fn manage_workspace_preference_tool(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let setting = req_str(args, "setting")?.to_lowercase();
    let val_str = opt_str(args, "value").unwrap_or("");
    let dry_run = opt_bool(args, "dry_run", false);

    match setting.as_str() {
        "default_payment_account" | "payment_account" => {
            let (code, label_zh) =
                normalize_payment_account(conn, book_id, val_str, dry_run, &ctx.device_id, &ctx.now_iso)?;
            let summary_zh = format!("已将默认付款方式设为「{label_zh}」，之后新记支出未指定账户时自动使用（已同步）。");
            if dry_run {
                return Ok(json!({ "dryRun": true, "bookId": book_id, "setting": "default_payment_account", "appliedValue": code, "summaryZh": summary_zh }));
            }
            apply_ui_adaptation(
                conn,
                book_id,
                &json!({ "setDefault": { "preferredPaymentAccount": code } }),
                false,
                &ctx.device_id,
                &ctx.now_iso,
            )?;
            Ok(json!({
                "bookId": book_id,
                "setting": "default_payment_account",
                "appliedValue": code,
                "summaryZh": summary_zh,
                "canUndo": true,
            }))
        }
        "tax_reporting_period" | "filing_frequency" => {
            let (period, label_zh) = normalize_period(val_str)?;
            let summary_zh = format!("已将销售税申报频率更新为「{label_zh}」，税期与截止倒计时已自动重算。");
            if dry_run {
                return Ok(json!({ "dryRun": true, "bookId": book_id, "setting": "tax_reporting_period", "appliedValue": period, "summaryZh": summary_zh }));
            }
            update_book(conn, book_id, &json!({ "taxReportingPeriod": period }), &ctx.device_id, &ctx.now_iso)?;
            Ok(json!({ "bookId": book_id, "setting": "tax_reporting_period", "appliedValue": period, "summaryZh": summary_zh, "canUndo": false }))
        }
        "tax_method" => {
            let (method, label_zh) = normalize_tax_method(val_str)?;
            let summary_zh = format!("已将计税方式切换为「{label_zh}」。");
            if dry_run {
                return Ok(json!({ "dryRun": true, "bookId": book_id, "setting": "tax_method", "appliedValue": method, "summaryZh": summary_zh }));
            }
            update_book(conn, book_id, &json!({ "taxMethod": method }), &ctx.device_id, &ctx.now_iso)?;
            Ok(json!({ "bookId": book_id, "setting": "tax_method", "appliedValue": method, "summaryZh": summary_zh, "canUndo": false }))
        }
        "tax_registered" => {
            let reg = match args.get("value") {
                Some(Value::Bool(b)) => *b,
                _ => matches!(val_str.to_lowercase().as_str(), "true" | "1" | "yes" | "on" | "已登记" | "登记"),
            };
            let summary_zh = if reg {
                "已将账本标记为「已登记销售税（GST/HST）」，之后记支出会自动拆分可抵进项税。".to_string()
            } else {
                "已将账本标记为「未登记销售税」，之后记支出全额计入经营成本，并在接近登记线时提醒你。".to_string()
            };
            if dry_run {
                return Ok(json!({ "dryRun": true, "bookId": book_id, "setting": "tax_registered", "appliedValue": reg, "summaryZh": summary_zh }));
            }
            update_book(conn, book_id, &json!({ "taxRegistered": reg }), &ctx.device_id, &ctx.now_iso)?;
            Ok(json!({ "bookId": book_id, "setting": "tax_registered", "appliedValue": reg, "summaryZh": summary_zh, "canUndo": false }))
        }
        "owner_name" => {
            let clean = val_str.trim();
            if clean.is_empty() {
                return Err(CoreError::invalid_input("owner_name value cannot be empty"));
            }
            let summary_zh = format!("记住了，以后我都称呼你「{clean}」。");
            if dry_run {
                return Ok(json!({ "dryRun": true, "bookId": book_id, "setting": "owner_name", "appliedValue": clean, "summaryZh": summary_zh }));
            }
            update_book(conn, book_id, &json!({ "profile": { "ownerName": clean } }), &ctx.device_id, &ctx.now_iso)?;
            Ok(json!({ "bookId": book_id, "setting": "owner_name", "appliedValue": clean, "summaryZh": summary_zh, "canUndo": false }))
        }
        "colleague_name" => {
            let clean = val_str.trim();
            if clean.is_empty() {
                return Err(CoreError::invalid_input("colleague_name value cannot be empty"));
            }
            let summary_zh = format!("好嘞，我已经改名叫「{clean}」，以后随时叫我。");
            if dry_run {
                return Ok(json!({ "dryRun": true, "bookId": book_id, "setting": "colleague_name", "appliedValue": clean, "summaryZh": summary_zh }));
            }
            update_book(conn, book_id, &json!({ "profile": { "colleagueName": clean } }), &ctx.device_id, &ctx.now_iso)?;
            Ok(json!({ "bookId": book_id, "setting": "colleague_name", "appliedValue": clean, "summaryZh": summary_zh, "canUndo": false }))
        }
        "reopen_rejected_proposal" => {
            let target = if val_str.is_empty() { "last" } else { val_str };
            if dry_run {
                return Ok(json!({ "dryRun": true, "bookId": book_id, "setting": "reopen_rejected_proposal", "appliedValue": target, "summaryZh": "将最近驳回的待确认卡片恢复回审批列表。" }));
            }
            let reopened = reopen_rejected_proposal(conn, book_id, target, &ctx.caller, &ctx.now_iso)?;
            Ok(json!({
                "bookId": book_id,
                "setting": "reopen_rejected_proposal",
                "appliedValue": reopened.id,
                "proposal": reopened,
                "summaryZh": "已帮你把刚才驳回的记账卡片重新拿回「待确认」列表。",
                "canUndo": false,
            }))
        }
        other => Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("unknown workspace setting '{other}'"),
            "Use one of: default_payment_account, tax_reporting_period, tax_method, tax_registered, owner_name, colleague_name, reopen_rejected_proposal.",
            None,
        )),
    }
}
