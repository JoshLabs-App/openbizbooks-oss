//! End-to-end kernel tests for JoshMoney full feature bring-in:
//! 1. Multi-rate sales tax, net/gross toggle, manual exact tax override & bookKind (operating/asset/loan/equity)
//! 2. Official T2125/Schedule C category catalog & custom category creation with template inheritance
//! 3. Full invoicing (per-line tax rate, prices_include_tax, locale, notes, cost_invoice_id linkage)
//! 4. Contracts & Quotes (`mod-contracts`) + deposit/full conversion to invoice
//! 5. Fine-grained Payroll (hourly/monthly, vacation pay, 8 one-time items, manual tax override, T4/W-2 & legacy upgrade)
//! 6. Contact `metadata_json` passthrough/shallow merge & Employee SIN/SSN plaintext scrubbing

use obb_core::ai_proposals::CallerOrigin;
use obb_core::book_admin::{list_contacts, upsert_contact};
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::jm_catalog::{compute_payroll_year_end_summary, upsert_custom_account};
use obb_core::migrate_joshmoney::upgrade_legacy_joshmoney_modules;
use obb_core::module_docs::{get_module_doc, list_module_docs, upsert_module_doc, UpsertModuleDocInput};
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::ledger_invariants::verify_and_repair_book_invariants;
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn catalog() -> Vec<CatalogCapsule> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    load_capsule_catalog(&root.join("modules")).unwrap()
}

fn setup(country: &str, region: &str) -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    let cur = if country == "US" { "USD" } else { "CAD" };
    create_book_with_defaults(&conn, "b1", "Josh Studio", country, region, cur, true, 1_000_000, NOW).unwrap();
    conn
}

fn owner() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "josh".into() },
        now_iso: NOW.into(),
        device_id: "mac".into(),
        catalog: catalog(),
    }
}

fn owner_do(conn: &DbConn, ctx: &ToolContext, name: &str, mut args: Value) -> Value {
    if args.get("idempotency_key").is_none() {
        let n = conn.query_i64("SELECT COUNT(*) FROM ai_proposals", &[]).unwrap().unwrap_or(0);
        args["idempotency_key"] = json!(format!("idem-{name}-{n}"));
    }
    let staged = call_tool(conn, "b1", name, &args, ctx).unwrap_or_else(|e| panic!("{name} stage failed: {e:?}"));
    if let Some(pid) = staged.get("proposalId").and_then(|v| v.as_str()) {
        call_tool(conn, "b1", "resolve_proposal", &json!({ "proposal_id": pid, "decision": "approve" }), ctx)
            .unwrap_or_else(|e| panic!("{name} approve failed: {e:?}"))
    } else {
        staged
    }
}

fn install(conn: &DbConn, ctx: &ToolContext, module_id: &str) {
    owner_do(conn, ctx, "propose_module_toggle", json!({ "module_id": module_id, "operation": "install" }));
}

