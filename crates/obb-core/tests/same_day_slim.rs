//! 用途：同日疑似重复的提示只存流水编号（D-328）：提案体积不再随同日笔数平方增长，展示时按编号现查；老提案里的整行副本照常能读；重复提示行为不变。

use obb_core::ai_proposals::{get_proposal, CallerOrigin};
use obb_core::duplicate_expenses::candidate_rows_by_ids;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-11-22T12:00:00Z";

fn ctx() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "owner".into() },
        now_iso: NOW.into(),
        device_id: "dev1".into(),
        catalog: vec![],
    }
}

fn stage(conn: &DbConn, ctx: &ToolContext, key: &str, tool: &str) -> Value {
    call_tool(conn, "b1", tool, &json!({ "idempotency_key": key, "amount": "45.00", "date": "2026-11-20", "memo": key, "merchant": "Esso", "customer": "Walk-in" }), ctx).expect("stage")
}

fn approve(conn: &DbConn, ctx: &ToolContext, staged: &Value) {
    call_tool(conn, "b1", "resolve_proposal", &json!({ "proposal_id": staged["proposalId"], "decision": "approve" }), ctx).expect("approve");
}

fn raw_payload(conn: &DbConn, pid: &str) -> Value {
    let rows = conn.query_json_rows("SELECT payload_json FROM ai_proposals WHERE id = ?", &[pid.into()]).unwrap();
    serde_json::from_str(rows[0]["payload_json"].as_str().unwrap()).unwrap()
}

#[test]
fn same_day_matches_store_ids_only_and_hydrate_on_read() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Studio", "CA", "ON", "CAD", true, 5_000_000, NOW).unwrap();
    let c = ctx();

    // 同一天同额已入账 40 笔
    for i in 0..40 {
        let s = stage(&conn, &c, &format!("seed-{i}"), "propose_expense");
        approve(&conn, &c, &s);
    }
    // 再起 10 张待确认的同日同额提案
    let mut pending = Vec::new();
    for i in 0..10 {
        pending.push(stage(&conn, &c, &format!("pend-{i}"), "propose_expense"));
    }
    let pid = pending[0]["proposalId"].as_str().unwrap();

    // 库里存的是编号（最多 20 个）+ 总数，没有整行副本
    let raw = raw_payload(&conn, pid);
    assert!(raw.get("sameDayMatches").is_none(), "不该再存整行副本");
    assert_eq!(raw["sameDayMatchCount"], 40);
    assert_eq!(raw["sameDayMatchIds"].as_array().unwrap().len(), 20);

    // 读出来仍有 sameDayMatches（现查），字段和以前一致，重复提示行为不变
    let view = get_proposal(&conn, "b1", pid).unwrap().unwrap();
    let matches = view.payload["sameDayMatches"].as_array().expect("hydrated");
    assert_eq!(matches.len(), 20);
    assert_eq!(matches[0]["totalCents"], 4500);
    assert!(matches[0]["id"].as_str().unwrap().len() > 4);
    assert!(matches[0]["expenseCode"].as_str().is_some());
    assert_eq!(view.payload["sameDayMatchCount"], 40);

    // 体积：改前每张提案带全部 40 行副本，改后只带 20 个编号
    let new_bytes: i64 = conn.query_json_rows("SELECT SUM(LENGTH(payload_json)) AS n FROM ai_proposals WHERE status = 'pending'", &[]).unwrap()[0]["n"].as_i64().unwrap();
    let all_ids: Vec<String> = conn.query_json_rows("SELECT id FROM transactions WHERE book_id = 'b1' AND status = 'posted' AND entry_kind = 'expense'", &[]).unwrap().iter().map(|r| r["id"].as_str().unwrap().to_string()).collect();
    let full_rows = candidate_rows_by_ids(&conn, "b1", "expense", &all_ids).unwrap();
    let old_per_proposal = serde_json::to_string(&full_rows).unwrap().len() as i64;
    let old_bytes = new_bytes + old_per_proposal * 10;
    eprintln!("[same_day_slim] 10 张待确认提案：改前约 {old_bytes} 字节，改后 {new_bytes} 字节");
    assert!(new_bytes * 3 < old_bytes, "改后应明显小于改前：{new_bytes} vs {old_bytes}");

    // 老提案（已带整行副本、没有编号）照常能读，不做迁移
    let legacy = json!({ "entryKind": "expense", "date": "2026-11-20", "amountCents": 4500, "sameDayMatches": [{ "id": "old-1", "date": "2026-11-20", "memo": "旧副本", "totalCents": 4500 }] });
    conn.execute("UPDATE ai_proposals SET payload_json = ? WHERE id = ?", &[legacy.to_string().as_str().into(), pid.into()]).unwrap();
    let view = get_proposal(&conn, "b1", pid).unwrap().unwrap();
    assert_eq!(view.payload["sameDayMatches"][0]["memo"], "旧副本");

    // 之后有一笔被作废：现查时不再出现，提示数跟着少一笔
    let pid2 = pending[1]["proposalId"].as_str().unwrap();
    let before = get_proposal(&conn, "b1", pid2).unwrap().unwrap().payload["sameDayMatches"].as_array().unwrap().len();
    let victim = raw_payload(&conn, pid2)["sameDayMatchIds"][0].as_str().unwrap().to_string();
    let card = call_tool(&conn, "b1", "void_entry", &json!({ "idempotency_key": "v1", "tx_id": victim }), &c).unwrap();
    approve(&conn, &c, &card);
    let after = get_proposal(&conn, "b1", pid2).unwrap().unwrap().payload["sameDayMatches"].as_array().unwrap().len();
    assert_eq!(after, before - 1, "作废后同日提示应少一笔");
}

