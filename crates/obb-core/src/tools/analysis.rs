//! 用途：只读分析类意图工具——年末表单汇总、工资试算、销售税申报表底稿、假设推演、银行对账、账本导出、催款草稿、多账本对比（D-321）。全部不写账、不发任何东西。

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use crate::tools::common::{add_days, book_profile, money, opt_str, parse_amount_cents, parse_ymd, row_i64, row_str, ToolContext};
use serde_json::{json, Value};

fn bad(msg: impl Into<String>, hint: impl Into<String>) -> CoreError {
    CoreError::with_recovery("INVALID_INPUT", msg, hint, None)
}

fn year_arg(args: &Value, ctx: &ToolContext) -> i64 {
    if let Some(y) = args.get("year").and_then(|v| v.as_i64()) { return y; }
    // 默认：1 月到 3 月问「去年的表」，其余月份问今年
    let (y, m, _) = parse_ymd(&ctx.today()).unwrap_or((2026, 1, 1));
    if m <= 3 { y - 1 } else { y }
}

// ---------------------------------------------------------- year-end forms

pub fn get_year_end_forms(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let year = year_arg(args, ctx);
    let book = book_profile(conn, book_id)?;
    let form = if book.country == "US" { "W-2" } else { "T4" };
    let rows = conn.query_json_rows(
        r#"SELECT id, payload_json FROM jm_module_docs WHERE book_id = ? AND module_id = 'mod-payroll' AND doc_type = 'pay_run'
           AND status IN ('issued','paid','partial') AND substr(doc_date,1,4) = ?"#,
        &[book_id.into(), year.to_string().as_str().into()],
    )?;
    let mut per: std::collections::BTreeMap<String, (String, f64, f64, f64, f64, f64, i64)> = Default::default();
    for r in rows {
        let p: Value = serde_json::from_str(&row_str(&r, "payload_json")).unwrap_or_default();
        for slip in p.get("payslips").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            let id = slip.get("employeeId").and_then(|v| v.as_str()).unwrap_or("?").to_string();
            let name = slip.get("employeeName").or_else(|| slip.get("name")).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let g = |k: &str| slip.pointer(&format!("/breakdown/{k}")).and_then(|v| v.as_f64()).unwrap_or(0.0);
            let e = per.entry(id).or_insert((name.clone(), 0.0, 0.0, 0.0, 0.0, 0.0, 0));
            if e.0.is_empty() { e.0 = name; }
            e.1 += g("taxableGross"); e.2 += g("cpp") + g("cpp2") + g("qpp"); e.3 += g("eiEmployee") + g("qpipEmployee"); e.4 += g("incomeTax");
            e.5 += g("netPay");
            e.6 += 1;
        }
    }
    let to_cents = |d: f64| (d * 100.0).round() as i64;
    let employees: Vec<Value> = per.iter().map(|(id, v)| json!({
        "employeeId": id, "name": v.0, "payslips": v.6,
        "grossCents": to_cents(v.1), "pensionContributionsCents": to_cents(v.2), "insurancePremiumsCents": to_cents(v.3), "incomeTaxWithheldCents": to_cents(v.4), "netPayCents": to_cents(v.5),
        "gross": money(to_cents(v.1)), "incomeTaxWithheld": money(to_cents(v.4)),
    })).collect();
    let summary = if employees.is_empty() { format!("{year} 年没有已签发的发薪单，没有 {form} 可汇总。") } else { format!("{year} 年 {form} 汇总：{} 位员工，应税工资合计 ${}", employees.len(), money(per.values().map(|v| to_cents(v.1)).sum())) };
    Ok(json!({ "ok": true, "year": year, "form": form, "employees": employees, "summary": summary,
        "note": "Totals come from issued pay runs and are the numbers to copy onto the form. Filing the form with CRA/IRS is done by the owner or accountant; this tool does not file or send anything." }))
}

// ------------------------------------------------------------- payroll calc

