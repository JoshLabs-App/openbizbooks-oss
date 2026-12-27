//! 用途：独立 AI 提案收件箱（ai_proposals）、Savepoint 原生 dry_run 沙盒与老板确认入账状态机。
//! Isolated AI Proposal Inbox (`ai_proposals`) with Native Savepoint `dry_run` Sandboxing,
//! Idempotent Staging, Full Provenance, and In-App Owner Confirmation Guardrails.
//!
//! Safety Guarantees:
//! 1. Staged proposals never modify `transactions`, `accounts.balance_cents`, or `jm_oplog`.
//! 2. `dry_run: true` executes inside a SQLite SAVEPOINT to compute exact ledger diffs & verify
//!    all triggers, then unconditionally rolls back with zero persistence.
//! 3. `resolve_proposal` physically rejects `CallerOrigin::ExternalMcp` with `MCP_CALLER_FORBIDDEN`.

use crate::errors::CoreError;
use crate::ledger_invariants::snapshot_account_balances;
use crate::oplog_sync::new_op_id;
use crate::proposal_exec::{build_balance_diff, execute_proposal_action, simulate_action_in_savepoint};
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CallerOrigin {
    InAppOwner { actor_id: String },
    ExternalMcp { client_id: String },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageProposalRequest {
    pub book_id: String,
    pub idempotency_key: String,
    #[serde(default = "default_tier_1")]
    pub tier: i64,
    pub tool_name: String,
    #[serde(default = "default_core_module")]
    pub module_id: String,
    pub action_kind: String,
    pub actor: String,
    #[serde(default)]
    pub source_ref: String,
    #[serde(default)]
    pub reasoning: String,
    #[serde(default = "default_confidence")]
    pub confidence_bps: i64,
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default)]
    pub subtotal_cents: i64,
    #[serde(default)]
    pub tax_cents: i64,
    #[serde(default)]
    pub total_cents: i64,
    #[serde(default = "default_color_role")]
    pub color_role: String,
    pub payload: Value,
}

