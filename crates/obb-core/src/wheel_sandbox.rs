//! 用途：AI 现场「造轮子」确定性安全沙盒（只读 SQLite 聚合沙盒与整数分/基点声明式算式表虚拟机）。

use crate::errors::{CoreError, CODE_SANDBOX_SQL_FORBIDDEN, CODE_WHEEL_EXPR_INVALID};
use crate::ledger_db::resolve_account_meta;
use crate::money::Cents;
use crate::sqlite::{DbConn, SqlParam};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

const MAX_SQL_LEN: usize = 4096;
const DEFAULT_MAX_ROWS: usize = 100;
const HARD_MAX_ROWS: usize = 200;
/// 每 1000 条 VM 指令算 1 个刻度；20,000 刻度 ≈ 2000 万条指令，普通汇总查询远用不到。
const MAX_VM_TICKS: u32 = 20_000;

const FORBIDDEN_SQL_TOKENS: &[&str] = &[
    "INSERT",
    "UPDATE",
    "DELETE",
    "DROP",
    "ALTER",
    "CREATE",
    "REPLACE",
    "ATTACH",
    "DETACH",
    "PRAGMA",
    "VACUUM",
    "REINDEX",
    "ANALYZE",
    "LOAD_EXTENSION",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT",
    "RELEASE",
    "JM_OPLOG",
    "JM_SYNC_STATE",
    "JM_CORE_CONTEXT",
    "SQLITE_MASTER",
    "SQLITE_SCHEMA",
    "SQLITE_TEMP_MASTER",
    "ZEROBLOB",
    "RANDOMBLOB",
    "RANDOM",
];

const BOOK_SCOPED_REFS: &[&str] = &[
    "TRANSACTIONS",
    "ACCOUNTS",
    "CONTACTS",
    "JM_MODULE_DOCS",
    "MODULE_REGISTRY",
    "MERCHANT_RULES",
    "AI_PROPOSALS",
    "AI_CUSTOM_TOOLS",
];

fn forbidden_sql(msg: impl Into<String>, hint: &str) -> CoreError {
    CoreError::with_recovery(CODE_SANDBOX_SQL_FORBIDDEN, msg, hint, Some("run_wheel_sandbox"))
}

fn expr_err(msg: impl Into<String>) -> CoreError {
    CoreError::with_recovery(
        CODE_WHEEL_EXPR_INVALID,
        msg,
        "Use integer-cent variables and deterministic operators (+, -, *, /, pct, mul_bps, div_bps, tax_inc, tax_exc, rem, pmt, min, max, abs).",
        Some("run_wheel_sandbox"),
    )
}

