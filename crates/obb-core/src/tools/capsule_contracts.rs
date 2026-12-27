//! 用途：合同与报价模块（mod-contracts）新建/编辑合同报价单与一键转正式发票语义工具处理器。

use super::super::common::*;
use super::{contact_by_name, next_doc_number, stable_doc_id};
use crate::errors::CoreError;
use crate::ledger_db::default_sales_tax_rate_for_book;
use crate::module_docs::get_module_doc;
use crate::module_registry::is_module_enabled;
use crate::money::{tax_from_excluded_cents, tax_from_included_cents, Cents};
use crate::sqlite::DbConn;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub fn compute_doc_lines_and_taxes(
    conn: &DbConn,
    book_id: &str,
    raw_lines: &[Value],
    prices_include_tax: bool,
    tax_exempt: bool,
    doc_tax_rate: Option<f64>,
) -> Result<(Vec<Value>, i64, i64, i64, i64, Vec<Value>), CoreError> {
    let (registered, book_rate) = default_sales_tax_rate_for_book(conn, book_id)?;
    let fallback_rate = if tax_exempt {
        0.0
    } else if let Some(r) = doc_tax_rate {
        r.max(0.0)
    } else if registered {
        book_rate
    } else {
        0.0
    };

    let mut lines = Vec::with_capacity(raw_lines.len());
    let mut subtotal = 0i64;
    let mut total_tax = 0i64;
    let mut by_bps: BTreeMap<i64, i64> = BTreeMap::new();

    for (i, l) in raw_lines.iter().enumerate() {
        let desc = opt_str(l, "description").unwrap_or("").to_string();
        let qty = opt_f64(l, "quantity").unwrap_or(1.0);
        if !qty.is_finite() || qty <= 0.0 {
            return Err(CoreError::with_recovery(
                "INVALID_INPUT",
                format!("line {} quantity must be > 0", i + 1),
                "Use a positive quantity.",
                None,
            ));
        }
        let unit = parse_amount_cents(
            l.get("unit_price").unwrap_or(&Value::Null),
            &format!("lines[{i}].unit_price"),
        )?;
        if unit < 0 {
            return Err(CoreError::with_recovery(
                "INVALID_AMOUNT",
                format!("line {} unit_price must be >= 0", i + 1),
                "Use a non-negative unit price.",
                None,
            ));
        }
        let raw_line_cents = (qty * unit as f64).round() as i64;
        let line_rate = if tax_exempt {
            0.0
        } else if let Some(lr) = opt_f64(l, "tax_rate") {
            lr.max(0.0)
        } else {
            fallback_rate
        };
        let bps = (line_rate * 10_000.0).round() as i64;
        let (line_net, line_tax) = if prices_include_tax {
            let t = tax_from_included_cents(Cents(raw_line_cents), line_rate).0;
            (raw_line_cents - t, t)
        } else {
            let t = tax_from_excluded_cents(Cents(raw_line_cents), line_rate).0;
            (raw_line_cents, t)
        };
        subtotal += line_net;
        total_tax += line_tax;
        if line_tax > 0 {
            *by_bps.entry(bps).or_default() += line_tax;
        }
        lines.push(json!({
            "description": desc,
            "lineNote": opt_str(l, "line_note").or_else(|| opt_str(l, "lineNote")).unwrap_or(""),
            "linePrivateNote": opt_str(l, "line_private_note").or_else(|| opt_str(l, "linePrivateNote")).unwrap_or(""),
            "quantity": qty,
            "unitPriceCents": unit,
            "taxRate": line_rate,
            "taxRateBps": bps,
            "taxCents": line_tax,
            "amountCents": line_net,
            "grossCents": line_net + line_tax,
            "amount": money(line_net)
        }));
    }

    let tax_summaries: Vec<Value> = by_bps
        .into_iter()
        .map(|(bps, cents)| {
            let pct = bps as f64 / 100.0;
            json!({
                "rateBps": bps,
                "label": format!("{:.3}%", pct).trim_end_matches('0').trim_end_matches('.').to_string() + "%",
                "taxCents": cents
            })
        })
        .collect();

    let default_bps = (fallback_rate * 10_000.0).round() as i64;
    Ok((lines, subtotal, total_tax, subtotal + total_tax, default_bps, tax_summaries))
}

