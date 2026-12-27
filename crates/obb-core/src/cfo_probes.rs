//! 用途：确定性 CFO 巡检探针（逾期发票、待批卡片、报税倒计时、疑似重记与 GST 登记线）。
//! Deterministic CFO Briefing Probes (`cfo_probes`).
//!
//! Combines always-on core probes (pending AI proposals, GST registration threshold,
//! duplicate expense receipts) with module-gated probes (`mod-invoicing` overdue receivables,
//! `mod-payroll` draft pay runs) so unenabled modules emit zero noise.

#[path = "cfo_probes_audit.rs"]
mod audit;

pub use audit::{dismiss_audit_alert, list_dismissed_audits, restore_audit_alert};

use self::audit::{
    collect_overdue_invoices_probe, collect_project_budget_probe,
    collect_sales_tax_due_probe, collect_ungeocoded_clients_probe,
    collect_upcoming_bills_reminders_probe, collect_year_end_depreciation_probe,
    dismissed_map_from_meta,
};
use crate::errors::{is_zh_locale, CoreError};
use crate::module_registry::is_module_enabled;
use crate::money::Cents;
use crate::probe_policy::{
    is_probe_suppressed, missing_receipt_threshold_cents, probe_ignore_through_date,
    probe_policies_from_meta,
};
use crate::sqlite::DbConn;
use crate::tax_engine::{compute_gst_threshold_status, RevenueEntry};
use crate::taxpack::active_taxpack;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CfoProbeAlert {
    pub probe_id: String,
    pub module_id: String,
    pub severity: String, // "action_required" | "warning" | "info"
    pub title: String,
    pub summary: String,
    pub amount_cents: i64,
    pub suggested_tool: Option<String>,
    pub details: Value,
}

pub fn evaluate_cfo_probes(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
) -> Result<Vec<CfoProbeAlert>, CoreError> {
    evaluate_cfo_probes_localized(conn, book_id, as_of_date, None)
}

