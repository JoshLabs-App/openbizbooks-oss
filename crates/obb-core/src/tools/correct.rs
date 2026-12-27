//! 用途：「改账」类意图工具——作废 / 恢复 / 改一笔 / 批量改分类 / 联系人增改：一律先出带预演的确认卡，老板在 App 内批准后才执行（D-314）。
//! Correction tools for the AI colleague: `void_entry`, `restore_entry`, `amend_entry`, `bulk_recategorize`, `manage_contact`.
//! They never touch the ledger directly: each stages a card (reusing the `toggle_module` action kind with `payload.kind="owner_action"`,
//! so no table change) and the exact operation runs as the owner on approval. `dry_run` previews what would change.

use crate::ai_proposals::CallerOrigin;
use crate::errors::CoreError;
use crate::ledger_amend::{amend_standalone_journal, AmendStandaloneJournalInput};
use crate::sqlite::DbConn;
use crate::tools::common::{money, opt_str, parse_amount_cents, req_str, row_i64, row_str, stage, CardAmounts, StageSpec, ToolContext};
use serde_json::{json, Map, Value};

pub const OWNER_ACTION_KIND: &str = "owner_action";
pub const CORRECT_TOOLS: [&str; 5] = ["void_entry", "restore_entry", "amend_entry", "bulk_recategorize", "manage_contact"];
const BULK_CAP: usize = 100;

fn bad(msg: impl Into<String>, hint: impl Into<String>) -> CoreError {
    CoreError::with_recovery("INVALID_INPUT", msg, hint, Some("query_ledger"))
}

fn tx_row(conn: &DbConn, book_id: &str, tx_id: &str) -> Result<Map<String, Value>, CoreError> {
    conn.query_json_rows(
        "SELECT id, date, status, memo, entry_kind, total_cents, tax_cents, source_doc_id FROM transactions WHERE id = ? AND book_id = ?",
        &[tx_id.into(), book_id.into()],
    )?
    .into_iter()
    .next()
    .ok_or_else(|| CoreError::with_recovery("TRANSACTION_NOT_FOUND", format!("transaction '{tx_id}' not found in this book"), "Find the id with query_ledger (scope=transactions); every item carries its id.", Some("query_ledger")))
}

fn describe(r: &Map<String, Value>) -> String {
    let memo = row_str(r, "memo");
    format!("{} {} ${}", row_str(r, "date"), if memo.is_empty() { "（无备注）".to_string() } else { memo }, money(row_i64(r, "total_cents")))
}

fn locked_doc_check(r: &Map<String, Value>) -> Result<(), CoreError> {
    let doc = row_str(r, "source_doc_id");
    if !doc.is_empty() {
        return Err(CoreError::with_recovery(
            "ISSUED_DOCUMENT_LOCKED",
            format!("this entry belongs to document '{doc}' and cannot be changed directly"),
            "Change the document instead: propose_document_transition (e.g. void the invoice) so the books stay consistent.",
            Some("propose_document_transition"),
        ));
    }
    Ok(())
}

fn amend_input(book_id: &str, tx_id: &str, a: &Value) -> Result<AmendStandaloneJournalInput, CoreError> {
    let amount_cents = match a.get("amount") {
        Some(v) if !v.is_null() => Some(parse_amount_cents(v, "amount")?),
        _ => None,
    };
    let s = |k: &str| opt_str(a, k).map(String::from);
    Ok(AmendStandaloneJournalInput {
        book_id: book_id.into(),
        tx_id: tx_id.into(),
        entry_kind: s("entry_kind"),
        amount_cents,
        expense_account: s("expense_account"),
        revenue_account: s("revenue_account"),
        payment_account: s("payment_account"),
        tax_rate: a.get("tax_rate").and_then(|v| v.as_f64()),
        explicit_tax_cents: None,
        amount_is_gross: a.get("amount_is_gross").and_then(|v| v.as_bool()),
        memo: s("memo"),
        date: s("date"),
    })
}

