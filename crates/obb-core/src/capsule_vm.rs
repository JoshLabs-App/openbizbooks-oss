//! 用途：通用声明式五合一胶囊虚拟机（整数分安全公式求值、通用单据语义工具执行与复式入账规则编译）。

use crate::errors::{CoreError, CODE_CAPSULE_INVALID};
use crate::ledger_db::{
    default_sales_tax_rate_for_book, resolve_account_meta, JournalEntryInput, JournalLineInput,
};
use crate::module_docs::{get_module_doc, ModuleDocView};
use crate::module_registry::get_module_record;
use crate::money::{tax_from_excluded_cents, Cents};
use crate::sqlite::DbConn;
use crate::taxpack::sha256_hex;
use crate::tools::common::{
    add_days, book_profile, date_arg, money, opt_bool, opt_f64, opt_str, parse_amount_cents,
    req_str, row_str, stage, CardAmounts, StageSpec, ToolContext,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub const DECLARATIVE_HANDLERS: &[&str] = &["capsule.propose_doc", "capsule.query_docs"];

pub fn is_declarative_handler(handler: &str) -> bool {
    DECLARATIVE_HANDLERS.contains(&handler)
}

/// Deterministic integer-cents formula evaluator (zero floating-point accumulation).
/// Supported forms: integer literals, bound variables, `add(a,b,...)`, `sub(a,b)`,
/// `max(a,b)`, `min(a,b)`, `bps(base, rate_bps)`, `tax(base)`, plus fallback to
/// `wheel_sandbox::eval_wheel_expr` for infix arithmetic and advanced functions
/// (`pct`, `mul_bps`, `div_bps`, `tax_inc`, `tax_exc`, `rem`, `pmt`, `abs`).
pub fn eval_formula_cents(
    expr: &str,
    vars: &HashMap<String, i64>,
    default_tax_rate: f64,
    depth: usize,
) -> Result<i64, CoreError> {
    if depth > 8 {
        return Err(CoreError::with_recovery(
            CODE_CAPSULE_INVALID,
            "formula nesting depth exceeded limit (8)",
            "Flatten nested capsule formulas into sequential named variables.",
            None,
        ));
    }
    let s = expr.trim();
    if s.is_empty() {
        return Ok(0);
    }
    if let Ok(lit) = s.parse::<i64>() {
        return Ok(lit);
    }
    if let Some(val) = vars.get(s) {
        return Ok(*val);
    }
    if let Some((fn_name, body)) = is_single_legacy_call(s) {
        let args = split_top_args(body);
        let mut vals = Vec::with_capacity(args.len());
        for a in &args {
            vals.push(eval_formula_cents(a, vars, default_tax_rate, depth + 1)?);
        }
        return match fn_name {
            "add" => vals.into_iter().try_fold(0i64, |acc, x| {
                acc.checked_add(x)
                    .ok_or_else(|| CoreError::new(CODE_CAPSULE_INVALID, "integer overflow in add()"))
            }),
            "sub" if vals.len() == 2 => vals[0]
                .checked_sub(vals[1])
                .ok_or_else(|| CoreError::new(CODE_CAPSULE_INVALID, "integer overflow in sub()")),
            "max" if vals.len() == 2 => Ok(vals[0].max(vals[1])),
            "min" if vals.len() == 2 => Ok(vals[0].min(vals[1])),
            "bps" if vals.len() == 2 => {
                let prod = (vals[0] as i128) * (vals[1] as i128);
                let rounded = if prod >= 0 {
                    (prod + 5_000) / 10_000
                } else {
                    (prod - 5_000) / 10_000
                };
                Ok(rounded as i64)
            }
            "tax" if vals.len() == 1 => Ok(tax_from_excluded_cents(Cents(vals[0]), default_tax_rate).0),
            other => Err(CoreError::with_recovery(
                CODE_CAPSULE_INVALID,
                format!("unsupported formula call '{other}' with {} arg(s)", vals.len()),
                "Supported functions: add(a,b,...), sub(a,b), bps(base,rate_bps), tax(base), max(a,b), min(a,b).",
                None,
            )),
        };
    }

    let mut env: HashMap<String, i128> = vars.iter().map(|(k, v)| (k.clone(), *v as i128)).collect();
    env.entry("default_tax_rate_bps".to_string())
        .or_insert_with(|| (default_tax_rate * 10_000.0).round() as i128);
    crate::wheel_sandbox::eval_wheel_expr(s, &env).map_err(|mut err| {
        err.code = CODE_CAPSULE_INVALID.to_string();
        err
    })
}

fn is_single_legacy_call(s: &str) -> Option<(&str, &str)> {
    let (fn_name, rest) = s.split_once('(')?;
    let fn_trimmed = fn_name.trim();
    if !matches!(fn_trimmed, "add" | "sub" | "max" | "min" | "bps" | "tax") {
        return None;
    }
    let body = rest.strip_suffix(')')?;
    let mut depth = 0i32;
    for ch in body.chars() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return None;
                }
            }
            _ => {}
        }
    }
    if depth != 0 {
        return None;
    }
    Some((fn_trimmed, body))
}

