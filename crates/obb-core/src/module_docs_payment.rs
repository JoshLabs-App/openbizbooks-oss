//! 用途：通用模块单据仓（jm_module_docs）应收与应付账单收付款核销入账。

use super::{get_module_doc, ModuleDocView};
use crate::errors::CoreError;
use crate::ledger_db::{
    post_journal_entry, resolve_account_meta, JournalEntryInput, JournalLineInput,
};
use crate::sales_tax::{
    allocate_tax_cents_for_rate, expense_tax_lines, sales_tax_for_book, stamp_sales_tax_split,
    TaxComponentSpec2,
};
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde_json::json;

#[allow(clippy::too_many_arguments)]
pub fn record_module_doc_payment(
    conn: &DbConn,
    book_id: &str,
    doc_id: &str,
    payment_tx_id: &str,
    payment_cents: i64,
    deposit_account: &str,
    ar_account: &str,
    payment_date: &str,
    source_proposal_id: Option<String>,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<(ModuleDocView, String), CoreError> {
    if payment_cents <= 0 {
        return Err(CoreError::invalid_input("payment_cents must be positive"));
    }
    let Some(doc) = get_module_doc(conn, book_id, doc_id)? else {
        return Err(CoreError::not_found(
            "DOCUMENT_NOT_FOUND",
            format!("module document '{doc_id}' not found in book '{book_id}'"),
        ));
    };
    if !matches!(doc.status.as_str(), "issued" | "sent" | "partial") {
        return Err(CoreError::with_recovery(
            "INVALID_DOCUMENT_STATE",
            format!(
                "cannot record payment on '{}' while status is '{}'",
                doc_id, doc.status
            ),
            "Issue or send the document before recording customer payments.",
            Some("propose_document_transition"),
        ));
    }
    let remaining = doc.total_cents - doc.paid_cents;
    if payment_cents > remaining {
        return Err(CoreError::invalid_input(format!(
            "payment {} cents exceeds remaining balance {} cents on '{}'",
            payment_cents, remaining, doc_id
        )));
    }

    let je = JournalEntryInput {
        id: payment_tx_id.to_string(),
        book_id: book_id.to_string(),
        entry_kind: "payment".to_string(),
        date: payment_date.to_string(),
        status: "posted".to_string(),
        memo: format!("Payment for {} {}", doc.doc_type, doc.doc_number),
        contact_id: doc.contact_id.clone(),
        source_module_id: Some(doc.module_id.clone()),
        source_doc_id: Some(doc.id.clone()),
        drive_file_id: doc.drive_file_id.clone(),
        source_proposal_id,
        provenance_json: json!({ "docId": doc.id, "paymentCents": payment_cents }).to_string(),
        tax_cents: 0,
        lines: vec![
            JournalLineInput {
                id: None,
                account: deposit_account.to_string(),
                debit_cents: payment_cents,
                credit_cents: 0,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: doc.contact_id.clone(),
                description: format!("Deposit for {}", doc.doc_number),
            },
            JournalLineInput {
                id: None,
                account: ar_account.to_string(),
                debit_cents: 0,
                credit_cents: payment_cents,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: doc.contact_id.clone(),
                description: format!("AR settlement for {}", doc.doc_number),
            },
        ],
    };
    let posted = post_journal_entry(conn, &je, device_id, now_iso, record_oplog)?;

    let new_paid = doc.paid_cents + payment_cents;
    let new_status = if new_paid >= doc.total_cents {
        "paid"
    } else {
        "partial"
    };

    conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 1 WHERE id = 1",
        &[],
    )?;
    let upd_res = conn.execute(
        "UPDATE jm_module_docs SET paid_cents = ?, status = ?, updated_at = ? WHERE id = ? AND book_id = ?",
        &[
            new_paid.into(),
            new_status.into(),
            now_iso.into(),
            doc_id.into(),
            book_id.into(),
        ],
    );
    let _ = conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 0 WHERE id = 1",
        &[],
    );
    upd_res?;

    if record_oplog {
        record_entity_mutation(
            conn,
            book_id,
            "module_doc",
            doc_id,
            "upsert",
            device_id,
            now_iso,
        )?;
    }

    let updated = get_module_doc(conn, book_id, doc_id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "module document disappeared"))?;
    Ok((updated, posted.id))
}

