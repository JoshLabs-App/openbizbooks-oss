//! 用途：体检 2026-12-23 H2，先记账后登录时，本机账本与云端同编号账本撞车。
//!
//! 已决定的语义：本机账本已有内容、云端有同编号账本 → 本机账本整本改编号另存为新账本，
//! 云端账本原样不动，不做静默合并，本机条目一条不丢。
//!
//! 做法：在同一个事务里把整本账（科目、条目、联系人、模块单据、AI 草稿等）的编号从 `book_id` 改为 `new_book_id`，
//! 随科目一起改的「以账本编号开头」的科目编号（如 `default:1000` -> `local-x:1000`）同步改到引用处，
//! 再把这本账从未上云的旧流水换成按新账本当前内容重新生成的流水。只处理「从未同步过」的账本，
//! 同步过的账本报 `BOOK_ALREADY_SYNCED`，由调用方走正常同步。不改库结构。
//!
//! `local_only = true`（换账号登录：这本账是上一个账号的）：同步过的账本也可以挪，挪后在账本行的
//! `metadata_json` 里打上 `localOnly`，`sync.preparePush` 从此不再带它的流水和账本信息，它只留在本机，
//! 一条都不会上传到当前账号；旧流水全部丢掉（它们属于上一个账号的云端），也不重新生成。
use serde_json::{json, Value};

use crate::errors::CoreError;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;

/// 只按账本编号归属、行编号全局唯一的表：直接改 `book_id`。
const PLAIN_BOOK_TABLES: &[&str] = &[
    "contacts",
    "transactions",
    "jm_module_docs",
    "ai_proposals",
    "merchant_rules",
    "ai_custom_tools",
    "jm_learned_intents",
    "jm_friction_events",
    "jm_reminders",
    "jm_outbox",
    "jm_legacy_records",
];

fn ids(conn: &DbConn, sql: &str, book_id: &str) -> Result<Vec<String>, CoreError> {
    Ok(conn
        .query_json_rows(sql, &[book_id.into()])?
        .into_iter()
        .filter_map(|r| r.get("k").and_then(|v| v.as_str()).map(str::to_string))
        .collect())
}