pub fn calculate_payroll(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let mut a = args.clone();
    if let Some(o) = a.as_object_mut() {
        o.insert("idempotency_key".into(), json!("calc-preview"));
        o.insert("dry_run".into(), json!(true));
    }
    let r = crate::tools::capsule_tools::propose_pay_run(conn, book_id, &a, ctx)?;
    Ok(json!({
        "ok": true,
        "summary": "工资试算（只算不记，没有生成发薪单）：数字来自内核的税表计算，不要自己心算。",
        "calculation": r.get("details").cloned().unwrap_or(Value::Null),
        "ledgerEffect": r.get("diff").cloned().unwrap_or(Value::Null),
        "warnings": r.get("warnings").cloned().unwrap_or_else(|| json!([])),
        "next": "To actually run payroll call propose_pay_run (the owner confirms)."
    }))
}

// ------------------------------------------------------------ tax return

pub fn prepare_tax_return(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let st = crate::tools::read::get_tax_and_cashflow_status(conn, book_id, args, ctx)?;
    let tax = st.get("salesTax").cloned().unwrap_or(Value::Null);
    let (from, to) = (tax["periodStart"].as_str().unwrap_or("").to_string(), tax["periodEnd"].as_str().unwrap_or("").to_string());
    let (rev, _) = crate::tools::read::revenue_expense(conn, book_id, &from, &to)?;
    let book = book_profile(conn, book_id)?;
    let mut ca_lines = vec![
        json!({ "line": "101", "label": "Total sales and other revenue", "cents": rev }),
        json!({ "line": "103", "label": "Total GST/HST collected", "cents": tax["collectedCents"] }),
        json!({ "line": "104", "label": "Adjustments (enter on return if any)", "cents": 0 }),
        json!({ "line": "105", "label": "Total GST/HST and adjustments (103 + 104)", "cents": tax["collectedCents"] }),
        json!({ "line": "106", "label": "Total input tax credits (ITCs)", "cents": tax["inputTaxCreditsCents"] }),
        json!({ "line": "107", "label": "ITC adjustments (enter on return if any)", "cents": 0 }),
        json!({ "line": "108", "label": "Total ITCs and adjustments (106 + 107)", "cents": tax["inputTaxCreditsCents"] }),
        json!({ "line": "109", "label": "Net tax (105 - 108; positive = owing)", "cents": tax["netPayableCents"] }),
    ];
    if tax["qstCollectedCents"].as_i64().unwrap_or(0) != 0 || tax["qstItrCents"].as_i64().unwrap_or(0) != 0 {
        ca_lines.push(json!({ "line": "QST", "label": "QST collected (file with Revenu Québec)", "cents": tax["qstCollectedCents"] }));
        ca_lines.push(json!({ "line": "ITR", "label": "Total QST input tax refunds (ITRs)", "cents": tax["qstItrCents"] }));
        ca_lines.push(json!({ "line": "QST Net", "label": "Net QST (collected - ITR)", "cents": tax["qstNetPayableCents"] }));
    }
    if tax["pstCollectedCents"].as_i64().unwrap_or(0) != 0 {
        ca_lines.push(json!({ "line": "PST", "label": "PST collected (provincial PST return)", "cents": tax["pstCollectedCents"] }));
    }
    let lines = if book.country == "CA" { Value::Array(ca_lines) } else { json!([
        { "line": "gross_sales", "label": "Gross sales", "cents": rev },
        { "line": "tax_collected", "label": "Sales tax collected", "cents": tax["collectedCents"] },
        { "line": "net_tax", "label": "Net sales tax owing", "cents": tax["netPayableCents"] }
    ]) };
    Ok(json!({ "ok": true, "period": { "start": from, "end": to }, "dueDate": tax["filingDueDate"], "lines": lines, "registered": book.tax_registered,
        "summary": format!("{from} 至 {to} 销售税申报底稿：应交 ${}，截止 {}", tax["netPayable"].as_str().unwrap_or("0.00"), tax["filingDueDate"].as_str().unwrap_or("")),
        "note": "A worksheet from the ledger. Filing (CRA My Business Account / state portal) is done by the owner or accountant." }))
}

// ---------------------------------------------------------------- what-if

