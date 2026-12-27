//! 工资单「已付」标记 + T4 所得税合计兜底：
//! 1) 已按实际口径记过现金分录的已发工资单，可以只改付款状态与关联，**不产生任何新分录、各科目余额不动**；
//! 2) 早期导入的历史工资条没有 incomeTaxCents 字段，T4 22 号框仍要把它们的所得税算进去。

use obb_core::jm_catalog::compute_payroll_year_end_summary;
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, post_journal_entry, snapshot_account_balances,
    JournalEntryInput, JournalLineInput,
};
use obb_core::module_docs::{
    mark_pay_run_paid_existing, transition_module_doc_status, upsert_module_doc, UpsertModuleDocInput,
};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};

const NOW: &str = "2026-12-24T12:00:00.000Z";
const BID: &str = "b1";

fn setup() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, BID, "Test", "CA", "ON", "CAD", true, 0, NOW).unwrap();
    conn
}

fn line(account: &str, dr: i64, cr: i64, desc: &str) -> JournalLineInput {
    JournalLineInput {
        id: None,
        account: account.into(),
        debit_cents: dr,
        credit_cents: cr,
        tax_code: String::new(),
        tax_rate_bps: 0,
        report_line_at_entry: String::new(),
        contact_id: None,
        description: desc.into(),
    }
}

fn posting(id: &str, total: i64) -> JournalEntryInput {
    JournalEntryInput {
        id: id.into(),
        book_id: BID.into(),
        entry_kind: "payroll".into(),
        date: "2026-08-01".into(),
        status: "posted".into(),
        memo: "Qiuchen Li 工资".into(),
        contact_id: None,
        source_module_id: None,
        source_doc_id: None,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: "{}".into(),
        tax_cents: 0,
        lines: vec![line("9060", total, 0, "工资"), line("1000", 0, total, "工资")],
    }
}

fn pay_run_doc(id: &str, total: i64) -> UpsertModuleDocInput {
    UpsertModuleDocInput {
        id: id.into(),
        book_id: BID.into(),
        module_id: "mod-payroll".into(),
        doc_type: "pay_run".into(),
        doc_number: "PAY-T".into(),
        doc_date: "2026-08-01".into(),
        due_date: None,
        contact_id: None,
        subtotal_cents: total,
        tax_cents: 0,
        total_cents: total,
        currency: "CAD".into(),
        summary: "Pay run".into(),
        drive_file_id: None,
        payload: json!({"payslips": []}),
        require_enabled_module: false,
    }
}

fn issue_with_cash_posting(conn: &DbConn, id: &str, total: i64) {
    upsert_module_doc(conn, &pay_run_doc(id, total), "dev", NOW, true).unwrap();
    transition_module_doc_status(
        conn, BID, id, "issued", Some(posting(&format!("tx:doc:{id}:v1"), total - 49)), "dev", NOW, true,
    )
    .unwrap();
}

fn tx_count(conn: &DbConn) -> i64 {
    conn.query_i64("SELECT COUNT(*) FROM transactions WHERE book_id = ?", &[BID.into()]).unwrap().unwrap()
}

#[test]
fn mark_paid_changes_status_only_no_new_entry_cash_unchanged() {
    let conn = setup();
    issue_with_cash_posting(&conn, "run-a", 367_064);
    let before = snapshot_account_balances(&conn, BID).unwrap();
    let tx_before = tx_count(&conn);
    let doc = obb_core::module_docs::get_module_doc(&conn, BID, "run-a").unwrap().unwrap();
    assert_eq!((doc.status.as_str(), doc.paid_cents, doc.total_cents), ("issued", 0, 367_064));
    assert!(doc.allowed_actions.contains(&"record_payment".to_string()));

    let paid = mark_pay_run_paid_existing(&conn, BID, "run-a", None, None, "dev", NOW, true).unwrap();
    assert_eq!(paid.status, "paid");
    assert_eq!(paid.paid_cents, 367_064);
    assert!(paid.is_locked, "标记已付后工资单仍然锁定");
    assert_eq!(paid.total_cents, 367_064);
    assert_eq!(paid.posted_transaction_id.as_deref(), Some("tx:doc:run-a:v1"));

    // 现金/银行科目（1000）、工资费用（9060）以及所有科目一笔不动；没有新分录
    assert_eq!(snapshot_account_balances(&conn, BID).unwrap(), before);
    assert_eq!(tx_count(&conn), tx_before);
    assert_eq!(before[&format!("{BID}:1000")].2, -367_015);

    // 付款状态变更仍受锁保护：金额、负载不能趁机改
    let upd = conn.execute("UPDATE jm_module_docs SET total_cents = 1 WHERE id = 'run-a'", &[]).unwrap_err();
    assert_eq!(upd.code, "ISSUED_DOCUMENT_LOCKED");

    // 重复标记不报错也不变化（已付的工资单不再是可标记状态，明确拒绝）
    let again = mark_pay_run_paid_existing(&conn, BID, "run-a", None, None, "dev", NOW, true).unwrap_err();
    assert_eq!(again.code, "INVALID_DOCUMENT_STATE");
    assert_eq!(snapshot_account_balances(&conn, BID).unwrap(), before);

    // 已付工资单仍可退回草稿（作废关联分录），说明没有破坏原有状态机
    let back = transition_module_doc_status(&conn, BID, "run-a", "draft", None, "dev", NOW, true).unwrap();
    assert_eq!((back.status.as_str(), back.paid_cents), ("draft", 0));
}

