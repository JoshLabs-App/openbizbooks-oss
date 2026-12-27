//! 用途：管理商户分类记忆规则（merchant_rules）的自动学习、精确撤销与记账匹配。

use crate::errors::CoreError;
use crate::ledger_db::resolve_account_meta;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MerchantRuleView {
    pub id: String,
    pub book_id: String,
    pub merchant_pattern: String,
    pub expense_account_id: String,
    pub payment_account_id: Option<String>,
    pub default_tax_code: String,
    pub hit_count: i64,
    pub verified: bool,
    pub last_used_at: String,
}

pub fn normalize_merchant_pattern(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

/// Forgets one merchant rule (owner "undo" after the colleague said 记住了). Exact pattern only, never fuzzy.
pub fn delete_merchant_rule(
    conn: &DbConn,
    book_id: &str,
    merchant_pattern: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<bool, CoreError> {
    let norm = normalize_merchant_pattern(merchant_pattern);
    let rule_id = format!("mr:{book_id}:{norm}");
    let n = conn
        .query_i64(
            "SELECT COUNT(*) FROM merchant_rules WHERE book_id = ? AND merchant_pattern = ?",
            &[book_id.into(), norm.as_str().into()],
        )?
        .unwrap_or(0);
    if n == 0 {
        return Ok(false);
    }
    conn.execute(
        "DELETE FROM merchant_rules WHERE book_id = ? AND merchant_pattern = ?",
        &[book_id.into(), norm.as_str().into()],
    )?;
    record_entity_mutation(conn, book_id, "merchant_rule", &rule_id, "delete", device_id, now_iso)?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
pub fn upsert_merchant_rule(
    conn: &DbConn,
    book_id: &str,
    merchant_pattern: &str,
    expense_account: &str,
    payment_account: Option<&str>,
    default_tax_code: &str,
    verified: bool,
    device_id: &str,
    now_iso: &str,
) -> Result<MerchantRuleView, CoreError> {
    let norm = normalize_merchant_pattern(merchant_pattern);
    if norm.is_empty() {
        return Err(CoreError::invalid_input("merchant_pattern cannot be empty"));
    }
    let exp_meta = resolve_account_meta(conn, book_id, expense_account)?;
    let pay_id = match payment_account.filter(|s| !s.trim().is_empty()) {
        Some(p) => Some(resolve_account_meta(conn, book_id, p)?.id),
        None => None,
    };
    let rule_id = format!("mr:{book_id}:{norm}");

    conn.execute(
        r#"INSERT INTO merchant_rules
           (id, book_id, merchant_pattern, expense_account_id, payment_account_id,
            default_tax_code, hit_count, verified, last_used_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
           ON CONFLICT(book_id, merchant_pattern) DO UPDATE SET
             expense_account_id = excluded.expense_account_id,
             payment_account_id = excluded.payment_account_id,
             default_tax_code = excluded.default_tax_code,
             hit_count = merchant_rules.hit_count + 1,
             verified = MAX(merchant_rules.verified, excluded.verified),
             last_used_at = excluded.last_used_at,
             updated_at = excluded.updated_at"#,
        &[
            rule_id.as_str().into(),
            book_id.into(),
            norm.as_str().into(),
            exp_meta.id.as_str().into(),
            pay_id.as_deref().into(),
            default_tax_code.into(),
            verified.into(),
            now_iso.into(),
            now_iso.into(),
            now_iso.into(),
        ],
    )?;

    let saved_id = conn
        .query_string(
            "SELECT id FROM merchant_rules WHERE book_id = ? AND merchant_pattern = ?",
            &[book_id.into(), norm.as_str().into()],
        )?
        .unwrap_or(rule_id);

    record_entity_mutation(
        conn,
        book_id,
        "merchant_rule",
        &saved_id,
        "upsert",
        device_id,
        now_iso,
    )?;

    let mut rows = conn.query_json_rows(
        "SELECT * FROM merchant_rules WHERE id = ?",
        &[saved_id.as_str().into()],
    )?;
    let row = rows.pop().unwrap_or_default();
    Ok(MerchantRuleView {
        id: row.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        book_id: book_id.to_string(),
        merchant_pattern: row.get("merchant_pattern").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        expense_account_id: row.get("expense_account_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        payment_account_id: row.get("payment_account_id").and_then(|v| v.as_str()).map(String::from),
        default_tax_code: row.get("default_tax_code").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        hit_count: row.get("hit_count").and_then(|v| v.as_i64()).unwrap_or(1),
        verified: row.get("verified").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
        last_used_at: row.get("last_used_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
    })
}

pub fn match_merchant_rule(
    conn: &DbConn,
    book_id: &str,
    merchant_or_memo: &str,
) -> Result<Option<MerchantRuleView>, CoreError> {
    let norm = normalize_merchant_pattern(merchant_or_memo);
    if norm.is_empty() {
        return Ok(None);
    }
    let rows = conn.query_json_rows(
        r#"SELECT * FROM merchant_rules
           WHERE book_id = ?
           ORDER BY verified DESC, hit_count DESC, LENGTH(merchant_pattern) DESC"#,
        &[book_id.into()],
    )?;
    for row in rows {
        let pat = row
            .get("merchant_pattern")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if !pat.is_empty() && (norm == pat || norm.contains(pat)) {
            return Ok(Some(MerchantRuleView {
                id: row.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                book_id: book_id.to_string(),
                merchant_pattern: pat.to_string(),
                expense_account_id: row.get("expense_account_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                payment_account_id: row.get("payment_account_id").and_then(|v| v.as_str()).map(String::from),
                default_tax_code: row.get("default_tax_code").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                hit_count: row.get("hit_count").and_then(|v| v.as_i64()).unwrap_or(1),
                verified: row.get("verified").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
                last_used_at: row.get("last_used_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            }));
        }
    }
    Ok(None)
}

pub fn list_merchant_rules(
    conn: &DbConn,
    book_id: &str,
) -> Result<Vec<MerchantRuleView>, CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT * FROM merchant_rules
           WHERE book_id = ?
           ORDER BY verified DESC, hit_count DESC, updated_at DESC LIMIT 100"#,
        &[book_id.into()],
    )?;
    Ok(rows
        .into_iter()
        .map(|row| MerchantRuleView {
            id: row.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            book_id: book_id.to_string(),
            merchant_pattern: row.get("merchant_pattern").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            expense_account_id: row.get("expense_account_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            payment_account_id: row.get("payment_account_id").and_then(|v| v.as_str()).map(String::from),
            default_tax_code: row.get("default_tax_code").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            hit_count: row.get("hit_count").and_then(|v| v.as_i64()).unwrap_or(1),
            verified: row.get("verified").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
            last_used_at: row.get("last_used_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        })
        .collect())
}
