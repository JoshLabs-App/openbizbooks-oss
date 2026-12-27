//! 用途：脏表格与多行粘贴智能映射导入引擎（预览、记忆复用、±2 天防重与多行手续费拆账暂存）。

#[path = "schema_mapper_parse.rs"]
mod parse;

use self::parse::{
    compute_fingerprint, detect_delimiter, direction_from_token, has_explicit_plus, infer_mapping,
    is_header_row, parse_flexible_date, parse_freeform_line, split_grid,
};
use crate::ai_proposals::{stage_ai_proposal, StageProposalRequest};
use crate::bank_import::parse_csv_amount_cents;
use crate::custom_tools::save_custom_tool;
use crate::errors::CoreError;
use crate::ledger_db::{
    build_expense_journal_input, build_income_journal_input, resolve_account_meta,
    JournalEntryInput, JournalLineInput,
};
use crate::merchant_rules::match_merchant_rule;
use crate::sqlite::DbConn;
use crate::tools::common::{book_profile, days_from_civil, parse_ymd};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMappingSpec {
    pub delimiter: Option<String>,
    #[serde(default)]
    pub has_header: bool,
    #[serde(default)]
    pub date_col: usize,
    pub desc_col: Option<usize>,
    pub amount_col: Option<usize>,
    pub debit_col: Option<usize>,
    pub credit_col: Option<usize>,
    pub fee_col: Option<usize>,
    pub direction_col: Option<usize>,
    pub invert_sign: Option<bool>,
    pub default_year: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTableRow {
    pub row_index: usize,
    pub date: String,
    pub description: String,
    pub entry_kind: String,
    pub gross_cents: i64,
    pub fee_cents: i64,
    pub net_cents: i64,
    pub duplicate_tx_id: Option<String>,
    pub suggested_account: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTableResult {
    pub mapping: ColumnMappingSpec,
    pub header_fingerprint: String,
    pub confidence_bps: i64,
    pub needs_ai_mapping: bool,
    pub sample_headers: Vec<String>,
    pub sample_rows: Vec<Vec<String>>,
    pub total_rows: usize,
    pub ready_count: usize,
    pub duplicate_count: usize,
    pub total_income_cents: i64,
    pub total_expense_cents: i64,
    pub rows: Vec<PreviewTableRow>,
}

fn load_saved_mapper(conn: &DbConn, book_id: &str, fingerprint: &str) -> Option<ColumnMappingSpec> {
    let rows = conn
        .query_json_rows(
            "SELECT spec_json FROM ai_custom_tools WHERE book_id = ? AND wheel_kind = 'csv_mapper' AND enabled = 1",
            &[book_id.into()],
        )
        .ok()?;
    for r in rows {
        let spec: Value = serde_json::from_str(r.get("spec_json").and_then(|v| v.as_str()).unwrap_or("{}")).ok()?;
        if spec.get("headerFingerprint").and_then(|v| v.as_str()) == Some(fingerprint) {
            if let Ok(m) = serde_json::from_value::<ColumnMappingSpec>(spec.get("mapping").unwrap_or(&spec).clone()) {
                return Some(m);
            }
        }
    }
    None
}

struct ExistingTx {
    id: String,
    date_days: i64,
    total_cents: i64,
    entry_kind: String,
}

fn load_existing_txs(conn: &DbConn, book_id: &str) -> Result<Vec<ExistingTx>, CoreError> {
    let rows = conn.query_json_rows(
        "SELECT id, date, entry_kind, total_cents FROM transactions WHERE book_id = ? AND status = 'posted' ORDER BY date ASC, id ASC",
        &[book_id.into()],
    )?;
    Ok(rows
        .into_iter()
        .filter_map(|r| {
            let date = r.get("date").and_then(|v| v.as_str()).unwrap_or("");
            let (y, m, d) = parse_ymd(date)?;
            Some(ExistingTx {
                id: r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                date_days: days_from_civil(y, m, d),
                total_cents: r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0),
                entry_kind: r.get("entry_kind").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            })
        })
        .collect())
}

fn find_duplicate_tx(
    existing: &[ExistingTx],
    used: &mut HashSet<String>,
    date_days: i64,
    gross_cents: i64,
    net_cents: i64,
    entry_kind: &str,
) -> Option<String> {
    let mut best: Option<(i64, String)> = None;
    for tx in existing {
        if used.contains(&tx.id) {
            continue;
        }
        let diff = (tx.date_days - date_days).abs();
        if diff > 2 {
            continue;
        }
        let amt_match = tx.total_cents == gross_cents || (net_cents > 0 && tx.total_cents == net_cents);
        let kind_ok = tx.entry_kind == entry_kind || matches!(tx.entry_kind.as_str(), "journal" | "payment" | "bill_payment");
        if amt_match && kind_ok && best.as_ref().map(|b| diff < b.0).unwrap_or(true) {
            best = Some((diff, tx.id.clone()));
        }
    }
    best.map(|(_, id)| {
        used.insert(id.clone());
        id
    })
}

fn suggest_account(conn: &DbConn, book_id: &str, desc: &str, entry_kind: &str) -> Result<String, CoreError> {
    if let Some(rule) = match_merchant_rule(conn, book_id, desc)? {
        if let Ok(meta) = resolve_account_meta(conn, book_id, &rule.expense_account_id) {
            let kind = conn.query_string("SELECT kind FROM accounts WHERE id = ?", &[meta.id.as_str().into()])?.unwrap_or_default();
            if (entry_kind == "income" && kind == "revenue") || (entry_kind != "income" && kind != "revenue") {
                return Ok(meta.code);
            }
        }
    }
    Ok(if entry_kind == "income" { "4000" } else { "9270" }.to_string())
}

fn parse_grid_row(
    cells: &[String],
    mapping: &ColumnMappingSpec,
    default_year: i32,
    amount_header_is_income: bool,
    invert_sign: bool,
) -> Option<(String, String, String, i64, i64)> {
    let date = parse_flexible_date(cells.get(mapping.date_col).map(String::as_str).unwrap_or(""), default_year)?;
    let desc = mapping
        .desc_col
        .and_then(|i| cells.get(i))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "导入记录".to_string());
    let fee_cents = mapping
        .fee_col
        .and_then(|i| cells.get(i))
        .and_then(|s| parse_csv_amount_cents(s).ok().flatten())
        .map(|c| c.0.abs())
        .unwrap_or(0);
    let dir_hint = mapping
        .direction_col
        .and_then(|i| cells.get(i))
        .and_then(|s| direction_from_token(s));

    let (kind, gross) = if let Some(ac) = mapping.amount_col {
        let raw_cell = cells.get(ac).map(String::as_str).unwrap_or("");
        let c = parse_csv_amount_cents(raw_cell).ok().flatten()?;
        if c.0 == 0 {
            return None;
        }
        let mut is_inc = match dir_hint {
            Some("income") => true,
            Some("expense") => false,
            None => (c.0 > 0 && has_explicit_plus(raw_cell)) || (c.0 > 0 && amount_header_is_income),
            _ => false,
        };
        if dir_hint.is_none() && invert_sign {
            is_inc = !is_inc;
        }
        (if is_inc { "income" } else { "expense" }.to_string(), c.0.abs())
    } else {
        let deb = mapping.debit_col.and_then(|i| cells.get(i)).and_then(|s| parse_csv_amount_cents(s).ok().flatten()).map(|c| c.0.abs()).unwrap_or(0);
        let cred = mapping.credit_col.and_then(|i| cells.get(i)).and_then(|s| parse_csv_amount_cents(s).ok().flatten()).map(|c| c.0.abs()).unwrap_or(0);
        if cred > 0 && deb == 0 {
            ("income".to_string(), cred)
        } else if deb > 0 {
            ("expense".to_string(), deb)
        } else {
            return None;
        }
    };
    Some((date, desc, kind, gross, fee_cents))
}