/// Strips SQL comments while preserving string literals, normalizes `:book_id` / `@book_id` / `?`
/// outside quotes to `?1`, and validates read-only single-statement AST invariants.
fn sanitize_and_rewrite_readonly_sql(raw: &str, book_id: &str) -> Result<(String, bool), CoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(forbidden_sql("SQL query cannot be empty", "Provide a single SELECT or WITH query."));
    }
    if trimmed.len() > MAX_SQL_LEN {
        return Err(forbidden_sql("SQL query exceeds 4096 characters", "Keep analytical SQL concise."));
    }

    let bytes = trimmed.as_bytes();
    let mut out = String::with_capacity(trimmed.len() + 16);
    let mut tokens_outside = String::with_capacity(trimmed.len());
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut uses_param = false;

    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            out.push(b as char);
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    out.push('\'');
                    i += 2;
                    continue;
                }
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            out.push(b as char);
            tokens_outside.push((b as char).to_ascii_uppercase());
            if b == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            tokens_outside.push(' ');
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
            tokens_outside.push(' ');
            continue;
        }
        if b == b'\'' {
            in_single = true;
            out.push('\'');
            tokens_outside.push(' ');
            i += 1;
            continue;
        }
        if b == b'"' {
            in_double = true;
            out.push('"');
            tokens_outside.push(' ');
            i += 1;
            continue;
        }
        if (b == b':' || b == b'@' || b == b'$') && trimmed[i + 1..].starts_with("book_id") {
            let after = i + 1 + "book_id".len();
            let boundary = after >= bytes.len() || !(bytes[after].is_ascii_alphanumeric() || bytes[after] == b'_');
            if boundary {
                out.push_str("?1");
                tokens_outside.push_str(" ?1 ");
                uses_param = true;
                i = after;
                continue;
            }
        }
        if b == b'?' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            let num = &trimmed[i + 1..j];
            if !num.is_empty() && num != "1" {
                return Err(forbidden_sql(
                    format!("Only ?1 / :book_id parameter is supported in sandbox SQL (found ?{num})"),
                    "Use :book_id (or ?1) for the active book_id and inline literal constants for dates/filters.",
                ));
            }
            out.push_str("?1");
            tokens_outside.push_str(" ?1 ");
            uses_param = true;
            i = j;
            continue;
        }
        out.push(b as char);
        tokens_outside.push((b as char).to_ascii_uppercase());
        i += 1;
    }

    if in_single || in_double {
        return Err(forbidden_sql("Unterminated string or identifier quote in SQL", "Close all quotes in SELECT query."));
    }

    let cleaned = out.trim().trim_end_matches(';').trim().to_string();
    let upper_outside = tokens_outside.trim().trim_end_matches(';').trim().to_string();
    if upper_outside.contains(';') {
        return Err(forbidden_sql(
            "Multiple SQL statements are forbidden in read-only wheel sandbox",
            "Combine logic into one SELECT or WITH ... SELECT statement.",
        ));
    }

    let words: Vec<&str> = upper_outside
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .collect();
    let Some(&first) = words.first() else {
        return Err(forbidden_sql("SQL query has no executable tokens", "Start with SELECT or WITH."));
    };
    if first != "SELECT" && first != "WITH" {
        return Err(forbidden_sql(
            format!("Read-only sandbox only allows SELECT or WITH queries (got '{first}')"),
            "For ledger mutations, use propose_expense or propose_custom_journal instead.",
        ));
    }
    for w in &words {
        if FORBIDDEN_SQL_TOKENS.contains(w) {
            return Err(forbidden_sql(
                format!("Forbidden keyword or internal table '{w}' in read-only sandbox"),
                "Query business tables only: accounts, transactions, transaction_lines, jm_module_docs, contacts, merchant_rules, ai_proposals.",
            ));
        }
    }

    let touches_book_table = words.iter().any(|w| BOOK_SCOPED_REFS.contains(w));
    let mentions_literal_book = cleaned.contains(&format!("'{book_id}'"));
    if touches_book_table && !uses_param && !mentions_literal_book {
        return Err(forbidden_sql(
            "Query touches book-scoped tables without filtering by :book_id",
            "Add `WHERE book_id = :book_id` (or `t.book_id = :book_id`) so the query never leaks across books.",
        ));
    }

    Ok((cleaned, uses_param))
}

