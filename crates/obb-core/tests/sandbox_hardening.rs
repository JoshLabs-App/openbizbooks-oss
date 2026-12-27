//! 只读沙盒加固（AI 原生反审批 4）：按账本圈地（OR 子句/transaction_lines/其它表读不到别的账本）+ VM 步数上限。

use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::wheel_sandbox::run_readonly_sql;
use serde_json::Value;

const NOW: &str = "2026-12-23T12:00:00.000Z";

fn setup() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "A Co", "CA", "ON", "CAD", true, 1_000_000, NOW).unwrap();
    create_book_with_defaults(&conn, "b2", "B Co", "CA", "ON", "CAD", true, 5_000_000, NOW).unwrap();
    conn
}
fn rows(v: &Value) -> usize {
    v["rows"].as_array().map(|a| a.len()).unwrap_or(0)
}

#[test]
fn cross_book_reads_are_closed() {
    let conn = setup();
    let own = run_readonly_sql(&conn, "b1", "SELECT id FROM accounts WHERE book_id = :book_id", Some(200)).unwrap();
    let or_leak = run_readonly_sql(&conn, "b1", "SELECT id FROM accounts WHERE book_id = 'b2' OR book_id = :book_id", Some(200)).unwrap();
    assert!(rows(&own) > 0);
    assert_eq!(rows(&own), rows(&or_leak), "OR 子句不能多读到 b2 的科目");
    // 只写 :book_id 出现一次的绕法：永真条件
    let tautology = run_readonly_sql(&conn, "b1", "SELECT id FROM accounts WHERE :book_id IS NOT NULL", Some(200)).unwrap();
    assert_eq!(rows(&own), rows(&tautology));
    // transaction_lines 本身没有 book_id：不带任何过滤也只能看到本账本
    let lines_all = run_readonly_sql(&conn, "b1", "SELECT count(*) AS n FROM transaction_lines", Some(5)).unwrap();
    let lines_b2 = run_readonly_sql(&conn, "b2", "SELECT count(*) AS n FROM transaction_lines", Some(5)).unwrap();
    let total: i64 = conn.query_i64("SELECT count(*) FROM transaction_lines", &[]).unwrap().unwrap();
    let n1 = lines_all["rows"][0]["n"].as_i64().unwrap();
    let n2 = lines_b2["rows"][0]["n"].as_i64().unwrap();
    assert_eq!(n1 + n2, total, "两本账各看各的行，加起来才是全部");
    // 自己写 WITH，也被圈
    let with_own = run_readonly_sql(&conn, "b1", "WITH x AS (SELECT id FROM accounts WHERE book_id = 'b2' OR book_id = :book_id) SELECT * FROM x", Some(200)).unwrap();
    assert_eq!(rows(&own), rows(&with_own));
}

#[test]
fn other_tables_and_schema_qualifiers_are_denied() {
    let conn = setup();
    for sql in [
        "SELECT * FROM books WHERE :book_id IS NOT NULL",
        "SELECT * FROM main.accounts WHERE book_id = :book_id",
        "SELECT * FROM 'books' WHERE :book_id IS NOT NULL",
        "SELECT * FROM \"books\" WHERE :book_id IS NOT NULL",
        "SELECT * FROM jm_drive_files WHERE :book_id IS NOT NULL",
        "SELECT hex(zeroblob(1000000000)) AS x WHERE :book_id IS NOT NULL",
    ] {
        let e = run_readonly_sql(&conn, "b1", sql, Some(5)).unwrap_err();
        assert_eq!(e.code, "SANDBOX_SQL_FORBIDDEN", "{sql} → {} {}", e.code, e.message);
    }
}

#[test]
fn runaway_recursion_is_stopped_with_a_hint() {
    let conn = setup();
    let e = run_readonly_sql(
        &conn,
        "b1",
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) AS n FROM c WHERE :book_id IS NOT NULL",
        Some(5),
    )
    .unwrap_err();
    assert_eq!(e.code, "SANDBOX_SQL_FORBIDDEN");
    assert!(e.message.contains("budget"), "{}", e.message);
    // 步数预算用完后连接仍可用，且没有残留的只读/保存点状态
    let ok = run_readonly_sql(&conn, "b1", "SELECT count(*) AS n FROM accounts WHERE book_id = :book_id", Some(5)).unwrap();
    assert!(ok["rows"][0]["n"].as_i64().unwrap() > 0);
    // 合理的小递归（日期序列）照常能跑
    let series = run_readonly_sql(&conn, "b1", "WITH RECURSIVE d(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM d WHERE n < 12) SELECT n FROM d WHERE :book_id IS NOT NULL", Some(50)).unwrap();
    assert_eq!(rows(&series), 12);
}