#[test]
fn multi_tax_rates_manual_tax_override_book_kinds_and_custom_categories() {
    let conn = setup("CA", "ON");
    let ctx = owner();

    // 1. Official T2125 categories are seeded on book creation; custom category inherits 50% meals rule.
    let created = upsert_custom_account(&conn, "b1", &json!({
        "name": "客户咖啡茶叙",
        "kind": "expense",
        "templateCode": "8523"
    }), "mac", NOW).unwrap();
    let custom_code = created["code"].as_str().unwrap().to_string();
    assert_eq!(created["mealsPercent"], 50);

    // 2. 5% GST-only expense (e.g. out-of-province / Alberta hotel or books) with net + tax (`amount_is_gross: false`)
    let e_net5 = call_tool(&conn, "b1", "propose_expense", &json!({
        "idempotency_key": "exp-net5",
        "amount": "100.00",
        "tax_rate": 0.05,
        "amount_is_gross": false,
        "expense_account": "9200",
        "merchant": "Calgary Hotel"
    }), &ctx).unwrap();
    assert_eq!(e_net5["card"]["subtotalCents"], 10_000);
    assert_eq!(e_net5["card"]["taxCents"], 500);
    assert_eq!(e_net5["card"]["totalCents"], 10_500);
    call_tool(&conn, "b1", "resolve_proposal", &json!({ "proposal_id": e_net5["proposalId"], "decision": "approve" }), &ctx).unwrap();

    // 3. Manual exact tax override (`tax_amount: "4.15"` on a $100.00 gross mixed grocery/tip receipt)
    let e_manual_tax = call_tool(&conn, "b1", "propose_expense", &json!({
        "idempotency_key": "exp-manual-tax",
        "amount": "100.00",
        "tax_amount": "4.15",
        "amount_is_gross": true,
        "expense_account": custom_code,
        "merchant": "Bistro Receipt"
    }), &ctx).unwrap();
    assert_eq!(e_manual_tax["card"]["subtotalCents"], 9_585);
    assert_eq!(e_manual_tax["card"]["taxCents"], 415);
    assert_eq!(e_manual_tax["card"]["totalCents"], 10_000);
    call_tool(&conn, "b1", "resolve_proposal", &json!({ "proposal_id": e_manual_tax["proposalId"], "decision": "approve" }), &ctx).unwrap();

    // 4. Capital asset purchase (`book_kind: "asset"`) posts net to 1500 while still recovering HST in 1200!
    owner_do(&conn, &ctx, "propose_expense", json!({
        "amount": "1130.00",
        "tax_rate": 0.13,
        "amount_is_gross": true,
        "book_kind": "asset",
        "merchant": "Apple Store MacBook"
    }));
    let asset_bal = conn.query_i64("SELECT balance_cents FROM accounts WHERE book_id = 'b1' AND code = '1500'", &[]).unwrap().unwrap();
    assert_eq!(asset_bal, 100_000);

    // 5. Owner equity contribution (`book_kind: "equity"` on income) posts Dr 1000 / Cr 3000 with 0 tax
    owner_do(&conn, &ctx, "propose_income_or_payment", json!({
        "amount": "2000.00",
        "treat_as_new_income": true,
        "book_kind": "equity",
        "memo": "股东注资"
    }));
    let inv = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(inv.ok);
}