pub fn propose_contract(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let idem = req_str(args, "idempotency_key")?;
    let customer = req_str(args, "customer")?;
    let date = date_arg(args, "date", ctx)?;
    let valid_days = args.get("valid_days").and_then(|v| v.as_i64()).unwrap_or(30).max(0);
    let valid_until = match opt_str(args, "valid_until").or_else(|| opt_str(args, "due_date")) {
        Some(raw) if !raw.trim().is_empty() => raw.trim().to_string(),
        _ => add_days(&date, valid_days),
    };
    let prices_include_tax = opt_bool(args, "prices_include_tax", false);
    let tax_exempt = opt_bool(args, "tax_exempt", false);

    let raw_lines = args
        .get("lines")
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            CoreError::with_recovery(
                "INVALID_INPUT",
                "contract needs at least one line item",
                "Pass lines: [{description, quantity, unit_price, tax_rate?}]; the kernel computes amounts.",
                None,
            )
        })?;

    let (lines, subtotal, tax, total, default_bps, tax_summaries) = compute_doc_lines_and_taxes(
        conn,
        book_id,
        raw_lines,
        prices_include_tax,
        tax_exempt,
        opt_f64(args, "tax_rate"),
    )?;

    let deposit_bps = args.get("deposit_bps").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 10_000);
    let holdback_bps = args.get("holdback_bps").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 5_000);
    let explicit_deposit_cents = if let Some(v) = args.get("deposit_cents").filter(|v| !v.is_null()) {
        v.as_i64().filter(|&c| c > 0)
    } else if let Some(v) = args.get("deposit_amount").filter(|v| !v.is_null()) {
        Some(parse_amount_cents(v, "deposit_amount")?)
    } else {
        None
    };
    let deposit_cents = match explicit_deposit_cents {
        Some(c) => c.clamp(0, total),
        None => ((total as i128 * deposit_bps as i128 + 5_000) / 10_000) as i64,
    };
    let holdback_cents = ((subtotal as i128 * holdback_bps as i128 + 5_000) / 10_000) as i64;

    let (doc_id, doc_number, prev_invoices) = match opt_str(args, "contract_id") {
        Some(id) => {
            let existing = get_module_doc(conn, book_id, id)?.ok_or_else(|| {
                CoreError::with_recovery(
                    "DOCUMENT_NOT_FOUND",
                    format!("contract '{id}' not found"),
                    "Omit contract_id to create a new contract, or list contracts via query_ledger.",
                    Some("query_ledger"),
                )
            })?;
            let invs = existing.payload.get("convertedInvoiceIds").cloned().unwrap_or_else(|| json!([]));
            (existing.id, existing.doc_number, invs)
        }
        None => (
            stable_doc_id("ctr", book_id, idem),
            next_doc_number(conn, book_id, "contract", "propose_contract", "CTR")?,
            json!([]),
        ),
    };

    let title = opt_str(args, "title")
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("{customer} 服务合同"));
    let summary = format!("Contract {doc_number} · {customer} · {title}");
    let inner_payload = json!({
        "customerName": customer,
        "customerEmail": opt_str(args, "customer_email"),
        "customerPhone": opt_str(args, "customer_phone"),
        "customerAddress": opt_str(args, "customer_address"),
        "title": title,
        "lines": lines,
        "pricesIncludeTax": prices_include_tax,
        "taxRateBps": default_bps,
        "taxSummaries": tax_summaries,
        "depositBps": deposit_bps,
        "depositCents": deposit_cents,
        "holdbackBps": holdback_bps,
        "holdbackCents": holdback_cents,
        "scopeOfWork": opt_str(args, "scope_of_work").unwrap_or(""),
        "terms": opt_str(args, "terms").or_else(|| opt_str(args, "memo")).unwrap_or(""),
        "merchantNote": opt_str(args, "merchant_note").unwrap_or(""),
        "documentLocale": opt_str(args, "document_locale").unwrap_or("zh"),
        "convertedInvoiceIds": prev_invoices,
    });

    let payload = json!({
        "id": doc_id,
        "bookId": book_id,
        "moduleId": "mod-contracts",
        "docType": "contract",
        "docNumber": doc_number,
        "docDate": date,
        "dueDate": valid_until,
        "contactId": contact_by_name(conn, book_id, customer)?,
        "subtotalCents": subtotal,
        "taxCents": tax,
        "totalCents": total,
        "currency": book.currency,
        "summary": summary,
        "payload": inner_payload
    });

    stage(conn, book_id, args, ctx, StageSpec {
        tool_name: "propose_contract",
        module_id: "mod-contracts",
        action_kind: "upsert_module_doc",
        tier: 1,
        color_role: "income_green",
        title: format!("合同/报价 {doc_number} · {customer} · {}", money(total)),
        currency: book.currency.clone(),
        amounts: CardAmounts { subtotal_cents: subtotal, tax_cents: tax, total_cents: total },
        payload,
        default_reasoning: format!(
            "Contract/Quote {doc_number} for {customer} ({title}): subtotal {}, tax {}, total {}. Issue/sign to lock terms; convert to invoice when billing.",
            money(subtotal), money(tax), money(total)
        ),
        extra: json!({
            "contractId": doc_id,
            "docNumber": doc_number,
            "depositCents": deposit_cents,
            "holdbackCents": holdback_cents,
            "taxSummaries": inner_payload["taxSummaries"]
        }),
    })
}

