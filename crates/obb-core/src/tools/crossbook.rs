//! 用途：核销与跨账本（D-332）——①`settle_customer_payment`：一笔客户付款按「最老发票优先」分配，余额进预收款，内核算分配、卡上逐张写明；
//! ②`transfer_between_books`：老板在 App 内把钱在个人与公司账本之间挪，默认记「股东往来」（不记费用），两边账本各留一笔、可整笔撤销（`undo_book_transfer`）；
//! ③`propose_expense` 带 `book`：老板本人在 App 内往另一本账记一笔支出（先出确认卡，写进哪一本卡上写明）。
//! 外部 AI 令牌（ExternalMcp）一律不能跨账本写：`transfer_between_books` / `undo_book_transfer` 外部看不到、调不了；`propose_expense` 带别的账本直接拒绝。
//! 全部走既有的「老板确认卡」（`toggle_module` + `owner_action`），不改表结构；批准时在同一个事务里写完所有账本，失败整体回滚。

use crate::ai_proposals::{resolve_proposal as kernel_resolve, CallerOrigin, ProposalDecision};
use crate::errors::CoreError;
use crate::jm_catalog::resolve_payment_account_meta;
use crate::ledger_db::{post_journal_entry, JournalEntryInput, JournalLineInput};
use crate::module_docs::record_module_doc_payment;
use crate::sqlite::DbConn;
use crate::tools::common::{book_profile, date_arg, money, opt_str, req_amount_cents, req_str, row_str};
use crate::tools::correct::stage_owner_action_tier;
use crate::tools::propose::{candidate, customer_of, names_match, open_invoices, payment_account_code, LARGE_SETTLEMENT_CENTS};
use crate::tools::ToolContext;
use serde_json::{json, Value};

/// 客户预收款（还没开发票的钱）科目；账本里没有就在批准时建。
pub const PREPAY_CODE: &str = "2150";
/// 股东往来：付出方记应收，收到方记应付；账本里没有就在批准时建。
pub const SH_RECEIVABLE_CODE: &str = "1450";
pub const SH_PAYABLE_CODE: &str = "2450";

fn bad(msg: impl Into<String>, hint: impl Into<String>) -> CoreError {
    CoreError::with_recovery("INVALID_INPUT", msg, hint, None)
}

fn ensure_account(db: &DbConn, book_id: &str, code: &str, name: &str, kind: &str, sub_kind: &str, side: &str, now_iso: &str) -> Result<(), CoreError> {
    db.execute(
        r#"INSERT OR IGNORE INTO accounts
           (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
            deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
            is_system, archived, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, 0, 100, 0, 0, 0, 0, ?, ?)"#,
        &[format!("{book_id}:{code}").as_str().into(), book_id.into(), code.into(), name.into(), kind.into(), sub_kind.into(), side.into(), now_iso.into(), now_iso.into()],
    )?;
    Ok(())
}

fn owner_ctx(device_id: &str, now_iso: &str) -> ToolContext {
    ToolContext { caller: CallerOrigin::InAppOwner { actor_id: "owner(confirmed)".into() }, now_iso: now_iso.into(), device_id: device_id.into(), catalog: vec![] }
}

fn book_name(conn: &DbConn, book_id: &str) -> String {
    book_profile(conn, book_id).map(|b| b.name).unwrap_or_else(|_| book_id.to_string())
}

