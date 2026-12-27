//! P0-6 宿主身份天花板：外部宿主绑定后，参数自报 owner 不能升级。
//! 宿主身份是进程级静态量，本文件只有一个测试且独立成二进制，避免污染其它用例。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::rpc::invoke_json;
use obb_core::rpc_gate::set_host_identity;
use serde_json::{json, Value};

fn rpc(method: &str, params: Value) -> Value {
    let raw = invoke_json(
        Some(":memory:"),
        &json!({ "method": method, "params": params }).to_string(),
    );
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn external_host_binding_cannot_be_upgraded_by_params() {
    // Worker MCP 内核的绑定方式。
    set_host_identity(CallerOrigin::ExternalMcp {
        client_id: "remote-mcp".into(),
    });

    // 参数自报 owner 调直写 RPC → 仍被拒。
    let res = rpc(
        "ledger.postJournal",
        json!({
            "bookId": "b1",
            "callerOrigin": { "type": "in_app_owner", "actor_id": "attacker" },
        }),
    );
    assert_eq!(res["ok"], json!(false));
    assert_eq!(res["errorDetail"]["code"], json!("DIRECT_RPC_FORBIDDEN"));

    // 不带身份调直写 → 宿主外部身份生效，同样被拒。
    let res = rpc("book.create", json!({ "bookId": "b1", "name": "x" }));
    assert_eq!(res["errorDetail"]["code"], json!("DIRECT_RPC_FORBIDDEN"));

    // tools.call 自报 owner 调老板专用工具 → 按外部身份拒绝。
    let res = rpc(
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "resolve_proposal",
            "arguments": { "proposal_id": "p1", "decision": "approve" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "attacker" },
        }),
    );
    assert_eq!(res["ok"], json!(false), "owner-only tool must stay forbidden: {res}");

    // 只读面照常。
    let res = rpc("core.info", json!({}));
    assert_eq!(res["ok"], json!(true));
    assert_eq!(res["data"]["taxpackOfficial"], json!(true));

    // 绑定只能收紧：事后绑 owner 无效。
    set_host_identity(CallerOrigin::InAppOwner {
        actor_id: "late-owner".into(),
    });
    let res = rpc("book.create", json!({ "bookId": "b2", "name": "x" }));
    assert_eq!(
        res["errorDetail"]["code"],
        json!("DIRECT_RPC_FORBIDDEN"),
        "host identity must only tighten, never relax"
    );
}