pub fn run_what_if(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let kind = opt_str(args, "kind").unwrap_or("purchase");
    let amount = parse_amount_cents(args.get("amount").unwrap_or(&Value::Null), "amount")?;
    if amount <= 0 { return Err(bad("amount must be positive", "Pass the amount in dollars.")); }
    let today = ctx.today();
    let (y, _, _) = parse_ymd(&today).unwrap_or((2026, 1, 1));
    let (rev, exp) = crate::tools::read::revenue_expense(conn, book_id, &format!("{y:04}-01-01"), &today)?;
    let cash = conn.query_i64("SELECT COALESCE(SUM(balance_cents),0) FROM accounts WHERE book_id = ? AND code = '1000'", &[book_id.into()])?.unwrap_or(0);
    let (_, rate) = crate::ledger_db::default_sales_tax_rate_for_book(conn, book_id)?;
    let book = book_profile(conn, book_id)?;
    let (cash_delta, profit_delta, itc, note) = match kind {
        "purchase" => {
            let raw_tax = if rate > 0.0 { ((amount as f64) * rate / (1.0 + rate)).round() as i64 } else { 0 };
            let book_tax = crate::sales_tax::sales_tax_for_book(conn, book_id)?;
            let allocated = crate::sales_tax::allocate_tax_cents_for_rate(raw_tax, &book_tax.components, rate);
            let itc: i64 = book_tax.components.iter().zip(allocated.iter())
                .map(|(spec, cents)| crate::sales_tax::recoverable_part(&spec.tax_type, *cents, book.tax_registered, true, 100).2)
                .sum();
            (-amount, -(amount - itc), itc, "Treated as a fully deductible expense this year. Equipment is often depreciated over several years (capital cost allowance / MACRS), so the real first-year saving can be smaller. Income-tax savings depend on the owner's or company's tax rate and are not estimated here.")
        }
        "revenue" => (amount, amount, 0, "Extra revenue before sales tax; income tax on it is not estimated."),
        "hire" => (-amount, -amount, 0, "Amount is the extra payroll cost for the year including employer contributions you supply; statutory deductions are not modelled."),
        other => return Err(bad(format!("unknown kind '{other}'"), "Use purchase, revenue or hire.")),
    };
    Ok(json!({ "ok": true, "kind": kind, "assumption": { "amountCents": amount, "date": today },
        "before": { "cashCents": cash, "ytdRevenueCents": rev, "ytdExpenseCents": exp, "ytdProfitCents": rev - exp },
        "after": { "cashCents": cash + cash_delta, "ytdProfitCents": rev - exp + profit_delta },
        "salesTaxCreditCents": itc,
        "summary": format!("假设{}：现金 ${} → ${}，年内利润 ${} → ${}", match kind { "purchase" => "买入", "revenue" => "多收入", _ => "新增人工成本" }, money(cash), money(cash + cash_delta), money(rev - exp), money(rev - exp + profit_delta)),
        "note": note }))
}

// -------------------------------------------------------------- reconcile

pub fn reconcile_bank(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let as_of = opt_str(args, "as_of").map(String::from).unwrap_or_else(|| ctx.today());
    let ledger = conn.query_i64(
        r#"SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) FROM transaction_lines l JOIN transactions t ON t.id = l.transaction_id
           JOIN accounts a ON a.id = l.account_id WHERE t.book_id = ? AND t.status = 'posted' AND t.date <= ? AND a.code = '1000'"#,
        &[book_id.into(), as_of.as_str().into()])?.unwrap_or(0);
    let mut out = json!({ "ok": true, "asOf": as_of, "ledgerBalanceCents": ledger, "ledgerBalance": money(ledger) });
    if let Some(sb) = args.get("statement_balance").filter(|v| !v.is_null()) {
        let s = parse_amount_cents(sb, "statement_balance")?;
        out["statementBalanceCents"] = json!(s);
        out["differenceCents"] = json!(s - ledger);
        out["summary"] = json!(if s == ledger { "银行余额和账上一致，对平了。".to_string() } else { format!("银行余额 ${} 与账上 ${} 差 ${}", money(s), money(ledger), money((s - ledger).abs())) });
    }
    let mut matched = Vec::new();
    let mut unmatched = Vec::new();
    for line in args.get("lines").and_then(|v| v.as_array()).cloned().unwrap_or_default().iter().take(200) {
        let date = line.get("date").and_then(|v| v.as_str()).unwrap_or("");
        let cents = parse_amount_cents(line.get("amount").unwrap_or(&Value::Null), "amount")?;
        let desc = line.get("description").and_then(|v| v.as_str()).unwrap_or("");
        let tx = conn.query_json_rows(
            "SELECT id, memo FROM transactions WHERE book_id = ? AND status='posted' AND total_cents = ? AND date >= ? AND date <= ? LIMIT 1",
            &[book_id.into(), cents.abs().into(), add_days(date, -3).as_str().into(), add_days(date, 3).as_str().into()])?;
        if let Some(t) = tx.first() { matched.push(json!({ "date": date, "amountCents": cents, "description": desc, "matchedTransactionId": row_str(t, "id"), "memo": row_str(t, "memo") })); continue; }
        let doc = if cents > 0 { conn.query_json_rows(
            "SELECT id, doc_number FROM jm_module_docs WHERE book_id = ? AND doc_type='invoice' AND status IN ('issued','sent','partial') AND total_cents - paid_cents = ? LIMIT 1",
            &[book_id.into(), cents.into()])? } else { vec![] };
        if let Some(d) = doc.first() { unmatched.push(json!({ "date": date, "amountCents": cents, "description": desc, "suggestion": format!("looks like payment of open invoice {}", row_str(d, "doc_number")), "invoiceId": row_str(d, "id"), "next": "propose_income_or_payment" })); }
        else { unmatched.push(json!({ "date": date, "amountCents": cents, "description": desc, "suggestion": "not in the books yet", "next": if cents < 0 { "propose_expense" } else { "propose_income_or_payment" } })); }
    }
    out["matched"] = json!(matched);
    out["unmatched"] = json!(unmatched);
    Ok(out)
}

