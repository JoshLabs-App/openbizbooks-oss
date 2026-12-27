//! 用途：P2-4 贷款台账（摊销表/还款本息拆分）、credit note、多币种分录层。
//! 算钱全在内核整数分；写动作一律出确认卡（stage / custom journal）。
use super::common::*;
use crate::errors::CoreError;
use crate::module_docs::get_module_doc;
use crate::sqlite::DbConn;
use serde_json::{json, Value};

fn req_cents(args: &Value, key: &str) -> Result<i64, CoreError> {
    parse_amount_cents(args.get(key).unwrap_or(&Value::Null), key)
}

/// 等额本息摊销表（月付）：返回 (月供分, [(利息, 本金, 余额)])，最后一期找平。
pub fn amortization(principal: i64, annual_rate_bps: i64, months: i64, payment: Option<i64>) -> (i64, Vec<(i64, i64, i64)>) {
    let r = annual_rate_bps as f64 / 10_000.0 / 12.0;
    let pmt = payment.unwrap_or_else(|| {
        if r <= 0.0 { (principal as f64 / months as f64).ceil() as i64 }
        else { (principal as f64 * r / (1.0 - (1.0 + r).powi(-(months as i32)))).round() as i64 }
    });
    let mut bal = principal;
    let mut rows = Vec::new();
    for i in 0..months {
        if bal <= 0 { break; }
        let interest = (bal as f64 * r).round() as i64;
        let mut princ = pmt - interest;
        if i == months - 1 || princ >= bal { princ = bal; }
        if princ < 0 { princ = 0; }
        bal -= princ;
        rows.push((interest, princ, bal));
    }
    (pmt, rows)
}

pub fn propose_loan(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;
    let name = req_str(args, "name")?;
    let principal = req_cents(args, "principal")?;
    if principal <= 0 { return Err(CoreError::invalid_input("principal must be positive")); }
    let rate_bps = args.get("annual_rate_bps").and_then(|v| v.as_i64())
        .or_else(|| args.get("annual_rate_percent").and_then(|v| v.as_f64()).map(|p| (p * 100.0).round() as i64))
        .unwrap_or(0).clamp(0, 10_000);
    let months = args.get("term_months").and_then(|v| v.as_i64()).unwrap_or(0);
    if !(1..=600).contains(&months) { return Err(CoreError::invalid_input("term_months must be 1..=600")); }
    let payment = match args.get("monthly_payment") { Some(v) if !v.is_null() => Some(parse_amount_cents(v, "monthly_payment")?), _ => None };
    let (pmt, rows) = amortization(principal, rate_bps, months, payment);
    let total_interest: i64 = rows.iter().map(|r| r.0).sum();
    let doc_id = super::capsule_tools::stable_doc_id("loan", book_id, idem);
    let doc_number = super::capsule_tools::next_doc_number(conn, book_id, "loan", "propose_loan", "LOAN")?;
    let schedule: Vec<Value> = rows.iter().enumerate().map(|(i, (interest, princ, bal))| json!({
        "period": i + 1, "paymentCents": interest + princ, "interestCents": interest, "principalCents": princ, "balanceCents": bal
    })).collect();
    let payload = json!({
        "id": doc_id, "bookId": book_id, "moduleId": "core", "docType": "loan", "requireEnabledModule": false,
        "docNumber": doc_number, "docDate": ctx.today(), "subtotalCents": principal, "taxCents": 0,
        "totalCents": principal, "currency": book.currency,
        "summary": format!("贷款 {doc_number} · {name} · 本金 {} · 月供 {}", money(principal), money(pmt)),
        "payload": { "name": name, "lender": opt_str(args, "lender"), "principalCents": principal,
            "annualRateBps": rate_bps, "termMonths": months, "monthlyPaymentCents": pmt,
            "totalInterestCents": total_interest, "startDate": opt_str(args, "start_date"),
            "liabilityAccount": opt_str(args, "liability_account").unwrap_or("2400"),
            "interestAccount": opt_str(args, "interest_account").unwrap_or("8710"), "schedule": schedule }
    });
    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_loan", module_id: "core", action_kind: "upsert_module_doc", tier: 1,
        color_role: "neutral", title: format!("贷款台账 {doc_number} · {name} · 本金 {} · 月供 {} × {months}", money(principal), money(pmt)),
        currency: book.currency.clone(), amounts: CardAmounts { subtotal_cents: principal, tax_cents: 0, total_cents: principal },
        payload,
        default_reasoning: format!("Loan ledger {doc_number} ({name}): principal {}, {} months, payment {}, total interest {}. Ledger record only; record the borrowing itself as income book_kind=loan if not yet booked.", money(principal), months, money(pmt), money(total_interest)),
        extra: json!({ "loanId": doc_id, "docNumber": doc_number, "monthlyPaymentCents": pmt, "totalInterestCents": total_interest, "schedule": schedule }),
    })
}