/// 改一笔的撤销句柄：只把「这次改过的项」改回原值（原值取自改之前的账），界面一键撤销 = 再出一张同样的改账卡。
pub(crate) fn amend_revert_args(tx_id: &str, applied: &Value, prev: &Value) -> Value {
    let mut r = json!({ "tx_id": tx_id });
    let kind = prev.get("entryKind").and_then(|v| v.as_str()).unwrap_or("expense");
    let changed = amend_changed_keys(applied);
    for k in &changed {
        match *k {
            "amount" => { r["amount"] = json!(money(prev.get("totalCents").and_then(|v| v.as_i64()).unwrap_or(0))); r["amount_is_gross"] = json!(true); }
            "date" => { r["date"] = prev["date"].clone(); }
            "memo" => { r["memo"] = prev["memo"].clone(); }
            "entry_kind" => { r["entry_kind"] = json!(kind); }
            "expense_account" | "revenue_account" => { r[if kind == "income" { "revenue_account" } else { "expense_account" }] = prev["accountCode"].clone(); }
            "payment_account" => { r["payment_account"] = prev["paymentAccountCode"].clone(); }
            _ => {}
        }
    }
    if changed.iter().any(|k| matches!(*k, "amount" | "tax_rate" | "entry_kind")) {
        r["tax_rate"] = json!(prev.get("taxRateBps").and_then(|v| v.as_i64()).unwrap_or(0) as f64 / 10_000.0);
    }
    r
}

fn amend_changed_keys(a: &Value) -> Vec<&'static str> {
    ["amount", "date", "memo", "expense_account", "revenue_account", "payment_account", "entry_kind", "tax_rate"]
        .into_iter()
        .filter(|k| a.get(*k).map(|v| !v.is_null()).unwrap_or(false))
        .collect()
}

/// Validates by really running the change inside a savepoint that is always rolled back; returns the kernel's own result.
fn rehearse_amend(conn: &DbConn, input: &AmendStandaloneJournalInput, ctx: &ToolContext) -> Result<Value, CoreError> {
    conn.in_savepoint("obb_correct_preview", false, |db| amend_standalone_journal(db, input, &ctx.device_id, &ctx.now_iso))
}

pub(crate) fn stage_owner_action(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext, tool: &'static str, title: String, total_cents: i64, payload_args: Value, summary: &str, preview: Value) -> Result<Value, CoreError> {
    stage_owner_action_tier(conn, book_id, args, ctx, tool, title, total_cents, payload_args, summary, preview, 1)
}

/// 同 `stage_owner_action`，可指定卡片档位（2 = 大额，界面要多一次确认）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn stage_owner_action_tier(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext, tool: &'static str, title: String, total_cents: i64, payload_args: Value, summary: &str, preview: Value, tier: i64) -> Result<Value, CoreError> {
    let currency = crate::tools::common::book_profile(conn, book_id)?.currency.clone();
    let mut out = stage(conn, book_id, args, ctx, StageSpec {
        tool_name: tool, module_id: "core", action_kind: "toggle_module", tier, color_role: "neutral",
        title, currency,
        amounts: CardAmounts { subtotal_cents: total_cents, tax_cents: 0, total_cents },
        // preview 一并存进卡片：待确认列表里界面也能拿到「改之前 / 改之后 / 样例」（不只出卡那一刻）
        payload: json!({ "kind": OWNER_ACTION_KIND, "tool": tool, "args": payload_args, "summary": summary, "preview": preview.clone() }),
        default_reasoning: opt_str(args, "reason").map(String::from).unwrap_or_else(|| summary.to_string()),
        extra: json!({ "summary": summary, "requiresOwnerConfirmation": true, "preview": preview }),
    })?;
    // 预演放在回执顶层，外部 AI 一眼能读到「会改什么」
    let pv = out.pointer("/details/preview").cloned();
    if let (Some(o), Some(p)) = (out.as_object_mut(), pv) { o.insert("preview".into(), p); }
    Ok(out)
}

pub fn void_entry(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let tx_id = req_str(args, "tx_id")?;
    let r = tx_row(conn, book_id, tx_id)?;
    locked_doc_check(&r)?;
    if row_str(&r, "status") == "void" {
        return Err(bad(format!("entry '{tx_id}' is already void"), "Nothing to do. Use restore_entry if the owner wants it back."));
    }
    crate::period_close::enforce_period_not_locked(conn, book_id, &row_str(&r, "date"))?;
    let what = describe(&r);
    stage_owner_action(conn, book_id, args, ctx, "void_entry", format!("作废 · {what}"), row_i64(&r, "total_cents"),
        json!({ "tx_id": tx_id }), &format!("作废这笔账：{what}（可再用「恢复」找回）"),
        json!({ "before": { "status": "posted", "entry": what }, "after": { "status": "void" } }))
}

