//! 用途：通用复式分录提案构建器（propose_custom_journal）与账本专属自造工具（ai_custom_tools）校验、固化与执行。

use crate::errors::{CoreError, CODE_ACCOUNT_NOT_FOUND, CODE_UNBALANCED_JOURNAL_ENTRY};
use crate::ledger_db::{resolve_account_meta, JournalEntryInput, JournalLineInput};
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use crate::taxpack::sha256_hex;
use crate::tools::common::{
    book_profile, date_arg, money, opt_bool, opt_str, parse_amount_cents, req_str, row_i64,
    row_str, stage, CardAmounts, StageSpec, ToolContext,
};
use crate::wheel_sandbox::{eval_formula_sheet, run_readonly_sql};
use serde_json::{json, Value};

fn parse_line_cents(line: &Value, cents_key: &str, major_key: &str) -> Result<i64, CoreError> {
    if let Some(v) = line.get(cents_key) {
        if !v.is_null() {
            let c = v
                .as_i64()
                .ok_or_else(|| CoreError::invalid_input(format!("{cents_key} must be integer cents")))?;
            if c < 0 {
                return Err(CoreError::invalid_input(format!("{cents_key} cannot be negative")));
            }
            return Ok(c);
        }
    }
    if let Some(v) = line.get(major_key) {
        if !v.is_null() {
            let c = parse_amount_cents(v, major_key)?;
            if c < 0 {
                return Err(CoreError::invalid_input(format!("{major_key} cannot be negative")));
            }
            return Ok(c);
        }
    }
    Ok(0)
}

fn list_active_accounts_hint(conn: &DbConn, book_id: &str) -> String {
    let rows = conn
        .query_json_rows(
            "SELECT code, name, kind FROM accounts WHERE book_id = ? AND archived = 0 ORDER BY code ASC LIMIT 30",
            &[book_id.into()],
        )
        .unwrap_or_default();
    let items: Vec<String> = rows
        .iter()
        .map(|r| format!("{} {} ({})", row_str(r, "code"), row_str(r, "name"), row_str(r, "kind")))
        .collect();
    format!("Available active accounts in this book: {}", items.join(", "))
}

/// Resolves an account by code, id, exact name, or common Chinese/English alias.
fn resolve_flexible_account(conn: &DbConn, book_id: &str, raw_ref: &str) -> Result<(String, String), CoreError> {
    let trimmed = raw_ref.trim();
    if let Ok(meta) = resolve_account_meta(conn, book_id, trimmed) {
        return Ok((meta.id, meta.code));
    }
    let alias_code = match trimmed.to_lowercase().as_str() {
        "银行" | "银行账户" | "现金" | "支票账户" | "bank" | "cash" | "operating bank" => Some("1000"),
        "应收" | "应收账款" | "客户欠款" | "ar" | "receivable" => Some("1100"),
        "进项税" | "可抵扣的税" | "itc" | "tax recoverable" => Some("1200"),
        "信用卡" | "credit card" | "card" => Some("2000"),
        "应付" | "应付账款" | "欠供应商的" | "ap" | "payable" => Some("2100"),
        "销项税" | "应交销售税" | "sales tax payable" | "hst payable" | "gst payable" => Some("2200"),
        "股东权益" | "老板投入" | "股东往来" | "股东垫款" | "老板提款" | "owner equity" | "owner draw" | "equity" => Some("3000"),
        "销售收入" | "营业收入" | "收入" | "revenue" | "sales" => Some("4000"),
        "餐饮" | "餐饮招待" | "meals" => Some("8523"),
        "办公" | "办公用品" | "水电" | "水电网" | "房租" | "office" | "utilities" => Some("8810"),
        "软件" | "软件与订阅" | "software" | "subscription" => Some("8811"),
        "工资" | "薪资" | "wages" | "payroll" => Some("9060"),
        "车辆" | "里程" | "油费" | "vehicle" | "mileage" => Some("9281"),
        "其他支出" | "其他" | "other" => Some("9270"),
        _ => None,
    };
    if let Some(code) = alias_code {
        if let Ok(meta) = resolve_account_meta(conn, book_id, code) {
            return Ok((meta.id, meta.code));
        }
    }
    let pat = format!("%{}%", trimmed.to_lowercase());
    let mut rows = conn.query_json_rows(
        "SELECT id, code FROM accounts WHERE book_id = ? AND archived = 0 AND LOWER(name) LIKE ? ORDER BY code ASC LIMIT 1",
        &[book_id.into(), pat.into()],
    )?;
    if let Some(r) = rows.pop() {
        return Ok((row_str(&r, "id"), row_str(&r, "code")));
    }
    Err(CoreError::with_recovery(
        CODE_ACCOUNT_NOT_FOUND,
        format!("account '{trimmed}' does not exist in book '{book_id}'"),
        list_active_accounts_hint(conn, book_id),
        Some("get_system_manifest"),
    ))
}

