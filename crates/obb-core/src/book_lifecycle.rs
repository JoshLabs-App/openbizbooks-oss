//! 用途：P0-7 删单本账与从备份精确还原单本账（老板本机直写面，外部身份被 rpc_gate 拒绝）。
//!
//! 删账：动态枚举所有带 `book_id` 列的表（未来新增表自动覆盖），连同
//! `transaction_lines`、`jm_oplog`、`jm_sync_state` 与账本行本身一并删除；
//! 其它账本一行不动。已发放单据的防删触发器靠 `applying_remote` 绕过——
//! 这是老板明确删除整本账，不是改已发放单据。
//!
//! 还原：把一份备份镜像（单账切片或旧整库）里这一本账的全部行原样搬回，
//! 先删当前这本账的全部行再灌入，同一事务完成，中途失败整笔回滚。
//! 同步游标对齐到服务端给的 `headSeq`（还原代次），备份里的旧流水标记为
//! 已上云，不会再被推上去；其它账本不受影响。

use crate::errors::CoreError;
use crate::sqlite::{DbConn, SqlParam};
use serde_json::{json, Map, Value};

fn quote_ident(name: &str) -> Option<String> {
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
        .then(|| format!("\"{name}\""))
}

fn table_columns(conn: &DbConn, table: &str) -> Result<Vec<String>, CoreError> {
    Ok(conn
        .query_json_rows(&format!("SELECT name FROM pragma_table_info('{table}')"), &[])?
        .iter()
        .filter_map(|r| r.get("name").and_then(|v| v.as_str()).map(str::to_string))
        .collect())
}

/// 所有带 book_id 列的表（不含 books 本身与 transaction_lines，它们单独处理）。
fn book_scoped_tables(conn: &DbConn) -> Result<Vec<String>, CoreError> {
    let tables = conn.query_json_rows(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        &[],
    )?;
    let mut out = Vec::new();
    for t in &tables {
        let Some(name) = t.get("name").and_then(|v| v.as_str()) else { continue };
        if name == "books" || name == "transaction_lines" {
            continue;
        }
        if table_columns(conn, name)?.iter().any(|c| c == "book_id") {
            out.push(name.to_string());
        }
    }
    Ok(out)
}

fn book_exists(conn: &DbConn, book_id: &str) -> Result<bool, CoreError> {
    Ok(conn
        .query_i64("SELECT COUNT(*) FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or(0)
        > 0)
}

/// 删除这一本账的全部行（调用方负责事务与 applying_remote）。返回删除前的交易笔数。
fn delete_book_rows(conn: &DbConn, book_id: &str) -> Result<i64, CoreError> {
    let txs = conn
        .query_i64("SELECT COUNT(*) FROM transactions WHERE book_id = ?", &[book_id.into()])?
        .unwrap_or(0);
    conn.execute(
        "DELETE FROM transaction_lines WHERE transaction_id IN (SELECT id FROM transactions WHERE book_id = ?)",
        &[book_id.into()],
    )?;
    for table in book_scoped_tables(conn)? {
        if let Some(q) = quote_ident(&table) {
            conn.execute(&format!("DELETE FROM {q} WHERE book_id = ?"), &[book_id.into()])?;
        }
    }
    conn.execute("DELETE FROM books WHERE id = ?", &[book_id.into()])?;
    Ok(txs)
}

/// RPC `book.delete`：老板删除整本账（本机数据）。云端副本由调用方先调
/// DELETE /v1/books/:id 清掉，顺序反了会把本机账重新同步上去。
pub fn delete_book(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let id = book_id.trim();
    if id.is_empty() {
        return Err(CoreError::invalid_input("bookId is required"));
    }
    if !book_exists(conn, id)? {
        return Err(CoreError::not_found("BOOK_NOT_FOUND", format!("book '{id}' not found")));
    }
    let txs = conn.in_transaction(|db| {
        db.execute("UPDATE jm_core_context SET applying_remote = 1 WHERE id = 1", &[])?;
        let res = delete_book_rows(db, id);
        let _ = db.execute("UPDATE jm_core_context SET applying_remote = 0 WHERE id = 1", &[]);
        res
    })?;
    Ok(json!({ "bookId": id, "deleted": true, "transactionCount": txs }))
}

fn b64_decode(s: &str) -> Result<Vec<u8>, CoreError> {
    let val = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err(CoreError::invalid_input("backup bytesBase64 is not valid base64"));
    }
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for ch in clean.chunks(4) {
        let pad = ch.iter().filter(|&&c| c == b'=').count();
        let mut n: u32 = 0;
        for &c in ch {
            n = (n << 6) | if c == b'=' { 0 } else { val(c).ok_or_else(|| CoreError::invalid_input("backup bytesBase64 is not valid base64"))? };
        }
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
    }
    Ok(out)
}

fn json_param(v: Option<&Value>) -> SqlParam {
    match v {
        None | Some(Value::Null) => SqlParam::Null,
        Some(Value::Bool(b)) => SqlParam::Int(if *b { 1 } else { 0 }),
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                SqlParam::Int(i)
            } else if let Some(f) = n.as_f64() {
                SqlParam::Float(f)
            } else {
                SqlParam::Null
            }
        }
        Some(Value::String(s)) => SqlParam::Text(s.clone()),
        Some(other) => SqlParam::Text(other.to_string()),
    }
}