fn default_tier_1() -> i64 {
    1
}
fn default_core_module() -> String {
    "core".to_string()
}
fn default_confidence() -> i64 {
    10_000
}
fn default_currency() -> String {
    "CAD".to_string()
}
fn default_color_role() -> String {
    "neutral".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum ProposalDecision {
    Approve {
        #[serde(default)]
        override_payload: Option<Value>,
    },
    Reject {
        #[serde(default)]
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalView {
    pub id: String,
    pub book_id: String,
    pub idempotency_key: String,
    pub tier: i64,
    pub tool_name: String,
    pub module_id: String,
    pub action_kind: String,
    pub status: String,
    pub actor: String,
    pub source_ref: String,
    pub reasoning: String,
    pub confidence_bps: i64,
    pub currency: String,
    pub subtotal_cents: i64,
    pub tax_cents: i64,
    pub total_cents: i64,
    pub color_role: String,
    pub payload: Value,
    pub dry_run_diff: Value,
    pub resolved_by: Option<String>,
    pub resolved_entity_type: Option<String>,
    pub resolved_entity_id: Option<String>,
    pub resolved_op_id: Option<String>,
    pub rejection_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub resolved_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalStageOutcome {
    pub dry_run: bool,
    pub deduplicated: bool,
    pub proposal: Option<ProposalView>,
    pub diff: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalResolution {
    pub proposal: ProposalView,
    pub execution_summary: Value,
}

pub(crate) struct ActionExecOutput {
    pub(crate) entity_type: String,
    pub(crate) entity_id: String,
    pub(crate) op_id: Option<String>,
    pub(crate) summary: Value,
}

pub fn stage_ai_proposal(
    conn: &DbConn,
    req: &StageProposalRequest,
    dry_run: bool,
    now_iso: &str,
) -> Result<ProposalStageOutcome, CoreError> {
    if req.book_id.trim().is_empty()
        || req.idempotency_key.trim().is_empty()
        || req.actor.trim().is_empty()
    {
        return Err(CoreError::invalid_input(
            "book_id, idempotency_key, and actor are required",
        ));
    }
    if !matches!(req.tier, 1 | 2) {
        return Err(CoreError::invalid_input("proposal tier must be 1 or 2"));
    }
    if !matches!(
        req.action_kind.as_str(),
        "post_journal"
            | "upsert_module_doc"
            | "transition_module_doc"
            | "record_doc_payment"
            | "toggle_module"
    ) {
        return Err(CoreError::invalid_input(format!(
            "unsupported proposal action_kind '{}'",
            req.action_kind
        )));
    }
    if !matches!(
        req.color_role.as_str(),
        "income_green" | "expense_red" | "tax_blue" | "neutral"
    ) {
        return Err(CoreError::invalid_input(format!(
            "unsupported color_role '{}'",
            req.color_role
        )));
    }

    if !dry_run {
        if let Some(existing) = find_proposal_by_idempotency(conn, &req.book_id, &req.idempotency_key)?
        {
            // 同一幂等键却换了工具/金额：不是重试，是 AI 把两件事用了同一个键——明确报错，别悄悄返回旧卡
            if existing.tool_name != req.tool_name || existing.action_kind != req.action_kind || existing.total_cents != req.total_cents {
                return Err(CoreError::with_recovery(
                    crate::errors::CODE_IDEMPOTENCY_KEY_REUSED,
                    format!(
                        "idempotency_key '{}' was already used for proposal {} ({}, total {} cents, status {}); this call has a different {} so it was NOT staged",
                        req.idempotency_key, existing.id, existing.tool_name, existing.total_cents, existing.status,
                        if existing.tool_name != req.tool_name { "tool" } else { "amount" }
                    ),
                    "Use a NEW idempotency_key for a different request; reuse the same key only to retry the identical request. To change an existing card, ask the owner to edit or reject it.",
                    Some("list_pending_proposals"),
                ));
            }
            return Ok(ProposalStageOutcome {
                dry_run: false,
                deduplicated: true,
                diff: existing.dry_run_diff.clone(),
                proposal: Some(existing),
            });
        }
    }

    let proposal_id = format!(
        "prop_{}",
        &new_op_id(&format!("{}:{}", req.book_id, req.idempotency_key))[3..]
    );

    // Execute full dry-run simulation inside a rolled-back SQLite savepoint
    let diff = simulate_action_in_savepoint(
        conn,
        &req.book_id,
        &proposal_id,
        &req.action_kind,
        &req.module_id,
        &req.payload,
        &req.actor,
        &req.source_ref,
        &req.reasoning,
        now_iso,
    )?;

    if dry_run {
        return Ok(ProposalStageOutcome {
            dry_run: true,
            deduplicated: false,
            proposal: None,
            diff,
        });
    }

    let payload_json = serde_json::to_string(&req.payload).unwrap_or_else(|_| "{}".to_string());
    let diff_json = serde_json::to_string(&diff).unwrap_or_else(|_| "{}".to_string());

    conn.execute(
        r#"INSERT INTO ai_proposals
           (id, book_id, idempotency_key, tier, tool_name, module_id, action_kind, status,
            actor, source_ref, reasoning, confidence_bps, currency, subtotal_cents, tax_cents,
            total_cents, color_role, payload_json, dry_run_diff_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
        &[
            proposal_id.as_str().into(),
            req.book_id.as_str().into(),
            req.idempotency_key.as_str().into(),
            req.tier.into(),
            req.tool_name.as_str().into(),
            req.module_id.as_str().into(),
            req.action_kind.as_str().into(),
            req.actor.as_str().into(),
            req.source_ref.as_str().into(),
            req.reasoning.as_str().into(),
            req.confidence_bps.into(),
            req.currency.as_str().into(),
            req.subtotal_cents.into(),
            req.tax_cents.into(),
            req.total_cents.into(),
            req.color_role.as_str().into(),
            payload_json.into(),
            diff_json.into(),
            now_iso.into(),
            now_iso.into(),
        ],
    )?;

    let created = get_proposal(conn, &req.book_id, &proposal_id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "staged proposal missing"))?;

    Ok(ProposalStageOutcome {
        dry_run: false,
        deduplicated: false,
        proposal: Some(created),
        diff,
    })
}

pub fn list_proposals(
    conn: &DbConn,
    book_id: &str,
    status_filter: Option<&str>,
) -> Result<Vec<ProposalView>, CoreError> {
    let rows = if let Some(st) = status_filter {
        conn.query_json_rows(
            "SELECT * FROM ai_proposals WHERE book_id = ? AND status = ? ORDER BY created_at DESC",
            &[book_id.into(), st.into()],
        )?
    } else {
        conn.query_json_rows(
            "SELECT * FROM ai_proposals WHERE book_id = ? ORDER BY created_at DESC",
            &[book_id.into()],
        )?
    };
    rows.into_iter().map(|r| finish_view(conn, r)).collect()
}

pub fn get_proposal(
    conn: &DbConn,
    book_id: &str,
    proposal_id: &str,
) -> Result<Option<ProposalView>, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT * FROM ai_proposals WHERE id = ? AND book_id = ?",
        &[proposal_id.into(), book_id.into()],
    )?;
    rows.pop().map(|r| finish_view(conn, r)).transpose()
}

pub fn find_proposal_by_idempotency(
    conn: &DbConn,
    book_id: &str,
    idempotency_key: &str,
) -> Result<Option<ProposalView>, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT * FROM ai_proposals WHERE book_id = ? AND idempotency_key = ?",
        &[book_id.into(), idempotency_key.into()],
    )?;
    rows.pop().map(|r| finish_view(conn, r)).transpose()
}

/// Restores a previously `rejected` proposal back into `'pending'` so accidental dismissals on mobile are 100% recoverable.
pub fn reopen_rejected_proposal(
    conn: &DbConn,
    book_id: &str,
    proposal_id_or_last: &str,
    caller: &CallerOrigin,
    now_iso: &str,
) -> Result<ProposalView, CoreError> {
    if let CallerOrigin::ExternalMcp { client_id } = caller {
        return Err(CoreError::with_recovery(
            "MCP_CALLER_FORBIDDEN",
            format!("external MCP caller '{client_id}' cannot reopen owner-rejected proposals"),
            "Ask the business owner to reopen the card inside the OpenBizBooks app.",
            None,
        ));
    }
    let target = if proposal_id_or_last.trim().is_empty() || proposal_id_or_last.trim() == "last" {
        let mut rows = conn.query_json_rows(
            "SELECT * FROM ai_proposals WHERE book_id = ? AND status = 'rejected' ORDER BY updated_at DESC, created_at DESC LIMIT 1",
            &[book_id.into()],
        )?;
        rows.pop().map(row_to_proposal_view).ok_or_else(|| {
            CoreError::not_found("PROPOSAL_NOT_FOUND", "当前没有已驳回的卡片可供找回")
        })?
    } else {
        let p = get_proposal(conn, book_id, proposal_id_or_last.trim())?.ok_or_else(|| {
            CoreError::not_found(
                "PROPOSAL_NOT_FOUND",
                format!("proposal '{}' not found", proposal_id_or_last.trim()),
            )
        })?;
        if p.status != "rejected" {
            return Err(CoreError::with_recovery(
                "PROPOSAL_ALREADY_RESOLVED",
                format!("proposal '{}' has status '{}', only 'rejected' proposals can be reopened", p.id, p.status),
                "Only rejected proposals can be restored to pending.",
                None,
            ));
        }
        p
    };

    let refreshed_diff = simulate_action_in_savepoint(
        conn,
        book_id,
        &target.id,
        &target.action_kind,
        &target.module_id,
        &target.payload,
        &target.actor,
        &target.source_ref,
        &target.reasoning,
        now_iso,
    )?;
    let diff_json = serde_json::to_string(&refreshed_diff).unwrap_or_else(|_| "{}".to_string());

    conn.execute(
        r#"UPDATE ai_proposals
           SET status = 'pending',
               dry_run_diff_json = ?,
               resolved_by = NULL,
               rejection_reason = NULL,
               resolved_at = NULL,
               updated_at = ?
           WHERE id = ? AND book_id = ?"#,
        &[diff_json.into(), now_iso.into(), target.id.as_str().into(), book_id.into()],
    )?;

    get_proposal(conn, book_id, &target.id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "reopened proposal missing"))
}

