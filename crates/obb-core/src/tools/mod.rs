//! 用途：语义工具总分发器（按调用方身份与已启用模块动态过滤工具并执行权限门控）。
//! Semantic AI / MCP tool layer (Phase 1 Step 2): `system.manifest` + 11 core tools +
//! capsule-injected tools, filtered by the book's enabled modules and the caller.
//!
//! Hosts (Local MCP binary, WASM web workbench, Remote MCP Worker) all go through
//! [`available_tools`] and [`call_tool`], so tool exposure and guards are identical everywhere.

pub mod capsule_tools;
pub mod common;
pub mod defs;
pub mod propose;
pub mod read;
pub mod setting_gate;
pub mod correct;
pub mod plan;
pub mod lifecycle;
pub mod crossbook;
pub mod outbound;
pub mod analysis;
pub mod loan_credit;

pub use common::ToolContext;

use crate::ai_proposals::CallerOrigin;
use crate::errors::CoreError;
use crate::module_registry::{enabled_module_tools, get_module_record};
use crate::sqlite::DbConn;
use defs::{core_tool_definitions, module_handler_known};
use serde_json::{json, Value};

/// 只有老板在 App 内才能调的工具（外部 AI 看不到、调不了）。
/// 跨账本的写（D-332）只给老板本人在 App 内：外部 AI 令牌绑定单账本，看不到也调不了。
pub const OWNER_ONLY_TOOLS: [&str; 4] = ["resolve_proposal", "mark_delivery", "transfer_between_books", "undo_book_transfer"];