/// Converts a contract/estimate into a draft invoice (100% full, deposit %, or custom milestone %).
pub fn convert_contract_to_invoice(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    if !is_module_enabled(conn, book_id, "mod-invoicing")? {
        return Err(CoreError::with_recovery(
            "MODULE_NOT_ENABLED",
            "mod-invoicing must be enabled to convert a contract into an invoice",
            "Enable mod-invoicing first via propose_module_toggle.",
            Some("propose_module_toggle"),
        ));
    }
    let cid = req_str(args, "contract_id")?;
    let ctr = get_module_doc(conn, book_id, cid)?.ok_or_else(|| {
        CoreError::not_found("DOCUMENT_NOT_FOUND", format!("contract '{cid}' not found"))
    })?;
    if ctr.doc_type != "contract" {
        return Err(CoreError::invalid_input(format!("document '{cid}' is not a contract")));
    }

    let cp = &ctr.payload;
    let customer = cp.get("customerName").and_then(|v| v.as_str()).unwrap_or("Customer");
    let stage_mode = opt_str(args, "billing_stage").or_else(|| opt_str(args, "mode")).unwrap_or("full"); // "full" | "deposit" | "progress"
    let fixed_deposit_cents = if stage_mode == "deposit" {
        args.get("deposit_cents")
            .and_then(|v| v.as_i64())
            .or_else(|| cp.get("depositCents").and_then(|v| v.as_i64()))
            .filter(|&c| c > 0)
    } else {
        None
    };
    let cp_deposit_bps = cp.get("depositBps").and_then(|v| v.as_i64()).filter(|&b| b > 0);
    let ratio_bps = match stage_mode {
        "deposit" => {
            if let Some(dc) = fixed_deposit_cents {
                if cp_deposit_bps.is_none() && ctr.total_cents > 0 {
                    ((dc as i128 * 10_000 + ctr.total_cents as i128 / 2) / ctr.total_cents as i128)
                        .clamp(1, 10_000) as i64
                } else {
                    cp_deposit_bps.unwrap_or(3_000)
                }
            } else {
                cp_deposit_bps.unwrap_or(3_000)
            }
        }
        "progress" => args.get("percent_bps").and_then(|v| v.as_i64()).unwrap_or(5_000).clamp(100, 10_000),
        _ => args.get("percent_bps").and_then(|v| v.as_i64()).unwrap_or(10_000).clamp(100, 10_000),
    };
    let use_fixed_deposit_total = stage_mode == "deposit" && fixed_deposit_cents.is_some() && cp_deposit_bps.is_none() && ctr.total_cents > 0;

    // Prevent overbilling: sum all non-void invoices already linked to this contract
    let linked_inv_rows = conn.query_json_rows(
        r#"SELECT id, total_cents, payload_json FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-invoicing' AND doc_type = 'invoice' AND status != 'void'"#,
        &[book_id.into()],
    )?;
    let mut linked_ids: std::collections::HashSet<String> = cp
        .get("convertedInvoiceIds")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let mut already_billed_cents = 0i64;
    for r in &linked_inv_rows {
        let inv_id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let pj: Value = serde_json::from_str(r.get("payload_json").and_then(|v| v.as_str()).unwrap_or("{}")).unwrap_or_default();
        let belongs = linked_ids.contains(inv_id)
            || pj.get("contractId").and_then(|v| v.as_str()) == Some(ctr.id.as_str());
        if belongs {
            linked_ids.insert(inv_id.to_string());
            already_billed_cents += r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        }
    }

    let src_lines = cp.get("lines").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut inv_lines = Vec::new();
    let prices_inc = cp.get("pricesIncludeTax").and_then(|v| v.as_bool()).unwrap_or(false);
    let pct_label = format!("{:.2}", ratio_bps as f64 / 100.0).trim_end_matches('0').trim_end_matches('.').to_string();
    let stage_prefix = if ratio_bps == 10_000 && !use_fixed_deposit_total {
        String::new()
    } else if stage_mode == "deposit" {
        if use_fixed_deposit_total {
            format!("[定金 {}] ", money(fixed_deposit_cents.unwrap_or(0)))
        } else {
            format!("[定金 {pct_label}%] ")
        }
    } else {
        format!("[进度款 {pct_label}%] ")
    };

    if use_fixed_deposit_total {
        // Allocate exact fixed deposit amount proportionally across contract line totals (gross-inclusive so sum == depositCents)
        let target_dep = fixed_deposit_cents.unwrap_or(0);
        if !src_lines.is_empty() {
            let line_grosses: Vec<i64> = src_lines
                .iter()
                .map(|l| {
                    l.get("grossCents")
                        .and_then(|v| v.as_i64())
                        .or_else(|| {
                            let amt = l.get("amountCents").and_then(|v| v.as_i64()).unwrap_or(0);
                            let tx = l.get("taxCents").and_then(|v| v.as_i64()).unwrap_or(0);
                            Some(amt + tx)
                        })
                        .unwrap_or(0)
                })
                .collect();
            let sum_gross: i64 = line_grosses.iter().sum::<i64>().max(1);
            let mut allocated: Vec<i64> = line_grosses
                .iter()
                .map(|&g| ((target_dep as i128 * g as i128 + sum_gross as i128 / 2) / sum_gross as i128) as i64)
                .collect();
            let diff = target_dep - allocated.iter().sum::<i64>();
            if diff != 0 {
                if let Some((max_i, _)) = line_grosses.iter().enumerate().max_by_key(|(_, &g)| g) {
                    allocated[max_i] += diff;
                }
            }
            for (l, alloc_gross) in src_lines.iter().zip(allocated.into_iter()) {
                let desc = l.get("description").and_then(|v| v.as_str()).unwrap_or("合同项目");
                let mut item = json!({
                    "description": format!("{stage_prefix}{desc}"),
                    "quantity": 1,
                    "unit_price": Cents(alloc_gross).to_fixed2(),
                    "line_note": l.get("lineNote").and_then(|v| v.as_str()).unwrap_or("")
                });
                if let Some(r) = l.get("taxRate").and_then(|v| v.as_f64()) {
                    item["tax_rate"] = json!(r);
                }
                inv_lines.push(item);
            }
        } else {
            let eff_rate = if ctr.subtotal_cents > 0 { ctr.tax_cents as f64 / ctr.subtotal_cents as f64 } else { 0.0 };
            inv_lines.push(json!({
                "description": format!("{stage_prefix}{} {}", ctr.doc_number, cp.get("title").and_then(|v| v.as_str()).unwrap_or("")),
                "quantity": 1,
                "unit_price": Cents(target_dep).to_fixed2(),
                "tax_rate": eff_rate
            }));
        }
    } else if !src_lines.is_empty() {
        for l in &src_lines {
            let qty = l.get("quantity").and_then(|v| v.as_f64()).unwrap_or(1.0);
            let unit_c = l.get("unitPriceCents").and_then(|v| v.as_i64()).unwrap_or(0);
            let desc = l.get("description").and_then(|v| v.as_str()).unwrap_or("合同项目");
            let orig_note = l.get("lineNote").and_then(|v| v.as_str()).unwrap_or("");
            if ratio_bps == 10_000 {
                let mut item = json!({
                    "description": desc,
                    "quantity": qty,
                    "unit_price": Cents(unit_c).to_fixed2(),
                    "line_note": orig_note
                });
                if let Some(r) = l.get("taxRate").and_then(|v| v.as_f64()) {
                    item["tax_rate"] = json!(r);
                }
                inv_lines.push(item);
            } else {
                // Scale by line total (not unit price) so large quantities never amplify rounding error
                let base_line_total = if prices_inc {
                    l.get("grossCents")
                        .and_then(|v| v.as_i64())
                        .unwrap_or_else(|| (qty * unit_c as f64).round() as i64)
                } else {
                    l.get("amountCents")
                        .and_then(|v| v.as_i64())
                        .unwrap_or_else(|| (qty * unit_c as f64).round() as i64)
                };
                let scaled_line_total = ((base_line_total as i128 * ratio_bps as i128 + 5_000) / 10_000) as i64;
                let qty_note = if (qty - 1.0).abs() > 1e-6 {
                    if orig_note.is_empty() { format!("原数量 {qty}") } else { format!("{orig_note} · 原数量 {qty}") }
                } else {
                    orig_note.to_string()
                };
                let mut item = json!({
                    "description": format!("{stage_prefix}{desc}"),
                    "quantity": 1,
                    "unit_price": Cents(scaled_line_total).to_fixed2(),
                    "line_note": qty_note
                });
                if let Some(r) = l.get("taxRate").and_then(|v| v.as_f64()) {
                    item["tax_rate"] = json!(r);
                }
                inv_lines.push(item);
            }
        }
    } else {
        let base_sub = ((ctr.subtotal_cents as i128 * ratio_bps as i128 + 5_000) / 10_000) as i64;
        let eff_rate = if ctr.subtotal_cents > 0 { ctr.tax_cents as f64 / ctr.subtotal_cents as f64 } else { 0.0 };
        inv_lines.push(json!({
            "description": format!("{stage_prefix}{} {}", ctr.doc_number, cp.get("title").and_then(|v| v.as_str()).unwrap_or("")),
            "quantity": 1,
            "unit_price": Cents(base_sub).to_fixed2(),
            "tax_rate": eff_rate
        }));
    }

    let inv_prices_inc = if use_fixed_deposit_total { true } else { prices_inc };
    let (_, _, _, new_inv_total, _, _) = compute_doc_lines_and_taxes(
        conn,
        book_id,
        &inv_lines,
        inv_prices_inc,
        false,
        None,
    )?;
    if ctr.total_cents > 0 && already_billed_cents + new_inv_total > ctr.total_cents {
        let remaining = (ctr.total_cents - already_billed_cents).max(0);
        return Err(CoreError::with_recovery(
            crate::errors::CODE_CONTRACT_OVERBILLED,
            format!(
                "converting contract {} would bill {} (already billed {}, contract total {}, remaining {})",
                ctr.doc_number,
                money(already_billed_cents + new_inv_total),
                money(already_billed_cents),
                money(ctr.total_cents),
                money(remaining)
            ),
            "Reduce the billing percentage or void a previous draft invoice linked to this contract.",
            None,
        ));
    }

    let inv_date = date_arg(args, "date", ctx)?;
    let mut inv_args = json!({
        "idempotency_key": req_str(args, "idempotency_key")?,
        "dry_run": opt_bool(args, "dry_run", false),
        "customer": customer,
        "date": inv_date,
        "lines": inv_lines,
        "prices_include_tax": inv_prices_inc,
        "contract_id": ctr.id,
        "notes": cp.get("terms").and_then(|v| v.as_str()).unwrap_or(""),
        "document_locale": cp.get("documentLocale").and_then(|v| v.as_str()).unwrap_or("zh"),
        "reasoning": format!("Converted from contract {} ({})", ctr.doc_number, stage_mode),
        "source_ref": format!("contract:{}", ctr.id)
    });
    if let Some(em) = cp.get("customerEmail").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        inv_args["customer_email"] = json!(em);
    }
    super::propose_invoice(conn, book_id, &inv_args, ctx)
}
