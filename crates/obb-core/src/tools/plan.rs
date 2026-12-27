//! 用途：`propose_plan`——把一句话里的多件事（开发票并发出、改分类再汇总……）合成「一张计划卡」：先整套预演，老板点一次「好」按顺序办完，后一步可引用前一步的结果（D-317）。
//! One confirmation card for a multi-step request. Steps run in order as the owner on approval, all-or-nothing (rolled back as a whole
//! if any step fails); later steps may reference earlier results with whole-string refs like `"$1.documentId"`. The card is rehearsed
//! end to end (in a rolled-back savepoint) before it is created, so a bad step is reported now, naming the step.

use crate::ai_proposals::CallerOrigin;
use crate::errors::CoreError;
use crate::sqlite::DbConn;
use crate::tools::common::{opt_str, req_str, stage, CardAmounts, StageSpec, ToolContext};
use serde_json::{json, Value};

pub const MAX_STEPS: usize = 8;
const NOT_ALLOWED_IN_PLAN: [&str; 7] = ["resolve_proposal", "propose_plan", "run_wheel_sandbox", "mark_delivery", "deliver_document", "create_cpa_link", "export_cpa_pack"];

fn bad(msg: impl Into<String>, hint: impl Into<String>) -> CoreError {
    CoreError::with_recovery("INVALID_PLAN", msg, hint, Some("propose_plan"))
}

fn brief(args: &Value) -> String {
    let mut parts = Vec::new();
    if let Some(o) = args.as_object() {
        for k in ["merchant", "customer", "customer_name", "name", "amount", "text", "target_status", "to_account", "module_id"] {
            if let Some(v) = o.get(k) {
                let s = v.as_str().map(String::from).unwrap_or_else(|| v.to_string());
                if !s.is_empty() && !s.starts_with('$') { parts.push(s); }
            }
        }
    }
    parts.join(" ").chars().take(40).collect()
}

/// 一步的人话说明（界面和摘要里都不出现工具英文名）。
pub(crate) fn step_label(tool: &str, args: &Value) -> String {
    let detail = brief(args);
    let with = |base: &str| if detail.is_empty() { base.to_string() } else { format!("{base} {detail}") };
    match tool {
        "void_entry" => "作废一笔账".into(),
        "restore_entry" => "恢复一笔作废的账".into(),
        "amend_entry" => with("修改一笔账"),
        "bulk_recategorize" => "批量改分类".into(),
        "manage_contact" => with("整理联系人"),
        "propose_expense" => with("记一笔支出"),
        "propose_income_or_payment" => with("记一笔收入 / 收款"),
        "propose_custom_journal" => "记一笔自定义分录".into(),
        "propose_invoice" => with("开发票"),
        "propose_document_transition" => match args.get("action").and_then(|v| v.as_str()) {
            Some("issue") => "发出单据".into(), Some("send") => "标记已发送".into(), Some("revert_to_draft") => "退回草稿".into(),
            Some("void") => "作废单据".into(), Some("archive") => "归档单据".into(), _ => "处理单据".into(),
        },
        "propose_employee" | "propose_pay_run" => "处理工资".into(),
        "create_reminder" => with("设提醒"),
        "close_period" => "关账".into(),
        "merge_duplicates" => "合并重复账".into(),
        "attach_receipt" => "附上小票".into(),
        "set_goal" => "设目标".into(),
        "manage_book" => "账本操作".into(),
        "get_period_checklist" => "查关账清单".into(),
        t if t.starts_with("query_") || t.starts_with("get_") || t.starts_with("list_") => "查账".into(),
        _ => "办一件事".into(),
    }
}

fn validate_refs(v: &Value, idx: usize) -> Result<(), CoreError> {
    match v {
        Value::String(s) if s.starts_with('$') => {
            let n: usize = s[1..].split('.').next().unwrap_or("").parse().map_err(|_| bad(format!("bad reference '{s}'"), "Use \"$<step number>.<field>\", e.g. \"$1.documentId\"."))?;
            if n == 0 || n >= idx {
                return Err(bad(format!("step {idx} references '{s}', but steps can only reference earlier steps"), "Order the steps so a reference points to a step before it."));
            }
            Ok(())
        }
        Value::Array(a) => a.iter().try_for_each(|x| validate_refs(x, idx)),
        Value::Object(o) => o.values().try_for_each(|x| validate_refs(x, idx)),
        _ => Ok(()),
    }
}

fn dig<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = root;
    for seg in path.split('.').filter(|s| !s.is_empty()) {
        cur = match seg.parse::<usize>() { Ok(i) if cur.is_array() => cur.get(i)?, _ => cur.get(seg)? };
    }
    Some(cur)
}

