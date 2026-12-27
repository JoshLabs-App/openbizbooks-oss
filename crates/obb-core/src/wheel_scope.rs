//! 用途：只读沙盒 SQL 的「按账本圈地」：把业务表在这条查询里替换成只含当前账本的同名临时视图（CTE），并拒绝读其它表。

use crate::errors::{CoreError, CODE_SANDBOX_SQL_FORBIDDEN};
use crate::sqlite::DbConn;
use std::collections::BTreeSet;

/// (表名, 圈地用的过滤子句)：查询里写到这些表，读到的永远只是 `?1`（当前账本）的行。
const SCOPED: &[(&str, &str)] = &[
    ("TRANSACTIONS", "book_id = ?1"),
    ("ACCOUNTS", "book_id = ?1"),
    ("CONTACTS", "book_id = ?1"),
    ("JM_MODULE_DOCS", "book_id = ?1"),
    ("MODULE_REGISTRY", "book_id = ?1"),
    ("MERCHANT_RULES", "book_id = ?1"),
    ("AI_PROPOSALS", "book_id = ?1"),
    ("AI_CUSTOM_TOOLS", "book_id = ?1"),
    ("TRANSACTION_LINES", "transaction_id IN (SELECT id FROM main.transactions WHERE book_id = ?1)"),
];

fn deny(msg: String, hint: &str) -> CoreError {
    CoreError::with_recovery(CODE_SANDBOX_SQL_FORBIDDEN, msg, hint, Some("run_wheel_sandbox"))
}

/// 返回 (单引号文本里的内容, 单引号之外的大写单词)。注释已在上游剥掉。
fn split_words(sql: &str) -> (Vec<String>, Vec<String>) {
    let (mut lits, mut outside) = (Vec::new(), String::new());
    let mut cur: Option<String> = None;
    let mut it = sql.chars().peekable();
    while let Some(c) = it.next() {
        match cur.as_mut() {
            Some(lit) => {
                if c == '\'' {
                    if it.peek() == Some(&'\'') {
                        lit.push('\'');
                        it.next();
                    } else {
                        lits.push(cur.take().unwrap_or_default());
                        outside.push(' ');
                    }
                } else {
                    lit.push(c);
                }
            }
            None if c == '\'' => cur = Some(String::new()),
            None => outside.push(c.to_ascii_uppercase()),
        }
    }
    let words = outside
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect();
    (lits, words)
}

/// 把 `sql`（已通过关键字检查、`:book_id` 已改写为 `?1`）圈到当前账本。
/// 返回新 SQL 以及它是否用到了 `?1`。
pub fn scope_to_book(conn: &DbConn, sql: &str, uses_param: bool) -> Result<(String, bool), CoreError> {
    let tables: BTreeSet<String> = conn
        .query_json_rows("SELECT name FROM sqlite_master WHERE type IN ('table','view')", &[])?
        .iter()
        .filter_map(|r| r.get("name").and_then(|v| v.as_str()).map(|s| s.to_ascii_uppercase()))
        .collect();
    let scoped: BTreeSet<&str> = SCOPED.iter().map(|(n, _)| *n).collect();
    let (lits, words) = split_words(sql);

    let mut used: Vec<&(&str, &str)> = Vec::new();
    for w in &words {
        if w == "MAIN" || w == "TEMP" || w == "TEMPORARY" {
            return Err(deny(format!("Schema qualifier '{w}' is not allowed in read-only sandbox SQL"), "Refer to tables by plain name (transactions, accounts, ...)."));
        }
        if tables.contains(w.as_str()) && !scoped.contains(w.as_str()) {
            return Err(deny(
                format!("Table '{}' is not readable from the sandbox", w.to_ascii_lowercase()),
                "Readable tables: accounts, transactions, transaction_lines, contacts, jm_module_docs, module_registry, merchant_rules, ai_proposals, ai_custom_tools.",
            ));
        }
        if let Some(e) = SCOPED.iter().find(|(n, _)| *n == w) {
            if !used.iter().any(|u| u.0 == e.0) {
                used.push(e);
            }
        }
    }
    // SQLite 允许把单引号字符串当标识符用（FROM 'jm_oplog'），所以字符串字面量也要查。
    for l in &lits {
        let u = l.trim().to_ascii_uppercase();
        if tables.contains(&u) && !scoped.contains(u.as_str()) {
            return Err(deny(format!("Table '{}' is not readable from the sandbox", l.trim()), "Use plain identifiers for the readable business tables."));
        }
        if let Some(e) = SCOPED.iter().find(|(n, _)| *n == u) {
            if !used.iter().any(|x| x.0 == e.0) {
                used.push(e);
            }
        }
    }
    if used.is_empty() {
        return Ok((sql.to_string(), uses_param));
    }
    let prelude: Vec<String> = used
        .iter()
        .map(|(n, filter)| {
            let lower = n.to_ascii_lowercase();
            format!("{lower} AS (SELECT * FROM main.{lower} WHERE {filter})")
        })
        .collect();
    let prelude = prelude.join(", ");
    let trimmed = sql.trim_start();
    let upper = trimmed.to_ascii_uppercase();
    let out = if upper.starts_with("WITH") && trimmed[4..].starts_with(|c: char| c.is_whitespace() || c == '(') {
        let rest = trimmed[4..].trim_start();
        let (recursive, rest) = if rest.to_ascii_uppercase().starts_with("RECURSIVE") && rest[9..].starts_with(|c: char| c.is_whitespace()) {
            ("RECURSIVE ", rest[9..].trim_start())
        } else {
            ("", rest)
        };
        format!("WITH {recursive}{prelude}, {rest}")
    } else {
        format!("WITH {prelude} {trimmed}")
    };
    Ok((out, true))
}