/// 按 id 或名字找账本（名字不区分大小写，允许「包含」；多本匹配就让老板指明）。
fn find_book(conn: &DbConn, want: &str, current: &str) -> Result<(String, String), CoreError> {
    let rows = conn.query_json_rows("SELECT id, name FROM books ORDER BY name", &[])?;
    let w = want.trim().to_lowercase();
    // 「第二个账本 / 另一个账本 / the other book」：只有两本时就是不是当前的那一本；多本就让老板指明
    const OTHER_WORDS: [&str; 10] = ["第二个", "第二本", "另一个", "另一本", "另外一个", "另一家", "别的", "其他", "other", "another"];
    if OTHER_WORDS.iter().any(|k| w.contains(k)) && !rows.iter().any(|r| row_str(r, "name").to_lowercase().contains(&w)) {
        let others: Vec<_> = rows.iter().filter(|r| row_str(r, "id") != current).collect();
        return match others.len() {
            1 => Ok((row_str(others[0], "id"), row_str(others[0], "name"))),
            0 => Err(CoreError::with_recovery("BOOK_NOT_FOUND", "there is only one book", "Create the second book first (manage_book action=create).", Some("manage_book"))),
            n => Err(bad(format!("{n} other books exist, '{want}' is ambiguous"), "Ask the owner which book; pass the exact name from manage_book action=list.")),
        };
    }
    let exact: Vec<_> = rows.iter().filter(|r| row_str(r, "id").to_lowercase() == w || row_str(r, "name").to_lowercase() == w).collect();
    let hits: Vec<_> = if exact.len() == 1 { exact } else { rows.iter().filter(|r| row_str(r, "name").to_lowercase().contains(&w)).collect() };
    match hits.len() {
        1 => Ok((row_str(hits[0], "id"), row_str(hits[0], "name"))),
        0 => Err(CoreError::with_recovery("BOOK_NOT_FOUND", format!("no book matches '{want}'"), "Call manage_book with action=list and ask the owner which book.", Some("manage_book"))),
        n => Err(bad(format!("{n} books match '{want}'"), "Ask the owner which book; pass the exact book_id from manage_book action=list.")),
    }
}

// ------------------------------------------------------------------ S063 核销

struct Allocation {
    doc_id: String,
    doc_number: String,
    doc_date: String,
    open_before: i64,
    apply: i64,
}

fn allocate_oldest_first(conn: &DbConn, book_id: &str, customer: &str, amount: i64) -> Result<(Vec<Allocation>, i64, Vec<Value>), CoreError> {
    let mut pool: Vec<_> = open_invoices(conn, book_id)?.into_iter().filter(|d| names_match(&customer_of(d), customer)).collect();
    pool.sort_by(|a, b| (a.doc_date.as_str(), a.doc_number.as_str()).cmp(&(b.doc_date.as_str(), b.doc_number.as_str())));
    let skipped: Vec<Value> = Vec::new();
    let mut left = amount;
    let mut out = Vec::new();
    for d in &pool {
        if left <= 0 { break; }
        let open = d.total_cents - d.paid_cents;
        let apply = open.min(left);
        out.push(Allocation { doc_id: d.id.clone(), doc_number: d.doc_number.clone(), doc_date: d.doc_date.clone(), open_before: open, apply });
        left -= apply;
    }
    Ok((out, left, skipped))
}

