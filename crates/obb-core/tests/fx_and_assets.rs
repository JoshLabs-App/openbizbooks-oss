//! End-to-end acceptance tests for Multi-Currency FX settlement gain/loss,
//! CRA CCA & IRS Section 179 depreciation engine, RPC endpoints, and the `mod-assets` capsule.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::cfo_probes::{evaluate_cfo_probes, evaluate_cfo_probes_localized};
use obb_core::fx_and_assets::{
    build_fx_settlement_journal, calculate_cca_schedule, calculate_us_section_179,
    micros_to_rate, preview_fx_settlement, rate_to_micros, CLASS_10_1_CAP_CENTS,
};
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, post_journal_entry, snapshot_account_balances,
    verify_and_repair_book_invariants,
};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::taxpack::sha256_hex;
use obb_core::tools::{available_tools, call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn catalog() -> Vec<CatalogCapsule> {
    load_capsule_catalog(&repo().join("modules")).unwrap()
}

fn setup_book(book_id: &str, country: &str, region: &str, currency: &str, opening_bank_cents: i64) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        book_id,
        &format!("Test {country}/{region}"),
        country,
        region,
        currency,
        true,
        opening_bank_cents,
        NOW,
    )
    .unwrap();
    conn
}

fn mcp() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::ExternalMcp {
            client_id: "claude".into(),
        },
        now_iso: NOW.into(),
        device_id: "mcp".into(),
        catalog: catalog(),
    }
}

fn owner() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner {
            actor_id: "josh".into(),
        },
        now_iso: NOW.into(),
        device_id: "phone".into(),
        catalog: catalog(),
    }
}

fn call(conn: &DbConn, book_id: &str, ctx: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, book_id, name, &args, ctx).unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}

fn approve(conn: &DbConn, book_id: &str, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call(
        conn,
        book_id,
        &owner(),
        "resolve_proposal",
        json!({ "proposal_id": id, "decision": "approve" }),
    )
}

fn bal(conn: &DbConn, book_id: &str, code: &str) -> i64 {
    snapshot_account_balances(conn, book_id).unwrap()[&format!("{book_id}:{code}")].2
}