pub fn restore_entry(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let tx_id = req_str(args, "tx_id")?;
    let r = tx_row(conn, book_id, tx_id)?;
    locked_doc_check(&r)?;
    if row_str(&r, "status") != "void" {
        return Err(bad(format!("entry '{tx_id}' is not void"), "Only voided entries can be restored."));
    }
    crate::period_close::enforce_period_not_locked(conn, book_id, &row_str(&r, "date"))?;
    let what = describe(&r);
    stage_owner_action(conn, book_id, args, ctx, "restore_entry", format!("恢复 · {what}"), row_i64(&r, "total_cents"),
        json!({ "tx_id": tx_id }), &format!("把已作废的账恢复：{what}"),
        json!({ "before": { "status": "void", "entry": what }, "after": { "status": "posted" } }))
}

pub fn amend_entry(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let tx_id = req_str(args, "tx_id")?;
    let r = tx_row(conn, book_id, tx_id)?;
    locked_doc_check(&r)?;
    let keys = amend_changed_keys(args);
    if keys.is_empty() {
        return Err(bad("nothing to change", "Pass at least one of: amount, date, memo, expense_account, revenue_account, payment_account, entry_kind, tax_rate."));
    }
    let input = amend_input(book_id, tx_id, args)?;
    let rehearsal = rehearse_amend(conn, &input, ctx)?; // 在回滚的保存点里真跑一遍：账期锁、科目、金额错误当场暴露
    let before = describe(&r);
    let changes: Map<String, Value> = keys.iter().map(|k| ((*k).to_string(), args[*k].clone())).collect();
    let new_total = rehearsal.get("totalCents").and_then(|v| v.as_i64()).unwrap_or(row_i64(&r, "total_cents"));
    let summary = format!("修改这笔账：{before} → 改 {}", keys.join("、"));
    let mut payload_args = Value::Object(changes.clone());
    payload_args["tx_id"] = json!(tx_id);
    stage_owner_action(conn, book_id, args, ctx, "amend_entry", format!("修改 · {before}"), new_total, payload_args, &summary,
        json!({ "before": before, "changes": changes, "kernelPreview": rehearsal }))
}

fn recat_target(args: &Value) -> Result<String, CoreError> {
    Ok(req_str(args, "to_account")?.trim().to_string())
}

/// 选出要改分类的账：同一个 filter 预演和执行用同一份逐条 id 清单（卡上写死，批准后不会多改）。
fn recat_select(conn: &DbConn, book_id: &str, args: &Value) -> Result<(Vec<Map<String, Value>>, String), CoreError> {
    let to = recat_target(args)?;
    let acct = conn.query_json_rows("SELECT code, kind FROM accounts WHERE book_id = ? AND code = ?", &[book_id.into(), to.as_str().into()])?;
    let Some(a) = acct.first() else {
        return Err(bad(format!("account '{to}' does not exist in this book"), "List codes with get_system_manifest / query_ledger (group_by=category)."));
    };
    let kind = row_str(a, "kind");
    let filter = args.get("filter").cloned().unwrap_or_else(|| json!({}));
    let text = opt_str(&filter, "text").map(|t| format!("%{}%", t.to_lowercase()));
    let from = opt_str(&filter, "from_account");
    if text.is_none() && from.is_none() && opt_str(&filter, "date_from").is_none() {
        return Err(bad("filter is too broad", "Give filter.text (merchant/memo) and/or filter.from_account and/or filter.date_from so the owner can see exactly which entries move."));
    }
    let mut sql = String::from(
        "SELECT DISTINCT t.id, t.date, t.memo, t.entry_kind, t.total_cents FROM transactions t \
         JOIN transaction_lines l ON l.transaction_id = t.id JOIN accounts ac ON ac.id = l.account_id \
         WHERE t.book_id = ? AND t.status = 'posted' AND t.source_doc_id IS NULL AND t.entry_kind IN ('expense','income')");
    let mut params: Vec<crate::sqlite::SqlParam> = vec![book_id.into()];
    if let Some(t) = &text { sql.push_str(" AND lower(t.memo) LIKE ?"); params.push(t.as_str().into()); }
    if let Some(f) = from { sql.push_str(" AND ac.code = ?"); params.push(f.into()); }
    if let Some(d) = opt_str(&filter, "date_from") { sql.push_str(" AND t.date >= ?"); params.push(d.into()); }
    if let Some(d) = opt_str(&filter, "date_to") { sql.push_str(" AND t.date <= ?"); params.push(d.into()); }
    sql.push_str(&format!(" ORDER BY t.date DESC, t.id LIMIT {}", BULK_CAP + 1));
    let rows = conn.query_json_rows(&sql, &params)?;
    Ok((rows, kind))
}

