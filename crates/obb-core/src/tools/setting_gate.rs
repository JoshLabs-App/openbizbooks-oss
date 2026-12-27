//! 用途：外部 AI 的设置类写入（商家规则 / 提醒静音 / 工作台偏好）一律先出确认卡，老板在 App 内批准后才生效（D-310）。
//! External-AI writes to settings (merchant rules, probe mute/snooze, workspace preferences) never apply directly:
//! they are staged as a pending card (reusing the existing `toggle_module` action kind — no schema change) and executed as the owner on approval.

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use crate::tools::common::{opt_bool, opt_str, req_str, stage, CardAmounts, StageSpec, ToolContext};
use crate::ai_proposals::CallerOrigin;
use serde_json::{json, Value};

pub const SETTING_TOOLS: [&str; 3] = ["manage_merchant_rule", "manage_probe_alert", "manage_workspace_preference"];
pub const SETTING_KIND: &str = "settings_change";

fn run_underlying(conn: &DbConn, book_id: &str, name: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    match name {
        "manage_merchant_rule" => crate::tools::propose::manage_merchant_rule(conn, book_id, args, ctx),
        "manage_probe_alert" => crate::probe_policy::manage_probe_alert_tool(conn, book_id, args, ctx),
        "manage_workspace_preference" => crate::workspace_prefs::manage_workspace_preference_tool(conn, book_id, args, ctx),
        other => Err(CoreError::invalid_input(format!("'{other}' is not a settings tool"))),
    }
}

fn derived_key(name: &str, args: &Value) -> String {
    let mut a = args.clone();
    if let Some(o) = a.as_object_mut() {
        for k in ["idempotency_key", "dry_run", "reason", "source_ref", "reasoning"] { o.remove(k); }
    }
    format!("setting:{name}:{}", a)
}

/// External callers: validate with a dry run, then stage a confirmation card. Returns `None` when the call
/// should proceed normally (in-app owner, or an explicit dry run).
pub fn gate_external_setting(conn: &DbConn, book_id: &str, name: &str, args: &Value, ctx: &ToolContext) -> Result<Option<Value>, CoreError> {
    if !ctx.is_external() || opt_bool(args, "dry_run", false) {
        return Ok(None);
    }
    let summary = if name == "manage_merchant_rule" {
        let m = req_str(args, "merchant")?;
        let acc = req_str(args, "expense_account")?;
        format!("以后「{m}」都记到科目 {acc}")
    } else {
        let mut dry = args.clone();
        if let Some(o) = dry.as_object_mut() { o.insert("dry_run".into(), json!(true)); }
        let preview = run_underlying(conn, book_id, name, &dry, ctx)?;
        preview.get("summaryZh").and_then(|v| v.as_str()).unwrap_or("账本设置变更").to_string()
    };
    let mut clean = args.clone();
    if let Some(o) = clean.as_object_mut() { o.remove("dry_run"); }
    let mut staged_args = args.clone();
    if opt_str(args, "idempotency_key").is_none() {
        if let Some(o) = staged_args.as_object_mut() { o.insert("idempotency_key".into(), json!(derived_key(name, args))); }
    }
    let currency = crate::tools::common::book_profile(conn, book_id)?.currency.clone();
    let out = stage(conn, book_id, &staged_args, ctx, StageSpec {
        tool_name: leak(name), module_id: "core", action_kind: "toggle_module", tier: 1, color_role: "neutral",
        title: format!("设置变更 · {summary}"),
        currency,
        amounts: CardAmounts { subtotal_cents: 0, tax_cents: 0, total_cents: 0 },
        payload: json!({ "kind": SETTING_KIND, "tool": name, "args": clean, "summary": summary }),
        default_reasoning: format!("外部 AI 请求修改设置：{summary}"),
        extra: json!({ "summary": summary, "requiresOwnerConfirmation": true }),
    })?;
    Ok(Some(out))
}

fn leak(name: &str) -> &'static str {
    SETTING_TOOLS.iter().find(|n| **n == name).copied().unwrap_or("manage_workspace_preference")
}

/// Runs a confirmed settings change as the owner (called from proposal approval).
pub fn apply_confirmed(db: &DbConn, book_id: &str, payload: &Value, device_id: &str, now_iso: &str) -> Result<Value, CoreError> {
    let name = payload.get("tool").and_then(|v| v.as_str()).unwrap_or("");
    let mut args = payload.get("args").cloned().unwrap_or_else(|| json!({}));
    if let Some(o) = args.as_object_mut() { o.insert("dry_run".into(), json!(false)); }
    let ctx = ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "owner(confirmed)".into() },
        now_iso: now_iso.to_string(),
        device_id: device_id.to_string(),
        catalog: vec![],
    };
    run_underlying(db, book_id, name, &args, &ctx)
}
