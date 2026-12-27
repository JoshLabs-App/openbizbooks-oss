//! 用途：带版本号的本机迁移（D-329）：旧约束的 jm_outbox 升级后 handed_off 可写、旧行逐字段不变、重复启动不重建、失败回滚不碰其它表。

use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use serde_json::Value;

const OLD_OUTBOX: &str = r#"
DROP TABLE jm_outbox;
CREATE TABLE jm_outbox (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email_document', 'cpa_link', 'cpa_pack')),
  target TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'cancelled')),
  result_json TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS jm_outbox_book_idx ON jm_outbox (book_id, status, created_at);
"#;

fn outbox_rows(conn: &DbConn) -> Vec<Value> {
    conn.query_json_rows("SELECT * FROM jm_outbox ORDER BY id", &[]).unwrap()
        .into_iter().map(Value::Object).collect()
}

/// 「35c0929 发布时建好的库」：新结构的库里把 jm_outbox 退回旧约束并放几行数据，再抹掉迁移登记表。
fn old_shape_db() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Acme", "CA", "ON", "CAD", true, 100_000, "2026-12-01T00:00:00Z").unwrap();
    conn.exec_batch(OLD_OUTBOX).unwrap();
    conn.exec_batch("DROP TABLE jm_local_migrations;").unwrap();
    for (id, status, payload) in [("o1", "queued", r#"{"docId":"d1","n":"中文 ok"}"#), ("o2", "sent", "{}"), ("o3", "failed", r#"{"x":[1,2]}"#), ("o4", "cancelled", "{}")] {
        conn.execute(
            "INSERT INTO jm_outbox (id, book_id, channel, target, payload_json, status, result_json, created_at, updated_at) VALUES (?, 'b1', 'email_document', 'a@b.example', ?, ?, '{\"r\":1}', '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z')",
            &[id.into(), payload.into(), status.into()],
        ).unwrap();
    }
    conn
}

#[test]
fn old_outbox_constraint_is_rebuilt_with_rows_unchanged_and_is_idempotent() {
    let conn = old_shape_db();
    let before = outbox_rows(&conn);
    assert_eq!(before.len(), 4);
    // 旧库上记录「已交给系统分享」会报 CHECK constraint failed（这就是线上发现的问题）
    let err = conn.execute("UPDATE jm_outbox SET status = 'handed_off' WHERE id = 'o1'", &[]).unwrap_err();
    assert!(err.message.contains("CHECK"), "{}", err.message);
    let books_before = conn.query_i64("SELECT COUNT(*) FROM accounts", &[]).unwrap().unwrap();

    bootstrap_database(&conn).unwrap();

    assert_eq!(outbox_rows(&conn), before, "旧行逐字段不变");
    conn.execute("UPDATE jm_outbox SET status = 'handed_off' WHERE id = 'o1'", &[]).unwrap();
    conn.execute(
        "INSERT INTO jm_outbox (id, book_id, channel, payload_json, status, created_at, updated_at) VALUES ('o5', 'b1', 'cpa_pack', '{}', 'handed_off', 't', 't')",
        &[],
    ).unwrap();
    // 其它约束仍在
    assert!(conn.execute("UPDATE jm_outbox SET status = 'bogus' WHERE id = 'o2'", &[]).is_err());
    assert!(conn.execute("UPDATE jm_outbox SET channel = 'fax' WHERE id = 'o2'", &[]).is_err());
    // 索引还在、没有残留的临时表、登记了编号
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='jm_outbox_book_idx'", &[]).unwrap(), Some(1));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM sqlite_master WHERE name='jm_outbox_v2'", &[]).unwrap(), Some(0));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM jm_local_migrations WHERE id='0001_jm_outbox_status_handed_off'", &[]).unwrap(), Some(1));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM accounts", &[]).unwrap().unwrap(), books_before, "账本其它表不受影响");

    // 重复启动：不重建（表的存储位置和登记时间都不变），数据仍在
    let root = conn.query_i64("SELECT rootpage FROM sqlite_master WHERE name='jm_outbox'", &[]).unwrap();
    let applied = conn.query_string("SELECT applied_at FROM jm_local_migrations", &[]).unwrap();
    let rows_now = outbox_rows(&conn);
    bootstrap_database(&conn).unwrap();
    bootstrap_database(&conn).unwrap();
    assert_eq!(conn.query_i64("SELECT rootpage FROM sqlite_master WHERE name='jm_outbox'", &[]).unwrap(), root);
    assert_eq!(conn.query_string("SELECT applied_at FROM jm_local_migrations", &[]).unwrap(), applied);
    assert_eq!(outbox_rows(&conn), rows_now);
}

#[test]
fn restored_old_backup_without_marker_is_healed_and_new_db_just_registers() {
    // 已登记过的库后来整库还原成更老的备份（登记表跟着回到没有）：按「表现在的样子」仍然补上
    let conn = old_shape_db();
    bootstrap_database(&conn).unwrap();
    conn.exec_batch(OLD_OUTBOX).unwrap(); // 模拟又被还原成旧形状，但登记表还在
    conn.exec_batch("DELETE FROM jm_local_migrations;").unwrap(); // 老备份没有这条登记
    bootstrap_database(&conn).unwrap();
    conn.execute(
        "INSERT INTO jm_outbox (id, book_id, channel, payload_json, status, created_at, updated_at) VALUES ('z', 'b1', 'cpa_link', '{}', 'handed_off', 't', 't')",
        &[],
    ).unwrap();

    // 全新库：没有旧表要改，只登记
    let fresh = DbConn::open_in_memory().unwrap();
    bootstrap_database(&fresh).unwrap();
    assert_eq!(fresh.query_i64("SELECT COUNT(*) FROM jm_local_migrations", &[]).unwrap(), Some(1));
}

#[test]
fn failed_rebuild_rolls_back_and_leaves_everything_else_alone() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Acme", "CA", "ON", "CAD", true, 100_000, "2026-12-01T00:00:00Z").unwrap();
    // 一张形状很怪的旧表（payload_json 允许 NULL、有一行是 NULL）：拷进新表会违反 NOT NULL，迁移必须整体回滚
    conn.exec_batch(
        r#"DROP TABLE jm_outbox;
CREATE TABLE jm_outbox (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, channel TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'cancelled')), result_json TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
INSERT INTO jm_outbox (id, book_id, channel, payload_json, created_at, updated_at) VALUES ('bad', 'b1', 'cpa_pack', NULL, 't', 't');
DROP TABLE jm_local_migrations;"#,
    ).unwrap();
    let accounts = conn.query_i64("SELECT COUNT(*) FROM accounts", &[]).unwrap();

    assert!(bootstrap_database(&conn).is_err());

    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM jm_outbox", &[]).unwrap(), Some(1), "老表和它的行原样还在");
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM sqlite_master WHERE name='jm_outbox_v2'", &[]).unwrap(), Some(0), "没有残留的临时表");
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM jm_local_migrations", &[]).unwrap(), Some(0), "没登记，下次启动会再试");
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM accounts", &[]).unwrap(), accounts);
}
