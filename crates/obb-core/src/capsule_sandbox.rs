//! 用途：声明式胶囊巡检探针解释器与 AI 生成胶囊的六重物理铁笼内存沙盒验证器。

use crate::ai_proposals::{resolve_proposal, CallerOrigin, ProposalDecision};
use crate::capsule_loader::{capsule_from_parts, CatalogCapsule};
use crate::capsule_vm::call_declarative_capsule_tool;
use crate::cfo_probes::CfoProbeAlert;
use crate::errors::{CoreError, CODE_CAPSULE_INVALID};
use crate::ledger_db::{snapshot_account_balances, verify_and_repair_book_invariants};
use crate::ledger_schema::{bootstrap_database, create_book_with_defaults};
use crate::module_docs::{get_module_doc, transition_module_doc_status};
use crate::module_registry::{install_or_update_module, list_modules, set_module_enabled};
use crate::money::Cents;
use crate::sqlite::DbConn;
use crate::tools::common::ToolContext;
use serde_json::{json, Value};

/// Evaluates declarative `probes.json` rules for all enabled capsules with a `when` clause.
pub fn evaluate_declarative_probes(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
) -> Result<Vec<CfoProbeAlert>, CoreError> {
    let mut alerts = Vec::new();
    for m in list_modules(conn, book_id, true)? {
        let Some(probes) = m.probes.as_array() else {
            continue;
        };
        for p in probes {
            let Some(when) = p.get("when").and_then(|v| v.as_str()) else {
                continue;
            };
            let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or("capsule_probe");
            let severity = p.get("severity").and_then(|v| v.as_str()).unwrap_or("warning");
            let suggested = p.get("suggestedTool").and_then(|v| v.as_str()).map(String::from);

            let (cnt, sum_cents) = match when {
                "open_past_due" => {
                    let rows = conn.query_json_rows(
                        r#"SELECT COUNT(*) AS cnt, COALESCE(SUM(total_cents - paid_cents), 0) AS amt
                           FROM jm_module_docs
                           WHERE book_id = ? AND module_id = ? AND status IN ('issued','sent','partial')
                             AND due_date IS NOT NULL AND due_date != '' AND due_date < ?
                             AND total_cents > paid_cents"#,
                        &[book_id.into(), m.module_id.as_str().into(), as_of_date.into()],
                    )?;
                    let r = rows.first();
                    (
                        r.and_then(|x| x.get("cnt")).and_then(|v| v.as_i64()).unwrap_or(0),
                        r.and_then(|x| x.get("amt")).and_then(|v| v.as_i64()).unwrap_or(0),
                    )
                }
                "open_balance" => {
                    let rows = conn.query_json_rows(
                        r#"SELECT COUNT(*) AS cnt, COALESCE(SUM(total_cents - paid_cents), 0) AS amt
                           FROM jm_module_docs
                           WHERE book_id = ? AND module_id = ? AND status IN ('issued','sent','partial')
                             AND total_cents > paid_cents"#,
                        &[book_id.into(), m.module_id.as_str().into()],
                    )?;
                    let r = rows.first();
                    (
                        r.and_then(|x| x.get("cnt")).and_then(|v| v.as_i64()).unwrap_or(0),
                        r.and_then(|x| x.get("amt")).and_then(|v| v.as_i64()).unwrap_or(0),
                    )
                }
                "draft_backlog" => {
                    let rows = conn.query_json_rows(
                        r#"SELECT COUNT(*) AS cnt, COALESCE(SUM(total_cents), 0) AS amt
                           FROM jm_module_docs
                           WHERE book_id = ? AND module_id = ? AND status = 'draft'"#,
                        &[book_id.into(), m.module_id.as_str().into()],
                    )?;
                    let r = rows.first();
                    (
                        r.and_then(|x| x.get("cnt")).and_then(|v| v.as_i64()).unwrap_or(0),
                        r.and_then(|x| x.get("amt")).and_then(|v| v.as_i64()).unwrap_or(0),
                    )
                }
                _ => (0, 0),
            };

            if cnt > 0 {
                let title_tpl = p.get("title").and_then(|v| v.as_str()).unwrap_or(&m.name);
                let summary_tpl = p
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Items require attention.");
                alerts.push(CfoProbeAlert {
                    probe_id: pid.to_string(),
                    module_id: m.module_id.clone(),
                    severity: severity.to_string(),
                    title: format!("{title_tpl} ({cnt})"),
                    summary: format!("{summary_tpl} · {cnt} 笔共 ${}", Cents(sum_cents).to_fixed2()),
                    amount_cents: sum_cents,
                    suggested_tool: suggested,
                    details: json!({ "count": cnt, "amountCents": sum_cents, "when": when }),
                });
            }
        }
    }
    Ok(alerts)
}

