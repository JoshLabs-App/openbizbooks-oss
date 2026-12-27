//! 用途：账本生命周期类意图工具——提醒（create_reminder / list_reminders）、账本（manage_book）、关账（close_period）、合并重复（merge_duplicates）、附小票（attach_receipt）、目标（set_goal）：写类一律先预演出确认卡（D-320）。

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use crate::tools::common::{money, opt_bool, opt_str, parse_amount_cents, parse_ymd, req_str, row_i64, row_str, ToolContext};
use crate::tools::correct::stage_owner_action;
use serde_json::{json, Value};

pub const LIFECYCLE_TOOLS: [&str; 6] = ["create_reminder", "manage_book", "close_period", "merge_duplicates", "attach_receipt", "set_goal"];

fn bad(msg: impl Into<String>, hint: impl Into<String>) -> CoreError {
    CoreError::with_recovery("INVALID_INPUT", msg, hint, None)
}

fn valid_date(args: &Value, key: &str) -> Result<String, CoreError> {
    let d = req_str(args, key)?.trim().to_string();
    if parse_ymd(&d).is_none() {
        return Err(CoreError::with_recovery("INVALID_DATE", format!("'{key}' must be YYYY-MM-DD, got '{d}'"), "Resolve relative dates (\"next Friday\") to an absolute date first.", None));
    }
    Ok(d)
}

// ---------------------------------------------------------------- reminders

pub fn create_reminder(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let action = opt_str(args, "action").unwrap_or("create");
    match action {
        "create" => {
            let title = req_str(args, "title")?.trim().chars().take(120).collect::<String>();
            if title.is_empty() { return Err(bad("title is required", "Say what to be reminded about.")); }
            let due = valid_date(args, "due_date")?;
            let note = opt_str(args, "note").unwrap_or("").chars().take(300).collect::<String>();
            let rel = opt_str(args, "related_ref").unwrap_or("").chars().take(120).collect::<String>();
            let summary = format!("{due} 提醒：{title}");
            stage_owner_action(conn, book_id, args, ctx, "create_reminder", format!("提醒 · {summary}"), 0,
                json!({ "action": "create", "title": title, "due_date": due, "note": note, "related_ref": rel }), &summary,
                json!({ "dueDate": due, "title": title, "relatedRef": rel }))
        }
        "done" | "dismiss" => {
            let id = req_str(args, "reminder_id")?;
            let r = conn.query_json_rows("SELECT title, status FROM jm_reminders WHERE id = ? AND book_id = ?", &[id.into(), book_id.into()])?;
            let Some(row) = r.first() else {
                return Err(CoreError::with_recovery("REMINDER_NOT_FOUND", format!("reminder '{id}' not found"), "List ids with list_reminders.", Some("list_reminders")));
            };
            if row_str(row, "status") != "open" { return Err(bad("reminder is already closed", "Nothing to do.")); }
            let summary = format!("{}提醒：{}", if action == "done" { "完成" } else { "取消" }, row_str(row, "title"));
            stage_owner_action(conn, book_id, args, ctx, "create_reminder", summary.clone(), 0,
                json!({ "action": action, "reminder_id": id }), &summary, json!({ "reminderId": id, "action": action }))
        }
        other => Err(bad(format!("unknown action '{other}'"), "Use create, done or dismiss.")),
    }
}

pub fn list_reminders(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let status = opt_str(args, "status").unwrap_or("open");
    let mut sql = String::from("SELECT id, title, due_date, note, related_ref, status FROM jm_reminders WHERE book_id = ?");
    let mut params: Vec<crate::sqlite::SqlParam> = vec![book_id.into()];
    if status != "all" { sql.push_str(" AND status = ?"); params.push(status.into()); }
    if let Some(d) = opt_str(args, "due_on_or_before") { sql.push_str(" AND due_date <= ?"); params.push(d.into()); }
    sql.push_str(" ORDER BY due_date ASC, created_at ASC LIMIT 100");
    let rows = conn.query_json_rows(&sql, &params)?;
    let today = ctx.today();
    let items: Vec<Value> = rows.iter().map(|r| json!({
        "id": row_str(r, "id"), "title": row_str(r, "title"), "dueDate": row_str(r, "due_date"), "note": row_str(r, "note"),
        "relatedRef": row_str(r, "related_ref"), "status": row_str(r, "status"), "overdue": row_str(r, "status") == "open" && row_str(r, "due_date") < today,
    })).collect();
    Ok(json!({ "ok": true, "count": items.len(), "reminders": items, "summary": format!("{} 条{}提醒", items.len(), if status == "all" { "" } else { "未完成的" }) }))
}