fn loan_paid_principal(conn: &DbConn, book_id: &str, loan_id: &str) -> i64 {
    conn.query_json_rows(
        "SELECT COALESCE(SUM(CAST(json_extract(provenance_json, '$.loanPrincipalCents') AS INTEGER)), 0) AS paid FROM transactions WHERE book_id = ? AND status = 'posted' AND json_extract(provenance_json, '$.loanId') = ?",
        &[book_id.into(), loan_id.into()],
    ).ok().and_then(|r| r.first().map(|x| row_i64(x, "paid"))).unwrap_or(0)
}

pub fn get_loan_status(conn: &DbConn, book_id: &str, args: &Value, _ctx: &ToolContext) -> Result<Value, CoreError> {
    let rows = conn.query_json_rows(
        "SELECT id FROM jm_module_docs WHERE book_id = ? AND doc_type = 'loan' AND status NOT IN ('void','archived') ORDER BY doc_number",
        &[book_id.into()],
    )?;
    let want = opt_str(args, "loan_id");
    let mut loans = Vec::new();
    for r in &rows {
        let id = row_str(r, "id");
        if let Some(w) = want { if id != w { continue; } }
        if let Some(doc) = get_module_doc(conn, book_id, &id)? {
            let p = &doc.payload;
            let principal = p.get("principalCents").and_then(|v| v.as_i64()).unwrap_or(0);
            let paid = loan_paid_principal(conn, book_id, &id);
            let balance = (principal - paid).max(0);
            let rate_bps = p.get("annualRateBps").and_then(|v| v.as_i64()).unwrap_or(0);
            let next_interest = (balance as f64 * rate_bps as f64 / 10_000.0 / 12.0).round() as i64;
            let pmt = p.get("monthlyPaymentCents").and_then(|v| v.as_i64()).unwrap_or(0);
            loans.push(json!({ "loanId": id, "docNumber": doc.doc_number, "name": p.get("name"),
                "principalCents": principal, "paidPrincipalCents": paid, "balanceCents": balance,
                "monthlyPaymentCents": pmt, "nextInterestCents": next_interest,
                "nextPrincipalCents": (pmt - next_interest).clamp(0, balance), "schedule": p.get("schedule") }));
        }
    }
    Ok(json!({ "ok": true, "loans": loans, "summary": format!("共 {} 笔贷款台账", loans.len()) }))
}

