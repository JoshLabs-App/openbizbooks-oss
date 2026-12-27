use obb_core::ai_proposals::{list_proposals, resolve_proposal, CallerOrigin, ProposalDecision};
use obb_core::bank_import::{
    normalize_csv_date, parse_csv_amount_cents, parse_csv_records, preview_bank_csv_import,
    stage_bank_csv_import, BankCsvImportOptions,
};
use obb_core::ledger_db::{
    bootstrap_database, build_expense_journal_input, build_income_journal_input,
    create_book_with_defaults, post_journal_entry, snapshot_account_balances, upsert_merchant_rule,
    verify_and_repair_book_invariants, void_journal_entry,
};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use serde_json::{json, Value};

fn setup_on_book() -> DbConn {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(
        &conn,
        "b_csv",
        "Maple Craft Co.",
        "CA",
        "ON",
        "CAD",
        true,
        500_000, // $5,000.00 opening bank balance
        "2026-11-01T00:00:00Z",
    )
    .unwrap();
    conn
}

#[test]
fn parses_rfc4180_dates_and_money_variants_deterministically() {
    let raw = "\u{FEFF}2026/11/1,\"STAPLES #042, TORONTO, ON\",\"$1,234.56\",,\r\n11/02/2026,\"JOE'S \"\"BEST\"\" DELI\",,(45.20)\n";
    let recs = parse_csv_records(raw);
    assert_eq!(recs.len(), 2);
    assert_eq!(recs[0][1], "STAPLES #042, TORONTO, ON");
    assert_eq!(recs[1][1], "JOE'S \"BEST\" DELI");

    assert_eq!(normalize_csv_date("2026-11-21").unwrap(), "2026-11-21");
    assert_eq!(normalize_csv_date("2026/11/1").unwrap(), "2026-11-01");
    assert_eq!(normalize_csv_date("1/5/2026").unwrap(), "2026-01-05");
    assert!(normalize_csv_date("2026-02-29").is_err());

    assert_eq!(parse_csv_amount_cents("$1,234.56").unwrap().unwrap().0, 123_456);
    assert_eq!(parse_csv_amount_cents("-45.20").unwrap().unwrap().0, -4_520);
    assert_eq!(parse_csv_amount_cents("(45.20)").unwrap().unwrap().0, -4_520);
    assert_eq!(parse_csv_amount_cents("($1,000.5)").unwrap().unwrap().0, -100_050);
    assert!(parse_csv_amount_cents("  ").unwrap().is_none());
}

