//! 用途：Tier 1/2 写入类核心工具（记支出、记收款核销、单据流转、装卸模块、老板审批与商户记忆）。
//! Tier 1/2 write tools. Every ledger-affecting tool only stages an `ai_proposals` card
//! (with dry_run + idempotency_key); `resolve_proposal` is the in-app owner's commit.

use super::common::*;
use crate::ai_proposals::{list_proposals, resolve_proposal as kernel_resolve, ProposalDecision};
use crate::errors::CoreError;
use crate::jm_catalog::resolve_payment_account_meta;
use crate::ledger_db::{
    build_expense_journal_with_tax, build_income_journal_with_tax, match_merchant_rule,
    resolve_account_meta, upsert_merchant_rule, JournalEntryInput,
};
use crate::module_docs::{get_module_doc, ModuleDocView};
use crate::module_registry::{get_module_record, is_module_enabled};
use crate::sqlite::DbConn;
use serde_json::{json, Value};

/// Settling an invoice at or above this amount is a Tier 2 (large settlement) proposal.
pub const LARGE_SETTLEMENT_CENTS: i64 = 100_000;

fn card_amounts(je: &JournalEntryInput) -> CardAmounts {
    let gross: i64 = je.lines.iter().map(|l| l.debit_cents).sum();
    CardAmounts { subtotal_cents: gross - je.tax_cents, tax_cents: je.tax_cents, total_cents: gross }
}

fn account_code(conn: &DbConn, book_id: &str, r: &str, role: &str) -> Result<String, CoreError> {
    resolve_account_meta(conn, book_id, r).map(|m| m.code).map_err(|_| {
        CoreError::with_recovery(
            "ACCOUNT_NOT_FOUND",
            format!("{role} account '{r}' does not exist in this book"),
            "Use a default chart code: 1000 bank, 1010 cash, 2000 credit card, 4000 sales, 8523 meals, 8810 office supplies, 8811 software, 9281 vehicle, 9270 other.",
            None,
        )
    })
}

pub(crate) fn payment_account_code(
    conn: &DbConn,
    book_id: &str,
    r: &str,
    role: &str,
    ctx: &ToolContext,
    record_oplog: bool,
) -> Result<String, CoreError> {
    resolve_payment_account_meta(conn, book_id, r, &ctx.device_id, &ctx.now_iso, record_oplog)
        .map(|m| m.code)
        .map_err(|_| {
            CoreError::with_recovery(
                "ACCOUNT_NOT_FOUND",
                format!("{role} account '{r}' does not exist in this book"),
                "Use 1000 (bank), 1010 / cash (现金), or 2000 (credit card).",
                None,
            )
        })
}

pub fn propose_expense(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    if opt_bool(args, "dry_run", false) {
        return conn.in_savepoint("obb_propose_exp_dry", false, |db| {
            propose_expense_inner(db, book_id, args, ctx, false)
        });
    }
    propose_expense_inner(conn, book_id, args, ctx, true)
}

