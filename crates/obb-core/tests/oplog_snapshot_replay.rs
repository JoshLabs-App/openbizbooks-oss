//! 体检 2026-12-23 H1 回归：落后于检查点的设备收到云端快照时，本机「已记但快照里没有」的条目不能丢。
//!
//! 复现（探针 PROBE-1，差额 77.00）：B 离线记一笔，推上云得到序号 > 快照基线，随后拉取时
//! 云端下发快照（先清空本账所有行再灌入）和包含 B 自己那条的流水；旧逻辑把「本机已有」的流水当作已应用而跳过，
//! 内容被快照抹掉后再也回不来。
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, create_book_with_defaults, post_journal_entry,
    snapshot_account_balances,
};
use obb_core::oplog_sync::{
    apply_pulled_sync_batch, export_book_snapshot, mark_ops_pushed, pending_push_ops,
};
use obb_core::sqlite::DbConn;

fn open_book(with_book: bool) -> DbConn {
    let conn = DbConn::open(":memory:").unwrap();
    bootstrap_database(&conn).unwrap();
    if with_book {
        create_book_with_defaults(
            &conn, "b1", "Replay Co", "CA", "ON", "CAD", true, 1_000_000, "2026-11-01T00:00:00Z",
        )
        .unwrap();
    }
    conn
}

fn expense(conn: &DbConn, tx_id: &str, cents: i64) {
    let input = build_expense_journal_input(
        conn, tx_id, "b1", "2026-11-10", cents, true, None, "8810", "1000", None, tx_id, None, None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(conn, &input, "dev", "2026-11-21T00:00:00Z", true).unwrap();
}

fn bank_cents(conn: &DbConn) -> i64 {
    snapshot_account_balances(conn, "b1")
        .unwrap()
        .values()
        .filter(|(code, _, _)| code == "1000")
        .map(|(_, _, c)| *c)
        .sum()
}

fn has_tx(conn: &DbConn, tx_id: &str) -> bool {
    conn.query_i64("SELECT 1 FROM transactions WHERE id = ?", &[tx_id.into()])
        .unwrap()
        .is_some()
}

/// A 是领先设备：B 离开期间 A 记了几笔并把检查点（基线 BASE）交给云端。
const BASE: i64 = 40;

fn device_a_with_checkpoint() -> (DbConn, obb_core::oplog_sync::BookSnapshot) {
    let a = open_book(true);
    for i in 0..5 {
        expense(&a, &format!("a_tx_{i}"), 1_000 + i);
    }
    let snap = export_book_snapshot(&a, "b1", BASE).unwrap();
    (a, snap)
}

/// B 与 A 同源（拿过更早的快照），随后离线记了一笔 77.00。
fn device_b_with_offline_entry(a: &DbConn) -> DbConn {
    let early = open_book(true);
    // B 起点：A 建账那一刻的快照，所以 B 有同一本账但没有 A 后面的 5 笔
    let seed = export_book_snapshot(&early, "b1", 0).unwrap();
    let b = open_book(false);
    apply_pulled_sync_batch(&b, "b1", Some(&seed), &[], 1, "2026-11-21T00:00:00Z").unwrap();
    expense(&b, "b_offline", 7_700);
    assert!(has_tx(&b, "b_offline"));
    let _ = a;
    b
}

#[test]
fn stale_device_keeps_its_pushed_entry_when_checkpoint_snapshot_arrives() {
    let (a, snap) = device_a_with_checkpoint();
    let b = device_b_with_offline_entry(&a);
    let bank_before = bank_cents(&b);

    // B 把离线那笔推上云：云端给的序号在检查点之后（BASE+1 起）
    let mine = pending_push_ops(&b, Some("b1"), 500).unwrap();
    assert!(!mine.is_empty());
    let acked: Vec<(String, i64)> = mine.iter().enumerate().map(|(i, o)| (o.op_id.clone(), BASE + 1 + i as i64)).collect();
    mark_ops_pushed(&b, &acked).unwrap();
    // 拉取：下发快照（基线 BASE）+ 序号 > BASE 的流水（里面就有 B 自己刚推的那些）
    let echoed: Vec<_> = mine
        .iter()
        .zip(acked.iter())
        .map(|(o, (_, seq))| {
            let mut e = o.clone();
            e.server_seq = Some(*seq);
            e
        })
        .collect();
    apply_pulled_sync_batch(&b, "b1", Some(&snap), &echoed, BASE + mine.len() as i64, "2026-11-21T01:00:00Z").unwrap();

    assert!(has_tx(&b, "b_offline"), "B 自己刚记的那笔不能被快照抹掉");
    assert!(has_tx(&b, "a_tx_0"), "快照里 A 的账要在");
    // 银行余额：快照（A 的 5 笔）再加上 B 的 77.00
    assert_eq!(bank_cents(&b), bank_cents(&a) - 7_700, "差额必须正好是 B 那笔 77.00");
    assert!(bank_before != bank_cents(&a), "前置：两边起点确实不同");
}

#[test]
fn unpushed_local_entry_survives_a_snapshot_rebuild() {
    let (_a, snap) = device_a_with_checkpoint();
    let b = device_b_with_offline_entry(&_a);
    // 这笔还没推上云（server_seq 为空），快照到了
    apply_pulled_sync_batch(&b, "b1", Some(&snap), &[], BASE, "2026-11-21T01:00:00Z").unwrap();
    assert!(has_tx(&b, "b_offline"), "未推送的本机条目不能被快照抹掉");
    // 并且仍待推送，下一轮还能上云
    let pending = pending_push_ops(&b, Some("b1"), 500).unwrap();
    assert!(pending.iter().any(|o| o.entity_id == "b_offline"), "仍在待推送队列里");
}

#[test]
fn entries_already_covered_by_the_snapshot_are_not_replayed_twice() {
    let (a, snap) = device_a_with_checkpoint();
    // 一台已经与 A 同步过的设备：本机流水序号都 <= 基线，快照重建后账不变、不重复
    let c = open_book(false);
    apply_pulled_sync_batch(&c, "b1", Some(&snap), &[], BASE, "2026-11-21T01:00:00Z").unwrap();
    let before = bank_cents(&c);
    assert_eq!(before, bank_cents(&a));
    apply_pulled_sync_batch(&c, "b1", Some(&snap), &[], BASE, "2026-11-21T01:05:00Z").unwrap();
    assert_eq!(bank_cents(&c), before, "同一快照重复应用，余额不变");
}

#[test]
fn replayed_entry_is_not_duplicated_on_second_pull() {
    let (a, snap) = device_a_with_checkpoint();
    let b = device_b_with_offline_entry(&a);
    let mine = pending_push_ops(&b, Some("b1"), 500).unwrap();
    let acked: Vec<(String, i64)> = mine.iter().enumerate().map(|(i, o)| (o.op_id.clone(), BASE + 1 + i as i64)).collect();
    mark_ops_pushed(&b, &acked).unwrap();
    let mut echoed = mine.clone();
    for (e, (_, s)) in echoed.iter_mut().zip(acked.iter()) {
        e.server_seq = Some(*s);
    }
    apply_pulled_sync_batch(&b, "b1", Some(&snap), &echoed, BASE + 5, "2026-11-21T01:00:00Z").unwrap();
    let once = bank_cents(&b);
    apply_pulled_sync_batch(&b, "b1", None, &echoed, BASE + 5, "2026-11-21T01:10:00Z").unwrap();
    assert_eq!(bank_cents(&b), once, "再同步一次不重复也不丢");
}
