//! 用途：对外发送与单据/流水批量类意图工具——发票发送、会计链接、会计包（永远先出确认卡，批准后只入「发送队列」）、改已发出的发票、导入银行流水（D-321）。
//! Every outward-facing action (invoice email, accountant link, accountant pack) is a confirmation card first (never auto-sent); an approved card only
//! queues a row in `jm_outbox` (add-only table) for the app / cloud to deliver. Amending an issued invoice and importing a statement are single plan cards.

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use crate::tools::common::{money, opt_f64, opt_str, parse_amount_cents, parse_ymd, req_str, row_str, ToolContext};
use crate::tools::correct::stage_owner_action;
use serde_json::{json, Value};

pub const OUTBOUND_TOOLS: [&str; 3] = ["deliver_document", "create_cpa_link", "export_cpa_pack"];

fn bad(msg: impl Into<String>, hint: impl Into<String>, tool: Option<&str>) -> CoreError {
    CoreError::with_recovery("INVALID_INPUT", msg, hint, tool)
}

fn email_ok(e: &str) -> bool {
    e.contains('@') && !e.contains(' ') && e.len() <= 200 && e.rsplit('@').next().map_or(false, |d| d.contains('.'))
}

fn stage_outbound(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext, tool: &'static str, title: String, payload_args: Value, summary: &str, preview: Value) -> Result<Value, CoreError> {
    // 对外发送永远出卡：没有免确认路径，批准前什么都不发
    let mut out = stage_owner_action(conn, book_id, args, ctx, tool, title, 0, payload_args, summary, preview)?;
    if let Some(o) = out.as_object_mut() { o.insert("externalSend".into(), json!(true)); }
    Ok(out)
}

pub fn deliver_document(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let doc_id = req_str(args, "doc_id")?;
    let doc = crate::module_docs::get_module_doc(conn, book_id, doc_id)?.ok_or_else(|| CoreError::with_recovery("DOCUMENT_NOT_FOUND", format!("document '{doc_id}' not found"), "Find it with query_ledger (scope=documents).", Some("query_ledger")))?;
    if matches!(doc.status.as_str(), "draft" | "void" | "archived") {
        return Err(CoreError::with_recovery("DOCUMENT_NOT_SENDABLE", format!("document {} is '{}' and cannot be sent", doc.doc_number, doc.status), "Issue it first with propose_document_transition (action=issue); voided or archived documents are never sent.", Some("propose_document_transition")));
    }
    let to = match opt_str(args, "to_email") {
        Some(e) => e.trim().to_string(),
        None => {
            let from_payload = doc.payload.get("customerEmail").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if !from_payload.is_empty() { from_payload } else {
                let cid = doc.contact_id.clone().unwrap_or_default();
                conn.query_string("SELECT email FROM contacts WHERE id = ? AND book_id = ?", &[cid.as_str().into(), book_id.into()])?.unwrap_or_default()
            }
        }
    };
    if !email_ok(&to) {
        return Err(bad("no valid recipient email for this document", "Ask the owner for the customer's email and pass to_email (or save it with manage_contact).", Some("manage_contact")));
    }
    let message = opt_str(args, "message").unwrap_or("").chars().take(1000).collect::<String>();
    let summary = format!("把 {} {} 发给 {to}（对外发送，确认后才会发出）", doc.doc_type, doc.doc_number);
    stage_outbound(conn, book_id, args, ctx, "deliver_document", format!("发送 · {} → {to}", doc.doc_number), json!({ "doc_id": doc_id, "doc_number": doc.doc_number, "to_email": to, "message": message, "channel": "email" }), &summary,
        json!({ "document": doc.doc_number, "to": to, "totalCents": doc.total_cents, "message": message }))
}