fn propose_expense_inner(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
    record_oplog: bool,
) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let amount = req_amount_cents(args, "amount")?;
    let date = date_arg(args, "date", ctx)?;
    let gross = opt_bool(args, "amount_is_gross", true);
    let merchant = opt_str(args, "merchant").unwrap_or("");
    let memo = opt_str(args, "memo").map(String::from).unwrap_or_else(|| merchant.to_string());

    let book_kind = opt_str(args, "book_kind").unwrap_or("operating");
    let rule = if merchant.is_empty() { None } else { match_merchant_rule(conn, book_id, merchant)? };
    let default_target_acc = match book_kind {
        "asset" => "1500",
        "loan" => "2400",
        "equity" => "3000",
        _ => "9270",
    };
    let (exp_ref, exp_source) = if matches!(book_kind, "asset" | "loan" | "equity") {
        let want_kind = match book_kind {
            "loan" => "liability",
            "equity" => "equity",
            "asset" => "asset",
            _ => "",
        };
        let requested_bs = opt_str(args, "expense_account").filter(|code| {
            conn.query_string(
                "SELECT kind FROM accounts WHERE book_id = ? AND code = ? AND archived = 0 LIMIT 1",
                &[book_id.into(), (*code).into()],
            )
            .ok()
            .flatten()
            .map(|k| k == want_kind)
            .unwrap_or(false)
        });
        (
            requested_bs.unwrap_or(default_target_acc).to_string(),
            format!("book_kind:{book_kind}"),
        )
    } else {
        match (opt_str(args, "expense_account"), &rule) {
            (Some(a), _) => (a.to_string(), "explicit".to_string()),
            (None, Some(r)) => (r.expense_account_id.clone(), format!("merchant_rule:{}", r.merchant_pattern)),
            (None, None) => match crate::industry_pack::infer_industry_expense_account(conn, book_id, merchant, &memo)? {
                Some((code, src)) => (code, src),
                None => ("9270".to_string(), "default_other_expenses".to_string()),
            },
        }
    };
    let baseline = if merchant.is_empty() {
        None
    } else {
        crate::adaptive_persona::compute_merchant_baseline(conn, book_id, merchant)?
    };
    let pay_ref = opt_str(args, "payment_account").map(String::from)
        .or_else(|| rule.as_ref().and_then(|r| r.payment_account_id.clone()))
        .or_else(|| baseline.as_ref().and_then(|b| b.preferred_payment_account.clone()))
        .or_else(|| crate::workspace_prefs::preferred_payment_account(conn, book_id))
        .unwrap_or_else(|| "1000".to_string());
    let exp_code = account_code(conn, book_id, &exp_ref, "expense")?;
    let pay_code = payment_account_code(conn, book_id, &pay_ref, "payment", ctx, record_oplog)?;
    let tax_rate = if matches!(book_kind, "loan" | "equity") {
        Some(0.0)
    } else {
        opt_f64(args, "tax_rate")
    };
    let explicit_tax_cents = if matches!(book_kind, "loan" | "equity") {
        Some(0)
    } else {
        match args.get("tax_amount").filter(|v| !v.is_null()) {
            Some(v) => Some(parse_amount_cents(v, "tax_amount")?),
            None => args.get("explicit_tax_cents").and_then(|v| v.as_i64()),
        }
    };
    let contact_id = opt_str(args, "contact_id").map(String::from).or_else(|| {
        if merchant.is_empty() {
            None
        } else {
            conn.query_string(
                "SELECT id FROM contacts WHERE book_id = ? AND lower(name) = lower(?) LIMIT 1",
                &[book_id.into(), merchant.into()],
            )
            .ok()
            .flatten()
        }
    });
    let drive = opt_str(args, "drive_file_id").map(String::from);
    let project_id = match opt_str(args, "project_id") {
        Some(p) => Some(crate::projects::resolve_project_id(conn, book_id, p)?.0),
        None => None,
    };

    let preview = build_expense_journal_with_tax(
        conn, "tx:preview", book_id, &date, amount, gross, tax_rate, explicit_tax_cents,
        &exp_code, &pay_code, contact_id.clone(), &memo, drive.clone(), None, "{}".into(),
    )?;
    let amounts = card_amounts(&preview);
    let existing_same_day = crate::duplicate_expenses::same_day_posted_expenses(
        conn,
        book_id,
        &date,
        amounts.total_cents,
    )?;
    let mut payload = json!({
        "entryKind": "expense", "date": date, "amountCents": amount, "amountIsGross": gross,
        "expenseAccount": exp_code, "paymentAccount": pay_code, "memo": memo, "merchant": merchant,
        "driveFileId": drive, "bookKind": book_kind
    });
    if let Some(r) = tax_rate { payload["taxRate"] = json!(r); }
    if let Some(tc) = explicit_tax_cents { payload["explicitTaxCents"] = json!(tc); }
    if let Some(ref cid) = contact_id { payload["contactId"] = json!(cid); }
    stamp_same_day_matches(&mut payload, &existing_same_day);
    if let Some(ref b) = baseline {
        if let Some(anom) = crate::adaptive_persona::check_expense_anomaly(b, amounts.total_cents) {
            payload["amountAnomaly"] = serde_json::to_value(&anom).unwrap_or_else(|_| json!(null));
        }
    }
    if let Ok(mat) = crate::adaptive_persona::compute_maturity_stage(conn, book_id) {
        if let Some(stage_str) = mat.get("stage").and_then(|v| v.as_str()) {
            if let Some(coach) = crate::adaptive_persona::tax_coach_hint_for_expense(&exp_code, amounts.tax_cents, book.tax_registered, stage_str) {
                payload["taxCoachHint"] = json!(coach);
            }
        }
    }
    if let Some(ref pid) = project_id { payload["projectId"] = json!(pid); }
    if let Some(cat) = opt_str(args, "cost_category") { payload["costCategory"] = json!(cat); }
    if let Some(inv_c) = opt_str(args, "cost_invoice_id") { payload["costInvoiceId"] = json!(inv_c); }
    if let Some(ctr_c) = opt_str(args, "contract_id") { payload["contractId"] = json!(ctr_c); }

    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_expense", module_id: "core", action_kind: "post_journal", tier: 1,
        color_role: "expense_red",
        title: format!("支出 {} · {}", money(amounts.total_cents), if merchant.is_empty() { memo.as_str() } else { merchant }),
        currency: book.currency.clone(),
        amounts,
        payload,
        default_reasoning: format!("Expense account {exp_code} ({exp_source}), paid from {pay_code}."),
        extra: json!({ "expenseAccount": exp_code, "accountSource": exp_source, "paymentAccount": pay_code, "merchantRuleApplied": rule.is_some(), "projectId": project_id }),
    })
}

pub(crate) fn open_invoices(conn: &DbConn, book_id: &str) -> Result<Vec<ModuleDocView>, CoreError> {
    let ids = conn.query_json_rows(
        r#"SELECT id FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-invoicing' AND doc_type = 'invoice'
             AND status IN ('issued', 'sent', 'partial') AND total_cents > paid_cents
           ORDER BY doc_date ASC"#,
        &[book_id.into()],
    )?;
    let mut out = Vec::new();
    for r in ids {
        if let Some(d) = get_module_doc(conn, book_id, &row_str(&r, "id"))? {
            out.push(d);
        }
    }
    Ok(out)
}

pub(crate) fn customer_of(doc: &ModuleDocView) -> String {
    doc.payload.get("customerName").and_then(|v| v.as_str()).unwrap_or("").to_string()
}

pub(crate) fn names_match(a: &str, b: &str) -> bool {
    let (a, b) = (a.trim().to_lowercase(), b.trim().to_lowercase());
    !a.is_empty() && !b.is_empty() && (a.contains(&b) || b.contains(&a))
}

pub(crate) fn candidate(doc: &ModuleDocView) -> Value {
    json!({ "invoiceId": doc.id, "docNumber": doc.doc_number, "customer": customer_of(doc),
            "openCents": doc.total_cents - doc.paid_cents, "open": money(doc.total_cents - doc.paid_cents), "dueDate": doc.due_date })
}

pub fn propose_income_or_payment(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    if opt_bool(args, "dry_run", false) {
        return conn.in_savepoint("obb_propose_inc_dry", false, |db| {
            propose_income_or_payment_inner(db, book_id, args, ctx, false)
        });
    }
    propose_income_or_payment_inner(conn, book_id, args, ctx, true)
}