/// Tier 0 semantic tool: executes an ad-hoc `readonly_sql` or `formula_sheet` wheel in the deterministic sandbox.
pub fn run_wheel_sandbox(conn: &DbConn, book_id: &str, args: &Value, _ctx: &ToolContext) -> Result<Value, CoreError> {
    let kind = opt_str(args, "wheel_kind").unwrap_or_else(|| {
        if args.get("sql").is_some() {
            "readonly_sql"
        } else {
            "formula_sheet"
        }
    });
    match kind {
        "readonly_sql" => {
            let sql = req_str(args, "sql")?;
            let max_rows = args.get("max_rows").and_then(|v| v.as_u64()).map(|n| n as usize);
            run_readonly_sql(conn, book_id, sql, max_rows)
        }
        "formula_sheet" => {
            let spec = args.get("spec").unwrap_or(args);
            let overrides = args.get("overrides");
            eval_formula_sheet(conn, book_id, spec, overrides)
        }
        other => Err(CoreError::invalid_input(format!(
            "unsupported wheel_kind '{other}'; expected 'readonly_sql' or 'formula_sheet'"
        ))),
    }
}

/// Tier 1/2 semantic tool: stages any balanced multi-line double-entry accounting event into `ai_proposals`.
pub fn propose_custom_journal(conn: &DbConn, book_id: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let book = book_profile(conn, book_id)?;
    let date = date_arg(args, "date", ctx)?;
    let memo = opt_str(args, "memo")
        .or_else(|| opt_str(args, "title"))
        .unwrap_or("自定义复式分录")
        .to_string();
    let title_prefix = opt_str(args, "title").unwrap_or(&memo);
    let raw_lines = args
        .get("lines")
        .and_then(|v| v.as_array())
        .ok_or_else(|| CoreError::invalid_input("propose_custom_journal requires a 'lines' array with >= 2 lines"))?;
    if raw_lines.len() < 2 {
        return Err(CoreError::invalid_input("double-entry journal requires at least 2 lines"));
    }

    let mut built_lines = Vec::with_capacity(raw_lines.len());
    let mut sum_debit: i64 = 0;
    let mut sum_credit: i64 = 0;
    let mut tax_cents: i64 = 0;

    for (idx, ln) in raw_lines.iter().enumerate() {
        let acc_raw = ln
            .get("account")
            .and_then(|v| v.as_str())
            .ok_or_else(|| CoreError::invalid_input(format!("line {} missing 'account'", idx + 1)))?;
        let (account_id, code) = resolve_flexible_account(conn, book_id, acc_raw)?;
        let debit = parse_line_cents(ln, "debit_cents", "debit")?;
        let credit = parse_line_cents(ln, "credit_cents", "credit")?;
        if (debit == 0 && credit == 0) || (debit > 0 && credit > 0) {
            return Err(CoreError::invalid_input(format!(
                "line {} must have either positive debit or positive credit (not both or zero)",
                idx + 1
            )));
        }
        sum_debit = sum_debit
            .checked_add(debit)
            .ok_or_else(|| CoreError::invalid_input("debit overflow"))?;
        sum_credit = sum_credit
            .checked_add(credit)
            .ok_or_else(|| CoreError::invalid_input("credit overflow"))?;
        if code == "1200" || code == "2200" {
            tax_cents = tax_cents.saturating_add(debit.max(credit));
        }
        built_lines.push(JournalLineInput {
            id: None,
            account: account_id,
            debit_cents: debit,
            credit_cents: credit,
            tax_code: ln.get("tax_code").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            tax_rate_bps: ln.get("tax_rate_bps").and_then(|v| v.as_i64()).unwrap_or(0),
            report_line_at_entry: String::new(),
            contact_id: None,
            description: ln.get("memo").and_then(|v| v.as_str()).unwrap_or(&memo).to_string(),
        });
    }

    if sum_debit != sum_credit || sum_debit <= 0 {
        let diff = sum_debit - sum_credit;
        return Err(CoreError::with_recovery(
            CODE_UNBALANCED_JOURNAL_ENTRY,
            format!("unbalanced custom journal: debit={sum_debit} cents, credit={sum_credit} cents (diff={diff})"),
            "Adjust the balancing line (or use wheel.evalFormula with rem(total, part1) first) so total debit_cents == total credit_cents.",
            Some("run_wheel_sandbox"),
        ));
    }

    let color_role = match opt_str(args, "color_role") {
        Some("income_green") | Some("expense_red") | Some("tax_blue") | Some("neutral") => {
            opt_str(args, "color_role").unwrap()
        }
        _ => "neutral",
    };
    let tier = if sum_debit >= 100_000 { 2 } else { 1 };
    let je = JournalEntryInput {
        id: String::new(),
        book_id: book_id.to_string(),
        entry_kind: opt_str(args, "entry_kind").unwrap_or("journal").to_string(),
        date: date.clone(),
        status: "posted".to_string(),
        memo: memo.clone(),
        contact_id: None,
        source_module_id: Some("core".to_string()),
        source_doc_id: None,
        drive_file_id: opt_str(args, "drive_file_id").map(String::from),
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents,
        lines: built_lines,
    };
    let mut payload = serde_json::to_value(&je).map_err(|e| CoreError::invalid_input(e.to_string()))?;
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("title".to_string(), json!(title_prefix));
        // P2-4 贷款/credit note/FX 的 provenance 标记透传到分录（执行层再写入 provenance_json）
        for key in ["loanId", "loanPrincipalCents", "loanInterestCents", "creditNoteInvoiceId", "creditNoteCents", "fxCurrency", "fxRate", "fxOriginalLines"] {
            if let Some(v) = args.get(key).filter(|v| !v.is_null()) { obj.insert(key.to_string(), v.clone()); }
        }
    }

    stage(
        conn,
        book_id,
        args,
        ctx,
        StageSpec {
            tool_name: "propose_custom_journal",
            module_id: "core",
            action_kind: "post_journal",
            tier,
            color_role,
            title: format!("{} · {}", title_prefix, money(sum_debit)),
            currency: book.currency,
            amounts: CardAmounts {
                subtotal_cents: sum_debit.saturating_sub(tax_cents),
                tax_cents,
                total_cents: sum_debit,
            },
            payload,
            default_reasoning: format!("Balanced {}-line double-entry proposal ({} cents).", raw_lines.len(), sum_debit),
            extra: json!({ "lineCount": raw_lines.len(), "balancedCents": sum_debit }),
        },
    )
}

