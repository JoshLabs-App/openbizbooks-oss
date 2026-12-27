//! 用途：AI 提案 Savepoint 原生 dry_run 沙盒推演、科目余额变化表构建与老板批准后的确定性入账执行器。

use crate::ai_proposals::ActionExecOutput;
use crate::errors::CoreError;
use crate::jm_catalog::resolve_payment_account_meta;
use crate::ledger_db::{
    build_expense_journal_with_tax, build_income_journal_with_tax, post_journal_entry,
    snapshot_account_balances, JournalEntryInput,
};
use crate::module_docs::{
    get_module_doc, record_bill_payment, record_module_doc_payment, transition_module_doc_status,
    upsert_module_doc, UpsertModuleDocInput,
};
use crate::module_registry::{
    install_or_update_module, module_oplog_entity_id, set_module_enabled, uninstall_module,
    ModuleCapsuleSpec,
};
use crate::sqlite::DbConn;
use serde_json::{json, Value};

#[allow(clippy::too_many_arguments)]
pub(crate) fn simulate_action_in_savepoint(
    conn: &DbConn,
    book_id: &str,
    proposal_id: &str,
    action_kind: &str,
    module_id: &str,
    payload: &Value,
    actor: &str,
    source_ref: &str,
    reasoning: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    conn.in_savepoint("obb_proposal_dry_run", false, |db| {
        let before = snapshot_account_balances(db, book_id)?;
        let exec_out = execute_proposal_action(
            db,
            book_id,
            proposal_id,
            action_kind,
            module_id,
            payload,
            actor,
            source_ref,
            reasoning,
            "dry_run",
            now_iso,
            false,
        )?;
        let after = snapshot_account_balances(db, book_id)?;
        Ok(build_balance_diff(&before, &after, &exec_out.summary))
    })
}