fn split_top_args(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    for (idx, ch) in s.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => {
                out.push(s[start..idx].trim());
                start = idx + 1;
            }
            _ => {}
        }
    }
    let tail = s[start..].trim();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

fn next_capsule_doc_number(
    conn: &DbConn,
    book_id: &str,
    doc_type: &str,
    tool_name: &str,
    prefix: &str,
) -> Result<String, CoreError> {
    let mut max_n = 0i64;
    let parse = |s: &str| -> i64 {
        s.strip_prefix(&format!("{prefix}-"))
            .and_then(|n| n.parse::<i64>().ok())
            .unwrap_or(0)
    };
    for r in conn.query_json_rows(
        "SELECT doc_number FROM jm_module_docs WHERE book_id = ? AND doc_type = ?",
        &[book_id.into(), doc_type.into()],
    )? {
        max_n = max_n.max(parse(&row_str(&r, "doc_number")));
    }
    for r in conn.query_json_rows(
        "SELECT payload_json FROM ai_proposals WHERE book_id = ? AND tool_name = ? AND status = 'pending'",
        &[book_id.into(), tool_name.into()],
    )? {
        let p: Value = serde_json::from_str(&row_str(&r, "payload_json")).unwrap_or_default();
        if let Some(n) = p.get("docNumber").and_then(|v| v.as_str()) {
            max_n = max_n.max(parse(n));
        }
    }
    Ok(format!("{prefix}-{:04}", max_n + 1))
}

fn render_template(tpl: &str, doc_number: &str, payload: &Map<String, Value>) -> String {
    let mut out = tpl.replace("{{docNumber}}", doc_number);
    for (k, v) in payload {
        let rep = match v {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => b.to_string(),
            _ => continue,
        };
        out = out.replace(&format!("{{{{payload.{k}}}}}"), &rep);
        out = out.replace(&format!("{{{{{k}}}}}"), &rep);
    }
    out.trim().to_string()
}

/// Executes a capsule-injected declarative tool (`capsule.propose_doc` or `capsule.query_docs`).
pub fn call_declarative_capsule_tool(
    conn: &DbConn,
    book_id: &str,
    module_id: &str,
    tool_spec: &Value,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let handler = tool_spec.get("handler").and_then(|v| v.as_str()).unwrap_or("");
    let rec = get_module_record(conn, book_id, module_id)?.ok_or_else(|| {
        CoreError::not_found("MODULE_NOT_ENABLED", format!("module '{module_id}' not installed"))
    })?;
    match handler {
        "capsule.query_docs" => {
            let status_filter = opt_str(args, "status");
            let docs = crate::module_docs::list_module_docs(conn, book_id, Some(module_id), status_filter)?;
            let total_cents: i64 = docs.iter().map(|d| d.total_cents).sum();
            let open_cents: i64 = docs
                .iter()
                .filter(|d| matches!(d.status.as_str(), "issued" | "sent" | "partial"))
                .map(|d| d.total_cents - d.paid_cents)
                .sum();
            Ok(json!({
                "moduleId": module_id,
                "count": docs.len(),
                "totals": { "totalCents": total_cents, "openCents": open_cents },
                "items": docs
            }))
        }
        "capsule.propose_doc" => {
            propose_declarative_doc(conn, book_id, &rec.manifest, &rec.views, module_id, tool_spec, args, ctx)
        }
        other => Err(CoreError::invalid_input(format!("unsupported capsule handler '{other}'"))),
    }
}