/// 清单用：到期（含逾期）的提醒数。
pub fn due_reminder_count(conn: &DbConn, book_id: &str, today: &str) -> i64 {
    conn.query_i64("SELECT count(*) FROM jm_reminders WHERE book_id = ? AND status = 'open' AND due_date <= ?", &[book_id.into(), today.into()]).ok().flatten().unwrap_or(0)
}

// --------------------------------------------------------------------- books

fn book_rows(conn: &DbConn) -> Result<Vec<serde_json::Map<String, Value>>, CoreError> {
    conn.query_json_rows("SELECT id, name, country, region, currency FROM books ORDER BY name", &[])
}

pub fn manage_book(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let action = opt_str(args, "action").unwrap_or("list");
    let rows = book_rows(conn)?;
    let items: Vec<Value> = rows.iter().map(|r| json!({ "id": row_str(r, "id"), "name": row_str(r, "name"), "country": row_str(r, "country"), "region": row_str(r, "region"), "currency": row_str(r, "currency"), "current": row_str(r, "id") == book_id })).collect();
    match action {
        "list" => Ok(json!({ "ok": true, "books": items, "summary": format!("共 {} 本账本，当前是「{}」", items.len(), rows.iter().find(|r| row_str(r, "id") == book_id).map(|r| row_str(r, "name")).unwrap_or_default()) })),
        "switch" => {
            let want = opt_str(args, "book_id").or_else(|| opt_str(args, "name")).ok_or_else(|| bad("book_id or name is required", "List books first with action=list."))?.to_lowercase();
            let hit: Vec<&Value> = items.iter().filter(|b| b["id"].as_str().map(|s| s.to_lowercase()) == Some(want.clone()) || b["name"].as_str().map(|s| s.to_lowercase().contains(&want)).unwrap_or(false)).collect();
            match hit.len() {
                1 => Ok(json!({ "ok": true, "switchTo": hit[0], "summary": format!("切换到「{}」：这一步只是换一本账看，不改任何账；接下来的记账会写进那一本。", hit[0]["name"].as_str().unwrap_or("")), "note": "The app switches the active book; this call changes no ledger data. Repeat your next call against that book." })),
                0 => Err(CoreError::with_recovery("BOOK_NOT_FOUND", format!("no book matches '{want}'"), "Call manage_book with action=list.", Some("manage_book"))),
                _ => Err(bad(format!("{} books match '{want}'", hit.len()), "Pass the exact book_id from action=list.")),
            }
        }
        "create" => {
            let name = req_str(args, "name")?.trim().chars().take(80).collect::<String>();
            if name.is_empty() { return Err(bad("name is required", "Give the new book a name.")); }
            if rows.iter().any(|r| row_str(r, "name").to_lowercase() == name.to_lowercase()) {
                return Err(bad(format!("a book named '{name}' already exists"), "Pick another name or switch to the existing book."));
            }
            let cur = crate::tools::common::book_profile(conn, book_id)?;
            let country = opt_str(args, "country").map(String::from).unwrap_or(cur.country.clone());
            let region = opt_str(args, "region").map(String::from).unwrap_or(cur.region.clone());
            let currency = opt_str(args, "currency").map(String::from).unwrap_or(cur.currency.clone());
            let key = req_str(args, "idempotency_key")?;
            let new_id = format!("bk_{}", &crate::taxpack::sha256_hex(format!("{book_id}|{key}").as_bytes())[..10]);
            let tax_registered = opt_bool(args, "tax_registered", false);
            let summary = format!("新建账本「{name}」（{country}-{region}，{currency}）");
            stage_owner_action(conn, book_id, args, ctx, "manage_book", summary.clone(), 0,
                json!({ "action": "create", "new_book_id": new_id, "name": name, "country": country, "region": region, "currency": currency, "tax_registered": tax_registered }),
                &summary, json!({ "newBookId": new_id, "name": name, "country": country, "region": region, "currency": currency }))
        }
        other => Err(bad(format!("unknown action '{other}'"), "Use list, switch or create.")),
    }
}