pub fn resolve_proposal(
    conn: &DbConn,
    book_id: &str,
    proposal_id: &str,
    caller: &CallerOrigin,
    decision: ProposalDecision,
    device_id: &str,
    now_iso: &str,
) -> Result<ProposalResolution, CoreError> {
    let actor_id = match caller {
        CallerOrigin::ExternalMcp { client_id } => {
            return Err(CoreError::with_recovery(
                "MCP_CALLER_FORBIDDEN",
                format!(
                    "external MCP client '{}' is not permitted to confirm or reject proposals",
                    client_id
                ),
                "External MCP callers may only read data and stage proposals. The business owner must resolve proposals in-app.",
                None,
            ));
        }
        CallerOrigin::InAppOwner { actor_id } => {
            if actor_id.trim().is_empty() {
                return Err(CoreError::new(
                    "MCP_CALLER_FORBIDDEN",
                    "in-app owner actor_id is required to resolve proposals",
                ));
            }
            actor_id.clone()
        }
    };

    let Some(prop) = get_proposal(conn, book_id, proposal_id)? else {
        return Err(CoreError::not_found(
            "PROPOSAL_NOT_FOUND",
            format!("proposal '{proposal_id}' not found in book '{book_id}'"),
        ));
    };
    if prop.status != "pending" {
        return Err(CoreError::new(
            "PROPOSAL_ALREADY_RESOLVED",
            format!(
                "proposal '{}' already has terminal status '{}'",
                proposal_id, prop.status
            ),
        ));
    }

    match decision {
        ProposalDecision::Reject { reason } => {
            conn.execute(
                r#"UPDATE ai_proposals SET
                     status = 'rejected',
                     resolved_by = ?,
                     rejection_reason = ?,
                     resolved_at = ?,
                     updated_at = ?
                   WHERE id = ? AND book_id = ? AND status = 'pending'"#,
                &[
                    actor_id.as_str().into(),
                    reason.as_str().into(),
                    now_iso.into(),
                    now_iso.into(),
                    proposal_id.into(),
                    book_id.into(),
                ],
            )?;
            let updated = get_proposal(conn, book_id, proposal_id)?
                .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "proposal disappeared"))?;
            Ok(ProposalResolution {
                proposal: updated,
                execution_summary: json!({ "rejected": true, "reason": reason }),
            })
        }
        ProposalDecision::Approve { override_payload } => {
            // 读出来的提案里 sameDayMatches 是按编号现查回来的展示副本：批准时落库的载荷不能把它写回去（否则又膨胀）
            let mut base_payload = prop.payload.clone();
            if let Some(o) = base_payload.as_object_mut() {
                if o.contains_key("sameDayMatchIds") {
                    o.remove("sameDayMatches");
                }
            }
            let final_payload = match override_payload {
                Some(over) => merge_json_override(&base_payload, &over),
                None => base_payload,
            };
            let final_payload_json =
                serde_json::to_string(&final_payload).unwrap_or_else(|_| "{}".to_string());

            let summary = conn.in_transaction(|db| {
                let before = snapshot_account_balances(db, book_id)?;
                let exec_out = execute_proposal_action(
                    db,
                    book_id,
                    proposal_id,
                    &prop.action_kind,
                    &prop.module_id,
                    &final_payload,
                    &prop.actor,
                    &prop.source_ref,
                    &prop.reasoning,
                    device_id,
                    now_iso,
                    true,
                )?;
                let after = snapshot_account_balances(db, book_id)?;
                let diff = build_balance_diff(&before, &after, &exec_out.summary);
                let diff_json = serde_json::to_string(&diff).unwrap_or_else(|_| "{}".to_string());

                db.execute(
                    r#"UPDATE ai_proposals SET
                         status = 'approved',
                         payload_json = ?,
                         dry_run_diff_json = ?,
                         resolved_by = ?,
                         resolved_entity_type = ?,
                         resolved_entity_id = ?,
                         resolved_op_id = ?,
                         resolved_at = ?,
                         updated_at = ?
                       WHERE id = ? AND book_id = ? AND status = 'pending'"#,
                    &[
                        final_payload_json.as_str().into(),
                        diff_json.as_str().into(),
                        actor_id.as_str().into(),
                        exec_out.entity_type.as_str().into(),
                        exec_out.entity_id.as_str().into(),
                        exec_out.op_id.as_deref().into(),
                        now_iso.into(),
                        now_iso.into(),
                        proposal_id.into(),
                        book_id.into(),
                    ],
                )?;

                Ok(diff)
            })?;

            let updated = get_proposal(conn, book_id, proposal_id)?
                .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "proposal disappeared"))?;
            Ok(ProposalResolution {
                proposal: updated,
                execution_summary: summary,
            })
        }
    }
}