#[test]
fn fx_settlement_gain_and_loss_balance_to_exact_cent_and_auto_create_accounts() {
    // 1. Preview FX Gain: USD $1,000.00 booked @ 1.350000 CAD -> settled @ 1.400000 CAD
    let gain_prev =
        preview_fx_settlement(100_000, 1_350_000, 1_400_000, "usd", "cad").unwrap();
    assert_eq!(gain_prev.foreign_currency, "USD");
    assert_eq!(gain_prev.home_currency, "CAD");
    assert_eq!(gain_prev.booked_home_cents, 135_000);
    assert_eq!(gain_prev.settled_home_cents, 140_000);
    assert_eq!(gain_prev.fx_gain_loss_cents, 5_000);
    assert_eq!(gain_prev.outcome, "gain");
    assert_eq!(gain_prev.color_role, "income_green");
    assert_eq!(gain_prev.fx_account_code.as_deref(), Some("4900"));
    assert!(gain_prev.balanced);
    assert_eq!(gain_prev.total_debit_cents, 140_000);
    assert_eq!(gain_prev.total_credit_cents, 140_000);

    // 2. Preview FX Loss: USD $1,000.00 booked @ 1.350000 CAD -> settled @ 1.300000 CAD
    let loss_prev =
        preview_fx_settlement(100_000, 1_350_000, 1_300_000, "USD", "CAD").unwrap();
    assert_eq!(loss_prev.booked_home_cents, 135_000);
    assert_eq!(loss_prev.settled_home_cents, 130_000);
    assert_eq!(loss_prev.fx_gain_loss_cents, -5_000);
    assert_eq!(loss_prev.outcome, "loss");
    assert_eq!(loss_prev.color_role, "expense_red");
    assert_eq!(loss_prev.fx_account_code.as_deref(), Some("8990"));
    assert!(loss_prev.balanced);
    assert_eq!(loss_prev.total_debit_cents, 135_000);
    assert_eq!(loss_prev.total_credit_cents, 135_000);

    // 3. Odd fractional rate micros conversion & exact half-up integer rounding
    let m1 = rate_to_micros(1.357913).unwrap();
    assert_eq!(m1, 1_357_913);
    assert!((micros_to_rate(m1) - 1.357913).abs() < 1e-9);
    let odd_prev = preview_fx_settlement(12_345, m1, 1_341_117, "USD", "CAD").unwrap();
    // 12_345 * 1_357_913 / 1_000_000 = 16_763.435985 -> 16_763
    // 12_345 * 1_341_117 / 1_000_000 = 16_556.089365 -> 16_556
    assert_eq!(odd_prev.booked_home_cents, 16_763);
    assert_eq!(odd_prev.settled_home_cents, 16_556);
    assert_eq!(odd_prev.fx_gain_loss_cents, -207);
    assert_eq!(odd_prev.total_debit_cents, odd_prev.total_credit_cents);

    // 4. Stateful build_fx_settlement_journal auto-creates 4900 & 8990 on demand and posts cleanly
    let conn = setup_book("b_fx", "CA", "ON", "CAD", 0);
    let initial_accounts = snapshot_account_balances(&conn, "b_fx").unwrap();
    assert!(!initial_accounts.contains_key("b_fx:4900"));
    assert!(!initial_accounts.contains_key("b_fx:8990"));

    let (_p_gain, je_gain) = build_fx_settlement_journal(
        &conn,
        "b_fx",
        "tx:fx-gain-1",
        "2026-11-10",
        100_000,
        1_350_000,
        1_400_000,
        "USD",
        "CAD",
        None,
        None,
        None,
        None,
        None,
        NOW,
    )
    .unwrap();
    post_journal_entry(&conn, &je_gain, "local", NOW, true).unwrap();

    let (_p_loss, je_loss) = build_fx_settlement_journal(
        &conn,
        "b_fx",
        "tx:fx-loss-1",
        "2026-11-12",
        100_000,
        1_350_000,
        1_300_000,
        "USD",
        "CAD",
        None,
        None,
        None,
        None,
        None,
        NOW,
    )
    .unwrap();
    post_journal_entry(&conn, &je_loss, "local", NOW, true).unwrap();

    assert_eq!(bal(&conn, "b_fx", "1000"), 140_000 + 130_000);
    assert_eq!(bal(&conn, "b_fx", "1100"), -(135_000 + 135_000));
    assert_eq!(bal(&conn, "b_fx", "4900"), 5_000);
    assert_eq!(bal(&conn, "b_fx", "8990"), 5_000);

    let inv = verify_and_repair_book_invariants(&conn, "b_fx", false).unwrap();
    assert!(inv.ok, "invariants failed: {:?}", inv.violations);
    assert_eq!(inv.unbalanced_transactions, 0);
}