// ---------------------------------------------------------------------------
// Solidified Custom Wheels (`ai_custom_tools` + OpLog Sync)
// ---------------------------------------------------------------------------

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_sep = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_sep = false;
        } else if !prev_sep && !out.is_empty() {
            out.push('_');
            prev_sep = true;
        }
    }
    let clean = out.trim_matches('_').chars().take(36).collect::<String>();
    if clean.is_empty() {
        format!("wheel_{}", &sha256_hex(raw.as_bytes())[..8])
    } else {
        clean
    }
}

/// Validates a custom wheel by dry-running it once inside `obb-core`, then persists it to
/// `ai_custom_tools` and appends an `OpEnvelope` to `jm_oplog` for multi-device sync.
pub fn save_custom_tool(
    conn: &DbConn,
    book_id: &str,
    p: &Value,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let _ = book_profile(conn, book_id)?;
    let title = req_str(p, "title")?.trim().to_string();
    let wheel_kind = req_str(p, "wheelKind")?;
    let slug = sanitize_slug(p.get("slug").and_then(|v| v.as_str()).unwrap_or(&title));
    let description = p.get("description").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let spec = p.get("spec").cloned().ok_or_else(|| CoreError::invalid_input("missing params.spec"))?;

    // Mandatory pre-save dry-run verification so invalid wheels never enter the book.
    match wheel_kind {
        "readonly_sql" => {
            let sql = spec.get("sql").and_then(|v| v.as_str()).ok_or_else(|| CoreError::invalid_input("readonly_sql wheel requires spec.sql"))?;
            let _ = run_readonly_sql(conn, book_id, sql, Some(5))?;
        }
        "formula_sheet" => {
            let _ = eval_formula_sheet(conn, book_id, &spec, None)?;
        }
        "journal_template" => {
            let dry_ctx = ToolContext {
                caller: crate::ai_proposals::CallerOrigin::InAppOwner { actor_id: "validator".into() },
                now_iso: now_iso.to_string(),
                device_id: device_id.to_string(),
                catalog: Vec::new(),
            };
            let mut dry_args = spec.clone();
            if let Some(obj) = dry_args.as_object_mut() {
                obj.insert("idempotency_key".into(), json!(format!("validate:{slug}")));
                obj.insert("dry_run".into(), json!(true));
            }
            let _ = propose_custom_journal(conn, book_id, &dry_args, &dry_ctx)?;
        }
        "custom_probe" => {
            let as_of = &now_iso[..10.min(now_iso.len())];
            let _ = crate::custom_probes::eval_single_custom_probe(
                conn, book_id, &slug, &title, &spec, as_of,
            )?;
        }
        "csv_mapper" => {
            if !spec.is_object() {
                return Err(CoreError::invalid_input("csv_mapper wheel requires spec to be a JSON object"));
            }
        }
        other => {
            return Err(CoreError::invalid_input(format!(
                "unsupported wheelKind '{other}'; expected readonly_sql, formula_sheet, journal_template, custom_probe, or csv_mapper"
            )));
        }
    }

    let triggers: Vec<String> = p
        .get("triggers")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(12)
                .collect()
        })
        .unwrap_or_else(|| vec![title.clone()]);

    let id = format!("{book_id}:wheel:{slug}");
    let triggers_json = serde_json::to_string(&triggers).unwrap_or_else(|_| "[]".into());
    let spec_json = serde_json::to_string(&spec).unwrap_or_else(|_| "{}".into());

    conn.in_transaction(|db| {
        db.execute(
            r#"INSERT INTO ai_custom_tools
               (id, book_id, slug, title, description, wheel_kind, trigger_phrases_json, spec_json, hit_count, enabled, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
               ON CONFLICT(book_id, slug) DO UPDATE SET
                 title = excluded.title,
                 description = excluded.description,
                 wheel_kind = excluded.wheel_kind,
                 trigger_phrases_json = excluded.trigger_phrases_json,
                 spec_json = excluded.spec_json,
                 enabled = 1,
                 updated_at = excluded.updated_at"#,
            &[
                id.as_str().into(),
                book_id.into(),
                slug.as_str().into(),
                title.as_str().into(),
                description.as_str().into(),
                wheel_kind.into(),
                triggers_json.as_str().into(),
                spec_json.as_str().into(),
                now_iso.into(),
                now_iso.into(),
            ],
        )?;
        let _ = record_entity_mutation(db, book_id, "ai_custom_tools", &id, "upsert", device_id, now_iso)?;
        Ok(())
    })?;

    get_custom_tool(conn, book_id, &slug)?.ok_or_else(|| CoreError::invalid_input("saved custom tool not found"))
}