fn propose_income_or_payment_inner(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
    record_oplog: bool,
) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    // 「付了一半」：不给金额，给 fraction + invoice_id，由内核按该发票剩余金额算（AI 不心算，也不编数字）
    let fraction = parse_fraction_arg(args)?;
    let mut amount = if fraction.is_some() { 0 } else { req_amount_cents(args, "amount")? };
    let date = date_arg(args, "date", ctx)?;
    let customer = opt_str(args, "customer").unwrap_or("");
    let dep_raw = opt_str(args, "deposit_account")
        .or_else(|| opt_str(args, "payment_account"))
        .unwrap_or("1000");
    let deposit = payment_account_code(conn, book_id, dep_raw, "deposit", ctx, record_oplog)?;

    // 1. Decide whether this settles an invoice.
    let mut target: Option<ModuleDocView> = None;
    let mut match_basis = String::new();
    let mut blind_invoice_match = false;
    if fraction.is_some() && opt_str(args, "invoice_id").is_none() {
        return Err(CoreError::with_recovery(
            "INVOICE_REQUIRED_FOR_FRACTION",
            "'fraction' is a share of one invoice's open balance, so 'invoice_id' is required",
            "Ask the owner which invoice (number like INV-2031), or pass the exact amount instead.",
            Some("query_ledger")));
    }
    if let Some(inv_id) = opt_str(args, "invoice_id") {
        let found = match get_module_doc(conn, book_id, inv_id)? {
            Some(d) => Some(d),
            None => find_doc_by_number(conn, book_id, inv_id)?,
        };
        let doc = found.ok_or_else(|| CoreError::with_recovery(
            "DOCUMENT_NOT_FOUND", format!("invoice '{inv_id}' not found"),
            "Find open invoices with query_ledger {scope:'documents', doc_type:'invoice', open_only:true}.", Some("query_ledger")))?;
        let open = doc.total_cents - doc.paid_cents;
        if let Some(f) = &fraction {
            if opt_str(args, "amount").is_some() || args.get("amount").map(|v| !v.is_null()).unwrap_or(false) {
                return Err(CoreError::with_recovery(
                    "AMOUNT_AND_FRACTION",
                    "pass either 'amount' or 'fraction', not both",
                    "Use fraction for a share of the open balance; use amount for an exact figure.",
                    None));
            }
            amount = f.of(open);
            if amount <= 0 {
                return Err(CoreError::with_recovery(
                    "INVALID_AMOUNT",
                    format!("{} of an open balance of {} rounds to zero", f.text, money(open)),
                    "Pass an exact amount instead.",
                    None));
            }
        }
        if !doc.allowed_actions.iter().any(|a| a == "record_payment") || open <= 0 {
            return Err(CoreError::with_recovery(
                "INVOICE_NOT_PAYABLE",
                format!("invoice {} has status '{}' and open balance {}", doc.doc_number, doc.status, money(open)),
                "Only issued/sent/partial invoices with an open balance accept payments; issue it first with propose_document_transition.",
                Some("propose_document_transition")));
        }
        if amount > open {
            return Err(CoreError::with_recovery(
                "OVERPAYMENT",
                format!("payment {} exceeds open balance {} of {}", money(amount), money(open), doc.doc_number),
                "Record the invoice's open amount here and the excess as new income (treat_as_new_income: true).",
                None));
        }
        match_basis = "explicit invoice_id".into();
        target = Some(doc);
    } else if !opt_bool(args, "treat_as_new_income", false) && is_module_enabled(conn, book_id, "mod-invoicing")? {
        let open = open_invoices(conn, book_id)?;
        let pool: Vec<&ModuleDocView> = if customer.is_empty() {
            open.iter().collect()
        } else {
            open.iter().filter(|d| names_match(&customer_of(d), customer)).collect()
        };
        let exact: Vec<&ModuleDocView> = pool.iter().copied().filter(|d| d.total_cents - d.paid_cents == amount).collect();
        if exact.len() == 1 {
            match_basis = format!("unique open invoice with open balance {}", money(amount));
            blind_invoice_match = customer.is_empty();
            target = Some(exact[0].clone());
        } else if exact.len() > 1 {
            return Err(CoreError::with_recovery(
                "AMBIGUOUS_INVOICE_MATCH",
                format!("{} open invoices have an open balance of {}: {}", exact.len(), money(amount),
                    serde_json::to_string(&exact.iter().map(|d| candidate(d)).collect::<Vec<_>>()).unwrap_or_default()),
                "Ask the owner which invoice was paid, then call again with invoice_id.",
                None));
        } else if !customer.is_empty() && !pool.is_empty() {
            return Err(CoreError::with_recovery(
                "INVOICE_MATCH_REQUIRED",
                format!("customer '{customer}' has open invoices but none with open balance {}: {}", money(amount),
                    serde_json::to_string(&pool.iter().map(|d| candidate(d)).collect::<Vec<_>>()).unwrap_or_default()),
                "If this is a partial payment pass invoice_id; if it is unrelated new income pass treat_as_new_income: true.",
                None));
        }
    }

    if let Some(doc) = target {
        let tier = if amount >= LARGE_SETTLEMENT_CENTS { 2 } else { 1 };
        let mut payload = json!({
            "docId": doc.id,
            "paymentCents": amount,
            "paymentDate": date,
            "depositAccount": deposit
        });
        let mut extra = json!({
            "kind": "invoice_payment",
            "invoice": candidate(&doc),
            "matchBasis": match_basis,
            "remainingAfterCents": doc.total_cents - doc.paid_cents - amount
        });
        if blind_invoice_match {
            payload["blindInvoiceMatch"] = json!(true);
            extra["blindInvoiceMatch"] = json!(true);
        }
        let mut title = format!("收款核销 {} · {} {}", money(amount), doc.doc_number, customer_of(&doc));
        if let Some(f) = &fraction {
            // 卡上写明是怎么算出来的：老板一眼能核对
            title = format!("收款核销 {}（{} 剩余 {} 的{}）· {} {}", money(amount), doc.doc_number, money(doc.total_cents - doc.paid_cents), f.zh, doc.doc_number, customer_of(&doc));
            extra["fraction"] = json!({
                "text": f.text, "numerator": f.num, "denominator": f.den,
                "ofOpenCents": doc.total_cents - doc.paid_cents, "computedCents": amount,
                "explain": format!("{} 剩余 {} × {} = {}（内核按分计算，四舍五入到分）", doc.doc_number, money(doc.total_cents - doc.paid_cents), f.zh, money(amount)),
            });
            payload["fractionOfOpen"] = json!(f.text);
        }
        return stage(conn, book_id, args, ctx, StageSpec {
            tool_name: "propose_income_or_payment", module_id: "mod-invoicing", action_kind: "record_doc_payment", tier,
            color_role: "income_green",
            title,
            currency: book.currency.clone(),
            amounts: CardAmounts { subtotal_cents: amount, tax_cents: 0, total_cents: amount },
            payload,
            default_reasoning: format!("Settles {} ({match_basis}); Dr {deposit} / Cr 1100.", doc.doc_number),
            extra,
        });
    }

    let book_kind = opt_str(args, "book_kind").unwrap_or("operating");
    let gross = opt_bool(args, "amount_is_gross", true);
    let default_rev = match book_kind {
        "loan" => "2400",
        "equity" => "3000",
        "asset" => "1500",
        _ => "4000",
    };
    let requested_rev = opt_str(args, "revenue_account").filter(|code| {
        if book_kind == "operating" {
            return true;
        }
        let want_kind = match book_kind {
            "loan" => "liability",
            "equity" => "equity",
            "asset" => "asset",
            _ => "",
        };
        conn.query_string(
            "SELECT kind FROM accounts WHERE book_id = ? AND code = ? AND archived = 0 LIMIT 1",
            &[book_id.into(), (*code).into()],
        )
        .ok()
        .flatten()
        .map(|k| k == want_kind)
        .unwrap_or(false)
    });
    let revenue = account_code(conn, book_id, requested_rev.unwrap_or(default_rev), "revenue")?;
    let tax_rate = if matches!(book_kind, "loan" | "equity") {
        Some(0.0)
    } else {
        opt_f64(args, "tax_rate")
    };
    let explicit_tax_cents = if matches!(book_kind, "loan" | "equity") {
        Some(0)
    } else {
        match args.get("tax_amount").filter(|v| !v.is_null()) {
            Some(v) => Some(parse_amount_cents(v, "tax_amount")?),
            None => args.get("explicit_tax_cents").and_then(|v| v.as_i64()),
        }
    };
    let contact_id = opt_str(args, "contact_id").map(String::from).or_else(|| {
        if customer.is_empty() {
            None
        } else {
            conn.query_string(
                "SELECT id FROM contacts WHERE book_id = ? AND lower(name) = lower(?) LIMIT 1",
                &[book_id.into(), customer.into()],
            )
            .ok()
            .flatten()
        }
    });
    let memo = opt_str(args, "memo").map(String::from)
        .unwrap_or_else(|| if customer.is_empty() { "Income".into() } else { format!("Income from {customer}") });
    let drive = opt_str(args, "drive_file_id").map(String::from);
    let project_id = match opt_str(args, "project_id") {
        Some(p) => Some(crate::projects::resolve_project_id(conn, book_id, p)?.0),
        None => None,
    };
    let preview = build_income_journal_with_tax(
        conn, "tx:preview", book_id, &date, amount, gross, tax_rate, explicit_tax_cents,
        &revenue, &deposit, contact_id.clone(), &memo, drive.clone(), None, "{}".into(),
    )?;
    let amounts = card_amounts(&preview);
    let existing_same_day = crate::duplicate_expenses::same_day_posted_incomes(
        conn,
        book_id,
        &date,
        amounts.total_cents,
    )?;
    let mut payload = json!({
        "entryKind": "income", "date": date, "amountCents": amount, "amountIsGross": gross,
        "revenueAccount": revenue, "depositAccount": deposit, "memo": memo, "driveFileId": drive,
        "customer": customer, "bookKind": book_kind
    });
    if let Some(r) = tax_rate { payload["taxRate"] = json!(r); }
    if let Some(tc) = explicit_tax_cents { payload["explicitTaxCents"] = json!(tc); }
    if let Some(ref cid) = contact_id { payload["contactId"] = json!(cid); }
    stamp_same_day_matches(&mut payload, &existing_same_day);
    if let Some(ref pid) = project_id { payload["projectId"] = json!(pid); }
    if let Some(ctr_c) = opt_str(args, "contract_id") { payload["contractId"] = json!(ctr_c); }
    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_income_or_payment", module_id: "core", action_kind: "post_journal", tier: 1,
        color_role: "income_green",
        title: format!("收入 {} · {}", money(amounts.total_cents), memo),
        currency: book.currency.clone(),
        amounts,
        payload,
        default_reasoning: format!("New income to {revenue}, deposited to {deposit}; no open invoice matched."),
        extra: json!({ "kind": "new_income", "revenueAccount": revenue, "depositAccount": deposit, "projectId": project_id }),
    })
}

