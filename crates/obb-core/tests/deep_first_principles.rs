//! 用途：深度验证五大内核增强：旧库迁移、统一公式虚拟机、自定义巡检探针、类型化槽位自进化与脏表格智能映射。

use obb_core::ai_proposals::{resolve_proposal, CallerOrigin, ProposalDecision};
use obb_core::capsule_sandbox::validate_and_dry_run_capsule;
use obb_core::capsule_vm::eval_formula_cents;
use obb_core::cfo_probes::{dismiss_audit_alert, evaluate_cfo_probes, restore_audit_alert};
use obb_core::custom_tools::{list_custom_tools, save_custom_tool};
use obb_core::ledger_db::{
    build_expense_journal_input, post_journal_entry, verify_and_repair_book_invariants,
};
use obb_core::ledger_schema::{bootstrap_database, create_book_with_defaults};
use obb_core::merchant_rules::upsert_merchant_rule;
use obb_core::rpc::invoke_json;
use obb_core::self_evolve::{extract_intent_pattern, learn_intent_rule, match_learned_intent};
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};
use std::collections::HashMap;

fn rpc_ok(db_path: &str, method: &str, params: Value) -> Value {
    let raw = serde_json::to_string(&json!({ "method": method, "params": params })).unwrap();
    let out: Value = serde_json::from_str(&invoke_json(Some(db_path), &raw)).unwrap();
    assert_eq!(out["ok"], true, "{method} failed: {out}");
    out["data"].clone()
}

fn setup_book(id: &str) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, id, "Test Biz", "CA", "ON", "CAD", true, 500_000, "2026-11-21T09:00:00Z").unwrap();
    conn
}