pub fn create_cpa_link(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let name = opt_str(args, "accountant_name").unwrap_or("").chars().take(80).collect::<String>();
    let email = opt_str(args, "email").unwrap_or("").trim().to_string();
    if !email.is_empty() && !email_ok(&email) { return Err(bad("email looks invalid", "Use name@example.com or leave it empty to just create the link.", None)); }
    let days = opt_f64(args, "expires_days").map(|d| d as i64).unwrap_or(30).clamp(1, 90);
    let summary = format!("生成只读会计查看链接（{days} 天有效{}{}）", if name.is_empty() { String::new() } else { format!("，给 {name}") }, if email.is_empty() { String::new() } else { format!("，发到 {email}") });
    stage_outbound(conn, book_id, args, ctx, "create_cpa_link", summary.clone(), json!({ "accountant_name": name, "email": email, "expires_days": days, "access": "read_only" }), &summary,
        json!({ "access": "read_only", "expiresDays": days, "email": email, "name": name }))
}

pub fn export_cpa_pack(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let year = args.get("year").and_then(|v| v.as_i64()).unwrap_or_else(|| parse_ymd(&ctx.today()).map(|t| if t.1 <= 3 { t.0 - 1 } else { t.0 }).unwrap_or(2026));
    let email = opt_str(args, "to_email").unwrap_or("").trim().to_string();
    if !email.is_empty() && !email_ok(&email) { return Err(bad("to_email looks invalid", "Use name@example.com.", None)); }
    let n = conn.query_i64("SELECT count(*) FROM transactions WHERE book_id = ? AND status = 'posted' AND substr(date,1,4) = ?", &[book_id.into(), year.to_string().as_str().into()])?.unwrap_or(0);
    let summary = format!("导出 {year} 年会计包（{n} 笔流水、报表、发票清单）{}", if email.is_empty() { "，只生成不发送".to_string() } else { format!("，发给 {email}") });
    stage_outbound(conn, book_id, args, ctx, "export_cpa_pack", summary.clone(), json!({ "year": year, "to_email": email }), &summary, json!({ "year": year, "transactions": n, "to": email }))
}

pub(crate) const STATUS_ZH: [(&str, &str); 5] = [
    ("queued", "已批准，待老板在手机上点「交给系统分享」"),
    ("handed_off", "已交给系统分享，待老板亲手点发送（是否真发出以老板操作为准）"),
    ("sent", "已发出"),
    ("failed", "没能交出去"),
    ("cancelled", "老板取消了，没有发出"),
];

pub(crate) fn status_text(status: &str) -> &'static str {
    STATUS_ZH.iter().find(|(k, _)| *k == status).map(|(_, v)| *v).unwrap_or("")
}

pub fn list_deliveries(conn: &DbConn, book_id: &str, args: &Value, _ctx: &ToolContext) -> Result<Value, CoreError> {
    let status = opt_str(args, "status").unwrap_or("all");
    let mut sql = String::from("SELECT id, channel, target, status, payload_json, result_json, created_at, updated_at FROM jm_outbox WHERE book_id = ?");
    let mut params: Vec<crate::sqlite::SqlParam> = vec![book_id.into()];
    if status != "all" { sql.push_str(" AND status = ?"); params.push(status.into()); }
    sql.push_str(" ORDER BY created_at DESC LIMIT 50");
    let rows = conn.query_json_rows(&sql, &params)?;
    let items: Vec<Value> = rows.iter().map(|r| {
        let st = row_str(r, "status");
        let zh = STATUS_ZH.iter().find(|(k, _)| *k == st).map(|(_, v)| *v).unwrap_or("");
        json!({ "id": row_str(r, "id"), "channel": row_str(r, "channel"), "target": row_str(r, "target"), "status": st, "statusText": zh,
            "payload": serde_json::from_str::<Value>(&row_str(r, "payload_json")).unwrap_or(json!({})),
            "result": serde_json::from_str::<Value>(&row_str(r, "result_json")).unwrap_or(json!({})),
            "createdAt": row_str(r, "created_at"), "updatedAt": row_str(r, "updated_at") })
    }).collect();
    Ok(json!({ "ok": true, "count": items.len(), "deliveries": items,
        "summary": format!("{} 条发送记录。批准只是排队；「已交给系统分享」不等于已发出，不要对老板说已发给客户。只有 status=sent（云端邮件服务商已接受）才可以说已发出。", items.len()) }))
}

