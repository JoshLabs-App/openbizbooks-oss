//! 用途：经常性账单（mod-recurring）与客户地图地理编码（mod-clients-map）语义工具处理器。

use super::super::common::*;
use super::super::propose::LARGE_SETTLEMENT_CENTS;
use super::{contact_by_name, next_doc_number, resolve_account_code, stable_doc_id};
use crate::clients_map::{
    count_client_map_pin_statuses, load_client_map_pins, parse_geocode_inputs,
    save_client_geocode_batch,
};
use crate::errors::CoreError;
use crate::ledger_db::{default_sales_tax_rate_for_book, match_merchant_rule};
use crate::module_docs::{get_module_doc, ModuleDocView};
use crate::money::{tax_from_excluded_cents, tax_from_included_cents, Cents};
use crate::sqlite::DbConn;
use serde_json::{json, Value};

fn compute_tax_split(
    conn: &DbConn,
    book_id: &str,
    amount_cents: i64,
    amount_is_gross: bool,
    tax_exempt: bool,
    tax_rate_opt: Option<f64>,
) -> Result<(i64, i64, i64, f64), CoreError> {
    let rate = if tax_exempt {
        0.0
    } else if let Some(r) = tax_rate_opt {
        r.max(0.0)
    } else {
        let (registered, r) = default_sales_tax_rate_for_book(conn, book_id)?;
        if registered { r } else { 0.0 }
    };
    let tax = if amount_is_gross {
        tax_from_included_cents(Cents(amount_cents), rate).0
    } else {
        tax_from_excluded_cents(Cents(amount_cents), rate).0
    };
    let subtotal = if amount_is_gross {
        amount_cents - tax
    } else {
        amount_cents
    };
    Ok((subtotal, tax, subtotal + tax, rate))
}

fn resolve_existing_or_new_doc(
    conn: &DbConn,
    book_id: &str,
    doc_id_arg: Option<&str>,
    expected_type: &str,
    id_prefix: &str,
    num_prefix: &str,
    idem: &str,
) -> Result<(String, String), CoreError> {
    match doc_id_arg {
        Some(id) => {
            let existing = get_module_doc(conn, book_id, id)?.ok_or_else(|| {
                CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    format!("{expected_type} '{id}' not found"),
                    "Omit doc_id to create a new document, or find it with query_ledger.",
                    Some("query_ledger"),
                )
            })?;
            if existing.doc_type != expected_type {
                return Err(CoreError::invalid_input(format!(
                    "document '{}' has type '{}', expected '{}'",
                    id, existing.doc_type, expected_type
                )));
            }
            Ok((existing.id, existing.doc_number))
        }
        None => Ok((
            stable_doc_id(id_prefix, book_id, idem),
            next_doc_number(conn, book_id, expected_type, "propose_recurring_or_bill", num_prefix)?,
        )),
    }
}