#[test]
fn test_1_existing_db_migration_upgrades_ai_custom_tools_check_constraint() {
    let conn = DbConn::open_in_memory().unwrap();
    // Simulate legacy DB created before custom_probe & csv_mapper existed
    conn.exec_batch(
        r#"
CREATE TABLE books (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, legal_name TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'CA', region TEXT NOT NULL DEFAULT 'ON',
  currency TEXT NOT NULL DEFAULT 'CAD', legal_form TEXT NOT NULL DEFAULT 'sole_prop',
  tax_registered INTEGER NOT NULL DEFAULT 0, tax_registration_number TEXT NOT NULL DEFAULT '',
  tax_method TEXT NOT NULL DEFAULT 'regular', tax_reporting_period TEXT NOT NULL DEFAULT 'auto',
  fiscal_year_end_month INTEGER NOT NULL DEFAULT 12, active_taxpack_id TEXT NOT NULL DEFAULT 'taxpack-2026',
  metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE ai_custom_tools (
  id TEXT PRIMARY KEY, book_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  wheel_kind TEXT NOT NULL CHECK (wheel_kind IN ('readonly_sql', 'formula_sheet', 'journal_template')),
  trigger_phrases_json TEXT NOT NULL DEFAULT '[]', spec_json TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (book_id, slug)
) STRICT;
INSERT INTO books (id, name, created_at, updated_at) VALUES ('b_old', 'Old Biz', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
INSERT INTO ai_custom_tools (id, book_id, slug, title, wheel_kind, spec_json, created_at, updated_at)
VALUES ('b_old:wheel:legacy_q', 'b_old', 'legacy_q', 'Legacy Query', 'readonly_sql', '{"sql":"SELECT 1 AS n"}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
"#,
    )
    .unwrap();

    // Upgrading via bootstrap_database must preserve existing rows and allow new wheel kinds
    bootstrap_database(&conn).unwrap();
    let tools = list_custom_tools(&conn, "b_old", false).unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["slug"], "legacy_q");

    let saved_probe = save_custom_tool(
        &conn,
        "b_old",
        &json!({
            "slug": "cash_watch",
            "title": "现金警戒线",
            "wheelKind": "custom_probe",
            "spec": { "metricSql": "SELECT 5000 AS cents", "operator": "lt", "thresholdCents": 10000 }
        }),
        "dev-1",
        "2026-11-21T10:00:00Z",
    )
    .unwrap();
    assert_eq!(saved_probe["wheelKind"], "custom_probe");

    let saved_map = save_custom_tool(
        &conn,
        "b_old",
        &json!({
            "slug": "mapper_demo",
            "title": "Demo Mapper",
            "wheelKind": "csv_mapper",
            "spec": { "headerFingerprint": "abcd1234abcd1234", "mapping": { "hasHeader": true, "dateCol": 0 } }
        }),
        "dev-1",
        "2026-11-21T10:00:00Z",
    )
    .unwrap();
    assert_eq!(saved_map["wheelKind"], "csv_mapper");
}

#[test]
fn test_2_capsule_vm_unified_formula_evaluator_and_sandbox() {
    let mut vars = HashMap::new();
    vars.insert("a".into(), 10_000);
    vars.insert("b".into(), 2_500);

    // Legacy functions intact
    assert_eq!(eval_formula_cents("add(a, b, 500)", &vars, 0.13, 0).unwrap(), 13_000);
    assert_eq!(eval_formula_cents("bps(a, 1000)", &vars, 0.13, 0).unwrap(), 1_000);
    assert_eq!(eval_formula_cents("tax(a)", &vars, 0.13, 0).unwrap(), 1_300);

    // Infix & wheel_sandbox functions + default_tax_rate_bps
    assert_eq!(eval_formula_cents("(a + b) * 2 - 500", &vars, 0.13, 0).unwrap(), 24_500);
    assert_eq!(eval_formula_cents("pct(a, default_tax_rate_bps)", &vars, 0.13, 0).unwrap(), 1_300);
    assert_eq!(eval_formula_cents("tax_inc(11300, 1300)", &vars, 0.13, 0).unwrap(), 1_300);
    assert_eq!(eval_formula_cents("rem(a, b, 1500)", &vars, 0.13, 0).unwrap(), 6_000);
    assert_eq!(eval_formula_cents("abs(-4200)", &vars, 0.13, 0).unwrap(), 4_200);
    assert!(eval_formula_cents("pmt(1000000, 600, 36)", &vars, 0.13, 0).unwrap() > 30_000);

    let err = eval_formula_cents("missing_var + 1", &vars, 0.13, 0).unwrap_err();
    assert_eq!(err.code, "CAPSULE_INVALID");
    assert!(err.recovery_hint.is_some());

    // End-to-end declarative capsule using infix + pct()
    let manifest = json!({
        "id": "mod-fee-split", "name": "平台抽佣分账", "kind": "feature", "version": "0.1.0",
        "parts": ["schema.json", "tools.json", "probes.json", "views.json"]
    }).to_string();
    let schema = json!({
        "docTypes": {
            "payout": {
                "docPrefix": "PAY", "taxable": false, "colorRole": "income_green", "issueOnApprove": true,
                "fields": { "gross": { "type": "money", "required": true }, "feeBps": { "type": "bps", "default": 500 } },
                "formulas": {
                    "fee_cents": "pct(gross_cents, feeBps)",
                    "net_cents": "gross_cents - fee_cents",
                    "subtotal_cents": "gross_cents",
                    "tax_cents": "0",
                    "total_cents": "gross_cents"
                }
            }
        },
        "posting": {
            "payout.issue": {
                "debit": [
                    { "account": "1000", "amount": "net_cents" },
                    { "account": "8810", "amount": "fee_cents" }
                ],
                "credit": [{ "account": "4000", "amount": "total_cents" }]
            }
        }
    }).to_string();
    let tools = json!([{ "name": "propose_payout", "handler": "capsule.propose_doc", "docType": "payout", "tier": 1 }]).to_string();
    let res = validate_and_dry_run_capsule(
        &manifest,
        &[("schema.json".into(), schema), ("tools.json".into(), tools), ("probes.json".into(), "[]".into()), ("views.json".into(), "{}".into())],
        Some(&json!({ "gross": "200.00", "feeBps": 500 })),
    ).unwrap();
    assert_eq!(res["valid"], true);
}

#[test]
fn test_3_custom_watchdog_probes_sql_binding_dismiss_and_restore() {
    let conn = setup_book("b_probe");
    // Reject forbidden SQL at save time
    assert!(save_custom_tool(
        &conn, "b_probe",
        &json!({ "slug": "bad", "title": "Bad", "wheelKind": "custom_probe", "spec": { "metricSql": "DELETE FROM books", "operator": "gt", "thresholdCents": 0 } }),
        "dev-1", "2026-11-21T09:00:00Z"
    ).is_err());

    // Post a $150.00 meal expense on 2026-11-10
    let je = build_expense_journal_input(&conn, "tx:meal:1", "b_probe", "2026-11-10", 15_000, true, Some(0.0), "8523", "1000", None, "Client lunch", None, None, "{}".into()).unwrap();
    post_journal_entry(&conn, &je, "dev-1", "2026-11-10T12:00:00Z", false).unwrap();

    // Save metricBinding probe (this_month meals > $100.00)
    save_custom_tool(
        &conn, "b_probe",
        &json!({
            "slug": "meals_cap",
            "title": "餐饮月度警戒",
            "wheelKind": "custom_probe",
            "spec": {
                "metricBinding": { "kind": "expense_sum", "account": "8523", "period": "this_month" },
                "operator": "gt",
                "thresholdCents": 10_000,
                "severity": "action_required",
                "summaryTemplate": "本月餐饮 {value} 超过预警线 {threshold}"
            }
        }),
        "dev-1", "2026-11-21T09:00:00Z"
    ).unwrap();

    // Save metricSql probe (total posted expense >= $150.00)
    save_custom_tool(
        &conn, "b_probe",
        &json!({
            "slug": "total_exp_sql",
            "title": "总支出监控",
            "wheelKind": "custom_probe",
            "spec": {
                "metricSql": "SELECT COALESCE(SUM(total_cents), 0) AS cents FROM transactions WHERE book_id = :book_id AND status = 'posted' AND entry_kind = 'expense'",
                "operator": "gte",
                "thresholdCents": 15_000
            }
        }),
        "dev-1", "2026-11-21T09:00:00Z"
    ).unwrap();

    let alerts = evaluate_cfo_probes(&conn, "b_probe", "2026-11-21").unwrap();
    let meal_alert = alerts.iter().find(|a| a.probe_id == "custom_probe_meals_cap").unwrap();
    assert_eq!(meal_alert.severity, "action_required");
    assert_eq!(meal_alert.amount_cents, 15_000);
    assert_eq!(meal_alert.summary, "本月餐饮 $150.00 超过预警线 $100.00");
    assert_eq!(meal_alert.suggested_tool.as_deref(), Some("custom_meals_cap"));
    assert_eq!(meal_alert.details["auditKey"], "custom_probe:meals_cap");
    assert!(alerts.iter().any(|a| a.probe_id == "custom_probe_total_exp_sql"));

    // Dismiss & restore cycle
    dismiss_audit_alert(&conn, "b_probe", "custom_probe:meals_cap", "known event", "dev-1", "2026-11-21T09:30:00Z").unwrap();
    let after_dismiss = evaluate_cfo_probes(&conn, "b_probe", "2026-11-21").unwrap();
    assert!(!after_dismiss.iter().any(|a| a.probe_id == "custom_probe_meals_cap"));

    restore_audit_alert(&conn, "b_probe", "custom_probe:meals_cap", "dev-1", "2026-11-21T09:35:00Z").unwrap();
    let after_restore = evaluate_cfo_probes(&conn, "b_probe", "2026-11-21").unwrap();
    assert!(after_restore.iter().any(|a| a.probe_id == "custom_probe_meals_cap"));
}

#[test]
fn test_4_self_evolve_typed_slots_and_mileage_compatibility() {
    let conn = setup_book("b_evo");
    let ext = extract_intent_pattern("计算 100000 贷款 6.5% 利率 36 个月月供");
    assert_eq!(ext.numbers, vec!["100000"]);
    assert_eq!(ext.pcts, vec!["6.5"]);
    assert_eq!(ext.spans, vec!["36"]);
    assert_eq!(ext.pattern_key, "计算 {num_0} 贷款 {pct_0}% 利率 {span_0} 个月月供");

    // Distill a custom_<slug> formula wheel with nested args.overrides
    learn_intent_rule(
        &conn, "b_evo",
        "计算 100000 贷款 6.5% 利率 36 个月月供",
        "custom_loan_calc",
        &json!({ "overrides": { "principal": "100000", "rate": "6.5%", "months": 36 } }),
        "dev-1", "2026-11-21T09:00:00Z",
    ).unwrap();

    let hit = match_learned_intent(&conn, "b_evo", "计算 250000 贷款 4.25% 利率 60 个月月供", "2026-11-21T09:05:00Z")
        .unwrap()
        .unwrap();
    assert_eq!(hit["tool"], "custom_loan_calc");
    assert_eq!(hit["args"]["overrides"]["principal"], "250000");
    assert_eq!(hit["args"]["overrides"]["rate"], "4.25");
    assert_eq!(hit["args"]["overrides"]["months"], "60");

    // Out-of-bounds percentage (>100% or 0%) must be rejected by typed slot guard
    assert!(match_learned_intent(&conn, "b_evo", "计算 250000 贷款 150% 利率 60 个月月供", "2026-11-21T09:06:00Z").unwrap().is_none());
    assert!(match_learned_intent(&conn, "b_evo", "计算 250000 贷款 0% 利率 60 个月月供", "2026-11-21T09:06:00Z").unwrap().is_none());

    // Span unit cannot match a money {num_0} rule
    learn_intent_rule(&conn, "b_evo", "报销 36", "propose_expense", &json!({ "amount": "36" }), "dev-1", "2026-11-21T09:00:00Z").unwrap();
    assert!(match_learned_intent(&conn, "b_evo", "报销 36 个月", "2026-11-21T09:07:00Z").unwrap().is_none());

    // Mileage trip keeps distance slot as {num_0}
    let mil_rule = learn_intent_rule(
        &conn, "b_evo",
        "开车 42 公里见客户",
        "propose_mileage_trip",
        &json!({ "distance": 42, "purpose": "见客户" }),
        "dev-1", "2026-11-21T09:08:00Z",
    ).unwrap();
    assert_eq!(mil_rule.pattern_key, "开车 {num_0} 公里见客户");
    let mil_hit = match_learned_intent(&conn, "b_evo", "开车 88 公里见客户", "2026-11-21T09:09:00Z").unwrap().unwrap();
    assert_eq!(mil_hit["tool"], "propose_mileage_trip");
    assert_eq!(mil_hit["args"]["distance"], "88");
}

#[test]
fn test_5_schema_mapper_dirty_paste_headers_fee_split_and_rpc() {
    let db_path = std::env::temp_dir().join(format!("obb_schema_mapper_{}.sqlite", std::process::id()));
    let db_str = db_path.to_string_lossy().to_string();
    let _ = std::fs::remove_file(&db_str);

    // Bootstrap book & seed an existing posted tx + merchant rule via SQL
    {
        let conn = DbConn::open(&db_str).unwrap();
        bootstrap_database(&conn).unwrap();
        create_book_with_defaults(&conn, "b_map", "Map Co", "CA", "ON", "CAD", false, 100_000, "2026-11-21T09:00:00Z").unwrap();
        let je = build_expense_journal_input(&conn, "tx:dup:hd", "b_map", "2026-11-19", 24_560, true, Some(0.0), "8810", "1000", None, "Home Depot", None, None, "{}".into()).unwrap();
        post_journal_entry(&conn, &je, "dev-1", "2026-11-19T10:00:00Z", false).unwrap();
        upsert_merchant_rule(&conn, "b_map", "Shell", "9281", None, "", true, "dev-1", "2026-11-19T10:00:00Z").unwrap();
    }

    let messy = "2026/11/18  Home Depot 材料  -245.60\n2026-11-19  Uber Eats 外卖收入 +680.00 手续费 18.50\n11/20/2026  Shell 加油  72.00  支出";
    let prev = rpc_ok(&db_str, "wheel.previewTable", json!({
        "bookId": "b_map", "rawText": messy, "asOfDate": "2026-11-21"
    }));
    assert_eq!(prev["totalRows"], 3);
    assert_eq!(prev["duplicateCount"], 1);
    assert_eq!(prev["readyCount"], 2);
    assert_eq!(prev["totalIncomeCents"], 68_000);
    assert_eq!(prev["totalExpenseCents"], 31_760);
    assert_eq!(prev["rows"][0]["duplicateTxId"], "tx:dup:hd");
    assert_eq!(prev["rows"][1]["entryKind"], "income");
    assert_eq!(prev["rows"][1]["grossCents"], 68_000);
    assert_eq!(prev["rows"][1]["feeCents"], 1_850);
    assert_eq!(prev["rows"][1]["netCents"], 66_150);
    assert_eq!(prev["rows"][2]["suggestedAccount"], "9281");

    // Stage messy paste (skips duplicate, stages 2 proposals, saves mapper)
    let st = rpc_ok(&db_str, "wheel.stageTable", json!({
        "bookId": "b_map", "rawText": messy, "saveMapping": true, "now": "2026-11-21T10:00:00Z"
    }));
    assert_eq!(st["stagedCount"], 2);
    assert_eq!(st["skippedDuplicateCount"], 1);

    // Approve both staged proposals -> verify balanced GL including 3-line fee journal
    {
        let conn = DbConn::open(&db_str).unwrap();
        let owner = CallerOrigin::InAppOwner { actor_id: "owner".into() };
        for item in st["items"].as_array().unwrap() {
            if let Some(pid) = item["proposalId"].as_str() {
                resolve_proposal(&conn, "b_map", pid, &owner, ProposalDecision::Approve { override_payload: None }, "dev-1", "2026-11-21T10:05:00Z").unwrap();
            }
        }
        let inv = verify_and_repair_book_invariants(&conn, "b_map", false).unwrap();
        assert_eq!(inv.unbalanced_transactions, 0);
    }

    // Re-staging same table is idempotent
    let st2 = rpc_ok(&db_str, "wheel.stageTable", json!({
        "bookId": "b_map", "rawText": messy, "now": "2026-11-21T10:00:00Z"
    }));
    assert_eq!(st2["stagedCount"], 0);

    // Non-standard Chinese header CSV + saved mapper reuse (confidenceBps == 10000 on 2nd run)
    let platform_csv = "订单完成时间,商品实收(元),平台服务费,摘要\n2026-11-15,120.00,6.00,午市堂食套餐\n";
    let p1 = rpc_ok(&db_str, "wheel.stageTable", json!({
        "bookId": "b_map", "rawText": platform_csv, "saveMapping": true, "now": "2026-11-21T10:00:00Z"
    }));
    assert_eq!(p1["stagedCount"], 1);
    let p2 = rpc_ok(&db_str, "wheel.previewTable", json!({
        "bookId": "b_map", "rawText": platform_csv
    }));
    assert_eq!(p2["confidenceBps"], 10_000);
    assert_eq!(p2["needsAiMapping"], false);
    assert_eq!(p2["rows"][0]["grossCents"], 12_000);
    assert_eq!(p2["rows"][0]["feeCents"], 600);
    assert_eq!(p2["rows"][0]["netCents"], 11_400);

    // Semicolon / pipe / TSV + garbage needsAiMapping check
    let semi = "日期;摘要;金额\n2026-11-16;咖啡;-8.50\n";
    let p_semi = rpc_ok(&db_str, "wheel.previewTable", json!({
        "bookId": "b_map", "rawText": semi
    }));
    assert_eq!(p_semi["rows"][0]["grossCents"], 850);

    let garbage = "colA|colB\nhello|world\n";
    let p_bad = rpc_ok(&db_str, "wheel.previewTable", json!({
        "bookId": "b_map", "rawText": garbage
    }));
    assert_eq!(p_bad["needsAiMapping"], true);
    let _ = std::fs::remove_file(&db_str);
}