/// 老板在 App 内记录「这条发送怎么处理了」：已交给系统分享 / 取消 / 没交成。外部 AI 看不到、调不了（OWNER_ONLY_TOOLS）。
pub fn mark_delivery(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let id = req_str(args, "delivery_id")?;
    let status = req_str(args, "status")?;
    if !matches!(status, "handed_off" | "cancelled" | "failed" | "queued" | "sent") {
        return Err(bad(format!("status '{status}' is not allowed"), "Use handed_off, cancelled, failed, queued (retry) or sent (cloud email accepted by provider).", None));
    }
    // sent 只认云端邮件通道的服务商证据：method=email_cloud 且 note 带服务商/记录 id。
    // 系统分享/邮件草稿仍只能记 handed_off，绝不冒充已发出。
    if status == "sent" {
        let method0 = opt_str(args, "method").unwrap_or("");
        let note0 = opt_str(args, "note").unwrap_or("");
        if method0 != "email_cloud" || note0.trim().is_empty() {
            return Err(bad("sent requires cloud email evidence", "Pass method=email_cloud and note with the provider/delivery id; share-sheet handoffs must stay handed_off.", None));
        }
    }
    let cur = conn.query_string("SELECT status FROM jm_outbox WHERE id = ? AND book_id = ?", &[id.into(), book_id.into()])?
        .ok_or_else(|| CoreError::with_recovery("DELIVERY_NOT_FOUND", format!("delivery '{id}' not found"), "List ids with list_deliveries.", Some("list_deliveries")))?;
    if cur == "sent" { return Err(bad("this delivery is already marked sent", "Nothing to change.", None)); }
    let method = opt_str(args, "method").unwrap_or("").chars().take(30).collect::<String>();
    let note = opt_str(args, "note").unwrap_or("").chars().take(200).collect::<String>();
    let now = ctx.now_iso.clone();
    let result = json!({ "method": method, "note": note, "at": now });
    conn.execute("UPDATE jm_outbox SET status = ?, result_json = ?, updated_at = ? WHERE id = ? AND book_id = ?",
        &[status.into(), result.to_string().as_str().into(), now.as_str().into(), id.into(), book_id.into()])?;
    let zh = STATUS_ZH.iter().find(|(k, _)| *k == status).map(|(_, v)| *v).unwrap_or("");
    Ok(json!({ "ok": true, "deliveryId": id, "status": status, "statusText": zh, "summary": zh }))
}

fn queue(db: &DbConn, book_id: &str, channel: &str, target: &str, payload: &Value, now: &str) -> Result<String, CoreError> {
    let id = format!("out_{}", &crate::taxpack::sha256_hex(format!("{book_id}|{channel}|{target}|{payload}|{now}").as_bytes())[..12]);
    db.execute("INSERT INTO jm_outbox (id, book_id, channel, target, payload_json, status, result_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'queued', '', ?, ?)",
        &[id.as_str().into(), book_id.into(), channel.into(), target.into(), payload.to_string().as_str().into(), now.into(), now.into()])?;
    Ok(id)
}

// ------------------------------------------------------------ amend invoice