/// 把「现金其实已经付了、但工资单文档仍显示未付」的已发工资单标记为已付，**不产生任何新分录**。
///
/// 用途：工资已经按实际口径记了现金分录（例如导入的历史分录，或发出工资单时带的显式分录），
/// 文档的 `paid_cents` 却是 0，界面会显示「未付」。`record_module_doc_payment` 是客户收款
/// （借存款科目、贷应收），套在发薪上会多记一笔现金，所以这里单独做一个「只改付款状态与关联」的入口。
///
/// - 仅限 `pay_run`，状态须是 issued / sent / partial。
/// - 必须有已入账的关联分录：`settlement_tx_id`（显式指定）或文档自己的 `posted_transaction_id`；
///   该分录必须存在、属于本账本、状态是 posted，否则拒绝（没有现金分录就不能说已付）。
/// - `paid_cents` 缺省为文档总额；不得超过总额，也不得小于现有已付。付满变 `paid`，否则 `partial`。
/// - 金额、负载、分录、各科目余额一概不动（受 `jm_guard_locked_module_doc_immutable_fields` 触发器保护）。
#[allow(clippy::too_many_arguments)]
pub fn mark_pay_run_paid_existing(
    conn: &DbConn,
    book_id: &str,
    doc_id: &str,
    paid_cents: Option<i64>,
    settlement_tx_id: Option<&str>,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<ModuleDocView, CoreError> {
    let Some(doc) = get_module_doc(conn, book_id, doc_id)? else {
        return Err(CoreError::not_found(
            "DOCUMENT_NOT_FOUND",
            format!("module document '{doc_id}' not found in book '{book_id}'"),
        ));
    };
    if doc.doc_type != "pay_run" {
        return Err(CoreError::invalid_input(format!(
            "only pay_run documents can be marked paid against an existing entry (got '{}')",
            doc.doc_type
        )));
    }
    if !matches!(doc.status.as_str(), "issued" | "sent" | "partial") {
        return Err(CoreError::with_recovery(
            "INVALID_DOCUMENT_STATE",
            format!("cannot mark '{}' paid while status is '{}'", doc_id, doc.status),
            "Only issued, sent or partial pay runs can be marked paid.",
            Some("propose_document_transition"),
        ));
    }
    let link = settlement_tx_id
        .map(|s| s.to_string())
        .or_else(|| doc.posted_transaction_id.clone());
    let Some(link) = link else {
        return Err(CoreError::with_recovery(
            "PAYMENT_LINK_REQUIRED",
            format!("pay run '{doc_id}' has no linked cash entry"),
            "Pass settlementTxId pointing at the posted entry that already paid this run.",
            None,
        ));
    };
    let rows = conn.query_json_rows(
        "SELECT status FROM transactions WHERE id = ? AND book_id = ?",
        &[link.as_str().into(), book_id.into()],
    )?;
    let linked_ok = rows
        .first()
        .and_then(|r| r.get("status"))
        .and_then(|v| v.as_str())
        == Some("posted");
    if !linked_ok {
        return Err(CoreError::with_recovery(
            "PAYMENT_LINK_INVALID",
            format!("settlement entry '{link}' is not a posted entry of this book"),
            "Pass the id of an existing posted entry that already recorded the cash paid.",
            None,
        ));
    }
    let target = paid_cents.unwrap_or(doc.total_cents);
    if target > doc.total_cents || target < doc.paid_cents || target <= 0 {
        return Err(CoreError::invalid_input(format!(
            "paid_cents {} must be between the already-paid {} and the total {}",
            target, doc.paid_cents, doc.total_cents
        )));
    }
    let next_status = if target == doc.total_cents { "paid" } else { "partial" };
    conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 1 WHERE id = 1",
        &[],
    )?;
    let upd = conn.execute(
        "UPDATE jm_module_docs SET status = ?, paid_cents = ?, updated_at = ? WHERE id = ? AND book_id = ?",
        &[
            next_status.into(),
            target.into(),
            now_iso.into(),
            doc_id.into(),
            book_id.into(),
        ],
    );
    let _ = conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 0 WHERE id = 1",
        &[],
    );
    upd?;
    if record_oplog {
        record_entity_mutation(conn, book_id, "module_doc", doc_id, "upsert", device_id, now_iso)?;
    }
    get_module_doc(conn, book_id, doc_id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "module document disappeared"))
}