pub const KERNEL_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Tools visible to this caller right now. External MCP never sees `resolve_proposal`;
/// capsule tools appear only while their capsule is enabled and only if the kernel
/// implements the declared handler.
pub fn available_tools(conn: &DbConn, book_id: &str, caller: &CallerOrigin) -> Result<Vec<Value>, CoreError> {
    let external = matches!(caller, CallerOrigin::ExternalMcp { .. });
    let mut tools: Vec<Value> = core_tool_definitions()
        .into_iter()
        .filter(|t| !(external && OWNER_ONLY_TOOLS.iter().any(|n| t["name"] == *n)))
        .collect();
    for t in enabled_module_tools(conn, book_id)? {
        let name = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let handler = t.get("handler").and_then(|v| v.as_str()).unwrap_or("");
        if !module_handler_known(name, handler) || tools.iter().any(|x| x["name"] == name) {
            continue;
        }
        let module_id = owning_module(conn, book_id, name)?;
        let default_ro = handler == "capsule.query_docs";
        let tier = t.get("tier").and_then(|v| v.as_i64()).unwrap_or(if default_ro { 0 } else { 1 });
        let read_only = t
            .get("readOnlyHint")
            .and_then(|v| v.as_bool())
            .unwrap_or(tier == 0 || default_ro);
        tools.push(json!({
            "name": name,
            "tier": tier,
            "origin": module_id,
            "description": t.get("description").cloned().unwrap_or(json!("")),
            "inputSchema": t.get("inputSchema").cloned().unwrap_or(json!({ "type": "object" })),
            "annotations": { "readOnlyHint": read_only, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }));
    }
    for ct in crate::custom_tools::custom_tool_definitions(conn, book_id)? {
        let cname = ct.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if !cname.is_empty() && !tools.iter().any(|x| x["name"] == cname) {
            tools.push(ct);
        }
    }
    Ok(tools)
}

fn owning_module(conn: &DbConn, book_id: &str, tool: &str) -> Result<String, CoreError> {
    for m in crate::module_registry::list_modules(conn, book_id, true)? {
        if m.tools.as_array().map(|a| a.iter().any(|t| t["name"] == tool)).unwrap_or(false) {
            return Ok(m.module_id);
        }
    }
    Ok("core".into())
}

fn unavailable(conn: &DbConn, book_id: &str, name: &str, ctx: &ToolContext) -> Result<CoreError, CoreError> {
    if OWNER_ONLY_TOOLS.contains(&name) && ctx.is_external() {
        return Ok(CoreError::with_recovery(
            "MCP_CALLER_FORBIDDEN",
            format!("{name} is reserved for the business owner in-app"),
            "Tell the owner the proposal is waiting on their confirmation card; list it with list_pending_proposals.",
            Some("list_pending_proposals"),
        ));
    }
    if let Some(cap) = ctx.catalog.iter().find(|c| {
        c.spec.tools.as_array().map(|a| a.iter().any(|t| t["name"] == name)).unwrap_or(false)
    }) {
        let installed = get_module_record(conn, book_id, &cap.spec.id)?.is_some();
        let op = if installed { "enable" } else { "install" };
        return Ok(CoreError::with_recovery(
            "TOOL_NOT_AVAILABLE",
            format!("'{name}' is provided by module '{}' ({}), which is not enabled", cap.spec.id, cap.spec.name),
            format!("Offer the owner a card: propose_module_toggle {{module_id: \"{}\", operation: \"{op}\"}}. After they confirm, the tool appears.", cap.spec.id),
            Some("propose_module_toggle"),
        ));
    }
    Ok(CoreError::with_recovery(
        "UNKNOWN_TOOL",
        format!("no tool named '{name}'"),
        "Call get_system_manifest for the current tool list.",
        Some("get_system_manifest"),
    ))
}

/// Executes one tool call. Arguments are a JSON object as defined by the tool's inputSchema.
pub fn call_tool(conn: &DbConn, book_id: &str, name: &str, args: &Value, ctx: &ToolContext) -> Result<Value, CoreError> {
    let empty = json!({});
    let args = if args.is_object() { args } else { &empty };
    let visible = available_tools(conn, book_id, &ctx.caller)?;
    if !visible.iter().any(|t| t["name"] == name) {
        return Err(unavailable(conn, book_id, name, ctx)?);
    }
    match name {
        "get_system_manifest" => read::get_system_manifest(conn, book_id, args, ctx),
        "query_ledger" => read::query_ledger(conn, book_id, args, ctx),
        "get_document_detail" => read::get_document_detail(conn, book_id, args, ctx),
        "get_tax_and_cashflow_status" => read::get_tax_and_cashflow_status(conn, book_id, args, ctx),
        "propose_expense" => {
            if let Some(card) = crossbook::expense_in_other_book(conn, book_id, args, ctx)? {
                return Ok(card);
            }
            propose::propose_expense(conn, book_id, args, ctx)
        }
        "propose_income_or_payment" => propose::propose_income_or_payment(conn, book_id, args, ctx),
        "propose_document_transition" => propose::propose_document_transition(conn, book_id, args, ctx),
        "manage_merchant_rule" | "manage_probe_alert" | "manage_workspace_preference" => {
            // 外部 AI 的设置类写入先出确认卡（D-310）；老板本人 / dry_run 照旧直接走。
            if let Some(card) = setting_gate::gate_external_setting(conn, book_id, name, args, ctx)? {
                return Ok(card);
            }
            match name {
                "manage_merchant_rule" => propose::manage_merchant_rule(conn, book_id, args, ctx),
                "manage_probe_alert" => crate::probe_policy::manage_probe_alert_tool(conn, book_id, args, ctx),
                _ => crate::workspace_prefs::manage_workspace_preference_tool(conn, book_id, args, ctx),
            }
        }
        "void_entry" | "restore_entry" | "amend_entry" | "bulk_recategorize" | "manage_contact" => {
            // 改账类：一律先预演、出确认卡（D-314）；dry_run 只返回预演结果。
            match name {
                "void_entry" => correct::void_entry(conn, book_id, args, ctx),
                "restore_entry" => correct::restore_entry(conn, book_id, args, ctx),
                "amend_entry" => correct::amend_entry(conn, book_id, args, ctx),
                "bulk_recategorize" => correct::bulk_recategorize(conn, book_id, args, ctx),
                _ => correct::manage_contact(conn, book_id, args, ctx),
            }
        }
        "get_proposal_status" => analysis::get_proposal_status(conn, book_id, args, ctx),
        "get_year_end_forms" => analysis::get_year_end_forms(conn, book_id, args, ctx),
        "calculate_payroll" => analysis::calculate_payroll(conn, book_id, args, ctx),
        "prepare_tax_return" => analysis::prepare_tax_return(conn, book_id, args, ctx),
        "run_what_if" => analysis::run_what_if(conn, book_id, args, ctx),
        "reconcile_bank" => analysis::reconcile_bank(conn, book_id, args, ctx),
        "export_ledger" => analysis::export_ledger(conn, book_id, args, ctx),
        "propose_loan" => loan_credit::propose_loan(conn, book_id, args, ctx),
        "get_loan_status" => loan_credit::get_loan_status(conn, book_id, args, ctx),
        "propose_loan_payment" => loan_credit::propose_loan_payment(conn, book_id, args, ctx),
        "propose_credit_note" => loan_credit::propose_credit_note(conn, book_id, args, ctx),
        "propose_fx_journal" => loan_credit::propose_fx_journal(conn, book_id, args, ctx),
        "draft_collection_message" => analysis::draft_collection_message(conn, book_id, args, ctx),
        "cross_book_report" => analysis::cross_book_report(conn, book_id, args, ctx),
        "create_reminder" => lifecycle::create_reminder(conn, book_id, args, ctx),
        "list_reminders" => lifecycle::list_reminders(conn, book_id, args, ctx),
        "manage_book" => lifecycle::manage_book(conn, book_id, args, ctx),
        "settle_customer_payment" => crossbook::settle_customer_payment(conn, book_id, args, ctx),
        "transfer_between_books" => crossbook::transfer_between_books(conn, book_id, args, ctx),
        "undo_book_transfer" => crossbook::undo_book_transfer(conn, book_id, args, ctx),
        "close_period" => lifecycle::close_period(conn, book_id, args, ctx),
        "merge_duplicates" => lifecycle::merge_duplicates(conn, book_id, args, ctx),
        "attach_receipt" => lifecycle::attach_receipt(conn, book_id, args, ctx),
        "set_goal" => lifecycle::set_goal(conn, book_id, args, ctx),
        "deliver_document" => outbound::deliver_document(conn, book_id, args, ctx),
        "create_cpa_link" => outbound::create_cpa_link(conn, book_id, args, ctx),
        "export_cpa_pack" => outbound::export_cpa_pack(conn, book_id, args, ctx),
        "mark_delivery" => outbound::mark_delivery(conn, book_id, args, ctx),
        "list_deliveries" => outbound::list_deliveries(conn, book_id, args, ctx),
        "amend_document" => outbound::amend_document(conn, book_id, args, ctx),
        "import_bank_statement" => outbound::import_bank_statement(conn, book_id, args, ctx),
        "propose_plan" => plan::propose_plan(conn, book_id, args, ctx),
        "get_period_checklist" => correct::get_period_checklist(conn, book_id, args, ctx),
        "propose_module_toggle" => propose::propose_module_toggle(conn, book_id, args, ctx),
        "list_pending_proposals" => propose::list_pending_proposals(conn, book_id, args, ctx),
        "run_wheel_sandbox" => crate::custom_tools::run_wheel_sandbox(conn, book_id, args, ctx),
        "propose_custom_journal" => crate::custom_tools::propose_custom_journal(conn, book_id, args, ctx),
        "resolve_proposal" => propose::resolve_proposal(conn, book_id, args, ctx),
        "propose_invoice" => capsule_tools::propose_invoice(conn, book_id, args, ctx),
        "propose_contract" => capsule_tools::propose_contract(conn, book_id, args, ctx),
        "convert_contract_to_invoice" => capsule_tools::convert_contract_to_invoice(conn, book_id, args, ctx),
        "propose_mileage_trip" => capsule_tools::propose_mileage_trip(conn, book_id, args, ctx),
        "propose_recurring_or_bill" => capsule_tools::propose_recurring_or_bill(conn, book_id, args, ctx),
        "propose_pay_bill" => capsule_tools::propose_pay_bill(conn, book_id, args, ctx),
        "propose_employee" => capsule_tools::propose_employee(conn, book_id, args, ctx),
        "propose_pay_run" => capsule_tools::propose_pay_run(conn, book_id, args, ctx),
        "list_client_map_pins" => capsule_tools::list_client_map_pins(conn, book_id, args, ctx),
        "save_client_geocode" => capsule_tools::save_client_geocode(conn, book_id, args, ctx),
        "propose_project" => capsule_tools::propose_project(conn, book_id, args, ctx),
        "get_project_profitability" => capsule_tools::get_project_profitability(conn, book_id, args, ctx),
        "calculate_asset_depreciation" => {
            capsule_tools::calculate_asset_depreciation(conn, book_id, args, ctx)
        }
        "propose_fixed_asset" => capsule_tools::propose_fixed_asset(conn, book_id, args, ctx),
        other if other.starts_with("custom_") => {
            crate::custom_tools::run_custom_tool(conn, book_id, other, args, ctx)
        }
        other => {
            for m in crate::module_registry::list_modules(conn, book_id, true)? {
                if let Some(spec) = m
                    .tools
                    .as_array()
                    .and_then(|arr| arr.iter().find(|t| t.get("name").and_then(|v| v.as_str()) == Some(other)))
                {
                    let h = spec.get("handler").and_then(|v| v.as_str()).unwrap_or("");
                    if crate::capsule_vm::is_declarative_handler(h) {
                        return crate::capsule_vm::call_declarative_capsule_tool(
                            conn,
                            book_id,
                            &m.module_id,
                            spec,
                            args,
                            ctx,
                        );
                    }
                }
            }
            Err(unavailable(conn, book_id, other, ctx)?)
        }
    }
}