pub fn amend_document(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let doc_id = req_str(args, "doc_id")?;
    let doc = crate::module_docs::get_module_doc(conn, book_id, doc_id)?.ok_or_else(|| CoreError::with_recovery("DOCUMENT_NOT_FOUND", format!("document '{doc_id}' not found"), "Find it with query_ledger (scope=documents).", Some("query_ledger")))?;
    if doc.doc_type != "invoice" { return Err(bad(format!("amend_document handles invoices; '{}' is a {}", doc.doc_number, doc.doc_type), "Use the document's own propose_* tool.", None)); }
    if matches!(doc.status.as_str(), "void" | "archived") { return Err(bad(format!("{} is {}", doc.doc_number, doc.status), "Voided invoices cannot be amended; create a new one.", None)); }
    if doc.paid_cents > 0 { return Err(CoreError::with_recovery("DOCUMENT_HAS_PAYMENTS", format!("{} already has payments recorded", doc.doc_number), "Amending a part-paid invoice would break the payment match; ask the owner whether to issue a credit/new invoice instead.", None)); }
    let p = &doc.payload;
    let lines: Vec<Value> = match args.get("lines").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        Some(l) => l.clone(),
        None => p.get("lines").and_then(|v| v.as_array()).cloned().unwrap_or_default().iter().map(|l| json!({
            "description": l.get("description").cloned().unwrap_or(json!("")), "quantity": l.get("quantity").cloned().unwrap_or(json!(1)),
            "unit_price": money(l.get("unitPriceCents").and_then(|v| v.as_i64()).unwrap_or(0)), "tax_rate": l.get("taxRate").cloned().unwrap_or(json!(0.0)) })).collect(),
    };
    if args.get("lines").is_none() && args.get("terms_days").is_none() && opt_str(args, "notes").is_none() && opt_str(args, "customer").is_none() {
        return Err(bad("nothing to change", "Pass lines (the full corrected list), terms_days, notes or customer.", None));
    }
    let mut inv = json!({
        "invoice_id": doc.id, "customer": opt_str(args, "customer").map(String::from).or_else(|| p.get("customerName").and_then(|v| v.as_str()).map(String::from)).unwrap_or_default(),
        "lines": lines, "date": doc.doc_date, "prices_include_tax": p.get("pricesIncludeTax").cloned().unwrap_or(json!(false)),
        "terms_days": args.get("terms_days").cloned().or_else(|| p.get("termsDays").cloned()).unwrap_or(json!(30)),
        "notes": opt_str(args, "notes").map(String::from).or_else(|| p.get("notes").and_then(|v| v.as_str()).map(String::from)).unwrap_or_default(),
    });
    if let Some(e) = p.get("customerEmail").and_then(|v| v.as_str()) { inv["customer_email"] = json!(e); }
    let key = req_str(args, "idempotency_key")?;
    if doc.status == "draft" {
        let mut a = inv; a["idempotency_key"] = json!(key); a["reason"] = args.get("reason").cloned().unwrap_or(json!("amend draft invoice"));
        if let Some(d) = args.get("dry_run") { a["dry_run"] = d.clone(); }
        return crate::tools::capsule_tools::propose_invoice(conn, book_id, &a, ctx);
    }
    let was_sent = doc.status == "sent";
    let mut steps = vec![
        json!({ "tool": "propose_document_transition", "args": { "doc_id": doc.id, "action": "revert_to_draft" } }),
        json!({ "tool": "propose_invoice", "args": inv }),
        json!({ "tool": "propose_document_transition", "args": { "doc_id": doc.id, "action": "issue" } }),
    ];
    if was_sent { steps.push(json!({ "tool": "propose_document_transition", "args": { "doc_id": doc.id, "action": "send" } })); }
    let summary = format!("修改已发出的发票 {}：退回草稿 → 改内容 → 重新{}（一张卡，整套回滚）", doc.doc_number, if was_sent { "发出并标记已发送" } else { "发出" });
    let mut plan_args = args.clone();
    if let Some(o) = plan_args.as_object_mut() { o.insert("title".into(), json!(format!("修改发票 {}", doc.doc_number))); }
    crate::tools::plan::stage_steps(conn, book_id, &plan_args, ctx, &steps, 4, 3, Some(summary), None)
}

// ------------------------------------------------------------- import rows

