//! 用途：项目制成本核算（Job Costing）、凭证明细归集与单项目毛利/预算消耗计算。

//! Job Costing & Project P&L (`mod-projects`) deterministic calculation engine.
//!
//! Zero SQLite schema changes: projects are stored as `jm_module_docs`
//! (`module_id = 'mod-projects'`, `doc_type = 'project'`), and ledger linkages live in
//! `transactions.provenance_json.projectId` and `jm_module_docs.payload_json.projectId`.
//! All monetary math uses exact integer `i64` cents and integer basis points (`bps`).

use crate::errors::CoreError;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const BUDGET_WARNING_PCT: i128 = 85;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAccountCost {
    pub code: String,
    pub name: String,
    pub category: String,
    pub amount_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCostBreakdown {
    pub direct_expense_cents: i64,
    pub materials_cents: i64,
    pub labor_cents: i64,
    pub mileage_cents: i64,
    pub by_account: Vec<ProjectAccountCost>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectProfitability {
    pub project_id: String,
    pub doc_number: String,
    pub name: String,
    pub customer_name: String,
    pub doc_status: String,
    pub project_status: String,
    pub start_date: String,
    pub end_date: Option<String>,
    pub currency: String,
    pub budget_cents: i64,
    pub revenue_cents: i64,
    pub cost_cents: i64,
    pub cost_breakdown: ProjectCostBreakdown,
    pub gross_profit_cents: i64,
    pub margin_bps: i64,
    pub budget_used_bps: i64,
    pub over_budget: bool,
    pub budget_warning: bool,
    pub transaction_count: usize,
    pub invoice_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRankEntry {
    pub project_id: String,
    pub doc_number: String,
    pub name: String,
    pub revenue_cents: i64,
    pub cost_cents: i64,
    pub gross_profit_cents: i64,
    pub margin_bps: i64,
    pub budget_cents: i64,
    pub budget_used_bps: i64,
    pub over_budget: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectProfitabilitySummary {
    pub total_projects: usize,
    pub active_projects: usize,
    pub total_budget_cents: i64,
    pub total_revenue_cents: i64,
    pub total_cost_cents: i64,
    pub total_gross_profit_cents: i64,
    pub over_budget_count: usize,
    pub budget_warning_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectProfitabilityRankings {
    pub most_profitable: Vec<ProjectRankEntry>,
    pub over_budget: Vec<ProjectRankEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectProfitabilityReport {
    pub book_id: String,
    pub projects: Vec<ProjectProfitability>,
    pub summary: ProjectProfitabilitySummary,
    pub rankings: ProjectProfitabilityRankings,
}

/// Integer basis-point ratio (`num * 10_000 / den`) rounded half away from zero.
pub fn ratio_bps(num: i64, den: i64) -> i64 {
    if den <= 0 {
        return 0;
    }
    let scaled = (num as i128) * 10_000;
    let d = den as i128;
    let q = (scaled.abs() + d / 2) / d;
    if scaled < 0 {
        -(q as i64)
    } else {
        q as i64
    }
}

/// Exact integer threshold check: `cost >= 85% * budget` (without floats).
pub fn is_budget_warning(cost_cents: i64, budget_cents: i64) -> bool {
    budget_cents > 0 && (cost_cents as i128) * 100 >= (budget_cents as i128) * BUDGET_WARNING_PCT
}

fn extract_project_id_field(val: &Value) -> Option<&str> {
    val.get("projectId")
        .or_else(|| val.get("project_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn classify_cost_bucket(
    entry_kind: &str,
    account_code: &str,
    account_sub_kind: &str,
    account_report_line: &str,
    prov: &Value,
) -> &'static str {
    let explicit = prov
        .get("costCategory")
        .or_else(|| prov.get("cost_category"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase());
    if let Some(cat) = explicit.as_deref() {
        match cat {
            "mileage" => return "mileage",
            "labor" | "labour" | "payroll" => return "labor",
            "materials" | "material" | "cogs" => return "materials",
            "direct" | "direct_expense" => return "direct_expense",
            _ => {}
        }
    }
    if entry_kind == "mileage" || account_sub_kind == "mileage" || account_code == "9281" {
        return "mileage";
    }
    if entry_kind == "payroll"
        || account_sub_kind == "payroll"
        || account_code == "9060"
        || account_report_line == "9060"
    {
        return "labor";
    }
    if matches!(account_sub_kind, "cogs" | "materials" | "purchases" | "subcontractor")
        || matches!(account_report_line, "8300" | "8320" | "8518")
        || account_code.starts_with('5')
    {
        return "materials";
    }
    "direct_expense"
}

/// Resolves a project reference (document `id` or `doc_number`) to `(id, doc_number)`.
pub fn resolve_project_id(
    conn: &DbConn,
    book_id: &str,
    project_ref: &str,
) -> Result<(String, String), CoreError> {
    let clean = project_ref.trim();
    if clean.is_empty() {
        return Err(CoreError::invalid_input("project_id must not be empty"));
    }
    let mut rows = conn.query_json_rows(
        r#"SELECT id, doc_number
           FROM jm_module_docs
           WHERE book_id = ?
             AND module_id = 'mod-projects'
             AND doc_type = 'project'
             AND status != 'void'
             AND (id = ? OR lower(doc_number) = lower(?))
           LIMIT 1"#,
        &[book_id.into(), clean.into(), clean.into()],
    )?;
    let Some(row) = rows.pop() else {
        return Err(CoreError::with_recovery(
            "DOCUMENT_NOT_FOUND",
            format!("project '{clean}' not found in book '{book_id}'"),
            "Create a project with propose_project or list existing projects with get_project_profitability.",
            Some("get_project_profitability"),
        ));
    };
    let id = row
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let num = row
        .get("doc_number")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    Ok((id, num))
}

/// Tags an existing posted/draft transaction to a project by updating
/// `transactions.provenance_json.projectId` (preserving all existing provenance keys)
/// and recording an atomic `"transaction"` `OpEnvelope` in `jm_oplog`.
pub fn tag_transaction_project(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    project_id: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let clean_tx = tx_id.trim();
    if clean_tx.is_empty() {
        return Err(CoreError::invalid_input("tx_id is required"));
    }
    let (canonical_pid, project_doc_number) = resolve_project_id(conn, book_id, project_id)?;

    conn.in_transaction(|db| {
        let mut rows = db.query_json_rows(
            "SELECT id, provenance_json FROM transactions WHERE id = ? AND book_id = ?",
            &[clean_tx.into(), book_id.into()],
        )?;
        let Some(row) = rows.pop() else {
            return Err(CoreError::not_found(
                "TRANSACTION_NOT_FOUND",
                format!("transaction '{clean_tx}' not found in book '{book_id}'"),
            ));
        };
        let raw_prov = row
            .get("provenance_json")
            .and_then(|v| v.as_str())
            .unwrap_or("{}");
        let mut prov_map: Map<String, Value> = serde_json::from_str::<Value>(raw_prov)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        prov_map.insert("projectId".to_string(), json!(canonical_pid));
        let prov_val = Value::Object(prov_map);
        let prov_str = serde_json::to_string(&prov_val).unwrap_or_else(|_| "{}".to_string());

        db.execute(
            "UPDATE transactions SET provenance_json = ?, updated_at = ? WHERE id = ? AND book_id = ?",
            &[
                prov_str.as_str().into(),
                now_iso.into(),
                clean_tx.into(),
                book_id.into(),
            ],
        )?;
        let op = record_entity_mutation(
            db,
            book_id,
            "transaction",
            clean_tx,
            "upsert",
            device_id,
            now_iso,
        )?;

        Ok(json!({
            "bookId": book_id,
            "transactionId": clean_tx,
            "projectId": canonical_pid,
            "projectDocNumber": project_doc_number,
            "provenance": prov_val,
            "opId": op.op_id
        }))
    })
}

struct ProjectAcc {
    project_id: String,
    doc_number: String,
    name: String,
    customer_name: String,
    doc_status: String,
    project_status: String,
    start_date: String,
    end_date: Option<String>,
    currency: String,
    budget_cents: i64,
    revenue_cents: i64,
    direct_expense_cents: i64,
    materials_cents: i64,
    labor_cents: i64,
    mileage_cents: i64,
    by_account: BTreeMap<(String, String, String), i64>,
    tx_ids: HashSet<String>,
    invoice_doc_ids: HashSet<String>,
}

/// Computes deterministic integer-cent P&L, cost breakdown, margin bps, budget utilization,
/// and profitability/overrun rankings for one or all projects in `book_id`.
pub fn compute_project_profitability(
    conn: &DbConn,
    book_id: &str,
    project_id_opt: Option<&str>,
) -> Result<ProjectProfitabilityReport, CoreError> {
    compute_project_profitability_with_options(conn, book_id, project_id_opt, false, None)
}

pub fn compute_project_profitability_with_options(
    conn: &DbConn,
    book_id: &str,
    project_id_opt: Option<&str>,
    include_void: bool,
    sort_by: Option<&str>,
) -> Result<ProjectProfitabilityReport, CoreError> {
    let book_rows = conn.query_json_rows(
        "SELECT currency FROM books WHERE id = ?",
        &[book_id.into()],
    )?;
    let Some(book_row) = book_rows.first() else {
        return Err(CoreError::not_found(
            "BOOK_NOT_FOUND",
            format!("book '{book_id}' not found"),
        ));
    };
    let book_currency = book_row
        .get("currency")
        .and_then(|v| v.as_str())
        .unwrap_or("CAD")
        .to_string();

    let project_rows = if let Some(pid) = project_id_opt.map(str::trim).filter(|s| !s.is_empty()) {
        let rows = conn.query_json_rows(
            r#"SELECT d.id, d.doc_number, d.status, d.doc_date, d.due_date, d.total_cents,
                      d.currency, d.summary, d.payload_json, COALESCE(c.name, '') AS contact_name
               FROM jm_module_docs d
               LEFT JOIN contacts c ON c.id = d.contact_id
               WHERE d.book_id = ?
                 AND d.module_id = 'mod-projects'
                 AND d.doc_type = 'project'
                 AND (d.id = ? OR lower(d.doc_number) = lower(?))
               LIMIT 1"#,
            &[book_id.into(), pid.into(), pid.into()],
        )?;
        if rows.is_empty() {
            return Err(CoreError::with_recovery(
                "DOCUMENT_NOT_FOUND",
                format!("project '{pid}' not found in book '{book_id}'"),
                "Create a project with propose_project or list projects with get_project_profitability.",
                Some("get_project_profitability"),
            ));
        }
        rows
    } else if include_void {
        conn.query_json_rows(
            r#"SELECT d.id, d.doc_number, d.status, d.doc_date, d.due_date, d.total_cents,
                      d.currency, d.summary, d.payload_json, COALESCE(c.name, '') AS contact_name
               FROM jm_module_docs d
               LEFT JOIN contacts c ON c.id = d.contact_id
               WHERE d.book_id = ?
                 AND d.module_id = 'mod-projects'
                 AND d.doc_type = 'project'
               ORDER BY d.doc_date DESC, d.doc_number ASC"#,
            &[book_id.into()],
        )?
    } else {
        conn.query_json_rows(
            r#"SELECT d.id, d.doc_number, d.status, d.doc_date, d.due_date, d.total_cents,
                      d.currency, d.summary, d.payload_json, COALESCE(c.name, '') AS contact_name
               FROM jm_module_docs d
               LEFT JOIN contacts c ON c.id = d.contact_id
               WHERE d.book_id = ?
                 AND d.module_id = 'mod-projects'
                 AND d.doc_type = 'project'
                 AND d.status != 'void'
               ORDER BY d.doc_date DESC, d.doc_number ASC"#,
            &[book_id.into()],
        )?
    };

    let mut accs: Vec<ProjectAcc> = Vec::with_capacity(project_rows.len());
    let mut ref_to_idx: HashMap<String, usize> = HashMap::new();

    for (idx, r) in project_rows.iter().enumerate() {
        let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let pid = s("id");
        let doc_num = s("doc_number");
        let payload: Value = serde_json::from_str(&s("payload_json")).unwrap_or_else(|_| json!({}));

        let name = payload
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|x| !x.trim().is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                let sum = s("summary");
                if sum.is_empty() { doc_num.clone() } else { sum }
            });
        let customer_name = payload
            .get("customerName")
            .and_then(|v| v.as_str())
            .filter(|x| !x.trim().is_empty())
            .map(String::from)
            .unwrap_or_else(|| s("contact_name"));
        let budget_cents = payload
            .get("budgetCents")
            .and_then(|v| v.as_i64())
            .unwrap_or_else(|| r.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0))
            .max(0);
        let start_date = payload
            .get("startDate")
            .and_then(|v| v.as_str())
            .filter(|x| !x.trim().is_empty())
            .map(String::from)
            .unwrap_or_else(|| s("doc_date"));
        let end_date = payload
            .get("endDate")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .map(String::from)
            .or_else(|| {
                r.get("due_date")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(String::from)
            });
        let project_status = payload
            .get("projectStatus")
            .and_then(|v| v.as_str())
            .filter(|x| !x.trim().is_empty())
            .unwrap_or("active")
            .to_string();
        let currency = {
            let c = s("currency");
            if c.is_empty() { book_currency.clone() } else { c }
        };

        ref_to_idx.insert(pid.clone(), idx);
        if !doc_num.is_empty() {
            ref_to_idx.insert(doc_num.to_ascii_lowercase(), idx);
        }

        accs.push(ProjectAcc {
            project_id: pid,
            doc_number: doc_num,
            name,
            customer_name,
            doc_status: s("status"),
            project_status,
            start_date,
            end_date,
            currency,
            budget_cents,
            revenue_cents: 0,
            direct_expense_cents: 0,
            materials_cents: 0,
            labor_cents: 0,
            mileage_cents: 0,
            by_account: BTreeMap::new(),
            tx_ids: HashSet::new(),
            invoice_doc_ids: HashSet::new(),
        });
    }

    if !accs.is_empty() {
        let mut seen_tx_docs: HashSet<String> = HashSet::new();
        let line_rows = conn.query_json_rows(
            r#"SELECT t.id AS tx_id,
                      t.entry_kind AS entry_kind,
                      COALESCE(t.source_doc_id, '') AS source_doc_id,
                      t.provenance_json AS provenance_json,
                      COALESCE(d.doc_type, '') AS source_doc_type,
                      COALESCE(d.payload_json, '{}') AS source_doc_payload_json,
                      a.code AS account_code,
                      a.name AS account_name,
                      a.kind AS account_kind,
                      a.sub_kind AS account_sub_kind,
                      a.report_line AS account_report_line,
                      tl.debit_cents AS debit_cents,
                      tl.credit_cents AS credit_cents
               FROM transaction_lines tl
               INNER JOIN transactions t ON t.id = tl.transaction_id
               INNER JOIN accounts a ON a.id = tl.account_id
               LEFT JOIN jm_module_docs d ON d.id = t.source_doc_id AND d.book_id = t.book_id
               WHERE t.book_id = ?
                 AND t.status = 'posted'
                 AND a.kind IN ('revenue', 'expense')
               ORDER BY t.date ASC, t.id ASC, tl.line_no ASC"#,
            &[book_id.into()],
        )?;

        for row in line_rows {
            let s = |k: &str| row.get(k).and_then(|v| v.as_str()).unwrap_or("");
            let prov: Value = serde_json::from_str(s("provenance_json")).unwrap_or(Value::Null);
            let doc_payload: Value =
                serde_json::from_str(s("source_doc_payload_json")).unwrap_or(Value::Null);
            let raw_pid = extract_project_id_field(&prov)
                .or_else(|| extract_project_id_field(&doc_payload));
            let Some(pid_ref) = raw_pid else {
                continue;
            };
            let Some(&idx) = ref_to_idx
                .get(pid_ref)
                .or_else(|| ref_to_idx.get(&pid_ref.to_ascii_lowercase()))
            else {
                continue;
            };

            let acc = &mut accs[idx];
            let tx_id = s("tx_id").to_string();
            acc.tx_ids.insert(tx_id);

            let src_doc_id = s("source_doc_id");
            if !src_doc_id.is_empty() {
                seen_tx_docs.insert(src_doc_id.to_string());
                if s("source_doc_type") == "invoice" {
                    acc.invoice_doc_ids.insert(src_doc_id.to_string());
                }
            }

            let debit = row.get("debit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            let credit = row.get("credit_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            match s("account_kind") {
                "revenue" => {
                    acc.revenue_cents += credit - debit;
                }
                "expense" => {
                    let amt = debit - credit;
                    let bucket = classify_cost_bucket(
                        s("entry_kind"),
                        s("account_code"),
                        s("account_sub_kind"),
                        s("account_report_line"),
                        &prov,
                    );
                    match bucket {
                        "mileage" => acc.mileage_cents += amt,
                        "labor" => acc.labor_cents += amt,
                        "materials" => acc.materials_cents += amt,
                        _ => acc.direct_expense_cents += amt,
                    }
                    *acc.by_account
                        .entry((
                            s("account_code").to_string(),
                            s("account_name").to_string(),
                            bucket.to_string(),
                        ))
                        .or_insert(0) += amt;
                }
                _ => {}
            }
        }

        // Also include issued/sent/partial/paid invoices that were imported/created without a linked
        // posted GL transaction (e.g. historical migration) without double-counting posted ones.
        let unposted_invoices = conn.query_json_rows(
            r#"SELECT id, subtotal_cents, payload_json
               FROM jm_module_docs
               WHERE book_id = ?
                 AND doc_type = 'invoice'
                 AND status IN ('issued', 'sent', 'partial', 'paid')
                 AND COALESCE(posted_transaction_id, '') = ''"#,
            &[book_id.into()],
        )?;
        for inv in unposted_invoices {
            let inv_id = inv.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if inv_id.is_empty() || seen_tx_docs.contains(inv_id) {
                continue;
            }
            let raw_payload = inv.get("payload_json").and_then(|v| v.as_str()).unwrap_or("{}");
            let payload: Value = serde_json::from_str(raw_payload).unwrap_or(Value::Null);
            let Some(pid_ref) = extract_project_id_field(&payload) else {
                continue;
            };
            let Some(&idx) = ref_to_idx
                .get(pid_ref)
                .or_else(|| ref_to_idx.get(&pid_ref.to_ascii_lowercase()))
            else {
                continue;
            };
            let subtotal = inv.get("subtotal_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            accs[idx].revenue_cents += subtotal;
            accs[idx].invoice_doc_ids.insert(inv_id.to_string());
        }
    }

    let mut projects: Vec<ProjectProfitability> = Vec::with_capacity(accs.len());
    let mut summary = ProjectProfitabilitySummary::default();

    for acc in accs {
        let cost_cents = acc.direct_expense_cents
            + acc.materials_cents
            + acc.labor_cents
            + acc.mileage_cents;
        let gross_profit_cents = acc.revenue_cents - cost_cents;
        let margin_bps = ratio_bps(gross_profit_cents, acc.revenue_cents);
        let budget_used_bps = ratio_bps(cost_cents, acc.budget_cents);
        let over_budget = acc.budget_cents > 0 && cost_cents > acc.budget_cents;
        let budget_warning = is_budget_warning(cost_cents, acc.budget_cents);

        summary.total_projects += 1;
        if acc.doc_status != "void" && acc.project_status == "active" {
            summary.active_projects += 1;
        }
        summary.total_budget_cents += acc.budget_cents;
        summary.total_revenue_cents += acc.revenue_cents;
        summary.total_cost_cents += cost_cents;
        summary.total_gross_profit_cents += gross_profit_cents;
        if over_budget {
            summary.over_budget_count += 1;
        }
        if budget_warning {
            summary.budget_warning_count += 1;
        }

        let by_account = acc
            .by_account
            .into_iter()
            .map(|((code, name, category), amount_cents)| ProjectAccountCost {
                code,
                name,
                category,
                amount_cents,
            })
            .collect();

        projects.push(ProjectProfitability {
            project_id: acc.project_id,
            doc_number: acc.doc_number,
            name: acc.name,
            customer_name: acc.customer_name,
            doc_status: acc.doc_status,
            project_status: acc.project_status,
            start_date: acc.start_date,
            end_date: acc.end_date,
            currency: acc.currency,
            budget_cents: acc.budget_cents,
            revenue_cents: acc.revenue_cents,
            cost_cents,
            cost_breakdown: ProjectCostBreakdown {
                direct_expense_cents: acc.direct_expense_cents,
                materials_cents: acc.materials_cents,
                labor_cents: acc.labor_cents,
                mileage_cents: acc.mileage_cents,
                by_account,
            },
            gross_profit_cents,
            margin_bps,
            budget_used_bps,
            over_budget,
            budget_warning,
            transaction_count: acc.tx_ids.len(),
            invoice_count: acc.invoice_doc_ids.len(),
        });
    }

    if let Some(order) = sort_by {
        match order {
            "gross_profit" => projects.sort_by(|a, b| {
                b.gross_profit_cents
                    .cmp(&a.gross_profit_cents)
                    .then_with(|| b.margin_bps.cmp(&a.margin_bps))
                    .then_with(|| a.doc_number.cmp(&b.doc_number))
            }),
            "margin_bps" => projects.sort_by(|a, b| {
                b.margin_bps
                    .cmp(&a.margin_bps)
                    .then_with(|| b.gross_profit_cents.cmp(&a.gross_profit_cents))
                    .then_with(|| a.doc_number.cmp(&b.doc_number))
            }),
            "budget_used_bps" => projects.sort_by(|a, b| {
                b.budget_used_bps
                    .cmp(&a.budget_used_bps)
                    .then_with(|| b.cost_cents.cmp(&a.cost_cents))
                    .then_with(|| a.doc_number.cmp(&b.doc_number))
            }),
            "revenue" => projects.sort_by(|a, b| {
                b.revenue_cents
                    .cmp(&a.revenue_cents)
                    .then_with(|| a.doc_number.cmp(&b.doc_number))
            }),
            "cost" => projects.sort_by(|a, b| {
                b.cost_cents
                    .cmp(&a.cost_cents)
                    .then_with(|| a.doc_number.cmp(&b.doc_number))
            }),
            other => {
                return Err(CoreError::invalid_input(format!(
                    "unsupported sort_by '{other}'; use gross_profit, margin_bps, budget_used_bps, revenue, or cost"
                )));
            }
        }
    }

    let to_rank = |p: &ProjectProfitability| ProjectRankEntry {
        project_id: p.project_id.clone(),
        doc_number: p.doc_number.clone(),
        name: p.name.clone(),
        revenue_cents: p.revenue_cents,
        cost_cents: p.cost_cents,
        gross_profit_cents: p.gross_profit_cents,
        margin_bps: p.margin_bps,
        budget_cents: p.budget_cents,
        budget_used_bps: p.budget_used_bps,
        over_budget: p.over_budget,
    };

    let mut most_profitable: Vec<ProjectRankEntry> = projects.iter().map(to_rank).collect();
    most_profitable.sort_by(|a, b| {
        b.gross_profit_cents
            .cmp(&a.gross_profit_cents)
            .then_with(|| b.margin_bps.cmp(&a.margin_bps))
            .then_with(|| a.doc_number.cmp(&b.doc_number))
    });

    let mut over_budget_rank: Vec<ProjectRankEntry> = projects
        .iter()
        .filter(|p| p.budget_cents > 0)
        .map(to_rank)
        .collect();
    over_budget_rank.sort_by(|a, b| {
        b.budget_used_bps
            .cmp(&a.budget_used_bps)
            .then_with(|| b.cost_cents.cmp(&a.cost_cents))
            .then_with(|| a.doc_number.cmp(&b.doc_number))
    });

    Ok(ProjectProfitabilityReport {
        book_id: book_id.to_string(),
        projects,
        summary,
        rankings: ProjectProfitabilityRankings {
            most_profitable,
            over_budget: over_budget_rank,
        },
    })
}