pub fn settle_customer_payment(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let customer = req_str(args, "customer")?.trim().to_string();
    let amount = req_amount_cents(args, "amount")?;
    if amount <= 0 {
        return Err(CoreError::with_recovery("INVALID_AMOUNT", "amount must be positive", "Ask the owner how much the customer paid.", None));
    }
    let date = date_arg(args, "date", ctx)?;
    let dep_raw = opt_str(args, "deposit_account").or_else(|| opt_str(args, "payment_account")).unwrap_or("1000");
    let deposit = payment_account_code(conn, book_id, dep_raw, "deposit", ctx, false)?;
    let (allocs, left, _) = allocate_oldest_first(conn, book_id, &customer, amount)?;
    if allocs.is_empty() {
        let known = conn.query_string("SELECT id FROM contacts WHERE book_id = ? AND lower(name) = lower(?) LIMIT 1", &[book_id.into(), customer.as_str().into()])?.is_some();
        if !known {
            return Err(CoreError::with_recovery(
                "CUSTOMER_HAS_NO_OPEN_INVOICE",
                format!("no open invoice and no contact named '{customer}'"),
                "Ask the owner to confirm the customer name; if the money is unrelated new income use propose_income_or_payment with treat_as_new_income.",
                Some("query_ledger")));
        }
    }
    let applied: i64 = allocs.iter().map(|a| a.apply).sum();
    let lines_zh: Vec<String> = allocs.iter().map(|a| format!("{} 核销 {}（原欠 {}）", a.doc_number, money(a.apply), money(a.open_before))).collect();
    let alloc_json: Vec<Value> = allocs.iter().map(|a| json!({
        "docId": a.doc_id, "docNumber": a.doc_number, "docDate": a.doc_date,
        "openBeforeCents": a.open_before, "applyCents": a.apply, "openAfterCents": a.open_before - a.apply,
        "open": money(a.open_before), "apply": money(a.apply), "openAfter": money(a.open_before - a.apply),
    })).collect();
    let mut explain = if lines_zh.is_empty() { "该客户没有未付发票".to_string() } else { format!("按开票日期从老到新依次核销：{}", lines_zh.join("；")) };
    if left > 0 { explain.push_str(&format!("；余额 {} 记入预收款（负债，等以后开发票再冲）", money(left))); }
    let title = format!("收款核销 {} · {}：{}{}", money(amount), customer,
        if allocs.is_empty() { "无未付发票".to_string() } else { allocs.iter().map(|a| format!("{} {}", a.doc_number, money(a.apply))).collect::<Vec<_>>().join("、") },
        if left > 0 { format!("；预收款 {}", money(left)) } else { String::new() });
    let tier = if amount >= LARGE_SETTLEMENT_CENTS { 2 } else { 1 };
    let key = req_str(args, "idempotency_key")?.to_string();
    stage_owner_action_tier(conn, book_id, args, ctx, "settle_customer_payment", title, amount,
        json!({ "key": key, "customer": customer, "amount_cents": amount, "date": date, "deposit_account": deposit,
                "allocations": allocs.iter().map(|a| json!({ "doc_id": a.doc_id, "apply_cents": a.apply })).collect::<Vec<_>>(),
                "prepayment_cents": left, "memo": opt_str(args, "memo").unwrap_or("") }),
        &explain,
        json!({ "kind": "settlement", "customer": customer, "paidCents": amount, "date": date, "depositAccount": deposit,
                "allocations": alloc_json, "appliedToInvoicesCents": applied, "prepaymentCents": left, "prepayment": money(left),
                "prepaymentAccount": PREPAY_CODE, "rule": "oldest invoice first; the remainder is a customer prepayment (liability)",
                "explain": explain, "openInvoices": open_invoices(conn, book_id)?.iter().filter(|d| names_match(&customer_of(d), &customer)).map(candidate).collect::<Vec<_>>() }),
        tier)
}

// ------------------------------------------------------------------ S097 挪账

fn transfer_ids(key: &str) -> (String, String) {
    let h = &crate::taxpack::sha256_hex(key.as_bytes())[..16];
    (format!("tx:xbook:{h}:out"), format!("tx:xbook:{h}:in"))
}

fn kind_text(kind: &str) -> (&'static str, &'static str, &'static str) {
    // (中文名, 付出方科目名, 收到方科目名)
    match kind {
        "owner_advance" => ("老板垫钱（老板个人的钱借给公司）", "Shareholder Current Account – Loan to Company (股东往来·应收公司)", "Shareholder Current Account – Due to Owner (股东往来·应付老板)"),
        _ => ("公司借给老板（公司的钱借给老板个人）", "Shareholder Current Account – Due from Owner (股东往来·应收老板)", "Shareholder Current Account – Loan from Company (股东往来·应付公司)"),
    }
}