// ------------------------------------------------------------------ export

pub fn export_ledger(conn: &DbConn, book_id: &str, args: &Value, _ctx: &ToolContext) -> Result<Value, CoreError> {
    let from = opt_str(args, "date_from").unwrap_or("0000-01-01");
    let to = opt_str(args, "date_to").unwrap_or("9999-12-31");
    // P2-1 全量分录导出：逐行借贷 + 作废 + provenance，不再只有流水头/2000 笔截断。
    let format = opt_str(args, "format").unwrap_or("csv");
    if format == "journal_csv" || format == "journal_json" {
        let rows = conn.query_json_rows(
            r#"SELECT t.date, t.id AS tx_id, t.entry_kind, t.status, t.memo, t.provenance_json,
                      a.code AS account_code, a.name AS account_name, tl.debit_cents, tl.credit_cents,
                      COALESCE(c.name, '') AS contact_name
               FROM transactions t
               JOIN transaction_lines tl ON tl.transaction_id = t.id
               JOIN accounts a ON a.id = tl.account_id
               LEFT JOIN contacts c ON c.id = COALESCE(tl.contact_id, t.contact_id)
               WHERE t.book_id = ? AND t.date >= ? AND t.date <= ?
               ORDER BY t.date, t.id, tl.id LIMIT 100001"#,
            &[book_id.into(), from.into(), to.into()])?;
        let truncated = rows.len() > 100_000;
        let esc = |s: &str| if s.contains(['"', ',', '\n']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s.to_string() };
        if format == "journal_json" {
            let entries: Vec<Value> = rows.iter().take(100_000).map(|r| json!({
                "date": row_str(r, "date"), "transactionId": row_str(r, "tx_id"), "kind": row_str(r, "entry_kind"),
                "status": row_str(r, "status"), "memo": row_str(r, "memo"), "accountCode": row_str(r, "account_code"),
                "accountName": row_str(r, "account_name"), "debitCents": row_i64(r, "debit_cents"),
                "creditCents": row_i64(r, "credit_cents"), "contact": row_str(r, "contact_name"),
                "provenance": serde_json::from_str::<Value>(&row_str(r, "provenance_json")).unwrap_or(json!({})),
            })).collect();
            return Ok(json!({ "ok": true, "format": format, "rowCount": entries.len(), "truncated": truncated, "entries": entries,
                "summary": format!("导出 {} 行全量分录（JSON，含作废与来源）{}", entries.len(), if truncated { "，超过 100000 行已截断，请缩小日期范围" } else { "" }) }));
        }
        let mut csv = String::from("date,transaction_id,kind,status,memo,account_code,account_name,debit,credit,contact,provenance\n");
        for r in rows.iter().take(100_000) {
            csv.push_str(&format!("{},{},{},{},{},{},{},{},{},{},{}\n",
                row_str(r, "date"), row_str(r, "tx_id"), row_str(r, "entry_kind"), row_str(r, "status"),
                esc(&row_str(r, "memo")), row_str(r, "account_code"), esc(&row_str(r, "account_name")),
                money(row_i64(r, "debit_cents")), money(row_i64(r, "credit_cents")),
                esc(&row_str(r, "contact_name")), esc(&row_str(r, "provenance_json"))));
        }
        return Ok(json!({ "ok": true, "format": format, "rowCount": rows.len().min(100_000), "truncated": truncated, "csv": csv,
            "summary": format!("导出 {} 行全量分录（CSV，含作废与来源）{}", rows.len().min(100_000), if truncated { "，超过 100000 行已截断，请缩小日期范围" } else { "" }) }));
    }
    let rows = conn.query_json_rows(
        r#"SELECT t.date, t.id, t.entry_kind, t.status, t.memo, t.total_cents, t.tax_cents FROM transactions t
           WHERE t.book_id = ? AND t.date >= ? AND t.date <= ? ORDER BY t.date, t.id LIMIT 2001"#,
        &[book_id.into(), from.into(), to.into()])?;
    let truncated = rows.len() > 2000;
    let esc = |s: &str| if s.contains(['"', ',', '\n']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s.to_string() };
    let mut csv = String::from("date,id,kind,status,memo,total,tax\n");
    for r in rows.iter().take(2000) {
        csv.push_str(&format!("{},{},{},{},{},{},{}\n", row_str(r, "date"), row_str(r, "id"), row_str(r, "entry_kind"), row_str(r, "status"), esc(&row_str(r, "memo")), money(row_i64(r, "total_cents")), money(row_i64(r, "tax_cents"))));
    }
    Ok(json!({ "ok": true, "format": "csv", "rowCount": rows.len().min(2000), "truncated": truncated, "csv": csv,
        "summary": format!("导出 {} 笔流水（CSV 文本）{}", rows.len().min(2000), if truncated { "，超过 2000 笔已截断，请缩小日期范围" } else { "" }),
        "note": "Text only; nothing is sent anywhere. To email or share it, use export_cpa_pack / deliver_document (owner confirms)." }))
}