fn substitute(v: &Value, outputs: &[Value], step: usize) -> Result<Value, CoreError> {
    match v {
        Value::String(s) if s.starts_with('$') => {
            let mut it = s[1..].splitn(2, '.');
            let n: usize = it.next().unwrap_or("").parse().unwrap_or(0);
            let path = it.next().unwrap_or("");
            let out = outputs.get(n.wrapping_sub(1)).ok_or_else(|| bad(format!("step {step}: '{s}' points to a step that has not run"), "Reference only earlier steps."))?;
            dig(out, path).cloned().filter(|x| !x.is_null()).ok_or_else(|| {
                let keys: Vec<String> = out.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
                CoreError::with_recovery("PLAN_REF_UNRESOLVED", format!("step {step}: step {n} produced no '{path}'"), format!("Fields available from step {n}: {}.", keys.join(", ")), Some("propose_plan"))
            })
        }
        Value::Array(a) => Ok(Value::Array(a.iter().map(|x| substitute(x, outputs, step)).collect::<Result<_, _>>()?)),
        Value::Object(o) => Ok(Value::Object(o.iter().map(|(k, x)| Ok((k.clone(), substitute(x, outputs, step)?))).collect::<Result<_, CoreError>>()?)),
        other => Ok(other.clone()),
    }
}

fn step_err(i: usize, tool: &str, e: CoreError) -> CoreError {
    let mut e2 = CoreError::with_recovery(e.code.clone(), format!("step {i} ({tool}): {}", e.message), e.recovery_hint.clone().unwrap_or_else(|| "Fix that step and send the plan again; nothing was changed.".into()), None);
    e2.suggested_tool = e.suggested_tool.clone();
    e2.failed_step = Some(json!({ "step": i, "tool": tool, "label": step_label(tool, &json!({})), "code": e.code, "reason": e.message }));
    e2
}

pub fn propose_plan(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let steps = args.get("steps").and_then(|v| v.as_array()).ok_or_else(|| bad("steps is required", "Pass steps: [{tool, args}, ...] (2 to 8 steps)."))?;
    stage_steps(conn, book_id, args, ctx, steps, MAX_STEPS, 2, None, None)
}

/// 把一串步骤整套预演后出成一张计划卡。`max`/`min` 是步数范围；`summary_override` 用于步数很多的批量场景（如导入银行流水）。
pub(crate) fn stage_steps(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext, steps: &[Value], max: usize, min: usize, summary_override: Option<String>, import_meta: Option<Value>) -> Result<Value, CoreError> {
    if steps.len() < min || steps.len() > max {
        return Err(bad(format!("a plan needs {min} to {max} steps (got {})", steps.len()), "For one action call the tool directly."));
    }
    let plan_id = req_str(args, "idempotency_key")?.to_string();
    let mut clean = Vec::new();
    let mut lines = Vec::new();
    for (i, st) in steps.iter().enumerate() {
        let tool = st.get("tool").and_then(|v| v.as_str()).unwrap_or("");
        if tool.is_empty() { return Err(bad(format!("step {} has no tool", i + 1), "Each step is {tool, args}.")); }
        if NOT_ALLOWED_IN_PLAN.contains(&tool) {
            return Err(bad(format!("step {}: '{tool}' cannot be part of a plan", i + 1), "Plans chain ledger tools; confirming is the owner's single approval of the whole plan."));
        }
        let a = st.get("args").cloned().unwrap_or_else(|| json!({}));
        validate_refs(&a, i + 1)?;
        let label = step_label(tool, &a);
        lines.push(format!("{}. {}", i + 1, label));
        clean.push(json!({ "tool": tool, "args": a, "label": label }));
    }
    let title = opt_str(args, "title").unwrap_or("").trim().to_string();
    let summary = summary_override.unwrap_or_else(|| format!("{}一次办 {} 件事：{}", if title.is_empty() { String::new() } else { format!("{title}：") }, clean.len(), lines.join("；")));
    let plan_title = if !title.is_empty() { title.clone() } else { format!("一次办 {} 件事", clean.len()) };
    let currency = crate::tools::common::book_profile(conn, book_id)?.currency.clone();
    let mut payload = json!({ "kind": crate::tools::correct::OWNER_ACTION_KIND, "tool": "propose_plan", "plan_id": plan_id, "plan_title": plan_title, "steps": clean, "summary": summary, "args": {} });
    if let (Some(o), Some(m)) = (payload.as_object_mut(), import_meta.as_ref()) { o.insert("import".into(), m.clone()); }
    let mut out = stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_plan", module_id: "core", action_kind: "toggle_module", tier: 1, color_role: "neutral",
        title: format!("计划 · {summary}"), currency,
        amounts: CardAmounts { subtotal_cents: 0, tax_cents: 0, total_cents: 0 },
        payload,
        default_reasoning: opt_str(args, "reason").map(String::from).unwrap_or_else(|| summary.clone()),
        extra: json!({ "summary": summary, "planTitle": plan_title, "requiresOwnerConfirmation": true, "steps": clean.iter().enumerate().map(|(i, s)| json!({ "step": i + 1, "tool": s["tool"], "label": s["label"], "args": s["args"] })).collect::<Vec<_>>() }),
    })?;
    let pv = out.pointer("/details/steps").cloned();
    if let (Some(o), Some(p)) = (out.as_object_mut(), pv) { o.insert("steps".into(), p); }
    if let Some(o) = out.as_object_mut() {
        o.insert("planTitle".into(), json!(plan_title));
        if let Some(Value::Object(m)) = import_meta { for (k, v) in m { o.insert(k, v); } }
    }
    Ok(out)
}