pub fn propose_document_transition(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let doc_id = req_str(args, "doc_id")?;
    let action = req_str(args, "action")?;
    let target = match action {
        "issue" => "issued",
        "send" => "sent",
        "void" => "void",
        "revert_to_draft" => "draft",
        "archive" => "archived",
        "record_payment" => {
            return Err(CoreError::with_recovery(
                "USE_PAYMENT_TOOL", "payments are recorded with propose_income_or_payment",
                "Call propose_income_or_payment with invoice_id and the amount received.", Some("propose_income_or_payment")));
        }
        other => {
            return Err(CoreError::with_recovery(
                "INVALID_INPUT", format!("unknown action '{other}'"),
                "Use one of: issue, send, void, revert_to_draft, archive.", None));
        }
    };
    let doc = get_module_doc(conn, book_id, doc_id)?.ok_or_else(|| CoreError::with_recovery(
        "DOCUMENT_NOT_FOUND", format!("document '{doc_id}' not found"),
        "Find it with query_ledger {scope:'documents'}.", Some("query_ledger")))?;
    if doc.doc_type == "pay_run" && matches!(action, "issue" | "send") {
        let (is_official, pack_id) = crate::taxpack::is_official_taxpack_for_book(conn, book_id)?;
        if !is_official {
            return Err(CoreError::non_official_taxpack_payroll_blocked(&pack_id));
        }
    }
    if !doc.allowed_actions.iter().any(|a| a == action) {
        return Err(CoreError::with_recovery(
            "TRANSITION_NOT_ALLOWED",
            format!("'{action}' is not allowed for {} in status '{}'", doc.doc_number, doc.status),
            format!("Allowed now: {}. {}", doc.allowed_actions.join(", "), doc.locked_reason.clone().unwrap_or_default()),
            None));
    }
    let color = match (action, doc.doc_type.as_str()) {
        ("issue" | "send", "invoice") => "income_green",
        ("issue" | "send", _) => "expense_red",
        _ => "neutral",
    };
    let verb = match action { "issue" => "发出", "send" => "发送", "void" => "作废", "revert_to_draft" => "退回草稿", _ => "归档" };
    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_document_transition", module_id: &doc.module_id.clone(), action_kind: "transition_module_doc", tier: 2,
        color_role: color,
        title: format!("{verb} {} ({} → {target})", doc.doc_number, doc.status),
        currency: book.currency.clone(),
        amounts: CardAmounts { subtotal_cents: doc.subtotal_cents, tax_cents: doc.tax_cents, total_cents: doc.total_cents },
        payload: json!({ "docId": doc.id, "targetStatus": target }),
        default_reasoning: format!("Owner requested to {action} {}.", doc.doc_number),
        extra: json!({ "docId": doc.id, "docNumber": doc.doc_number, "fromStatus": doc.status, "toStatus": target }),
    })
}