// ------------------------------------------------------ collection message

pub fn draft_collection_message(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let today = ctx.today();
    let who = opt_str(args, "customer").map(|s| s.to_lowercase());
    let rows = conn.query_json_rows(
        r#"SELECT d.id, d.doc_number, d.due_date, d.total_cents - d.paid_cents AS open_cents, COALESCE(c.name,'') AS customer
           FROM jm_module_docs d LEFT JOIN contacts c ON c.id = d.contact_id
           WHERE d.book_id = ? AND d.doc_type = 'invoice' AND d.status IN ('issued','sent','partial') AND d.total_cents > d.paid_cents
             AND d.due_date IS NOT NULL AND d.due_date < ? ORDER BY d.due_date LIMIT 20"#,
        &[book_id.into(), today.as_str().into()])?;
    let items: Vec<_> = rows.iter().filter(|r| who.as_ref().map_or(true, |w| row_str(r, "customer").to_lowercase().contains(w))).collect();
    if items.is_empty() { return Ok(json!({ "ok": true, "invoices": [], "summary": "没有逾期未付的发票，不需要催款。" })); }
    let customer = row_str(items[0], "customer");
    let total: i64 = items.iter().map(|r| row_i64(r, "open_cents")).sum();
    let list_zh: Vec<String> = items.iter().map(|r| format!("发票 {}（到期 {}，未付 ${}）", row_str(r, "doc_number"), row_str(r, "due_date"), money(row_i64(r, "open_cents")))).collect();
    let list_en: Vec<String> = items.iter().map(|r| format!("Invoice {} (due {}, ${} outstanding)", row_str(r, "doc_number"), row_str(r, "due_date"), money(row_i64(r, "open_cents")))).collect();
    let name = book_profile(conn, book_id)?.name;
    Ok(json!({ "ok": true, "customer": customer, "totalOverdueCents": total,
        "invoices": items.iter().map(|r| json!({ "id": row_str(r, "id"), "docNumber": row_str(r, "doc_number"), "dueDate": row_str(r, "due_date"), "openCents": row_i64(r, "open_cents") })).collect::<Vec<_>>(),
        "draft": {
            "zh": format!("{customer} 您好，\n\n提醒您以下款项已逾期，合计 ${}：\n{}\n\n如已付款请忽略；如有疑问请回复我，谢谢。\n{name}", money(total), list_zh.join("\n")),
            "en": format!("Hi {customer},\n\nA friendly reminder that the following are overdue, ${} in total:\n{}\n\nIf you've already paid, please disregard this note. Thank you,\n{name}", money(total), list_en.join("\n"))
        },
        "summary": format!("给 {customer} 的催款草稿：{} 张逾期发票，合计 ${}（草稿，没有发送）", items.len(), money(total)),
        "note": "A draft only. Sending goes through deliver_document, which always asks the owner to confirm first." }))
}