fn insert_row(conn: &DbConn, table: &str, row: &Map<String, Value>) -> Result<(), CoreError> {
    let cols: Vec<String> = table_columns(conn, table)?
        .into_iter()
        .filter(|c| row.contains_key(c))
        .collect();
    if cols.is_empty() {
        return Ok(());
    }
    let q = quote_ident(table).ok_or_else(|| CoreError::invalid_input("bad table name"))?;
    let col_list = cols
        .iter()
        .map(|c| quote_ident(c).unwrap_or_default())
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = vec!["?"; cols.len()].join(", ");
    let params: Vec<SqlParam> = cols.iter().map(|c| json_param(row.get(c))).collect();
    conn.execute(&format!("INSERT OR REPLACE INTO {q} ({col_list}) VALUES ({placeholders})"), &params)?;
    Ok(())
}

/// RPC `backup.restoreBook`：把备份镜像里这一本账精确还原回本机库。
/// `head_seq` 是服务端还原后给的新同步代次（>0 时同步游标对齐到它，
/// 备份里的旧流水全部标记已上云，不再重推）。
pub fn restore_book(conn: &DbConn, book_id: &str, bytes_base64: &str, head_seq: i64, now: &str) -> Result<Value, CoreError> {
    let id = book_id.trim();
    if id.is_empty() {
        return Err(CoreError::invalid_input("bookId is required"));
    }
    let bytes = b64_decode(bytes_base64)?;
    if bytes.len() < 100 || &bytes[..15] != b"SQLite format 3" {
        return Err(CoreError::invalid_input("backup image is not a SQLite ledger"));
    }
    let scratch = DbConn::open_in_memory()?;
    scratch.deserialize(&bytes)?;
    if !book_exists(&scratch, id)? {
        return Err(CoreError::not_found(
            "BACKUP_BOOK_NOT_FOUND",
            format!("backup image does not contain book '{id}'"),
        ));
    }
    // 先把备份里这一本账的全部行读出来，再动本机库：读失败时本机账原样不动。
    let mut staged: Vec<(String, Vec<Map<String, Value>>)> = Vec::new();
    let book_rows = scratch.query_json_rows("SELECT * FROM books WHERE id = ?", &[id.into()])?;
    staged.push(("books".to_string(), book_rows));
    for table in book_scoped_tables(conn)? {
        if table_columns(&scratch, &table)?.iter().any(|c| c == "book_id") {
            let q = quote_ident(&table).unwrap_or_default();
            let rows = scratch.query_json_rows(&format!("SELECT * FROM {q} WHERE book_id = ?"), &[id.into()])?;
            staged.push((table, rows));
        }
    }
    let lines = scratch.query_json_rows(
        "SELECT tl.* FROM transaction_lines tl INNER JOIN transactions t ON t.id = tl.transaction_id WHERE t.book_id = ?",
        &[id.into()],
    )?;
    staged.push(("transaction_lines".to_string(), lines));

    // 灌入顺序：账本行 → 科目/联系人 → 交易 → 分录行 → 其余（外键与引用顺序）。
    let order = |t: &str| match t {
        "books" => 0,
        "accounts" | "contacts" => 1,
        "transactions" => 2,
        "transaction_lines" => 3,
        _ => 4,
    };
    staged.sort_by_key(|(t, _)| order(t));

    let txs = conn.in_transaction(|db| {
        db.execute("UPDATE jm_core_context SET applying_remote = 1 WHERE id = 1", &[])?;
        let res = (|| -> Result<i64, CoreError> {
            if book_exists(db, id)? {
                delete_book_rows(db, id)?;
            }
            for (table, rows) in &staged {
                for row in rows {
                    let mut row = row.clone();
                    if table == "jm_oplog" && head_seq > 0 && row.get("server_seq").map(|v| v.is_null()).unwrap_or(true) {
                        row.insert("server_seq".to_string(), json!(head_seq));
                    }
                    insert_row(db, table, &row)?;
                }
            }
            if head_seq > 0 {
                db.execute(
                    r#"INSERT INTO jm_sync_state (book_id, last_pulled_seq, last_snapshot_seq, last_hlc, updated_at)
                       VALUES (?, ?, ?, '', ?)
                       ON CONFLICT(book_id) DO UPDATE SET
                         last_pulled_seq = excluded.last_pulled_seq,
                         last_snapshot_seq = excluded.last_snapshot_seq,
                         updated_at = excluded.updated_at"#,
                    &[id.into(), head_seq.into(), head_seq.into(), now.into()],
                )?;
            }
            let _ = crate::ledger_db::verify_and_repair_book_invariants(db, id, true)?;
            Ok(db
                .query_i64("SELECT COUNT(*) FROM transactions WHERE book_id = ?", &[id.into()])?
                .unwrap_or(0))
        })();
        let _ = db.execute("UPDATE jm_core_context SET applying_remote = 0 WHERE id = 1", &[]);
        res
    })?;
    Ok(json!({ "bookId": id, "restored": true, "transactionCount": txs, "headSeq": head_seq }))
}