/// 老板批准后按顺序执行；任何一步失败整套回滚。返回 (实体类型, 实体 id, 回执)。
pub fn apply_confirmed(db: &DbConn, book_id: &str, payload: &Value, device_id: &str, now_iso: &str) -> Result<(String, String, Value), CoreError> {
    let steps = payload.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let plan_id = payload.get("plan_id").and_then(|v| v.as_str()).unwrap_or("plan").to_string();
    let ctx = ToolContext { caller: CallerOrigin::InAppOwner { actor_id: "owner(confirmed)".into() }, now_iso: now_iso.into(), device_id: device_id.into(), catalog: vec![] };
    let run = |db: &DbConn| -> Result<Value, CoreError> {
        let mut outputs: Vec<Value> = Vec::new();
        let mut undo: Vec<Value> = Vec::new();
        for (i, st) in steps.iter().enumerate() {
            let n = i + 1;
            let tool = st.get("tool").and_then(|v| v.as_str()).unwrap_or("");
            let mut args = substitute(st.get("args").unwrap_or(&json!({})), &outputs, n).map_err(|e| step_err(n, tool, e))?;
            if let Some(o) = args.as_object_mut() {
                o.insert("idempotency_key".into(), json!(format!("plan:{plan_id}:{n}")));
                o.remove("dry_run");
            }
            let res = crate::tools::call_tool(db, book_id, tool, &args, &ctx).map_err(|e| step_err(n, tool, e))?;
            let mut out = json!({ "step": n, "tool": tool, "result": res });
            let staged = res.get("status").and_then(|v| v.as_str()) == Some("pending") && res.get("proposalId").is_some();
            if staged {
                let ap = crate::tools::propose::resolve_proposal(db, book_id, &json!({ "proposal_id": res["proposalId"], "decision": "approve" }), &ctx).map_err(|e| step_err(n, tool, e))?;
                let ent_type = ap.pointer("/proposal/resolvedEntityType").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let ent_id = ap.pointer("/proposal/resolvedEntityId").cloned().unwrap_or(Value::Null);
                if let Some(o) = out.as_object_mut() {
                    o.insert("proposalId".into(), res["proposalId"].clone());
                    o.insert("entityId".into(), ent_id.clone());
                    o.insert("entityType".into(), json!(ent_type));
                    if ent_type == "module_doc" { o.insert("documentId".into(), ent_id.clone()); }
                    if ent_type == "transaction" { o.insert("transactionId".into(), ent_id.clone()); }
                    o.insert("result".into(), ap.clone());
                }
                if let Some(u) = ap.get("undo").filter(|u| u.get("available") == Some(&json!(true))) { undo.push(json!({ "step": n, "tool": tool, "label": step_label(tool, &st["args"]), "undo": u })); }
            }
            outputs.push(out);
        }
        Ok(json!({ "planId": plan_id, "steps": outputs.iter().map(|o| json!({
            "step": o["step"], "tool": o["tool"], "entityId": o.get("entityId"), "documentId": o.get("documentId"), "transactionId": o.get("transactionId"),
            "read": if o.get("proposalId").is_none() { o["result"].clone() } else { Value::Null }
        })).collect::<Vec<_>>(), "undo": undo }))
    };
    let summary = db.in_savepoint("obb_plan_run", true, run)?;
    Ok(("plan".into(), plan_id, summary))
}