pub fn manage_merchant_rule(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    book_profile(conn, book_id)?;
    let merchant = req_str(args, "merchant")?;
    let exp = account_code(conn, book_id, req_str(args, "expense_account")?, "expense")?;
    let dry_run = opt_bool(args, "dry_run", false);
    let pay = match opt_str(args, "payment_account") {
        Some(p) => Some(payment_account_code(conn, book_id, p, "payment", ctx, !dry_run)?),
        None => None,
    };
    let verified = !ctx.is_external();
    let rule = upsert_merchant_rule(conn, book_id, merchant, &exp, pay.as_deref(),
        opt_str(args, "default_tax_code").unwrap_or(""), verified, &ctx.device_id, &ctx.now_iso)?;
    Ok(json!({ "rule": rule, "verified": verified,
               "note": "Preference memory only; the ledger is unchanged. Future propose_expense calls for this merchant use this account." }))
}

pub fn propose_module_toggle(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let module_id = req_str(args, "module_id")?;
    let mut op = req_str(args, "operation")?.to_string();
    let record = get_module_record(conn, book_id, module_id)?;
    let catalog_entry = ctx.catalog.iter().find(|c| c.spec.id == module_id);

    if op == "install" {
        if let Some(r) = &record {
            if r.enabled {
                return Err(CoreError::with_recovery(
                    "MODULE_ALREADY_ENABLED", format!("module '{module_id}' is already installed and enabled"),
                    "No action needed; its tools are already listed in get_system_manifest.", Some("get_system_manifest")));
            }
            op = "enable".into();
        }
    } else if record.is_none() {
        return Err(CoreError::with_recovery(
            "MODULE_NOT_INSTALLED", format!("module '{module_id}' is not installed"),
            "Use operation 'install' for modules listed under modules.installable.", None));
    }

    let (payload, adds_tools, name) = match op.as_str() {
        "install" => {
            let cap = catalog_entry.ok_or_else(|| CoreError::with_recovery(
                "MODULE_NOT_IN_CATALOG",
                format!("module '{module_id}' is not available; installable: {}",
                    ctx.catalog.iter().map(|c| c.spec.id.as_str()).collect::<Vec<_>>().join(", ")),
                "Pick a module from get_system_manifest.modules.installable.", Some("get_system_manifest")))?;
            (json!({ "capsule": cap.spec, "rawContent": cap.raw_content }), cap.spec.tools.clone(), cap.spec.name.clone())
        }
        "enable" | "disable" => {
            let r = record.as_ref().expect("checked");
            (json!({ "moduleId": module_id, "operation": "toggle", "enabled": op == "enable" }), r.tools.clone(), r.name.clone())
        }
        "uninstall" => {
            let r = record.as_ref().expect("checked");
            (json!({ "moduleId": module_id, "operation": "uninstall" }), json!([]), r.name.clone())
        }
        other => {
            return Err(CoreError::with_recovery("INVALID_INPUT", format!("unknown operation '{other}'"),
                "Use install, enable, disable or uninstall.", None));
        }
    };
    let tool_names: Vec<Value> = adds_tools.as_array().cloned().unwrap_or_default()
        .into_iter().filter_map(|t| t.get("name").cloned()).collect();
    let verb = match op.as_str() { "install" => "安装", "enable" => "启用", "disable" => "停用", _ => "卸载" };
    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_module_toggle", module_id, action_kind: "toggle_module", tier: 1,
        color_role: "neutral",
        title: format!("{verb}模块「{name}」"),
        currency: book.currency.clone(),
        amounts: CardAmounts { subtotal_cents: 0, tax_cents: 0, total_cents: 0 },
        payload,
        default_reasoning: format!("{verb} {module_id}."),
        extra: json!({ "moduleId": module_id, "operation": op,
                       "toolsAffected": if op == "install" || op == "enable" { json!(tool_names) } else { json!([]) },
                       "historyPreserved": "Posted ledger entries are never altered by disabling or uninstalling." }),
    })
}