#[test]
fn cra_cca_schedules_and_half_year_rule_and_class_10_1_cap() {
    // Class 8 (20%), $10,000, 3 years with half-year rule
    let c8 = calculate_cca_schedule(1_000_000, "8", 2026, 3, true).unwrap();
    assert_eq!(c8.cca_class, "8");
    assert_eq!(c8.rate_bps, 2_000);
    assert_eq!(c8.eligible_cost_cents, 1_000_000);
    assert_eq!(c8.schedule.len(), 3);
    // Y1: 1,000,000 * 10% = 100,000 -> closing 900,000
    assert_eq!(c8.schedule[0].year, 2026);
    assert!(c8.schedule[0].half_year_applied);
    assert_eq!(c8.schedule[0].opening_ucc_cents, 1_000_000);
    assert_eq!(c8.schedule[0].cca_deduction_cents, 100_000);
    assert_eq!(c8.schedule[0].closing_ucc_cents, 900_000);
    // Y2: 900,000 * 20% = 180,000 -> closing 720,000
    assert!(!c8.schedule[1].half_year_applied);
    assert_eq!(c8.schedule[1].cca_deduction_cents, 180_000);
    assert_eq!(c8.schedule[1].closing_ucc_cents, 720_000);
    // Y3: 720,000 * 20% = 144,000 -> closing 576,000
    assert_eq!(c8.schedule[2].cca_deduction_cents, 144_000);
    assert_eq!(c8.schedule[2].closing_ucc_cents, 576_000);
    assert_eq!(c8.total_deducted_cents, 424_000);
    assert_eq!(c8.ending_ucc_cents, 576_000);

    // Class 10 (30%), no half-year rule
    let c10 = calculate_cca_schedule(1_000_000, "Class 10", 2026, 2, false).unwrap();
    assert_eq!(c10.cca_class, "10");
    assert_eq!(c10.schedule[0].cca_deduction_cents, 300_000);
    assert_eq!(c10.schedule[0].closing_ucc_cents, 700_000);
    assert_eq!(c10.schedule[1].cca_deduction_cents, 210_000);
    assert_eq!(c10.schedule[1].closing_ucc_cents, 490_000);

    // Class 10.1 (30%, passenger vehicle $38,000 cap)
    let c10_1 = calculate_cca_schedule(5_000_000, "10.1", 2026, 2, true).unwrap();
    assert_eq!(c10_1.cca_class, "10.1");
    assert_eq!(c10_1.cap_cents, Some(CLASS_10_1_CAP_CENTS));
    assert_eq!(c10_1.eligible_cost_cents, 3_800_000);
    assert_eq!(c10_1.capped_excess_cents, 1_200_000);
    // Y1: 3,800,000 * 15% = 570,000 -> closing 3,230,000
    assert_eq!(c10_1.schedule[0].cca_deduction_cents, 570_000);
    assert_eq!(c10_1.schedule[0].closing_ucc_cents, 3_230_000);
    // Y2: 3,230,000 * 30% = 969,000 -> closing 2,261,000
    assert_eq!(c10_1.schedule[1].cca_deduction_cents, 969_000);
    assert_eq!(c10_1.schedule[1].closing_ucc_cents, 2_261_000);

    // Class 12 (100%) with half-year rule = false -> full 100% write-off in Year 1
    let c12 = calculate_cca_schedule(45_000, "12", 2026, 2, false).unwrap();
    assert_eq!(c12.schedule[0].cca_deduction_cents, 45_000);
    assert_eq!(c12.schedule[0].closing_ucc_cents, 0);
    assert_eq!(c12.schedule[1].cca_deduction_cents, 0);

    // Class 50 (55%) with odd cents and half-year rule
    let c50 = calculate_cca_schedule(299_999, "50", 2026, 4, true).unwrap();
    assert_eq!(c50.rate_bps, 5_500);
    // Y1: 299,999 * 2750 / 10000 = 82,499.725 -> 82,500 -> closing 217,499
    assert_eq!(c50.schedule[0].cca_deduction_cents, 82_500);
    assert_eq!(c50.schedule[0].closing_ucc_cents, 217_499);
    assert_eq!(c50.total_deducted_cents + c50.ending_ucc_cents, 299_999);
}

#[test]
fn us_section_179_business_use_threshold_and_taxable_income_cap() {
    // 1. 100% business use, ample taxable income
    let full = calculate_us_section_179(2_500_000, 10_000, 10_000_000).unwrap();
    assert!(full.qualified);
    assert_eq!(full.business_cost_cents, 2_500_000);
    assert_eq!(full.deductible_year1_cents, 2_500_000);
    assert_eq!(full.carryforward_cents, 0);

    // 2. 80% business use on $10,000 asset, taxable income cap $6,000 -> $6,000 Y1 + $2,000 carryforward
    let capped = calculate_us_section_179(1_000_000, 8_000, 600_000).unwrap();
    assert!(capped.qualified);
    assert_eq!(capped.business_cost_cents, 800_000);
    assert_eq!(capped.elected_amount_cents, 800_000);
    assert_eq!(capped.deductible_year1_cents, 600_000);
    assert_eq!(capped.carryforward_cents, 200_000);
    assert_eq!(capped.remaining_basis_cents, 0);

    // 3. 50% business use (must be strictly > 50%) -> disqualified
    let disq = calculate_us_section_179(1_000_000, 5_000, 5_000_000).unwrap();
    assert!(!disq.qualified);
    assert!(disq.disqualified_reason.is_some());
    assert_eq!(disq.deductible_year1_cents, 0);
    assert_eq!(disq.carryforward_cents, 0);

    // 4. Negative taxable income (business loss) -> 0 Y1, full elected carries forward
    let loss_yr = calculate_us_section_179(1_000_000, 10_000, -50_000).unwrap();
    assert!(loss_yr.qualified);
    assert_eq!(loss_yr.deductible_year1_cents, 0);
    assert_eq!(loss_yr.carryforward_cents, 1_000_000);
}