pub fn propose_recurring_or_bill(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;
    let doc_type = req_str(args, "doc_type")?;
    let date = date_arg(args, "date", ctx)?;
    let existing_id = opt_str(args, "doc_id");
    let memo = opt_str(args, "memo").unwrap_or("");
    let drive = opt_str(args, "drive_file_id").map(String::from);

    match doc_type {
        "bill" => {
            let vendor = opt_str(args, "vendor")
                .or_else(|| opt_str(args, "vendor_name"))
                .or_else(|| opt_str(args, "title"))
                .ok_or_else(|| {
                    CoreError::with_recovery(
                        "INVALID_INPUT",
                        "bill requires 'vendor'",
                        "Pass vendor (supplier display name), amount, and optional due_date.",
                        None,
                    )
                })?;
            let amount_cents = req_amount_cents(args, "amount")?;
            let gross = opt_bool(args, "amount_is_gross", true);
            let tax_exempt = opt_bool(args, "tax_exempt", false);
            let (subtotal, tax, total, rate) =
                compute_tax_split(conn, book_id, amount_cents, gross, tax_exempt, opt_f64(args, "tax_rate"))?;
            let terms = args.get("terms_days").and_then(|v| v.as_i64()).unwrap_or(30).max(0);
            let due = match opt_str(args, "due_date") {
                Some(_) => date_arg(args, "due_date", ctx)?,
                None => add_days(&date, terms),
            };
            let rule = match_merchant_rule(conn, book_id, vendor)?;
            let exp_ref = opt_str(args, "expense_account")
                .map(String::from)
                .or_else(|| rule.as_ref().map(|r| r.expense_account_id.clone()))
                .unwrap_or_else(|| "9270".to_string());
            let exp_code = resolve_account_code(conn, book_id, &exp_ref, "expense")?;
            let pay_code = resolve_account_code(conn, book_id, opt_str(args, "payable_account").unwrap_or("2100"), "payable")?;
            let (doc_id, doc_number) =
                resolve_existing_or_new_doc(conn, book_id, existing_id, "bill", "bill", "BILL", idem)?;
            let project_id = match opt_str(args, "project_id") {
                Some(p) => Some(crate::projects::resolve_project_id(conn, book_id, p)?.0),
                None => None,
            };
            let summary = format!("Bill {doc_number} · {vendor}");
            let mut inner_payload = json!({
                "vendorName": vendor,
                "billNumber": opt_str(args, "bill_number").unwrap_or(""),
                "expenseAccount": exp_code,
                "payableAccount": pay_code,
                "taxRateBps": (rate * 10_000.0).round() as i64,
                "termsDays": terms,
                "memo": memo
            });
            if let Some(ref pid) = project_id {
                inner_payload["projectId"] = json!(pid);
            }
            let payload = json!({
                "id": doc_id, "bookId": book_id, "moduleId": "mod-recurring", "docType": "bill",
                "docNumber": doc_number, "docDate": date, "dueDate": due,
                "contactId": contact_by_name(conn, book_id, vendor)?,
                "subtotalCents": subtotal, "taxCents": tax, "totalCents": total, "currency": book.currency,
                "summary": summary, "driveFileId": drive,
                "payload": inner_payload
            });
            stage(conn, book_id, args, ctx, StageSpec {
                tool_name: "propose_recurring_or_bill", module_id: "mod-recurring",
                action_kind: "upsert_module_doc", tier: 1, color_role: "expense_red",
                title: format!("账单 {doc_number} · {vendor} · {}", money(total)),
                currency: book.currency,
                amounts: CardAmounts { subtotal_cents: subtotal, tax_cents: tax, total_cents: total },
                payload,
                default_reasoning: format!("Draft vendor bill for {vendor} (expense {exp_code}, AP {pay_code}, due {due})."),
                extra: json!({ "docId": doc_id, "docType": "bill", "docNumber": doc_number, "dueDate": due,
                               "expenseAccount": exp_code, "payableAccount": pay_code, "taxRate": rate }),
            })
        }
        "recurring_entry" => {
            let direction = opt_str(args, "direction").unwrap_or("expense");
            if !matches!(direction, "expense" | "income") {
                return Err(CoreError::invalid_input(format!(
                    "recurring_entry direction must be 'expense' or 'income', got '{direction}'"
                )));
            }
            let frequency = opt_str(args, "frequency").unwrap_or("monthly");
            if !matches!(frequency, "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly") {
                return Err(CoreError::invalid_input(format!(
                    "unsupported recurring_entry frequency '{frequency}'"
                )));
            }
            let title = opt_str(args, "title")
                .or_else(|| opt_str(args, "name"))
                .or_else(|| opt_str(args, "vendor"))
                .or_else(|| (!memo.is_empty()).then_some(memo))
                .ok_or_else(|| {
                    CoreError::with_recovery(
                        "INVALID_INPUT",
                        "recurring_entry requires 'title' (or 'vendor')",
                        "Pass title, direction (expense|income), frequency, and amount.",
                        None,
                    )
                })?;
            let amount_cents = req_amount_cents(args, "amount")?;
            let gross = opt_bool(args, "amount_is_gross", true);
            let tax_exempt = opt_bool(args, "tax_exempt", false);
            let (subtotal, tax, total, rate) =
                compute_tax_split(conn, book_id, amount_cents, gross, tax_exempt, opt_f64(args, "tax_rate"))?;
            let due = match opt_str(args, "due_date") {
                Some(_) => date_arg(args, "due_date", ctx)?,
                None => date.clone(),
            };
            let cat_ref = opt_str(args, "category_account")
                .or_else(|| opt_str(args, "expense_account"))
                .or_else(|| opt_str(args, "revenue_account"))
                .map(String::from)
                .or_else(|| {
                    if direction == "expense" {
                        match_merchant_rule(conn, book_id, title).ok().flatten().map(|r| r.expense_account_id)
                    } else {
                        None
                    }
                })
                .unwrap_or_else(|| if direction == "income" { "4000".to_string() } else { "9270".to_string() });
            let cat_code = resolve_account_code(conn, book_id, &cat_ref, "category")?;
            let pay_code = resolve_account_code(conn, book_id, opt_str(args, "payment_account").unwrap_or("1000"), "payment")?;
            let day_of_month = args
                .get("day_of_month")
                .and_then(|v| v.as_i64())
                .unwrap_or_else(|| due.get(8..10).and_then(|s| s.parse::<i64>().ok()).unwrap_or(1))
                .clamp(1, 31);
            let month = args.get("month").and_then(|v| v.as_i64()).map(|m| m.clamp(1, 12));
            let active = opt_bool(args, "active", true);
            let vendor = opt_str(args, "vendor").or_else(|| opt_str(args, "vendor_name"));
            let contact_id = match vendor {
                Some(v) => contact_by_name(conn, book_id, v)?,
                None => contact_by_name(conn, book_id, title)?,
            };
            let (doc_id, doc_number) =
                resolve_existing_or_new_doc(conn, book_id, existing_id, "recurring_entry", "rec", "REC", idem)?;
            let summary = format!("Recurring {doc_number} · {title} ({frequency})");
            let color_role = if direction == "income" { "income_green" } else { "expense_red" };
            let dir_cn = if direction == "income" { "收入" } else { "支出" };
            let payload = json!({
                "id": doc_id, "bookId": book_id, "moduleId": "mod-recurring", "docType": "recurring_entry",
                "docNumber": doc_number, "docDate": date, "dueDate": due, "contactId": contact_id,
                "subtotalCents": subtotal, "taxCents": tax, "totalCents": total, "currency": book.currency,
                "summary": summary, "driveFileId": drive,
                "payload": {
                    "name": title,
                    "direction": direction,
                    "frequency": frequency,
                    "dayOfMonth": day_of_month,
                    "month": month,
                    "categoryAccount": cat_code,
                    "paymentAccount": pay_code,
                    "amountIsGross": gross,
                    "taxRateBps": (rate * 10_000.0).round() as i64,
                    "active": active,
                    "vendorName": vendor.unwrap_or(""),
                    "memo": memo
                }
            });
            stage(conn, book_id, args, ctx, StageSpec {
                tool_name: "propose_recurring_or_bill", module_id: "mod-recurring",
                action_kind: "upsert_module_doc", tier: 1, color_role,
                title: format!("经常性{dir_cn} {doc_number} · {title} ({frequency}) · {}", money(total)),
                currency: book.currency,
                amounts: CardAmounts { subtotal_cents: subtotal, tax_cents: tax, total_cents: total },
                payload,
                default_reasoning: format!("Draft {frequency} recurring {direction} template '{title}' (account {cat_code} / {pay_code})."),
                extra: json!({ "docId": doc_id, "docType": "recurring_entry", "docNumber": doc_number,
                               "frequency": frequency, "direction": direction, "nextDueDate": due,
                               "categoryAccount": cat_code, "paymentAccount": pay_code }),
            })
        }
        "reminder" => {
            let title = opt_str(args, "title")
                .or_else(|| (!memo.is_empty()).then_some(memo))
                .or_else(|| opt_str(args, "vendor"))
                .ok_or_else(|| {
                    CoreError::with_recovery(
                        "INVALID_INPUT",
                        "reminder requires 'title'",
                        "Pass title and due_date (YYYY-MM-DD).",
                        None,
                    )
                })?;
            let frequency = opt_str(args, "frequency").unwrap_or("once");
            if !matches!(frequency, "once" | "weekly" | "monthly" | "quarterly" | "yearly") {
                return Err(CoreError::invalid_input(format!(
                    "unsupported reminder frequency '{frequency}'"
                )));
            }
            let priority = opt_str(args, "priority").unwrap_or("important_not_urgent");
            if !matches!(
                priority,
                "urgent_important" | "important_not_urgent" | "urgent_not_important" | "not_urgent_not_important"
            ) {
                return Err(CoreError::invalid_input(format!(
                    "unsupported reminder priority '{priority}'"
                )));
            }
            let lead_days = args.get("lead_days").and_then(|v| v.as_i64()).unwrap_or(7).max(0);
            let due = match opt_str(args, "due_date") {
                Some(_) => date_arg(args, "due_date", ctx)?,
                None => date.clone(),
            };
            let amount_cents = match args.get("amount") {
                Some(v) if !v.is_null() => {
                    let c = parse_amount_cents(v, "amount")?;
                    if c < 0 {
                        return Err(CoreError::with_recovery(
                            "INVALID_AMOUNT",
                            "'amount' cannot be negative",
                            "Use a non-negative estimated amount.",
                            None,
                        ));
                    }
                    c
                }
                _ => 0,
            };
            let active = opt_bool(args, "active", true);
            let vendor = opt_str(args, "vendor");
            let contact_id = match vendor {
                Some(v) => contact_by_name(conn, book_id, v)?,
                None => None,
            };
            let (doc_id, doc_number) =
                resolve_existing_or_new_doc(conn, book_id, existing_id, "reminder", "rem", "REM", idem)?;
            let summary = format!("Reminder {doc_number} · {title}");
            let payload = json!({
                "id": doc_id, "bookId": book_id, "moduleId": "mod-recurring", "docType": "reminder",
                "docNumber": doc_number, "docDate": date, "dueDate": due, "contactId": contact_id,
                "subtotalCents": amount_cents, "taxCents": 0, "totalCents": amount_cents, "currency": book.currency,
                "summary": summary, "driveFileId": drive,
                "payload": {
                    "title": title,
                    "frequency": frequency,
                    "priority": priority,
                    "leadDays": lead_days,
                    "linkedDocId": opt_str(args, "linked_doc_id"),
                    "active": active,
                    "completedAt": Value::Null,
                    "memo": memo
                }
            });
            stage(conn, book_id, args, ctx, StageSpec {
                tool_name: "propose_recurring_or_bill", module_id: "mod-recurring",
                action_kind: "upsert_module_doc", tier: 1, color_role: "neutral",
                title: format!("提醒 {doc_number} · {title} · 到期 {due}"),
                currency: book.currency,
                amounts: CardAmounts { subtotal_cents: amount_cents, tax_cents: 0, total_cents: amount_cents },
                payload,
                default_reasoning: format!("Schedule {frequency} reminder '{title}' due {due} (lead {lead_days}d, {priority})."),
                extra: json!({ "docId": doc_id, "docType": "reminder", "docNumber": doc_number,
                               "dueDate": due, "priority": priority, "frequency": frequency }),
            })
        }
        other => Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("unsupported doc_type '{other}' for mod-recurring"),
            "Use doc_type: 'recurring_entry', 'bill', or 'reminder'.",
            None,
        )),
    }
}

