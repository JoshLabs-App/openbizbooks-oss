//! 用途：微内核有状态 JSON RPC 业务处理器（账本、复式分录、查重合并、模块单据、胶囊注册表、提案与同步）。

use crate::ai_proposals::{
    list_proposals, resolve_proposal, stage_ai_proposal, CallerOrigin, ProposalDecision,
    StageProposalRequest,
};
use crate::cfo_probes::evaluate_cfo_probes_localized;
use crate::drive_files::{
    lookup_google_drive_file_id, plan_google_drive_sync, record_google_drive_file_id,
};
use crate::errors::CoreError;
use crate::ledger_db::{
    create_book_with_defaults, match_merchant_rule, post_journal_entry, upsert_merchant_rule,
    verify_and_repair_book_invariants, void_journal_entry, JournalEntryInput,
};
use crate::module_docs::{
    delete_draft_module_doc, get_module_doc, list_module_docs, mark_pay_run_paid_existing, record_module_doc_payment,
    transition_module_doc_status, upsert_module_doc, UpsertModuleDocInput,
};
use crate::module_registry::{
    enabled_module_tools, install_or_update_module, list_modules, set_module_enabled,
    uninstall_module, ModuleCapsuleSpec,
};
use crate::oplog_sync::{
    apply_pulled_sync_batch, export_book_snapshot, get_last_pulled_seq, mark_ops_pushed,
    pending_push_ops, record_entity_mutation, BookSnapshot, OpEnvelope,
};
use crate::rpc::{req_i64, req_str, with_bootstrapped};
use serde_json::{json, Value};