pub fn bulk_recategorize(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let to = recat_target(args)?;
    let (rows, kind) = recat_select(conn, book_id, args)?;
    if rows.is_empty() {
        return Err(bad("no posted entries match the filter", "Check the filter with query_ledger first."));
    }
    if rows.len() > BULK_CAP {
        return Err(bad(format!("more than {BULK_CAP} entries match"), "Narrow the filter (date range / merchant) and run it in batches."));
    }
    let total: i64 = rows.iter().map(|r| row_i64(r, "total_cents")).sum();
    let ids: Vec<String> = rows.iter().map(|r| row_str(r, "id")).collect();
    let sample: Vec<String> = rows.iter().take(8).map(describe).collect();
    // 先在回滚保存点里把整批真跑一遍：任何一笔不能改（关账期/单据支持）都在出卡前报错
    conn.in_savepoint("obb_bulk_preview", false, |db| {
        for id in &ids {
            let mut a = json!({ "tx_id": id });
            a[if kind == "revenue" || kind == "income" { "revenue_account" } else { "expense_account" }] = json!(to);
            amend_standalone_journal(db, &amend_input(book_id, id, &a)?, &ctx.device_id, &ctx.now_iso)?;
        }
        Ok(())
    })?;
    let summary = format!("把 {} 笔账（合计 ${}）改记到科目 {to}", ids.len(), money(total));
    stage_owner_action(conn, book_id, args, ctx, "bulk_recategorize", format!("批量改分类 · {summary}"), total,
        json!({ "tx_ids": ids, "to_account": to, "account_kind": kind }), &summary,
        json!({ "count": ids.len(), "totalCents": total, "toAccount": to, "sample": sample, "txIds": ids }))
}

pub fn manage_contact(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let name = req_str(args, "name")?.trim().to_string();
    if name.is_empty() { return Err(bad("name is required", "Pass the customer / vendor name.")); }
    let mut p = Map::new();
    for k in ["id", "name", "role", "email", "phone", "address", "region"] {
        if let Some(v) = opt_str(args, k) { p.insert(k.into(), json!(v)); }
    }
    if let Some(v) = opt_str(args, "tax_id") { p.insert("taxId".into(), json!(v)); }
    let exists = conn.query_json_rows("SELECT id FROM contacts WHERE book_id = ? AND lower(name) = ?", &[book_id.into(), name.to_lowercase().as_str().into()])?;
    if let (None, Some(e)) = (opt_str(args, "id"), exists.first()) {
        p.insert("id".into(), json!(row_str(e, "id"))); // 同名即更新，不制造重复联系人
    }
    let verb = if p.contains_key("id") { "更新" } else { "新建" };
    let summary = format!("{verb}联系人「{name}」");
    // 校验：在回滚保存点里真跑（邮箱格式、角色等）
    conn.in_savepoint("obb_contact_preview", false, |db| crate::book_admin::upsert_contact(db, book_id, &Value::Object(p.clone()), &ctx.device_id, &ctx.now_iso))?;
    stage_owner_action(conn, book_id, args, ctx, "manage_contact", summary.clone(), 0, Value::Object(p.clone()), &summary,
        json!({ "contact": Value::Object(p) }))
}