pub fn transfer_between_books(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    if ctx.is_external() {
        return Err(forbidden_external());
    }
    let (to_id, to_name) = find_book(conn, req_str(args, "to_book")?, book_id)?;
    if let Some(fb) = opt_str(args, "from_book").filter(|b| !b.trim().is_empty()) {
        let (fid, fname) = find_book(conn, fb, book_id)?;
        if fid != book_id {
            return Err(CoreError::with_recovery("BOOK_MISMATCH", format!("the money would leave '{fname}', but the current book is '{}'", book_name(conn, book_id)), "Switch to the paying book first (manage_book action=switch), then repeat this call there.", Some("manage_book")));
        }
    }
    if to_id == book_id {
        return Err(bad("to_book is the current book", "Pick the other book (manage_book action=list)."));
    }
    let kind = req_str(args, "kind")?;
    if !matches!(kind, "owner_advance" | "company_loan") {
        return Err(bad(format!("unknown kind '{kind}'"), "Use owner_advance (老板垫钱: owner's own money to the company) or company_loan (公司借给老板). Ask the owner if unclear."));
    }
    let from = book_profile(conn, book_id)?;
    let to = book_profile(conn, &to_id)?;
    if from.currency != to.currency {
        return Err(bad(format!("currencies differ ({} vs {})", from.currency, to.currency), "Cross-book transfers need the same currency; ask the owner to record it by hand."));
    }
    // 金额：直接给，或取自一笔已有分录（只读它的金额与日期，原分录不动）
    let (amount, src_date, src_ref) = if let Some(tx) = opt_str(args, "source_tx_id") {
        // "last" = 当前账本最近一笔已入账的普通分录（「把这笔挪过去」）；挪账分录自己不算
        let last_id;
        let tx = if tx.eq_ignore_ascii_case("last") {
            last_id = conn.query_string("SELECT id FROM transactions WHERE book_id = ? AND status = 'posted' AND id NOT LIKE 'tx:xbook:%' ORDER BY date DESC, created_at DESC, id DESC LIMIT 1", &[book_id.into()])?
                .ok_or_else(|| CoreError::with_recovery("TRANSACTION_NOT_FOUND", "this book has no entry yet", "Ask the owner for the amount.", Some("query_ledger")))?;
            last_id.as_str()
        } else { tx };
        let r = conn.query_json_rows("SELECT total_cents, date, memo FROM transactions WHERE id = ? AND book_id = ?", &[tx.into(), book_id.into()])?;
        let r = r.first().ok_or_else(|| CoreError::with_recovery("TRANSACTION_NOT_FOUND", format!("entry '{tx}' not found in this book"), "Find it with query_ledger.", Some("query_ledger")))?;
        (r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0), Some(row_str(r, "date")), Some(format!("{tx} {}", row_str(r, "memo"))))
    } else {
        (req_amount_cents(args, "amount")?, None, None)
    };
    if amount <= 0 {
        return Err(CoreError::with_recovery("INVALID_AMOUNT", "amount must be positive", "Ask the owner for the amount.", None));
    }
    let date = match (opt_str(args, "date"), &src_date) {
        (Some(_), _) => date_arg(args, "date", ctx)?,
        (None, Some(d)) => d.clone(),
        _ => date_arg(args, "date", ctx)?,
    };
    let pay_raw = opt_str(args, "payment_account").unwrap_or("1000");
    let to_pay_raw = opt_str(args, "to_payment_account").unwrap_or("1000");
    let out_acc = payment_account_code(conn, book_id, pay_raw, "payment", ctx, false)?;
    let in_acc = payment_account_code(conn, &to_id, to_pay_raw, "deposit", ctx, false)?;
    let (kind_zh, recv_name, pay_name) = kind_text(kind);
    let key = req_str(args, "idempotency_key")?.to_string();
    let tier = if amount >= LARGE_SETTLEMENT_CENTS { 2 } else { 1 };
    let memo = opt_str(args, "memo").unwrap_or("").to_string();
    let title = format!("挪账 {}：「{}」→「{}」· {}，记股东往来、不记费用", money(amount), from.name, to_name, kind_zh);
    let explain = format!("这是{kind_zh}：记股东往来，不记费用。「{}」账本：借 {SH_RECEIVABLE_CODE} 股东往来（应收）{m}、贷 {out_acc} {m}；「{}」账本：借 {in_acc} {m}、贷 {SH_PAYABLE_CODE} 股东往来（应付）{m}。两边账本各留一笔，可整笔撤销。{}",
        from.name, to_name, if let Some(s) = &src_ref { format!("参考分录：{s}（原分录不动）") } else { String::new() }, m = money(amount));
    stage_owner_action_tier(conn, book_id, args, ctx, "transfer_between_books", title, amount,
        json!({ "key": key, "to_book": to_id, "kind": kind, "amount_cents": amount, "date": date, "payment_account": out_acc, "to_payment_account": in_acc, "memo": memo, "source_ref": src_ref }),
        &explain,
        json!({ "kind": "book_transfer", "treatment": "shareholder_current_account", "recordedAsExpense": false,
                "transferKind": kind, "transferKindZh": kind_zh, "amountCents": amount, "amount": money(amount), "date": date,
                "from": { "bookId": book_id, "bookName": from.name, "debit": format!("{SH_RECEIVABLE_CODE} {recv_name}"), "credit": format!("{out_acc}") },
                "to": { "bookId": to_id, "bookName": to_name, "debit": format!("{in_acc}"), "credit": format!("{SH_PAYABLE_CODE} {pay_name}") },
                "largeAmountExtraConfirm": tier == 2, "sourceEntry": src_ref, "explain": explain, "undo": "undo_book_transfer" }),
        tier)
}