#[allow(clippy::too_many_arguments)]
fn propose_declarative_doc(
    conn: &DbConn,
    book_id: &str,
    manifest: &Value,
    views: &Value,
    module_id: &str,
    tool_spec: &Value,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let tool_name = tool_spec.get("name").and_then(|v| v.as_str()).unwrap_or("propose_capsule_doc");
    let idem = req_str(args, "idempotency_key")?;
    let doc_schemas = manifest
        .get("docSchema")
        .and_then(|v| v.as_object())
        .ok_or_else(|| CoreError::new(CODE_CAPSULE_INVALID, "capsule manifest missing docSchema"))?;

    let doc_type = tool_spec
        .get("docType")
        .and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| doc_schemas.keys().next().cloned())
        .ok_or_else(|| CoreError::new(CODE_CAPSULE_INVALID, "capsule declares no docTypes"))?;

    let dt_spec = doc_schemas.get(&doc_type).ok_or_else(|| {
        CoreError::new(CODE_CAPSULE_INVALID, format!("docType '{doc_type}' not in schema.json"))
    })?;

    let doc_date = date_arg(args, "date", ctx)?;
    let terms_days = args
        .get("terms_days")
        .and_then(|v| v.as_i64())
        .or_else(|| dt_spec.get("defaultTermsDays").and_then(|v| v.as_i64()));
    let due_date = match opt_str(args, "due_date") {
        Some(_) => Some(date_arg(args, "due_date", ctx)?),
        None => terms_days.map(|d| add_days(&doc_date, d.max(0))),
    };

    let mut vars: HashMap<String, i64> = HashMap::new();
    let mut doc_payload = Map::new();
    let mut primary_money_cents: Option<i64> = None;

    if let Some(fields) = dt_spec.get("fields").and_then(|v| v.as_object()) {
        for (fname, fspec) in fields {
            let ftype = fspec.get("type").and_then(|v| v.as_str()).unwrap_or("string");
            let required = fspec.get("required").and_then(|v| v.as_bool()).unwrap_or(false);
            let raw_val = args.get(fname).or_else(|| fspec.get("default"));

            match ftype {
                "money" | "money_cents" => {
                    if let Some(v) = raw_val.filter(|x| !x.is_null()) {
                        let c = parse_amount_cents(v, fname)?;
                        if c < 0 {
                            return Err(CoreError::invalid_input(format!("'{fname}' must be >= 0")));
                        }
                        let cents_key = if fname.ends_with("_cents") || fname.ends_with("Cents") {
                            fname.clone()
                        } else {
                            format!("{fname}_cents")
                        };
                        vars.insert(fname.clone(), c);
                        vars.insert(cents_key.clone(), c);
                        doc_payload.insert(fname.clone(), json!(money(c)));
                        doc_payload.insert(cents_key, json!(c));
                        if primary_money_cents.is_none() {
                            primary_money_cents = Some(c);
                        }
                    } else if required {
                        return Err(CoreError::with_recovery(
                            "INVALID_INPUT",
                            format!("missing required money field '{fname}'"),
                            format!("Pass '{fname}' as a major-unit decimal string, e.g. \"1000.00\"."),
                            None,
                        ));
                    }
                }
                "integer" | "bps" => {
                    if let Some(v) = raw_val.filter(|x| !x.is_null()) {
                        let iv = v
                            .as_i64()
                            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
                            .ok_or_else(|| CoreError::invalid_input(format!("'{fname}' must be an integer")))?;
                        vars.insert(fname.clone(), iv);
                        doc_payload.insert(fname.clone(), json!(iv));
                    } else if required {
                        return Err(CoreError::invalid_input(format!("missing required integer '{fname}'")));
                    }
                }
                "boolean" => {
                    let bv = raw_val.and_then(|v| v.as_bool()).unwrap_or(false);
                    vars.insert(fname.clone(), i64::from(bv));
                    doc_payload.insert(fname.clone(), json!(bv));
                }
                "array" if fname == "lines" => {
                    if let Some(arr) = raw_val.and_then(|v| v.as_array()) {
                        let mut lines_out = Vec::with_capacity(arr.len());
                        let mut sum = 0i64;
                        for (i, l) in arr.iter().enumerate() {
                            let desc = opt_str(l, "description").unwrap_or("").to_string();
                            let qty = opt_f64(l, "quantity").unwrap_or(1.0);
                            if !qty.is_finite() || qty <= 0.0 {
                                return Err(CoreError::invalid_input(format!("lines[{i}].quantity must be > 0")));
                            }
                            let unit = parse_amount_cents(
                                l.get("unit_price").unwrap_or(&Value::Null),
                                &format!("lines[{i}].unit_price"),
                            )?;
                            let amt = (qty * unit as f64).round() as i64;
                            sum += amt;
                            lines_out.push(json!({
                                "description": desc,
                                "quantity": qty,
                                "unitPriceCents": unit,
                                "amountCents": amt,
                                "amount": money(amt)
                            }));
                        }
                        vars.insert("lines_subtotal_cents".into(), sum);
                        doc_payload.insert("lines".into(), Value::Array(lines_out));
                    } else if required {
                        return Err(CoreError::invalid_input("missing required 'lines' array"));
                    }
                }
                _ => {
                    if let Some(v) = raw_val.filter(|x| !x.is_null()) {
                        let sv = v
                            .as_str()
                            .map(str::trim)
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string());
                        if required && sv.is_empty() {
                            return Err(CoreError::invalid_input(format!("missing required field '{fname}'")));
                        }
                        doc_payload.insert(fname.clone(), json!(sv));
                    } else if required {
                        return Err(CoreError::invalid_input(format!("missing required field '{fname}'")));
                    }
                }
            }
        }
    }

    let (tax_reg, book_rate) = default_sales_tax_rate_for_book(conn, book_id)?;
    let tax_exempt = opt_bool(args, "tax_exempt", false);
    let default_rate = if tax_exempt || !tax_reg {
        0.0
    } else if let Some(r) = opt_f64(args, "tax_rate") {
        r.clamp(0.0, 1.0)
    } else {
        book_rate
    };
    vars.insert("book_tax_rate_bps".into(), (default_rate * 10_000.0).round() as i64);

    if let Some(formulas) = dt_spec.get("formulas").and_then(|v| v.as_object()) {
        let mut pending: Vec<(String, String)> = formulas
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
            .collect();
        while !pending.is_empty() {
            let mut progressed = false;
            let mut next_pending = Vec::new();
            let mut last_err: Option<CoreError> = None;
            for (k, expr) in pending {
                match eval_formula_cents(&expr, &vars, default_rate, 0) {
                    Ok(c) => {
                        vars.insert(k.clone(), c);
                        doc_payload.insert(k, json!(c));
                        progressed = true;
                    }
                    Err(e) => {
                        last_err = Some(e);
                        next_pending.push((k, expr));
                    }
                }
            }
            if !progressed {
                return Err(last_err.unwrap_or_else(|| {
                    CoreError::new(CODE_CAPSULE_INVALID, "unresolved formula dependency")
                }));
            }
            pending = next_pending;
        }
    }

    let subtotal_cents = vars
        .get("subtotal_cents")
        .copied()
        .or_else(|| vars.get("lines_subtotal_cents").copied())
        .or(primary_money_cents)
        .unwrap_or(0);
    let taxable = dt_spec.get("taxable").and_then(|v| v.as_bool()).unwrap_or(false);
    let tax_cents = vars.get("tax_cents").copied().unwrap_or_else(|| {
        if taxable {
            tax_from_excluded_cents(Cents(subtotal_cents), default_rate).0
        } else {
            0
        }
    });
    let total_cents = vars
        .get("total_cents")
        .copied()
        .unwrap_or(subtotal_cents + tax_cents);
    if total_cents <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_AMOUNT",
            "computed document total_cents must be > 0",
            "Pass a positive amount or line items.",
            None,
        ));
    }

    let prefix = dt_spec.get("docPrefix").and_then(|v| v.as_str()).unwrap_or("DOC");
    let (doc_id, doc_number) = match opt_str(args, "doc_id") {
        Some(existing_id) => {
            let existing = get_module_doc(conn, book_id, existing_id)?.ok_or_else(|| {
                CoreError::not_found("DOCUMENT_NOT_FOUND", format!("document '{existing_id}' not found"))
            })?;
            if existing.is_locked || existing.status != "draft" {
                return Err(CoreError::issued_document_locked(format!(
                    "document '{}' is '{}' and locked",
                    existing.doc_number, existing.status
                )));
            }
            (existing.id, existing.doc_number)
        }
        None => (
            format!(
                "{}_{}",
                doc_type,
                &sha256_hex(format!("{book_id}:{module_id}:{idem}").as_bytes())[..16]
            ),
            next_capsule_doc_number(conn, book_id, &doc_type, tool_name, prefix)?,
        ),
    };

    let contact_name = opt_str(args, "customer")
        .or_else(|| opt_str(args, "counterparty"))
        .or_else(|| doc_payload.get("customerName").and_then(|v| v.as_str()));
    let contact_id = match contact_name {
        Some(name) if !name.is_empty() => conn.query_string(
            "SELECT id FROM contacts WHERE book_id = ? AND lower(name) = lower(?) LIMIT 1",
            &[book_id.into(), name.into()],
        )?,
        _ => None,
    };

    let card_tpl = views
        .get("cards")
        .and_then(|c| c.get(&doc_type))
        .and_then(|c| c.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("{{docNumber}}");
    let title = render_template(card_tpl, &doc_number, &doc_payload);
    let color_role = dt_spec.get("colorRole").and_then(|v| v.as_str()).unwrap_or("income_green");
    let issue_on_approve = dt_spec.get("issueOnApprove").and_then(|v| v.as_bool()).unwrap_or(false);
    let tier = tool_spec.get("tier").and_then(|v| v.as_i64()).unwrap_or(1);
    let summary = opt_str(args, "memo").map(String::from).unwrap_or_else(|| title.clone());

    let upsert_payload = json!({
        "id": doc_id,
        "bookId": book_id,
        "moduleId": module_id,
        "docType": doc_type,
        "docNumber": doc_number,
        "docDate": doc_date,
        "dueDate": due_date,
        "contactId": contact_id,
        "subtotalCents": subtotal_cents,
        "taxCents": tax_cents,
        "totalCents": total_cents,
        "currency": book.currency,
        "summary": summary,
        "payload": Value::Object(doc_payload.clone()),
        "issueOnApprove": issue_on_approve,
    });

    stage(
        conn,
        book_id,
        args,
        ctx,
        StageSpec {
            tool_name,
            module_id,
            action_kind: "upsert_module_doc",
            tier,
            color_role,
            title: format!("{title} · ${}", money(total_cents)),
            amounts: CardAmounts {
                subtotal_cents,
                tax_cents,
                total_cents,
            },
            currency: book.currency,
            payload: upsert_payload,
            default_reasoning: format!(
                "{} ({}) computed deterministically by capsule VM '{}' (total ${}).",
                doc_number,
                doc_type,
                module_id,
                money(total_cents)
            ),
            extra: json!({
                "docId": doc_id,
                "docNumber": doc_number,
                "docType": doc_type,
                "issueOnApprove": issue_on_approve,
                "computed": doc_payload,
            }),
        },
    )
}