pub fn propose_loan_payment(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let loan_id = req_str(args, "loan_id")?;
    let status = get_loan_status(conn, book_id, &json!({ "loan_id": loan_id }), ctx)?;
    let loan = status["loans"].as_array().and_then(|a| a.first()).cloned()
        .ok_or_else(|| CoreError::with_recovery("DOCUMENT_NOT_FOUND", format!("loan '{loan_id}' not found"), "Create it with propose_loan, or list with get_loan_status.", Some("get_loan_status")))?;
    let balance = loan["balanceCents"].as_i64().unwrap_or(0);
    if balance <= 0 { return Err(CoreError::invalid_input("loan balance is already zero")); }
    let doc = get_module_doc(conn, book_id, loan_id)?.unwrap();
    let interest = loan["nextInterestCents"].as_i64().unwrap_or(0);
    let payment = match args.get("amount") { Some(v) if !v.is_null() => parse_amount_cents(v, "amount")?, _ => loan["monthlyPaymentCents"].as_i64().unwrap_or(0) };
    if payment <= interest { return Err(CoreError::invalid_input("payment does not cover interest; pass a larger amount")); }
    let principal_part = (payment - interest).min(balance);
    let actual = principal_part + interest;
    let liab = doc.payload.get("liabilityAccount").and_then(|v| v.as_str()).unwrap_or("2400");
    let int_acc = doc.payload.get("interestAccount").and_then(|v| v.as_str()).unwrap_or("8710");
    let mut journal_args = json!({
        "idempotency_key": req_str(args, "idempotency_key")?, "dry_run": opt_bool(args, "dry_run", false),
        "title": format!("还贷款 {} · 本金 {} + 利息 {}", doc.doc_number, money(principal_part), money(interest)),
        "memo": format!("Loan payment {} principal {} interest {}", doc.doc_number, money(principal_part), money(interest)),
        "date": opt_str(args, "date").map(String::from).unwrap_or_else(|| ctx.today()),
        "lines": [
            { "account": liab, "debit_cents": principal_part },
            { "account": int_acc, "debit_cents": interest },
            { "account": opt_str(args, "payment_account").unwrap_or("1000"), "credit_cents": actual }
        ],
        "loanId": loan_id, "loanPrincipalCents": principal_part, "loanInterestCents": interest,
        "reasoning": opt_str(args, "reasoning").unwrap_or("Loan payment split by kernel amortization"),
        "source_ref": opt_str(args, "source_ref").unwrap_or("loan-ledger"),
    });
    if interest == 0 { journal_args["lines"] = json!([{ "account": liab, "debit_cents": principal_part }, { "account": opt_str(args, "payment_account").unwrap_or("1000"), "credit_cents": actual }]); }
    let mut out = crate::custom_tools::propose_custom_journal(conn, book_id, &journal_args, ctx)?;
    if let Some(o) = out.as_object_mut() {
        o.insert("loan".into(), json!({ "loanId": loan_id, "principalCents": principal_part, "interestCents": interest, "balanceAfterCents": balance - principal_part }));
    }
    Ok(out)
}

pub fn propose_credit_note(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let want = req_str(args, "invoice_id")?;
    let rows = conn.query_json_rows(
        "SELECT id FROM jm_module_docs WHERE book_id = ? AND doc_type = 'invoice' AND (id = ? OR doc_number = ?) LIMIT 1",
        &[book_id.into(), want.into(), want.into()],
    )?;
    let inv_id = rows.first().map(|r| row_str(r, "id"))
        .ok_or_else(|| CoreError::with_recovery("DOCUMENT_NOT_FOUND", format!("invoice '{want}' not found"), "Find it with query_ledger scope=documents doc_type=invoice.", Some("query_ledger")))?;
    let inv = get_module_doc(conn, book_id, &inv_id)?.unwrap();
    let gross = req_cents(args, "amount")?;
    if gross <= 0 { return Err(CoreError::invalid_input("amount must be positive")); }
    let open = inv.total_cents - inv.paid_cents;
    if gross > open.max(0) && !opt_bool(args, "allow_over_open", false) {
        return Err(CoreError::with_recovery("INVALID_INPUT", format!("credit {} exceeds open balance {} on {}", money(gross), money(open), inv.doc_number), "Pass a smaller amount, or allow_over_open=true if refunding a paid invoice (credit goes to bank).", None));
    }
    let tax = match args.get("tax_amount") {
        Some(v) if !v.is_null() => parse_amount_cents(v, "tax_amount")?,
        _ if inv.total_cents > 0 => (gross as i128 * inv.tax_cents as i128 / inv.total_cents as i128) as i64,
        _ => 0,
    }.clamp(0, gross);
    let net = gross - tax;
    let refund = opt_bool(args, "refund_to_bank", false) || open <= 0;
    let credit_acc = if refund { opt_str(args, "payment_account").unwrap_or("1000") } else { "1100" };
    let mut lines = vec![json!({ "account": opt_str(args, "revenue_account").unwrap_or("4000"), "debit_cents": net })];
    if tax > 0 { lines.push(json!({ "account": "2200", "debit_cents": tax })); }
    lines.push(json!({ "account": credit_acc, "credit_cents": gross }));
    if net == 0 { lines.remove(0); }
    let journal_args = json!({
        "idempotency_key": req_str(args, "idempotency_key")?, "dry_run": opt_bool(args, "dry_run", false),
        "title": format!("Credit note {} · {}", inv.doc_number, money(gross)),
        "memo": opt_str(args, "memo").map(String::from).unwrap_or_else(|| format!("Credit note for invoice {}", inv.doc_number)),
        "date": opt_str(args, "date").map(String::from).unwrap_or_else(|| ctx.today()),
        "lines": lines, "creditNoteInvoiceId": inv_id, "creditNoteCents": if refund { 0 } else { gross },
        "reasoning": opt_str(args, "reasoning").unwrap_or("Credit note against issued invoice; tax reversed proportionally"),
        "source_ref": opt_str(args, "source_ref").unwrap_or("credit-note"),
    });
    let mut out = crate::custom_tools::propose_custom_journal(conn, book_id, &journal_args, ctx)?;
    if let Some(o) = out.as_object_mut() {
        o.insert("creditNote".into(), json!({ "invoiceId": inv_id, "docNumber": inv.doc_number, "grossCents": gross, "netCents": net, "taxCents": tax, "refundToBank": refund, "openAfterCents": (open - gross).max(0) }));
    }
    Ok(out)
}