#[test]
fn contracts_convert_to_invoices_with_per_line_tax_and_cost_linkage() {
    let conn = setup("CA", "ON");
    let ctx = owner();
    install(&conn, &ctx, "mod-invoicing");
    install(&conn, &ctx, "mod-contracts");

    // 1. Create a contract with mixed per-line tax rates (13% labor + 0% exempt permit fee) & 30% deposit
    let ctr_res = owner_do(&conn, &ctx, "propose_contract", json!({
        "customer": "Maple Kitchens",
        "title": "厨房整体改造合同",
        "date": "2026-11-01",
        "valid_until": "2026-12-15",
        "deposit_bps": 3000,
        "holdback_bps": 1000,
        "scope_of_work": "拆除旧柜、水电改造、安装定制橱柜",
        "terms": "开工付 30% 定金，完工验收结清。",
        "document_locale": "zh",
        "lines": [
            { "description": "橱柜定制与安装", "quantity": 1, "unit_price": "5000.00", "tax_rate": 0.13, "line_note": "含五金" },
            { "description": "市政代缴许可费（免税）", "quantity": 1, "unit_price": "200.00", "tax_rate": 0.0 }
        ]
    }));
    let ctr_id = ctr_res["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let ctr_doc = get_module_doc(&conn, "b1", &ctr_id).unwrap().unwrap();
    // $5,000 + $650 HST + $200 exempt = $5,850 total
    assert_eq!(ctr_doc.subtotal_cents, 520_000);
    assert_eq!(ctr_doc.tax_cents, 65_000);
    assert_eq!(ctr_doc.total_cents, 585_000);

    // 2. Convert 30% deposit to draft invoice
    let dep_inv = owner_do(&conn, &ctx, "convert_contract_to_invoice", json!({
        "contract_id": ctr_id,
        "mode": "deposit",
        "date": "2026-11-02"
    }));
    let inv_id = dep_inv["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let inv_doc = get_module_doc(&conn, "b1", &inv_id).unwrap().unwrap();
    // 30% of 520,000 = 156,000 subtotal; 30% of 500,000 * 13% = 19,500 tax; total = 175,500
    assert_eq!(inv_doc.subtotal_cents, 156_000);
    assert_eq!(inv_doc.tax_cents, 19_500);
    assert_eq!(inv_doc.total_cents, 175_500);

    // 3. Link a material cost receipt directly to this invoice & contract
    owner_do(&conn, &ctx, "propose_expense", json!({
        "amount": "565.00",
        "tax_rate": 0.13,
        "expense_account": "9130",
        "merchant": "Home Depot",
        "cost_invoice_id": inv_id,
        "contract_id": ctr_id
    }));
    let linked = call_tool(&conn, "b1", "query_ledger", &json!({
        "scope": "transactions",
        "cost_invoice_id": inv_id,
        "contract_id": ctr_id
    }), &ctx).unwrap();
    assert_eq!(linked["count"], 1);
    assert_eq!(linked["items"][0]["totalCents"], 56_500);
    assert_eq!(linked["items"][0]["taxCents"], 6_500);
}

#[test]
fn fine_grained_payroll_and_t4_year_end_summary() {
    let conn = setup("CA", "ON");
    let ctx = owner();
    install(&conn, &ctx, "mod-payroll");

    // 1. Hourly employee with 4% vacation rate & TD1
    let emp = owner_do(&conn, &ctx, "propose_employee", json!({
        "name": "Alex Chen",
        "province": "ON",
        "sin": "123456789",
        "pay_type": "hourly",
        "hourly_rate": "35.00",
        "default_hours": 80,
        "frequency": "biweekly",
        "vacation_rate_early": 4.0,
        "hire_date": "2025-05"
    }));
    let emp_id = emp["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    // 2. Pay run with 80h + $200 bonus + auto 4% vacation pay, then issue
    let run = owner_do(&conn, &ctx, "propose_pay_run", json!({
        "pay_date": "2026-11-15",
        "period_start": "2026-11-01",
        "period_end": "2026-11-14",
        "entries": [{
            "employee_id": emp_id,
            "pay_type": "hourly",
            "hours": 80.0,
            "bonus_pay": "200.00"
        }]
    }));
    let run_id = run["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let run_doc = get_module_doc(&conn, "b1", &run_id).unwrap().unwrap();
    // Base = 80 * $35 = $2,800.00; Vacation 4% = $112.00; Bonus = $200.00 -> Gross = $3,112.00 (311,200c)
    assert_eq!(run_doc.payload["grossCents"], 311_200);

    owner_do(&conn, &ctx, "propose_document_transition", json!({ "doc_id": run_id, "action": "issue" }));

    // 3. Pay a real subcontractor contact ($1,200) + $300 refund credit -> net $900; plus an unassigned 9110 expense that MUST be excluded
    let mike = upsert_contact(&conn, "b1", &json!({
        "name": "Mike Plumbing Subcontract",
        "role": "contractor",
        "isContractor": true
    }), "mac", NOW).unwrap();
    let mike_id = mike["id"].as_str().unwrap().to_string();
    owner_do(&conn, &ctx, "propose_expense", json!({
        "amount": "1200.00",
        "tax_rate": 0.0,
        "expense_account": "9110",
        "merchant": "Mike Plumbing Subcontract",
        "contact_id": mike_id,
        "date": "2026-11-18"
    }));
    // Post a $300 refund credit on 9110 for Mike Plumbing
    let je: obb_core::ledger_db::JournalEntryInput = serde_json::from_value(json!({
        "id": "tx-mike-refund",
        "bookId": "b1",
        "date": "2026-11-19",
        "entryKind": "adjustment",
        "memo": "Subcontractor refund",
        "contactId": mike_id,
        "lines": [
            { "account": "1000", "debitCents": 30_000, "creditCents": 0, "contactId": mike_id },
            { "account": "9110", "debitCents": 0, "creditCents": 30_000, "contactId": mike_id }
        ]
    })).unwrap();
    obb_core::ledger_db::post_journal_entry(&conn, &je, "mac", NOW, false).unwrap();
    // Unassigned 9110 expense (no contact) MUST NOT be fabricated into a fake contractor
    owner_do(&conn, &ctx, "propose_expense", json!({
        "amount": "800.00",
        "tax_rate": 0.0,
        "expense_account": "9110",
        "merchant": "Walk-in helper",
        "date": "2026-11-19"
    }));

    // 4. Year-end T4 + T5018 summary & unified legacy upgrade smoke check
    let t4 = compute_payroll_year_end_summary(&conn, "b1", 2026).unwrap();
    assert_eq!(t4["formType"], "T4");
    assert_eq!(t4["totals"]["grossCents"], 311_200);
    assert_eq!(t4["employees"][0]["sinMasked"], "***-***-789");
    assert_eq!(t4["contractors"].as_array().unwrap().len(), 1);
    assert_eq!(t4["contractors"][0]["paidCents"], 90_000);
    assert_eq!(t4["contractors"][0]["requiresFiling"], true);

    let upg = upgrade_legacy_joshmoney_modules(&conn, "b1", None, "mac", NOW, true).unwrap();
    assert_eq!(upg.dry_run, true);
}

#[test]
fn t2_t3_security_caps_contract_overbilling_and_book_kind_guards() {
    let conn = setup("CA", "ON");
    let ctx = owner();
    install(&conn, &ctx, "mod-payroll");
    install(&conn, &ctx, "mod-invoicing");
    install(&conn, &ctx, "mod-contracts");

    // 1. UTF-8 Chinese placeholder SIN MUST NOT panic, and high-earner T4 Box 24/26 MUST cap at annual limits
    let emp_cn = owner_do(&conn, &ctx, "propose_employee", json!({
        "name": "高薪测试",
        "province": "ON",
        "sin": "待补充税号",
        "pay_type": "monthly",
        "gross_pay": "100000.00",
        "frequency": "monthly"
    }));
    let emp_cn_id = emp_cn["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let run_hi = owner_do(&conn, &ctx, "propose_pay_run", json!({
        "pay_date": "2026-11-15",
        "entries": [{ "employee_id": emp_cn_id, "gross_pay": "100000.00" }]
    }));
    let run_hi_id = run_hi["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    owner_do(&conn, &ctx, "propose_document_transition", json!({ "doc_id": run_hi_id, "action": "issue" }));
    let t4 = compute_payroll_year_end_summary(&conn, "b1", 2026).unwrap();
    assert_eq!(t4["employees"][0]["sinMasked"], "***-***-充税号");
    let boxes = t4["employees"][0]["boxes"].as_array().unwrap();
    let box_val = |code: &str| boxes.iter().find(|b| b["box"] == code).unwrap()["cents"].as_i64().unwrap();
    assert_eq!(box_val("14"), 10_000_000);
    assert_eq!(box_val("24"), 6_890_000); // EI insurable capped at $68,900
    assert_eq!(box_val("26"), 7_460_000); // CPP pensionable capped at YMPE $74,600

    // 2. Non-operating income (loan / equity / asset) MUST NOT post to 4000 even if revenue_account="4000" is sent
    owner_do(&conn, &ctx, "propose_income_or_payment", json!({
        "amount": "50000.00",
        "treat_as_new_income": true,
        "book_kind": "loan",
        "revenue_account": "4000",
        "memo": "银行贷款"
    }));
    let rev_4000 = conn.query_i64("SELECT balance_cents FROM accounts WHERE book_id = 'b1' AND code = '4000'", &[]).unwrap().unwrap();
    let loan_2400 = conn.query_i64("SELECT balance_cents FROM accounts WHERE book_id = 'b1' AND code = '2400'", &[]).unwrap().unwrap();
    assert_eq!(rev_4000, 0);
    assert_eq!(loan_2400, 5_000_000);

    // 3. Contract with qty=100 & fixed depositCents: no rounding amplification, writes back convertedInvoiceIds, blocks overbilling
    let ctr = owner_do(&conn, &ctx, "propose_contract", json!({
        "customer": "Big Qty Corp",
        "title": "批量瓷砖工程",
        "date": "2026-11-01",
        "deposit_cents": 100_000, // exact $1,000 fixed deposit
        "lines": [
            { "description": "瓷砖", "quantity": 100, "unit_price": "33.33", "tax_rate": 0.13 }
        ]
    }));
    let ctr_id = ctr["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let inv1 = owner_do(&conn, &ctx, "convert_contract_to_invoice", json!({
        "contract_id": ctr_id,
        "mode": "deposit",
        "date": "2026-11-02"
    }));
    let inv1_id = inv1["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let inv1_doc = get_module_doc(&conn, "b1", &inv1_id).unwrap().unwrap();
    assert_eq!(inv1_doc.total_cents, 100_000); // exact $1,000.00 deposit
    let ctr_after = get_module_doc(&conn, "b1", &ctr_id).unwrap().unwrap();
    let conv_ids = ctr_after.payload["convertedInvoiceIds"].as_array().unwrap();
    assert!(conv_ids.iter().any(|v| v.as_str() == Some(inv1_id.as_str())));
    // Converting 100% full on top of already-billed $1,000 MUST be blocked by CONTRACT_OVERBILLED
    let over_err = call_tool(&conn, "b1", "convert_contract_to_invoice", &json!({
        "idempotency_key": "overbill-1",
        "contract_id": ctr_id,
        "mode": "full",
        "date": "2026-11-03"
    }), &ctx).unwrap_err();
    assert_eq!(over_err.code, "CONTRACT_OVERBILLED");

    // 4. Unified legacy migration strips plaintext SIN & SSN from payload_json and oplog
    let src = json!({
        "tables": {
            "employees": [{ "id": "e1", "name": "Legacy Emp", "sin": "999888777", "ssn": "123-45-6789", "pay_rate": 4000, "province": "ON", "active": 1 }]
        }
    });
    let rep = upgrade_legacy_joshmoney_modules(&conn, "b1", Some(&src), "mac", NOW, false).unwrap();
    assert_eq!(rep.employees_imported, 1);
    let emp_payload = conn.query_string("SELECT payload_json FROM jm_module_docs WHERE id = 'jm-emp:e1'", &[]).unwrap().unwrap();
    assert!(!emp_payload.contains("999888777"));
    assert!(!emp_payload.contains("123-45-6789"));
    let oplog_dump = conn.query_json_rows("SELECT payload_json FROM jm_oplog WHERE book_id = 'b1'", &[]).unwrap();
    for row in oplog_dump {
        let s = Value::Object(row).to_string();
        assert!(!s.contains("999888777"));
        assert!(!s.contains("123-45-6789"));
    }
    let legacy_dump = conn.query_json_rows("SELECT payload_json FROM jm_legacy_records WHERE book_id = 'b1'", &[]).unwrap();
    assert!(!legacy_dump.is_empty());
    for row in legacy_dump {
        let s = Value::Object(row).to_string();
        assert!(!s.contains("999888777"), "jm_legacy_records leaked raw SIN");
        assert!(!s.contains("123-45-6789"), "jm_legacy_records leaked raw SSN");
    }
    let snap = obb_core::oplog_sync::export_book_snapshot(&conn, "b1", 0).unwrap();
    let snap_str = serde_json::to_string(&snap).unwrap();
    assert!(!snap_str.contains("999888777"), "cloud snapshot leaked raw SIN");
    assert!(!snap_str.contains("123-45-6789"), "cloud snapshot leaked raw SSN");
}

#[test]
fn contact_metadata_json_passthrough_shallow_merge_and_oplog_sync() {
    let conn = setup("CA", "ON");

    // 1. Create with metadata object containing merchantNote + nested profile
    let created = upsert_contact(&conn, "b1", &json!({
        "name": "Maple Cabinetry Ltd",
        "role": "customer",
        "phone": "416-555-0101",
        "address": "100 King St W, Toronto, ON",
        "metadata": {
            "merchantNote": "熟客九折，门禁 #204",
            "profile": { "tier": "vip", "parking": "rear" }
        }
    }), "mac", NOW).unwrap();
    let cid = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["metadata"]["merchantNote"], "熟客九折，门禁 #204");
    assert_eq!(created["metadata"]["profile"]["tier"], "vip");
    assert_eq!(created["merchantNote"], "熟客九折，门禁 #204");

    // 2. list_contacts returns metadata object & merchantNote
    let listed = list_contacts(&conn, "b1", Some("Maple"), Some("customer")).unwrap();
    let c0 = &listed["contacts"][0];
    assert_eq!(c0["id"], cid);
    assert_eq!(c0["metadata"]["merchantNote"], "熟客九折，门禁 #204");
    assert_eq!(c0["metadata"]["profile"]["parking"], "rear");

    // 3. Updating phone without passing metadata preserves existing metadata_json intact
    let upd_phone = upsert_contact(&conn, "b1", &json!({
        "id": cid,
        "name": "Maple Cabinetry Ltd",
        "role": "customer",
        "phone": "416-555-9999",
        "address": "100 King St W, Toronto, ON"
    }), "mac", NOW).unwrap();
    assert_eq!(upd_phone["phone"], "416-555-9999");
    assert_eq!(upd_phone["metadata"]["merchantNote"], "熟客九折，门禁 #204");
    assert_eq!(upd_phone["metadata"]["profile"]["tier"], "vip");

    // 4. Updating with partial metadata shallow-merges into existing metadata_json
    let upd_meta = upsert_contact(&conn, "b1", &json!({
        "id": cid,
        "name": "Maple Cabinetry Ltd",
        "role": "customer",
        "phone": "416-555-9999",
        "metadata": {
            "merchantNote": "周三送货优先",
            "gateCode": "8899"
        }
    }), "mac", NOW).unwrap();
    assert_eq!(upd_meta["metadata"]["merchantNote"], "周三送货优先");
    assert_eq!(upd_meta["metadata"]["gateCode"], "8899");
    assert_eq!(upd_meta["metadata"]["profile"]["tier"], "vip");
    assert_eq!(upd_meta["merchantNote"], "周三送货优先");

    // 5. Passing null removes a metadata key; top-level merchantNote alias also merges cleanly
    let upd_clear = upsert_contact(&conn, "b1", &json!({
        "id": cid,
        "name": "Maple Cabinetry Ltd",
        "role": "customer",
        "merchantNote": "老板私密备注",
        "metadata": { "gateCode": null }
    }), "mac", NOW).unwrap();
    assert!(upd_clear["metadata"].get("gateCode").is_none());
    assert_eq!(upd_clear["metadata"]["merchantNote"], "老板私密备注");
    assert_eq!(upd_clear["metadata"]["profile"]["tier"], "vip");

    // 6. Non-object metadata is rejected cleanly
    let bad_err = upsert_contact(&conn, "b1", &json!({
        "id": cid,
        "name": "Maple Cabinetry Ltd",
        "role": "customer",
        "metadata": "not-an-object"
    }), "mac", NOW).unwrap_err();
    assert_eq!(bad_err.code, "INVALID_INPUT");

    // 7. OpLog records the contact mutation with updated metadata_json for cross-device sync
    let oplog = conn.query_json_rows(
        "SELECT payload_json FROM jm_oplog WHERE book_id = 'b1' AND entity_type = 'contact' AND entity_id = ?",
        &[cid.as_str().into()],
    ).unwrap();
    assert!(!oplog.is_empty());
    let latest_op = Value::Object(oplog.last().unwrap().clone()).to_string();
    assert!(latest_op.contains("老板私密备注"));
}

#[test]
fn employee_sin_ssn_plaintext_scrubbing_across_write_read_and_sync() {
    let conn = setup("CA", "ON");
    let ctx = owner();
    install(&conn, &ctx, "mod-payroll");

    // 1. propose_employee with 9-digit SIN and US SSN strips plaintext before staging, storage, oplog, and snapshot
    let emp_ca = owner_do(&conn, &ctx, "propose_employee", json!({
        "name": "Jordan Lee",
        "province": "ON",
        "sin": "519-824-736",
        "gross_pay": "4000.00",
        "frequency": "biweekly"
    }));
    let emp_ca_id = emp_ca["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let emp_us = owner_do(&conn, &ctx, "propose_employee", json!({
        "name": "Sam Taylor",
        "country": "US",
        "state": "NY",
        "ssn": "987-65-4321",
        "gross_pay": "5000.00",
        "frequency": "biweekly"
    }));
    let emp_us_id = emp_us["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    // Verify view returns only masked/last3 + hasSinOnFile, with no raw sin/ssn keys
    let doc_ca = get_module_doc(&conn, "b1", &emp_ca_id).unwrap().unwrap();
    assert_eq!(doc_ca.payload["hasSinOnFile"], true);
    assert_eq!(doc_ca.payload["sinLast3"], "736");
    assert_eq!(doc_ca.payload["sinMasked"], "***-***-736");
    assert!(doc_ca.payload.get("sin").is_none());
    assert!(doc_ca.payload.get("ssn").is_none());

    let doc_us = get_module_doc(&conn, "b1", &emp_us_id).unwrap().unwrap();
    assert_eq!(doc_us.payload["hasSinOnFile"], true);
    assert_eq!(doc_us.payload["sinLast3"], "321");
    assert_eq!(doc_us.payload["sinMasked"], "***-***-321");
    assert!(doc_us.payload.get("sin").is_none());
    assert!(doc_us.payload.get("ssn").is_none());

    // 2. Editing employee without re-typing SIN (omitted or empty) preserves existing sinLast3/hasSinOnFile
    owner_do(&conn, &ctx, "propose_employee", json!({
        "employee_id": emp_ca_id,
        "name": "Jordan Lee",
        "province": "ON",
        "phone": "416-555-1212",
        "sin": "",
        "gross_pay": "4200.00",
        "frequency": "biweekly"
    }));
    let doc_ca_edited = get_module_doc(&conn, "b1", &emp_ca_id).unwrap().unwrap();
    assert_eq!(doc_ca_edited.payload["hasSinOnFile"], true);
    assert_eq!(doc_ca_edited.payload["sinLast3"], "736");
    assert_eq!(doc_ca_edited.payload["sinMasked"], "***-***-736");
    assert_eq!(doc_ca_edited.payload["phone"], "416-555-1212");

    // 3. Echoing masked SIN string back on edit preserves sinLast3 cleanly
    owner_do(&conn, &ctx, "propose_employee", json!({
        "employee_id": emp_ca_id,
        "name": "Jordan Lee",
        "province": "ON",
        "sin": "***-***-736",
        "gross_pay": "4200.00",
        "frequency": "biweekly"
    }));
    let doc_ca_echo = get_module_doc(&conn, "b1", &emp_ca_id).unwrap().unwrap();
    assert_eq!(doc_ca_echo.payload["sinLast3"], "736");
    assert_eq!(doc_ca_echo.payload["sinMasked"], "***-***-736");

    // 4. Explicit clear_sin removes stored mask & flag
    owner_do(&conn, &ctx, "propose_employee", json!({
        "employee_id": emp_us_id,
        "name": "Sam Taylor",
        "country": "US",
        "state": "NY",
        "clear_sin": true,
        "gross_pay": "5000.00",
        "frequency": "biweekly"
    }));
    let doc_us_cleared = get_module_doc(&conn, "b1", &emp_us_id).unwrap().unwrap();
    assert_eq!(doc_us_cleared.payload["hasSinOnFile"], false);
    assert!(doc_us_cleared.payload["sinLast3"].is_null());
    assert!(doc_us_cleared.payload["sinMasked"].is_null());

    // 5. Defense-in-depth: direct upsert_module_doc scrubs plaintext SIN before DB & OpLog
    let direct = upsert_module_doc(&conn, &UpsertModuleDocInput {
        id: "emp-direct-1".into(),
        book_id: "b1".into(),
        module_id: "mod-payroll".into(),
        doc_type: "employee".into(),
        doc_number: "EMP-999".into(),
        doc_date: "2026-11-21".into(),
        due_date: None,
        contact_id: None,
        subtotal_cents: 0,
        tax_cents: 0,
        total_cents: 0,
        currency: "CAD".into(),
        summary: "Direct emp".into(),
        drive_file_id: None,
        payload: json!({ "name": "Direct Emp", "sin": "444555666", "grossPayCents": 300_000 }),
        require_enabled_module: true,
    }, "mac", NOW, true).unwrap();
    assert_eq!(direct.payload["hasSinOnFile"], true);
    assert_eq!(direct.payload["sinLast3"], "666");
    assert_eq!(direct.payload["sinMasked"], "***-***-666");
    assert!(direct.payload.get("sin").is_none());

    // 6. Defense-in-depth: pre-patch legacy DB row containing plaintext sin is scrubbed on read
    conn.execute(
        r#"INSERT INTO jm_module_docs
           (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
            doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
            currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
           VALUES ('emp-prepatch', 'b1', 'mod-payroll', 'employee', 'EMP-OLD', 'draft', 0, 0,
                   '2026-01-01', NULL, NULL, 0, 0, 0, 0, 'CAD', 'Old emp', NULL, NULL,
                   '{"name":"Old Emp","sin":"777888999"}', ?, ?)"#,
        &[NOW.into(), NOW.into()],
    ).unwrap();
    let old_view = get_module_doc(&conn, "b1", "emp-prepatch").unwrap().unwrap();
    assert_eq!(old_view.payload["hasSinOnFile"], true);
    assert_eq!(old_view.payload["sinLast3"], "999");
    assert_eq!(old_view.payload["sinMasked"], "***-***-999");
    assert!(old_view.payload.get("sin").is_none());
    let listed = list_module_docs(&conn, "b1", Some("mod-payroll"), None).unwrap();
    for d in &listed {
        if d.doc_type == "employee" {
            let s = d.payload.to_string();
            assert!(!s.contains("519-824-736"));
            assert!(!s.contains("987-65-4321"));
            assert!(!s.contains("444555666"));
            assert!(!s.contains("777888999"));
        }
    }

    // 7. Zero plaintext leakage across ai_proposals, jm_module_docs (written rows), jm_oplog, and cloud snapshot
    for secret in ["519-824-736", "987-65-4321", "444555666"] {
        for row in conn.query_json_rows("SELECT payload_json FROM ai_proposals WHERE book_id = 'b1'", &[]).unwrap() {
            assert!(!Value::Object(row).to_string().contains(secret), "ai_proposals leaked {secret}");
        }
        for row in conn.query_json_rows("SELECT payload_json FROM jm_module_docs WHERE book_id = 'b1' AND id != 'emp-prepatch'", &[]).unwrap() {
            assert!(!Value::Object(row).to_string().contains(secret), "jm_module_docs leaked {secret}");
        }
        for row in conn.query_json_rows("SELECT payload_json FROM jm_oplog WHERE book_id = 'b1'", &[]).unwrap() {
            assert!(!Value::Object(row).to_string().contains(secret), "jm_oplog leaked {secret}");
        }
    }
    conn.execute("DELETE FROM jm_module_docs WHERE id = 'emp-prepatch'", &[]).unwrap();
    let snap_str = serde_json::to_string(&obb_core::oplog_sync::export_book_snapshot(&conn, "b1", 0).unwrap()).unwrap();
    for secret in ["519-824-736", "987-65-4321", "444555666"] {
        assert!(!snap_str.contains(secret), "cloud snapshot leaked {secret}");
    }
}
