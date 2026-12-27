//! 体检 2026-12-23 H2：本机账本与云端同编号账本撞车时，本机账本整本改编号另存，不丢、不并。
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, create_book_with_defaults, post_journal_entry,
    snapshot_account_balances,
};
use obb_core::oplog_sync::{apply_pulled_sync_batch, export_book_snapshot, mark_ops_pushed, pending_push_ops};
use obb_core::sqlite::DbConn;

const NOW: &str = "2026-11-21T00:00:00Z";

fn device_with_local_entries() -> DbConn {
    let conn = DbConn::open(":memory:").unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "My Business", "CA", "ON", "CAD", true, 0, NOW).unwrap();
    for (i, cents) in [5_500i64, 1_200, 9_900].iter().enumerate() {
        let id = format!("tx_{i}");
        let input = build_expense_journal_input(
            &conn, &id, "b1", &format!("2026-11-1{i}"), *cents, true, None, "8810", "1000", None, &id, None, None,
            "{}".to_string(),
        )
        .unwrap();
        post_journal_entry(&conn, &input, "dev", NOW, true).unwrap();
    }
    conn
}

fn tx_rows(conn: &DbConn, book: &str) -> Vec<String> {
    conn.query_json_rows(
        "SELECT t.id, t.date, t.total_cents, GROUP_CONCAT(a.code || ':' || tl.debit_cents || ':' || tl.credit_cents, '|') AS lines
         FROM transactions t JOIN transaction_lines tl ON tl.transaction_id = t.id JOIN accounts a ON a.id = tl.account_id
         WHERE t.book_id = ? GROUP BY t.id ORDER BY t.id",
        &[book.into()],
    )
    .unwrap()
    .into_iter()
    .map(|r| serde_json::to_string(&r).unwrap())
    .collect()
}

#[test]
fn local_book_moves_to_new_id_with_every_entry_and_fresh_pending_ops() {
    let conn = device_with_local_entries();
    let before = tx_rows(&conn, "b1");
    assert_eq!(before.len(), 3);
    let bank_before = snapshot_account_balances(&conn, "b1").unwrap().values().filter(|(c, _, _)| c == "1000").map(|(_, _, v)| *v).sum::<i64>();

    let r = obb_core::book_aside::set_book_aside(&conn, "b1", "local-1", "My Business (local)", "dev", NOW, false).unwrap();
    assert_eq!(r["transactionCount"], 3);

    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM books WHERE id = 'b1'", &[]).unwrap(), Some(0));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM accounts WHERE book_id = 'b1' OR id LIKE 'b1:%'", &[]).unwrap(), Some(0));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM accounts WHERE book_id = 'local-1' AND id NOT LIKE 'local-1:%'", &[]).unwrap(), Some(0));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM transaction_lines WHERE account_id LIKE 'b1:%'", &[]).unwrap(), Some(0));
    // 逐条相等：日期、金额、科目编号与借贷。
    assert_eq!(tx_rows(&conn, "local-1"), before);
    let bank_after = snapshot_account_balances(&conn, "local-1").unwrap().values().filter(|(c, _, _)| c == "1000").map(|(_, _, v)| *v).sum::<i64>();
    assert_eq!(bank_after, bank_before);

    // 待上传流水全部属于新账本，且新账本三笔条目都在里面；旧编号一条不剩。
    let ops = pending_push_ops(&conn, None, 1000).unwrap();
    assert!(ops.iter().all(|o| o.book_id == "local-1"), "no op may still point at b1");
    assert_eq!(ops.iter().filter(|o| o.entity_type == "transaction").count(), 3);
    assert!(ops.iter().any(|o| o.entity_type == "book" && o.entity_id == "local-1"));
}