fn merge_json_override(base: &Value, over: &Value) -> Value {
    match (base, over) {
        (Value::Object(b), Value::Object(o)) => {
            let mut merged = b.clone();
            for (k, v) in o {
                let next = match merged.get(k) {
                    Some(prev) if prev.is_object() && v.is_object() => merge_json_override(prev, v),
                    _ => v.clone(),
                };
                merged.insert(k.clone(), next);
            }
            Value::Object(merged)
        }
        _ => over.clone(),
    }
}

/// 提案里只存了 `sameDayMatchIds` 时，按编号现查回 `sameDayMatches`（老提案已带整行副本的不动）。
/// 查不到的（之后被作废或删除）不再出现；全都查不到时不加这个字段，同日提示随之消失。
fn hydrate_same_day_matches(conn: &DbConn, view: &mut ProposalView) -> Result<(), CoreError> {
    let Some(obj) = view.payload.as_object_mut() else { return Ok(()) };
    if obj.contains_key("sameDayMatches") {
        return Ok(());
    }
    let ids: Vec<String> = match obj.get("sameDayMatchIds").and_then(|v| v.as_array()) {
        Some(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        None => return Ok(()),
    };
    let kind = if obj.get("entryKind").and_then(|v| v.as_str()) == Some("income") { "income" } else { "expense" };
    let rows = crate::duplicate_expenses::candidate_rows_by_ids(conn, &view.book_id, kind, &ids)?;
    if !rows.is_empty() {
        obj.insert("sameDayMatches".to_string(), serde_json::to_value(&rows).unwrap_or_else(|_| json!([])));
    }
    Ok(())
}

fn finish_view(conn: &DbConn, r: Map<String, Value>) -> Result<ProposalView, CoreError> {
    let mut v = row_to_proposal_view(r);
    hydrate_same_day_matches(conn, &mut v)?;
    Ok(v)
}

fn row_to_proposal_view(r: Map<String, Value>) -> ProposalView {
    let payload_raw = r
        .get("payload_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    let diff_raw = r
        .get("dry_run_diff_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    ProposalView {
        id: r.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        book_id: r.get("book_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        idempotency_key: r
            .get("idempotency_key")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        tier: r.get("tier").and_then(|v| v.as_i64()).unwrap_or(1),
        tool_name: r
            .get("tool_name")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        module_id: r
            .get("module_id")
            .and_then(|v| v.as_str())
            .unwrap_or("core")
            .to_string(),
        action_kind: r
            .get("action_kind")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        status: r
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("pending")
            .to_string(),
        actor: r
            .get("actor")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        source_ref: r
            .get("source_ref")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        reasoning: r
            .get("reasoning")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        confidence_bps: r
            .get("confidence_bps")
            .and_then(|v| v.as_i64())
            .unwrap_or(10_000),
        currency: r
            .get("currency")
            .and_then(|v| v.as_str())
            .unwrap_or("CAD")
            .to_string(),
        subtotal_cents: r.get("subtotal_cents").and_then(|v| v.as_i64()).unwrap_or(0),
        tax_cents: r.get("tax_cents").and_then(|v| v.as_i64()).unwrap_or(0),
        total_cents: r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0),
        color_role: r
            .get("color_role")
            .and_then(|v| v.as_str())
            .unwrap_or("neutral")
            .to_string(),
        payload: serde_json::from_str(payload_raw).unwrap_or_else(|_| json!({})),
        dry_run_diff: serde_json::from_str(diff_raw).unwrap_or_else(|_| json!({})),
        resolved_by: r.get("resolved_by").and_then(|v| v.as_str()).map(String::from),
        resolved_entity_type: r
            .get("resolved_entity_type")
            .and_then(|v| v.as_str())
            .map(String::from),
        resolved_entity_id: r
            .get("resolved_entity_id")
            .and_then(|v| v.as_str())
            .map(String::from),
        resolved_op_id: r
            .get("resolved_op_id")
            .and_then(|v| v.as_str())
            .map(String::from),
        rejection_reason: r
            .get("rejection_reason")
            .and_then(|v| v.as_str())
            .map(String::from),
        created_at: r
            .get("created_at")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        updated_at: r
            .get("updated_at")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        resolved_at: r.get("resolved_at").and_then(|v| v.as_str()).map(String::from),
    }
}