/// Human title for a pending card, derived only from the stored payload (kernel-side, so every
/// host shows the same text).
pub fn proposal_title(p: &crate::ai_proposals::ProposalView) -> String {
    let pl = &p.payload;
    let g = |k: &str| pl.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    match (p.tool_name.as_str(), p.action_kind.as_str()) {
        ("propose_expense", _) => format!("支出 {} · {}", money(p.total_cents), if g("merchant").is_empty() { g("memo") } else { g("merchant") }),
        ("propose_income_or_payment", "record_doc_payment") => format!("收款核销 {}", money(p.total_cents)),
        ("propose_income_or_payment", _) => format!("收入 {} · {}", money(p.total_cents), g("memo")),
        ("propose_invoice", _) | ("convert_contract_to_invoice", _) => format!("发票 {} · {} · {}", g("docNumber"), pl.pointer("/payload/customerName").and_then(|v| v.as_str()).unwrap_or(""), money(p.total_cents)),
        ("propose_contract", _) => format!("合同/报价 {} · {} · {}", g("docNumber"), pl.pointer("/payload/customerName").and_then(|v| v.as_str()).unwrap_or(""), money(p.total_cents)),
        ("propose_mileage_trip", _) => g("summary"),
        ("propose_recurring_or_bill", _) => g("summary"),
        ("propose_pay_bill", _) => format!("付款核销 {} · {} {}", money(p.total_cents), g("docNumber"), g("vendorName")).trim().to_string(),
        ("propose_employee", _) => format!(
            "员工 {} · {}",
            g("docNumber"),
            pl.pointer("/payload/name").and_then(|v| v.as_str()).unwrap_or("")
        ),
        ("propose_pay_run", _) => format!(
            "发薪单 {} · 实发 {} · 成本 {}",
            g("docNumber"),
            money(p.subtotal_cents),
            money(p.total_cents)
        ),
        ("propose_project", _) => format!(
            "项目 {} · {} · 预算 {}",
            g("docNumber"),
            pl.pointer("/payload/name").and_then(|v| v.as_str()).unwrap_or(""),
            money(p.total_cents)
        ),
        ("propose_fixed_asset", _) => format!(
            "固定资产 {} · {} · {}",
            g("docNumber"),
            pl.pointer("/payload/name").and_then(|v| v.as_str()).unwrap_or(""),
            money(p.total_cents)
        ),
        ("propose_document_transition", _) => format!("单据状态变更 → {}", g("targetStatus")),
        ("manage_merchant_rule" | "manage_probe_alert" | "manage_workspace_preference", _) => format!("设置变更 · {}", g("summary")),
        ("void_entry" | "restore_entry" | "amend_entry" | "bulk_recategorize" | "manage_contact" | "propose_plan" | "create_reminder" | "manage_book" | "close_period" | "merge_duplicates" | "attach_receipt" | "set_goal" | "deliver_document" | "create_cpa_link" | "export_cpa_pack", _) => g("summary"),
        ("propose_module_toggle", _) => {
            let id = pl.pointer("/capsule/name").and_then(|v| v.as_str()).map(String::from).unwrap_or_else(|| g("moduleId"));
            let op = if pl.get("capsule").is_some() { "安装" } else if g("operation") == "uninstall" { "卸载" } else if pl.get("enabled").and_then(|v| v.as_bool()) == Some(false) { "停用" } else { "启用" };
            format!("{op}模块「{id}」")
        }
        ("propose_custom_journal", _) => {
            let t = pl.get("title").or_else(|| pl.get("memo")).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("定制复式分录");
            format!("{t} · {}", money(p.total_cents))
        }
        _ => p.tool_name.clone(),
    }
}