/// 6-Gate In-Memory Sandbox Verifier for AI-synthesized declarative capsules.
pub fn validate_and_dry_run_capsule(
    manifest_raw: &str,
    parts: &[(String, String)],
    sample_args: Option<&Value>,
) -> Result<Value, CoreError> {
    let cap: CatalogCapsule = capsule_from_parts(manifest_raw, parts).map_err(|e| {
        CoreError::with_recovery(
            CODE_CAPSULE_INVALID,
            e.message,
            "Ensure manifest.json has id/name/version/parts and all parts are valid JSON.",
            None,
        )
    })?;

    let tools_arr = cap.spec.tools.as_array().cloned().unwrap_or_default();
    let write_tool = tools_arr
        .iter()
        .find(|t| t.get("handler").and_then(|v| v.as_str()) == Some("capsule.propose_doc"));
    let Some(tool_spec) = write_tool else {
        return Err(CoreError::with_recovery(
            CODE_CAPSULE_INVALID,
            format!(
                "capsule '{}' must declare at least one tool with handler 'capsule.propose_doc'",
                cap.spec.id
            ),
            "Add a tool in tools.json with \"handler\": \"capsule.propose_doc\" and matching docType.",
            None,
        ));
    };

    let conn = DbConn::open_in_memory()?;
    bootstrap_database(&conn)?;
    let book_id = "sandbox-verify";
    let now = "2026-11-21T12:00:00Z";
    create_book_with_defaults(&conn, book_id, "Sandbox", "CA", "ON", "CAD", true, 100_000, now)?;
    install_or_update_module(
        &conn,
        book_id,
        &cap.spec,
        Some(cap.raw_content.as_bytes()),
        "sandbox",
        now,
        false,
    )?;

    let mut args_obj = sample_args
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    args_obj
        .entry("idempotency_key".to_string())
        .or_insert_with(|| json!("sandbox-check-1"));

    let owner = CallerOrigin::InAppOwner {
        actor_id: "sandbox".into(),
    };
    let ctx = ToolContext {
        caller: owner.clone(),
        now_iso: now.into(),
        device_id: "sandbox".into(),
        catalog: vec![cap.clone()],
    };

    let staged = call_declarative_capsule_tool(
        &conn,
        book_id,
        &cap.spec.id,
        tool_spec,
        &Value::Object(args_obj),
        &ctx,
    )
    .map_err(|e| {
        CoreError::with_recovery(
            CODE_CAPSULE_INVALID,
            format!("sandbox tool call failed: {}", e.message),
            e.recovery_hint.unwrap_or_else(|| {
                "Adjust schema.json fields/formulas or sampleArgs so total_cents > 0.".into()
            }),
            None,
        )
    })?;

    let prop_id = staged
        .get("proposalId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| CoreError::new(CODE_CAPSULE_INVALID, "sandbox proposal did not produce proposalId"))?;

    let resolved = resolve_proposal(
        &conn,
        book_id,
        prop_id,
        &owner,
        ProposalDecision::Approve {
            override_payload: None,
        },
        "sandbox",
        now,
    )
    .map_err(|e| {
        CoreError::with_recovery(
            CODE_CAPSULE_INVALID,
            format!("sandbox proposal approval failed: {}", e.message),
            e.recovery_hint
                .unwrap_or_else(|| "Ensure posting debits equal credits in integer cents.".into()),
            None,
        )
    })?;

    let doc_id = staged
        .pointer("/details/docId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let doc_after = get_module_doc(&conn, book_id, doc_id)?.ok_or_else(|| {
        CoreError::new(CODE_CAPSULE_INVALID, "sandbox document missing after approval")
    })?;

    let final_doc = if doc_after.status == "draft" {
        transition_module_doc_status(&conn, book_id, doc_id, "issued", None, "sandbox", now, false)
            .map_err(|e| {
                CoreError::with_recovery(
                    CODE_CAPSULE_INVALID,
                    format!("sandbox issue & posting failed: {}", e.message),
                    "Verify posting.<docType>.issue debit[] sum equals credit[] sum for all sample inputs.",
                    None,
                )
            })?
    } else {
        doc_after
    };

    // Gate 5: Verify ledger invariants (double-entry balance == 0 drift) & immutability lock
    let inv = verify_and_repair_book_invariants(&conn, book_id, false)?;
    if inv.unbalanced_transactions > 0 {
        return Err(CoreError::with_recovery(
            CODE_CAPSULE_INVALID,
            "capsule posting produced unbalanced journal entries",
            "Ensure sum(debit) == sum(credit) in schema.json posting rules.",
            None,
        ));
    }
    if !final_doc.is_locked {
        return Err(CoreError::new(
            CODE_CAPSULE_INVALID,
            "issued document must engage ISSUED_DOCUMENT_LOCKED",
        ));
    }

    // Gate 6: Disabling the capsule preserves historical ledger balances 100% intact
    let before_disable = snapshot_account_balances(&conn, book_id)?;
    set_module_enabled(&conn, book_id, &cap.spec.id, false, "sandbox", now, false)?;
    let after_disable = snapshot_account_balances(&conn, book_id)?;
    if before_disable != after_disable {
        return Err(CoreError::new(
            CODE_CAPSULE_INVALID,
            "disabling capsule mutated ledger balances",
        ));
    }

    let parts_json: Vec<Value> = parts
        .iter()
        .map(|(n, r)| json!({ "name": n, "raw": r }))
        .collect();

    Ok(json!({
        "valid": true,
        "moduleId": cap.spec.id,
        "name": cap.spec.name,
        "summary": cap.summary,
        "contentSha256": cap.spec.content_sha256,
        "capsule": {
            "manifest": manifest_raw,
            "parts": parts_json,
        },
        "samplePreview": {
            "card": staged.get("card"),
            "docNumber": final_doc.doc_number,
            "status": final_doc.status,
            "isLocked": final_doc.is_locked,
            "postedTransactionId": final_doc.posted_transaction_id,
            "resolution": resolved,
        },
        "gatesPassed": [
            "schema_and_sha256",
            "proposal_dry_run",
            "owner_approval",
            "double_entry_posting_balanced",
            "issued_document_locked",
            "disable_preserves_gl_balances"
        ]
    }))
}