#[test]
fn cloud_book_with_the_old_id_then_arrives_untouched_next_to_the_moved_book() {
    let conn = device_with_local_entries();
    obb_core::book_aside::set_book_aside(&conn, "b1", "local-1", "My Business (local)", "dev", NOW, false).unwrap();
    let local_before = tx_rows(&conn, "local-1");

    // 云端的 b1：另一台设备建的，有自己的一笔。
    let cloud = DbConn::open(":memory:").unwrap();
    bootstrap_database(&cloud).unwrap();
    create_book_with_defaults(&cloud, "b1", "Cloud Co", "CA", "ON", "CAD", true, 300_000, NOW).unwrap();
    let input = build_expense_journal_input(&cloud, "cloud_tx", "b1", "2026-11-05", 1_000, true, None, "8810", "1000", None, "cloud_tx", None, None, "{}".to_string()).unwrap();
    post_journal_entry(&cloud, &input, "devA", NOW, true).unwrap();
    let snap = export_book_snapshot(&cloud, "b1", 5).unwrap();
    let cloud_rows = tx_rows(&cloud, "b1");

    apply_pulled_sync_batch(&conn, "b1", Some(&snap), &[], 5, NOW).unwrap();
    assert_eq!(tx_rows(&conn, "b1"), cloud_rows, "云端账本原样");
    assert_eq!(tx_rows(&conn, "local-1"), local_before, "本机三笔原样");
}

#[test]
fn refuses_books_that_were_already_synced_or_whose_new_id_is_taken() {
    let conn = device_with_local_entries();
    let ops = pending_push_ops(&conn, None, 1000).unwrap();
    mark_ops_pushed(&conn, &[(ops[0].op_id.clone(), 7)]).unwrap();
    let e = obb_core::book_aside::set_book_aside(&conn, "b1", "local-1", "x", "dev", NOW, false).unwrap_err();
    assert_eq!(e.code, "BOOK_ALREADY_SYNCED");

    let conn = device_with_local_entries();
    create_book_with_defaults(&conn, "local-1", "Other", "CA", "ON", "CAD", true, 0, NOW).unwrap();
    let e = obb_core::book_aside::set_book_aside(&conn, "b1", "local-1", "x", "dev", NOW, false).unwrap_err();
    assert_eq!(e.code, "BOOK_ID_TAKEN");
    assert_eq!(tx_rows(&conn, "b1").len(), 3, "失败不改任何东西");
}

#[test]
fn local_only_move_keeps_a_synced_book_on_this_device_and_out_of_every_push() {
    // 换账号登录：上一个账号已同步过的账本，整本另存为「仅在本机」，条目逐条相等，之后一条流水都不会再被推上云。
    let conn = device_with_local_entries();
    let before = tx_rows(&conn, "b1");
    let ops = pending_push_ops(&conn, None, 1000).unwrap();
    let acked: Vec<(String, i64)> = ops.iter().enumerate().map(|(i, o)| (o.op_id.clone(), i as i64 + 1)).collect();
    mark_ops_pushed(&conn, &acked).unwrap();
    conn.execute(
        "INSERT INTO jm_sync_state (book_id, last_pulled_seq, last_snapshot_seq, last_hlc, updated_at) VALUES ('b1', 9, 0, '', ?)",
        &[NOW.into()],
    )
    .unwrap();

    let r = obb_core::book_aside::set_book_aside(&conn, "b1", "local-1", "My Business (previous account)", "dev", NOW, true).unwrap();
    assert_eq!(r["localOnly"], true);
    assert_eq!(tx_rows(&conn, "local-1"), before);
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM books WHERE id = 'b1'", &[]).unwrap(), Some(0));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM jm_oplog WHERE book_id IN ('b1', 'local-1')", &[]).unwrap(), Some(0));
    assert_eq!(conn.query_i64("SELECT COUNT(*) FROM jm_sync_state WHERE book_id = 'b1'", &[]).unwrap(), Some(0));
    assert_eq!(conn.query_i64("SELECT instr(metadata_json, '\"localOnly\":true') > 0 FROM books WHERE id = 'local-1'", &[]).unwrap(), Some(1));

    // 之后在这本账里再记一笔：待上传流水里仍然没有它。
    let input = build_expense_journal_input(&conn, "tx_late", "local-1", "2026-11-20", 700, true, None, "8810", "1000", None, "tx_late", None, None, "{}".to_string()).unwrap();
    post_journal_entry(&conn, &input, "dev", NOW, true).unwrap();
    assert!(pending_push_ops(&conn, None, 1000).unwrap().iter().all(|o| o.book_id != "local-1"));
    assert!(pending_push_ops(&conn, Some("local-1"), 1000).unwrap().is_empty());
}