#[test]
fn mark_paid_partial_and_guards() {
    let conn = setup();
    issue_with_cash_posting(&conn, "run-b", 100_000);
    let before = snapshot_account_balances(&conn, BID).unwrap();

    // 超过总额、为 0 都拒绝
    assert_eq!(
        mark_pay_run_paid_existing(&conn, BID, "run-b", Some(100_001), None, "dev", NOW, true).unwrap_err().code,
        "INVALID_INPUT"
    );
    assert!(mark_pay_run_paid_existing(&conn, BID, "run-b", Some(0), None, "dev", NOW, true).is_err());
    // 关联分录不存在 / 不属于本账本 → 拒绝
    assert_eq!(
        mark_pay_run_paid_existing(&conn, BID, "run-b", None, Some("nope"), "dev", NOW, true).unwrap_err().code,
        "PAYMENT_LINK_INVALID"
    );
    // 部分付
    let part = mark_pay_run_paid_existing(&conn, BID, "run-b", Some(40_000), None, "dev", NOW, true).unwrap();
    assert_eq!((part.status.as_str(), part.paid_cents), ("partial", 40_000));
    // 再补足
    let full = mark_pay_run_paid_existing(&conn, BID, "run-b", None, None, "dev", NOW, true).unwrap();
    assert_eq!((full.status.as_str(), full.paid_cents), ("paid", 100_000));
    assert_eq!(snapshot_account_balances(&conn, BID).unwrap(), before);

    // 草稿、非工资单、没有关联分录的都拒绝
    upsert_module_doc(&conn, &pay_run_doc("run-c", 5_000), "dev", NOW, true).unwrap();
    assert_eq!(
        mark_pay_run_paid_existing(&conn, BID, "run-c", None, None, "dev", NOW, true).unwrap_err().code,
        "INVALID_DOCUMENT_STATE"
    );
    // 无关联分录的已发工资单：直接以 SQL 造一张（模拟历史导入里没挂分录的情况）
    conn.execute(
        r#"INSERT INTO jm_module_docs (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
             doc_date, subtotal_cents, tax_cents, total_cents, paid_cents, currency, summary, posted_transaction_id, payload_json, created_at, updated_at)
           VALUES ('run-d', ?, 'mod-payroll', 'pay_run', 'PAY-D', 'issued', 1, 1, '2026-09-01', 1000, 0, 1000, 0, 'CAD', 's', NULL, '{}', ?, ?)"#,
        &[BID.into(), NOW.into(), NOW.into()],
    ).unwrap();
    assert_eq!(
        mark_pay_run_paid_existing(&conn, BID, "run-d", None, None, "dev", NOW, true).unwrap_err().code,
        "PAYMENT_LINK_REQUIRED"
    );
    // 显式指定一笔已入账的现金分录即可关联
    post_journal_entry(&conn, &posting("jm:cash-d", 1_000), "dev", NOW, true).unwrap();
    let linked = mark_pay_run_paid_existing(&conn, BID, "run-d", None, Some("jm:cash-d"), "dev", NOW, true).unwrap();
    assert_eq!((linked.status.as_str(), linked.paid_cents), ("paid", 1_000));
}

#[test]
fn mark_paid_non_pay_run_rejected() {
    let conn = setup();
    issue_with_cash_posting(&conn, "run-e", 50_000);
    let before = snapshot_account_balances(&conn, BID).unwrap();
    let mut other = pay_run_doc("inv-x", 1_000);
    other.doc_type = "invoice".into();
    other.module_id = "mod-invoicing".into();
    upsert_module_doc(&conn, &other, "dev", NOW, true).unwrap();
    assert_eq!(
        mark_pay_run_paid_existing(&conn, BID, "inv-x", None, None, "dev", NOW, true).unwrap_err().code,
        "INVALID_INPUT"
    );
    assert_eq!(snapshot_account_balances(&conn, BID).unwrap(), before);
}

fn rpc(db: &str, method: &str, params: Value) -> Value {
    let out: Value =
        serde_json::from_str(&invoke_json(Some(db), &json!({ "method": method, "params": params }).to_string())).unwrap();
    assert_eq!(out["ok"], true, "{method}: {out}");
    out["data"].clone()
}