fn open_bills(conn: &DbConn, book_id: &str) -> Result<Vec<ModuleDocView>, CoreError> {
    let ids = conn.query_json_rows(
        r#"SELECT id FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-recurring' AND doc_type = 'bill'
             AND status IN ('draft', 'issued', 'sent', 'partial') AND total_cents > paid_cents
           ORDER BY COALESCE(due_date, doc_date) ASC, doc_date ASC"#,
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

fn bill_vendor_of(doc: &ModuleDocView) -> String {
    doc.payload
        .get("vendorName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn bill_names_match(a: &str, b: &str) -> bool {
    let (a, b) = (a.trim().to_lowercase(), b.trim().to_lowercase());
    !a.is_empty() && !b.is_empty() && (a.contains(&b) || b.contains(&a))
}

fn bill_candidate(doc: &ModuleDocView) -> Value {
    let open = doc.total_cents - doc.paid_cents;
    json!({
        "billId": doc.id,
        "docNumber": doc.doc_number,
        "vendor": bill_vendor_of(doc),
        "openCents": open,
        "open": money(open),
        "dueDate": doc.due_date
    })
}

pub fn propose_pay_bill(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let _ = req_str(args, "idempotency_key")?;
    let date = date_arg(args, "date", ctx)?;
    let pay_acc = resolve_account_code(conn, book_id, opt_str(args, "payment_account").unwrap_or("1000"), "payment")?;
    let drive = opt_str(args, "drive_file_id").map(String::from);
    let amount_opt = match args.get("amount") {
        Some(v) if !v.is_null() => Some(req_amount_cents(args, "amount")?),
        _ => None,
    };

    let (doc, match_basis): (ModuleDocView, String) = if let Some(bill_id) = opt_str(args, "bill_id") {
        let d = get_module_doc(conn, book_id, bill_id)?.ok_or_else(|| {
            CoreError::with_recovery(
                "DOCUMENT_NOT_FOUND",
                format!("bill '{bill_id}' not found"),
                "Find open bills with query_ledger {scope:'documents', module_id:'mod-recurring', doc_type:'bill', open_only:true}.",
                Some("query_ledger"),
            )
        })?;
        if d.doc_type != "bill" {
            return Err(CoreError::invalid_input(format!(
                "document '{bill_id}' has type '{}', expected 'bill'",
                d.doc_type
            )));
        }
        (d, "explicit bill_id".into())
    } else {
        let vendor = opt_str(args, "vendor").or_else(|| opt_str(args, "vendor_name")).unwrap_or("");
        let open_all = open_bills(conn, book_id)?;
        let pool: Vec<&ModuleDocView> = if vendor.is_empty() {
            open_all.iter().collect()
        } else {
            open_all.iter().filter(|d| bill_names_match(&bill_vendor_of(d), vendor)).collect()
        };
        if let Some(amt) = amount_opt {
            let exact: Vec<&ModuleDocView> = pool
                .iter()
                .copied()
                .filter(|d| d.total_cents - d.paid_cents == amt)
                .collect();
            if exact.len() == 1 {
                (exact[0].clone(), format!("unique open bill with balance {}", money(amt)))
            } else if exact.len() > 1 {
                return Err(CoreError::with_recovery(
                    "AMBIGUOUS_BILL_MATCH",
                    format!(
                        "{} open bills have balance {}: {}",
                        exact.len(),
                        money(amt),
                        serde_json::to_string(&exact.iter().map(|d| bill_candidate(d)).collect::<Vec<_>>()).unwrap_or_default()
                    ),
                    "Specify which bill is being paid by passing bill_id.",
                    None,
                ));
            } else if !pool.is_empty() {
                return Err(CoreError::with_recovery(
                    "BILL_MATCH_REQUIRED",
                    format!(
                        "found {} open bill(s) but none with exact open balance {}: {}",
                        pool.len(),
                        money(amt),
                        serde_json::to_string(&pool.iter().map(|d| bill_candidate(d)).collect::<Vec<_>>()).unwrap_or_default()
                    ),
                    "For partial payment or ambiguous match, pass bill_id explicitly.",
                    None,
                ));
            } else {
                return Err(CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    "no open vendor bill matched",
                    "Create the bill first with propose_recurring_or_bill or list bills with query_ledger.",
                    Some("propose_recurring_or_bill"),
                ));
            }
        } else if pool.len() == 1 {
            (pool[0].clone(), "unique open bill".into())
        } else if pool.is_empty() {
            return Err(CoreError::with_recovery(
                "DOCUMENT_NOT_FOUND",
                "no open vendor bill matched",
                "Pass bill_id, or create the bill first with propose_recurring_or_bill.",
                Some("propose_recurring_or_bill"),
            ));
        } else {
            return Err(CoreError::with_recovery(
                "AMBIGUOUS_BILL_MATCH",
                format!(
                    "{} open bills matched: {}",
                    pool.len(),
                    serde_json::to_string(&pool.iter().map(|d| bill_candidate(d)).collect::<Vec<_>>()).unwrap_or_default()
                ),
                "Pass bill_id (and optional amount) to select a specific bill.",
                None,
            ));
        }
    };

    let open = doc.total_cents - doc.paid_cents;
    if !matches!(doc.status.as_str(), "draft" | "issued" | "sent" | "partial") || open <= 0 {
        return Err(CoreError::with_recovery(
            "BILL_NOT_PAYABLE",
            format!("bill {} has status '{}' and open balance {}", doc.doc_number, doc.status, money(open)),
            "Only draft/issued/sent/partial bills with an open balance > 0 can be paid.",
            None,
        ));
    }
    let pay_cents = amount_opt.unwrap_or(open);
    if pay_cents > open {
        return Err(CoreError::with_recovery(
            "OVERPAYMENT",
            format!("payment {} exceeds open balance {} of {}", money(pay_cents), money(open), doc.doc_number),
            "Pay at most the bill's remaining open balance.",
            None,
        ));
    }

    let vendor = bill_vendor_of(&doc);
    let tier = if pay_cents >= LARGE_SETTLEMENT_CENTS { 2 } else { 1 };
    let accrued = doc.posted_transaction_id.is_some();
    let debit_hint = if accrued {
        let ap = doc.payload.get("payableAccount").and_then(|v| v.as_str()).unwrap_or("2100");
        format!("Dr {ap} (AP)")
    } else {
        let exp = doc.payload.get("expenseAccount").and_then(|v| v.as_str()).unwrap_or("9270");
        format!("Dr {exp} (Expense + ITC if eligible)")
    };

    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_pay_bill",
        module_id: "mod-recurring",
        action_kind: "record_doc_payment",
        tier,
        color_role: "expense_red",
        title: format!("付款核销 {} · {} {}", money(pay_cents), doc.doc_number, vendor).trim().to_string(),
        currency: book.currency,
        amounts: CardAmounts { subtotal_cents: pay_cents, tax_cents: 0, total_cents: pay_cents },
        payload: json!({
            "docId": doc.id,
            "docType": "bill",
            "docNumber": doc.doc_number,
            "vendorName": vendor,
            "paymentCents": pay_cents,
            "paymentDate": date,
            "paymentAccount": pay_acc,
            "driveFileId": drive
        }),
        default_reasoning: format!("Pays {} ({match_basis}); {debit_hint} / Cr {pay_acc}.", doc.doc_number),
        extra: json!({
            "kind": "bill_payment",
            "bill": bill_candidate(&doc),
            "matchBasis": match_basis,
            "postingMode": if accrued { "payable_settlement" } else { "direct_expense" },
            "paymentAccount": pay_acc,
            "remainingAfterCents": open - pay_cents
        }),
    })
}