pub fn preview_table(
    conn: &DbConn,
    book_id: &str,
    raw_text: &str,
    _account_ref: Option<&str>,
    explicit_mapping: Option<&ColumnMappingSpec>,
    as_of_date: Option<&str>,
) -> Result<PreviewTableResult, CoreError> {
    let _ = book_profile(conn, book_id)?;
    let cleaned = raw_text.strip_prefix('\u{FEFF}').unwrap_or(raw_text);
    let lines: Vec<&str> = cleaned.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.is_empty() {
        return Err(CoreError::invalid_input("rawText contains no non-empty rows"));
    }

    let default_year = explicit_mapping
        .and_then(|m| m.default_year)
        .or_else(|| as_of_date.and_then(|d| d.get(0..4)?.parse::<i32>().ok()))
        .unwrap_or(2026);
    let delim = detect_delimiter(&lines, explicit_mapping.and_then(|m| m.delimiter.as_deref()));
    let grid = split_grid(&lines, &delim);

    let has_header = explicit_mapping
        .map(|m| m.has_header)
        .unwrap_or_else(|| grid.first().map(|r| is_header_row(r, default_year)).unwrap_or(false));
    let sample_headers = if has_header { grid.first().cloned().unwrap_or_default() } else { Vec::new() };
    let data_start = usize::from(has_header);
    let data_grid = &grid[data_start..];
    let col_count = grid.iter().map(|r| r.len()).max().unwrap_or(0);
    let header_fingerprint = compute_fingerprint(&delim, has_header, &sample_headers, col_count);

    let (mapping, needs_ai_mapping, confidence_bps) = if let Some(m) = explicit_mapping {
        (m.clone(), false, 10_000)
    } else if let Some(saved) = load_saved_mapper(conn, book_id, &header_fingerprint) {
        (saved, false, 10_000)
    } else if delim == "whitespace" {
        (
            ColumnMappingSpec {
                delimiter: Some("whitespace".into()),
                has_header,
                default_year: Some(default_year),
                ..Default::default()
            },
            false,
            8_800,
        )
    } else {
        infer_mapping(&delim, has_header, &sample_headers, data_grid, default_year)
    };

    let amount_header_is_income = mapping
        .amount_col
        .and_then(|i| sample_headers.get(i))
        .map(|h| h.contains("实收") || h.contains("收入") || h.to_ascii_lowercase().contains("income"))
        .unwrap_or(false);
    let invert_sign = mapping.invert_sign.unwrap_or(false);
    let use_freeform = delim == "whitespace" && mapping.amount_col.is_none() && mapping.debit_col.is_none();

    let existing = load_existing_txs(conn, book_id)?;
    let mut used_txs = HashSet::new();
    let mut parsed_rows = Vec::new();
    let mut failed_rows = 0usize;

    for (idx, line) in lines.iter().skip(data_start).enumerate() {
        let parsed = if use_freeform {
            parse_freeform_line(line, default_year, invert_sign)
        } else {
            parse_grid_row(&data_grid[idx], &mapping, default_year, amount_header_is_income, invert_sign)
        };
        let Some((date, description, entry_kind, gross_cents, fee_cents)) = parsed else {
            failed_rows += 1;
            continue;
        };
        let net_cents = (gross_cents - fee_cents).max(0);
        let date_days = parse_ymd(&date).map(|(y, m, d)| days_from_civil(y, m, d)).unwrap_or(0);
        let duplicate_tx_id = find_duplicate_tx(&existing, &mut used_txs, date_days, gross_cents, net_cents, &entry_kind);
        let suggested_account = suggest_account(conn, book_id, &description, &entry_kind)?;
        parsed_rows.push(PreviewTableRow {
            row_index: idx + 1,
            date,
            description,
            entry_kind,
            gross_cents,
            fee_cents,
            net_cents,
            duplicate_tx_id,
            suggested_account,
        });
    }

    let final_needs_ai = needs_ai_mapping || parsed_rows.is_empty() || (failed_rows * 2 > lines.len().saturating_sub(data_start));
    let final_bps = if final_needs_ai { confidence_bps.min(5000) } else { confidence_bps };
    let ready_count = parsed_rows.iter().filter(|r| r.duplicate_tx_id.is_none()).count();

    Ok(PreviewTableResult {
        mapping,
        header_fingerprint,
        confidence_bps: final_bps,
        needs_ai_mapping: final_needs_ai,
        sample_headers,
        sample_rows: data_grid.iter().take(5).cloned().collect(),
        total_rows: parsed_rows.len(),
        ready_count,
        duplicate_count: parsed_rows.len() - ready_count,
        total_income_cents: parsed_rows.iter().filter(|r| r.entry_kind == "income").map(|r| r.gross_cents).sum(),
        total_expense_cents: parsed_rows.iter().filter(|r| r.entry_kind == "expense").map(|r| r.gross_cents).sum(),
        rows: parsed_rows,
    })
}