pub(crate) fn build_balance_diff(
    before: &std::collections::HashMap<String, (String, String, i64)>,
    after: &std::collections::HashMap<String, (String, String, i64)>,
    action_summary: &Value,
) -> Value {
    let mut account_diffs = Vec::new();
    for (id, (code, name, after_bal)) in after {
        let before_bal = before.get(id).map(|v| v.2).unwrap_or(0);
        if *after_bal != before_bal {
            account_diffs.push(json!({
                "accountId": id,
                "code": code,
                "name": name,
                "beforeCents": before_bal,
                "afterCents": after_bal,
                "deltaCents": after_bal - before_bal
            }));
        }
    }
    account_diffs.sort_by(|a, b| {
        a.get("code")
            .and_then(|v| v.as_str())
            .cmp(&b.get("code").and_then(|v| v.as_str()))
    });
    json!({
        "accountBalanceDiffs": account_diffs,
        "action": action_summary
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_proposal_action(
    db: &DbConn,
    book_id: &str,
    proposal_id: &str,
    action_kind: &str,
    module_id: &str,
    payload: &Value,
    actor: &str,
    source_ref: &str,
    reasoning: &str,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<ActionExecOutput, CoreError> {
    let mut provenance = json!({
        "actor": actor,
        "sourceRef": source_ref,
        "reasoning": reasoning,
        "proposalId": proposal_id
    });
    if let Some(pid) = payload
        .get("projectId")
        .or_else(|| payload.get("project_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(obj) = provenance.as_object_mut() {
            obj.insert("projectId".to_string(), json!(pid));
        }
    }
    if let Some(cat) = payload
        .get("costCategory")
        .or_else(|| payload.get("cost_category"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(obj) = provenance.as_object_mut() {
            obj.insert("costCategory".to_string(), json!(cat));
        }
    }
    for (out_key, alt_key) in [
        ("costInvoiceId", "cost_invoice_id"),
        ("contractId", "contract_id"),
        ("bookKind", "book_kind"),
        ("loanId", "loan_id"),
        ("creditNoteInvoiceId", "credit_note_invoice_id"),
        ("fxCurrency", "fx_currency"),
    ] {
        if let Some(val) = payload
            .get(out_key)
            .or_else(|| payload.get(alt_key))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(obj) = provenance.as_object_mut() {
                obj.insert(out_key.to_string(), json!(val));
            }
        }
    }
    // P2-4 数值型 provenance（贷款本金拆分 / credit note 金额 / 汇率）原样带入分录
    for key in ["loanPrincipalCents", "loanInterestCents", "creditNoteCents", "fxRate"] {
        if let Some(v) = payload.get(key).filter(|v| v.is_number()) {
            if let Some(obj) = provenance.as_object_mut() { obj.insert(key.to_string(), v.clone()); }
        }
    }
    if let Some(v) = payload.get("fxOriginalLines").filter(|v| v.is_array()) {
        if let Some(obj) = provenance.as_object_mut() { obj.insert("fxOriginalLines".to_string(), v.clone()); }
    }
    let provenance_json = provenance.to_string();

    match action_kind {
        "post_journal" => {
            let je = if payload.get("lines").is_some() {
                let mut raw: JournalEntryInput = serde_json::from_value(payload.clone())
                    .map_err(|e| CoreError::invalid_input(format!("invalid journal payload: {e}")))?;
                if raw.id.trim().is_empty() {
                    raw.id = format!("tx:prop:{proposal_id}");
                }
                raw.book_id = book_id.to_string();
                raw.source_proposal_id = Some(proposal_id.to_string());
                raw.provenance_json = provenance_json;
                raw
            } else {
                let entry_kind = payload
                    .get("entryKind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("expense");
                let tx_id = payload
                    .get("txId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("tx:prop:{proposal_id}"));
                let date = payload
                    .get("date")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| CoreError::invalid_input("journal payload requires date"))?;
                let amount_cents = payload
                    .get("amountCents")
                    .and_then(|v| v.as_i64())
                    .ok_or_else(|| CoreError::invalid_input("journal payload requires amountCents"))?;
                let amount_is_gross = payload
                    .get("amountIsGross")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let tax_rate = payload.get("taxRate").and_then(|v| v.as_f64());
                let explicit_tax_cents = payload.get("explicitTaxCents").and_then(|v| v.as_i64());
                let contact_id = payload
                    .get("contactId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from);
                let memo = payload
                    .get("memo")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let drive_file_id = payload
                    .get("driveFileId")
                    .and_then(|v| v.as_str())
                    .map(String::from);

                if entry_kind == "income" {
                    let rev_acc = payload
                        .get("revenueAccount")
                        .and_then(|v| v.as_str())
                        .unwrap_or("4000");
                    let dep_raw = payload
                        .get("depositAccount")
                        .or_else(|| payload.get("paymentAccount"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("1000");
                    let dep_acc =
                        resolve_payment_account_meta(db, book_id, dep_raw, device_id, now_iso, record_oplog)?.code;
                    build_income_journal_with_tax(
                        db,
                        &tx_id,
                        book_id,
                        date,
                        amount_cents,
                        amount_is_gross,
                        tax_rate,
                        explicit_tax_cents,
                        rev_acc,
                        &dep_acc,
                        contact_id,
                        memo,
                        drive_file_id,
                        Some(proposal_id.to_string()),
                        provenance_json,
                    )?
                } else {
                    let exp_acc = payload
                        .get("expenseAccount")
                        .and_then(|v| v.as_str())
                        .unwrap_or("9270");
                    let pay_raw = payload
                        .get("paymentAccount")
                        .and_then(|v| v.as_str())
                        .unwrap_or("1000");
                    let pay_acc =
                        resolve_payment_account_meta(db, book_id, pay_raw, device_id, now_iso, record_oplog)?.code;
                    build_expense_journal_with_tax(
                        db,
                        &tx_id,
                        book_id,
                        date,
                        amount_cents,
                        amount_is_gross,
                        tax_rate,
                        explicit_tax_cents,
                        exp_acc,
                        &pay_acc,
                        contact_id,
                        memo,
                        drive_file_id,
                        Some(proposal_id.to_string()),
                        provenance_json,
                    )?
                }
            };
            let posted = post_journal_entry(db, &je, device_id, now_iso, record_oplog)?;
            // P2-4 credit note 批准后冲减发票未付余额（不是现金收款，paid_cents 在这里表示已核销）
            if let (Some(inv_id), Some(credit)) = (
                payload.get("creditNoteInvoiceId").and_then(|v| v.as_str()),
                payload.get("creditNoteCents").and_then(|v| v.as_i64()).filter(|c| *c > 0),
            ) {
                if let Some(inv) = get_module_doc(db, book_id, inv_id)? {
                    let new_paid = (inv.paid_cents + credit).min(inv.total_cents);
                    let status = if new_paid >= inv.total_cents { "paid" } else if new_paid > 0 { "partial" } else { inv.status.as_str() };
                    db.execute("UPDATE jm_core_context SET status_transition_open = 1 WHERE id = 1", &[])?;
                    let upd = db.execute(
                        "UPDATE jm_module_docs SET paid_cents = ?, status = ?, updated_at = ? WHERE id = ? AND book_id = ?",
                        &[new_paid.into(), status.into(), now_iso.into(), inv_id.into(), book_id.into()],
                    );
                    let _ = db.execute("UPDATE jm_core_context SET status_transition_open = 0 WHERE id = 1", &[]);
                    upd?;
                    if record_oplog {
                        crate::oplog_sync::record_entity_mutation(db, book_id, "module_doc", inv_id, "upsert", device_id, now_iso)?;
                    }
                }
            }
            Ok(ActionExecOutput {
                entity_type: "transaction".to_string(),
                entity_id: posted.id.clone(),
                op_id: posted.op_id.clone(),
                summary: serde_json::to_value(posted).unwrap_or_else(|_| json!({})),
            })
        }
        "upsert_module_doc" => {
            let mut input: UpsertModuleDocInput = serde_json::from_value(payload.clone())
                .map_err(|e| CoreError::invalid_input(format!("invalid module_doc payload: {e}")))?;
            input.book_id = book_id.to_string();
            if input.module_id.trim().is_empty() {
                input.module_id = module_id.to_string();
            }
            let mut view = upsert_module_doc(db, &input, device_id, now_iso, record_oplog)?;
            // Write back `convertedInvoiceIds` onto the source contract when an invoice is created from it
            if view.doc_type == "invoice" {
                if let Some(cid) = view.payload.get("contractId").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    if let Some(mut ctr_doc) = get_module_doc(db, book_id, cid)? {
                        let mut ids: Vec<String> = ctr_doc
                            .payload
                            .get("convertedInvoiceIds")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                            .unwrap_or_default();
                        if !ids.contains(&view.id) {
                            ids.push(view.id.clone());
                            if let Some(obj) = ctr_doc.payload.as_object_mut() {
                                obj.insert("convertedInvoiceIds".to_string(), json!(ids));
                            }
                            db.execute(
                                "UPDATE jm_module_docs SET payload_json = ?, updated_at = ? WHERE id = ? AND book_id = ?",
                                &[
                                    ctr_doc.payload.to_string().into(),
                                    now_iso.into(),
                                    ctr_doc.id.as_str().into(),
                                    book_id.into(),
                                ],
                            )?;
                            if record_oplog {
                                crate::oplog_sync::record_entity_mutation(
                                    db, book_id, "module_doc", &ctr_doc.id, "upsert", device_id, now_iso,
                                )?;
                            }
                        }
                    }
                }
            }
            // One-card flows (e.g. a mileage trip): issue + post atomically on the same approval,
            // inside the same transaction / dry-run savepoint as the upsert.
            if payload
                .get("issueOnApprove")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                view = transition_module_doc_status(
                    db,
                    book_id,
                    &view.id,
                    "issued",
                    None,
                    device_id,
                    now_iso,
                    record_oplog,
                )?;
            }
            let op_id = latest_op_for_entity(db, book_id, "module_doc", &view.id)?;
            Ok(ActionExecOutput {
                entity_type: "module_doc".to_string(),
                entity_id: view.id.clone(),
                op_id,
                summary: serde_json::to_value(view).unwrap_or_else(|_| json!({})),
            })
        }
        "transition_module_doc" => {
            let doc_id = payload
                .get("docId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| CoreError::invalid_input("transition payload requires docId"))?;
            let target_status = payload
                .get("targetStatus")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    CoreError::invalid_input("transition payload requires targetStatus")
                })?;
            let explicit_posting: Option<JournalEntryInput> = match payload.get("posting") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone()).map_err(|e| {
                        CoreError::invalid_input(format!("invalid posting override: {e}"))
                    })?,
                ),
                _ => None,
            };
            let view = transition_module_doc_status(
                db,
                book_id,
                doc_id,
                target_status,
                explicit_posting,
                device_id,
                now_iso,
                record_oplog,
            )?;
            let op_id = latest_op_for_entity(db, book_id, "module_doc", &view.id)?;
            Ok(ActionExecOutput {
                entity_type: "module_doc".to_string(),
                entity_id: view.id.clone(),
                op_id,
                summary: serde_json::to_value(view).unwrap_or_else(|_| json!({})),
            })
        }
        "record_doc_payment" => {
            let doc_id = payload
                .get("docId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| CoreError::invalid_input("payment payload requires docId"))?;
            let payment_cents = payload
                .get("paymentCents")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| CoreError::invalid_input("payment payload requires paymentCents"))?;
            let dep_raw = payload
                .get("depositAccount")
                .and_then(|v| v.as_str())
                .unwrap_or("1000");
            let deposit_acc =
                resolve_payment_account_meta(db, book_id, dep_raw, device_id, now_iso, record_oplog)?.code;
            let ar_acc = payload
                .get("arAccount")
                .and_then(|v| v.as_str())
                .unwrap_or("1100");
            let payment_date = payload
                .get("paymentDate")
                .and_then(|v| v.as_str())
                .unwrap_or(&now_iso[..10.min(now_iso.len())]);
            let payment_tx_id = payload
                .get("paymentTxId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("tx:pay:{proposal_id}:{doc_id}"));
            let is_bill = payload.get("docType").and_then(|v| v.as_str()) == Some("bill")
                || get_module_doc(db, book_id, doc_id)?
                    .map(|d| d.doc_type == "bill")
                    .unwrap_or(false);
            let (doc_view, tx_id) = if is_bill {
                let pay_raw = payload
                    .get("paymentAccount")
                    .and_then(|v| v.as_str())
                    .unwrap_or("1000");
                let pay_acc =
                    resolve_payment_account_meta(db, book_id, pay_raw, device_id, now_iso, record_oplog)?.code;
                let drive_file_id = payload
                    .get("driveFileId")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                record_bill_payment(
                    db,
                    book_id,
                    doc_id,
                    &payment_tx_id,
                    payment_cents,
                    &pay_acc,
                    payment_date,
                    drive_file_id,
                    Some(proposal_id.to_string()),
                    device_id,
                    now_iso,
                    record_oplog,
                )?
            } else {
                record_module_doc_payment(
                    db,
                    book_id,
                    doc_id,
                    &payment_tx_id,
                    payment_cents,
                    &deposit_acc,
                    ar_acc,
                    payment_date,
                    Some(proposal_id.to_string()),
                    device_id,
                    now_iso,
                    record_oplog,
                )?
            };
            let op_id = latest_op_for_entity(db, book_id, "module_doc", &doc_view.id)?;
            Ok(ActionExecOutput {
                entity_type: "module_doc".to_string(),
                entity_id: doc_view.id.clone(),
                op_id,
                summary: json!({
                    "paymentTransactionId": tx_id,
                    "document": doc_view
                }),
            })
        }
        "toggle_module" => {
            if payload.get("kind").and_then(|v| v.as_str()) == Some(crate::tools::setting_gate::SETTING_KIND) {
                let summary = crate::tools::setting_gate::apply_confirmed(db, book_id, payload, device_id, now_iso)?;
                let tool = payload.get("tool").and_then(|v| v.as_str()).unwrap_or("setting").to_string();
                return Ok(ActionExecOutput { entity_type: "workspace_setting".to_string(), entity_id: tool, op_id: None, summary });
            }
            if payload.get("kind").and_then(|v| v.as_str()) == Some(crate::tools::correct::OWNER_ACTION_KIND) {
                let (entity_type, entity_id, summary) = if payload.get("tool").and_then(|v| v.as_str()) == Some("propose_plan") {
                    crate::tools::plan::apply_confirmed(db, book_id, payload, device_id, now_iso)?
                } else {
                    crate::tools::correct::apply_confirmed(db, book_id, payload, device_id, now_iso)?
                };
                let op_id = if entity_type == "transaction" { latest_op_for_entity(db, book_id, "transaction", &entity_id)? } else { None };
                return Ok(ActionExecOutput { entity_type, entity_id, op_id, summary });
            }
            if let Some(cap_val) = payload.get("capsule") {
                let spec: ModuleCapsuleSpec = serde_json::from_value(cap_val.clone())
                    .map_err(|e| CoreError::invalid_input(format!("invalid capsule spec: {e}")))?;
                let raw_bytes = payload
                    .get("rawContent")
                    .and_then(|v| v.as_str())
                    .map(str::as_bytes);
                let rec = install_or_update_module(
                    db,
                    book_id,
                    &spec,
                    raw_bytes,
                    device_id,
                    now_iso,
                    record_oplog,
                )?;
                let eid = module_oplog_entity_id(book_id, &rec.module_id);
                let op_id = latest_op_for_entity(db, book_id, "module_registry", &eid)?;
                return Ok(ActionExecOutput {
                    entity_type: "module_registry".to_string(),
                    entity_id: eid,
                    op_id,
                    summary: serde_json::to_value(rec).unwrap_or_else(|_| json!({})),
                });
            }
            let target_mid = payload
                .get("moduleId")
                .and_then(|v| v.as_str())
                .unwrap_or(module_id);
            let op = payload
                .get("operation")
                .and_then(|v| v.as_str())
                .unwrap_or("toggle");
            let eid = module_oplog_entity_id(book_id, target_mid);
            if op == "uninstall" {
                uninstall_module(db, book_id, target_mid, device_id, now_iso, record_oplog)?;
                let op_id = latest_op_for_entity(db, book_id, "module_registry", &eid)?;
                Ok(ActionExecOutput {
                    entity_type: "module_registry".to_string(),
                    entity_id: eid,
                    op_id,
                    summary: json!({ "moduleId": target_mid, "uninstalled": true }),
                })
            } else {
                let enabled = payload
                    .get("enabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let rec = set_module_enabled(
                    db,
                    book_id,
                    target_mid,
                    enabled,
                    device_id,
                    now_iso,
                    record_oplog,
                )?;
                let op_id = latest_op_for_entity(db, book_id, "module_registry", &eid)?;
                Ok(ActionExecOutput {
                    entity_type: "module_registry".to_string(),
                    entity_id: eid,
                    op_id,
                    summary: serde_json::to_value(rec).unwrap_or_else(|_| json!({})),
                })
            }
        }
        other => Err(CoreError::invalid_input(format!(
            "unsupported proposal action_kind '{other}'"
        ))),
    }
}

fn latest_op_for_entity(
    db: &DbConn,
    book_id: &str,
    entity_type: &str,
    entity_id: &str,
) -> Result<Option<String>, CoreError> {
    db.query_string(
        r#"SELECT op_id FROM jm_oplog
           WHERE book_id = ? AND entity_type = ? AND entity_id = ?
           ORDER BY rowid DESC LIMIT 1"#,
        &[book_id.into(), entity_type.into(), entity_id.into()],
    )
}
