//! 清单里的主动建议与诚实边界（AI 原生反审批 9/10）：提醒配「下一步调哪个工具」；暂不支持的能力明说。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::json;

const NOW: &str = "2026-12-23T12:00:00.000Z";

#[test]
fn manifest_suggests_next_tools_and_states_unsupported_capabilities() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Acme", "CA", "ON", "CAD", true, 100_000, NOW).unwrap();
    let ctx = ToolContext { caller: CallerOrigin::ExternalMcp { client_id: "ai".into() }, now_iso: NOW.into(), device_id: "d".into(), catalog: vec![] };
    // 造一张待确认卡，触发「有待确认卡片」提醒
    call_tool(&conn, "b1", "propose_expense", &json!({ "idempotency_key": "k", "amount": "10.00", "merchant": "X", "date": "2026-12-20" }), &ctx).unwrap();
    let m = call_tool(&conn, "b1", "get_system_manifest", &json!({}), &ctx).unwrap();
    let sugg = m["suggestedActions"].as_array().unwrap();
    assert!(sugg.iter().any(|s| s["probeId"] == "pending_ai_proposals" && s["tool"] == "list_pending_proposals"), "{sugg:?}");
    let lim = m["notSupportedYet"].as_array().unwrap();
    assert!(!lim.iter().any(|c| c.as_str().unwrap().contains("贷款台账")), "loan ledger shipped in P2-4: {lim:?}");
    assert!(lim.iter().any(|c| c.as_str().unwrap().contains("会计") && c.as_str().unwrap().contains("暂不支持")));
}