/// 多币种分录：外币行按汇率折本位币，舍入差进汇兑损益，原文进 provenance。
pub fn propose_fx_journal(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let currency = req_str(args, "currency")?.to_ascii_uppercase();
    let rate = args.get("fx_rate").and_then(|v| v.as_f64())
        .ok_or_else(|| CoreError::invalid_input("fx_rate required (home currency per 1 foreign unit)"))?;
    if rate <= 0.0 || !rate.is_finite() { return Err(CoreError::invalid_input("fx_rate must be positive")); }
    let raw = args.get("lines").and_then(|v| v.as_array()).filter(|a| a.len() >= 2)
        .ok_or_else(|| CoreError::invalid_input("lines[] with >= 2 foreign-currency lines required"))?;
    let mut lines = Vec::new();
    let (mut td, mut tc) = (0i64, 0i64);
    for ln in raw {
        let account = ln.get("account").and_then(|v| v.as_str()).ok_or_else(|| CoreError::invalid_input("each line needs account"))?;
        let fd = ln.get("debit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let fc = ln.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        let d = (fd as f64 * rate).round() as i64;
        let c = (fc as f64 * rate).round() as i64;
        td += d; tc += c;
        lines.push(json!({ "account": account, "debit_cents": d, "credit_cents": c, "memo": ln.get("memo") }));
    }
    let diff = td - tc;
    if diff.abs() > 100 { return Err(CoreError::invalid_input(format!("foreign lines do not balance after conversion (diff {} cents); fix the lines, only rounding <= $1.00 is absorbed", diff))); }
    if diff > 0 { lines.push(json!({ "account": "4090", "credit_cents": diff, "memo": "FX rounding gain" })); }
    if diff < 0 { lines.push(json!({ "account": "8710", "debit_cents": -diff, "memo": "FX rounding loss" })); }
    let journal_args = json!({
        "idempotency_key": req_str(args, "idempotency_key")?, "dry_run": opt_bool(args, "dry_run", false),
        "title": opt_str(args, "title").map(String::from).unwrap_or_else(|| format!("{currency} 分录 @ {rate}")),
        "memo": opt_str(args, "memo").unwrap_or("Foreign currency journal"),
        "date": opt_str(args, "date").map(String::from).unwrap_or_else(|| ctx.today()),
        "lines": lines, "fxCurrency": currency, "fxRate": rate, "fxOriginalLines": raw,
        "reasoning": opt_str(args, "reasoning").unwrap_or("FX journal converted by kernel at stated rate"),
        "source_ref": opt_str(args, "source_ref").unwrap_or("fx-journal"),
    });
    let mut out = crate::custom_tools::propose_custom_journal(conn, book_id, &journal_args, ctx)?;
    if let Some(o) = out.as_object_mut() {
        o.insert("fx".into(), json!({ "currency": currency, "homeCurrency": book.currency, "fxRate": rate, "roundingDiffCents": diff }));
    }
    Ok(out)
}