// -------------------------------------------------------------------- period

pub fn close_period(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let lock = valid_date(args, "lock_date")?;
    let today = ctx.today();
    if lock >= today {
        return Err(bad(format!("lock_date {lock} is not in the past (today is {today})"), "Only a finished period can be closed; use the last day of a past month or quarter."));
    }
    let force = opt_bool(args, "force", false);
    // 出卡前真跑一遍：硬门槛（待确认卡片、试算不平）和警告都在这里暴露；本卡自己不算「待确认」（见 D-320）
    let rehearsal = conn.in_savepoint("obb_close_preview", false, |db| crate::period_close::close_accounting_period(db, book_id, &lock, force, "owner(preview)", &ctx.device_id, &ctx.now_iso))?;
    let checklist = crate::period_close::evaluate_month_end_checklist(conn, book_id, &lock)?;
    let summary = format!("关账到 {lock}：之后不能再往这个日期及以前记账或改账{}", if force { "（含强制关账：忽略未处理的提醒）" } else { "" });
    stage_owner_action(conn, book_id, args, ctx, "close_period", summary.clone(), 0,
        json!({ "lock_date": lock, "force": force }), &summary,
        json!({ "lockDate": lock, "force": force, "warnings": checklist.warning_count, "checks": checklist.checks.iter().map(|c| json!({ "id": c.check_id, "passed": c.passed, "title": c.title })).collect::<Vec<_>>(), "rehearsal": serde_json::to_value(&rehearsal).unwrap_or_default() }))
}

// ---------------------------------------------------------------- duplicates

fn duplicate_groups(conn: &DbConn, book_id: &str) -> Result<Vec<Value>, CoreError> {
    let rows = conn.query_json_rows(
        "SELECT date, total_cents, lower(memo) AS m, count(*) AS n, group_concat(id, '|') AS ids FROM transactions \
         WHERE book_id = ? AND status = 'posted' AND source_doc_id IS NULL AND entry_kind IN ('expense','income') \
         GROUP BY date, total_cents, lower(memo) HAVING count(*) > 1 ORDER BY date DESC LIMIT 20",
        &[book_id.into()],
    )?;
    Ok(rows.iter().map(|r| {
        json!({ "date": row_str(r, "date"), "totalCents": row_i64(r, "total_cents"), "total": money(row_i64(r, "total_cents")), "memo": row_str(r, "m"), "count": row_i64(r, "n"), "txIds": row_str(r, "ids").split('|').collect::<Vec<_>>() })
    }).collect())
}