fn build_fee_income_journal(
    conn: &DbConn,
    book_id: &str,
    row: &PreviewTableRow,
    bank_account_id: &str,
    fee_account_id: &str,
) -> Result<Value, CoreError> {
    let rev_meta = resolve_account_meta(conn, book_id, &row.suggested_account)?;
    let line = |account: String, debit_cents: i64, credit_cents: i64, description: String| JournalLineInput {
        id: None,
        account,
        debit_cents,
        credit_cents,
        tax_code: String::new(),
        tax_rate_bps: 0,
        report_line_at_entry: String::new(),
        contact_id: None,
        description,
    };
    let je = JournalEntryInput {
        id: String::new(),
        book_id: book_id.to_string(),
        entry_kind: "income".to_string(),
        date: row.date.clone(),
        status: "posted".to_string(),
        memo: row.description.clone(),
        contact_id: None,
        source_module_id: Some("core".to_string()),
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".to_string(),
        tax_cents: 0,
        lines: vec![
            line(bank_account_id.to_string(), row.net_cents, 0, row.description.clone()),
            line(fee_account_id.to_string(), row.fee_cents, 0, format!("{} (手续费)", row.description)),
            line(rev_meta.id, 0, row.gross_cents, row.description.clone()),
        ],
    };
    serde_json::to_value(&je).map_err(|e| CoreError::invalid_input(e.to_string()))
}