/// Executes a read-only analytical SQL query inside triple-layered protection:
/// 1) AST/token allowlist + mandatory `book_id` filter check,
/// 2) SQLite `PRAGMA query_only = ON` VDBE write lock,
/// 3) Rolled-back savepoint (`commit = false`) + hard row cap + deterministic `i64` column sums.
pub fn run_readonly_sql(
    conn: &DbConn,
    book_id: &str,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<Value, CoreError> {
    let (rewritten, uses_param) = sanitize_and_rewrite_readonly_sql(sql, book_id)?;
    let (rewritten, uses_param) = crate::wheel_scope::scope_to_book(conn, &rewritten, uses_param)?;
    let cap = max_rows.unwrap_or(DEFAULT_MAX_ROWS).clamp(1, HARD_MAX_ROWS);
    let fetch_limit = cap + 1;
    let wrapped = format!("SELECT * FROM ({rewritten}) AS _obb_wheel LIMIT {fetch_limit}");

    conn.exec_batch("PRAGMA query_only = ON;")?;
    let res = conn.with_step_budget(MAX_VM_TICKS, |c| {
        c.in_savepoint("obb_wheel_readonly", false, |db| {
            let params: Vec<SqlParam> = if uses_param { vec![book_id.into()] } else { Vec::new() };
            db.query_json_rows(&wrapped, &params)
        })
    })
    .map_err(|e| {
        if e.message.to_ascii_lowercase().contains("interrupt") {
            forbidden_sql("Query exceeded the sandbox compute budget and was stopped", "Make it cheaper: filter by date range, avoid unbounded recursion or large cross joins, and aggregate with GROUP BY.")
        } else {
            e
        }
    });
    let _ = conn.exec_batch("PRAGMA query_only = OFF;");
    let mut rows = res?;

    let truncated = rows.len() > cap;
    if truncated {
        rows.truncate(cap);
    }

    let columns: Vec<String> = rows
        .first()
        .map(|r| r.keys().cloned().collect())
        .unwrap_or_default();

    let mut column_totals_cents = Map::new();
    for col in &columns {
        let lower = col.to_ascii_lowercase();
        if lower.ends_with("cents") || lower.ends_with("_cents") {
            let mut sum: i128 = 0;
            let mut any_num = false;
            for r in &rows {
                if let Some(n) = r.get(col).and_then(|v| v.as_i64()) {
                    sum += n as i128;
                    any_num = true;
                }
            }
            if any_num {
                let clamped = sum.clamp(i64::MIN as i128, i64::MAX as i128) as i64;
                column_totals_cents.insert(col.clone(), json!(clamped));
            }
        }
    }

    Ok(json!({
        "wheelKind": "readonly_sql",
        "bookId": book_id,
        "columns": columns,
        "rowCount": rows.len(),
        "truncated": truncated,
        "columnTotalsCents": column_totals_cents,
        "rows": rows
    }))
}

// ---------------------------------------------------------------------------
// Deterministic Integer-Cent & Basis-Point Formula Sheet VM
// ---------------------------------------------------------------------------

fn parse_input_value(item: &Value, override_val: Option<&Value>) -> Result<i64, CoreError> {
    let kind = item.get("kind").and_then(|v| v.as_str()).unwrap_or("cents");
    let src = override_val
        .or_else(|| item.get("value"))
        .or_else(|| item.get("defaultValue"))
        .unwrap_or(&Value::Null);

    match kind {
        "cents" => {
            if let Some(c) = override_val.and_then(|v| v.get("cents")).and_then(|v| v.as_i64()) {
                return Ok(c);
            }
            if override_val.is_none() {
                if let Some(c) = item.get("defaultCents").and_then(|v| v.as_i64()) {
                    return Ok(c);
                }
            }
            match src {
                Value::Number(n) => {
                    if item.get("isMajorUnits").and_then(|v| v.as_bool()) == Some(true) || override_val.is_some() && n.is_f64() {
                        Ok(Cents::from_dollars(n.as_f64().unwrap_or(0.0)).0)
                    } else if let Some(i) = n.as_i64() {
                        Ok(i)
                    } else {
                        Ok(Cents::from_dollars(n.as_f64().unwrap_or(0.0)).0)
                    }
                }
                Value::String(s) => {
                    let clean = s.trim().trim_start_matches('$').replace(',', "");
                    let f: f64 = clean.parse().map_err(|_| expr_err(format!("invalid money input '{s}'")))?;
                    Ok(Cents::from_dollars(f).0)
                }
                _ => Ok(0),
            }
        }
        "bps" | "percent_bps" => match src {
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Ok(i)
                } else {
                    Ok((n.as_f64().unwrap_or(0.0) * 100.0).round() as i64)
                }
            }
            Value::String(s) => {
                let clean = s.trim().trim_end_matches('%').trim();
                let f: f64 = clean.parse().map_err(|_| expr_err(format!("invalid percent input '{s}'")))?;
                Ok((f * 100.0).round() as i64)
            }
            _ => Ok(item.get("defaultBps").and_then(|v| v.as_i64()).unwrap_or(0)),
        },
        _ => match src {
            Value::Number(n) => Ok(n.as_i64().unwrap_or_else(|| n.as_f64().unwrap_or(0.0).round() as i64)),
            Value::String(s) => Ok(s.trim().parse::<i64>().unwrap_or(0)),
            _ => Ok(0),
        },
    }
}

