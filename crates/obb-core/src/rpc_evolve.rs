//! 用途：AI 自进化与通用声明式胶囊验证微内核 RPC 路由（capsule.validateAndDryRun 与 evolve.*）。

use crate::capsule_sandbox::validate_and_dry_run_capsule;
use crate::errors::CoreError;
use crate::rpc::{req_str, with_bootstrapped};
use crate::self_evolve::{
    apply_ui_adaptation, delete_learned_intent, export_redacted_evolution_digest,
    inspect_evolution_state, learn_intent_rule, list_learned_intents, match_learned_intent,
    record_friction_event,
};
use serde_json::{json, Value};

pub(crate) fn handle_evolve_rpc(
    method: &str,
    db_path: Option<&str>,
    p: &Value,
) -> Result<Value, CoreError> {
    match method {
        "capsule.validateAndDryRun" => {
            let manifest = req_str(p, "manifest")?;
            let parts: Vec<(String, String)> = p
                .get("parts")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|x| {
                            (
                                x.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                x.get("raw").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            validate_and_dry_run_capsule(manifest, &parts, p.get("sampleArgs"))
        }

        "evolve.learnIntent" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let phrase = req_str(p, "phrase")?;
            let tool_name = req_str(p, "toolName")?;
            let args = p.get("args").cloned().unwrap_or_else(|| json!({}));
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let rule = learn_intent_rule(conn, book_id, phrase, tool_name, &args, device_id, now)?;
            Ok(json!({ "rule": rule }))
        }),

        "evolve.matchIntent" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let phrase = req_str(p, "phrase")?;
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let matched = match_learned_intent(conn, book_id, phrase, now)?;
            Ok(json!({ "matched": matched }))
        }),

        "evolve.listIntents" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            Ok(json!({ "intents": list_learned_intents(conn, book_id)? }))
        }),

        "evolve.deleteIntent" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let id = req_str(p, "id")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            delete_learned_intent(conn, book_id, id, device_id, now)
        }),

        "evolve.recordFriction" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let kind = req_str(p, "kind")?;
            let target = p.get("targetKey").and_then(|v| v.as_str()).unwrap_or("");
            let detail = p.get("detail").cloned().unwrap_or_else(|| json!({}));
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            record_friction_event(conn, book_id, kind, target, &detail, now)
        }),

        "evolve.inspect" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            inspect_evolution_state(conn, book_id)
        }),

        "evolve.applyAdaptation" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let patch = p.get("patch").cloned().unwrap_or_else(|| json!({}));
            let undo = p.get("undo").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let adaptations = apply_ui_adaptation(conn, book_id, &patch, undo, device_id, now)?;
            Ok(json!({ "adaptations": adaptations }))
        }),

        "evolve.exportDigest" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            export_redacted_evolution_digest(conn, book_id)
        }),

        other => Err(CoreError::not_found(
            "UNKNOWN_METHOD",
            format!("unknown core method: {other}"),
        )),
    }
}