#[test]
fn mark_paid_via_rpc_keeps_every_balance() {
    let dir = std::env::temp_dir().join(format!("obb-markpaid-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("t.sqlite").to_string_lossy().into_owned();
    rpc(&db, "book.create", json!({ "bookId": BID, "name": "T", "country": "CA", "region": "ON", "taxRegistered": true, "openingBankCents": 0 }));
    rpc(&db, "moduleDoc.upsert", json!({ "doc": {
        "id": "run-r", "bookId": BID, "moduleId": "mod-payroll", "docType": "pay_run", "docNumber": "PAY-R",
        "docDate": "2026-08-01", "totalCents": 200_000, "subtotalCents": 200_000, "payload": { "payslips": [] },
        "requireEnabledModule": false }, "now": NOW }));
    rpc(&db, "moduleDoc.transitionStatus", json!({ "bookId": BID, "docId": "run-r", "targetStatus": "issued", "now": NOW,
        "posting": { "id": "tx:doc:run-r:v1", "bookId": BID, "entryKind": "payroll", "date": "2026-08-01", "status": "posted",
            "memo": "x", "contactId": null, "sourceModuleId": null, "sourceDocId": null, "driveFileId": null,
            "sourceProposalId": null, "provenanceJson": "{}", "taxCents": 0,
            "lines": [
              { "id": null, "account": "9060", "debitCents": 199_000, "creditCents": 0, "taxCode": "", "taxRateBps": 0, "reportLineAtEntry": "", "contactId": null, "description": "" },
              { "id": null, "account": "1000", "debitCents": 0, "creditCents": 199_000, "taxCode": "", "taxRateBps": 0, "reportLineAtEntry": "", "contactId": null, "description": "" }
            ] } }));
    let bal = |db: &str| rpc(db, "ledger.accountBalances", json!({ "bookId": BID }))["accounts"].clone();
    let before = bal(&db);
    let view = rpc(&db, "moduleDoc.markPaidExisting", json!({ "bookId": BID, "docId": "run-r", "now": NOW }));
    assert_eq!((view["status"].as_str().unwrap(), view["paidCents"].as_i64().unwrap()), ("paid", 200_000));
    assert_eq!(bal(&db), before);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn t4_box22_falls_back_for_imported_slips_without_income_tax_cents() {
    let conn = setup();
    let slip_old = json!({
        "employeeId": "e1", "employeeName": "Q", "grossCents": 340_704,
        "federalTaxCents": 24_773, "provincialOrStateTaxCents": 15_122, "incomeTaxCombinedCents": 0,
        "cppEmployeeCents": 18_537, "eiEmployeeCents": 5_553, "employeeWithheldCents": 63_985,
        "breakdown": { "incomeTax": 398.95 }
    });
    let slip_old_no_breakdown = json!({
        "employeeId": "e1", "employeeName": "Q", "grossCents": 100_000,
        "federalTaxCents": 7_000, "provincialOrStateTaxCents": 3_000, "incomeTaxCombinedCents": 0
    });
    let slip_new = json!({
        "employeeId": "e1", "employeeName": "Q", "grossCents": 340_704,
        "federalTaxCents": 24_751, "provincialOrStateTaxCents": 15_109, "incomeTaxCents": 39_860
    });
    let slip_zero = json!({
        "employeeId": "e1", "employeeName": "Q", "grossCents": 81_120, "incomeTaxCents": 0
    });
    for (i, s) in [slip_old, slip_old_no_breakdown, slip_new, slip_zero].iter().enumerate() {
        let payload = json!({ "payslips": [s] }).to_string();
        conn.execute(
            r#"INSERT INTO jm_module_docs (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                 doc_date, subtotal_cents, tax_cents, total_cents, paid_cents, currency, summary, posted_transaction_id, payload_json, created_at, updated_at)
               VALUES (?, ?, 'mod-payroll', 'pay_run', ?, 'issued', 1, 1, ?, 1, 0, 1, 1, 'CAD', 's', NULL, ?, ?, ?)"#,
            &[format!("run-{i}").into(), BID.into(), format!("PAY-{i}").into(), format!("2026-0{}-01", i + 2).into(), payload.into(), NOW.into(), NOW.into()],
        ).unwrap();
    }
    let sum = compute_payroll_year_end_summary(&conn, BID, 2026).unwrap();
    let boxes = sum["employees"][0]["boxes"].as_array().unwrap();
    let b22 = boxes.iter().find(|b| b["box"] == "22").unwrap()["cents"].as_i64().unwrap();
    // 39_895（取明细所得税）+ 10_000（联邦 + 省）+ 39_860（自带字段）+ 0
    assert_eq!(b22, 39_895 + 10_000 + 39_860);
    let b14 = boxes.iter().find(|b| b["box"] == "14").unwrap()["cents"].as_i64().unwrap();
    assert_eq!(b14, 340_704 + 100_000 + 340_704 + 81_120);
}
