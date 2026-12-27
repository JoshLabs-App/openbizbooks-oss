//! 用途：验证阶段 2A 内核新契约（drive.attachTransaction、propose_income_or_payment 收入查重/盲核销、ledger.amendStandaloneJournal 与 local: 前缀防死链）。

use obb_core::ai_proposals::CallerOrigin;
use obb_core::cfo_export::generate_cpa_export_bundle;
use obb_core::cfo_probes::evaluate_cfo_probes_localized;
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, verify_and_repair_book_invariants,
};
use obb_core::oplog_sync::pending_push_ops;
use obb_core::period_close::{close_accounting_period, evaluate_month_end_checklist};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{call_tool, ToolContext};
use serde_json::{json, Value};

const NOW: &str = "2026-11-22T12:00:00Z";

fn rpc(path: &str, method: &str, params: Value) -> Value {
    let raw = invoke_json(Some(path), &json!({ "method": method, "params": params }).to_string());
    serde_json::from_str(&raw).expect("valid rpc json")
}

fn temp_db_path(tag: &str) -> String {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let p = std::env::temp_dir().join(format!("obb_direct_entry_{tag}_{ts}.sqlite"));
    let _ = std::fs::remove_file(&p);
    p.to_string_lossy().to_string()
}

fn owner_ctx() -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner {
            actor_id: "owner".to_string(),
        },
        now_iso: NOW.to_string(),
        device_id: "dev1".to_string(),
        catalog: vec![obb_core::capsule_loader::load_capsule_dir(std::path::Path::new(
            "../../modules/mod-invoicing",
        ))
        .expect("load mod-invoicing")],
    }
}

fn approve(conn: &DbConn, ctx: &ToolContext, staged: &Value) -> Value {
    let pid = staged["proposalId"].as_str().expect("proposalId");
    call_tool(
        conn,
        "b1",
        "resolve_proposal",
        &json!({ "proposal_id": pid, "decision": "approve" }),
        ctx,
    )
    .expect("approve")
}