pub fn merge_duplicates(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let Some(keep) = opt_str(args, "keep_tx_id") else {
        let groups = duplicate_groups(conn, book_id)?;
        return Ok(json!({ "ok": true, "groups": groups, "summary": format!("找到 {} 组疑似重复（同日期、同金额、同备注）", groups.len()), "next": "Pick one id per group as keep_tx_id and pass the rest as duplicate_tx_ids; the owner confirms before anything is voided." }));
    };
    let dups: Vec<String> = args.get("duplicate_tx_ids").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    if dups.is_empty() || dups.len() > 20 { return Err(bad("duplicate_tx_ids needs 1 to 20 ids", "List candidates first by calling merge_duplicates with no ids.")); }
    let get = |id: &str| conn.query_json_rows("SELECT id, date, total_cents, status, memo, source_doc_id FROM transactions WHERE id = ? AND book_id = ?", &[id.into(), book_id.into()]);
    let k = get(keep)?.into_iter().next().ok_or_else(|| CoreError::with_recovery("TRANSACTION_NOT_FOUND", format!("transaction '{keep}' not found"), "Find ids with query_ledger.", Some("query_ledger")))?;
    for id in &dups {
        if id == keep { return Err(bad("keep_tx_id cannot also be a duplicate", "Remove it from duplicate_tx_ids.")); }
        let d = get(id)?.into_iter().next().ok_or_else(|| CoreError::with_recovery("TRANSACTION_NOT_FOUND", format!("transaction '{id}' not found"), "Find ids with query_ledger.", Some("query_ledger")))?;
        if row_str(&d, "date") != row_str(&k, "date") || row_i64(&d, "total_cents") != row_i64(&k, "total_cents") {
            return Err(bad(format!("'{id}' differs from the entry to keep in date or amount, so it is not a duplicate"), "Only entries with the same date and amount can be merged; use void_entry for anything else."));
        }
        if row_str(&d, "status") != "posted" { return Err(bad(format!("'{id}' is not posted"), "Only posted entries can be merged away.")); }
        if !row_str(&d, "source_doc_id").is_empty() { return Err(CoreError::with_recovery("ISSUED_DOCUMENT_LOCKED", format!("'{id}' belongs to a document"), "Change the document instead (propose_document_transition).", Some("propose_document_transition"))); }
        crate::period_close::enforce_period_not_locked(conn, book_id, &row_str(&d, "date"))?;
    }
    let summary = format!("合并重复：保留 {} {} ${}，作废另外 {} 笔", row_str(&k, "date"), row_str(&k, "memo"), money(row_i64(&k, "total_cents")), dups.len());
    stage_owner_action(conn, book_id, args, ctx, "merge_duplicates", summary.clone(), row_i64(&k, "total_cents") * dups.len() as i64,
        json!({ "keep_tx_id": keep, "duplicate_tx_ids": dups }), &summary, json!({ "keep": keep, "void": dups }))
}

// ------------------------------------------------------------------ receipts

pub fn attach_receipt(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let tx_id = req_str(args, "tx_id")?;
    let file = req_str(args, "drive_file_id")?.trim().to_string();
    if file.is_empty() || file.chars().count() > 200 { return Err(bad("drive_file_id must be 1 to 200 characters", "Pass the receipt's file id from the app's receipt storage.")); }
    let r = conn.query_json_rows("SELECT date, memo, total_cents, drive_file_id, status FROM transactions WHERE id = ? AND book_id = ?", &[tx_id.into(), book_id.into()])?;
    let Some(row) = r.first() else {
        return Err(CoreError::with_recovery("TRANSACTION_NOT_FOUND", format!("transaction '{tx_id}' not found"), "Find the id with query_ledger.", Some("query_ledger")));
    };
    if row_str(row, "status") == "void" { return Err(bad("this entry is void", "Attach receipts to posted entries.")); }
    let had = row_str(row, "drive_file_id");
    let summary = format!("把小票附到 {} {} ${}{}", row_str(row, "date"), row_str(row, "memo"), money(row_i64(row, "total_cents")), if had.is_empty() { "" } else { "（替换原来的小票）" });
    stage_owner_action(conn, book_id, args, ctx, "attach_receipt", summary.clone(), row_i64(row, "total_cents"),
        json!({ "tx_id": tx_id, "drive_file_id": file }), &summary, json!({ "txId": tx_id, "before": had, "after": file }))
}

// --------------------------------------------------------------------- goals

pub fn set_goal(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let kind = opt_str(args, "kind").unwrap_or("annual_profit");
    let cents = parse_amount_cents(args.get("target_amount").unwrap_or(&Value::Null), "target_amount")?;
    if cents <= 0 { return Err(bad("target_amount must be positive", "Give the target in dollars, e.g. \"100000\".")); }
    let title = opt_str(args, "title").unwrap_or("").chars().take(60).collect::<String>();
    // 校验 kind：在回滚的保存点里真跑
    conn.in_savepoint("obb_goal_preview", false, |db| crate::adaptive_persona::upsert_owner_goal(db, book_id, &json!({ "kind": kind, "targetCents": cents, "title": title }), &ctx.device_id, &ctx.now_iso))?;
    let label = match kind { "annual_profit" => "全年利润", "monthly_revenue" => "每月收入", _ => "每月支出上限" };
    let summary = format!("设定目标：{label} ${}", money(cents));
    stage_owner_action(conn, book_id, args, ctx, "set_goal", summary.clone(), cents,
        json!({ "kind": kind, "target_cents": cents, "title": title }), &summary, json!({ "kind": kind, "targetCents": cents }))
}