pub fn set_book_aside(
    conn: &DbConn,
    book_id: &str,
    new_book_id: &str,
    new_name: &str,
    device_id: &str,
    now: &str,
    local_only: bool,
) -> Result<Value, CoreError> {
    let (x, y) = (book_id.trim(), new_book_id.trim());
    if x.is_empty() || y.is_empty() || new_name.trim().is_empty() {
        return Err(CoreError::invalid_input("bookId, newBookId and newName are required"));
    }
    if x == y {
        return Err(CoreError::invalid_input("newBookId must differ from bookId"));
    }
    let count = |sql: &str, id: &str| -> Result<i64, CoreError> {
        Ok(conn.query_i64(sql, &[id.into()])?.unwrap_or(0))
    };
    if count("SELECT COUNT(*) FROM books WHERE id = ?", x)? == 0 {
        return Err(CoreError::not_found("BOOK_NOT_FOUND", format!("book '{x}' not found")));
    }
    if count("SELECT COUNT(*) FROM books WHERE id = ?", y)? > 0 {
        return Err(CoreError::new("BOOK_ID_TAKEN", format!("book '{y}' already exists")));
    }
    // 同步过的账本不是「本机独有」的：云端已经有它的流水或本机已拉过它，交给正常同步。
    if !local_only
        && (count("SELECT COUNT(*) FROM jm_oplog WHERE book_id = ? AND server_seq IS NOT NULL", x)? > 0
        || count("SELECT COALESCE(MAX(last_pulled_seq), 0) FROM jm_sync_state WHERE book_id = ?", x)? > 0)
    {
        return Err(CoreError::new(
            "BOOK_ALREADY_SYNCED",
            format!("book '{x}' has already been synced with the cloud"),
        ));
    }

    let moved_txs = conn.in_transaction(|db| {
        db.execute("UPDATE jm_core_context SET applying_remote = 1 WHERE id = 1", &[])?;
        let res = (|| -> Result<i64, CoreError> {
            // 新账本行：复制原账本行，换编号和名字（外键要求先有新行，子表才能挂过去）。
            db.execute(
                r#"INSERT INTO books (id, name, legal_name, country, region, currency, legal_form, tax_registered,
                       tax_registration_number, tax_method, tax_reporting_period, fiscal_year_end_month,
                       active_taxpack_id, metadata_json, created_at, updated_at)
                   SELECT ?, ?, legal_name, country, region, currency, legal_form, tax_registered,
                       tax_registration_number, tax_method, tax_reporting_period, fiscal_year_end_month,
                       active_taxpack_id, metadata_json, created_at, ?
                   FROM books WHERE id = ?"#,
                &[y.into(), new_name.trim().into(), now.into(), x.into()],
            )?;

            // 科目：编号以「旧账本编号:」开头的换成新账本编号开头。
            let old_prefix = format!("{x}:");
            let new_prefix = format!("{y}:");
            let old_len = old_prefix.chars().count() as i64;
            let remap = |col: &str| {
                format!("CASE WHEN substr({col}, 1, {old_len}) = ? THEN ? || substr({col}, {} ) ELSE {col} END", old_len + 1)
            };
            db.execute(
                &format!("UPDATE accounts SET id = {}, book_id = ? WHERE book_id = ?", remap("id")),
                &[old_prefix.as_str().into(), new_prefix.as_str().into(), y.into(), x.into()],
            )?;
            db.execute(
                &format!(
                    "UPDATE transaction_lines SET account_id = {} WHERE transaction_id IN (SELECT id FROM transactions WHERE book_id = ?)",
                    remap("account_id")
                ),
                &[old_prefix.as_str().into(), new_prefix.as_str().into(), x.into()],
            )?;
            for col in ["expense_account_id", "payment_account_id"] {
                db.execute(
                    &format!("UPDATE merchant_rules SET {col} = {} WHERE book_id = ? AND {col} IS NOT NULL", remap(col)),
                    &[old_prefix.as_str().into(), new_prefix.as_str().into(), x.into()],
                )?;
            }
            // 单据与 AI 草稿的 JSON 里引用的科目编号（JSON 字符串值以 "旧编号: 开头）。
            let (from_q, to_q) = (format!("\"{x}:"), format!("\"{y}:"));
            for table in ["jm_module_docs", "ai_proposals"] {
                db.execute(
                    &format!("UPDATE {table} SET payload_json = REPLACE(payload_json, ?, ?) WHERE book_id = ? AND instr(payload_json, ?) > 0"),
                    &[from_q.as_str().into(), to_q.as_str().into(), x.into(), from_q.as_str().into()],
                )?;
            }
            for table in PLAIN_BOOK_TABLES {
                db.execute(&format!("UPDATE {table} SET book_id = ? WHERE book_id = ?"), &[y.into(), x.into()])?;
            }
            db.execute("UPDATE module_registry SET book_id = ? WHERE book_id = ?", &[y.into(), x.into()])?;

            // 旧账本行此时已没有子行；流水与同步状态都是「从未上云」的，丢掉后按新账本内容重新生成。
            db.execute("DELETE FROM books WHERE id = ?", &[x.into()])?;
            db.execute("DELETE FROM jm_oplog WHERE book_id = ?", &[x.into()])?;
            db.execute("DELETE FROM jm_sync_state WHERE book_id = ?", &[x.into()])?;

            if local_only {
                let raw = db.query_string("SELECT metadata_json FROM books WHERE id = ?", &[y.into()])?.unwrap_or_default();
                let mut meta: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                if !meta.is_object() {
                    meta = json!({});
                }
                meta["localOnly"] = json!(true);
                db.execute(
                    "UPDATE books SET metadata_json = ? WHERE id = ?",
                    &[serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into()).into(), y.into()],
                )?;
                return Ok(count("SELECT COUNT(*) FROM transactions WHERE book_id = ?", y)?);
            }
            record_entity_mutation(db, y, "book", y, "upsert", device_id, now)?;
            for (etype, sql) in [
                ("account", "SELECT id AS k FROM accounts WHERE book_id = ? ORDER BY rowid"),
                ("contact", "SELECT id AS k FROM contacts WHERE book_id = ? ORDER BY rowid"),
                ("transaction", "SELECT id AS k FROM transactions WHERE book_id = ? ORDER BY rowid"),
                ("module_doc", "SELECT id AS k FROM jm_module_docs WHERE book_id = ? ORDER BY rowid"),
                ("merchant_rule", "SELECT id AS k FROM merchant_rules WHERE book_id = ? ORDER BY rowid"),
                ("custom_tool", "SELECT id AS k FROM ai_custom_tools WHERE book_id = ? ORDER BY rowid"),
                ("learned_intent", "SELECT id AS k FROM jm_learned_intents WHERE book_id = ? ORDER BY rowid"),
            ] {
                for id in ids(db, sql, y)? {
                    record_entity_mutation(db, y, etype, &id, "upsert", device_id, now)?;
                }
            }
            for module_id in ids(db, "SELECT module_id AS k FROM module_registry WHERE book_id = ? ORDER BY rowid", y)? {
                record_entity_mutation(db, y, "module", &format!("{y}::{module_id}"), "upsert", device_id, now)?;
            }
            Ok(count("SELECT COUNT(*) FROM transactions WHERE book_id = ?", y)?)
        })();
        let _ = db.execute("UPDATE jm_core_context SET applying_remote = 0 WHERE id = 1", &[]);
        res
    })?;

    Ok(json!({ "bookId": y, "fromBookId": x, "name": new_name.trim(), "transactionCount": moved_txs, "localOnly": local_only }))
}