fn eval_live_binding(conn: &DbConn, book_id: &str, b: &Value) -> Result<i64, CoreError> {
    let kind = b.get("kind").and_then(|v| v.as_str()).unwrap_or("expense_sum");
    let from = b.get("dateFrom").and_then(|v| v.as_str()).unwrap_or("0000-01-01");
    let to = b.get("dateTo").and_then(|v| v.as_str()).unwrap_or("9999-12-31");
    let text = b.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();

    match kind {
        "cash_balance" => Ok(conn
            .query_i64(
                r#"SELECT COALESCE(SUM(balance_cents), 0) FROM accounts
                   WHERE book_id = ? AND archived = 0 AND kind = 'asset'
                     AND (sub_kind IN ('bank', 'cash') OR code = '1000')"#,
                &[book_id.into()],
            )?
            .unwrap_or(0)),
        "receivable_open" => Ok(conn
            .query_i64(
                r#"SELECT COALESCE(SUM(total_cents - paid_cents), 0) FROM jm_module_docs
                   WHERE book_id = ? AND doc_type = 'invoice' AND status IN ('issued','sent','partial')
                     AND total_cents > paid_cents"#,
                &[book_id.into()],
            )?
            .unwrap_or(0)),
        "account_balance" => {
            let acc_ref = b.get("account").and_then(|v| v.as_str()).unwrap_or("1000");
            let meta = resolve_account_meta(conn, book_id, acc_ref)?;
            Ok(conn
                .query_i64("SELECT balance_cents FROM accounts WHERE id = ?", &[meta.id.into()])?
                .unwrap_or(0))
        }
        "income_sum" | "expense_sum" => {
            let acct_kind = if kind == "income_sum" { "revenue" } else { "expense" };
            let sign_sql = if kind == "income_sum" {
                "COALESCE(SUM(tl.credit_cents - tl.debit_cents), 0)"
            } else {
                "COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0)"
            };
            if let Some(acc) = b.get("account").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                if let Ok(meta) = resolve_account_meta(conn, book_id, acc) {
                    return Ok(conn
                        .query_i64(
                            &format!(
                                "SELECT {sign_sql} FROM transaction_lines tl JOIN transactions t ON t.id = tl.transaction_id
                                 WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ? AND tl.account_id = ?"
                            ),
                            &[book_id.into(), from.into(), to.into(), meta.id.into()],
                        )?
                        .unwrap_or(0));
                }
            }
            if !text.is_empty() {
                let pat = format!("%{}%", text.to_lowercase());
                return Ok(conn
                    .query_i64(
                        &format!(
                            "SELECT {sign_sql} FROM transaction_lines tl
                             JOIN transactions t ON t.id = tl.transaction_id
                             JOIN accounts a ON a.id = tl.account_id
                             WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ?
                               AND a.kind = ? AND (LOWER(t.memo) LIKE ? OR LOWER(a.name) LIKE ?)"
                        ),
                        &[book_id.into(), from.into(), to.into(), acct_kind.into(), pat.as_str().into(), pat.as_str().into()],
                    )?
                    .unwrap_or(0));
            }
            Ok(conn
                .query_i64(
                    &format!(
                        "SELECT {sign_sql} FROM transaction_lines tl
                         JOIN transactions t ON t.id = tl.transaction_id
                         JOIN accounts a ON a.id = tl.account_id
                         WHERE t.book_id = ? AND t.status = 'posted' AND t.date >= ? AND t.date <= ? AND a.kind = ?"
                    ),
                    &[book_id.into(), from.into(), to.into(), acct_kind.into()],
                )?
                .unwrap_or(0))
        }
        other => Err(expr_err(format!("unsupported live binding kind '{other}'"))),
    }
}