pub fn list_pending_proposals(conn: &DbConn, book_id: &str, _args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let props = list_proposals(conn, book_id, Some("pending"))?;
    let book_name = book_profile(conn, book_id).map(|b| b.name).unwrap_or_default();
    let cards: Vec<Value> = props.iter().map(|p| {
        let pl = &p.payload;
        let owner_action = pl.get("kind").and_then(|v| v.as_str()) == Some(crate::tools::correct::OWNER_ACTION_KIND);
        let mut card = json!({
            "proposalId": p.id, "title": proposal_title(p), "tier": p.tier, "toolName": p.tool_name, "moduleId": p.module_id,
            "actionKind": p.action_kind, "colorRole": p.color_role, "currency": p.currency,
            "subtotalCents": p.subtotal_cents, "taxCents": p.tax_cents, "totalCents": p.total_cents,
            "total": money(p.total_cents), "actor": p.actor, "reasoning": p.reasoning, "sourceRef": p.source_ref,
            "confidence": p.confidence_bps as f64 / 10_000.0, "createdAt": p.created_at,
            "payload": if ctx.is_external() { json!(null) } else { p.payload.clone() },
            "ledgerDiff": p.dry_run_diff.get("accountBalanceDiffs").cloned().unwrap_or_else(|| json!([])),
            "book": { "id": book_id, "name": book_name },
            "warnings": entry_warnings(ctx, if owner_action { pl.get("args").unwrap_or(pl) } else { pl }, p.total_cents),
            "externalSend": matches!(p.tool_name.as_str(), "deliver_document" | "create_cpa_link" | "export_cpa_pack"),
            "allowedActions": if ctx.is_external() { json!([]) } else { json!(["approve", "edit_and_approve", "reject"]) }
        });
        if let Some(o) = card.as_object_mut() {
            // 改账 / 计划 / 导入卡：把「会改什么」放在顶层，界面不用再翻 payload（出卡那一刻回执里有的，待确认列表里也有）
            if let Some(v) = pl.get("summary") { o.insert("summary".into(), v.clone()); }
            if let Some(v) = pl.get("preview").filter(|v| !v.is_null()) { o.insert("preview".into(), v.clone()); }
            if p.tool_name == "propose_plan" {
                if let Some(v) = pl.get("plan_title") { o.insert("planTitle".into(), v.clone()); }
                if let Some(st) = pl.get("steps").and_then(|v| v.as_array()) {
                    o.insert("steps".into(), json!(st.iter().enumerate().map(|(i, s)| json!({
                        "step": i + 1, "tool": s["tool"],
                        "label": s.get("label").cloned().unwrap_or_else(|| json!(crate::tools::plan::step_label(s["tool"].as_str().unwrap_or(""), s.get("args").unwrap_or(&Value::Null)))),
                        "args": s.get("args").cloned().unwrap_or_else(|| json!({}))
                    })).collect::<Vec<_>>()));
                }
                if let Some(m) = pl.get("import").and_then(|v| v.as_object()) { for (k, v) in m { o.insert(k.clone(), v.clone()); } }
            }
        }
        card
    }).collect();
    Ok(json!({
        "count": cards.len(),
        "proposals": cards,
        "note": if ctx.is_external() { "Only the owner can approve or reject these, in-app." } else { "Approve, edit or reject each card." }
    }))
}

pub fn resolve_proposal(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let id = req_str(args, "proposal_id")?;
    let decision = match req_str(args, "decision")? {
        "approve" => ProposalDecision::Approve { override_payload: args.get("override").filter(|v| v.is_object()).cloned() },
        "reject" => ProposalDecision::Reject { reason: opt_str(args, "reason").unwrap_or("").to_string() },
        other => return Err(CoreError::with_recovery("INVALID_INPUT", format!("unknown decision '{other}'"), "Use approve or reject.", None)),
    };
    let approving = matches!(decision, ProposalDecision::Approve { .. });
    let res = kernel_resolve(conn, book_id, id, &ctx.caller, decision, &ctx.device_id, &ctx.now_iso)?;
    let mut out = serde_json::to_value(&res).unwrap_or_default();
    let book_name = book_profile(conn, book_id).map(|b| b.name).unwrap_or_default();
    let title = proposal_title(&res.proposal);
    let entity = res.proposal.resolved_entity_id.clone();
    let is_tx = res.proposal.resolved_entity_type.as_deref() == Some("transaction") || res.proposal.action_kind == "post_journal";
    if let Some(o) = out.as_object_mut() {
        o.insert("ok".into(), json!(true));
        o.insert("book".into(), json!({ "id": book_id, "name": book_name }));
        let outbound = matches!(res.proposal.tool_name.as_str(), "deliver_document" | "create_cpa_link" | "export_cpa_pack");
        o.insert("summary".into(), json!(if approving && outbound { format!("已批准，待你发送：{title}（还没有发出）") } else if approving { format!("已确认入账：{title}") } else { format!("已驳回：{title}") }));
        if approving && outbound {
            // 发送卡批准后只是排队：状态文案区分「已批准待发送 / 已交给系统分享 / 已取消」，从不写已发出
            let did = res.execution_summary.pointer("/action/deliveryId").cloned().unwrap_or(Value::Null);
            o.insert("delivery".into(), json!({ "deliveryId": did, "status": "queued", "statusText": crate::tools::outbound::status_text("queued"), "externalSend": true }));
        }
        if res.proposal.tool_name == "propose_plan" {
            if let Some(v) = res.proposal.payload.get("plan_title") { o.insert("planTitle".into(), v.clone()); }
            if approving { if let Some(m) = res.proposal.payload.get("import").and_then(|v| v.as_object()) { for (k, v) in m { o.insert(k.clone(), v.clone()); } } }
        }
        let owner_action = matches!(res.proposal.tool_name.as_str(), "void_entry" | "restore_entry" | "amend_entry" | "bulk_recategorize" | "manage_contact" | "propose_plan" | "create_reminder" | "manage_book" | "close_period" | "merge_duplicates" | "attach_receipt" | "set_goal" | "deliver_document" | "create_cpa_link" | "export_cpa_pack" | "settle_customer_payment" | "transfer_between_books" | "undo_book_transfer" | "propose_expense_in_book");
        o.insert("undo".into(), if owner_action && approving {
            match (res.proposal.tool_name.as_str(), &entity) {
                ("void_entry", Some(tx)) => json!({ "available": true, "kind": "restore_entry", "transactionId": tx, "via": "restore_entry", "call": { "tool": "restore_entry", "args": { "tx_id": tx } }, "note": "Call restore_entry to bring it back (owner confirms)." }),
                ("restore_entry", Some(tx)) => json!({ "available": true, "kind": "void_entry", "transactionId": tx, "via": "void_entry", "call": { "tool": "void_entry", "args": { "tx_id": tx } } }),
                ("amend_entry", Some(tx)) => {
                    // 一键撤销：把这次改过的项改回原值（再出一张确认卡，不绕过确认）
                    let revert = res.execution_summary.pointer("/action/revert").cloned();
                    json!({ "available": revert.is_some(), "kind": "amend_entry", "transactionId": tx, "via": "amend_entry", "call": revert.map(|r| json!({ "tool": "amend_entry", "args": r })), "note": "Amend again with the previous values (call.args already holds them)." })
                }
                ("deliver_document", _) | ("create_cpa_link", _) | ("export_cpa_pack", _) => {
                    let did = res.execution_summary.pointer("/action/deliveryId").cloned().unwrap_or(Value::Null);
                    json!({ "available": !did.is_null(), "kind": "cancel_delivery", "via": "mark_delivery", "call": { "tool": "mark_delivery", "args": { "delivery_id": did, "status": "cancelled" } }, "note": "Cancel the queued send (owner, in-app). Once handed to the share sheet it can no longer be recalled." })
                }
                ("transfer_between_books", _) => {
                    let key = res.execution_summary.pointer("/action/transferKey").cloned().unwrap_or(Value::Null);
                    json!({ "available": !key.is_null(), "kind": "undo_book_transfer", "via": "undo_book_transfer", "call": { "tool": "undo_book_transfer", "args": { "transfer_key": key } }, "note": "Undo voids the entry in BOTH books together (owner confirms again)." })
                }
                ("propose_expense_in_book", Some(tx)) => json!({ "available": true, "kind": "void_entry", "transactionId": tx, "via": "void_entry", "note": "The expense is in the other book: switch to it, then void_entry." }),
                ("propose_plan", _) => json!({ "available": true, "kind": "undo_steps", "steps": res.execution_summary.pointer("/action/undo").cloned().unwrap_or_else(|| json!([])), "note": "Undo each step with its own handle (newest first)." }),
                _ => json!({ "available": false, "kind": "none", "via": null, "note": "Change it back with another correction tool." }),
            }
        } else { match (&entity, approving && is_tx) {
            (Some(tx), true) => json!({ "available": true, "kind": "void_entry", "transactionId": tx, "via": "ledger.voidJournal", "call": { "tool": "void_entry", "args": { "tx_id": tx } }, "note": "作废后可用 ledger.restoreTransactions 恢复" }),
            _ => json!({ "available": !approving, "kind": if approving { "none" } else { "reopen_card" }, "via": if approving { json!(null) } else { json!("proposal.reopen") } }),
        } });
    }
    Ok(out)
}