#[test]
fn rpc_fx_settlement_preview_and_assets_depreciation_schedule() {
    // 1. fx.settlementPreview via micros and float rates
    let gain_raw = invoke_json(
        None,
        &json!({
            "method": "fx.settlementPreview",
            "params": {
                "foreignCents": 250_000,
                "invoiceRateMicros": 1_360_000,
                "settlementRateMicros": 1_385_000,
                "foreignCurrency": "USD",
                "homeCurrency": "CAD"
            }
        })
        .to_string(),
    );
    let gain: Value = serde_json::from_str(&gain_raw).unwrap();
    assert_eq!(gain["ok"], true, "{gain}");
    assert_eq!(gain["data"]["bookedHomeCents"], 340_000);
    assert_eq!(gain["data"]["settledHomeCents"], 346_250);
    assert_eq!(gain["data"]["fxGainLossCents"], 6_250);
    assert_eq!(gain["data"]["balanced"], true);

    let loss_raw = invoke_json(
        None,
        &json!({
            "method": "fx.settlementPreview",
            "params": {
                "foreignAmount": 1000.0,
                "invoiceRate": 1.35,
                "settlementRate": 1.31,
                "foreignCurrency": "USD",
                "homeCurrency": "CAD"
            }
        })
        .to_string(),
    );
    let loss: Value = serde_json::from_str(&loss_raw).unwrap();
    assert_eq!(loss["ok"], true, "{loss}");
    assert_eq!(loss["data"]["fxGainLossCents"], -4_000);
    assert_eq!(loss["data"]["fxAccountCode"], "8990");

    // 2. assets.depreciationSchedule for CRA Class 10.1
    let cca_raw = invoke_json(
        None,
        &json!({
            "method": "assets.depreciationSchedule",
            "params": {
                "method": "cca",
                "costCents": 4_500_000,
                "ccaClass": "10.1",
                "purchaseYear": 2026,
                "yearsToProject": 3,
                "halfYearRule": true,
                "marginalTaxRateBps": 3000
            }
        })
        .to_string(),
    );
    let cca: Value = serde_json::from_str(&cca_raw).unwrap();
    assert_eq!(cca["ok"], true, "{cca}");
    assert_eq!(cca["data"]["method"], "cca");
    assert_eq!(cca["data"]["schedule"]["eligibleCostCents"], 3_800_000);
    assert_eq!(cca["data"]["schedule"]["schedule"][0]["ccaDeductionCents"], 570_000);
    assert_eq!(cca["data"]["year1TaxShieldCents"], 171_000);

    // 3. assets.depreciationSchedule for US Section 179
    let s179_raw = invoke_json(
        None,
        &json!({
            "method": "assets.depreciationSchedule",
            "params": {
                "country": "US",
                "cost": 12000.0,
                "businessUsePercent": 75.0,
                "taxableIncomeCap": 5000.0,
                "marginalTaxRateBps": 2400
            }
        })
        .to_string(),
    );
    let s179: Value = serde_json::from_str(&s179_raw).unwrap();
    assert_eq!(s179["ok"], true, "{s179}");
    assert_eq!(s179["data"]["method"], "section179");
    assert_eq!(s179["data"]["section179"]["businessCostCents"], 900_000);
    assert_eq!(s179["data"]["section179"]["deductibleYear1Cents"], 500_000);
    assert_eq!(s179["data"]["section179"]["carryforwardCents"], 400_000);
    assert_eq!(s179["data"]["year1TaxShieldCents"], 120_000);
}