#[allow(clippy::too_many_arguments)]
pub fn stage_table(
    conn: &DbConn,
    book_id: &str,
    raw_text: &str,
    account_ref: Option<&str>,
    explicit_mapping: Option<&ColumnMappingSpec>,
    save_mapping: bool,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let as_of = &now_iso[..10.min(now_iso.len())];
    let preview = preview_table(conn, book_id, raw_text, account_ref, explicit_mapping, Some(as_of))?;
    let bank_meta = resolve_account_meta(conn, book_id, account_ref.unwrap_or("1000"))?;
    let book = book_profile(conn, book_id)?;
    let fee_acc_meta = resolve_account_meta(conn, book_id, "8810")?;

    let (mut staged_count, mut deduplicated_count, mut skipped_duplicate_count) = (0usize, 0usize, 0usize);
    let mut items = Vec::with_capacity(preview.rows.len());

    for row in &preview.rows {
        let idem_key = format!("tbl:{}:{}:{}:{}", preview.header_fingerprint, row.row_index, row.date, row.gross_cents);
        if let Some(dup_id) = &row.duplicate_tx_id {
            skipped_duplicate_count += 1;
            items.push(json!({ "rowIndex": row.row_index, "idempotencyKey": idem_key, "outcome": "skipped_duplicate", "duplicateTxId": dup_id, "proposalId": Value::Null }));
            continue;
        }

        let (payload, subtotal_cents, tax_cents, total_cents, color_role) = if row.entry_kind == "income" && row.fee_cents > 0 {
            let p = build_fee_income_journal(conn, book_id, row, &bank_meta.id, &fee_acc_meta.id)?;
            (p, row.gross_cents, 0, row.gross_cents, "income_green")
        } else if row.entry_kind == "income" {
            let je = build_income_journal_input(conn, "tx:preview", book_id, &row.date, row.gross_cents, true, None, &row.suggested_account, &bank_meta.code, None, &row.description, None, None, "{}".into())?;
            let p = json!({ "entryKind": "income", "date": row.date, "amountCents": row.gross_cents, "amountIsGross": true, "revenueAccount": row.suggested_account, "depositAccount": bank_meta.code, "memo": row.description });
            (p, row.gross_cents - je.tax_cents, je.tax_cents, row.gross_cents, "income_green")
        } else {
            let je = build_expense_journal_input(conn, "tx:preview", book_id, &row.date, row.gross_cents, true, None, &row.suggested_account, &bank_meta.code, None, &row.description, None, None, "{}".into())?;
            let p = json!({ "entryKind": "expense", "date": row.date, "amountCents": row.gross_cents, "amountIsGross": true, "expenseAccount": row.suggested_account, "paymentAccount": bank_meta.code, "memo": row.description });
            (p, row.gross_cents - je.tax_cents, je.tax_cents, row.gross_cents, "expense_red")
        };

        let out = stage_ai_proposal(
            conn,
            &StageProposalRequest {
                book_id: book_id.to_string(),
                idempotency_key: idem_key.clone(),
                tier: 1,
                tool_name: "schema_mapper".to_string(),
                module_id: "core".to_string(),
                action_kind: "post_journal".to_string(),
                actor: "schema_mapper".to_string(),
                source_ref: format!("table:{}:row{}", preview.header_fingerprint, row.row_index),
                reasoning: format!("表格导入 {} · {} ({} cents)", row.date, row.description, row.gross_cents),
                confidence_bps: preview.confidence_bps,
                currency: book.currency.clone(),
                subtotal_cents,
                tax_cents,
                total_cents,
                color_role: color_role.to_string(),
                payload,
            },
            false,
            now_iso,
        )?;
        if out.deduplicated { deduplicated_count += 1; } else { staged_count += 1; }
        items.push(json!({
            "rowIndex": row.row_index,
            "idempotencyKey": idem_key,
            "outcome": if out.deduplicated { "deduplicated" } else { "staged" },
            "proposalId": out.proposal.map(|p| p.id),
            "deduplicated": out.deduplicated
        }));
    }

    let saved_slug = if save_mapping {
        let slug = format!("mapper_{}", &preview.header_fingerprint[..8]);
        let save_params = json!({
            "slug": slug,
            "title": format!("表格映射 {}", &preview.header_fingerprint[..8]),
            "description": "自动记忆的表格列映射模板",
            "wheelKind": "csv_mapper",
            "spec": { "headerFingerprint": preview.header_fingerprint, "mapping": preview.mapping }
        });
        let _ = save_custom_tool(conn, book_id, &save_params, device_id, now_iso)?;
        Some(slug)
    } else {
        None
    };

    Ok(json!({
        "bookId": book_id,
        "headerFingerprint": preview.header_fingerprint,
        "totalRows": preview.total_rows,
        "stagedCount": staged_count,
        "deduplicatedCount": deduplicated_count,
        "skippedDuplicateCount": skipped_duplicate_count,
        "savedMapperSlug": saved_slug,
        "items": items
    }))
}
