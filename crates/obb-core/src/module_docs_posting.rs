//! 用途：通用模块单据仓（jm_module_docs）开票、里程、账单、固定资产与薪酬入账分录构建。

use super::ModuleDocView;
use crate::errors::CoreError;
use crate::ledger_db::{resolve_account_meta, JournalEntryInput, JournalLineInput};
use crate::sales_tax::{
    allocate_tax_cents_for_rate, expense_tax_lines, income_tax_lines, sales_tax_for_book,
    stamp_sales_tax_split, TaxComponentSpec2,
};
use crate::money::Cents;
use crate::payroll_engine::{calculate_statutory_payslip_cents, PayrollRequest};
use crate::sqlite::DbConn;
use serde_json::json;

fn doc_provenance_json(doc: &ModuleDocView) -> String {
    let mut prov = json!({ "docId": doc.id, "docType": doc.doc_type });
    if let Some(pid) = doc
        .payload
        .get("projectId")
        .or_else(|| doc.payload.get("project_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(obj) = prov.as_object_mut() {
            obj.insert("projectId".to_string(), json!(pid));
        }
    }
    prov.to_string()
}

pub fn default_posting_for_module_doc(
    conn: &DbConn,
    doc: &ModuleDocView,
    next_version: i64,
) -> Result<Option<JournalEntryInput>, CoreError> {
    if doc.total_cents <= 0 {
        return Ok(None);
    }
    match doc.doc_type.as_str() {
        "invoice" => {
            let subtotal = if doc.subtotal_cents > 0 {
                doc.subtotal_cents
            } else {
                doc.total_cents - doc.tax_cents
            };
            let mut lines = vec![
                JournalLineInput {
                    id: None,
                    account: "1100".to_string(),
                    debit_cents: doc.total_cents,
                    credit_cents: 0,
                    tax_code: String::new(),
                    tax_rate_bps: 0,
                    report_line_at_entry: String::new(),
                    contact_id: doc.contact_id.clone(),
                    description: format!("Invoice {} receivable", doc.doc_number),
                },
                JournalLineInput {
                    id: None,
                    account: "4000".to_string(),
                    debit_cents: 0,
                    credit_cents: subtotal,
                    tax_code: if doc.tax_cents > 0 {
                        "TAX".to_string()
                    } else {
                        String::new()
                    },
                    tax_rate_bps: 0,
                    report_line_at_entry: "8000".to_string(),
                    contact_id: doc.contact_id.clone(),
                    description: format!("Invoice {} revenue", doc.doc_number),
                },
            ];
            let mut provenance_json = doc_provenance_json(doc);
            if doc.tax_cents > 0 {
                // Collected tax splits by component (GST/HST 2200, QST 2210, PST 2220).
                let book_tax = sales_tax_for_book(conn, &doc.book_id)?;
                let components = if book_tax.components.is_empty() {
                    vec![TaxComponentSpec2 { tax_type: "SALES_TAX".to_string(), rate: 0.0 }]
                } else {
                    book_tax.components.clone()
                };
                let effective_rate = if subtotal > 0 {
                    doc.tax_cents as f64 / subtotal as f64
                } else {
                    book_tax.combined_rate()
                };
                let allocated: Vec<_> = components
                    .iter()
                    .cloned()
                    .zip(allocate_tax_cents_for_rate(doc.tax_cents, &components, effective_rate))
                    .collect();
                let memo = format!("Invoice {}", doc.doc_number);
                let (tax_lines, components_json) =
                    income_tax_lines(conn, &doc.book_id, &allocated, &memo, &doc.contact_id, 0)?;
                // Single-component books keep the legacy line description.
                let tax_lines: Vec<_> = tax_lines
                    .into_iter()
                    .map(|mut l| {
                        if components.len() <= 1 {
                            l.description = format!("Invoice {} sales tax", doc.doc_number);
                        }
                        l
                    })
                    .collect();
                lines.extend(tax_lines);
                provenance_json =
                    stamp_sales_tax_split(&provenance_json, &book_tax.region, components_json);
            }
            let _ = resolve_account_meta(conn, &doc.book_id, "1100")?;
            Ok(Some(JournalEntryInput {
                id: format!("tx:doc:{}:v{}", doc.id, next_version),
                book_id: doc.book_id.clone(),
                entry_kind: "invoice".to_string(),
                date: doc.doc_date.clone(),
                status: "posted".to_string(),
                memo: format!("Issue invoice {}", doc.doc_number),
                contact_id: doc.contact_id.clone(),
                source_module_id: Some(doc.module_id.clone()),
                source_doc_id: Some(doc.id.clone()),
                drive_file_id: doc.drive_file_id.clone(),
                source_proposal_id: None,
                provenance_json,
                tax_cents: doc.tax_cents,
                lines,
            }))
        }
        "mileage_claim" => {
            let _ = resolve_account_meta(conn, &doc.book_id, "9281")?;
            Ok(Some(JournalEntryInput {
                id: format!("tx:doc:{}:v{}", doc.id, next_version),
                book_id: doc.book_id.clone(),
                entry_kind: "mileage".to_string(),
                date: doc.doc_date.clone(),
                status: "posted".to_string(),
                memo: if doc.summary.is_empty() {
                    format!("Mileage claim {}", doc.doc_number)
                } else {
                    doc.summary.clone()
                },
                contact_id: doc.contact_id.clone(),
                source_module_id: Some(doc.module_id.clone()),
                source_doc_id: Some(doc.id.clone()),
                drive_file_id: doc.drive_file_id.clone(),
                source_proposal_id: None,
                provenance_json: doc_provenance_json(doc),
                tax_cents: 0,
                lines: vec![
                    JournalLineInput {
                        id: None,
                        account: "9281".to_string(),
                        debit_cents: doc.total_cents,
                        credit_cents: 0,
                        tax_code: String::new(),
                        tax_rate_bps: 0,
                        report_line_at_entry: "9281".to_string(),
                        contact_id: None,
                        description: doc.summary.clone(),
                    },
                    JournalLineInput {
                        id: None,
                        account: "3000".to_string(),
                        debit_cents: 0,
                        credit_cents: doc.total_cents,
                        tax_code: String::new(),
                        tax_rate_bps: 0,
                        report_line_at_entry: String::new(),
                        contact_id: None,
                        description: doc.summary.clone(),
                    },
                ],
            }))
        }
        "bill" => {
            let expense_acc = doc
                .payload
                .get("expenseAccount")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("9270");
            let payable_acc = doc
                .payload
                .get("payableAccount")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("2100");
            let exp_meta = resolve_account_meta(conn, &doc.book_id, expense_acc)?;
            let pay_meta = resolve_account_meta(conn, &doc.book_id, payable_acc)?;
            // Bill tax splits by component: GST/HST ITC, QST ITR, PST and the
            // non-recoverable meals half stay in the expense account.
            let book_tax = sales_tax_for_book(conn, &doc.book_id)?;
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
            let allocated: Vec<_> = components
                .iter()
                .cloned()
                .zip(allocate_tax_cents_for_rate(doc_tax, &components, effective_rate))
                .collect();
            let memo = format!("Bill {}", doc.doc_number);
            let split = expense_tax_lines(
                conn,
                &doc.book_id,
                &book_tax,
                &allocated,
                exp_meta.itc_eligible,
                exp_meta.meals_percent,
                &memo,
                &doc.contact_id,
                0,
            )?;
            let exp_cents = net_cents + split.cost_tax_cents;
            let mut lines = Vec::new();
            if exp_cents > 0 {
                lines.push(JournalLineInput {
                    id: None,
                    account: exp_meta.id,
                    debit_cents: exp_cents,
                    credit_cents: 0,
                    tax_code: if doc.tax_cents > 0 {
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
            // Single-component books keep the legacy ITC line description.
            lines.extend(split.lines.into_iter().map(|mut l| {
                if components.len() <= 1 {
                    l.description = format!("Bill {} ITC", doc.doc_number);
                }
                l
            }));
            lines.push(JournalLineInput {
                id: None,
                account: pay_meta.id,
                debit_cents: 0,
                credit_cents: doc.total_cents,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: String::new(),
                contact_id: doc.contact_id.clone(),
                description: format!("Bill {} payable", doc.doc_number),
            });
            let provenance_json = stamp_sales_tax_split(
                &doc_provenance_json(doc),
                &book_tax.region,
                split.components_json,
            );
            Ok(Some(JournalEntryInput {
                id: format!("tx:doc:{}:v{}", doc.id, next_version),
                book_id: doc.book_id.clone(),
                entry_kind: "bill".to_string(),
                date: doc.doc_date.clone(),
                status: "posted".to_string(),
                memo: if doc.summary.is_empty() {
                    format!("Issue bill {}", doc.doc_number)
                } else {
                    doc.summary.clone()
                },
                contact_id: doc.contact_id.clone(),
                source_module_id: Some(doc.module_id.clone()),
                source_doc_id: Some(doc.id.clone()),
                drive_file_id: doc.drive_file_id.clone(),
                source_proposal_id: None,
                provenance_json,
                tax_cents: doc_tax,
                lines,
            }))
        }
        // `recurring_entry` and `reminder` are schedules/alerts and do not post GL entries on issue.
        "pay_run" => build_pay_run_posting(conn, doc, next_version),
        "fixed_asset" => build_fixed_asset_posting(conn, doc, next_version),
        _ => crate::capsule_vm::compile_declarative_posting(conn, doc, next_version),
    }
}

fn build_fixed_asset_posting(
    conn: &DbConn,
    doc: &ModuleDocView,
    next_version: i64,
) -> Result<Option<JournalEntryInput>, CoreError> {
    let post_acq = doc
        .payload
        .get("postAcquisition")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !post_acq || doc.total_cents <= 0 {
        return Ok(None);
    }
    let asset_acc = doc
        .payload
        .get("assetAccount")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("1500");
    let pay_acc = doc
        .payload
        .get("paymentAccount")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("1000");

    let asset_meta = if asset_acc == "1500" {
        let id = crate::fx_and_assets::ensure_fixed_asset_account(conn, &doc.book_id, &doc.updated_at)?;
        resolve_account_meta(conn, &doc.book_id, &id)?
    } else {
        resolve_account_meta(conn, &doc.book_id, asset_acc)?
    };
    let pay_meta = resolve_account_meta(conn, &doc.book_id, pay_acc)?;

    Ok(Some(JournalEntryInput {
        id: format!("tx:doc:{}:v{}", doc.id, next_version),
        book_id: doc.book_id.clone(),
        entry_kind: "fixed_asset".to_string(),
        date: doc.doc_date.clone(),
        status: "posted".to_string(),
        memo: if doc.summary.is_empty() {
            format!("Capitalize fixed asset {}", doc.doc_number)
        } else {
            doc.summary.clone()
        },
        contact_id: doc.contact_id.clone(),
        source_module_id: Some(doc.module_id.clone()),
        source_doc_id: Some(doc.id.clone()),
        drive_file_id: doc.drive_file_id.clone(),
        source_proposal_id: None,
        provenance_json: json!({ "docId": doc.id, "docType": doc.doc_type }).to_string(),
        tax_cents: 0,
        lines: vec![
            JournalLineInput {
                id: None,
                account: asset_meta.id,
                debit_cents: doc.total_cents,
                credit_cents: 0,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: asset_meta.report_line,
                contact_id: None,
                description: format!("Fixed asset {} acquisition", doc.doc_number),
            },
            JournalLineInput {
                id: None,
                account: pay_meta.id,
                debit_cents: 0,
                credit_cents: doc.total_cents,
                tax_code: String::new(),
                tax_rate_bps: 0,
                report_line_at_entry: pay_meta.report_line,
                contact_id: None,
                description: format!("Fixed asset {} payment", doc.doc_number),
            },
        ],
    }))
}

fn build_pay_run_posting(
    conn: &DbConn,
    doc: &ModuleDocView,
    next_version: i64,
) -> Result<Option<JournalEntryInput>, CoreError> {
    let (is_official, pack_id) = crate::taxpack::is_official_taxpack_for_book(conn, &doc.book_id)?;
    if !is_official {
        return Err(CoreError::non_official_taxpack_payroll_blocked(&pack_id));
    }
    let country = conn
        .query_string("SELECT country FROM books WHERE id = ?", &[doc.book_id.as_str().into()])?
        .unwrap_or_else(|| "CA".to_string());
    let is_na = country.eq_ignore_ascii_case("CA") || country.eq_ignore_ascii_case("US");

    let _ = resolve_account_meta(conn, &doc.book_id, "9060")?;
    let _ = resolve_account_meta(conn, &doc.book_id, "2300")?;
    let _ = resolve_account_meta(conn, &doc.book_id, "1000")?;

    let (total_expense, liabilities, net_pay, memo, provenance) = if is_na {
        let (exp, liab, net, gross, er_contrib, withheld) = resolve_na_pay_run_amounts(doc, &country)?;
        let memo = if doc.summary.is_empty() {
            format!("Issue pay run {}", doc.doc_number)
        } else {
            doc.summary.clone()
        };
        let prov = json!({
            "docId": doc.id,
            "docType": doc.doc_type,
            "country": country.to_ascii_uppercase(),
            "statutory": true,
            "grossCents": gross,
            "employeeWithheldCents": withheld,
            "employerContribCents": er_contrib,
            "payrollLiabilitiesCents": liab,
            "netPayCents": net,
            "totalExpenseCents": exp
        });
        (exp, liab, net, memo, prov)
    } else {
        // Non-CA/US: never invoke the CA/US statutory payroll engine; emit a generic payroll
        // posting template with an explicit local compliance notice.
        let exp = doc.total_cents;
        let liab = doc
            .payload
            .get("payrollLiabilitiesCents")
            .and_then(|v| v.as_i64())
            .unwrap_or(doc.tax_cents)
            .clamp(0, exp);
        let net = exp - liab;
        let notice = format!(
            "Generic payroll template for {country}: statutory payroll calculations are only supported for CA/US. Verify local tax, social contributions, and statutory filings."
        );
        let base_memo = if doc.summary.is_empty() {
            format!("Pay run {}", doc.doc_number)
        } else {
            doc.summary.clone()
        };
        let memo = format!("{base_memo} [Generic template — verify {country} statutory rules]");
        let prov = json!({
            "docId": doc.id,
            "docType": doc.doc_type,
            "country": country.to_ascii_uppercase(),
            "statutory": false,
            "mode": "generic_template",
            "complianceNotice": notice,
            "payrollLiabilitiesCents": liab,
            "netPayCents": net,
            "totalExpenseCents": exp
        });
        (exp, liab, net, memo, prov)
    };

    if total_expense <= 0 || liabilities < 0 || net_pay < 0 || liabilities + net_pay != total_expense {
        return Err(CoreError::new(
            "UNBALANCED_JOURNAL_ENTRY",
            format!(
                "pay_run '{}' totals do not balance: expense={total_expense}, liabilities={liabilities}, net={net_pay}",
                doc.id
            ),
        ));
    }

    let mut lines = vec![JournalLineInput {
        id: None,
        account: "9060".to_string(),
        debit_cents: total_expense,
        credit_cents: 0,
        tax_code: String::new(),
        tax_rate_bps: 0,
        report_line_at_entry: "9060".to_string(),
        contact_id: None,
        description: format!("Pay run {} wages & employer payroll taxes", doc.doc_number),
    }];
    if liabilities > 0 {
        lines.push(JournalLineInput {
            id: None,
            account: "2300".to_string(),
            debit_cents: 0,
            credit_cents: liabilities,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: String::new(),
            contact_id: None,
            description: format!("Pay run {} withholdings & employer contributions", doc.doc_number),
        });
    }
    if net_pay > 0 {
        lines.push(JournalLineInput {
            id: None,
            account: "1000".to_string(),
            debit_cents: 0,
            credit_cents: net_pay,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: String::new(),
            contact_id: None,
            description: format!("Pay run {} net pay disbursed", doc.doc_number),
        });
    }

    Ok(Some(JournalEntryInput {
        id: format!("tx:doc:{}:v{}", doc.id, next_version),
        book_id: doc.book_id.clone(),
        entry_kind: "payroll".to_string(),
        date: doc.doc_date.clone(),
        status: "posted".to_string(),
        memo,
        contact_id: None,
        source_module_id: Some(doc.module_id.clone()),
        source_doc_id: Some(doc.id.clone()),
        drive_file_id: doc.drive_file_id.clone(),
        source_proposal_id: None,
        provenance_json: provenance.to_string(),
        tax_cents: 0,
        lines,
    }))
}

fn resolve_na_pay_run_amounts(
    doc: &ModuleDocView,
    country: &str,
) -> Result<(i64, i64, i64, i64, i64, i64), CoreError> {
    if let Some(slips) = doc.payload.get("payslips").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        let (mut exp, mut liab, mut net, mut gross, mut er, mut wh) = (0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
        for s in slips {
            let g = s.get("grossCents").and_then(|v| v.as_i64()).unwrap_or(0);
            let w = s.get("employeeWithheldCents").and_then(|v| v.as_i64()).unwrap_or(0);
            let e = s.get("employerContribCents").and_then(|v| v.as_i64()).unwrap_or(0);
            let l = s.get("payrollLiabilitiesCents").and_then(|v| v.as_i64()).unwrap_or(w + e);
            let n = s.get("netPayCents").and_then(|v| v.as_i64()).unwrap_or(g - w);
            let t = s.get("totalExpenseCents").and_then(|v| v.as_i64()).unwrap_or(g + e);
            if t != l + n {
                return Err(CoreError::new(
                    "UNBALANCED_JOURNAL_ENTRY",
                    format!("payslip in '{}' is unbalanced: totalExpense={t}, liabilities={l}, net={n}", doc.id),
                ));
            }
            exp += t;
            liab += l;
            net += n;
            gross += g;
            er += e;
            wh += w;
        }
        return Ok((exp, liab, net, gross, er, wh));
    }

    if let Some(reqs) = doc.payload.get("payrollRequests").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        let (mut exp, mut liab, mut net, mut gross, mut er, mut wh) = (0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
        for r in reqs {
            let mut req: PayrollRequest = serde_json::from_value(r.get("req").cloned().unwrap_or_else(|| r.clone()))
                .map_err(|e| CoreError::invalid_input(format!("invalid pay_run request: {e}")))?;
            req.country = country.to_ascii_uppercase();
            let other_ded_cents = r
                .get("otherDeductionCents")
                .and_then(|v| v.as_i64())
                .unwrap_or_else(|| {
                    Cents::from_dollars(r.get("otherDeduction").and_then(|v| v.as_f64()).unwrap_or(0.0)).0
                });
            let c = calculate_statutory_payslip_cents(&req, other_ded_cents)?;
            exp += c.total_expense_cents;
            liab += c.payroll_liabilities_cents;
            net += c.net_pay_cents;
            gross += c.gross_cents;
            er += c.employer_contrib_cents;
            wh += c.employee_withheld_cents;
        }
        return Ok((exp, liab, net, gross, er, wh));
    }

    let exp = doc.total_cents;
    let liab = doc.tax_cents.max(0);
    let net = if doc.subtotal_cents > 0 || liab > 0 {
        doc.subtotal_cents
    } else {
        exp - liab
    };
    Ok((exp, liab, net, exp, 0, liab))
}