pub fn get_custom_tool(conn: &DbConn, book_id: &str, slug_or_id: &str) -> Result<Option<Value>, CoreError> {
    let clean = slug_or_id.strip_prefix("custom_").unwrap_or(slug_or_id);
    let mut rows = conn.query_json_rows(
        "SELECT * FROM ai_custom_tools WHERE book_id = ? AND (slug = ? OR id = ?) LIMIT 1",
        &[book_id.into(), clean.into(), slug_or_id.into()],
    )?;
    let Some(r) = rows.pop() else {
        return Ok(None);
    };
    Ok(Some(row_to_view(&r)))
}

fn row_to_view(r: &serde_json::Map<String, Value>) -> Value {
    let slug = row_str(r, "slug");
    let triggers: Value = serde_json::from_str(&row_str(r, "trigger_phrases_json")).unwrap_or_else(|_| json!([]));
    let spec: Value = serde_json::from_str(&row_str(r, "spec_json")).unwrap_or_else(|_| json!({}));
    json!({
        "id": row_str(r, "id"),
        "bookId": row_str(r, "book_id"),
        "slug": slug,
        "toolName": format!("custom_{slug}"),
        "title": row_str(r, "title"),
        "description": row_str(r, "description"),
        "wheelKind": row_str(r, "wheel_kind"),
        "triggers": triggers,
        "spec": spec,
        "hitCount": row_i64(r, "hit_count"),
        "enabled": row_i64(r, "enabled") == 1,
        "createdAt": row_str(r, "created_at"),
        "updatedAt": row_str(r, "updated_at")
    })
}

