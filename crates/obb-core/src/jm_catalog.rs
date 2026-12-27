//! 用途：JoshMoney 官方全量报税科目目录初始化、自定义分类/账户管理与年终 T4/W-2/1099 汇总。

use crate::errors::CoreError;
use crate::ledger_db::{resolve_account_meta, AccountMeta};
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

struct OfficialAccountSpec {
    code: &'static str,
    name: &'static str,
    kind: &'static str,
    sub_kind: &'static str,
    normal_side: &'static str,
    report_line: &'static str,
    deductible: i64,
    itc_eligible: i64,
    meals_percent: i64,
}

/// Additional JoshMoney 2.x official accounts & full T2125 / Schedule C categories
/// (layered idempotently on top of `DEFAULT_ACCOUNTS` via `INSERT OR IGNORE`).
const JM_OFFICIAL_ACCOUNTS: &[OfficialAccountSpec] = &[
    // Balance Sheet accounts (note: 1010 Cash is created on demand or via industry.apply)
    OfficialAccountSpec { code: "1500", name: "Equipment & Fixed Assets", kind: "asset", sub_kind: "fixed_asset", normal_side: "debit", report_line: "", deductible: 0, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "2400", name: "Loans & Credit Lines", kind: "liability", sub_kind: "loan", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "3100", name: "Owner Contributions", kind: "equity", sub_kind: "contributions", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "3200", name: "Owner Draws", kind: "equity", sub_kind: "draws", normal_side: "debit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    // Official Revenue categories
    OfficialAccountSpec { code: "4020", name: "Service & Contract Income", kind: "revenue", sub_kind: "operating", normal_side: "credit", report_line: "8000", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "4090", name: "Other Business Income", kind: "revenue", sub_kind: "operating", normal_side: "credit", report_line: "8230", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "4990", name: "Non-operating Income (Off Tax Return)", kind: "revenue", sub_kind: "non_operating", normal_side: "credit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
    // Full Official CRA T2125 / IRS Schedule C Expense categories
    OfficialAccountSpec { code: "8521", name: "Advertising & Promotion", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8521", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "8590", name: "Bad Debts", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8590", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "8690", name: "Insurance", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8690", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "8710", name: "Interest & Bank Charges", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8710", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "8760", name: "Business Taxes, Licences & Memberships", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8760", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "8860", name: "Legal, Accounting & Professional Fees", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8860", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "8871", name: "Management & Administration Fees", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8871", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "8910", name: "Rent", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8910", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "8960", name: "Repairs & Maintenance", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "8960", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9110", name: "Subcontracts & Contract Labor", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9110", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9130", name: "Supplies, Materials & Small Tools", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9130", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9180", name: "Property Taxes", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9180", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "9200", name: "Travel Expenses", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9200", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9220", name: "Utilities, Telephone & Internet", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9220", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9224", name: "Fuel & Oil (Except Motor Vehicles)", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9224", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9275", name: "Delivery, Freight & Express", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9275", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9936", name: "Capital Cost Allowance / Depreciation", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9936", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    OfficialAccountSpec { code: "9945", name: "Business-use-of-home Expenses", kind: "expense", sub_kind: "operating", normal_side: "debit", report_line: "9945", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    OfficialAccountSpec { code: "9990", name: "Non-operating Expense (Off Tax Return)", kind: "expense", sub_kind: "non_operating", normal_side: "debit", report_line: "", deductible: 0, itc_eligible: 0, meals_percent: 100 },
];

pub fn seed_official_jm_accounts(conn: &DbConn, book_id: &str, now_iso: &str) -> Result<usize, CoreError> {
    let mut created = 0usize;
    for spec in JM_OFFICIAL_ACCOUNTS {
        let acc_id = format!("{book_id}:{}", spec.code);
        let changed = conn.execute(
            r#"INSERT OR IGNORE INTO accounts
               (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
                deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
                is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, 0, ?, ?)"#,
            &[
                acc_id.into(),
                book_id.into(),
                spec.code.into(),
                spec.name.into(),
                spec.kind.into(),
                spec.sub_kind.into(),
                spec.normal_side.into(),
                spec.report_line.into(),
                spec.deductible.into(),
                spec.itc_eligible.into(),
                spec.meals_percent.into(),
                now_iso.into(),
                now_iso.into(),
            ],
        )?;
        created += changed;
    }
    Ok(created)
}

/// Ensures an unarchived Cash (`sub_kind = 'cash'`) asset account exists in `book_id`.
/// Prefers an existing cash account first (important for JoshMoney-imported books where `1010`
/// may already be a bank account like `TD Chequing`), otherwise creates `1010` when free or
/// allocates the next free `1020..=1099` asset code.
pub fn ensure_cash_account(
    conn: &DbConn,
    book_id: &str,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<(String, usize), CoreError> {
    if let Some(existing_code) = conn.query_string(
        r#"SELECT code FROM accounts
           WHERE book_id = ? AND archived = 0
             AND (sub_kind = 'cash' OR lower(name) IN ('cash', 'cash on hand', '现金', '备用现金', '备用现金 / 零钱箱'))
           ORDER BY CASE WHEN code = '1010' THEN 0 ELSE 1 END, code ASC
           LIMIT 1"#,
        &[book_id.into()],
    )? {
        return Ok((existing_code, 0));
    }

    let code_1010_taken = conn
        .query_i64(
            "SELECT COUNT(*) FROM accounts WHERE book_id = ? AND code = '1010'",
            &[book_id.into()],
        )?
        .unwrap_or(0)
        > 0;
    let (code, is_sys) = if !code_1010_taken {
        ("1010".to_string(), 1i64)
    } else {
        (next_custom_code(conn, book_id, 1020, 1099)?, 0i64)
    };
    let cash_id = format!("{book_id}:{code}");
    let added = conn.execute(
        r#"INSERT OR IGNORE INTO accounts
           (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
            deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
            is_system, archived, created_at, updated_at)
           VALUES (?, ?, ?, 'Cash on Hand', 'asset', 'cash', 'debit', '', 0, 0, 100, 0, 0, ?, 0, ?, ?)"#,
        &[
            cash_id.as_str().into(),
            book_id.into(),
            code.as_str().into(),
            is_sys.into(),
            now_iso.into(),
            now_iso.into(),
        ],
    )?;
    if added > 0 && record_oplog {
        record_entity_mutation(conn, book_id, "account", &cash_id, "upsert", device_id, now_iso)?;
    }
    Ok((code, added))
}

/// Resolves a payment/deposit account reference by code, ID, semantic alias (`cash`/`现金`,
/// `credit_card`/`信用卡`, `bank`/`银行`), or exact account name, auto-creating Cash on demand.
pub fn resolve_payment_account_meta(
    conn: &DbConn,
    book_id: &str,
    raw_ref: &str,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<AccountMeta, CoreError> {
    let s = raw_ref.trim();
    let lower = s.to_lowercase();

    if matches!(
        lower.as_str(),
        "cash" | "现金" | "备用现金" | "零钱" | "零钱箱" | "cash on hand"
    ) {
        let (code, _) = ensure_cash_account(conn, book_id, device_id, now_iso, record_oplog)?;
        return resolve_account_meta(conn, book_id, &code);
    }

    if matches!(
        lower.as_str(),
        "credit_card" | "credit card" | "credit" | "信用卡" | "刷卡"
    ) {
        let code = conn
            .query_string(
                r#"SELECT code FROM accounts
                   WHERE book_id = ? AND archived = 0 AND (code = '2000' OR sub_kind = 'credit_card')
                   ORDER BY CASE WHEN code = '2000' THEN 0 ELSE 1 END, code ASC LIMIT 1"#,
                &[book_id.into()],
            )?
            .unwrap_or_else(|| "2000".to_string());
        return resolve_account_meta(conn, book_id, &code);
    }

    if matches!(
        lower.as_str(),
        "bank" | "debit" | "chequing" | "checking" | "银行" | "银行账户" | "银行卡" | "借记卡" | "储蓄卡" | "支票账户"
    ) {
        let code = conn
            .query_string(
                r#"SELECT code FROM accounts
                   WHERE book_id = ? AND archived = 0 AND (code = '1000' OR sub_kind = 'bank')
                   ORDER BY CASE WHEN code = '1000' THEN 0 ELSE 1 END, code ASC LIMIT 1"#,
                &[book_id.into()],
            )?
            .unwrap_or_else(|| "1000".to_string());
        return resolve_account_meta(conn, book_id, &code);
    }

    if let Ok(meta) = resolve_account_meta(conn, book_id, s) {
        return Ok(meta);
    }

    if s == "1010" {
        let (code, _) = ensure_cash_account(conn, book_id, device_id, now_iso, record_oplog)?;
        return resolve_account_meta(conn, book_id, &code);
    }

    if !lower.is_empty() {
        if let Some(by_name) = conn.query_string(
            r#"SELECT code FROM accounts
               WHERE book_id = ? AND archived = 0 AND kind IN ('asset', 'liability') AND lower(name) = ?
               LIMIT 1"#,
            &[book_id.into(), lower.as_str().into()],
        )? {
            return resolve_account_meta(conn, book_id, &by_name);
        }
    }

    resolve_account_meta(conn, book_id, s)
}

pub fn ensure_book_catalog(conn: &DbConn, book_id: &str, include_cash: bool, now_iso: &str) -> Result<Value, CoreError> {
    let exists = conn
        .query_i64("SELECT COUNT(*) FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or(0)
        > 0;
    if !exists {
        return Err(CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")));
    }
    let (added, cash_code) = conn.in_transaction(|db| {
        let mut a = crate::ledger_schema::seed_default_accounts(db, book_id, now_iso)?;
        let mut c_code: Option<String> = None;
        if include_cash {
            let (code, cash_added) = ensure_cash_account(db, book_id, "local", now_iso, true)?;
            a += cash_added;
            c_code = Some(code);
        }
        Ok((a, c_code))
    })?;
    let mut out = json!({ "added": added });
    if let Some(code) = cash_code {
        out["cashAccountCode"] = json!(code);
    }
    Ok(out)
}

fn next_custom_code(conn: &DbConn, book_id: &str, start: i64, end: i64) -> Result<String, CoreError> {
    let rows = conn.query_json_rows(
        "SELECT code FROM accounts WHERE book_id = ?",
        &[book_id.into()],
    )?;
    let used: HashSet<String> = rows
        .into_iter()
        .filter_map(|r| r.get("code").and_then(|v| v.as_str()).map(String::from))
        .collect();
    for c in start..=end {
        let s = c.to_string();
        if !used.contains(&s) {
            return Ok(s);
        }
    }
    Err(CoreError::invalid_input("custom account code range exhausted"))
}

/// Creates or updates a custom category (`expense` / `revenue`) or payment account (`asset` / `liability`).
pub fn upsert_custom_account(
    conn: &DbConn,
    book_id: &str,
    p: &Value,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let exists = conn
        .query_i64("SELECT COUNT(*) FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or(0)
        > 0;
    if !exists {
        return Err(CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")));
    }
    let name = p
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 80)
        .ok_or_else(|| CoreError::invalid_input("account/category name (1–80 chars) is required"))?;
    let kind = p
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("expense");
    if !matches!(kind, "expense" | "revenue" | "asset" | "liability") {
        return Err(CoreError::invalid_input("kind must be expense, revenue, asset, or liability"));
    }
    let default_sub = match kind {
        "asset" => "bank",
        "liability" => "credit_card",
        _ => "operating",
    };
    let sub_kind = p.get("subKind").and_then(|v| v.as_str()).unwrap_or(default_sub);
    let normal_side = if matches!(kind, "revenue" | "liability") { "credit" } else { "debit" };

    // Template inheritance (JoshMoney addCategory copies reportLine / deductible / itc / meals from section template)
    let mut report_line = p.get("reportLine").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut deductible = p.get("deductible").and_then(|v| v.as_bool()).map(|b| b as i64).unwrap_or(if kind == "expense" { 1 } else { 0 });
    let mut itc_eligible = p.get("itcEligible").and_then(|v| v.as_bool()).map(|b| b as i64).unwrap_or(if kind == "expense" { 1 } else { 0 });
    let mut meals_percent = p.get("mealsPercent").and_then(|v| v.as_i64()).unwrap_or(100).clamp(0, 100);

    if let Some(tpl_code) = p.get("templateCode").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        if let Some(tpl) = conn
            .query_json_rows(
                "SELECT report_line, deductible, itc_eligible, meals_percent FROM accounts WHERE book_id = ? AND code = ? LIMIT 1",
                &[book_id.into(), tpl_code.into()],
            )?
            .pop()
        {
            if report_line.is_empty() {
                report_line = tpl.get("report_line").and_then(|v| v.as_str()).unwrap_or("").to_string();
            }
            if p.get("deductible").is_none() {
                deductible = tpl.get("deductible").and_then(|v| v.as_i64()).unwrap_or(deductible);
            }
            if p.get("itcEligible").is_none() {
                itc_eligible = tpl.get("itc_eligible").and_then(|v| v.as_i64()).unwrap_or(itc_eligible);
            }
            if p.get("mealsPercent").is_none() {
                meals_percent = tpl.get("meals_percent").and_then(|v| v.as_i64()).unwrap_or(meals_percent);
            }
        }
    }

    let code = match p.get("code").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => c.to_string(),
        None => match kind {
            "expense" => next_custom_code(conn, book_id, 6100, 7999)?,
            "revenue" => next_custom_code(conn, book_id, 4200, 4899)?,
            "asset" => next_custom_code(conn, book_id, 1020, 1099)?,
            _ => next_custom_code(conn, book_id, 2020, 2099)?,
        },
    };
    let acc_id = format!("{book_id}:{code}");
    let archived = p.get("archived").and_then(|v| v.as_bool()).unwrap_or(false) as i64;

    conn.in_transaction(|db| {
        db.execute(
            r#"INSERT INTO accounts
               (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
                deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
                is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)
               ON CONFLICT(book_id, code) DO UPDATE SET
                 name = excluded.name,
                 sub_kind = excluded.sub_kind,
                 report_line = excluded.report_line,
                 deductible = excluded.deductible,
                 itc_eligible = excluded.itc_eligible,
                 meals_percent = excluded.meals_percent,
                 archived = excluded.archived,
                 updated_at = excluded.updated_at"#,
            &[
                acc_id.as_str().into(),
                book_id.into(),
                code.as_str().into(),
                name.into(),
                kind.into(),
                sub_kind.into(),
                normal_side.into(),
                report_line.as_str().into(),
                deductible.into(),
                itc_eligible.into(),
                meals_percent.into(),
                archived.into(),
                now_iso.into(),
                now_iso.into(),
            ],
        )?;
        record_entity_mutation(db, book_id, "account", &acc_id, "upsert", device_id, now_iso)?;
        Ok(json!({
            "accountId": acc_id,
            "code": code,
            "name": name,
            "kind": kind,
            "subKind": sub_kind,
            "normalSide": normal_side,
            "reportLine": report_line,
            "deductible": deductible != 0,
            "itcEligible": itc_eligible != 0,
            "mealsPercent": meals_percent,
            "archived": archived != 0
        }))
    })
}

/// Computes annual T4 (CA) / W-2 (US) / Annual Summary boxes per employee plus 1099-NEC / T5018
/// subcontractor payment totals in integer `Cents(i64)`.
pub fn compute_payroll_year_end_summary(conn: &DbConn, book_id: &str, year: i32) -> Result<Value, CoreError> {
    if !(1900..=2100).contains(&year) {
        return Err(CoreError::invalid_input("year must be 1900..=2100"));
    }
    let year_str = format!("{year:04}");
    let mut book_rows = conn.query_json_rows(
        "SELECT name, legal_name, country, region, currency, tax_registration_number FROM books WHERE id = ?",
        &[book_id.into()],
    )?;
    let Some(book) = book_rows.pop() else {
        return Err(CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")));
    };
    let (is_official, active_pack_id) = crate::taxpack::is_official_taxpack_for_book(conn, book_id)?;
    if !is_official {
        return Err(CoreError::with_recovery(
            crate::errors::CODE_NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED,
            format!("year-end payroll tax summary is blocked for non-official taxpack '{active_pack_id}'"),
            "Statutory T4/W-2 year-end summaries are restricted to official CA/US TaxPacks.",
            None,
        ));
    }
    let bstr = |k: &str| book.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let country = bstr("country").to_ascii_uppercase();
    let form_type = match country.as_str() {
        "CA" => "T4",
        "US" => "W-2",
        _ => "ANNUAL",
    };

    // Load employees
    let emp_rows = conn.query_json_rows(
        "SELECT id, doc_number, payload_json FROM jm_module_docs WHERE book_id = ? AND module_id = 'mod-payroll' AND doc_type = 'employee'",
        &[book_id.into()],
    )?;
    let mut emp_meta: HashMap<String, Value> = HashMap::new();
    for r in emp_rows {
        let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let p: Value = serde_json::from_str(r.get("payload_json").and_then(|v| v.as_str()).unwrap_or("{}")).unwrap_or_default();
        emp_meta.insert(id, json!({
            "docNumber": r.get("doc_number").and_then(|v| v.as_str()).unwrap_or(""),
            "payload": p
        }));
    }

    // Aggregate issued pay_runs for year
    let run_rows = conn.query_json_rows(
        r#"SELECT id, doc_number, doc_date, payload_json
           FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-payroll' AND doc_type = 'pay_run'
             AND status IN ('issued', 'paid', 'partial') AND substr(doc_date, 1, 4) = ?
           ORDER BY doc_date ASC"#,
        &[book_id.into(), year_str.as_str().into()],
    )?;

    #[derive(Default)]
    struct EmpAgg {
        name: String,
        doc_number: String,
        province_or_state: String,
        slip_count: usize,
        gross_cents: i64,
        ei_insurable_raw_cents: i64,
        cpp_pensionable_raw_cents: i64,
        qpip_insurable_raw_cents: i64,
        ss_wages_raw_cents: i64,
        federal_tax_cents: i64,
        prov_or_state_tax_cents: i64,
        local_tax_cents: i64,
        income_tax_cents: i64,
        cpp_ee_cents: i64,
        cpp2_ee_cents: i64,
        cpp_er_cents: i64,
        ei_ee_cents: i64,
        ei_er_cents: i64,
        qpip_ee_cents: i64,
        qpip_er_cents: i64,
        ss_ee_cents: i64,
        ss_er_cents: i64,
        medicare_ee_cents: i64,
        medicare_er_cents: i64,
        add_medicare_ee_cents: i64,
        withheld_cents: i64,
        employer_contrib_cents: i64,
        remittance_cents: i64,
        net_pay_cents: i64,
        total_cost_cents: i64,
        vacation_paid_cents: i64,
        hours: f64,
    }

    let mut by_emp: BTreeMap<String, EmpAgg> = BTreeMap::new();
    let mut years_set: HashSet<String> = HashSet::new();
    years_set.insert(year_str.clone());
    for yrow in conn.query_json_rows(
        "SELECT DISTINCT substr(doc_date, 1, 4) AS y FROM jm_module_docs WHERE book_id = ? AND module_id = 'mod-payroll' AND doc_type = 'pay_run'",
        &[book_id.into()],
    )? {
        if let Some(y) = yrow.get("y").and_then(|v| v.as_str()).filter(|s| s.len() == 4) {
            years_set.insert(y.to_string());
        }
    }

    let ci = |o: &Value, k: &str| o.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
    for r in &run_rows {
        let p: Value = serde_json::from_str(r.get("payload_json").and_then(|v| v.as_str()).unwrap_or("{}")).unwrap_or_default();
        for s in p.get("payslips").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            let eid = s.get("employeeId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if eid.is_empty() { continue; }
            let agg = by_emp.entry(eid.clone()).or_default();
            if agg.name.is_empty() {
                agg.name = s.get("employeeName").and_then(|v| v.as_str()).unwrap_or("Employee").to_string();
                agg.doc_number = s.get("employeeDocNumber").and_then(|v| v.as_str()).unwrap_or("").to_string();
                agg.province_or_state = s.get("province").or_else(|| s.get("state")).and_then(|v| v.as_str()).unwrap_or("").to_string();
            }
            agg.slip_count += 1;
            let slip_gross = ci(&s, "grossCents");
            agg.gross_cents += slip_gross;
            let ei_base = s.get("insurableEarningsCents").and_then(|v| v.as_i64()).unwrap_or(slip_gross);
            let cpp_base = s.get("pensionableEarningsCents").and_then(|v| v.as_i64()).unwrap_or(slip_gross);
            let qpip_base = s.get("qpipInsurableEarningsCents").and_then(|v| v.as_i64()).unwrap_or(slip_gross);
            let ss_base = s.get("ssWagesCents").and_then(|v| v.as_i64()).unwrap_or(slip_gross);
            agg.ei_insurable_raw_cents += ei_base.max(0);
            agg.cpp_pensionable_raw_cents += cpp_base.max(0);
            agg.qpip_insurable_raw_cents += qpip_base.max(0);
            agg.ss_wages_raw_cents += ss_base.max(0);
            agg.federal_tax_cents += ci(&s, "federalTaxCents");
            agg.prov_or_state_tax_cents += ci(&s, "provincialOrStateTaxCents");
            agg.local_tax_cents += ci(&s, "localTaxCents");
            // T4 22 号框：优先取工资条的「所得税合计」；早期导入的历史工资条没有这个字段，
            // 退而取明细里的所得税，再退而取联邦 + 省 + 地方（+ 只有合计时的合计）之和，避免漏算。
            let inc_tax = match s.get("incomeTaxCents").and_then(|v| v.as_i64()) {
                Some(v) => v,
                None => match s.pointer("/breakdown/incomeTax").and_then(|v| v.as_f64()) {
                    Some(d) => (d * 100.0).round() as i64,
                    None => {
                        ci(&s, "federalTaxCents")
                            + ci(&s, "provincialOrStateTaxCents")
                            + ci(&s, "localTaxCents")
                            + ci(&s, "incomeTaxCombinedCents")
                    }
                },
            };
            agg.income_tax_cents += inc_tax;
            agg.cpp_ee_cents += ci(&s, "cppEmployeeCents");
            agg.cpp2_ee_cents += ci(&s, "cpp2EmployeeCents");
            agg.cpp_er_cents += ci(&s, "cppEmployerCents");
            agg.ei_ee_cents += ci(&s, "eiEmployeeCents");
            agg.ei_er_cents += ci(&s, "eiEmployerCents");
            agg.qpip_ee_cents += ci(&s, "qpipEmployeeCents");
            agg.qpip_er_cents += ci(&s, "qpipEmployerCents");
            agg.ss_ee_cents += ci(&s, "ssEmployeeCents");
            agg.ss_er_cents += ci(&s, "ssEmployerCents");
            agg.medicare_ee_cents += ci(&s, "medicareEmployeeCents");
            agg.medicare_er_cents += ci(&s, "medicareEmployerCents");
            agg.add_medicare_ee_cents += ci(&s, "addMedicareEmployeeCents");
            agg.withheld_cents += ci(&s, "employeeWithheldCents");
            agg.employer_contrib_cents += ci(&s, "employerContribCents");
            agg.remittance_cents += ci(&s, "payrollLiabilitiesCents");
            agg.net_pay_cents += ci(&s, "netPayCents");
            agg.vacation_paid_cents += s.pointer("/oneTimeCents/vacation").and_then(|v| v.as_i64()).unwrap_or(0);
            agg.hours += s.get("hours").and_then(|v| v.as_f64()).unwrap_or(0.0);
            agg.total_cost_cents += ci(&s, "totalExpenseCents");
        }
    }

    let pack = crate::taxpack::active_taxpack();
    // 年终汇总的封顶额按「汇总年份」取税表（2026 及以前仍是 2026-jul，2027 起是各自那一年）。
    let ca_ed = Some(pack.payroll.ca_edition_for_year(year));
    let ca_ympe_cents = ca_ed.map(|e| (e.ympe * 100.0).round() as i64).unwrap_or(7_460_000);
    let ca_ei_max_cents = ca_ed
        .map(|e| {
            if e.ei_employee_rate > 0.0 {
                ((e.ei_max_employee / e.ei_employee_rate) * 100.0).round() as i64
            } else {
                6_890_000
            }
        })
        .unwrap_or(6_890_000);
    let ca_qpip_max_cents = ca_ed
        .map(|e| {
            if e.qpip_employee_rate > 0.0 {
                ((e.qpip_max_employee / e.qpip_employee_rate) * 100.0).round() as i64
            } else {
                10_300_000
            }
        })
        .unwrap_or(10_300_000);
    let us_ss_cap_cents = (pack.payroll.us_federal_for_year(year).fica.ss_wage_base * 100.0).round() as i64;

    let mut employees_out = Vec::new();
    let (mut tot_gross, mut tot_remit, mut tot_net, mut tot_cost) = (0i64, 0i64, 0i64, 0i64);
    // T4 Summary 汇总栏位（逐员工封顶后相加，与每位员工 T4 boxes 同口径）
    let (mut tot_box16, mut tot_box16a, mut tot_box18, mut tot_box22, mut tot_box24, mut tot_box26) = (0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
    for (eid, a) in by_emp {
        tot_gross += a.gross_cents;
        tot_remit += a.remittance_cents;
        tot_net += a.net_pay_cents;
        tot_cost += a.total_cost_cents;
        let is_qc = a.province_or_state == "QC";
        let meta = emp_meta.get(&eid);
        let addr = meta.and_then(|m| m.pointer("/payload/address")).and_then(|v| v.as_str()).unwrap_or("");
        let email = meta.and_then(|m| m.pointer("/payload/email")).and_then(|v| v.as_str()).unwrap_or("");
        let boxes = if country == "CA" {
            let mut b = vec![
                json!({ "box": "14", "label": "Employment income / 就业总收入", "cents": a.gross_cents }),
                json!({ "box": if is_qc { "17" } else { "16" }, "label": if is_qc { "Employee QPP / 员工 QPP" } else { "Employee CPP / 员工 CPP" }, "cents": a.cpp_ee_cents }),
            ];
            if a.cpp2_ee_cents > 0 {
                b.push(json!({ "box": if is_qc { "17A" } else { "16A" }, "label": if is_qc { "Employee QPP2" } else { "Employee CPP2" }, "cents": a.cpp2_ee_cents }));
            }
            b.push(json!({ "box": "18", "label": "Employee EI premiums / 员工 EI", "cents": a.ei_ee_cents }));
            b.push(json!({ "box": "22", "label": "Income tax deducted / 代扣所得税", "cents": a.income_tax_cents }));
            let box24 = a.ei_insurable_raw_cents.min(ca_ei_max_cents);
            let box26 = a.cpp_pensionable_raw_cents.min(ca_ympe_cents);
            tot_box16 += a.cpp_ee_cents; tot_box16a += a.cpp2_ee_cents; tot_box18 += a.ei_ee_cents;
            tot_box22 += a.income_tax_cents; tot_box24 += box24; tot_box26 += box26;
            let box56 = a.qpip_insurable_raw_cents.min(ca_qpip_max_cents);
            b.push(json!({ "box": "24", "label": "EI insurable earnings / EI 可保收入", "cents": box24 }));
            b.push(json!({ "box": "26", "label": "CPP/QPP pensionable earnings / 养老金可计收入", "cents": box26 }));
            if is_qc && a.qpip_ee_cents > 0 {
                b.push(json!({ "box": "55", "label": "Employee PPIP / 员工 QPIP", "cents": a.qpip_ee_cents }));
                b.push(json!({ "box": "56", "label": "PPIP insurable earnings / QPIP 可保收入", "cents": box56 }));
            }
            b
        } else if country == "US" {
            let box3 = a.ss_wages_raw_cents.min(us_ss_cap_cents);
            vec![
                json!({ "box": "1", "label": "Wages, tips, other comp. / 联邦应税工资", "cents": a.gross_cents }),
                json!({ "box": "2", "label": "Federal income tax withheld / 联邦代扣所得税", "cents": a.federal_tax_cents }),
                json!({ "box": "3", "label": "Social security wages / 社保工资基数", "cents": box3 }),
                json!({ "box": "4", "label": "Social security tax withheld / 代扣社保税", "cents": a.ss_ee_cents }),
                json!({ "box": "5", "label": "Medicare wages and tips / 医保工资基数", "cents": a.gross_cents }),
                json!({ "box": "6", "label": "Medicare tax withheld / 代扣医保税", "cents": a.medicare_ee_cents + a.add_medicare_ee_cents }),
                json!({ "box": "17", "label": "State income tax / 州代扣所得税", "cents": a.prov_or_state_tax_cents }),
                json!({ "box": "19", "label": "Local income tax / 地方代扣税", "cents": a.local_tax_cents }),
            ]
        } else {
            vec![
                json!({ "box": "GROSS", "label": "Annual Gross Pay / 全年应发工资", "cents": a.gross_cents }),
                json!({ "box": "WITHHELD", "label": "Total Withheld / 全年代扣合计", "cents": a.withheld_cents }),
                json!({ "box": "NET", "label": "Annual Net Pay / 全年实发净薪", "cents": a.net_pay_cents }),
            ]
        };

        let sin_masked = meta
            .and_then(|m| m.pointer("/payload/sinMasked"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                meta.and_then(|m| m.pointer("/payload/sinLast3"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|t| format!("***-***-{t}"))
            })
            .or_else(|| {
                let raw = meta
                    .and_then(|m| m.pointer("/payload/sin").or_else(|| m.pointer("/payload/ssn")))
                    .and_then(|v| v.as_str());
                crate::module_docs::extract_sin_metadata(raw).2
            })
            .unwrap_or_default();
        employees_out.push(json!({
            "employeeId": eid,
            "employeeName": a.name,
            "employeeDocNumber": a.doc_number,
            "region": a.province_or_state,
            "sinMasked": sin_masked,
            "address": addr,
            "email": email,
            "slipCount": a.slip_count,
            "grossCents": a.gross_cents,
            "withheldCents": a.withheld_cents,
            "employerContribCents": a.employer_contrib_cents,
            "remittanceCents": a.remittance_cents,
            "netPayCents": a.net_pay_cents,
            "totalCostCents": a.total_cost_cents,
            "vacationPaidCents": a.vacation_paid_cents,
            "hours": a.hours,
            "boxes": boxes,
        }));
    }

    // 1099-NEC / T5018 Subcontractor payments summary (net of refunds/credits; excludes unassigned)
    let sub_rows = conn.query_json_rows(
        r#"SELECT c.id, c.name, c.tax_id, c.address, c.email, c.is_contractor,
                  COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0) AS paid_cents
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           INNER JOIN contacts c ON c.id = COALESCE(tl.contact_id, t.contact_id)
           WHERE t.book_id = ? AND t.status = 'posted' AND substr(t.date, 1, 4) = ?
             AND a.kind = 'expense'
             AND (a.code = '9110' OR a.report_line IN ('9110', '11') OR c.is_contractor = 1)
           GROUP BY c.id, c.name, c.tax_id, c.address, c.email, c.is_contractor
           HAVING paid_cents > 0
           ORDER BY paid_cents DESC"#,
        &[book_id.into(), year_str.as_str().into()],
    )?;
    let threshold_cents = if country == "US" { 60_000 } else { 50_000 }; // IRS $600 / CRA T5018 $500
    let contractors: Vec<Value> = sub_rows
        .into_iter()
        .map(|r| {
            let paid = r.get("paid_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            json!({
                "contactId": r.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                "name": r.get("name").and_then(|v| v.as_str()).unwrap_or("未指定分包商 / 合同工"),
                "taxId": r.get("tax_id").and_then(|v| v.as_str()).unwrap_or(""),
                "address": r.get("address").and_then(|v| v.as_str()).unwrap_or(""),
                "email": r.get("email").and_then(|v| v.as_str()).unwrap_or(""),
                "paidCents": paid,
                "requiresFiling": paid >= threshold_cents
            })
        })
        .collect();

    // P1-7 ROE 数据包：每位员工最近 27 个已发薪期（Service Canada ROE 常规口径），
    // 可保收入/工时逐期列出；工时没记录就明说缺失，绝不估算冒充。SIN 只给掩码。
    let roe_rows = conn.query_json_rows(
        r#"SELECT doc_date, payload_json FROM jm_module_docs
           WHERE book_id = ? AND module_id = 'mod-payroll' AND doc_type = 'pay_run'
             AND status IN ('issued', 'paid', 'partial')
           ORDER BY doc_date DESC"#,
        &[book_id.into()],
    )?;
    let mut roe_by_emp: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for r in &roe_rows {
        let p: Value = serde_json::from_str(r.get("payload_json").and_then(|v| v.as_str()).unwrap_or("{}")).unwrap_or_default();
        let doc_date = r.get("doc_date").and_then(|v| v.as_str()).unwrap_or("").to_string();
        for s in p.get("payslips").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            let eid = s.get("employeeId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if eid.is_empty() { continue; }
            let list = roe_by_emp.entry(eid).or_default();
            if list.len() >= 27 { continue; }
            list.push(json!({
                "payPeriodEnd": doc_date,
                "insurableEarningsCents": s.get("insurableEarningsCents").and_then(|v| v.as_i64()).unwrap_or_else(|| ci(&s, "grossCents")),
                "grossCents": ci(&s, "grossCents"),
                "vacationPayCents": s.pointer("/oneTimeCents/vacation").and_then(|v| v.as_i64()).unwrap_or(0),
                "hours": s.get("hours").and_then(|v| v.as_f64()),
                "frequency": s.get("frequency").and_then(|v| v.as_str()).unwrap_or(""),
            }));
        }
    }
    let roe: Vec<Value> = roe_by_emp.into_iter().map(|(eid, mut periods)| {
        periods.reverse(); // 旧 → 新
        let meta = emp_meta.get(&eid);
        let name = meta.and_then(|m| m.pointer("/payload/name")).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let hire = meta.and_then(|m| m.pointer("/payload/hireDate")).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let total_insurable: i64 = periods.iter().map(|x| x["insurableEarningsCents"].as_i64().unwrap_or(0)).sum();
        let hours_known: f64 = periods.iter().filter_map(|x| x["hours"].as_f64()).sum();
        let hours_missing = periods.iter().filter(|x| x["hours"].is_null()).count();
        let mut missing: Vec<&str> = Vec::new();
        if hire.is_empty() { missing.push("hireDate (first day worked)"); }
        if hours_missing > 0 { missing.push("insurable hours for some pay periods"); }
        missing.push("reason for issuing (ROE code) — owner selects in ROE Web");
        missing.push("full SIN — only masked SIN is stored; enter it in ROE Web");
        json!({
            "employeeId": eid, "employeeName": name, "firstDayWorked": hire,
            "lastDayPaid": periods.last().and_then(|x| x["payPeriodEnd"].as_str()).unwrap_or(""),
            "finalPayPeriodEnd": periods.last().and_then(|x| x["payPeriodEnd"].as_str()).unwrap_or(""),
            "payPeriodCount": periods.len(), "totalInsurableEarningsCents": total_insurable,
            "totalInsurableHoursKnown": hours_known, "periodsMissingHours": hours_missing,
            "periods": periods, "missingFields": missing,
            "note": "ROE data package for ROE Web entry; OpenBizBooks does not file the ROE.",
        })
    }).collect();

    // P1-7 T4A：合同工/服务费付款（Box 048 fees for services），与 T5018 同源不同表；
    // 是否需要 T4A 由付款性质决定，这里只给数据并明说需会计确认，不冒充已判定。
    let t4a: Vec<Value> = if country == "CA" {
        contractors.iter().map(|c| json!({
            "contactId": c["contactId"], "name": c["name"], "taxId": c["taxId"],
            "address": c["address"], "box048FeesForServicesCents": c["paidCents"],
            "note": "Confirm with your accountant whether this payment belongs on T4A Box 048, T5018, or both.",
        })).collect()
    } else { Vec::new() };

    // T4 Summary + PD7A 风格月度 remittance 工作表（数据包，不申报不缴款）
    let t4_summary = json!({
        "employeeCount": employees_out.len(),
        "box14EmploymentIncomeCents": tot_gross,
        "box16EmployeeCppCents": tot_box16,
        "box16aEmployeeCpp2Cents": tot_box16a,
        "box18EmployeeEiCents": tot_box18,
        "box22IncomeTaxDeductedCents": tot_box22,
        "box24EiInsurableEarningsCents": tot_box24,
        "box26CppPensionableEarningsCents": tot_box26,
        "totalRemittanceCents": tot_remit,
        "status": "worksheet_not_filed",
        "note": "T4 Summary worksheet data only; OpenBizBooks does not file it. File through CRA (My Business Account / Represent a Client) and enter the confirmation number there. Remitted-vs-withheld difference needs your CRA account balance; it is not computed here.",
    });
    // PD7A 月度拆分：CPP 员工+雇主、EI 员工+雇主、所得税、gross、人数、常规汇款截止（次月 15 日）。
    #[derive(Default)]
    struct RemitAgg { gross: i64, cpp_ee: i64, cpp_er: i64, cpp2_ee: i64, cpp2_er: i64, ei_ee: i64, ei_er: i64,
        qpip_ee: i64, qpip_er: i64, income_tax: i64, total: i64, employees: std::collections::BTreeSet<String> }
    let mut remit_by_month: BTreeMap<String, RemitAgg> = BTreeMap::new();
    for r in &run_rows {
        let month = r.get("doc_date").and_then(|v| v.as_str()).unwrap_or("").get(..7).unwrap_or("").to_string();
        if month.is_empty() { continue; }
        let p: Value = serde_json::from_str(r.get("payload_json").and_then(|v| v.as_str()).unwrap_or("{}")).unwrap_or_default();
        for s in p.get("payslips").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            let a = remit_by_month.entry(month.clone()).or_default();
            a.gross += ci(&s, "grossCents");
            a.cpp_ee += ci(&s, "cppEmployeeCents"); a.cpp_er += ci(&s, "cppEmployerCents");
            a.cpp2_ee += ci(&s, "cpp2EmployeeCents"); a.cpp2_er += ci(&s, "cpp2EmployerCents");
            a.ei_ee += ci(&s, "eiEmployeeCents"); a.ei_er += ci(&s, "eiEmployerCents");
            a.qpip_ee += ci(&s, "qpipEmployeeCents"); a.qpip_er += ci(&s, "qpipEmployerCents");
            a.income_tax += match s.get("incomeTaxCents").and_then(|v| v.as_i64()) {
                Some(v) => v,
                None => ci(&s, "federalTaxCents") + ci(&s, "provincialOrStateTaxCents") + ci(&s, "localTaxCents") + ci(&s, "incomeTaxCombinedCents"),
            };
            a.total += ci(&s, "payrollLiabilitiesCents");
            if let Some(eid) = s.get("employeeId").and_then(|v| v.as_str()) { a.employees.insert(eid.to_string()); }
        }
    }
    let remittance_by_month: Vec<Value> = remit_by_month.into_iter().map(|(m, a)| {
        let (y, mo) = (m[..4].parse::<i64>().unwrap_or(0), m[5..7].parse::<i64>().unwrap_or(0));
        let (dy, dm) = if mo == 12 { (y + 1, 1) } else { (y, mo + 1) };
        json!({
            "month": m, "remittanceCents": a.total, "grossPayrollCents": a.gross, "employeeCount": a.employees.len(),
            "cppEmployeeCents": a.cpp_ee, "cppEmployerCents": a.cpp_er,
            "cpp2EmployeeCents": a.cpp2_ee, "cpp2EmployerCents": a.cpp2_er,
            "eiEmployeeCents": a.ei_ee, "eiEmployerCents": a.ei_er,
            "qpipEmployeeCents": a.qpip_ee, "qpipEmployerCents": a.qpip_er,
            "incomeTaxCents": a.income_tax,
            "regularRemitterDueDate": format!("{dy:04}-{dm:02}-15"),
            "status": "worksheet_not_remitted",
        })
    }).collect();

    let mut available_years: Vec<String> = years_set.into_iter().collect();
    available_years.sort_by(|a, b| b.cmp(a));

    Ok(json!({
        "year": year,
        "formType": form_type,
        "country": country,
        "currency": bstr("currency"),
        "businessName": if !bstr("legal_name").is_empty() { bstr("legal_name") } else { bstr("name") },
        "availableYears": available_years,
        "totals": {
            "grossCents": tot_gross,
            "remittanceCents": tot_remit,
            "netPayCents": tot_net,
            "totalCostCents": tot_cost,
            "runCount": run_rows.len(),
            "employeeCount": employees_out.len()
        },
        "employees": employees_out,
        "contractors": contractors,
        "contractorForm": if country == "US" { "1099-NEC" } else if country == "CA" { "T5018" } else { "Subcontractor" },
        "roe": roe,
        "t4a": t4a,
        "t4Summary": t4_summary,
        "remittanceByMonth": remittance_by_month
    }))
}