#[test]
fn mod_assets_capsule_tools_probes_locks_and_gl_acquisition() {
    let cap = catalog()
        .into_iter()
        .find(|c| c.spec.id == "mod-assets")
        .expect("mod-assets capsule must load from modules/");
    assert_eq!(cap.spec.content_sha256, sha256_hex(cap.raw_content.as_bytes()));

    let conn = setup_book("b_ast", "CA", "ON", "CAD", 1_000_000);

    // Before install: calculate_asset_depreciation is gated
    let err = call_tool(&conn, "b_ast", "calculate_asset_depreciation", &json!({ "cost": "3000" }), &mcp())
        .unwrap_err();
    assert_eq!(err.code, "TOOL_NOT_AVAILABLE");
    assert!(err.recovery_hint.unwrap().contains("mod-assets"));

    // Install mod-assets
    let inst = call(
        &conn,
        "b_ast",
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": "inst-ast", "module_id": "mod-assets", "operation": "install" }),
    );
    approve(&conn, "b_ast", &inst);

    let tools = available_tools(&conn, "b_ast", &mcp().caller).unwrap();
    let calc_tool = tools.iter().find(|t| t["name"] == "calculate_asset_depreciation").unwrap();
    assert_eq!(calc_tool["origin"], "mod-assets");
    assert_eq!(calc_tool["tier"], 0);
    assert_eq!(calc_tool["annotations"]["readOnlyHint"], true);
    let prop_tool = tools.iter().find(|t| t["name"] == "propose_fixed_asset").unwrap();
    assert_eq!(prop_tool["origin"], "mod-assets");
    assert_eq!(prop_tool["tier"], 1);

    // Tier 0 read-only tool
    let calc = call(
        &conn,
        "b_ast",
        &mcp(),
        "calculate_asset_depreciation",
        json!({ "cost": "4000.00", "cca_class": "50", "purchase_year": 2026, "years": 2, "marginal_tax_rate_bps": 2650 }),
    );
    // Class 50 half-year Y1: 400,000 * 27.5% = 110,000
    assert_eq!(calc["year1DeductionCents"], 110_000);
    assert_eq!(calc["year1TaxShieldCents"], 29_150);

    // Tier 1 propose_fixed_asset (with post_acquisition=true so issuing capitalizes to 1500)
    let staged = call(
        &conn,
        "b_ast",
        &mcp(),
        "propose_fixed_asset",
        json!({
            "idempotency_key": "ast-laptop-1",
            "name": "MacBook Pro 16",
            "purchase_date": "2026-10-15",
            "cost": "4000.00",
            "cca_class": "50",
            "salvage_value": "400.00",
            "post_acquisition": true
        }),
    );
    assert_eq!(staged["card"]["totalCents"], 400_000);
    approve(&conn, "b_ast", &staged);
    let asset_id = staged["details"]["assetId"].as_str().unwrap().to_string();
    assert_eq!(bal(&conn, "b_ast", "1000"), 1_000_000, "draft asset does not hit GL yet");

    // Year-end probe fires on 2026-11-21 (<= 60 days from Dec 31), silent on 2026-06-15
    let mid_year = evaluate_cfo_probes(&conn, "b_ast", "2026-06-15").unwrap();
    assert!(!mid_year.iter().any(|a| a.probe_id == "year_end_depreciation_reminder"));

    let ye_alerts = evaluate_cfo_probes_localized(&conn, "b_ast", "2026-11-21", Some("zh-CN")).unwrap();
    let ast_probe = ye_alerts
        .iter()
        .find(|a| a.probe_id == "year_end_depreciation_reminder")
        .expect("year_end_depreciation_reminder probe should fire");
    assert_eq!(ast_probe.module_id, "mod-assets");
    assert_eq!(ast_probe.amount_cents, 110_000);
    assert!(ast_probe.title.contains("固定资产"));

    // Issue the fixed asset -> posts Dr 1500 / Cr 1000 and locks it
    let tr = call(
        &conn,
        "b_ast",
        &mcp(),
        "propose_document_transition",
        json!({ "idempotency_key": "iss-ast-1", "doc_id": asset_id, "action": "issue" }),
    );
    approve(&conn, "b_ast", &tr);
    assert_eq!(bal(&conn, "b_ast", "1500"), 400_000);
    assert_eq!(bal(&conn, "b_ast", "1000"), 600_000);

    // Locked against direct edit
    let lock_err = call_tool(
        &conn,
        "b_ast",
        "propose_fixed_asset",
        &json!({ "idempotency_key": "edit-locked", "asset_id": asset_id, "name": "Renamed", "cost": "5000.00" }),
        &mcp(),
    )
    .unwrap_err();
    assert_eq!(lock_err.code, "ISSUED_DOCUMENT_LOCKED");

    // Uninstall preserves posted GL history and silences probe
    let uninst = call(
        &conn,
        "b_ast",
        &mcp(),
        "propose_module_toggle",
        json!({ "idempotency_key": "uninst-ast", "module_id": "mod-assets", "operation": "uninstall" }),
    );
    approve(&conn, "b_ast", &uninst);
    assert_eq!(bal(&conn, "b_ast", "1500"), 400_000);
    assert_eq!(bal(&conn, "b_ast", "1000"), 600_000);
    let after_alerts = evaluate_cfo_probes(&conn, "b_ast", "2026-11-21").unwrap();
    assert!(!after_alerts.iter().any(|a| a.probe_id == "year_end_depreciation_reminder"));
}