// --------------------------------------------------------------------- apply

pub fn apply_confirmed(db: &DbConn, book_id: &str, tool: &str, a: &Value, device_id: &str, now_iso: &str) -> Result<Option<(String, String, Value)>, CoreError> {
    Ok(Some(match tool {
        "create_reminder" => match a.get("action").and_then(|v| v.as_str()).unwrap_or("create") {
            "create" => {
                let key = format!("{book_id}|{}|{}|{now_iso}", a["title"], a["due_date"]);
                let id = format!("rem_{}", &crate::taxpack::sha256_hex(key.as_bytes())[..12]);
                db.execute("INSERT INTO jm_reminders (id, book_id, title, due_date, note, related_ref, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'open', 'owner(confirmed)', ?, ?)",
                    &[id.as_str().into(), book_id.into(), a["title"].as_str().unwrap_or("").into(), a["due_date"].as_str().unwrap_or("").into(), a["note"].as_str().unwrap_or("").into(), a["related_ref"].as_str().unwrap_or("").into(), now_iso.into(), now_iso.into()])?;
                ("reminder".into(), id.clone(), json!({ "reminderId": id, "dueDate": a["due_date"], "title": a["title"] }))
            }
            act => {
                let id = a["reminder_id"].as_str().unwrap_or("");
                let st = if act == "done" { "done" } else { "dismissed" };
                db.execute("UPDATE jm_reminders SET status = ?, updated_at = ? WHERE id = ? AND book_id = ? AND status = 'open'", &[st.into(), now_iso.into(), id.into(), book_id.into()])?;
                ("reminder".into(), id.to_string(), json!({ "reminderId": id, "status": st }))
            }
        },
        "manage_book" => {
            let id = a["new_book_id"].as_str().unwrap_or("");
            crate::ledger_db::create_book_with_defaults(db, id, a["name"].as_str().unwrap_or(""), a["country"].as_str().unwrap_or("CA"), a["region"].as_str().unwrap_or("ON"), a["currency"].as_str().unwrap_or("CAD"), a["tax_registered"].as_bool().unwrap_or(false), 0, now_iso)?;
            ("book".into(), id.to_string(), json!({ "bookId": id, "name": a["name"], "switchTo": { "id": id, "name": a["name"] } }))
        }
        "close_period" => {
            let lock = a["lock_date"].as_str().unwrap_or("");
            let r = crate::period_close::close_accounting_period(db, book_id, lock, a["force"].as_bool().unwrap_or(false), "owner(confirmed)", device_id, now_iso)?;
            ("period".into(), lock.to_string(), serde_json::to_value(&r).unwrap_or_default())
        }
        "merge_duplicates" => {
            let ids: Vec<String> = a["duplicate_tx_ids"].as_array().map(|x| x.iter().filter_map(|i| i.as_str().map(String::from)).collect()).unwrap_or_default();
            db.in_transaction(|d| {
                for id in &ids { crate::duplicate_expenses::void_standalone_transaction(d, book_id, id, device_id, now_iso)?; }
                Ok(())
            })?;
            let keep = a["keep_tx_id"].as_str().unwrap_or("").to_string();
            ("transaction_batch".into(), keep.clone(), json!({ "kept": keep, "voided": ids }))
        }
        "attach_receipt" => {
            let tx = a["tx_id"].as_str().unwrap_or("");
            db.execute("UPDATE transactions SET drive_file_id = ?, updated_at = ? WHERE id = ? AND book_id = ?", &[a["drive_file_id"].as_str().unwrap_or("").into(), now_iso.into(), tx.into(), book_id.into()])?;
            crate::oplog_sync::record_entity_mutation(db, book_id, "transaction", tx, "upsert", device_id, now_iso)?;
            ("transaction".into(), tx.to_string(), json!({ "txId": tx, "driveFileId": a["drive_file_id"] }))
        }
        "set_goal" => {
            let g = crate::adaptive_persona::upsert_owner_goal(db, book_id, &json!({ "kind": a["kind"], "targetCents": a["target_cents"], "title": a["title"] }), device_id, now_iso)?;
            ("goal".into(), a["kind"].as_str().unwrap_or("").to_string(), g)
        }
        _ => return Ok(None),
    }))
}