pub fn import_bank_statement(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let rows = args.get("rows").and_then(|v| v.as_array()).ok_or_else(|| bad("rows is required", "Parse the statement into rows [{date, description, amount}] (deposit +, payment -). If you only have a CSV file, ask the owner to attach it in the app.", None))?;
    if rows.is_empty() || rows.len() > 100 { return Err(bad(format!("rows must have 1 to 100 entries (got {})", rows.len()), "Import in batches of up to 100 lines.", None)); }
    let (mut steps, mut skipped, mut out_n, mut in_n) = (Vec::new(), Vec::new(), 0, 0);
    let (mut out_total, mut in_total) = (0i64, 0i64);
    for (i, r) in rows.iter().enumerate() {
        let date = r.get("date").and_then(|v| v.as_str()).unwrap_or("");
        if parse_ymd(date).is_none() { return Err(bad(format!("row {}: date '{date}' is not YYYY-MM-DD", i + 1), "Normalise dates before importing.", None)); }
        let desc = r.get("description").and_then(|v| v.as_str()).unwrap_or("").chars().take(80).collect::<String>();
        let cents = parse_amount_cents(r.get("amount").unwrap_or(&Value::Null), &format!("rows[{i}].amount"))?;
        if cents == 0 { return Err(bad(format!("row {}: amount is 0", i + 1), "Drop zero lines.", None)); }
        let dup = conn.query_i64("SELECT count(*) FROM transactions WHERE book_id = ? AND status = 'posted' AND date = ? AND total_cents = ?", &[book_id.into(), date.into(), cents.abs().into()])?.unwrap_or(0);
        if dup > 0 { skipped.push(json!({ "row": i + 1, "date": date, "amountCents": cents, "description": desc, "reason": "an entry with the same date and amount already exists" })); continue; }
        if cents < 0 {
            out_n += 1; out_total += -cents;
            steps.push(json!({ "tool": "propose_expense", "args": { "amount": money(-cents), "merchant": desc, "date": date, "memo": desc } }));
        } else {
            in_n += 1; in_total += cents;
            let open = conn.query_json_rows("SELECT id FROM jm_module_docs WHERE book_id = ? AND doc_type='invoice' AND status IN ('issued','sent','partial') AND total_cents - paid_cents = ?", &[book_id.into(), cents.into()])?;
            let mut a = json!({ "amount": money(cents), "memo": desc, "date": date });
            if open.len() == 1 { a["invoice_id"] = json!(row_str(&open[0], "id")); } else { a["treat_as_new_income"] = json!(true); }
            steps.push(json!({ "tool": "propose_income_or_payment", "args": a }));
        }
    }
    if steps.is_empty() { return Ok(json!({ "ok": true, "imported": 0, "skipped": skipped, "summary": "这些流水账上都已经有了，没有可导入的。" })); }
    let summary = format!("导入银行流水：{} 笔（支出 {out_n} 笔 ${}，收入 {in_n} 笔 ${}），跳过 {} 笔已存在的", steps.len(), money(out_total), money(in_total), skipped.len());
    let mut plan_args = args.clone();
    if let Some(o) = plan_args.as_object_mut() { o.remove("rows"); o.insert("title".into(), json!("导入银行流水")); }
    let meta = json!({ "skippedDuplicates": skipped, "importCount": steps.len() });
    let res = crate::tools::plan::stage_steps(conn, book_id, &plan_args, ctx, &steps, 100, 1, Some(summary), Some(meta))?;
    Ok(res)
}

pub fn apply_confirmed(db: &DbConn, book_id: &str, tool: &str, a: &Value, _device_id: &str, now_iso: &str) -> Result<Option<(String, String, Value)>, CoreError> {
    Ok(Some(match tool {
        "deliver_document" => {
            let to = a["to_email"].as_str().unwrap_or("");
            let id = queue(db, book_id, "email_document", to, a, now_iso)?;
            ("delivery".into(), id.clone(), json!({ "deliveryId": id, "status": "queued", "channel": "email_document", "to": to, "note": "Approved and queued. Nothing is sent by the app: the owner finishes it on the phone (share sheet or email draft) and taps send himself. Do not tell the owner it was sent; check list_deliveries." }))
        }
        "create_cpa_link" => {
            let target = a["email"].as_str().unwrap_or("");
            let id = queue(db, book_id, "cpa_link", target, a, now_iso)?;
            ("delivery".into(), id.clone(), json!({ "deliveryId": id, "status": "queued", "channel": "cpa_link", "note": "Approved and queued. The owner creates the read-only link on the phone and sends it himself; do not say it was sent." }))
        }
        "export_cpa_pack" => {
            let target = a["to_email"].as_str().unwrap_or("");
            let id = queue(db, book_id, "cpa_pack", target, a, now_iso)?;
            ("delivery".into(), id.clone(), json!({ "deliveryId": id, "status": "queued", "channel": "cpa_pack", "year": a["year"], "note": "Approved and queued. The pack is built on the phone and the owner sends it himself; do not say it was sent." }))
        }
        _ => return Ok(None),
    }))
}