#[test]
fn parses_td_rbc_chase_and_amex_formats_with_account_kind() {
    let conn = setup_on_book();

    // 1. TD Canada Trust headerless 5-column (Date, Description, Debit, Credit, Balance)
    let td_csv = concat!(
        "2026-11-01,\"TIM HORTONS #102, ON\",$11.30,,4988.70\r\n",
        "11/02/2026,ACME CLIENT DEPOSIT,,\"$1,130.00\",6118.70\r\n"
    );
    let td_preview = preview_bank_csv_import(
        &conn,
        "b_csv",
        "1000",
        td_csv,
        &BankCsvImportOptions::default(),
    )
    .unwrap();
    assert_eq!(td_preview.detected_format, "td_rbc_headerless_5col");
    assert_eq!(td_preview.account_kind, "bank");
    assert_eq!(td_preview.total_rows, 2);
    assert_eq!(td_preview.rows[0].entry_kind, "expense");
    assert_eq!(td_preview.rows[0].amount_cents, 1_130);
    assert_eq!(td_preview.rows[0].date, "2026-11-01");
    assert_eq!(td_preview.rows[1].entry_kind, "income");
    assert_eq!(td_preview.rows[1].amount_cents, 113_000);
    assert_eq!(td_preview.rows[1].date, "2026-11-02");

    // 2. RBC headered format with Description 1 + Description 2 + CAD$
    let rbc_csv = concat!(
        "\"Account Type\",\"Account Number\",\"Transaction Date\",\"Cheque Number\",\"Description 1\",\"Description 2\",\"CAD$\",\"USD$\"\n",
        "Chequing,01234-5678901,11/3/2026,,\"ROGERS WIRELESS\",\"AUTO PAY\",-113.00,\n",
        "Chequing,01234-5678901,11/4/2026,,\"STRIPE PAYOUT\",\"CANADA\",226.00,\n"
    );
    let rbc_preview = preview_bank_csv_import(
        &conn,
        "b_csv",
        "1000",
        rbc_csv,
        &BankCsvImportOptions::default(),
    )
    .unwrap();
    assert_eq!(rbc_preview.detected_format, "rbc_headered_amount");
    assert_eq!(rbc_preview.rows[0].date, "2026-11-03");
    assert_eq!(rbc_preview.rows[0].description, "ROGERS WIRELESS AUTO PAY");
    assert_eq!(rbc_preview.rows[0].entry_kind, "expense");
    assert_eq!(rbc_preview.rows[0].amount_cents, 11_300);
    assert_eq!(rbc_preview.rows[1].entry_kind, "income");
    assert_eq!(rbc_preview.rows[1].amount_cents, 22_600);

    // 3. Chase Credit Card (negative Sale = expense, positive Payment = credit/income)
    let chase_csv = concat!(
        "Transaction Date,Post Date,Description,Category,Type,Amount,Memo\n",
        "11/05/2026,11/06/2026,AMAZON MKTPL*2X99,Shopping,Sale,-56.50,\n",
        "11/08/2026,11/08/2026,Payment Thank You-Web,,Payment,500.00,\n"
    );
    let chase_preview = preview_bank_csv_import(
        &conn,
        "b_csv",
        "2000", // account_kind auto-inferred as credit_card
        chase_csv,
        &BankCsvImportOptions::default(),
    )
    .unwrap();
    assert_eq!(chase_preview.account_kind, "credit_card");
    assert_eq!(chase_preview.detected_format, "chase_headered_amount");
    assert_eq!(chase_preview.rows[0].entry_kind, "expense");
    assert_eq!(chase_preview.rows[0].amount_cents, 5_650);
    assert_eq!(chase_preview.rows[1].entry_kind, "income");
    assert_eq!(chase_preview.rows[1].amount_cents, 50_000);

    // 4. Amex Credit Card (positive charge = expense, negative / parenthesized payment = income)
    let amex_csv = concat!(
        "Date,Description,Amount\n",
        "11/10/2026,\"HOME DEPOT #7012\",\"$1,130.00\"\n",
        "11/12/2026,\"ONLINE PAYMENT - THANK YOU\",(500.00)\n"
    );
    let amex_preview = preview_bank_csv_import(
        &conn,
        "b_csv",
        "2000",
        amex_csv,
        &BankCsvImportOptions::default(),
    )
    .unwrap();
    assert_eq!(amex_preview.account_kind, "credit_card");
    assert_eq!(amex_preview.rows[0].entry_kind, "expense");
    assert_eq!(amex_preview.rows[0].amount_cents, 113_000);
    assert_eq!(amex_preview.rows[1].entry_kind, "income");
    assert_eq!(amex_preview.rows[1].amount_cents, 50_000);

    // Explicit sign override test on single positive credit card line
    let single_cc = "Date,Description,Amount\n2026-11-15,REFUND TEST,45.20\n";
    let forced_neg = preview_bank_csv_import(
        &conn,
        "b_csv",
        "2000",
        single_cc,
        &BankCsvImportOptions {
            account_kind: Some("credit_card".to_string()),
            credit_card_sign: Some("negative_is_expense".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(forced_neg.rows[0].entry_kind, "income");
}

#[test]
fn dedupes_against_posted_receipts_within_two_days_and_respects_direction() {
    let conn = setup_on_book();

    // Owner previously snapped & posted a receipt on 2026-10-31 for $56.50
    let receipt_je = build_expense_journal_input(
        &conn,
        "tx_receipt_staples",
        "b_csv",
        "2026-10-31",
        5_650,
        true,
        None,
        "8810",
        "1000",
        None,
        "Staples paper receipt",
        Some("drive_receipt_1".to_string()),
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(&conn, &receipt_je, "dev1", "2026-10-31T12:00:00Z", true).unwrap();

    // Voided transaction must NEVER match
    let void_je = build_expense_journal_input(
        &conn,
        "tx_voided_coffee",
        "b_csv",
        "2026-11-05",
        1_130,
        true,
        None,
        "8523",
        "1000",
        None,
        "Voided coffee",
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(&conn, &void_je, "dev1", "2026-11-05T08:00:00Z", true).unwrap();
    void_journal_entry(&conn, "b_csv", "tx_voided_coffee", "dev1", "2026-11-05T09:00:00Z", true)
        .unwrap();

    // Opposite-direction income transaction of exact same amount on same day must NEVER match an expense
    let inc_je = build_income_journal_input(
        &conn,
        "tx_income_9990",
        "b_csv",
        "2026-11-06",
        9_990,
        true,
        None,
        "4000",
        "1000",
        None,
        "Client payment",
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(&conn, &inc_je, "dev1", "2026-11-06T10:00:00Z", true).unwrap();

    // TD 4-col CSV:
    // Row 1: 2026-11-02 (2 days after 2026-10-31 across month boundary!), $56.50 expense -> MATCHED!
    // Row 2: 2026-11-03 (3 days after 2026-10-31, outside +/-2 window), $56.50 expense -> NEW!
    // Row 3: 2026-11-05, $11.30 expense (only voided tx exists) -> NEW!
    // Row 4: 2026-11-06, $99.90 expense (only income tx exists) -> NEW!
    let csv = concat!(
        "2026-11-02,STAPLES STORE #042,56.50,\n",
        "2026-11-03,STAPLES STORE #042,56.50,\n",
        "2026-11-05,TIM HORTONS #123,11.30,\n",
        "2026-11-06,MISC VENDOR,99.90,\n"
    );

    let preview = preview_bank_csv_import(
        &conn,
        "b_csv",
        "1000",
        csv,
        &BankCsvImportOptions::default(),
    )
    .unwrap();
    assert_eq!(preview.detected_format, "td_rbc_headerless_4col");
    assert_eq!(preview.matched_existing_count, 1);
    assert_eq!(preview.new_count, 3);

    assert_eq!(preview.rows[0].status, "matched_existing");
    assert_eq!(
        preview.rows[0].matched_transaction_id.as_deref(),
        Some("tx_receipt_staples")
    );
    assert_eq!(preview.rows[0].matched_date_diff_days, Some(2));

    assert_eq!(preview.rows[1].status, "new");
    assert_eq!(preview.rows[1].matched_transaction_id, None);
    assert_eq!(preview.rows[2].status, "new");
    assert_eq!(preview.rows[3].status, "new");
}

#[test]
fn merchant_rules_tax_split_staging_idempotency_and_owner_approval() {
    let conn = setup_on_book();

    upsert_merchant_rule(
        &conn,
        "b_csv",
        "tim hortons",
        "8523",
        Some("1000"),
        "HST",
        true,
        "dev1",
        "2026-11-01T00:00:00Z",
    )
    .unwrap();
    upsert_merchant_rule(
        &conn,
        "b_csv",
        "aws",
        "8811",
        Some("1000"),
        "HST",
        true,
        "dev1",
        "2026-11-01T00:00:00Z",
    )
    .unwrap();

    // Existing snapped receipt for $113.00 AWS on 2026-11-01
    let existing_je = build_expense_journal_input(
        &conn,
        "tx_snap_aws",
        "b_csv",
        "2026-11-01",
        11_300,
        true,
        None,
        "8811",
        "1000",
        None,
        "AWS receipt",
        None,
        None,
        "{}".to_string(),
    )
    .unwrap();
    post_journal_entry(&conn, &existing_je, "dev1", "2026-11-01T10:00:00Z", true).unwrap();

    let oplog_before = conn
        .query_i64("SELECT COUNT(*) FROM jm_oplog WHERE book_id = 'b_csv'", &[])
        .unwrap()
        .unwrap();
    let tx_before = conn
        .query_i64(
            "SELECT COUNT(*) FROM transactions WHERE book_id = 'b_csv'",
            &[],
        )
        .unwrap()
        .unwrap();
    let bals_before = snapshot_account_balances(&conn, "b_csv").unwrap();

    // CSV contains:
    // 1. AWS $113.00 on 2026-11-02 -> matched_existing (within 1 day)
    // 2. TIM HORTONS $11.30 on 2026-11-05 (occurrence 1) -> rule 8523, ON 13% tax split ($10.00 + $1.30 ITC)
    // 3. TIM HORTONS $11.30 on 2026-11-05 (occurrence 2, identical line!) -> distinct idempotency_key!
    // 4. UNKNOWN SUPPLY $22.60 on 2026-11-06 -> fallback 9270 ($20.00 + $2.60 ITC)
    // 5. CLIENT DEPOSIT $113.00 on 2026-11-07 -> income 4000 ($100.00 + $13.00 tax payable)
    let csv = concat!(
        "Date,Description,Amount\n",
        "2026-11-02,AWS CLOUD SERVICES,-113.00\n",
        "2026-11-05,TIM HORTONS #401,-11.30\n",
        "2026-11-05,TIM HORTONS #401,-11.30\n",
        "2026-11-06,UNKNOWN SUPPLY CO,-22.60\n",
        "2026-11-07,ACME RETAINER,113.00\n"
    );

    // Dry-run staging touches nothing at all
    let dry = stage_bank_csv_import(
        &conn,
        "b_csv",
        "1000",
        csv,
        &BankCsvImportOptions::default(),
        true,
        "2026-11-21T10:00:00Z",
    )
    .unwrap();
    assert!(dry.dry_run);
    assert_eq!(dry.skipped_matched_count, 1);
    assert_eq!(dry.staged_count, 0);
    assert_eq!(
        list_proposals(&conn, "b_csv", None).unwrap().len(),
        0,
        "dry_run must not insert into ai_proposals"
    );

    // Real staging: creates 4 Tier-1 proposals, skips 1 matched, ZERO jm_oplog or ledger writes
    let staged = stage_bank_csv_import(
        &conn,
        "b_csv",
        "1000",
        csv,
        &BankCsvImportOptions::default(),
        false,
        "2026-11-21T10:01:00Z",
    )
    .unwrap();
    assert!(!staged.dry_run);
    assert_eq!(staged.total_rows, 5);
    assert_eq!(staged.skipped_matched_count, 1);
    assert_eq!(staged.staged_count, 4);
    assert_eq!(staged.deduplicated_count, 0);

    // Identical rows inside the CSV got distinct occurrences & idempotency keys
    assert_eq!(staged.items[1].occurrence, 1);
    assert_eq!(staged.items[2].occurrence, 2);
    assert_ne!(
        staged.items[1].idempotency_key,
        staged.items[2].idempotency_key
    );
    assert_ne!(staged.items[1].proposal_id, staged.items[2].proposal_id);

    // Verify zero jm_oplog pollution and zero ledger writes before owner confirmation
    let oplog_after_stage = conn
        .query_i64("SELECT COUNT(*) FROM jm_oplog WHERE book_id = 'b_csv'", &[])
        .unwrap()
        .unwrap();
    let tx_after_stage = conn
        .query_i64(
            "SELECT COUNT(*) FROM transactions WHERE book_id = 'b_csv'",
            &[],
        )
        .unwrap()
        .unwrap();
    assert_eq!(oplog_after_stage, oplog_before);
    assert_eq!(tx_after_stage, tx_before);
    assert_eq!(
        snapshot_account_balances(&conn, "b_csv").unwrap(),
        bals_before
    );

    let proposals = list_proposals(&conn, "b_csv", Some("pending")).unwrap();
    assert_eq!(proposals.len(), 4);
    for p in &proposals {
        assert_eq!(p.tier, 1);
    }

    // Check tax split & merchant rule recommendation on staged proposals
    let p_tim1 = proposals
        .iter()
        .find(|p| p.id == staged.items[1].proposal_id.as_deref().unwrap())
        .unwrap();
    assert_eq!(p_tim1.subtotal_cents, 1_000);
    assert_eq!(p_tim1.tax_cents, 130);
    assert_eq!(p_tim1.total_cents, 1_130);
    assert_eq!(p_tim1.color_role, "expense_red");
    assert_eq!(p_tim1.payload["expenseAccount"], "8523");

    let p_unk = proposals
        .iter()
        .find(|p| p.id == staged.items[3].proposal_id.as_deref().unwrap())
        .unwrap();
    assert_eq!(p_unk.subtotal_cents, 2_000);
    assert_eq!(p_unk.tax_cents, 260);
    assert_eq!(p_unk.total_cents, 2_260);
    assert_eq!(p_unk.payload["expenseAccount"], "9270");

    let p_inc = proposals
        .iter()
        .find(|p| p.id == staged.items[4].proposal_id.as_deref().unwrap())
        .unwrap();
    assert_eq!(p_inc.subtotal_cents, 10_000);
    assert_eq!(p_inc.tax_cents, 1_300);
    assert_eq!(p_inc.total_cents, 11_300);
    assert_eq!(p_inc.color_role, "income_green");
    assert_eq!(p_inc.payload["revenueAccount"], "4000");

    // Re-importing the exact same CSV is 100% idempotent
    let repeat = stage_bank_csv_import(
        &conn,
        "b_csv",
        "1000",
        csv,
        &BankCsvImportOptions::default(),
        false,
        "2026-11-21T10:02:00Z",
    )
    .unwrap();
    assert_eq!(repeat.staged_count, 0);
    assert_eq!(repeat.deduplicated_count, 4);
    assert_eq!(repeat.skipped_matched_count, 1);
    assert_eq!(list_proposals(&conn, "b_csv", None).unwrap().len(), 4);

    // Owner confirms Tim Hortons #1, Unknown Supply (with 1-second category override to 8810), and Client Deposit
    let owner = CallerOrigin::InAppOwner {
        actor_id: "josh".to_string(),
    };
    resolve_proposal(
        &conn,
        "b_csv",
        &p_tim1.id,
        &owner,
        ProposalDecision::Approve {
            override_payload: None,
        },
        "mac",
        "2026-11-21T10:03:00Z",
    )
    .unwrap();
    resolve_proposal(
        &conn,
        "b_csv",
        &p_unk.id,
        &owner,
        ProposalDecision::Approve {
            override_payload: Some(json!({ "expenseAccount": "8810" })),
        },
        "mac",
        "2026-11-21T10:04:00Z",
    )
    .unwrap();
    resolve_proposal(
        &conn,
        "b_csv",
        &p_inc.id,
        &owner,
        ProposalDecision::Approve {
            override_payload: None,
        },
        "mac",
        "2026-11-21T10:05:00Z",
    )
    .unwrap();

    // Verify exact ledger balances & double-entry invariants after confirmation:
    // Bank 1000: 500,000 - 11,300 (AWS) - 1,130 (Tim) - 2,260 (Office) + 11,300 (Client) = 496,610
    // 8523 Meals: 1,065 (net 1,000 + non-recoverable half of the 130 HST)
    // 8810 Office: 2,000 | 8811 Software: 10,000
    // 1200 ITC: 1,300 + 65 (meals ITC is 50%) + 260 = 1,625
    // 4000 Revenue: 10,000 | 2200 Tax Payable: 1,300
    let bals_after = snapshot_account_balances(&conn, "b_csv").unwrap();
    assert_eq!(bals_after["b_csv:1000"].2, 496_610);
    assert_eq!(bals_after["b_csv:8523"].2, 1_065);
    assert_eq!(bals_after["b_csv:8810"].2, 2_000);
    assert_eq!(bals_after["b_csv:8811"].2, 10_000);
    assert_eq!(bals_after["b_csv:1200"].2, 1_625);
    assert_eq!(bals_after["b_csv:4000"].2, 10_000);
    assert_eq!(bals_after["b_csv:2200"].2, 1_300);

    let inv = verify_and_repair_book_invariants(&conn, "b_csv", false).unwrap();
    assert!(inv.ok, "ledger invariants failed: {:?}", inv.violations);

    // Re-importing after partial approval: approved rows now match posted transactions, pending row deduplicates!
    let after_approve = stage_bank_csv_import(
        &conn,
        "b_csv",
        "1000",
        csv,
        &BankCsvImportOptions::default(),
        false,
        "2026-11-21T10:06:00Z",
    )
    .unwrap();
    assert_eq!(after_approve.skipped_matched_count, 4);
    assert_eq!(after_approve.deduplicated_count, 1);
    assert_eq!(after_approve.staged_count, 0);
}

#[test]
fn rpc_bank_preview_and_stage_csv_import_end_to_end() {
    let dir = std::env::temp_dir().join(format!(
        "obb_bank_csv_rpc_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("ledger.sqlite");
    let db_str = db_path.to_str().unwrap();

    let call = |method: &str, params: Value| -> Value {
        let raw = json!({ "method": method, "params": params }).to_string();
        let resp_str = invoke_json(Some(db_str), &raw);
        let v: Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(v["ok"], true, "RPC {method} failed: {v}");
        v["data"].clone()
    };

    call(
        "book.create",
        json!({
            "bookId": "b_rpc",
            "name": "RPC Test Biz",
            "country": "CA",
            "region": "ON",
            "currency": "CAD",
            "taxRegistered": true,
            "openingBankCents": 100000
        }),
    );

    let csv_text = "2026-11-10,OFFICE DEPOT,-113.00\n";
    let preview = call(
        "bank.previewCsvImport",
        json!({
            "bookId": "b_rpc",
            "accountRef": "1000",
            "csvText": csv_text
        }),
    );
    assert_eq!(preview["newCount"], 1);
    assert_eq!(preview["rows"][0]["status"], "new");
    assert_eq!(preview["rows"][0]["taxCents"], 1300);

    let stage = call(
        "bank.stageCsvImport",
        json!({
            "bookId": "b_rpc",
            "accountRef": "1000",
            "csvText": csv_text,
            "dryRun": false,
            "now": "2026-11-21T12:00:00Z"
        }),
    );
    assert_eq!(stage["stagedCount"], 1);
    assert_eq!(stage["items"][0]["outcome"], "staged");

    let _ = std::fs::remove_dir_all(&dir);
}