pub fn undo_book_transfer(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    if ctx.is_external() {
        return Err(forbidden_external());
    }
    let key = req_str(args, "transfer_key")?.to_string();
    let (out_id, in_id) = transfer_ids(&key);
    let rows = conn.query_json_rows("SELECT id, book_id, status, total_cents FROM transactions WHERE id IN (?, ?)", &[out_id.as_str().into(), in_id.as_str().into()])?;
    if rows.len() != 2 {
        return Err(CoreError::with_recovery("TRANSFER_NOT_FOUND", format!("no completed transfer with key '{key}'"), "Use the transfer_key from the original approval receipt.", None));
    }
    if rows.iter().any(|r| row_str(r, "status") == "void") {
        return Err(bad("this transfer is already undone", "Nothing to do."));
    }
    if !rows.iter().any(|r| row_str(r, "book_id") == book_id) {
        return Err(bad("this transfer does not involve the current book", "Run the undo from one of the two books."));
    }
    let amount = rows[0].get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
    let names: Vec<String> = rows.iter().map(|r| book_name(conn, &row_str(r, "book_id"))).collect();
    let title = format!("撤销挪账 {}：{} ↔ {}", money(amount), names[0], names[1]);
    stage_owner_action_tier(conn, book_id, args, ctx, "undo_book_transfer", title.clone(), amount,
        json!({ "transfer_key": key }), &format!("{title}（两边账本各作废一笔，一起成功或一起不动）"),
        json!({ "kind": "undo_book_transfer", "transferKey": key, "entries": rows.iter().map(|r| json!({ "bookId": row_str(r, "book_id"), "txId": row_str(r, "id") })).collect::<Vec<_>>() }),
        if amount >= LARGE_SETTLEMENT_CENTS { 2 } else { 1 })
}

// ------------------------------------------------------------------ S094 往另一本账记支出

fn forbidden_external() -> CoreError {
    CoreError::with_recovery(
        "CROSS_BOOK_FORBIDDEN",
        "external AI tokens are bound to one book and cannot write into another book",
        "Tell the owner to do this inside the app; do not retry with another book.",
        None)
}