#[test]
fn drive_attach_transaction_updates_tx_oplog_and_registry_and_rejects_missing() {
    let db_path = temp_db_path("drive_attach");
    assert_eq!(
        rpc(
            &db_path,
            "book.create",
            json!({
                "bookId": "b1",
                "name": "Test Co",
                "country": "CA",
                "region": "ON",
                "currency": "CAD",
                "taxRegistered": true,
                "openingBankCents": 100_000,
                "now": NOW
            })
        )["ok"],
        true
    );

    // Stage and approve a standalone expense with a local: receipt placeholder
    let staged = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "propose_expense",
            "arguments": {
                "idempotency_key": "exp-local-1",
                "amount": "150.00",
                "date": "2026-11-10",
                "merchant": "Staples",
                "drive_file_id": "local:rec_001"
            },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    assert_eq!(staged["ok"], true);
    let resolved = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "resolve_proposal",
            "arguments": { "proposal_id": staged["data"]["proposalId"], "decision": "approve" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    assert_eq!(resolved["ok"], true);
    let tx_id = resolved["data"]["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    // Missing txId or wrong bookId -> TRANSACTION_NOT_FOUND
    let err_missing = rpc(
        &db_path,
        "drive.attachTransaction",
        json!({
            "bookId": "b1",
            "txId": "tx:does_not_exist",
            "driveFileId": "gdrive_xyz",
            "now": NOW,
            "deviceId": "dev1"
        }),
    );
    assert_eq!(err_missing["ok"], false);
    assert_eq!(err_missing["errorDetail"]["code"], "TRANSACTION_NOT_FOUND");

    let err_wrong_book = rpc(
        &db_path,
        "drive.attachTransaction",
        json!({
            "bookId": "other_book",
            "txId": tx_id,
            "driveFileId": "gdrive_xyz",
            "now": NOW,
            "deviceId": "dev1"
        }),
    );
    assert_eq!(err_wrong_book["ok"], false);
    assert_eq!(err_wrong_book["errorDetail"]["code"], "TRANSACTION_NOT_FOUND");

    // Backfill with real Drive file ID + registry metadata
    let attached = rpc(
        &db_path,
        "drive.attachTransaction",
        json!({
            "bookId": "b1",
            "txId": tx_id,
            "driveFileId": "gdrive_real_001",
            "localName": "rec_001.jpg",
            "rootKind": "Receipts",
            "sha256": "abc123deadbeef",
            "folderPath": "2026/11",
            "fileName": "2026-11-10_Staples.jpg",
            "now": "2026-11-22T12:05:00Z",
            "deviceId": "ios-phone"
        }),
    );
    assert_eq!(attached["ok"], true, "{attached}");
    assert_eq!(attached["data"]["attached"], true);
    assert_eq!(attached["data"]["driveFileId"], "gdrive_real_001");
    assert_eq!(attached["data"]["previousDriveFileId"], "local:rec_001");
    assert_eq!(attached["data"]["driveRegistryRecorded"], true);
    assert!(attached["data"]["opId"].as_str().unwrap().starts_with("op_"));

    // Registry lookup works
    let lookup = rpc(
        &db_path,
        "drive.lookupFileId",
        json!({ "localName": "rec_001.jpg" }),
    );
    assert_eq!(lookup["data"]["driveFileId"], "gdrive_real_001");

    // OpLog contains upsert with new drive_file_id
    let conn = DbConn::open(&db_path).unwrap();
    let ops = pending_push_ops(&conn, Some("b1"), 50).unwrap();
    let last_tx_op = ops
        .iter()
        .rev()
        .find(|o| o.entity_type == "transaction" && o.entity_id == tx_id)
        .expect("transaction oplog entry");
    assert_eq!(last_tx_op.operation, "upsert");
    assert_eq!(last_tx_op.payload["row"]["drive_file_id"], "gdrive_real_001");

    let _ = std::fs::remove_file(&db_path);
}

#[test]
fn propose_income_detects_same_day_duplicates_and_marks_blind_invoice_match() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Studio", "CA", "ON", "CAD", true, 50_000, NOW).unwrap();
    let ctx = owner_ctx();

    // 1. Standalone income same-day duplicate detection
    let inc1 = call_tool(
        &conn,
        "b1",
        "propose_income_or_payment",
        &json!({
            "idempotency_key": "inc-dup-1",
            "amount": "226.00",
            "date": "2026-11-15",
            "customer": "Walk-in",
            "memo": "Cash sale"
        }),
        &ctx,
    )
    .unwrap();
    let p1 = obb_core::ai_proposals::get_proposal(&conn, "b1", inc1["proposalId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert!(p1.payload.get("sameDayMatches").is_none());
    approve(&conn, &ctx, &inc1);

    // Stage second income with same date & total -> payload.sameDayMatches populated!
    let inc2 = call_tool(
        &conn,
        "b1",
        "propose_income_or_payment",
        &json!({
            "idempotency_key": "inc-dup-2",
            "amount": "226.00",
            "date": "2026-11-15",
            "memo": "Another sale"
        }),
        &ctx,
    )
    .unwrap();
    let p2 = obb_core::ai_proposals::get_proposal(&conn, "b1", inc2["proposalId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let matches = p2.payload["sameDayMatches"].as_array().expect("sameDayMatches array");
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["totalCents"], 22_600);
    assert_eq!(matches[0]["expenseCode"], "4000");
    assert_eq!(matches[0]["paymentCode"], "1000");

    // Different date -> no sameDayMatches
    let inc3 = call_tool(
        &conn,
        "b1",
        "propose_income_or_payment",
        &json!({
            "idempotency_key": "inc-dup-3",
            "amount": "226.00",
            "date": "2026-11-16",
            "memo": "Next day sale"
        }),
        &ctx,
    )
    .unwrap();
    let p3 = obb_core::ai_proposals::get_proposal(&conn, "b1", inc3["proposalId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert!(p3.payload.get("sameDayMatches").is_none());

    // 2. Blind invoice match marking when mod-invoicing is enabled
    let mod_toggle = call_tool(
        &conn,
        "b1",
        "propose_module_toggle",
        &json!({
            "idempotency_key": "inst-inv",
            "module_id": "mod-invoicing",
            "operation": "install"
        }),
        &ctx,
    )
    .unwrap();
    approve(&conn, &ctx, &mod_toggle);

    let inv = call_tool(
        &conn,
        "b1",
        "propose_invoice",
        &json!({
            "idempotency_key": "inv-1",
            "customer": "Acme Corp",
            "date": "2026-11-01",
            "lines": [{ "description": "Design", "quantity": 1, "unit_price": "300.00" }]
        }),
        &ctx,
    )
    .unwrap();
    let inv_id = inv["details"]["invoiceId"].as_str().unwrap().to_string();
    approve(&conn, &ctx, &inv);
    let issue = call_tool(
        &conn,
        "b1",
        "propose_document_transition",
        &json!({ "idempotency_key": "iss-1", "doc_id": inv_id, "action": "issue" }),
        &ctx,
    )
    .unwrap();
    approve(&conn, &ctx, &issue);

    // Amount-only match (no invoice_id, no customer) -> blindInvoiceMatch: true in both extra & payload!
    let blind = call_tool(
        &conn,
        "b1",
        "propose_income_or_payment",
        &json!({
            "idempotency_key": "pay-blind",
            "amount": "339.00",
            "date": "2026-11-18"
        }),
        &ctx,
    )
    .unwrap();
    assert_eq!(blind["details"]["kind"], "invoice_payment");
    assert_eq!(blind["details"]["blindInvoiceMatch"], true);
    let p_blind =
        obb_core::ai_proposals::get_proposal(&conn, "b1", blind["proposalId"].as_str().unwrap())
            .unwrap()
            .unwrap();
    assert_eq!(p_blind.payload["blindInvoiceMatch"], true);

    // Explicit customer match -> NOT blind
    let named = call_tool(
        &conn,
        "b1",
        "propose_income_or_payment",
        &json!({
            "idempotency_key": "pay-named",
            "amount": "339.00",
            "customer": "Acme",
            "date": "2026-11-18"
        }),
        &ctx,
    )
    .unwrap();
    assert_eq!(named["details"]["kind"], "invoice_payment");
    assert!(named["details"].get("blindInvoiceMatch").is_none());
    let p_named =
        obb_core::ai_proposals::get_proposal(&conn, "b1", named["proposalId"].as_str().unwrap())
            .unwrap()
            .unwrap();
    assert!(p_named.payload.get("blindInvoiceMatch").is_none());

    // Explicit invoice_id match -> NOT blind
    let explicit = call_tool(
        &conn,
        "b1",
        "propose_income_or_payment",
        &json!({
            "idempotency_key": "pay-explicit",
            "amount": "339.00",
            "invoice_id": inv_id,
            "date": "2026-11-18"
        }),
        &ctx,
    )
    .unwrap();
    assert!(explicit["details"].get("blindInvoiceMatch").is_none());
}

#[test]
fn ledger_amend_standalone_journal_recomputes_balances_preserves_receipt_and_enforces_locks() {
    let db_path = temp_db_path("amend_journal");
    rpc(
        &db_path,
        "book.create",
        json!({
            "bookId": "b1",
            "name": "Amend Co",
            "country": "CA",
            "region": "ON",
            "currency": "CAD",
            "taxRegistered": true,
            "openingBankCents": 100_000,
            "now": NOW
        }),
    );

    // 1. Post standalone expense $113.00 (13% HST = $13.00, net $100.00) on 9270 / 1000 with receipt
    let staged_exp = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "propose_expense",
            "arguments": {
                "idempotency_key": "amend-exp-1",
                "amount": "113.00",
                "date": "2026-11-10",
                "merchant": "Cafe",
                "expense_account": "9270",
                "payment_account": "1000",
                "drive_file_id": "local:rec_cafe_1"
            },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let exp_res = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "resolve_proposal",
            "arguments": { "proposal_id": staged_exp["data"]["proposalId"], "decision": "approve" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let exp_tx_id = exp_res["data"]["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    // Amend category (9270 -> 8523), payment (1000 -> 2000), memo, keeping amount & drive_file_id
    let amend1 = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({
            "bookId": "b1",
            "txId": exp_tx_id,
            "expenseAccount": "8523",
            "paymentAccount": "2000",
            "memo": "Client coffee",
            "now": "2026-11-22T12:10:00Z",
            "deviceId": "dev1"
        }),
    );
    assert_eq!(amend1["ok"], true, "{amend1}");
    assert_eq!(amend1["data"]["amended"], true);
    assert_eq!(amend1["data"]["totalCents"], 11_300);
    assert_eq!(amend1["data"]["taxCents"], 1_300);
    assert_eq!(amend1["data"]["subtotalCents"], 10_000);
    assert_eq!(amend1["data"]["driveFileId"], "local:rec_cafe_1");
    assert_eq!(amend1["data"]["accountCode"], "8523");
    assert_eq!(amend1["data"]["paymentAccountCode"], "2000");

    // Amend amount to $226.00 (recomputes 13% HST = $26.00, net $200.00)
    let amend2 = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({
            "bookId": "b1",
            "txId": exp_tx_id,
            "amountCents": 22_600,
            "now": "2026-11-22T12:15:00Z",
            "deviceId": "dev1"
        }),
    );
    assert_eq!(amend2["ok"], true, "{amend2}");
    assert_eq!(amend2["data"]["totalCents"], 22_600);
    assert_eq!(amend2["data"]["taxCents"], 2_600);
    assert_eq!(amend2["data"]["subtotalCents"], 20_000);
    assert_eq!(amend2["data"]["driveFileId"], "local:rec_cafe_1");

    // Verify account balances + invariants
    let conn = DbConn::open(&db_path).unwrap();
    let inv = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(inv.ok, "invariants violated: {:?}", inv.violations);
    let bals = rpc(&db_path, "ledger.accountBalances", json!({ "bookId": "b1" }));
    let bal_of = |code: &str| -> i64 {
        bals["data"]["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["code"] == code)
            .unwrap()["balanceCents"]
            .as_i64()
            .unwrap()
    };
    assert_eq!(bal_of("9270"), 0);
    // Meals: expense carries the non-recoverable half of the HST, ITC is 50%.
    assert_eq!(bal_of("8523"), 21_300);
    assert_eq!(bal_of("1200"), 1_300);
    assert_eq!(bal_of("1000"), 100_000); // restored to opening balance!
    assert_eq!(bal_of("2000"), 22_600);

    // 2. Post standalone income & amend amount + taxRate
    let staged_inc = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "propose_income_or_payment",
            "arguments": {
                "idempotency_key": "amend-inc-1",
                "amount": "113.00",
                "date": "2026-11-12",
                "memo": "Consulting",
                "drive_file_id": "gdrive_inc_001"
            },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let inc_res = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "resolve_proposal",
            "arguments": { "proposal_id": staged_inc["data"]["proposalId"], "decision": "approve" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let inc_tx_id = inc_res["data"]["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();
    let amend_inc = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({
            "bookId": "b1",
            "txId": inc_tx_id,
            "amountCents": 22_600,
            "memo": "Amended consulting",
            "now": "2026-11-22T12:20:00Z",
            "deviceId": "dev1"
        }),
    );
    assert_eq!(amend_inc["ok"], true, "{amend_inc}");
    assert_eq!(amend_inc["data"]["totalCents"], 22_600);
    assert_eq!(amend_inc["data"]["taxCents"], 2_600);
    assert_eq!(amend_inc["data"]["driveFileId"], "gdrive_inc_001");
    assert!(verify_and_repair_book_invariants(&conn, "b1", false).unwrap().ok);

    // 3. Period lock enforcement (both old date and new date)
    let staged_oct = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "propose_expense",
            "arguments": {
                "idempotency_key": "oct-exp",
                "amount": "50.00",
                "date": "2026-10-15",
                "merchant": "Old Shop"
            },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let oct_res = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "resolve_proposal",
            "arguments": { "proposal_id": staged_oct["data"]["proposalId"], "decision": "approve" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let oct_tx_id = oct_res["data"]["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    close_accounting_period(&conn, "b1", "2026-10-31", true, "owner", "dev1", NOW).unwrap();

    // Amending entry in locked period -> PERIOD_LOCKED
    let err_old_locked = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({ "bookId": "b1", "txId": oct_tx_id, "memo": "Sneaky edit", "now": NOW }),
    );
    assert_eq!(err_old_locked["ok"], false);
    assert_eq!(err_old_locked["errorDetail"]["code"], "PERIOD_LOCKED");

    // Moving open entry into locked period -> PERIOD_LOCKED
    let err_new_locked = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({ "bookId": "b1", "txId": exp_tx_id, "date": "2026-10-20", "now": NOW }),
    );
    assert_eq!(err_new_locked["ok"], false);
    assert_eq!(err_new_locked["errorDetail"]["code"], "PERIOD_LOCKED");

    // 4. Document-backed transaction -> ISSUED_DOCUMENT_LOCKED
    let doc_tx_id = "tx:doc_backed_1";
    conn.execute(
        r#"INSERT INTO transactions
           (id, book_id, entry_kind, date, status, memo, source_module_id, source_doc_id, total_cents, tax_cents, created_at, updated_at)
           VALUES (?, 'b1', 'income', '2026-11-14', 'posted', 'Inv posting', 'mod-invoicing', 'doc:inv-99', 10000, 0, ?, ?)"#,
        &[doc_tx_id.into(), NOW.into(), NOW.into()],
    )
    .unwrap();
    let err_doc_locked = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({ "bookId": "b1", "txId": doc_tx_id, "memo": "Try edit", "now": NOW }),
    );
    assert_eq!(err_doc_locked["ok"], false);
    assert_eq!(err_doc_locked["errorDetail"]["code"], "ISSUED_DOCUMENT_LOCKED");

    let _ = std::fs::remove_file(&db_path);
}

#[test]
fn ledger_amend_standalone_journal_switches_expense_and_income_cleanly() {
    let db_path = temp_db_path("amend_switch_kind");
    rpc(
        &db_path,
        "book.create",
        json!({
            "bookId": "b1",
            "name": "Switch Kind Co",
            "country": "CA",
            "region": "ON",
            "currency": "CAD",
            "taxRegistered": true,
            "openingBankCents": 100_000,
            "now": NOW
        }),
    );

    // 1. Start with a standalone expense of $42.00 with receipt attached
    let staged = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "propose_expense",
            "arguments": {
                "idempotency_key": "switch-exp-1",
                "amount": "42.00",
                "date": "2026-11-15",
                "merchant": "Client Invoice",
                "expense_account": "9270",
                "payment_account": "1000",
                "drive_file_id": "local:rcpt-inv-1"
            },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let resolved = rpc(
        &db_path,
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "resolve_proposal",
            "arguments": { "proposal_id": staged["data"]["proposalId"], "decision": "approve" },
            "callerOrigin": { "type": "in_app_owner", "actor_id": "owner" },
            "now": NOW
        }),
    );
    let tx_id = resolved["data"]["proposal"]["resolvedEntityId"]
        .as_str()
        .unwrap()
        .to_string();

    // 2. Switch expense -> income AND amend amount to $1,596.00 (1446 + 150)
    let to_inc = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({
            "bookId": "b1",
            "txId": tx_id,
            "entryKind": "income",
            "amountCents": 159_600,
            "now": "2026-11-22T13:00:00Z",
            "deviceId": "dev1"
        }),
    );
    assert_eq!(to_inc["ok"], true, "{to_inc}");
    assert_eq!(to_inc["data"]["entryKind"], "income");
    assert_eq!(to_inc["data"]["accountCode"], "4000");
    assert_eq!(to_inc["data"]["paymentAccountCode"], "1000");
    assert_eq!(to_inc["data"]["totalCents"], 159_600);
    assert_eq!(to_inc["data"]["driveFileId"], "local:rcpt-inv-1");

    let conn = DbConn::open(&db_path).unwrap();
    let inv = verify_and_repair_book_invariants(&conn, "b1", false).unwrap();
    assert!(inv.ok, "invariants violated after expense->income: {:?}", inv.violations);

    let bals = rpc(&db_path, "ledger.accountBalances", json!({ "bookId": "b1" }));
    let bal_of = |code: &str| -> i64 {
        bals["data"]["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["code"] == code)
            .unwrap()["balanceCents"]
            .as_i64()
            .unwrap()
    };
    assert_eq!(bal_of("9270"), 0, "old expense account balance must return to 0");
    assert_eq!(bal_of("1200"), 0, "old input tax credit balance must return to 0");
    assert_eq!(bal_of("1000"), 100_000 + 159_600, "bank balance must reflect +$1,596.00 income");
    assert!(bal_of("4000") > 0, "revenue account must be credited");
    assert!(bal_of("2200") > 0, "sales tax payable must be credited");

    // 3. Switch income -> expense back
    let to_exp = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({
            "bookId": "b1",
            "txId": tx_id,
            "entryKind": "expense",
            "now": "2026-11-22T13:05:00Z",
            "deviceId": "dev1"
        }),
    );
    assert_eq!(to_exp["ok"], true, "{to_exp}");
    assert_eq!(to_exp["data"]["entryKind"], "expense");
    assert_eq!(to_exp["data"]["accountCode"], "9270");
    assert_eq!(to_exp["data"]["totalCents"], 159_600);
    assert!(verify_and_repair_book_invariants(&conn, "b1", false).unwrap().ok);

    let bals2 = rpc(&db_path, "ledger.accountBalances", json!({ "bookId": "b1" }));
    let bal_of2 = |code: &str| -> i64 {
        bals2["data"]["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["code"] == code)
            .unwrap()["balanceCents"]
            .as_i64()
            .unwrap()
    };
    assert_eq!(bal_of2("4000"), 0, "revenue balance must return to 0");
    assert_eq!(bal_of2("2200"), 0, "sales tax payable must return to 0");
    assert_eq!(bal_of2("1000"), 100_000 - 159_600, "bank balance must reflect -$1,596.00 expense");

    // 4. Reject invalid entryKind
    let bad = rpc(
        &db_path,
        "ledger.amendStandaloneJournal",
        json!({
            "bookId": "b1",
            "txId": tx_id,
            "entryKind": "transfer",
            "now": "2026-11-22T13:06:00Z"
        }),
    );
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["errorDetail"]["code"], "INVALID_INPUT");

    let _ = std::fs::remove_file(&db_path);
}

#[test]
fn local_receipt_prefix_never_emits_dead_drive_urls_and_clears_after_attach() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Receipt Co", "CA", "ON", "CAD", true, 50_000, NOW).unwrap();
    let ctx = owner_ctx();

    // Expense 1: >= $100 with local: receipt
    let e_local = call_tool(
        &conn,
        "b1",
        "propose_expense",
        &json!({
            "idempotency_key": "loc-1",
            "amount": "150.00",
            "date": "2026-11-10",
            "merchant": "Home Depot",
            "drive_file_id": "local:rec_hd_1"
        }),
        &ctx,
    )
    .unwrap();
    let res_local = approve(&conn, &ctx, &e_local);
    let local_tx_id = res_local["proposal"]["resolvedEntityId"].as_str().unwrap().to_string();

    // Expense 2: >= $100 with real Google Drive file ID
    let e_cloud = call_tool(
        &conn,
        "b1",
        "propose_expense",
        &json!({
            "idempotency_key": "cld-1",
            "amount": "200.00",
            "date": "2026-11-11",
            "merchant": "Best Buy",
            "drive_file_id": "gdrive_real_bb_1"
        }),
        &ctx,
    )
    .unwrap();
    approve(&conn, &ctx, &e_cloud);

    // 1. CPA export must NOT emit dead URL for local: and must flag it as localPending
    let bundle = generate_cpa_export_bundle(&conn, "b1", 2026, "2026-11-22").unwrap();
    let gl = bundle
        .files
        .iter()
        .find(|f| f.filename == "general_ledger_2026.csv")
        .unwrap();
    assert!(!gl.content.contains("drive.google.com/file/d/local:"));
    assert!(gl.content.contains("https://drive.google.com/file/d/gdrive_real_bb_1/view"));
    assert_eq!(bundle.summary.receipts_with_drive_count, 1);
    assert_eq!(bundle.summary.audit_findings.missing_receipt_count, 1);
    assert_eq!(bundle.summary.audit_findings.missing_receipts[0].transaction_id, local_tx_id);
    assert!(bundle.summary.audit_findings.missing_receipts[0].local_pending);
    let memo = bundle
        .files
        .iter()
        .find(|f| f.filename == "audit_memo_2026.md")
        .unwrap();
    assert!(memo.content.contains("[local receipt pending cloud upload]"));

    // 2. CFO probe flags local-only receipt pending cloud upload (both zh & en)
    let zh_alerts = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-22", Some("zh-CN")).unwrap();
    let mr_zh = zh_alerts
        .iter()
        .find(|a| a.probe_id == "missing_receipt_audit")
        .expect("missing_receipt_audit zh");
    assert_eq!(mr_zh.details["missingCount"], 1);
    assert_eq!(mr_zh.details["localPendingCount"], 1);
    assert_eq!(mr_zh.details["items"][0]["localPending"], true);
    assert!(mr_zh.title.contains("仅存本机待上云"), "title={}", mr_zh.title);

    let en_alerts = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-22", Some("en")).unwrap();
    let mr_en = en_alerts
        .iter()
        .find(|a| a.probe_id == "missing_receipt_audit")
        .expect("missing_receipt_audit en");
    assert!(mr_en.title.contains("pending cloud upload"), "title={}", mr_en.title);

    // 3. Month-end close checklist reports local-only receipt pending cloud upload
    let cl = evaluate_month_end_checklist(&conn, "b1", "2026-11-30").unwrap();
    let rc = cl
        .checks
        .iter()
        .find(|c| c.check_id == "receipts_checked")
        .unwrap();
    assert!(!rc.passed);
    assert_eq!(rc.blocker_count, 1);
    assert!(rc.summary.contains("local-only receipts pending cloud upload"), "summary={}", rc.summary);

    // 4. Backfill via attach_transaction_receipt -> alert, checklist & CPA export all clear!
    obb_core::drive_files::attach_transaction_receipt(
        &conn,
        &obb_core::drive_files::AttachTransactionReceiptInput {
            book_id: "b1",
            tx_id: &local_tx_id,
            drive_file_id: "gdrive_synced_hd_1",
            local_name: Some("rec_hd_1.jpg"),
            root_kind: "Receipts",
            sha256: Some("sha256_hd_1"),
            folder_path: "2026/11",
            file_name: Some("HomeDepot.jpg"),
            device_id: "dev1",
            now_iso: "2026-11-22T13:00:00Z",
        },
    )
    .unwrap();

    let bundle2 = generate_cpa_export_bundle(&conn, "b1", 2026, "2026-11-22").unwrap();
    let gl2 = bundle2
        .files
        .iter()
        .find(|f| f.filename == "general_ledger_2026.csv")
        .unwrap();
    assert!(gl2.content.contains("https://drive.google.com/file/d/gdrive_synced_hd_1/view"));
    assert_eq!(bundle2.summary.receipts_with_drive_count, 2);
    assert_eq!(bundle2.summary.audit_findings.missing_receipt_count, 0);

    let alerts2 = evaluate_cfo_probes_localized(&conn, "b1", "2026-11-22", Some("zh-CN")).unwrap();
    assert!(!alerts2.iter().any(|a| a.probe_id == "missing_receipt_audit"));

    let cl2 = evaluate_month_end_checklist(&conn, "b1", "2026-11-30").unwrap();
    let rc2 = cl2
        .checks
        .iter()
        .find(|c| c.check_id == "receipts_checked")
        .unwrap();
    assert!(rc2.passed);
    assert_eq!(rc2.blocker_count, 0);
}