pub fn list_client_map_pins(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    _ctx: &ToolContext,
) -> Result<Value, CoreError> {
    book_profile(conn, book_id)?;
    let status_filter = opt_str(args, "status").unwrap_or("all");
    if !matches!(status_filter, "all" | "ok" | "fail" | "miss" | "pending") {
        return Err(CoreError::invalid_input(format!(
            "unsupported status filter '{status_filter}'; use all, ok, fail, miss, or pending"
        )));
    }
    let role_filter = opt_str(args, "role");

    let all_pins = load_client_map_pins(conn, book_id)?;
    let (ok_count, miss_count, fail_count) = count_client_map_pin_statuses(&all_pins);
    let total_with_address = all_pins.len();

    let filtered: Vec<_> = all_pins
        .into_iter()
        .filter(|p| {
            let role_ok = role_filter
                .map(|r| p.role.eq_ignore_ascii_case(r))
                .unwrap_or(true);
            let status_ok = match status_filter {
                "all" => true,
                "pending" => p.status == "miss" || p.status == "fail",
                other => p.status == other,
            };
            role_ok && status_ok
        })
        .collect();

    Ok(json!({
        "bookId": book_id,
        "count": filtered.len(),
        "totalWithAddress": total_with_address,
        "pendingGeocodeCount": miss_count,
        "counts": {
            "ok": ok_count,
            "miss": miss_count,
            "fail": fail_count
        },
        "pins": filtered
    }))
}

pub fn save_client_geocode(
    conn: &DbConn,
    book_id: &str,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    book_profile(conn, book_id)?;
    let dry_run = opt_bool(args, "dry_run", false);
    let inputs = parse_geocode_inputs(args)?;
    let saved = save_client_geocode_batch(
        conn,
        book_id,
        &inputs,
        &ctx.device_id,
        &ctx.now_iso,
        true,
        dry_run,
    )?;
    Ok(json!({
        "dryRun": dry_run,
        "savedCount": saved.len(),
        "pins": saved,
        "note": if dry_run {
            "Dry run only: validated contacts and coordinates without modifying contacts.geocode_json or OpLog."
        } else {
            "Cached in contacts.geocode_json and queued in OpLog for multi-device sync; ledger balances unchanged."
        }
    }))
}