/// Settles an open `bill` document (partial or full).
///
/// - If the bill was already issued/accrued (`posted_transaction_id.is_some()`), debits Accounts
///   Payable (`payableAccount`, default `2100`) and credits `payment_account` (default `1000`).
/// - If the bill was not yet accrued (`posted_transaction_id.is_none()`, e.g. draft or unposted
///   historical bill), debits `expenseAccount` (plus `1200` ITC when tax-registered and eligible)
///   and credits `payment_account`.
#[allow(clippy::too_many_arguments)]
pub fn record_bill_payment(
    conn: &DbConn,
    book_id: &str,
    doc_id: &str,
    payment_tx_id: &str,
    payment_cents: i64,
    payment_account: &str,
    payment_date: &str,
    drive_file_id: Option<String>,
    source_proposal_id: Option<String>,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<(ModuleDocView, String), CoreError> {
    if payment_cents <= 0 {
        return Err(CoreError::invalid_input("payment_cents must be positive"));
    }
    let Some(doc) = get_module_doc(conn, book_id, doc_id)? else {
        return Err(CoreError::not_found(
            "DOCUMENT_NOT_FOUND",
            format!("module document '{doc_id}' not found in book '{book_id}'"),
        ));
    };
    if doc.doc_type != "bill" {
        return Err(CoreError::invalid_input(format!(
            "document '{}' has type '{}', expected 'bill'",
            doc_id, doc.doc_type
        )));
    }
    if !matches!(doc.status.as_str(), "draft" | "issued" | "sent" | "partial") {
        return Err(CoreError::with_recovery(
            "INVALID_DOCUMENT_STATE",
            format!(
                "cannot pay bill '{}' while status is '{}'",
                doc_id, doc.status
            ),
            "Only draft, issued, sent or partial bills with an open balance can be paid.",
            None,
        ));
    }
    let remaining = doc.total_cents - doc.paid_cents;
    if payment_cents > remaining {
        return Err(CoreError::invalid_input(format!(
            "payment {} cents exceeds remaining balance {} cents on '{}'",
            payment_cents, remaining, doc_id
        )));
    }

    let pay_meta = resolve_account_meta(conn, book_id, payment_account)?;
    let (lines, tax_cents, mode, split_stamp) = if doc.posted_transaction_id.is_some() {
        let payable_acc = doc
            .payload
            .get("payableAccount")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("2100");
        let ap_meta = resolve_account_meta(conn, book_id, payable_acc)?;
        (
            vec![
                JournalLineInput {
                    id: None,
                    account: ap_meta.id,
                    debit_cents: payment_cents,
                    credit_cents: 0,
                    tax_code: String::new(),
                    tax_rate_bps: 0,
                    report_line_at_entry: String::new(),
                    contact_id: doc.contact_id.clone(),
                    description: format!("AP settlement for {}", doc.doc_number),
                },
                JournalLineInput {
                    id: None,
                    account: pay_meta.id,
                    debit_cents: 0,
                    credit_cents: payment_cents,
                    tax_code: String::new(),
                    tax_rate_bps: 0,
                    report_line_at_entry: String::new(),
                    contact_id: doc.contact_id.clone(),
                    description: format!("Payment for {}", doc.doc_number),
                },
            ],
            0i64,
            "payable_settlement",
            None,
        )
    } else {
        let expense_acc = doc
            .payload
            .get("expenseAccount")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("9270");
        let exp_meta = resolve_account_meta(conn, book_id, expense_acc)?;
        // Recoverable tax splits by component (GST/HST ITC, QST ITR, PST in
        // cost, meals half). Cumulative allocation per component keeps partial
        // payments exact: each payment claims its share of the bill's tax.
        let book_tax = sales_tax_for_book(conn, book_id)?;
        let doc_tax = if doc.tax_cents > 0 && doc.tax_cents <= doc.total_cents {
            doc.tax_cents
        } else {
            0
        };
        let components = if book_tax.components.is_empty() && doc_tax > 0 {
            vec![TaxComponentSpec2 { tax_type: "SALES_TAX".to_string(), rate: 0.0 }]
        } else {
            book_tax.components.clone()
        };
        let net_cents = doc.total_cents - doc_tax;
        let effective_rate = if net_cents > 0 {
            doc_tax as f64 / net_cents as f64
        } else {
            book_tax.combined_rate()
        };
        let full_allocated = allocate_tax_cents_for_rate(doc_tax, &components, effective_rate);
        let share = |full: i64| -> i64 {
            if doc.total_cents <= 0 {
                return 0;
            }
            let cum_before =
                (full as i128 * doc.paid_cents as i128 / doc.total_cents as i128) as i64;
            let cum_after = (full as i128 * (doc.paid_cents + payment_cents) as i128
                / doc.total_cents as i128) as i64;
            (cum_after - cum_before).max(0)
        };
        let allocated: Vec<_> = components
            .iter()
            .cloned()
            .zip(full_allocated.iter().map(|f| share(*f)))
            .collect();
        let payment_tax: i64 = allocated.iter().map(|(_, c)| *c).sum();
        let memo = format!("Bill {}", doc.doc_number);
        let split = expense_tax_lines(
            conn,
            book_id,
            &book_tax,
            &allocated,
            exp_meta.itc_eligible,
            exp_meta.meals_percent,
            &memo,
            &doc.contact_id,
            0,
        )?;
        let recoverable_cents = split.itc_cents + split.itr_cents;
        let exp_cents = payment_cents - recoverable_cents;
        let mut ls = Vec::new();
        if exp_cents > 0 {
            ls.push(JournalLineInput {
                id: None,
                account: exp_meta.id,
                debit_cents: exp_cents,
                credit_cents: 0,
                tax_code: if payment_tax > 0 {
                    "TAX".to_string()
                } else {
                    String::new()
                },
                tax_rate_bps: 0,
                report_line_at_entry: exp_meta.report_line,
                contact_id: doc.contact_id.clone(),
                description: format!("Bill {} expense", doc.doc_number),
            });
        }
        ls.extend(split.lines.into_iter().map(|mut l| {
            if components.len() <= 1 {
                l.description = format!("Bill {} ITC", doc.doc_number);
            }
            l
        }));
        ls.push(JournalLineInput {
            id: None,
            account: pay_meta.id,
            debit_cents: 0,
            credit_cents: payment_cents,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: String::new(),
            contact_id: doc.contact_id.clone(),
            description: format!("Payment for {}", doc.doc_number),
        });
        let stamp = (book_tax.region.clone(), split.components_json);
        (ls, payment_tax, "direct_expense", Some(stamp))
    };

    let vendor = doc
        .payload
        .get("vendorName")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let memo = if vendor.is_empty() {
        format!("Pay bill {}", doc.doc_number)
    } else {
        format!("Pay bill {} · {vendor}", doc.doc_number)
    };
    let je = JournalEntryInput {
        id: payment_tx_id.to_string(),
        book_id: book_id.to_string(),
        entry_kind: "bill_payment".to_string(),
        date: payment_date.to_string(),
        status: "posted".to_string(),
        memo,
        contact_id: doc.contact_id.clone(),
        source_module_id: Some(doc.module_id.clone()),
        source_doc_id: Some(doc.id.clone()),
        drive_file_id: drive_file_id.or_else(|| doc.drive_file_id.clone()),
        source_proposal_id,
        provenance_json: match &split_stamp {
            Some((region, components_json)) => stamp_sales_tax_split(
                &json!({ "docId": doc.id, "paymentCents": payment_cents, "mode": mode }).to_string(),
                region,
                components_json.clone(),
            ),
            None => json!({ "docId": doc.id, "paymentCents": payment_cents, "mode": mode }).to_string(),
        },
        tax_cents,
        lines,
    };
    let posted = post_journal_entry(conn, &je, device_id, now_iso, record_oplog)?;

    let new_paid = doc.paid_cents + payment_cents;
    let new_status = if new_paid >= doc.total_cents {
        "paid"
    } else {
        "partial"
    };

    conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 1 WHERE id = 1",
        &[],
    )?;
    let upd_res = conn.execute(
        "UPDATE jm_module_docs SET paid_cents = ?, status = ?, is_locked = 1, updated_at = ? WHERE id = ? AND book_id = ?",
        &[
            new_paid.into(),
            new_status.into(),
            now_iso.into(),
            doc_id.into(),
            book_id.into(),
        ],
    );
    let _ = conn.execute(
        "UPDATE jm_core_context SET status_transition_open = 0 WHERE id = 1",
        &[],
    );
    upd_res?;

    if record_oplog {
        record_entity_mutation(
            conn,
            book_id,
            "module_doc",
            doc_id,
            "upsert",
            device_id,
            now_iso,
        )?;
    }

    let updated = get_module_doc(conn, book_id, doc_id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "module document disappeared"))?;
    Ok((updated, posted.id))
}