/// 同日疑似重复流水只在提案里存编号（最多 20 个）和总数，不存整行副本：
/// 同一天上百笔时，整行副本让每张提案随笔数平方增长（合成数据同一天 300 笔，提案表占了整库 93%）。
/// 展示时由 `ai_proposals` 按编号现查回 `sameDayMatches`；老提案里已有整行副本的照常读，不迁移。
pub const SAME_DAY_IDS_CAP: usize = 20;
fn stamp_same_day_matches(payload: &mut Value, rows: &[crate::duplicate_expenses::DuplicateCandidateRow]) {
    if rows.is_empty() {
        return;
    }
    payload["sameDayMatchCount"] = json!(rows.len());
    payload["sameDayMatchIds"] = json!(rows.iter().take(SAME_DAY_IDS_CAP).map(|r| r.id.clone()).collect::<Vec<_>>());
}

/// 比例：`fraction` 可以是 0 到 1 的小数、"50%"、"1/2"、"一半" / "half"。分数用整数分子分母，金额由内核按分计算。
pub struct Fraction { pub num: i64, pub den: i64, pub text: String, pub zh: String }
impl Fraction {
    /// 四舍五入到分（0.5 分进位）。
    pub fn of(&self, open_cents: i64) -> i64 {
        ((open_cents as i128 * self.num as i128 * 2 + self.den as i128) / (self.den as i128 * 2)) as i64
    }
}
fn parse_fraction_arg(args: &Value) -> Result<Option<Fraction>, CoreError> {
    let Some(v) = args.get("fraction").filter(|v| !v.is_null()) else { return Ok(None) };
    let raw = match v { Value::String(s) => s.trim().to_string(), Value::Number(n) => n.to_string(), _ => String::new() };
    let lower = raw.to_lowercase();
    let bad = || CoreError::with_recovery(
        "INVALID_FRACTION",
        format!("'fraction' {raw:?} is not a share between 0 and 1"),
        "Use a decimal like 0.5, a percent like '50%', a ratio like '1/2', or pass the exact amount.",
        None);
    let (num, den): (i64, i64) = if matches!(lower.as_str(), "half" | "一半" | "半" | "二分之一") {
        (1, 2)
    } else if let Some(p) = lower.strip_suffix('%') {
        let x: f64 = p.trim().parse().map_err(|_| bad())?;
        ((x * 100.0).round() as i64, 10_000)
    } else if let Some((a, b)) = lower.split_once('/') {
        (a.trim().parse().map_err(|_| bad())?, b.trim().parse().map_err(|_| bad())?)
    } else {
        let x: f64 = lower.parse().map_err(|_| bad())?;
        ((x * 10_000.0).round() as i64, 10_000)
    };
    if num <= 0 || den <= 0 || num > den { return Err(bad()); }
    let g = { let (mut a, mut b) = (num, den); while b != 0 { let t = a % b; a = b; b = t; } a };
    let (n, d) = (num / g, den / g);
    let zh = if (n, d) == (1, 2) { "一半".to_string() } else if d == 1 { "全部".to_string() } else { format!("{}%", (n as f64 / d as f64 * 10000.0).round() / 100.0) };
    Ok(Some(Fraction { num: n, den: d, text: format!("{n}/{d}"), zh }))
}

/// 按单号（INV-2031）找单据：模型和老板说的都是单号，不是内部编号。
fn find_doc_by_number(conn: &DbConn, book_id: &str, number: &str) -> Result<Option<ModuleDocView>, CoreError> {
    let id = conn.query_string(
        "SELECT id FROM jm_module_docs WHERE book_id = ? AND upper(doc_number) = upper(?) LIMIT 1",
        &[book_id.into(), number.trim().into()],
    )?;
    match id { Some(id) => get_module_doc(conn, book_id, &id), None => Ok(None) }
}