/// Pure integer `i128` annuity payment in cents: `P * r * (1+r)^n / ((1+r)^n - 1)`.
pub fn calc_annuity_pmt_cents(principal_cents: i128, annual_rate_bps: i128, months: i128) -> i128 {
    let n = months.clamp(1, 600);
    if principal_cents <= 0 {
        return 0;
    }
    if annual_rate_bps <= 0 {
        return (principal_cents + n / 2) / n;
    }
    const SCALE: i128 = 1_000_000_000_000;
    let r = (annual_rate_bps * SCALE + 60_000) / 120_000;
    let base = SCALE + r;
    let mut pow_n = SCALE;
    for _ in 0..n {
        pow_n = (pow_n * base + SCALE / 2) / SCALE;
    }
    let denom = pow_n - SCALE;
    if denom <= 0 {
        return (principal_cents + n / 2) / n;
    }
    let factor = (r * pow_n + SCALE / 2) / SCALE;
    let numer = principal_cents * factor;
    (numer + denom / 2) / denom
}

struct ExprParser<'a> {
    src: &'a [u8],
    pos: usize,
    env: &'a HashMap<String, i128>,
}

impl<'a> ExprParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.src.len() && self.src[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn parse_expr(&mut self) -> Result<i128, CoreError> {
        let mut v = self.parse_term()?;
        loop {
            self.skip_ws();
            if self.pos >= self.src.len() {
                break;
            }
            match self.src[self.pos] {
                b'+' => {
                    self.pos += 1;
                    v = v.saturating_add(self.parse_term()?);
                }
                b'-' => {
                    self.pos += 1;
                    v = v.saturating_sub(self.parse_term()?);
                }
                _ => break,
            }
        }
        Ok(v)
    }

    fn parse_term(&mut self) -> Result<i128, CoreError> {
        let mut v = self.parse_unary()?;
        loop {
            self.skip_ws();
            if self.pos >= self.src.len() {
                break;
            }
            match self.src[self.pos] {
                b'*' => {
                    self.pos += 1;
                    v = v.saturating_mul(self.parse_unary()?);
                }
                b'/' => {
                    self.pos += 1;
                    let rhs = self.parse_unary()?;
                    v = if rhs == 0 {
                        0
                    } else {
                        let sign = if (v < 0) ^ (rhs < 0) { -1 } else { 1 };
                        sign * ((v.abs() + rhs.abs() / 2) / rhs.abs())
                    };
                }
                _ => break,
            }
        }
        Ok(v)
    }

    fn parse_unary(&mut self) -> Result<i128, CoreError> {
        self.skip_ws();
        if self.pos < self.src.len() {
            if self.src[self.pos] == b'-' {
                self.pos += 1;
                return Ok(-self.parse_unary()?);
            }
            if self.src[self.pos] == b'+' {
                self.pos += 1;
                return self.parse_unary();
            }
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<i128, CoreError> {
        self.skip_ws();
        if self.pos >= self.src.len() {
            return Err(expr_err("unexpected end of formula expression"));
        }
        if self.src[self.pos] == b'(' {
            self.pos += 1;
            let v = self.parse_expr()?;
            self.skip_ws();
            if self.pos >= self.src.len() || self.src[self.pos] != b')' {
                return Err(expr_err("missing closing ')' in formula expression"));
            }
            self.pos += 1;
            return Ok(v);
        }
        if self.src[self.pos].is_ascii_digit() {
            let start = self.pos;
            while self.pos < self.src.len() && (self.src[self.pos].is_ascii_digit() || self.src[self.pos] == b'_') {
                self.pos += 1;
            }
            let s = std::str::from_utf8(&self.src[start..self.pos]).unwrap_or("0").replace('_', "");
            return s.parse::<i128>().map_err(|_| expr_err(format!("invalid integer literal '{s}'")));
        }
        if self.src[self.pos].is_ascii_alphabetic() || self.src[self.pos] == b'_' {
            let start = self.pos;
            while self.pos < self.src.len() && (self.src[self.pos].is_ascii_alphanumeric() || self.src[self.pos] == b'_') {
                self.pos += 1;
            }
            let ident = std::str::from_utf8(&self.src[start..self.pos]).unwrap_or("");
            self.skip_ws();
            if self.pos < self.src.len() && self.src[self.pos] == b'(' {
                self.pos += 1;
                let mut args = Vec::new();
                self.skip_ws();
                if self.pos < self.src.len() && self.src[self.pos] != b')' {
                    loop {
                        args.push(self.parse_expr()?);
                        self.skip_ws();
                        if self.pos < self.src.len() && self.src[self.pos] == b',' {
                            self.pos += 1;
                            continue;
                        }
                        break;
                    }
                }
                if self.pos >= self.src.len() || self.src[self.pos] != b')' {
                    return Err(expr_err(format!("missing ')' in call to {ident}()")));
                }
                self.pos += 1;
                return eval_fn(ident, &args);
            }
            return self
                .env
                .get(ident)
                .copied()
                .ok_or_else(|| expr_err(format!("unknown formula variable '{ident}'")));
        }
        Err(expr_err(format!("unexpected character '{}' in formula", self.src[self.pos] as char)))
    }
}

fn round_div(numer: i128, denom: i128) -> i128 {
    if denom == 0 {
        return 0;
    }
    let sign = if (numer < 0) ^ (denom < 0) { -1 } else { 1 };
    sign * ((numer.abs() + denom.abs() / 2) / denom.abs())
}

fn eval_fn(name: &str, a: &[i128]) -> Result<i128, CoreError> {
    match name {
        "pct" | "mul_bps" if a.len() == 2 => Ok(round_div(a[0].saturating_mul(a[1]), 10_000)),
        "div_bps" if a.len() == 2 => Ok(round_div(a[0].saturating_mul(10_000), a[1])),
        "tax_exc" if a.len() == 2 => Ok(round_div(a[0].saturating_mul(a[1]), 10_000)),
        "tax_inc" if a.len() == 2 => {
            let gross = a[0];
            let bps = a[1].max(0);
            let net = round_div(gross.saturating_mul(10_000), 10_000 + bps);
            Ok(gross - net)
        }
        "rem" if !a.is_empty() => Ok(a[1..].iter().fold(a[0], |acc, x| acc.saturating_sub(*x))),
        "pmt" if a.len() == 3 => Ok(calc_annuity_pmt_cents(a[0], a[1], a[2])),
        "min" if a.len() == 2 => Ok(a[0].min(a[1])),
        "max" if a.len() == 2 => Ok(a[0].max(a[1])),
        "abs" if a.len() == 1 => Ok(a[0].abs()),
        _ => Err(expr_err(format!("unsupported function or arity: {name}({} args)", a.len()))),
    }
}

pub fn eval_wheel_expr(expr: &str, env: &HashMap<String, i128>) -> Result<i64, CoreError> {
    let mut parser = ExprParser { src: expr.as_bytes(), pos: 0, env };
    let v = parser.parse_expr()?;
    parser.skip_ws();
    if parser.pos != parser.src.len() {
        return Err(expr_err(format!("trailing syntax in expression '{expr}'")));
    }
    Ok(v.clamp(i64::MIN as i128, i64::MAX as i128) as i64)
}

/// Evaluates a declarative formula/calculator sheet with live ledger bindings and optional
/// user overrides, returning deterministic integer-cent/bps outputs + resolved journal template.
pub fn eval_formula_sheet(
    conn: &DbConn,
    book_id: &str,
    spec: &Value,
    overrides: Option<&Value>,
) -> Result<Value, CoreError> {
    let title = spec.get("title").and_then(|v| v.as_str()).unwrap_or("测算工具");
    let mut env: HashMap<String, i128> = HashMap::new();
    let mut resolved_inputs = Vec::new();
    let ov_map = overrides.and_then(|v| v.as_object());

    if let Some(inputs) = spec.get("inputs").and_then(|v| v.as_array()) {
        for item in inputs {
            let key = item
                .get("key")
                .and_then(|v| v.as_str())
                .ok_or_else(|| expr_err("each formula input requires a 'key'"))?;
            let kind = item.get("kind").and_then(|v| v.as_str()).unwrap_or("cents");
            let val = parse_input_value(item, ov_map.and_then(|m| m.get(key)))?;
            env.insert(key.to_string(), val as i128);
            resolved_inputs.push(json!({
                "key": key,
                "label": item.get("label").and_then(|v| v.as_str()).unwrap_or(key),
                "kind": kind,
                "value": val,
                "unit": item.get("unit").and_then(|v| v.as_str()).unwrap_or(kind)
            }));
        }
    }

    let mut resolved_bindings = Vec::new();
    if let Some(bindings) = spec.get("bindings").and_then(|v| v.as_array()) {
        for b in bindings {
            let key = b
                .get("key")
                .and_then(|v| v.as_str())
                .ok_or_else(|| expr_err("each binding requires a 'key'"))?;
            let val = eval_live_binding(conn, book_id, b)?;
            env.insert(key.to_string(), val as i128);
            resolved_bindings.push(json!({
                "key": key,
                "label": b.get("label").and_then(|v| v.as_str()).unwrap_or(key),
                "kind": b.get("kind").and_then(|v| v.as_str()).unwrap_or("expense_sum"),
                "cents": val
            }));
        }
    }

    let rows_spec = spec
        .get("rows")
        .and_then(|v| v.as_array())
        .ok_or_else(|| expr_err("formula sheet requires a non-empty 'rows' array"))?;
    if rows_spec.is_empty() {
        return Err(expr_err("formula sheet 'rows' cannot be empty"));
    }

    let mut resolved_rows = Vec::with_capacity(rows_spec.len());
    for r in rows_spec {
        let key = r
            .get("key")
            .and_then(|v| v.as_str())
            .ok_or_else(|| expr_err("each formula row requires a 'key'"))?;
        let expr = r
            .get("expr")
            .and_then(|v| v.as_str())
            .ok_or_else(|| expr_err(format!("formula row '{key}' requires 'expr'")))?;
        let val = eval_wheel_expr(expr, &env)?;
        env.insert(key.to_string(), val as i128);
        resolved_rows.push(json!({
            "key": key,
            "label": r.get("label").and_then(|v| v.as_str()).unwrap_or(key),
            "expr": expr,
            "unit": r.get("unit").and_then(|v| v.as_str()).unwrap_or("cents"),
            "value": val,
            "tone": r.get("tone").and_then(|v| v.as_str()).unwrap_or("neutral"),
            "highlight": r.get("highlight").and_then(|v| v.as_bool()).unwrap_or(false),
            "note": r.get("note").and_then(|v| v.as_str()).unwrap_or("")
        }));
    }

    let ready_journal = spec.get("journalTemplate").and_then(|tpl| {
        let lines = tpl.get("lines")?.as_array()?;
        let mut out_lines = Vec::new();
        for ln in lines {
            let debit = ln
                .get("debitVar")
                .and_then(|v| v.as_str())
                .and_then(|k| env.get(k).copied())
                .map(|x| x as i64)
                .or_else(|| ln.get("debitCents").and_then(|v| v.as_i64()))
                .unwrap_or(0);
            let credit = ln
                .get("creditVar")
                .and_then(|v| v.as_str())
                .and_then(|k| env.get(k).copied())
                .map(|x| x as i64)
                .or_else(|| ln.get("creditCents").and_then(|v| v.as_i64()))
                .unwrap_or(0);
            if debit > 0 || credit > 0 {
                out_lines.push(json!({
                    "account": ln.get("account").and_then(|v| v.as_str()).unwrap_or("9270"),
                    "debit_cents": debit,
                    "credit_cents": credit,
                    "memo": ln.get("memo").and_then(|v| v.as_str()).unwrap_or("")
                }));
            }
        }
        if out_lines.len() >= 2 {
            Some(json!({
                "title": tpl.get("title").and_then(|v| v.as_str()).unwrap_or(title),
                "memo": tpl.get("memo").and_then(|v| v.as_str()).unwrap_or(title),
                "color_role": tpl.get("colorRole").and_then(|v| v.as_str()).unwrap_or("neutral"),
                "lines": out_lines
            }))
        } else {
            None
        }
    });

    Ok(json!({
        "wheelKind": "formula_sheet",
        "bookId": book_id,
        "title": title,
        "explanation": spec.get("explanation").and_then(|v| v.as_str()).unwrap_or(""),
        "inputs": resolved_inputs,
        "bindings": resolved_bindings,
        "rows": resolved_rows,
        "readyJournal": ready_journal
    }))
}