pub fn list_custom_tools(conn: &DbConn, book_id: &str, enabled_only: bool) -> Result<Vec<Value>, CoreError> {
    let sql = if enabled_only {
        "SELECT * FROM ai_custom_tools WHERE book_id = ? AND enabled = 1 ORDER BY hit_count DESC, updated_at DESC"
    } else {
        "SELECT * FROM ai_custom_tools WHERE book_id = ? ORDER BY enabled DESC, hit_count DESC, updated_at DESC"
    };
    let rows = conn.query_json_rows(sql, &[book_id.into()])?;
    Ok(rows.iter().map(row_to_view).collect())
}

pub fn delete_custom_tool(
    conn: &DbConn,
    book_id: &str,
    slug_or_id: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let Some(existing) = get_custom_tool(conn, book_id, slug_or_id)? else {
        return Ok(json!({ "deleted": false }));
    };
    let id = existing["id"].as_str().unwrap_or("").to_string();
    conn.in_transaction(|db| {
        db.execute("DELETE FROM ai_custom_tools WHERE id = ? AND book_id = ?", &[id.as_str().into(), book_id.into()])?;
        let _ = record_entity_mutation(db, book_id, "ai_custom_tools", &id, "delete", device_id, now_iso)?;
        Ok(())
    })?;
    Ok(json!({ "deleted": true, "id": id }))
}