/// 老板批准后，以老板身份执行。返回值进入 resolve_proposal 的回执。
pub fn apply_confirmed(db: &DbConn, book_id: &str, payload: &Value, device_id: &str, now_iso: &str) -> Result<(String, String, Value), CoreError> {
    let tool = payload.get("tool").and_then(|v| v.as_str()).unwrap_or("");
    let a = payload.get("args").cloned().unwrap_or_else(|| json!({}));
    let ctx = ToolContext { caller: CallerOrigin::InAppOwner { actor_id: "owner(confirmed)".into() }, now_iso: now_iso.into(), device_id: device_id.into(), catalog: vec![] };
    let tx_id = opt_str(&a, "tx_id").unwrap_or("").to_string();
    match tool {
        "void_entry" => Ok(("transaction".into(), tx_id.clone(), crate::duplicate_expenses::void_standalone_transaction(db, book_id, &tx_id, device_id, now_iso)?)),
        "restore_entry" => Ok(("transaction".into(), tx_id.clone(), crate::duplicate_expenses::restore_voided_transactions(db, book_id, &[tx_id], device_id, now_iso)?)),
        "amend_entry" => {
            let mut r = amend_standalone_journal(db, &amend_input(book_id, &tx_id, &a)?, &ctx.device_id, &ctx.now_iso)?;
            let revert = amend_revert_args(&tx_id, &a, r.get("previous").unwrap_or(&Value::Null));
            if let Some(o) = r.as_object_mut() { o.insert("revert".into(), revert); }
            Ok(("transaction".into(), tx_id, r))
        }
        "bulk_recategorize" => {
            let to = a.get("to_account").and_then(|v| v.as_str()).unwrap_or("");
            let rev = matches!(a.get("account_kind").and_then(|v| v.as_str()), Some("revenue") | Some("income"));
            let ids: Vec<String> = a.get("tx_ids").and_then(|v| v.as_array()).map(|x| x.iter().filter_map(|i| i.as_str().map(String::from)).collect()).unwrap_or_default();
            db.in_transaction(|d| {
                for id in &ids {
                    let mut one = json!({ "tx_id": id });
                    one[if rev { "revenue_account" } else { "expense_account" }] = json!(to);
                    amend_standalone_journal(d, &amend_input(book_id, id, &one)?, &ctx.device_id, &ctx.now_iso)?;
                }
                Ok(())
            })?;
            Ok(("transaction_batch".into(), format!("recategorize:{to}"), json!({ "changed": ids.len(), "toAccount": to, "txIds": ids })))
        }
        "manage_contact" => {
            let c = crate::book_admin::upsert_contact(db, book_id, &a, device_id, now_iso)?;
            let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            Ok(("contact".into(), id, c))
        }
        other => match crate::tools::lifecycle::apply_confirmed(db, book_id, other, &a, device_id, now_iso)? {
            Some(r) => Ok(r),
            None => match crate::tools::outbound::apply_confirmed(db, book_id, other, &a, device_id, now_iso)? {
                Some(r) => Ok(r),
                None => match crate::tools::crossbook::apply_confirmed(db, book_id, other, &a, device_id, now_iso)? {
                    Some(r) => Ok(r),
                    None => Err(CoreError::invalid_input(format!("'{other}' is not a correction tool"))),
                },
            },
        },
    }
}

pub fn get_period_checklist(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let end = match opt_str(args, "period_end") {
        Some(d) => d.to_string(),
        None => {
            // 默认：上个月最后一天
            let today = ctx.today();
            let (y, m, _) = crate::tools::common::parse_ymd(&today).unwrap_or((2000, 1, 1));
            let (py, pm) = if m == 1 { (y - 1, 12) } else { (y, m - 1) };
            format!("{py:04}-{pm:02}-{:02}", crate::tools::common::days_in_month(py, pm))
        }
    };
    let c = crate::period_close::evaluate_month_end_checklist(conn, book_id, &end)?;
    let summary = if c.ready_to_close { format!("截至 {end} 可以关账。") } else if !c.hard_gate_passed { format!("截至 {end} 还不能关账：有硬性条件没满足。") } else { format!("截至 {end} 有 {} 条提醒待看，仍可强制关账。", c.warning_count) };
    Ok(json!({ "ok": true, "summary": summary, "checklist": c }))
}