/// `propose_expense` 带 `book`（别的账本）时走这里；没带或就是当前账本返回 None，走原来的路径。
pub fn expense_in_other_book(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Option<Value>, CoreError> {
    let Some(want) = opt_str(args, "book").filter(|b| !b.trim().is_empty()) else { return Ok(None) };
    let (target_id, target_name) = find_book(conn, want, book_id)?;
    if target_id == book_id {
        return Ok(None);
    }
    if ctx.is_external() {
        return Err(forbidden_external());
    }
    // 在目标账本里「预演」一次：金额、科目、税、日期等有问题现在就报错；预演不写任何东西
    let mut inner = args.clone();
    if let Some(o) = inner.as_object_mut() { o.remove("book"); o.insert("dry_run".into(), json!(true)); }
    let preview = crate::tools::propose::propose_expense(conn, &target_id, &inner, ctx)?;
    let amount = preview.pointer("/card/totalCents").and_then(|v| v.as_i64()).unwrap_or(0);
    let merchant = opt_str(args, "merchant").unwrap_or_else(|| opt_str(args, "memo").unwrap_or(""));
    let title = format!("在「{target_name}」账本记一笔支出 {} · {merchant}（不是当前这本「{}」）", money(amount), book_name(conn, book_id));
    let mut store = args.clone();
    if let Some(o) = store.as_object_mut() { o.remove("book"); o.remove("dry_run"); }
    let key = req_str(args, "idempotency_key")?.to_string();
    let tier = if amount >= LARGE_SETTLEMENT_CENTS { 2 } else { 1 };
    Ok(Some(stage_owner_action_tier(conn, book_id, args, ctx, "propose_expense_in_book", title.clone(), amount,
        json!({ "key": key, "target_book": target_id, "expense": store }), &title,
        json!({ "kind": "expense_in_other_book", "targetBook": { "id": target_id, "name": target_name }, "currentBook": { "id": book_id, "name": book_name(conn, book_id) },
                "expensePreview": { "card": preview["card"], "details": preview["details"] }, "writesTo": target_name }),
        tier)?))
}

// ------------------------------------------------------------------ 批准后执行

pub fn apply_confirmed(db: &DbConn, book_id: &str, tool: &str, a: &Value, device_id: &str, now_iso: &str) -> Result<Option<(String, String, Value)>, CoreError> {
    Ok(Some(match tool {
        "settle_customer_payment" => apply_settle(db, book_id, a, device_id, now_iso)?,
        "transfer_between_books" => apply_transfer(db, book_id, a, device_id, now_iso)?,
        "undo_book_transfer" => {
            let key = a["transfer_key"].as_str().unwrap_or("").to_string();
            let (out_id, in_id) = transfer_ids(&key);
            db.in_transaction(|d| {
                let rows = d.query_json_rows("SELECT id, book_id FROM transactions WHERE id IN (?, ?)", &[out_id.as_str().into(), in_id.as_str().into()])?;
                if rows.len() != 2 { return Err(CoreError::not_found("TRANSFER_NOT_FOUND", format!("transfer '{key}' not found"))); }
                for r in &rows {
                    crate::duplicate_expenses::void_standalone_transaction(d, &row_str(r, "book_id"), &row_str(r, "id"), device_id, now_iso)?;
                }
                Ok(())
            })?;
            ("book_transfer".into(), key.clone(), json!({ "transferKey": key, "undone": true, "entries": [out_id, in_id] }))
        }
        "propose_expense_in_book" => {
            let target = a["target_book"].as_str().unwrap_or("").to_string();
            let mut ex = a["expense"].clone();
            if let Some(o) = ex.as_object_mut() {
                let k = format!("{}:xbook", a["key"].as_str().unwrap_or(""));
                o.insert("idempotency_key".into(), json!(k));
            }
            let ctx = owner_ctx(device_id, now_iso);
            let staged = db.in_transaction(|d| {
                let staged = crate::tools::propose::propose_expense(d, &target, &ex, &ctx)?;
                let pid = staged["proposalId"].as_str().ok_or_else(|| bad("no proposal staged", ""))?.to_string();
                let res = kernel_resolve(d, &target, &pid, &ctx.caller, ProposalDecision::Approve { override_payload: None }, device_id, now_iso)?;
                Ok(json!({ "proposalId": pid, "bookId": target, "transactionId": res.proposal.resolved_entity_id }))
            })?;
            ("transaction".into(), staged["transactionId"].as_str().unwrap_or("").to_string(), json!({ "writtenTo": { "id": target, "name": book_name(db, &target) }, "result": staged }))
        }
        _ => return Ok(None),
    }))
}

fn apply_settle(db: &DbConn, book_id: &str, a: &Value, device_id: &str, now_iso: &str) -> Result<(String, String, Value), CoreError> {
    let key = a["key"].as_str().unwrap_or("").to_string();
    let date = a["date"].as_str().unwrap_or("").to_string();
    let deposit = a["deposit_account"].as_str().unwrap_or("1000").to_string();
    let customer = a["customer"].as_str().unwrap_or("").to_string();
    let allocs = a["allocations"].as_array().cloned().unwrap_or_default();
    let prepay = a["prepayment_cents"].as_i64().unwrap_or(0);
    let h = crate::taxpack::sha256_hex(key.as_bytes())[..12].to_string();
    let result = db.in_transaction(|d| {
        let mut done = Vec::new();
        for al in &allocs {
            let doc_id = al["doc_id"].as_str().unwrap_or("");
            let cents = al["apply_cents"].as_i64().unwrap_or(0);
            // 批准前账有没有动过：这张发票的未付额必须还够，否则整笔不做，请重新核销
            let doc = crate::module_docs::get_module_doc(d, book_id, doc_id)?.ok_or_else(|| CoreError::not_found("DOCUMENT_NOT_FOUND", format!("invoice '{doc_id}' not found")))?;
            if doc.total_cents - doc.paid_cents < cents {
                return Err(CoreError::with_recovery("SETTLEMENT_STALE", format!("invoice {} changed after the card was made (open {} < {})", doc.doc_number, money(doc.total_cents - doc.paid_cents), money(cents)), "Reject this card and ask for a new settlement.", Some("settle_customer_payment")));
            }
            let (view, tx) = record_module_doc_payment(d, book_id, doc_id, &format!("tx:settle:{h}:{doc_id}"), cents, &deposit, "1100", &date, None, device_id, now_iso, true)?;
            done.push(json!({ "docNumber": view.doc_number, "appliedCents": cents, "paymentTransactionId": tx, "status": view.status }));
        }
        let mut prepay_tx = Value::Null;
        if prepay > 0 {
            ensure_account(d, book_id, PREPAY_CODE, "Customer Prepayments (客户预收款)", "liability", "customer_deposit", "credit", now_iso)?;
            let dep = resolve_payment_account_meta(d, book_id, &deposit, device_id, now_iso, true)?.code;
            let contact_id = d.query_string("SELECT id FROM contacts WHERE book_id = ? AND lower(name) = lower(?) LIMIT 1", &[book_id.into(), customer.as_str().into()])?;
            let je = JournalEntryInput {
                id: format!("tx:settle:{h}:prepay"), book_id: book_id.into(), entry_kind: "journal".into(), date: date.clone(), status: "posted".into(),
                memo: format!("预收款 · {customer}（核销后的余额）"), contact_id: contact_id.clone(), source_module_id: None, source_doc_id: None, drive_file_id: None, source_proposal_id: None,
                provenance_json: json!({ "settlement": { "key": key, "customer": customer } }).to_string(), tax_cents: 0,
                lines: vec![
                    JournalLineInput { id: None, account: dep, debit_cents: prepay, credit_cents: 0, tax_code: String::new(), tax_rate_bps: 0, report_line_at_entry: String::new(), contact_id: contact_id.clone(), description: "收款".into() },
                    JournalLineInput { id: None, account: PREPAY_CODE.into(), debit_cents: 0, credit_cents: prepay, tax_code: String::new(), tax_rate_bps: 0, report_line_at_entry: String::new(), contact_id, description: "预收款".into() },
                ],
            };
            let posted = post_journal_entry(d, &je, device_id, now_iso, true)?;
            prepay_tx = json!(posted.id);
        }
        Ok(json!({ "customer": customer, "settled": done, "prepaymentCents": prepay, "prepaymentTransactionId": prepay_tx }))
    })?;
    Ok(("settlement".into(), key, result))
}

fn apply_transfer(db: &DbConn, book_id: &str, a: &Value, device_id: &str, now_iso: &str) -> Result<(String, String, Value), CoreError> {
    let key = a["key"].as_str().unwrap_or("").to_string();
    let to_id = a["to_book"].as_str().unwrap_or("").to_string();
    let kind = a["kind"].as_str().unwrap_or("owner_advance").to_string();
    let amount = a["amount_cents"].as_i64().unwrap_or(0);
    let date = a["date"].as_str().unwrap_or("").to_string();
    let memo = a["memo"].as_str().unwrap_or("").to_string();
    let (kind_zh, recv_name, pay_name) = kind_text(&kind);
    let (out_tx, in_tx) = transfer_ids(&key);
    let from_name = book_name(db, book_id);
    let to_name = book_name(db, &to_id);
    let prov = |side: &str, other_id: &str, other_name: &str, counter_tx: &str| json!({ "crossBook": { "transferKey": key, "side": side, "kind": kind, "counterBookId": other_id, "counterBookName": other_name, "counterTxId": counter_tx, "treatment": "shareholder_current_account" } }).to_string();
    let result = db.in_transaction(|d| {
        ensure_account(d, book_id, SH_RECEIVABLE_CODE, recv_name, "asset", "shareholder_current", "debit", now_iso)?;
        ensure_account(d, &to_id, SH_PAYABLE_CODE, pay_name, "liability", "shareholder_current", "credit", now_iso)?;
        let out_acc = resolve_payment_account_meta(d, book_id, a["payment_account"].as_str().unwrap_or("1000"), device_id, now_iso, true)?.code;
        let in_acc = resolve_payment_account_meta(d, &to_id, a["to_payment_account"].as_str().unwrap_or("1000"), device_id, now_iso, true)?.code;
        let line = |acc: &str, dr: i64, cr: i64, desc: &str| JournalLineInput { id: None, account: acc.into(), debit_cents: dr, credit_cents: cr, tax_code: String::new(), tax_rate_bps: 0, report_line_at_entry: String::new(), contact_id: None, description: desc.into() };
        let extra = if memo.is_empty() { String::new() } else { format!(" · {memo}") };
        let je_out = JournalEntryInput {
            id: out_tx.clone(), book_id: book_id.into(), entry_kind: "journal".into(), date: date.clone(), status: "posted".into(),
            memo: format!("股东往来（{kind_zh}）→ {to_name}{extra}"), contact_id: None, source_module_id: None, source_doc_id: None, drive_file_id: None, source_proposal_id: None,
            provenance_json: prov("out", &to_id, &to_name, &in_tx), tax_cents: 0,
            lines: vec![line(SH_RECEIVABLE_CODE, amount, 0, "股东往来（应收）"), line(&out_acc, 0, amount, "付出")],
        };
        let je_in = JournalEntryInput {
            id: in_tx.clone(), book_id: to_id.clone(), entry_kind: "journal".into(), date: date.clone(), status: "posted".into(),
            memo: format!("股东往来（{kind_zh}）← {from_name}{extra}"), contact_id: None, source_module_id: None, source_doc_id: None, drive_file_id: None, source_proposal_id: None,
            provenance_json: prov("in", book_id, &from_name, &out_tx), tax_cents: 0,
            lines: vec![line(&in_acc, amount, 0, "收到"), line(SH_PAYABLE_CODE, 0, amount, "股东往来（应付）")],
        };
        post_journal_entry(d, &je_out, device_id, now_iso, true)?;
        post_journal_entry(d, &je_in, device_id, now_iso, true)?;
        Ok(json!({ "transferKey": key, "kind": kind, "amountCents": amount, "recordedAsExpense": false,
                   "from": { "bookId": book_id, "bookName": from_name, "txId": out_tx }, "to": { "bookId": to_id, "bookName": to_name, "txId": in_tx },
                   "revert": { "tool": "undo_book_transfer", "args": { "transfer_key": key } } }))
    })?;
    Ok(("book_transfer".into(), key, result))
}

