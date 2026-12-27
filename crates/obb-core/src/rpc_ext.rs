//! 用途：微内核扩展有状态 RPC 处理器（沙盒自造轮子 wheel.*、银行对账、CFO 导出/推演、月末关账与项目地图）。

use crate::bank_import::{preview_bank_csv_import, stage_bank_csv_import, BankCsvImportOptions};
use crate::cfo_probes::{dismiss_audit_alert, list_dismissed_audits, restore_audit_alert};
use crate::custom_tools::{
    delete_custom_tool, list_custom_tools, propose_custom_journal, run_custom_tool,
    save_custom_tool,
};
use crate::errors::CoreError;
use crate::period_close::{
    close_accounting_period, evaluate_month_end_checklist, post_adjusting_entry,
    reopen_accounting_period,
};
use crate::rpc::{req_str, with_bootstrapped};
use crate::rpc_handlers::rpc_tool_context;
use crate::wheel_sandbox::{eval_formula_sheet, run_readonly_sql};
use serde_json::{json, Value};

pub(crate) fn handle_extended_rpc(
    method: &str,
    db_path: Option<&str>,
    p: &Value,
) -> Result<Value, CoreError> {
    match method {
        // -------------------------------------------------------------------
        // Self-Solving Wheel Sandbox & Solidified Custom Tools (`wheel.*`)
        // -------------------------------------------------------------------
        "wheel.readonlySql" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let sql = req_str(p, "sql")?;
            let max_rows = p.get("maxRows").and_then(|v| v.as_u64()).map(|n| n as usize);
            run_readonly_sql(conn, book_id, sql, max_rows)
        }),

        "wheel.evalFormula" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let spec = p.get("spec").unwrap_or(p);
            let overrides = p.get("overrides");
            eval_formula_sheet(conn, book_id, spec, overrides)
        }),

        "wheel.proposeJournal" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let ctx = rpc_tool_context(p)?;
            let args = p.get("arguments").unwrap_or(p);
            propose_custom_journal(conn, book_id, args, &ctx)
        }),

        "wheel.save" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            save_custom_tool(conn, book_id, p, device_id, now)
        }),

        "wheel.list" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let enabled_only = p.get("enabledOnly").and_then(|v| v.as_bool()).unwrap_or(false);
            let tools = list_custom_tools(conn, book_id, enabled_only)?;
            Ok(json!({ "tools": tools }))
        }),

        "wheel.run" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let slug = req_str(p, "slug")?;
            let ctx = rpc_tool_context(p)?;
            let args = p.get("arguments").cloned().unwrap_or_else(|| json!({}));
            run_custom_tool(conn, book_id, slug, &args, &ctx)
        }),

        "wheel.delete" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let slug = req_str(p, "slug")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            delete_custom_tool(conn, book_id, slug, device_id, now)
        }),

        "wheel.previewTable" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let raw_text = p
                .get("rawText")
                .or_else(|| p.get("csvText"))
                .or_else(|| p.get("text"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| CoreError::invalid_input("missing params.rawText"))?;
            let account_ref = p.get("accountRef").and_then(|v| v.as_str());
            let as_of = p.get("asOfDate").and_then(|v| v.as_str());
            let mapping: Option<crate::schema_mapper::ColumnMappingSpec> = match p.get("mapping") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| CoreError::invalid_input(format!("invalid params.mapping: {e}")))?,
                ),
                _ => None,
            };
            let res = crate::schema_mapper::preview_table(
                conn,
                book_id,
                raw_text,
                account_ref,
                mapping.as_ref(),
                as_of,
            )?;
            serde_json::to_value(res)
                .map_err(|e| CoreError::new("INTERNAL_ERROR", format!("serialize previewTable failed: {e}")))
        }),

        "wheel.stageTable" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let raw_text = p
                .get("rawText")
                .or_else(|| p.get("csvText"))
                .or_else(|| p.get("text"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| CoreError::invalid_input("missing params.rawText"))?;
            let account_ref = p.get("accountRef").and_then(|v| v.as_str());
            let save_mapping = p.get("saveMapping").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let mapping: Option<crate::schema_mapper::ColumnMappingSpec> = match p.get("mapping") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| CoreError::invalid_input(format!("invalid params.mapping: {e}")))?,
                ),
                _ => None,
            };
            crate::schema_mapper::stage_table(
                conn,
                book_id,
                raw_text,
                account_ref,
                mapping.as_ref(),
                save_mapping,
                device_id,
                now,
            )
        }),

        // -------------------------------------------------------------------
        // Legacy Upgrade, Client Map, Job Costing, CFO, Bank CSV & Period Lock
        // -------------------------------------------------------------------
        "migrate.upgradeRecurring" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let report = crate::migrate_joshmoney::upgrade_legacy_recurring_records(
                conn, book_id, device_id, now, dry_run,
            )?;
            Ok(serde_json::to_value(report).unwrap_or_default())
        }),

        "migrate.upgradeModules" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let source = p.get("source").filter(|v| !v.is_null());
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let report = crate::migrate_joshmoney::upgrade_legacy_joshmoney_modules(
                conn, book_id, source, device_id, now, dry_run,
            )?;
            Ok(serde_json::to_value(report).unwrap_or_default())
        }),

        "map.contactPins" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let pins = crate::clients_map::load_client_map_pins(conn, book_id)?;
            let (ok_count, miss_count, fail_count) =
                crate::clients_map::count_client_map_pin_statuses(&pins);
            Ok(json!({
                "bookId": book_id,
                "totalWithAddress": pins.len(),
                "pendingGeocodeCount": miss_count,
                "counts": { "ok": ok_count, "miss": miss_count, "fail": fail_count },
                "pins": pins
            }))
        }),

        "map.saveGeocode" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
            let inputs = crate::clients_map::parse_geocode_inputs(p)?;
            let saved = crate::clients_map::save_client_geocode_batch(
                conn, book_id, &inputs, device_id, now, true, dry_run,
            )?;
            Ok(json!({
                "dryRun": dry_run,
                "savedCount": saved.len(),
                "pin": saved.first(),
                "pins": saved
            }))
        }),

        "projects.report" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let project_id = p.get("projectId").and_then(|v| v.as_str());
            let include_void = p.get("includeVoid").and_then(|v| v.as_bool()).unwrap_or(false);
            let sort_by = p.get("sortBy").and_then(|v| v.as_str());
            let report = crate::projects::compute_project_profitability_with_options(
                conn, book_id, project_id, include_void, sort_by,
            )?;
            serde_json::to_value(report)
                .map_err(|e| CoreError::new("INTERNAL_ERROR", format!("serialize projects.report failed: {e}")))
        }),

        "projects.tagTransaction" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let tx_id = p
                .get("txId")
                .or_else(|| p.get("transactionId"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| CoreError::invalid_input("missing params.txId"))?;
            let project_id = req_str(p, "projectId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::projects::tag_transaction_project(conn, book_id, tx_id, project_id, device_id, now)
        }),

        "cfo.cpaExport" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let as_of = p.get("asOfDate").or_else(|| p.get("asOf")).and_then(|v| v.as_str()).unwrap_or("2026-11-21");
            let default_year = as_of.get(0..4).and_then(|s| s.parse::<i32>().ok()).unwrap_or(2026);
            let year = p.get("year").and_then(|v| v.as_i64()).map(|y| y as i32).unwrap_or(default_year);
            let bundle = crate::cfo_export::generate_cpa_export_bundle(conn, book_id, year, as_of)?;
            serde_json::to_value(bundle)
                .map_err(|e| CoreError::new("INTERNAL_ERROR", format!("serialize cpaExport failed: {e}")))
        }),

        "cfo.whatIf" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let as_of = p.get("asOfDate").or_else(|| p.get("asOf")).and_then(|v| v.as_str()).unwrap_or("2026-11-21");
            let req_val = p.get("req").unwrap_or(p);
            crate::cfo_export::run_what_if_scenario(conn, book_id, req_val, as_of)
        }),

        "cfo.safeToSpend" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let as_of = p
                .get("asOfDate")
                .or_else(|| p.get("asOf"))
                .or_else(|| p.get("as_of"))
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21");
            let report = crate::tax_vault::compute_safe_to_spend(conn, book_id, as_of)?;
            serde_json::to_value(report)
                .map_err(|e| CoreError::new("INTERNAL_ERROR", format!("serialize safeToSpend failed: {e}")))
        }),

        "bank.previewCsvImport" => with_bootstrapped(db_path, |conn| {
            let (book_id, account_ref, csv_text, options) = parse_bank_csv_rpc_params(p)?;
            let preview = preview_bank_csv_import(conn, book_id, account_ref, csv_text, &options)?;
            Ok(serde_json::to_value(preview).unwrap())
        }),

        "bank.stageCsvImport" => with_bootstrapped(db_path, |conn| {
            let (book_id, account_ref, csv_text, options) = parse_bank_csv_rpc_params(p)?;
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let result = stage_bank_csv_import(conn, book_id, account_ref, csv_text, &options, dry_run, now)?;
            Ok(serde_json::to_value(result).unwrap())
        }),

        "audit.dismiss" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let audit_key = req_str(p, "auditKey")?;
            let reason = p.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            dismiss_audit_alert(conn, book_id, audit_key, reason, device_id, now)
        }),

        "audit.restore" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let audit_key = req_str(p, "auditKey")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            restore_audit_alert(conn, book_id, audit_key, device_id, now)
        }),

        "audit.listDismissed" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            list_dismissed_audits(conn, book_id)
        }),

        "audit.updateProbePolicy" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let probe_id = p.get("probeId").and_then(|v| v.as_str()).unwrap_or("auto");
            let operation = p.get("operation").or_else(|| p.get("action")).and_then(|v| v.as_str()).unwrap_or("mute");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let default_day: String = now.chars().take(10).collect();
            let as_of = p.get("asOfDate").and_then(|v| v.as_str()).unwrap_or(&default_day);
            let through_date = p.get("throughDate").and_then(|v| v.as_str());
            let snooze_until = p.get("snoozeUntil").and_then(|v| v.as_str());
            let snooze_days = p.get("snoozeDays").and_then(|v| v.as_i64());
            let threshold_cents = if let Some(v) = p.get("thresholdAmount") {
                if v.is_null() { None } else { Some(crate::tools::common::parse_amount_cents(v, "thresholdAmount")?) }
            } else {
                p.get("thresholdCents").and_then(|v| v.as_i64())
            };
            let reason = p.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            crate::probe_policy::update_probe_policy(
                conn,
                book_id,
                crate::probe_policy::ProbePolicyUpdate {
                    probe_id,
                    operation,
                    as_of_date: as_of,
                    through_date,
                    snooze_days,
                    snooze_until,
                    threshold_cents,
                    reason,
                    dry_run,
                    device_id,
                    now_iso: now,
                },
            )
        }),

        "audit.getProbePolicies" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            crate::probe_policy::get_probe_policies(conn, book_id)
        }),

        "period.checklist" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let period_end_date = p
                .get("periodEndDate")
                .or_else(|| p.get("asOfDate"))
                .or_else(|| p.get("lockDate"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| CoreError::invalid_input("missing params.periodEndDate"))?;
            let checklist = evaluate_month_end_checklist(conn, book_id, period_end_date)?;
            Ok(serde_json::to_value(checklist).unwrap())
        }),

        "period.close" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let lock_date = p
                .get("lockDate")
                .or_else(|| p.get("periodEndDate"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| CoreError::invalid_input("missing params.lockDate"))?;
            let force = p.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
            let closed_by = p.get("closedBy").or_else(|| p.get("actor")).and_then(|v| v.as_str()).unwrap_or("owner");
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let res = close_accounting_period(conn, book_id, lock_date, force, closed_by, device_id, now)?;
            Ok(serde_json::to_value(res).unwrap())
        }),

        "period.reopen" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let new_lock_date = p.get("newLockDate").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
            let reason = p.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            let reopened_by = p.get("reopenedBy").or_else(|| p.get("actor")).and_then(|v| v.as_str()).unwrap_or("owner");
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let res = reopen_accounting_period(conn, book_id, new_lock_date, reason, reopened_by, device_id, now)?;
            Ok(serde_json::to_value(res).unwrap())
        }),

        "period.adjustEntry" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let original_tx_id = p
                .get("originalTxId")
                .or_else(|| p.get("originalTransactionId"))
                .or_else(|| p.get("transactionId"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| CoreError::invalid_input("missing params.originalTxId"))?;
            let adjusting_date = p
                .get("adjustingDate")
                .or_else(|| p.get("date"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| CoreError::invalid_input("missing params.adjustingDate"))?;
            let memo = p.get("memo").and_then(|v| v.as_str()).unwrap_or("");
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let res = conn.in_transaction(|db| {
                post_adjusting_entry(db, book_id, original_tx_id, adjusting_date, memo, device_id, now)
            })?;
            Ok(serde_json::to_value(res).unwrap())
        }),

        // -------------------------------------------------------------------
        // IndustryPack Personalization (`industry.*`)
        // -------------------------------------------------------------------
        "industry.catalog" => Ok(crate::industry_pack::catalog_json()),

        "industry.preview" => {
            let trade_text = p
                .get("tradeText")
                .or_else(|| p.get("tradeLabel"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let explicit = p.get("industry").and_then(|v| v.as_str());
            Ok(crate::industry_pack::preview_industry_pack(trade_text, explicit))
        }

        "industry.apply" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let ctx = rpc_tool_context(p)?;
            crate::industry_pack::apply_industry_pack(
                conn,
                book_id,
                p,
                &ctx.catalog,
                &ctx.device_id,
                &ctx.now_iso,
            )
        }),

        "payroll.yearEndSummary" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let year = p.get("year").and_then(|v| v.as_i64()).unwrap_or(2026) as i32;
            crate::jm_catalog::compute_payroll_year_end_summary(conn, book_id, year)
        }),

        // -------------------------------------------------------------------
        // First-Principles Adaptive Persona (`persona.*`)
        // -------------------------------------------------------------------
        "persona.insights" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let as_of = p
                .get("asOfDate")
                .or_else(|| p.get("asOf") )
                .and_then(|v| v.as_str())
                .or_else(|| p.get("now").and_then(|v| v.as_str()).and_then(|s| s.get(0..10)))
                .unwrap_or("2026-11-21");
            crate::adaptive_persona::evaluate_persona_insights(conn, book_id, as_of)
        }),

        "persona.upsertGoal" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::adaptive_persona::upsert_owner_goal(conn, book_id, p, device_id, now)
        }),

        "persona.deleteGoal" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let goal_id = req_str(p, "goalId")?;
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            crate::adaptive_persona::delete_owner_goal(conn, book_id, goal_id, device_id, now)
        }),

        "persona.merchantBaseline" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let merchant = req_str(p, "merchant")?;
            let b = crate::adaptive_persona::compute_merchant_baseline(conn, book_id, merchant)?;
            Ok(json!({ "baseline": b }))
        }),

        // -------------------------------------------------------------------
        // Decision & Memory Center (`proposal.reopen` + `merchant.listRules`)
        // -------------------------------------------------------------------
        "proposal.reopen" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let proposal_id = p
                .get("proposalId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("last");
            // P0-6：生效身份过宿主天花板，参数自报 owner 不能升级外部宿主。
            let caller: crate::ai_proposals::CallerOrigin =
                crate::rpc_gate::effective_tool_caller(p)?;
            let now = p
                .get("now")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-21T00:00:00Z");
            let reopened =
                crate::ai_proposals::reopen_rejected_proposal(conn, book_id, proposal_id, &caller, now)?;
            Ok(json!({ "proposal": reopened }))
        }),

        "merchant.listRules" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let rules = crate::merchant_rules::list_merchant_rules(conn, book_id)?;
            Ok(json!({ "count": rules.len(), "rules": rules }))
        }),

        other => crate::rpc_evolve::handle_evolve_rpc(other, db_path, p),
    }
}

fn parse_bank_csv_rpc_params(
    p: &Value,
) -> Result<(&str, &str, &str, BankCsvImportOptions), CoreError> {
    let book_id = req_str(p, "bookId")?;
    let account_ref = p
        .get("accountRef")
        .or_else(|| p.get("account"))
        .or_else(|| p.get("accountCode"))
        .or_else(|| p.get("accountId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("1000");
    let csv_text = p
        .get("csvText")
        .or_else(|| p.get("csv"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| CoreError::invalid_input("missing params.csvText"))?;
    let options: BankCsvImportOptions =
        serde_json::from_value(p.get("options").cloned().unwrap_or_else(|| p.clone()))
            .map_err(|e| CoreError::invalid_input(format!("invalid BankCsvImportOptions: {e}")))?;
    Ok((book_id, account_ref, csv_text, options))
}