#[test]
fn income_same_day_also_ids_only() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Studio", "CA", "ON", "CAD", true, 50_000, NOW).unwrap();
    let c = ctx();
    let s1 = stage(&conn, &c, "inc-1", "propose_income_or_payment");
    approve(&conn, &c, &s1);
    let s2 = stage(&conn, &c, "inc-2", "propose_income_or_payment");
    let pid = s2["proposalId"].as_str().unwrap();
    let raw = raw_payload(&conn, pid);
    assert!(raw.get("sameDayMatches").is_none());
    assert_eq!(raw["sameDayMatchCount"], 1);
    let view = get_proposal(&conn, "b1", pid).unwrap().unwrap();
    assert_eq!(view.payload["sameDayMatches"].as_array().unwrap().len(), 1);
    assert_eq!(view.payload["sameDayMatches"][0]["expenseCode"], "4000");
}

/// 体量对比（同一天 300 笔同额）：提案表总字节改前按整行副本估算，改后是真实库里的字节。
#[test]
fn three_hundred_same_day_entries_table_size_before_after() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Studio", "CA", "ON", "CAD", true, 50_000_000, NOW).unwrap();
    let c = ctx();
    let mut old_extra: i64 = 0;
    let mut last_old: i64 = 0;
    for i in 0..300 {
        let s = stage(&conn, &c, &format!("e-{i}"), "propose_expense");
        if i > 0 {
            let ids: Vec<String> = conn
                .query_json_rows("SELECT id FROM transactions WHERE book_id = 'b1' AND status = 'posted' AND entry_kind = 'expense'", &[])
                .unwrap().iter().map(|r| r["id"].as_str().unwrap().to_string()).collect();
            let full = serde_json::to_string(&candidate_rows_by_ids(&conn, "b1", "expense", &ids).unwrap()).unwrap().len() as i64;
            old_extra += full;
            last_old = full;
        }
        approve(&conn, &c, &s);
    }
    let table: i64 = conn.query_json_rows("SELECT SUM(LENGTH(payload_json)) AS n FROM ai_proposals", &[]).unwrap()[0]["n"].as_i64().unwrap();
    let last: i64 = conn.query_json_rows("SELECT LENGTH(payload_json) AS n FROM ai_proposals ORDER BY LENGTH(payload_json) DESC LIMIT 1", &[]).unwrap()[0]["n"].as_i64().unwrap();
    eprintln!("[same_day_slim] 同一天 300 笔：最大一张提案 改前约 {} 字节 / 改后 {} 字节；提案表载荷合计 改前约 {} 字节 / 改后 {} 字节", last_old, last, old_extra + table, table);
    assert!(last < 3_000, "最大一张提案应只有编号：{last}");
    assert!(table * 10 < old_extra + table, "提案表应缩小一个数量级以上");
}