pub fn run_custom_tool(
    conn: &DbConn,
    book_id: &str,
    slug_or_id: &str,
    args: &Value,
    ctx: &ToolContext,
) -> Result<Value, CoreError> {
    let Some(tool_view) = get_custom_tool(conn, book_id, slug_or_id)? else {
        return Err(CoreError::invalid_input(format!("custom tool '{slug_or_id}' not found")));
    };
    let id = tool_view["id"].as_str().unwrap_or("");
    let kind = tool_view["wheelKind"].as_str().unwrap_or("readonly_sql");
    let spec = &tool_view["spec"];

    let result = match kind {
        "readonly_sql" => {
            let sql = spec.get("sql").and_then(|v| v.as_str()).unwrap_or("");
            run_readonly_sql(conn, book_id, sql, Some(100))?
        }
        "formula_sheet" => {
            let overrides = args.get("overrides").or(Some(args));
            eval_formula_sheet(conn, book_id, spec, overrides)?
        }
        "journal_template" => {
            let mut merged = spec.clone();
            if let (Some(dst), Some(src)) = (merged.as_object_mut(), args.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            propose_custom_journal(conn, book_id, &merged, ctx)?
        }
        "custom_probe" => {
            let slug = tool_view["slug"].as_str().unwrap_or("");
            let title = tool_view["title"].as_str().unwrap_or("");
            let today = ctx.today();
            let as_of = opt_str(args, "as_of_date")
                .or_else(|| opt_str(args, "asOfDate"))
                .unwrap_or(&today);
            crate::custom_probes::eval_single_custom_probe(conn, book_id, slug, title, spec, as_of)?
        }
        "csv_mapper" => {
            if let Some(raw_text) = opt_str(args, "rawText")
                .or_else(|| opt_str(args, "raw_text"))
                .or_else(|| opt_str(args, "csvText"))
            {
                let acc = opt_str(args, "accountRef").or_else(|| opt_str(args, "account_ref"));
                let today = ctx.today();
                let as_of = opt_str(args, "asOfDate")
                    .or_else(|| opt_str(args, "as_of_date"))
                    .unwrap_or(&today);
                let mapping_val = spec.get("mapping").unwrap_or(spec);
                let mapping: crate::schema_mapper::ColumnMappingSpec =
                    serde_json::from_value(mapping_val.clone()).map_err(|e| {
                        CoreError::invalid_input(format!("invalid saved csv_mapper spec: {e}"))
                    })?;
                let preview = crate::schema_mapper::preview_table(
                    conn,
                    book_id,
                    raw_text,
                    acc,
                    Some(&mapping),
                    Some(as_of),
                )?;
                serde_json::to_value(preview).unwrap_or_else(|_| json!({}))
            } else {
                json!({ "wheelKind": "csv_mapper", "spec": spec })
            }
        }
        other => return Err(CoreError::invalid_input(format!("unknown custom wheelKind '{other}'"))),
    };

    if opt_bool(args, "bump_hit", true) && !opt_bool(args, "dry_run", false) {
        let _ = conn.execute(
            "UPDATE ai_custom_tools SET hit_count = hit_count + 1 WHERE id = ?",
            &[id.into()],
        );
    }

    Ok(json!({
        "tool": tool_view,
        "result": result
    }))
}

/// Exposes saved enabled custom wheels as dynamic MCP / AI tools (`custom_<slug>`).
pub fn custom_tool_definitions(conn: &DbConn, book_id: &str) -> Result<Vec<Value>, CoreError> {
    let list = list_custom_tools(conn, book_id, true)?;
    Ok(list
        .into_iter()
        .map(|t| {
            let kind = t["wheelKind"].as_str().unwrap_or("readonly_sql");
            let read_only = kind != "journal_template";
            let tier = if read_only { 0 } else { 1 };
            let schema = if kind == "formula_sheet" {
                json!({
                    "type": "object",
                    "properties": {
                        "overrides": { "type": "object", "description": "Optional parameter overrides by input key." }
                    }
                })
            } else if kind == "journal_template" {
                json!({
                    "type": "object",
                    "required": ["idempotency_key"],
                    "properties": {
                        "idempotency_key": { "type": "string" },
                        "dry_run": { "type": "boolean", "default": false },
                        "date": { "type": "string", "format": "date" },
                        "memo": { "type": "string" }
                    }
                })
            } else if kind == "custom_probe" {
                json!({
                    "type": "object",
                    "properties": {
                        "asOfDate": { "type": "string", "format": "date" }
                    }
                })
            } else if kind == "csv_mapper" {
                json!({
                    "type": "object",
                    "properties": {
                        "rawText": { "type": "string" },
                        "accountRef": { "type": "string" }
                    }
                })
            } else {
                json!({ "type": "object", "properties": {} })
            };
            json!({
                "name": t["toolName"],
                "tier": tier,
                "origin": "ai_custom_tools",
                "description": format!("[Custom Wheel · {}] {}", t["title"].as_str().unwrap_or(""), t["description"].as_str().unwrap_or("")),
                "inputSchema": schema,
                "annotations": {
                    "readOnlyHint": read_only,
                    "destructiveHint": false,
                    "idempotentHint": true,
                    "openWorldHint": false
                }
            })
        })
        .collect())
}