pub(crate) fn handle_stateful_rpc(
    method: &str,
    db_path: Option<&str>,
    p: &Value,
) -> Result<Value, CoreError> {
    match method {
        // -------------------------------------------------------------------
        // Stateful Microkernel Ledger, Merchant Rules & Invariants
        // -------------------------------------------------------------------
        "db.bootstrap" => with_bootstrapped(db_path, |_conn| Ok(json!({ "bootstrapped": true }))),

        "book.create" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let name = req_str(p, "name")?;
            let country = p.get("country").and_then(|v| v.as_str()).unwrap_or("CA");
            let region = p.get("region").and_then(|v| v.as_str()).unwrap_or("ON");
            let currency = p.get("currency").and_then(|v| v.as_str()).unwrap_or("CAD");
            let tax_reg = p
                .get("taxRegistered")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let opening = p
                .get("openingBankCents")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            create_book_with_defaults(
                conn,
                book_id,
                name,
                country,
                region,
                currency,
                tax_reg,
                opening,
                now,
            )
        }),

        "ledger.postJournal" => with_bootstrapped(db_path, |conn| {
            let input: JournalEntryInput = serde_json::from_value(p.get("entry").cloned().unwrap_or_else(|| p.clone()))
                .map_err(|e| CoreError::invalid_input(format!("invalid JournalEntryInput: {e}")))?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let view = conn.in_transaction(|db| post_journal_entry(db, &input, device_id, now, true))?;
            Ok(serde_json::to_value(view).unwrap())
        }),

        "ledger.amendStandaloneJournal" => with_bootstrapped(db_path, |conn| {
            crate::ledger_amend::amend_standalone_journal_rpc(conn, p)
        }),

        "ledger.voidJournal" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let tx_id = req_str(p, "txId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            if p.get("standaloneOnly").and_then(|v| v.as_bool()) == Some(true) {
                return crate::duplicate_expenses::void_standalone_transaction(
                    conn, book_id, tx_id, device_id, now,
                );
            }
            conn.in_transaction(|db| void_journal_entry(db, book_id, tx_id, device_id, now, true))?;
            Ok(json!({ "voided": true, "txId": tx_id }))
        }),

        "ledger.restoreTransactions" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let tx_ids: Vec<String> = p
                .get("txIds")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            crate::duplicate_expenses::restore_voided_transactions(
                conn, book_id, &tx_ids, device_id, now,
            )
        }),

        "ledger.inspectDuplicates" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let date = req_str(p, "date")?;
            let total_cents = req_i64(p, "totalCents")?;
            crate::duplicate_expenses::inspect_duplicate_group(conn, book_id, date, total_cents)
        }),

        "ledger.mergeDuplicates" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let date = req_str(p, "date")?;
            let total_cents = req_i64(p, "totalCents")?;
            let keep_ids: Option<Vec<String>> = p
                .get("keepTxIds")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect());
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            crate::duplicate_expenses::merge_duplicate_group(
                conn,
                book_id,
                date,
                total_cents,
                keep_ids.as_deref(),
                dry_run,
                device_id,
                now,
            )
        }),

        "ledger.dismissDuplicateGroup" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let date = req_str(p, "date")?;
            let total_cents = req_i64(p, "totalCents")?;
            let undo = p.get("undo").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            crate::duplicate_expenses::dismiss_duplicate_group(
                conn, book_id, date, total_cents, undo, device_id, now,
            )
        }),

        "backup.bookSlice" => with_bootstrapped(db_path, |conn| crate::backup_slice::book_slice_json(conn, req_str(p, "bookId")?)),

        "backup.scope" => with_bootstrapped(db_path, crate::backup_slice::scope_json),

        "book.delete" => with_bootstrapped(db_path, |conn| {
            crate::book_lifecycle::delete_book(conn, req_str(p, "bookId")?)
        }),

        "backup.restoreBook" => with_bootstrapped(db_path, |conn| {
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::book_lifecycle::restore_book(
                conn,
                req_str(p, "bookId")?,
                req_str(p, "bytesBase64")?,
                p.get("headSeq").and_then(|v| v.as_i64()).unwrap_or(0),
                now,
            )
        }),

        "book.get" => with_bootstrapped(db_path, |conn| crate::book_admin::get_book(conn, req_str(p, "bookId")?)),

        "book.setAside" => with_bootstrapped(db_path, |conn| {
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::book_aside::set_book_aside(
                conn,
                req_str(p, "bookId")?,
                req_str(p, "newBookId")?,
                req_str(p, "newName")?,
                device_id,
                now,
                p.get("localOnly").and_then(|v| v.as_bool()).unwrap_or(false),
            )
        }),

        "book.update" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::book_admin::update_book(conn, book_id, p.get("changes").unwrap_or(p), device_id, now)
        }),

        "contact.list" => with_bootstrapped(db_path, |conn| {
            crate::book_admin::list_contacts(conn, req_str(p, "bookId")?, p.get("text").and_then(|v| v.as_str()), p.get("role").and_then(|v| v.as_str()))
        }),

        "contact.upsert" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::book_admin::upsert_contact(conn, book_id, p.get("contact").unwrap_or(p), device_id, now)
        }),

        "ledger.accountBalances" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            // kind / normal side / archived come from the kernel so forms never guess an
            // account's type from its code (imported JoshMoney categories use 4101+/6001+).
            let rows = conn.query_json_rows(
                r#"SELECT a.id, a.code, a.name, a.kind, a.sub_kind, a.normal_side, a.report_line,
                          a.deductible, a.itc_eligible, a.meals_percent, a.is_system, a.archived, a.balance_cents,
                          (SELECT COUNT(*) FROM transaction_lines tl WHERE tl.account_id = a.id) AS usage_count
                   FROM accounts a WHERE a.book_id = ? ORDER BY a.code ASC"#,
                &[book_id.into()],
            )?;
            let list: Vec<Value> = rows
                .into_iter()
                .map(|r| {
                    let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
                    json!({
                        "accountId": s("id"),
                        "code": s("code"),
                        "name": s("name"),
                        "kind": s("kind"),
                        "subKind": s("sub_kind"),
                        "normalSide": s("normal_side"),
                        "reportLine": s("report_line"),
                        "deductible": r.get("deductible").and_then(|v| v.as_i64()).unwrap_or(1) != 0,
                        "itcEligible": r.get("itc_eligible").and_then(|v| v.as_i64()).unwrap_or(1) != 0,
                        "mealsPercent": r.get("meals_percent").and_then(|v| v.as_i64()).unwrap_or(100),
                        "isSystem": r.get("is_system").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
                        "archived": r.get("archived").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
                        "balanceCents": r.get("balance_cents").and_then(|v| v.as_i64()).unwrap_or(0),
                        "usageCount": r.get("usage_count").and_then(|v| v.as_i64()).unwrap_or(0)
                    })
                })
                .collect();
            Ok(json!({ "accounts": list }))
        }),

        "ledger.ensureCatalog" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let include_cash = p.get("includeCash").and_then(|v| v.as_bool()).unwrap_or(false);
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::jm_catalog::ensure_book_catalog(conn, book_id, include_cash, now)
        }),

        "ledger.upsertAccount" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::jm_catalog::upsert_custom_account(conn, book_id, p, device_id, now)
        }),

        "ledger.verifyInvariants" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let repair = p.get("repair").and_then(|v| v.as_bool()).unwrap_or(true);
            let rep =
                conn.in_transaction(|db| verify_and_repair_book_invariants(db, book_id, repair))?;
            Ok(serde_json::to_value(rep).unwrap())
        }),

        "merchant.upsertRule" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let pattern = req_str(p, "merchantPattern")?;
            let exp_acc = req_str(p, "expenseAccount")?;
            let pay_acc = p.get("paymentAccount").and_then(|v| v.as_str());
            let tax_code = p
                .get("defaultTaxCode")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let verified = p.get("verified").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let rule = conn.in_transaction(|db| {
                upsert_merchant_rule(
                    db, book_id, pattern, exp_acc, pay_acc, tax_code, verified, device_id, now,
                )
            })?;
            Ok(serde_json::to_value(rule).unwrap())
        }),

        "merchant.deleteRule" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let pattern = req_str(p, "merchantPattern")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let deleted = conn.in_transaction(|db| crate::ledger_db::delete_merchant_rule(db, book_id, pattern, device_id, now))?;
            Ok(json!({ "deleted": deleted }))
        }),

        "merchant.matchRule" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let query = req_str(p, "merchant")?;
            let found = match_merchant_rule(conn, book_id, query)?;
            Ok(json!({ "rule": found }))
        }),

        // -------------------------------------------------------------------
        // Generic Module Documents (`jm_module_docs`) & Immutability Locks
        // -------------------------------------------------------------------
        "moduleDoc.upsert" => with_bootstrapped(db_path, |conn| {
            let input: UpsertModuleDocInput =
                serde_json::from_value(p.get("doc").cloned().unwrap_or_else(|| p.clone()))
                    .map_err(|e| CoreError::invalid_input(format!("invalid module doc: {e}")))?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let view = conn.in_transaction(|db| upsert_module_doc(db, &input, device_id, now, true))?;
            Ok(serde_json::to_value(view).unwrap())
        }),

        "moduleDoc.get" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let doc_id = req_str(p, "docId")?;
            let view = get_module_doc(conn, book_id, doc_id)?;
            Ok(json!({ "doc": view }))
        }),

        "moduleDoc.list" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let module_id = p.get("moduleId").and_then(|v| v.as_str());
            let status = p.get("status").and_then(|v| v.as_str());
            let docs = list_module_docs(conn, book_id, module_id, status)?;
            Ok(json!({ "docs": docs }))
        }),

        "moduleDoc.deleteDraft" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let doc_id = req_str(p, "docId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            conn.in_transaction(|db| delete_draft_module_doc(db, book_id, doc_id, device_id, now, true))?;
            Ok(json!({ "deleted": true, "docId": doc_id }))
        }),

        "moduleDoc.transitionStatus" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let doc_id = req_str(p, "docId")?;
            let target = req_str(p, "targetStatus")?;
            let posting: Option<JournalEntryInput> = match p.get("posting") {
                Some(v) if !v.is_null() => Some(serde_json::from_value(v.clone()).map_err(|e| {
                    CoreError::invalid_input(format!("invalid posting payload: {e}"))
                })?),
                _ => None,
            };
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let view = conn.in_transaction(|db| {
                transition_module_doc_status(
                    db, book_id, doc_id, target, posting, device_id, now, true,
                )
            })?;
            Ok(serde_json::to_value(view).unwrap())
        }),

        "moduleDoc.markPaidExisting" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let doc_id = req_str(p, "docId")?;
            let paid_cents = p.get("paidCents").and_then(|v| v.as_i64());
            let settlement = p.get("settlementTxId").and_then(|v| v.as_str());
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let view = conn.in_transaction(|db| {
                mark_pay_run_paid_existing(db, book_id, doc_id, paid_cents, settlement, device_id, now, true)
            })?;
            Ok(serde_json::to_value(view).unwrap())
        }),

        "moduleDoc.recordPayment" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let doc_id = req_str(p, "docId")?;
            let payment_tx_id = req_str(p, "paymentTxId")?;
            let payment_cents = p
                .get("paymentCents")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| CoreError::invalid_input("missing params.paymentCents"))?;
            let deposit_acc = p
                .get("depositAccount")
                .and_then(|v| v.as_str())
                .unwrap_or("1000");
            let ar_acc = p
                .get("arAccount")
                .and_then(|v| v.as_str())
                .unwrap_or("1100");
            let payment_date = p
                .get("paymentDate")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21");
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let (view, tx_id) = conn.in_transaction(|db| {
                record_module_doc_payment(
                    db,
                    book_id,
                    doc_id,
                    payment_tx_id,
                    payment_cents,
                    deposit_acc,
                    ar_acc,
                    payment_date,
                    None,
                    device_id,
                    now,
                    true,
                )
            })?;
            Ok(json!({ "document": view, "paymentTransactionId": tx_id }))
        }),

        // -------------------------------------------------------------------
        // JoshBox Feature Capsule Registry (`module_registry`)
        // -------------------------------------------------------------------
        "module.install" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let spec: ModuleCapsuleSpec = serde_json::from_value(
                p.get("capsule").cloned().unwrap_or_else(|| p.clone()),
            )
            .map_err(|e| CoreError::invalid_input(format!("invalid ModuleCapsuleSpec: {e}")))?;
            let raw_bytes = p
                .get("rawContent")
                .and_then(|v| v.as_str())
                .map(str::as_bytes);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let rec = conn.in_transaction(|db| {
                install_or_update_module(db, book_id, &spec, raw_bytes, device_id, now, true)
            })?;
            Ok(serde_json::to_value(rec).unwrap())
        }),

        "module.setEnabled" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let module_id = req_str(p, "moduleId")?;
            let enabled = p
                .get("enabled")
                .and_then(|v| v.as_bool())
                .ok_or_else(|| CoreError::invalid_input("missing params.enabled"))?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let rec = conn.in_transaction(|db| {
                set_module_enabled(db, book_id, module_id, enabled, device_id, now, true)
            })?;
            Ok(serde_json::to_value(rec).unwrap())
        }),

        "module.uninstall" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let module_id = req_str(p, "moduleId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            conn.in_transaction(|db| uninstall_module(db, book_id, module_id, device_id, now, true))?;
            Ok(json!({ "uninstalled": true, "moduleId": module_id }))
        }),

        "module.list" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let enabled_only = p
                .get("enabledOnly")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mods = list_modules(conn, book_id, enabled_only)?;
            Ok(json!({ "modules": mods }))
        }),

        "module.enabledTools" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let tools = enabled_module_tools(conn, book_id)?;
            Ok(json!({ "tools": tools }))
        }),

        // -------------------------------------------------------------------
        // Isolated AI Proposal Inbox (`ai_proposals`) & Probes
        // -------------------------------------------------------------------
        "proposal.stage" => with_bootstrapped(db_path, |conn| {
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let req_val = p.get("proposal").cloned().unwrap_or_else(|| p.clone());
            let stage_req: StageProposalRequest = serde_json::from_value(req_val)
                .map_err(|e| CoreError::invalid_input(format!("invalid StageProposalRequest: {e}")))?;
            let outcome = stage_ai_proposal(conn, &stage_req, dry_run, now)?;
            Ok(serde_json::to_value(outcome).unwrap())
        }),

        "proposal.list" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let status = p.get("status").and_then(|v| v.as_str());
            let items = list_proposals(conn, book_id, status)?;
            Ok(json!({ "proposals": items }))
        }),

        "proposal.resolve" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let proposal_id = req_str(p, "proposalId")?;
            // P0-6：生效身份过宿主天花板，参数自报 owner 不能升级外部宿主。
            let caller: CallerOrigin = crate::rpc_gate::effective_tool_caller(p)?;
            let decision_val = p.get("decision").cloned().unwrap_or_else(|| p.clone());
            let decision: ProposalDecision = serde_json::from_value(decision_val)
                .map_err(|e| CoreError::invalid_input(format!("invalid ProposalDecision: {e}")))?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let res = resolve_proposal(conn, book_id, proposal_id, &caller, decision, device_id, now)?;
            Ok(serde_json::to_value(res).unwrap())
        }),

        "probes.evaluate" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let as_of = p
                .get("asOfDate")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21");
            let locale = p.get("locale").and_then(|v| v.as_str());
            let alerts = evaluate_cfo_probes_localized(conn, book_id, as_of, locale)?;
            Ok(json!({ "alerts": alerts }))
        }),

        "drive.plan" => with_bootstrapped(db_path, |conn| {
            let local_name = req_str(p, "localName")?;
            let root_kind = p
                .get("rootKind")
                .and_then(|v| v.as_str())
                .unwrap_or("Receipts");
            let sha256 = p.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
            let folders: Vec<String> = p
                .get("folders")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let desired_name = p
                .get("desiredFileName")
                .and_then(|v| v.as_str())
                .unwrap_or(local_name);
            let plan =
                plan_google_drive_sync(conn, local_name, root_kind, sha256, &folders, desired_name)?;
            Ok(serde_json::to_value(plan).unwrap())
        }),

        "drive.recordFileId" => with_bootstrapped(db_path, |conn| {
            let local_name = req_str(p, "localName")?;
            let root_kind = p
                .get("rootKind")
                .and_then(|v| v.as_str())
                .unwrap_or("Receipts");
            let sha256 = p.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
            let file_id = req_str(p, "driveFileId")?;
            let folder_path = p.get("folderPath").and_then(|v| v.as_str()).unwrap_or("");
            let file_name = p
                .get("fileName")
                .and_then(|v| v.as_str())
                .unwrap_or(local_name);
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            record_google_drive_file_id(
                conn,
                local_name,
                root_kind,
                sha256,
                file_id,
                folder_path,
                file_name,
                now,
            )?;
            Ok(json!({ "recorded": true }))
        }),

        "drive.lookupFileId" => with_bootstrapped(db_path, |conn| {
            let local_name = req_str(p, "localName")?;
            let fid = lookup_google_drive_file_id(conn, local_name)?;
            Ok(json!({ "driveFileId": fid }))
        }),

        "drive.attachTransaction" => with_bootstrapped(db_path, |conn| {
            crate::drive_files::attach_transaction_receipt_rpc(conn, p)
        }),

        // -------------------------------------------------------------------
        // Single-User Multi-Device D1 Sync Protocol Calls
        // -------------------------------------------------------------------
        "sync.recordMutation" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let entity_type = req_str(p, "entityType")?;
            let entity_id = req_str(p, "entityId")?;
            let operation = p
                .get("operation")
                .and_then(|v| v.as_str())
                .unwrap_or("upsert");
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let op = record_entity_mutation(
                conn,
                book_id,
                entity_type,
                entity_id,
                operation,
                device_id,
                now,
            )?;
            Ok(serde_json::to_value(op).unwrap())
        }),

        "sync.preparePush" => with_bootstrapped(db_path, |conn| {
            let book_id = p.get("bookId").and_then(|v| v.as_str());
            let limit = p.get("limit").and_then(|v| v.as_u64()).unwrap_or(200) as usize;
            let ops = pending_push_ops(conn, book_id, limit)?;
            // 「仅在本机」的账本（换账号登录时另存的上一个账号的账）不进同步；界面要列出它们时才带 includeLocalOnly。
            let include_local_only = p.get("includeLocalOnly").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut books = conn.query_json_rows(
                "SELECT id, name, country, currency, updated_at, instr(metadata_json, '\"localOnly\":true') > 0 AS local_only FROM books ORDER BY rowid ASC",
                &[],
            )?;
            if !include_local_only {
                books.retain(|b| b.get("local_only").and_then(|v| v.as_i64()).unwrap_or(0) == 0);
            }
            for b in &mut books {
                let flag = b.get("local_only").and_then(|v| v.as_i64()).unwrap_or(0) != 0;
                b.remove("local_only");
                if include_local_only {
                    b.insert("localOnly".into(), json!(flag));
                }
            }
            let mut cursors = serde_json::Map::new();
            for b in &books {
                if let Some(bid) = b.get("id").and_then(|v| v.as_str()) {
                    let seq = get_last_pulled_seq(conn, bid)?;
                    cursors.insert(bid.to_string(), json!(seq));
                }
            }
            Ok(json!({
                "ops": ops,
                "books": books,
                "cursors": cursors
            }))
        }),

        "sync.markPushed" => with_bootstrapped(db_path, |conn| {
            let acked_arr = p
                .get("acked")
                .and_then(|v| v.as_array())
                .ok_or_else(|| CoreError::invalid_input("missing params.acked array"))?;
            let mut pairs = Vec::with_capacity(acked_arr.len());
            for item in acked_arr {
                if let (Some(op_id), Some(seq)) = (
                    item.get("opId").and_then(|v| v.as_str()),
                    item.get("seq").and_then(|v| v.as_i64()),
                ) {
                    pairs.push((op_id.to_string(), seq));
                }
            }
            let updated = mark_ops_pushed(conn, &pairs)?;
            Ok(json!({ "updated": updated }))
        }),

        "sync.applyPull" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let head_seq = p.get("headSeq").and_then(|v| v.as_i64()).unwrap_or(0);
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let snapshot: Option<BookSnapshot> = match p.get("snapshot") {
                Some(v) if !v.is_null() => Some(serde_json::from_value(v.clone()).map_err(|e| {
                    CoreError::invalid_input(format!("invalid BookSnapshot: {e}"))
                })?),
                _ => None,
            };
            let ops: Vec<OpEnvelope> = match p.get("ops") {
                Some(v) if !v.is_null() => serde_json::from_value(v.clone())
                    .map_err(|e| CoreError::invalid_input(format!("invalid ops array: {e}")))?,
                _ => Vec::new(),
            };
            let applied =
                apply_pulled_sync_batch(conn, book_id, snapshot.as_ref(), &ops, head_seq, now)?;
            Ok(json!({ "applied": applied, "headSeq": head_seq }))
        }),

        "sync.exportSnapshot" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let base_seq = get_last_pulled_seq(conn, book_id)?;
            let snap = export_book_snapshot(conn, book_id, base_seq)?;
            Ok(serde_json::to_value(snap).unwrap())
        }),

        // -------------------------------------------------------------------
        // Semantic AI / MCP tool layer (same guards as the Local MCP binary)
        // -------------------------------------------------------------------
        "tools.list" | "tools.call" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let ctx = rpc_tool_context(p)?;
            if method == "tools.list" {
                let tools = crate::tools::available_tools(conn, book_id, &ctx.caller)?;
                return Ok(json!({ "tools": tools }));
            }
            let name = req_str(p, "name")?;
            let args = p.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let local_date = p.get("localDate").and_then(|v| v.as_str());
            crate::tools::common::with_local_date(local_date, || crate::tools::call_tool(conn, book_id, name, &args, &ctx))
        }),
        other => crate::rpc_ext::handle_extended_rpc(other, db_path, p),
    }
}

/// Builds a tool context from RPC params. Callers default to ExternalMcp (least privilege),
/// and the host identity ceiling applies: an external-bound host can never be upgraded
/// by a self-reported `callerOrigin` param (P0-6).
/// `capsules`: `[{ "manifest": "<raw manifest.json>", "parts": [{ "name": "schema.json", "raw": "..." }] }]`.
pub(crate) fn rpc_tool_context(p: &Value) -> Result<crate::tools::ToolContext, CoreError> {
    let caller: CallerOrigin = crate::rpc_gate::effective_tool_caller(p)?;
    let mut catalog = Vec::new();
    if let Some(arr) = p.get("capsules").and_then(|v| v.as_array()) {
        for c in arr {
            let manifest = c.get("manifest").and_then(|v| v.as_str()).unwrap_or("{}");
            let parts: Vec<(String, String)> = c
                .get("parts")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .map(|x| {
                            (
                                x.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                x.get("raw").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            catalog.push(crate::capsule_loader::capsule_from_parts(manifest, &parts)?);
        }
    }
    Ok(crate::tools::ToolContext {
        caller,
        now_iso: p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z").to_string(),
        device_id: p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local").to_string(),
        catalog,
    })
}