// --------------------------------------------------------- cross-book report

pub fn cross_book_report(conn: &DbConn, _book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let (y, _, _) = parse_ymd(&ctx.today()).unwrap_or((2026, 1, 1));
    let from = opt_str(args, "date_from").map(String::from).unwrap_or(format!("{y:04}-01-01"));
    let to = opt_str(args, "date_to").map(String::from).unwrap_or_else(|| ctx.today());
    let books = conn.query_json_rows("SELECT id, name, currency FROM books ORDER BY name", &[])?;
    let mut out = Vec::new();
    for b in &books {
        let id = row_str(b, "id");
        let (rev, exp) = crate::tools::read::revenue_expense(conn, &id, &from, &to)?;
        out.push(json!({ "bookId": id, "name": row_str(b, "name"), "currency": row_str(b, "currency"), "revenueCents": rev, "expenseCents": exp, "profitCents": rev - exp, "profit": money(rev - exp) }));
    }
    let one = out.len() <= 1;
    Ok(json!({ "ok": true, "period": { "from": from, "to": to }, "books": out,
        "summary": if one { "这里只有一本账（外部 AI 的连接只绑定一本账），没有可对比的第二本。".to_string() } else { format!("{} 本账本 {from} 至 {to} 的收入 / 支出 / 利润对比（不同币种不要直接相加）", out.len()) } }))
}

/// 外部 AI 的「执行回执」：提的那张卡现在怎么样了（等老板 / 已批准 / 已拒绝 / 过期 / 失败）。只读，按幂等键或卡片 id 查（D-323）。
pub fn get_proposal_status(conn: &DbConn, book_id: &str, args: &Value, _ctx: &ToolContext) -> Result<Value, CoreError> {
    let found = if let Some(pid) = opt_str(args, "proposal_id") {
        crate::ai_proposals::get_proposal(conn, book_id, pid)?
    } else if let Some(key) = opt_str(args, "idempotency_key") {
        crate::ai_proposals::find_proposal_by_idempotency(conn, book_id, key)?
    } else {
        return Err(CoreError::with_recovery("INVALID_INPUT", "pass idempotency_key (the one you sent with the write) or proposal_id", "Use the idempotency_key from your earlier write call.", None));
    };
    let Some(p) = found else {
        return Ok(json!({
            "ok": true, "found": false, "state": "not_on_device_yet",
            "summary": "这张卡还没出现在老板的账本里：可能还在云端排队等老板打开 App 同步，也可能根本没提交成功。",
            "nextStep": "Wait for the owner's next sync (usually when they open the app), then ask again with the same idempotency_key. Do not resend with a new key — that would create a second card.",
        }));
    };
    let (state, summary) = match p.status.as_str() {
        "pending" => ("waiting_for_owner", "卡片已经出现在老板的待确认里，等老板点「好」或「不要」；批准前账不会变。"),
        "approved" => ("approved", "老板已批准，已经入账 / 已执行。"),
        "rejected" => ("rejected", "老板没批准这张卡，账没有变。"),
        "expired" => ("expired", "这张卡过期了，账没有变；需要的话重新提交。"),
        _ => ("failed", "批准后执行失败，账没有变。"),
    };
    Ok(json!({
        "ok": true, "found": true, "state": state, "status": p.status, "summary": summary,
        "proposalId": p.id, "toolName": p.tool_name, "title": crate::tools::propose::proposal_title(&p),
        "createdAt": p.created_at, "resolvedAt": p.resolved_at, "resolvedEntityType": p.resolved_entity_type,
        "resolvedEntityId": p.resolved_entity_id, "rejectionReason": p.rejection_reason,
    }))
}
