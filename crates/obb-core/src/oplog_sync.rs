//! 用途：单用户多设备增量 OpLog 队列、幂等合并与整本账原子快照导入导出。
//! Single-User Multi-Device Append-Only D1 OpLog & Atomic Snapshot Sync Engine.
//!
//! 1. Whole-aggregate atomic `OpEnvelope`s (e.g. a `transaction` ALWAYS travels with its complete
//!    `transaction_lines`; a `module_doc` ALWAYS travels with its complete `payload_json`).
//! 2. Monotonic Hybrid Logical Clocks (`HLC`) + idempotent `op_id`s so retries never duplicate money.
//! 3. WASM-safe clock (`WASM_CLOCK_MS` on `wasm32`, `SystemTime::now()` on native).
//! 4. Strict isolation: `ai_proposals` is NEVER included in `jm_oplog` or `BookSnapshot`.

use crate::errors::CoreError;
use crate::ledger_db::verify_and_repair_book_invariants;
use crate::sqlite::{DbConn, SqlParam};
use crate::taxpack::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU64, Ordering};

static HLC_COUNTER: AtomicU64 = AtomicU64::new(0);
static WASM_CLOCK_MS: AtomicU64 = AtomicU64::new(1_795_200_000_000);

pub fn set_wasm_clock_ms(ms: u64) {
    WASM_CLOCK_MS.store(ms, Ordering::Relaxed);
}

pub fn current_epoch_ms() -> u64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or_else(|_| WASM_CLOCK_MS.load(Ordering::Relaxed))
    }
    #[cfg(target_arch = "wasm32")]
    {
        WASM_CLOCK_MS.load(Ordering::Relaxed)
    }
}

pub fn next_hlc(device_short: &str) -> String {
    let ms = current_epoch_ms();
    let seq = HLC_COUNTER.fetch_add(1, Ordering::Relaxed) % 10_000;
    let dev: String = device_short
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    let dev = if dev.is_empty() { "local" } else { &dev };
    format!("{ms:015}-{seq:04}-{dev}")
}

pub fn new_op_id(seed: &str) -> String {
    let hlc = next_hlc("op");
    let digest = sha256_hex(format!("{hlc}:{seed}").as_bytes());
    format!("op_{}", &digest[..24])
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpEnvelope {
    pub op_id: String,
    pub book_id: String,
    pub hlc: String,
    pub entity_type: String,
    pub entity_id: String,
    pub operation: String, // "upsert" | "delete"
    #[serde(default)]
    pub issued_version: i64,
    pub payload: Value,
    pub server_seq: Option<i64>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookSnapshot {
    pub schema_version: u32,
    pub book_id: String,
    pub base_seq: i64,
    pub tables: Map<String, Value>,
}

/// Strictly excludes `ai_proposals` so pending AI/MCP drafts never pollute cloud sync or snapshots.
const BOOK_SCOPED_TABLES: &[(&str, &str)] = &[
    ("books", "id"),
    ("accounts", "book_id"),
    ("contacts", "book_id"),
    ("transactions", "book_id"),
    ("jm_module_docs", "book_id"),
    ("module_registry", "book_id"),
    ("merchant_rules", "book_id"),
    ("ai_custom_tools", "book_id"),
    ("jm_learned_intents", "book_id"),
    ("jm_legacy_records", "book_id"),
];

pub fn parent_table_for(entity_type: &str) -> Option<&'static str> {
    match entity_type {
        "book" | "books" => Some("books"),
        "account" | "accounts" => Some("accounts"),
        "contact" | "contacts" => Some("contacts"),
        "transaction" | "transactions" => Some("transactions"),
        "module_doc" | "jm_module_docs" => Some("jm_module_docs"),
        "module" | "module_registry" => Some("module_registry"),
        "merchant_rule" | "merchant_rules" => Some("merchant_rules"),
        "custom_tool" | "ai_custom_tools" => Some("ai_custom_tools"),
        "learned_intent" | "jm_learned_intents" => Some("jm_learned_intents"),
        _ => None,
    }
}

fn split_module_entity_id<'a>(book_id: &'a str, entity_id: &'a str) -> (&'a str, &'a str) {
    if let Some((b, m)) = entity_id.split_once("::") {
        (b, m)
    } else {
        (book_id, entity_id)
    }
}

