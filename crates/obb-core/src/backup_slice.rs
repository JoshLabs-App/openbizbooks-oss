//! 用途：云端备份「只含当前账本」的切片（备份格式 v2：仍是同一套 SQLite 结构，只是镜像里只剩一本账），以及镜像范围检查。

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use serde_json::{json, Value};

/// 备份格式版本：1 = 整库镜像（旧版，仍可读可还原）；2 = 单账本切片。结构完全相同，所以没有迁移步骤，读取方不需要区分。
pub const BACKUP_FORMAT_SLICE: i64 = 2;

fn quote_ident(name: &str) -> Option<String> {
    name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_').then(|| format!("\"{name}\""))
}

/// 镜像里有哪些账本（范围检查用）。
pub fn book_ids(conn: &DbConn) -> Result<Vec<String>, CoreError> {
    let rows = conn.query_json_rows("SELECT id FROM books ORDER BY id", &[])?;
    Ok(rows.iter().filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(str::to_string)).collect())
}

/// 把整库复制到临时内存库，删到只剩 `book_id` 这一本账的数据，返回 SQLite 字节。
/// 没有账本归属的表一律清空（宁可少，不泄漏）；临时库上先删掉防删除触发器，导入时 `bootstrap_database` 会幂等补回。
pub fn export_book_slice(conn: &DbConn, book_id: &str) -> Result<Vec<u8>, CoreError> {
    if !book_ids(conn)?.iter().any(|b| b == book_id) {
        return Err(CoreError::invalid_input(format!("book '{book_id}' not found in this database")));
    }
    let scratch = DbConn::open_in_memory()?;
    scratch.deserialize(&conn.serialize()?)?;
    scratch.exec_batch("PRAGMA foreign_keys = OFF;")?;

    let triggers = scratch.query_json_rows("SELECT name FROM sqlite_master WHERE type = 'trigger'", &[])?;
    for t in &triggers {
        if let Some(q) = t.get("name").and_then(|v| v.as_str()).and_then(quote_ident) {
            scratch.exec_batch(&format!("DROP TRIGGER IF EXISTS {q};"))?;
        }
    }
    let tables = scratch.query_json_rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'", &[])?;
    for t in &tables {
        let Some(name) = t.get("name").and_then(|v| v.as_str()) else { continue };
        let Some(q) = quote_ident(name) else { continue };
        let cols = scratch.query_json_rows(&format!("SELECT name FROM pragma_table_info('{name}')"), &[])?;
        let has_book_id = cols.iter().any(|r| r.get("name").and_then(|v| v.as_str()) == Some("book_id"));
        if name == "books" {
            scratch.execute(&format!("DELETE FROM {q} WHERE id <> ?"), &[book_id.into()])?;
        } else if name == "transaction_lines" {
            scratch.execute(
                &format!("DELETE FROM {q} WHERE transaction_id NOT IN (SELECT id FROM transactions WHERE book_id = ?)"),
                &[book_id.into()],
            )?;
        } else if has_book_id {
            scratch.execute(&format!("DELETE FROM {q} WHERE book_id <> ?"), &[book_id.into()])?;
        } else {
            scratch.exec_batch(&format!("DELETE FROM {q};"))?;
        }
    }
    scratch.exec_batch("VACUUM;")?;
    scratch.serialize()
}

fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// RPC `backup.bookSlice`：返回切片的 base64、格式版本和范围，供各端上传前使用。
pub fn book_slice_json(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let bytes = export_book_slice(conn, book_id)?;
    Ok(json!({ "format": BACKUP_FORMAT_SLICE, "scope": "book", "bookId": book_id, "sizeBytes": bytes.len(), "bytesBase64": b64(&bytes) }))
}

/// RPC `backup.scope`：这份镜像里有哪些账本。
pub fn scope_json(conn: &DbConn) -> Result<Value, CoreError> {
    let ids = book_ids(conn)?;
    Ok(json!({ "bookIds": ids, "format": if ids.len() <= 1 { BACKUP_FORMAT_SLICE } else { 1 } }))
}