/// Compiles declarative `posting` rules from `module_registry` into a balanced `JournalEntryInput`.
pub fn compile_declarative_posting(
    conn: &DbConn,
    doc: &ModuleDocView,
    next_version: i64,
) -> Result<Option<JournalEntryInput>, CoreError> {
    let Some(raw_rules) = conn.query_string(
        "SELECT posting_rules_json FROM module_registry WHERE book_id = ? AND module_id = ?",
        &[doc.book_id.as_str().into(), doc.module_id.as_str().into()],
    )? else {
        return Ok(None);
    };
    let posting_rules: Value = serde_json::from_str(&raw_rules).unwrap_or_else(|_| json!({}));
    let rule_key = format!("{}.issue", doc.doc_type);
    let Some(rule) = posting_rules.get(&rule_key).or_else(|| posting_rules.get("issue")) else {
        return Ok(None);
    };

    let mut vars: HashMap<String, i64> = HashMap::new();
    vars.insert("subtotal_cents".into(), doc.subtotal_cents);
    vars.insert("tax_cents".into(), doc.tax_cents);
    vars.insert("total_cents".into(), doc.total_cents);
    vars.insert("paid_cents".into(), doc.paid_cents);
    if let Some(obj) = doc.payload.as_object() {
        for (k, v) in obj {
            if let Some(iv) = v.as_i64() {
                vars.insert(k.clone(), iv);
                vars.insert(format!("payload.{k}"), iv);
            }
        }
    }

    let resolve_acc = |spec: &Value| -> Result<String, CoreError> {
        let code = spec
            .get("account")
            .and_then(|v| v.as_str())
            .ok_or_else(|| CoreError::new(CODE_CAPSULE_INVALID, "posting line missing 'account'"))?;
        if resolve_account_meta(conn, &doc.book_id, code).is_ok() {
            return Ok(code.to_string());
        }
        if let Some(fb) = spec.get("fallbackAccount").and_then(|v| v.as_str()) {
            if resolve_account_meta(conn, &doc.book_id, fb).is_ok() {
                return Ok(fb.to_string());
            }
        }
        Err(CoreError::with_recovery(
            "ACCOUNT_NOT_FOUND",
            format!("capsule posting references missing account '{code}'"),
            "Use standard chart codes: 1000(Bank), 1100(AR), 1200(ITC), 2000(Card), 2100(AP), 2200(SalesTax), 3000(Equity), 4000(Revenue), 8523/8810/8811/9060/9281/9270(Expense), or provide fallbackAccount.",
            None,
        ))
    };

    let mut lines = Vec::new();
    for (is_debit, arr_key) in [(true, "debit"), (false, "credit")] {
        if let Some(arr) = rule.get(arr_key).and_then(|v| v.as_array()) {
            for item in arr {
                let expr = item
                    .get("amount")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| CoreError::new(CODE_CAPSULE_INVALID, "posting line missing 'amount'"))?;
                let cents = eval_formula_cents(expr, &vars, 0.0, 0)?;
                if cents == 0 {
                    continue;
                }
                if cents < 0 {
                    return Err(CoreError::new(
                        CODE_CAPSULE_INVALID,
                        format!("posting line '{expr}' evaluated to negative {cents} cents"),
                    ));
                }
                let account = resolve_acc(item)?;
                let desc = item
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("{} {}", doc.doc_type, doc.doc_number));
                lines.push(JournalLineInput {
                    id: None,
                    account,
                    debit_cents: if is_debit { cents } else { 0 },
                    credit_cents: if is_debit { 0 } else { cents },
                    tax_code: String::new(),
                    tax_rate_bps: 0,
                    report_line_at_entry: String::new(),
                    contact_id: doc.contact_id.clone(),
                    description: desc,
                });
            }
        }
    }

    if lines.is_empty() {
        return Ok(None);
    }

    Ok(Some(JournalEntryInput {
        id: format!("tx:doc:{}:v{}", doc.id, next_version),
        book_id: doc.book_id.clone(),
        entry_kind: rule
            .get("entryKind")
            .and_then(|v| v.as_str())
            .unwrap_or(&doc.doc_type)
            .to_string(),
        date: doc.doc_date.clone(),
        status: "posted".to_string(),
        memo: if doc.summary.is_empty() {
            format!("Issue {} {}", doc.doc_type, doc.doc_number)
        } else {
            doc.summary.clone()
        },
        contact_id: doc.contact_id.clone(),
        source_module_id: Some(doc.module_id.clone()),
        source_doc_id: Some(doc.id.clone()),
        drive_file_id: doc.drive_file_id.clone(),
        source_proposal_id: None,
        provenance_json: json!({
            "docId": doc.id,
            "docType": doc.doc_type,
            "moduleId": doc.module_id,
            "engine": "capsule_vm_v1"
        })
        .to_string(),
        tax_cents: doc.tax_cents,
        lines,
    }))
}