/// Captures the current authoritative aggregate from SQLite and appends an idempotent `OpEnvelope` to `jm_oplog`.
pub fn record_entity_mutation(
    conn: &DbConn,
    book_id: &str,
    entity_type: &str,
    entity_id: &str,
    operation: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<OpEnvelope, CoreError> {
    let Some(table) = parent_table_for(entity_type) else {
        return Err(CoreError::invalid_input(format!(
            "unsupported OpLog entity_type: '{entity_type}'"
        )));
    };
    let hlc = next_hlc(device_id);
    let op_id = new_op_id(&format!("{book_id}:{entity_type}:{entity_id}:{hlc}"));

    let (payload, issued_version) = if operation == "delete" {
        (json!({ "deletedId": entity_id }), 0i64)
    } else {
        build_aggregate_payload(conn, book_id, table, entity_id)?
    };

    conn.execute(
        r#"INSERT INTO jm_oplog
           (op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, server_seq, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)"#,
        &[
            op_id.as_str().into(),
            book_id.into(),
            hlc.as_str().into(),
            entity_type.into(),
            entity_id.into(),
            operation.into(),
            issued_version.into(),
            serde_json::to_string(&payload)
                .unwrap_or_else(|_| "{}".to_string())
                .into(),
            now_iso.into(),
        ],
    )?;

    Ok(OpEnvelope {
        op_id,
        book_id: book_id.to_string(),
        hlc,
        entity_type: entity_type.to_string(),
        entity_id: entity_id.to_string(),
        operation: operation.to_string(),
        issued_version,
        payload,
        server_seq: None,
        created_at: now_iso.to_string(),
    })
}

fn build_aggregate_payload(
    conn: &DbConn,
    book_id: &str,
    table: &str,
    entity_id: &str,
) -> Result<(Value, i64), CoreError> {
    if table == "module_registry" {
        let (bid, mid) = split_module_entity_id(book_id, entity_id);
        let mut rows = conn.query_json_rows(
            "SELECT * FROM module_registry WHERE book_id = ? AND module_id = ?",
            &[bid.into(), mid.into()],
        )?;
        let Some(parent) = rows.pop() else {
            return Ok((json!({ "missing": true, "id": entity_id }), 0));
        };
        return Ok((json!({ "row": parent }), 0));
    }

    let mut rows = conn.query_json_rows(
        &format!("SELECT * FROM {table} WHERE id = ?"),
        &[entity_id.into()],
    )?;
    let Some(parent) = rows.pop() else {
        return Ok((json!({ "missing": true, "id": entity_id }), 0));
    };

    let issued_ver = parent
        .get("issued_version")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    match table {
        "transactions" => {
            let lines = conn.query_json_rows(
                "SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY line_no ASC, rowid ASC",
                &[entity_id.into()],
            )?;
            Ok((json!({ "row": parent, "lines": lines }), 0))
        }
        _ => Ok((json!({ "row": parent }), issued_ver)),
    }
}

pub fn pending_push_ops(
    conn: &DbConn,
    book_id: Option<&str>,
    limit: usize,
) -> Result<Vec<OpEnvelope>, CoreError> {
    let rows = if let Some(bid) = book_id {
        conn.query_json_rows(
            r#"SELECT op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, server_seq, created_at
               FROM jm_oplog WHERE server_seq IS NULL AND book_id = ? AND book_id NOT IN (SELECT id FROM books WHERE instr(metadata_json, '"localOnly":true') > 0) ORDER BY hlc ASC LIMIT ?"#,
            &[bid.into(), (limit as i64).into()],
        )?
    } else {
        conn.query_json_rows(
            r#"SELECT op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, server_seq, created_at
               FROM jm_oplog WHERE server_seq IS NULL AND book_id NOT IN (SELECT id FROM books WHERE instr(metadata_json, '"localOnly":true') > 0) ORDER BY hlc ASC LIMIT ?"#,
            &[(limit as i64).into()],
        )?
    };
    rows_to_envelopes(rows)
}

pub fn mark_ops_pushed(conn: &DbConn, acked: &[(String, i64)]) -> Result<usize, CoreError> {
    let mut count = 0usize;
    conn.in_transaction(|db| {
        for (op_id, seq) in acked {
            count += db.execute(
                "UPDATE jm_oplog SET server_seq = ? WHERE op_id = ?",
                &[(*seq).into(), op_id.as_str().into()],
            )?;
        }
        Ok(())
    })?;
    Ok(count)
}

pub fn get_last_pulled_seq(conn: &DbConn, book_id: &str) -> Result<i64, CoreError> {
    Ok(conn
        .query_i64(
            "SELECT last_pulled_seq FROM jm_sync_state WHERE book_id = ?",
            &[book_id.into()],
        )?
        .unwrap_or(0))
}

/// Atomically applies pulled remote `OpEnvelope`s (and optional base `BookSnapshot`) in one SQLite transaction.
/// Protects any entity that still has unpushed local edits (`server_seq IS NULL` with newer HLC) and
/// guarantees whole-child-set replacement so lines never duplicate.
pub fn apply_pulled_sync_batch(
    conn: &DbConn,
    book_id: &str,
    snapshot: Option<&BookSnapshot>,
    ops: &[OpEnvelope],
    new_head_seq: i64,
    now_iso: &str,
) -> Result<usize, CoreError> {
    let mut applied = 0usize;
    conn.in_transaction(|db| {
        db.execute(
            "UPDATE jm_core_context SET applying_remote = 1 WHERE id = 1",
            &[],
        )?;
        let res = (|| -> Result<(), CoreError> {
            if let Some(snap) = snapshot {
                // 体检 H1：快照会先清空本账所有行再灌入，只含「序号 <= 基线」的状态。
                // 本机流水里尚未上云（server_seq 为空）或序号已在基线之后的条目不在快照里，
                // 必须在快照灌入后按 HLC 顺序重放回去，否则刚记的账会被抹掉且再也同步不回来。
                let uncovered = db.query_json_rows(
                    r#"SELECT op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, server_seq, created_at
                       FROM jm_oplog
                       WHERE book_id = ? AND (server_seq IS NULL OR server_seq > ?)
                       ORDER BY hlc ASC, rowid ASC"#,
                    &[snap.book_id.as_str().into(), snap.base_seq.into()],
                )?;
                apply_book_snapshot_inner(db, snap)?;
                for local_op in rows_to_envelopes(uncovered)? {
                    apply_single_op_inner(db, &local_op)?;
                }
            }

            for op in ops {
                let already = db
                    .query_i64(
                        "SELECT 1 FROM jm_oplog WHERE op_id = ?",
                        &[op.op_id.as_str().into()],
                    )?
                    .is_some();
                if already {
                    if let Some(seq) = op.server_seq {
                        db.execute(
                            "UPDATE jm_oplog SET server_seq = ? WHERE op_id = ?",
                            &[seq.into(), op.op_id.as_str().into()],
                        )?;
                    }
                    continue;
                }

                // Compare against the highest HLC ever applied for this entity (pushed or unpushed)
                // so out-of-order or late-arriving older ops never overwrite a newer HLC state.
                let newer_applied = db.query_string(
                    r#"SELECT hlc FROM jm_oplog
                       WHERE book_id = ? AND entity_type = ? AND entity_id = ?
                       ORDER BY hlc DESC LIMIT 1"#,
                    &[
                        op.book_id.as_str().into(),
                        op.entity_type.as_str().into(),
                        op.entity_id.as_str().into(),
                    ],
                )?;

                let skip_apply = newer_applied
                    .as_deref()
                    .map(|local_hlc| local_hlc > op.hlc.as_str())
                    .unwrap_or(false);

                if !skip_apply {
                    apply_single_op_inner(db, op)?;
                    applied += 1;
                }

                db.execute(
                    r#"INSERT OR IGNORE INTO jm_oplog
                       (op_id, book_id, hlc, entity_type, entity_id, operation, issued_version, payload_json, server_seq, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
                    &[
                        op.op_id.as_str().into(),
                        op.book_id.as_str().into(),
                        op.hlc.as_str().into(),
                        op.entity_type.as_str().into(),
                        op.entity_id.as_str().into(),
                        op.operation.as_str().into(),
                        op.issued_version.into(),
                        serde_json::to_string(&op.payload)
                            .unwrap_or_else(|_| "{}".to_string())
                            .into(),
                        op.server_seq.into(),
                        op.created_at.as_str().into(),
                    ],
                )?;
            }

            let _ = crate::migrate_joshmoney::heal_imported_joshmoney_books(db)?;
            let _ = verify_and_repair_book_invariants(db, book_id, true)?;

            db.execute(
                r#"INSERT INTO jm_sync_state (book_id, last_pulled_seq, last_snapshot_seq, last_hlc, updated_at)
                   VALUES (?, ?, ?, '', ?)
                   ON CONFLICT(book_id) DO UPDATE SET
                     last_pulled_seq = MAX(jm_sync_state.last_pulled_seq, excluded.last_pulled_seq),
                     last_snapshot_seq = CASE WHEN ? > 0 THEN ? ELSE jm_sync_state.last_snapshot_seq END,
                     updated_at = excluded.updated_at"#,
                &[
                    book_id.into(),
                    new_head_seq.into(),
                    snapshot.map(|s| s.base_seq).unwrap_or(0).into(),
                    now_iso.into(),
                    snapshot.map(|s| s.base_seq).unwrap_or(0).into(),
                    snapshot.map(|s| s.base_seq).unwrap_or(0).into(),
                ],
            )?;
            Ok(())
        })();

        let _ = db.execute(
            "UPDATE jm_core_context SET applying_remote = 0 WHERE id = 1",
            &[],
        );
        res
    })?;

    Ok(applied)
}

fn apply_single_op_inner(db: &DbConn, op: &OpEnvelope) -> Result<(), CoreError> {
    let Some(table) = parent_table_for(&op.entity_type) else {
        return Ok(());
    };

    if op.operation == "delete" {
        if table == "module_registry" {
            let (bid, mid) = split_module_entity_id(&op.book_id, &op.entity_id);
            db.execute(
                "DELETE FROM module_registry WHERE book_id = ? AND module_id = ?",
                &[bid.into(), mid.into()],
            )?;
            return Ok(());
        }
        if table == "transactions" {
            db.execute(
                "DELETE FROM transaction_lines WHERE transaction_id = ?",
                &[op.entity_id.as_str().into()],
            )?;
        }
        db.execute(
            &format!("DELETE FROM {table} WHERE id = ?"),
            &[op.entity_id.as_str().into()],
        )?;
        return Ok(());
    }

    let Some(parent_obj) = op.payload.get("row").and_then(|v| v.as_object()) else {
        return Ok(());
    };
    upsert_dynamic_row(db, table, parent_obj)?;

    if table == "transactions" {
        db.execute(
            "DELETE FROM transaction_lines WHERE transaction_id = ?",
            &[op.entity_id.as_str().into()],
        )?;
        if let Some(lines) = op.payload.get("lines").and_then(|v| v.as_array()) {
            for line in lines {
                if let Some(obj) = line.as_object() {
                    upsert_dynamic_row(db, "transaction_lines", obj)?;
                }
            }
        }
    }

    Ok(())
}

fn upsert_dynamic_row(
    db: &DbConn,
    table: &str,
    obj: &Map<String, Value>,
) -> Result<(), CoreError> {
    let schema_cols = db.query_json_rows(&format!("PRAGMA table_info({table})"), &[])?;
    let valid_cols: Vec<String> = schema_cols
        .into_iter()
        .filter_map(|r| r.get("name").and_then(|v| v.as_str()).map(String::from))
        .filter(|col| obj.contains_key(col))
        .collect();

    if valid_cols.is_empty() {
        return Ok(());
    }

    let placeholders = vec!["?"; valid_cols.len()].join(", ");
    let col_list = valid_cols.join(", ");
    let sql = format!("INSERT OR REPLACE INTO {table} ({col_list}) VALUES ({placeholders})");

    let mut params = Vec::with_capacity(valid_cols.len());
    for col in &valid_cols {
        let param = match obj.get(col) {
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
        };
        params.push(param);
    }

    db.execute(&sql, &params)?;
    Ok(())
}

pub fn export_book_snapshot(
    conn: &DbConn,
    book_id: &str,
    base_seq: i64,
) -> Result<BookSnapshot, CoreError> {
    let mut tables = Map::new();
    for (table, fk) in BOOK_SCOPED_TABLES {
        let rows = conn.query_json_rows(
            &format!("SELECT * FROM {table} WHERE {fk} = ? ORDER BY rowid ASC"),
            &[book_id.into()],
        )?;
        tables.insert(
            (*table).to_string(),
            Value::Array(rows.into_iter().map(Value::Object).collect()),
        );
    }

    let tx_lines = conn.query_json_rows(
        r#"SELECT tl.* FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           WHERE t.book_id = ? ORDER BY tl.rowid ASC"#,
        &[book_id.into()],
    )?;
    tables.insert(
        "transaction_lines".to_string(),
        Value::Array(tx_lines.into_iter().map(Value::Object).collect()),
    );

    Ok(BookSnapshot {
        schema_version: 1,
        book_id: book_id.to_string(),
        base_seq,
        tables,
    })
}

fn apply_book_snapshot_inner(db: &DbConn, snap: &BookSnapshot) -> Result<(), CoreError> {
    let bid = snap.book_id.as_str();
    db.execute(
        "DELETE FROM transaction_lines WHERE transaction_id IN (SELECT id FROM transactions WHERE book_id = ?)",
        &[bid.into()],
    )?;

    for (table, fk) in BOOK_SCOPED_TABLES.iter().rev() {
        db.execute(&format!("DELETE FROM {table} WHERE {fk} = ?"), &[bid.into()])?;
    }

    for (table, _) in BOOK_SCOPED_TABLES {
        if let Some(arr) = snap.tables.get(*table).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(obj) = item.as_object() {
                    upsert_dynamic_row(db, table, obj)?;
                }
            }
        }
    }

    if let Some(arr) = snap.tables.get("transaction_lines").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(obj) = item.as_object() {
                upsert_dynamic_row(db, "transaction_lines", obj)?;
            }
        }
    }
    Ok(())
}

fn rows_to_envelopes(rows: Vec<Map<String, Value>>) -> Result<Vec<OpEnvelope>, CoreError> {
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let payload_raw = r
            .get("payload_json")
            .and_then(|v| v.as_str())
            .unwrap_or("{}");
        let payload = serde_json::from_str::<Value>(payload_raw).unwrap_or_else(|_| json!({}));
        out.push(OpEnvelope {
            op_id: r
                .get("op_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            book_id: r
                .get("book_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            hlc: r
                .get("hlc")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            entity_type: r
                .get("entity_type")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            entity_id: r
                .get("entity_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            operation: r
                .get("operation")
                .and_then(|v| v.as_str())
                .unwrap_or("upsert")
                .to_string(),
            issued_version: r.get("issued_version").and_then(|v| v.as_i64()).unwrap_or(0),
            payload,
            server_seq: r.get("server_seq").and_then(|v| v.as_i64()),
            created_at: r
                .get("created_at")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        });
    }
    Ok(out)
}