pub fn evaluate_cfo_probes_localized(
    conn: &DbConn,
    book_id: &str,
    as_of_date: &str,
    locale: Option<&str>,
) -> Result<Vec<CfoProbeAlert>, CoreError> {
    let mut alerts = Vec::new();

    let book_rows = conn.query_json_rows(
        "SELECT country, tax_registered, tax_reporting_period, fiscal_year_end_month, legal_form, metadata_json, created_at FROM books WHERE id = ?",
        &[book_id.into()],
    )?;
    let posted_tx_count = conn
        .query_i64(
            "SELECT COUNT(*) FROM transactions WHERE book_id = ? AND status = 'posted'",
            &[book_id.into()],
        )?
        .unwrap_or(0);
    let book_created_date = book_rows
        .first()
        .and_then(|b| b.get("created_at").and_then(|v| v.as_str()))
        .map(|s| s.chars().take(10).collect::<String>())
        .unwrap_or_default();
    let book_age_days = if book_created_date.len() == 10 {
        conn.query_i64(
            "SELECT CAST(julianday(?) - julianday(?) AS INTEGER)",
            &[as_of_date.into(), book_created_date.as_str().into()],
        )?
        .unwrap_or(0)
    } else {
        0
    };
    let suppress_periodic_nag = posted_tx_count == 0 || book_age_days < 7;
    let book_meta: Value = book_rows
        .first()
        .and_then(|b| b.get("metadata_json").and_then(|v| v.as_str()))
        .and_then(|raw| serde_json::from_str(raw).ok())
        .filter(|v: &Value| v.is_object())
        .unwrap_or_else(|| json!({}));
    let dismissed = dismissed_map_from_meta(&book_meta);
    let policies = probe_policies_from_meta(&book_meta);
    let effective_locale = locale
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            book_meta
                .get("locale")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("en");
    let zh = is_zh_locale(effective_locale);

    // 1. Core Probe: Pending AI Proposals awaiting owner confirmation
    let pending_rows = conn.query_json_rows(
        r#"SELECT COUNT(*) AS cnt, COALESCE(SUM(total_cents), 0) AS sum_cents
           FROM ai_proposals
           WHERE book_id = ? AND status = 'pending'"#,
        &[book_id.into()],
    )?;
    if let Some(p) = pending_rows.first() {
        let cnt = p.get("cnt").and_then(|v| v.as_i64()).unwrap_or(0);
        let sum_cents = p.get("sum_cents").and_then(|v| v.as_i64()).unwrap_or(0);
        if cnt > 0 {
            let (title, summary) = if zh {
                (
                    format!("{cnt} 笔待确认记账卡片"),
                    format!(
                        "共有 {cnt} 张待确认卡片（合计 ${}），点一下即可入账。",
                        Cents(sum_cents).to_fixed2()
                    ),
                )
            } else {
                (
                    format!("{cnt} pending AI proposal(s) awaiting confirmation"),
                    format!(
                        "{cnt} staged proposal(s) totaling ${} ready for 1-second card approval.",
                        Cents(sum_cents).to_fixed2()
                    ),
                )
            };
            alerts.push(CfoProbeAlert {
                probe_id: "pending_ai_proposals".to_string(),
                module_id: "core".to_string(),
                severity: "action_required".to_string(),
                title,
                summary,
                amount_cents: sum_cents,
                suggested_tool: Some("list_pending_proposals".to_string()),
                details: json!({ "pendingCount": cnt, "totalCents": sum_cents }),
            });
        }
    }

    // 2. Core Probe: CA GST/HST $30,000 Rolling 12-Month Registration Threshold
    if let Some(book) = book_rows.first() {
        let country = book.get("country").and_then(|v| v.as_str()).unwrap_or("CA");
        let tax_reg = book.get("tax_registered").and_then(|v| v.as_i64()).unwrap_or(0) != 0;
        if country == "CA" && !tax_reg {
            let rev_rows = conn.query_json_rows(
                r#"SELECT t.date, tl.credit_cents
                   FROM transaction_lines tl
                   INNER JOIN transactions t ON t.id = tl.transaction_id
                   INNER JOIN accounts a ON a.id = tl.account_id
                   WHERE t.book_id = ? AND t.status = 'posted' AND a.kind = 'revenue' AND tl.credit_cents > 0"#,
                &[book_id.into()],
            )?;
            let entries: Vec<RevenueEntry> = rev_rows
                .into_iter()
                .map(|r| RevenueEntry {
                    date: r.get("date").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                    amount: Cents(r.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0))
                        .to_dollars(),
                })
                .collect();
            let pack = active_taxpack();
            let status = compute_gst_threshold_status(&entries, as_of_date, &pack);
            if status.must_register || status.approaching {
                let rolling_cents = Cents::from_dollars(status.rolling_total).0;
                let (title, summary) = if zh {
                    (
                        if status.must_register {
                            "近 12 个月收入已超过 $30,000 消费税登记线".to_string()
                        } else {
                            "接近 $30,000 消费税（GST/HST）登记线".to_string()
                        },
                        format!(
                            "近 12 个月累计收入 ${}（已达 $30,000 门槛的 {}%）。",
                            Cents(rolling_cents).to_fixed2(),
                            status.percent_of_threshold
                        ),
                    )
                } else {
                    (
                        if status.must_register {
                            "CRA $30,000 GST/HST registration threshold exceeded".to_string()
                        } else {
                            "Approaching CRA $30,000 GST/HST threshold".to_string()
                        },
                        format!(
                            "Rolling 12-month revenue is ${} ({}% of $30,000 threshold).",
                            Cents(rolling_cents).to_fixed2(),
                            status.percent_of_threshold
                        ),
                    )
                };
                alerts.push(CfoProbeAlert {
                    probe_id: "ca_gst_registration_threshold".to_string(),
                    module_id: "core".to_string(),
                    severity: if status.must_register {
                        "action_required".to_string()
                    } else {
                        "warning".to_string()
                    },
                    title,
                    summary,
                    amount_cents: rolling_cents,
                    suggested_tool: Some("get_tax_and_cashflow_status".to_string()),
                    details: serde_json::to_value(status).unwrap_or_else(|_| json!({})),
                });
            }
        }
    }

    // 3. Core Probe: Duplicate Expense Suspect Check (same date & same positive total_cents, undismissed)
    let dup_ignore_through = probe_ignore_through_date(&policies, "duplicate_expense_suspect");
    for dup in crate::duplicate_expenses::list_duplicate_expense_groups(conn, book_id)? {
        if let Some(ref cutoff) = dup_ignore_through {
            if dup.date.as_str() <= cutoff.as_str() {
                continue;
            }
        }
        let audit_key = format!("dup:{}:{}", dup.date, dup.total_cents);
        if dismissed.contains_key(&audit_key) {
            continue;
        }
        let (title, summary) = if zh {
            (
                format!("{} 疑似有重复记账", dup.date),
                format!(
                    "{} 发现 {} 笔金额同为 ${} 的支出，请核对是否重复；若确认正常可标为正常。",
                    dup.date,
                    dup.count,
                    Cents(dup.total_cents).to_fixed2()
                ),
            )
        } else {
            (
                format!("Possible duplicate expense on {}", dup.date),
                format!(
                    "{} posted expenses of ${} found on {}.",
                    dup.count,
                    Cents(dup.total_cents).to_fixed2(),
                    dup.date
                ),
            )
        };
        let mut details = serde_json::to_value(&dup).unwrap_or_else(|_| json!({}));
        if let Some(obj) = details.as_object_mut() {
            obj.insert("auditKey".to_string(), json!(audit_key));
        }
        alerts.push(CfoProbeAlert {
            probe_id: "duplicate_expense_suspect".to_string(),
            module_id: "core".to_string(),
            severity: "warning".to_string(),
            title,
            summary,
            amount_cents: dup.redundant_total_cents,
            suggested_tool: Some("query_ledger".to_string()),
            details,
        });
    }

    // 3a. Core Probe: Large Expense Missing Receipt Photo (>= threshold, no drive_file_id)
    let receipt_threshold = missing_receipt_threshold_cents(&policies);
    let receipt_ignore_through = probe_ignore_through_date(&policies, "missing_receipt_audit");
    let missing_receipt_rows = conn.query_json_rows(
        r#"SELECT id, date, total_cents, memo, COALESCE(drive_file_id, '') AS drive_file_id
           FROM transactions
           WHERE book_id = ?
             AND status = 'posted'
             AND entry_kind = 'expense'
             AND total_cents >= ?
             AND (COALESCE(trim(drive_file_id), '') = '' OR trim(drive_file_id) LIKE 'local:%')
           ORDER BY date DESC, total_cents DESC, id ASC"#,
        &[book_id.into(), receipt_threshold.into()],
    )?;
    let active_missing: Vec<_> = missing_receipt_rows
        .into_iter()
        .filter(|r| {
            let tx_id = r.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            let tx_date = r.get("date").and_then(|v| v.as_str()).unwrap_or_default();
            if let Some(ref cutoff) = receipt_ignore_through {
                if !tx_date.is_empty() && tx_date <= cutoff.as_str() {
                    return false;
                }
            }
            let audit_key = format!("missing_receipt:{tx_id}");
            !tx_id.is_empty() && !dismissed.contains_key(&audit_key)
        })
        .collect();
    if !active_missing.is_empty() {
        let missing_count = active_missing.len();
        let total_cents: i64 = active_missing
            .iter()
            .map(|r| r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0))
            .sum();
        let tx_ids: Vec<String> = active_missing
            .iter()
            .take(10)
            .filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(String::from))
            .collect();
        let audit_keys: Vec<String> = tx_ids
            .iter()
            .map(|id| format!("missing_receipt:{id}"))
            .collect();
        let local_pending_count = active_missing
            .iter()
            .filter(|r| {
                crate::drive_files::is_local_receipt_id(
                    r.get("drive_file_id").and_then(|v| v.as_str()).unwrap_or_default(),
                )
            })
            .count();
        let items: Vec<Value> = active_missing
            .iter()
            .take(10)
            .map(|r| {
                let id = r.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                let fid = r.get("drive_file_id").and_then(|v| v.as_str()).unwrap_or_default();
                json!({
                    "transactionId": id,
                    "auditKey": format!("missing_receipt:{id}"),
                    "date": r.get("date").and_then(|v| v.as_str()).unwrap_or_default(),
                    "totalCents": r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0),
                    "memo": r.get("memo").and_then(|v| v.as_str()).unwrap_or_default(),
                    "localPending": crate::drive_files::is_local_receipt_id(fid),
                })
            })
            .collect();
        let thr_str = Cents(receipt_threshold).to_fixed2();
        let total_str = Cents(total_cents).to_fixed2();
        let (title, summary) = if local_pending_count == 0 {
            if zh {
                (
                    format!("{missing_count} 笔大额支出待补拍小票"),
                    format!(
                        "共有 {missing_count} 笔满 ${thr_str} 的支出尚未附小票照片，合计 ${total_str}，建议补拍或标为正常。"
                    ),
                )
            } else {
                (
                    format!("{missing_count} large expense(s) missing receipt photo"),
                    format!(
                        "{missing_count} posted expense(s) of ${thr_str}+ totaling ${total_str} have no receipt attached."
                    ),
                )
            }
        } else if local_pending_count == missing_count {
            if zh {
                (
                    format!("{local_pending_count} 笔大额支出小票仅存本机待上云"),
                    format!(
                        "共有 {local_pending_count} 笔满 ${thr_str} 的支出已存本机小票但尚未同步云盘（合计 ${total_str}），连上 Google Drive 后将自动补传归档。"
                    ),
                )
            } else {
                (
                    format!("{local_pending_count} large expense receipt(s) pending cloud upload"),
                    format!(
                        "{local_pending_count} posted expense(s) of ${thr_str}+ totaling ${total_str} have local-only receipts awaiting Google Drive sync."
                    ),
                )
            }
        } else if zh {
            (
                format!("{missing_count} 笔大额支出待补拍或上传小票"),
                format!(
                    "共有 {missing_count} 笔满 ${thr_str} 的支出尚未完成云端小票归档（其中 {local_pending_count} 笔已存本机待上云），合计 ${total_str}。"
                ),
            )
        } else {
            (
                format!("{missing_count} large expense(s) missing cloud receipt"),
                format!(
                    "{missing_count} posted expense(s) of ${thr_str}+ totaling ${total_str} have no cloud receipt ({local_pending_count} stored locally pending upload)."
                ),
            )
        };
        alerts.push(CfoProbeAlert {
            probe_id: "missing_receipt_audit".to_string(),
            module_id: "core".to_string(),
            severity: "info".to_string(),
            title,
            summary,
            amount_cents: total_cents,
            suggested_tool: Some("query_ledger".to_string()),
            details: json!({
                "missingCount": missing_count,
                "localPendingCount": local_pending_count,
                "totalCents": total_cents,
                "thresholdCents": receipt_threshold,
                "transactionIds": tx_ids,
                "auditKeys": audit_keys,
                "items": items
            }),
        });
    }

    // 3b. Core Probe: sales-tax return for the just-closed filing period is due within 30 days
    if let Some(book) = book_rows.first() {
        if let Some(body) = collect_sales_tax_due_probe(conn, book_id, book, as_of_date, zh)? {
            alerts.push(CfoProbeAlert {
                probe_id: "sales_tax_filing_due".to_string(),
                module_id: "core".to_string(),
                severity: body.severity,
                title: body.title,
                summary: body.summary,
                amount_cents: body.amount_cents,
                suggested_tool: body.suggested_tool,
                details: body.details,
            });
        }
    }

    // 4. Module-Gated Probe: Overdue Invoices (ONLY when `mod-invoicing` is enabled!)
    if is_module_enabled(conn, book_id, "mod-invoicing")? {
        if let Some(body) = collect_overdue_invoices_probe(conn, book_id, as_of_date, zh)? {
            alerts.push(CfoProbeAlert {
                probe_id: "overdue_invoices".to_string(),
                module_id: "mod-invoicing".to_string(),
                severity: body.severity,
                title: body.title,
                summary: body.summary,
                amount_cents: body.amount_cents,
                suggested_tool: body.suggested_tool,
                details: body.details,
            });
        }
    }

    // 4b. Module-Gated Probe: no business trips logged recently (ONLY when `mod-mileage` is enabled
    // and the book is past its initial 7-day / 0-transaction grace period)
    if !suppress_periodic_nag && is_module_enabled(conn, book_id, "mod-mileage")? {
        let recent = conn
            .query_i64(
                r#"SELECT COUNT(*) FROM jm_module_docs
                   WHERE book_id = ? AND module_id = 'mod-mileage' AND doc_type = 'mileage_claim'
                     AND status != 'void' AND doc_date > date(?, '-14 days') AND doc_date <= ?"#,
                &[book_id.into(), as_of_date.into(), as_of_date.into()],
            )?
            .unwrap_or(0);
        if recent == 0 {
            let (title, summary) = if zh {
                (
                    "近 14 天暂无公务出行里程记录".to_string(),
                    format!("截至 {as_of_date} 的近 14 天内未登记公务用车里程，漏记会少算可抵扣额度。"),
                )
            } else {
                (
                    "No business trips logged in the last 14 days".to_string(),
                    format!(
                        "Mileage tracking is on but no trips were logged in the 14 days up to {as_of_date}; unlogged trips are lost deductions."
                    ),
                )
            };
            alerts.push(CfoProbeAlert {
                probe_id: "mileage_no_recent_trips".to_string(),
                module_id: "mod-mileage".to_string(),
                severity: "info".to_string(),
                title,
                summary,
                amount_cents: 0,
                suggested_tool: Some("propose_mileage_trip".to_string()),
                details: json!({ "windowDays": 14, "asOf": as_of_date }),
            });
        }
    }

    // 5. Module-Gated Probe: Unissued Draft Pay Runs (ONLY when `mod-payroll` is enabled!)
    if is_module_enabled(conn, book_id, "mod-payroll")? {
        let draft_runs = conn.query_json_rows(
            r#"SELECT id, doc_number, doc_date, total_cents
               FROM jm_module_docs
               WHERE book_id = ?
                 AND module_id = 'mod-payroll'
                 AND doc_type = 'pay_run'
                 AND status = 'draft'
               ORDER BY doc_date ASC"#,
            &[book_id.into()],
        )?;
        if !draft_runs.is_empty() {
            let total_cents: i64 = draft_runs
                .iter()
                .map(|r| r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0))
                .sum();
            let (title, summary) = if zh {
                (
                    format!("{} 份工资单草稿待核对发放", draft_runs.len()),
                    format!(
                        "共有 {} 份工资单草稿（合计 ${}），确认无误后即可发放。",
                        draft_runs.len(),
                        Cents(total_cents).to_fixed2()
                    ),
                )
            } else {
                (
                    format!("{} draft pay run(s) pending issue", draft_runs.len()),
                    format!(
                        "{} draft pay run(s) totaling ${} ready to review and issue.",
                        draft_runs.len(),
                        Cents(total_cents).to_fixed2()
                    ),
                )
            };
            alerts.push(CfoProbeAlert {
                probe_id: "draft_payroll_runs".to_string(),
                module_id: "mod-payroll".to_string(),
                severity: "info".to_string(),
                title,
                summary,
                amount_cents: total_cents,
                suggested_tool: Some("propose_document_transition".to_string()),
                details: json!({ "draftCount": draft_runs.len(), "totalCents": total_cents }),
            });
        }
    }

    // 6. Module-Gated Probe: Bills & Reminders due within 7 days or overdue (ONLY when `mod-recurring` is enabled!)
    if is_module_enabled(conn, book_id, "mod-recurring")? {
        if let Some(body) =
            collect_upcoming_bills_reminders_probe(conn, book_id, as_of_date, zh)?
        {
            alerts.push(CfoProbeAlert {
                probe_id: "upcoming_bills_and_reminders".to_string(),
                module_id: "mod-recurring".to_string(),
                severity: body.severity,
                title: body.title,
                summary: body.summary,
                amount_cents: body.amount_cents,
                suggested_tool: body.suggested_tool,
                details: body.details,
            });
        }
    }

    // 7. Module-Gated Probe: Ungeocoded Client Addresses (ONLY when `mod-clients-map` is enabled!)
    if is_module_enabled(conn, book_id, "mod-clients-map")? {
        if let Some(body) = collect_ungeocoded_clients_probe(conn, book_id, zh)? {
            alerts.push(CfoProbeAlert {
                probe_id: "ungeocoded_client_addresses".to_string(),
                module_id: "mod-clients-map".to_string(),
                severity: body.severity,
                title: body.title,
                summary: body.summary,
                amount_cents: body.amount_cents,
                suggested_tool: body.suggested_tool,
                details: body.details,
            });
        }
    }

    // 8. Module-Gated Probe: Project Budget Overrun >= 85% (ONLY when `mod-projects` is enabled!)
    if is_module_enabled(conn, book_id, "mod-projects")? {
        if let Some(body) = collect_project_budget_probe(conn, book_id, zh)? {
            alerts.push(CfoProbeAlert {
                probe_id: "project_budget_overrun".to_string(),
                module_id: "mod-projects".to_string(),
                severity: body.severity,
                title: body.title,
                summary: body.summary,
                amount_cents: body.amount_cents,
                suggested_tool: body.suggested_tool,
                details: body.details,
            });
        }
    }

    // 9. Module-Gated Probe: Year-End Fixed Asset Depreciation Reminder (ONLY when `mod-assets` is enabled!)
    if is_module_enabled(conn, book_id, "mod-assets")? {
        let fye_month = book_rows
            .first()
            .and_then(|b| b.get("fiscal_year_end_month").and_then(|v| v.as_i64()))
            .unwrap_or(12)
            .clamp(1, 12) as u32;
        if let Some(body) =
            collect_year_end_depreciation_probe(conn, book_id, fye_month, as_of_date, zh)?
        {
            alerts.push(CfoProbeAlert {
                probe_id: "year_end_depreciation_reminder".to_string(),
                module_id: "mod-assets".to_string(),
                severity: body.severity,
                title: body.title,
                summary: body.summary,
                amount_cents: body.amount_cents,
                suggested_tool: body.suggested_tool,
                details: body.details,
            });
        }
    }

    // 10. Declarative Capsule VM Probes (only for currently enabled capsules declaring `when`)
    alerts.extend(crate::capsule_sandbox::evaluate_declarative_probes(
        conn, book_id, as_of_date,
    )?);

    // 11. Behavioral Industry Fingerprinting Probe (when book has >=3 entries & no industry set)
    if !dismissed.contains_key("industry_auto_detected") {
        if let Some(inf) = crate::adaptive_persona::infer_industry_from_ledger(conn, book_id)? {
            let lbl = inf["industryLabel"].as_str().unwrap_or("");
            let sigs = inf["matchedSignals"]
                .as_array()
                .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("、"))
                .unwrap_or_default();
            let (title, summary) = if zh {
                (
                    format!("看账识人：看流水你像是做「{lbl}」？"),
                    format!("从近期记录识别到 {sigs}。一键切换即可配齐该行专属人话分类、工具与看板。"),
                )
            } else {
                (
                    format!("Tailor book for {lbl}?"),
                    format!("Detected recurring signals ({sigs}). Switch in 1 tap to equip trade-specific categories and dashboard."),
                )
            };
            alerts.push(CfoProbeAlert {
                probe_id: "industry_auto_detected".to_string(),
                module_id: "core".to_string(),
                severity: "info".to_string(),
                title,
                summary,
                amount_cents: 0,
                suggested_tool: None,
                details: inf,
            });
        }
    }

    // 12. User-Solidified Custom Watchdog Probes (`custom_probe` in `ai_custom_tools`)
    alerts.extend(crate::custom_probes::evaluate_custom_probes(
        conn, book_id, as_of_date,
    )?);

    alerts.retain(|a| !is_probe_suppressed(&policies, &a.probe_id, as_of_date));

    Ok(alerts)
}
