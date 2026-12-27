//! 用途：加拿大销售税分税种拆分（GST/HST/PST/QST）——ITC 只认 GST/HST、QST 走 ITR、
//! PST 进成本、餐饮按 meals_percent 抵扣；省份未知明确报错，绝不静默回退安省或 0。
//! Split sales-tax components for posting: GST/HST are ITC-recoverable (1200),
//! QST is ITR-recoverable on its own account (1210) and filed separately with
//! Revenu Québec, PST is never recoverable and stays in cost. Collected tax
//! lands on 2200 (GST/HST), 2210 (QST) or 2220 (PST) so each return reads its
//! own account. Component cents always sum to the legacy combined total
//! (largest-remainder allocation), so gross/net totals never drift.

use crate::errors::{CoreError, CODE_BOOK_NOT_FOUND, CODE_UNKNOWN_SALES_TAX_REGION};
use crate::ledger_db::JournalLineInput;
use crate::money::js_round;
use crate::sqlite::DbConn;
use crate::taxpack::active_taxpack;
use serde_json::{json, Value};

pub const ITC_ACCOUNT: &str = "1200";
pub const ITR_ACCOUNT: &str = "1210";
pub const GST_PAYABLE_ACCOUNT: &str = "2200";
pub const QST_PAYABLE_ACCOUNT: &str = "2210";
pub const PST_PAYABLE_ACCOUNT: &str = "2220";

#[derive(Debug, Clone, PartialEq)]
pub struct TaxComponentSpec2 {
    pub tax_type: String,
    pub rate: f64,
}

#[derive(Debug, Clone)]
pub struct BookSalesTax {
    pub tax_registered: bool,
    pub country: String,
    pub region: String,
    pub components: Vec<TaxComponentSpec2>,
}

impl BookSalesTax {
    pub fn combined_rate(&self) -> f64 {
        self.components.iter().map(|c| c.rate).sum()
    }
    /// True when the province mixes a recoverable tax with PST/QST (BC/MB/SK/QC),
    /// i.e. where the legacy combined-tax posting overstated ITCs.
    pub fn is_mixed(&self) -> bool {
        self.components.len() > 1
    }
}

pub fn unknown_region_error(country: &str, region: &str) -> CoreError {
    CoreError::with_recovery(
        CODE_UNKNOWN_SALES_TAX_REGION,
        format!(
            "sales tax cannot be split: province/region '{region}' is not a known {country} sales-tax region"
        ),
        "Set the book's province in Book Settings (e.g. ON, BC, QC) so GST/HST, PST and QST can be posted separately. Nothing was posted.",
        None,
    )
}

/// Province components from the active taxpack. Unknown/empty CA province is an
/// explicit error — never a silent Ontario (13%) or zero-rate fallback.
pub fn ca_province_components(region: &str) -> Result<Vec<TaxComponentSpec2>, CoreError> {
    let normalized = region.trim().to_ascii_uppercase();
    let pack = active_taxpack();
    match pack.sales_tax.ca_provinces.get(&normalized) {
        Some(specs) if !specs.is_empty() => Ok(specs
            .iter()
            .map(|s| TaxComponentSpec2 { tax_type: s.tax_type.clone(), rate: s.rate })
            .collect()),
        _ => Err(unknown_region_error("CA", region)),
    }
}

pub fn sales_tax_for_book(conn: &DbConn, book_id: &str) -> Result<BookSalesTax, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT country, region, tax_registered FROM books WHERE id = ?",
        &[book_id.into()],
    )?;
    let Some(book) = rows.pop() else {
        return Err(CoreError::not_found(
            CODE_BOOK_NOT_FOUND,
            format!("book '{book_id}' not found"),
        ));
    };
    let country = book
        .get("country")
        .and_then(|v| v.as_str())
        .unwrap_or("CA")
        .trim()
        .to_ascii_uppercase();
    let region_raw = book.get("region").and_then(|v| v.as_str()).unwrap_or("");
    let region = region_raw.trim().to_ascii_uppercase();
    let tax_registered = book.get("tax_registered").and_then(|v| v.as_i64()).unwrap_or(0) != 0;
    let components = if country == "CA" {
        ca_province_components(&region)?
    } else {
        // Non-CA books keep the legacy single-component behaviour (regional pack
        // rate, recoverable like GST) so US/regional books do not regress.
        let rate = crate::regional_pack::regional_standard_rate_bps(conn, book_id, &country, &region)?
            .map(|bps| bps as f64 / 10_000.0)
            .unwrap_or(0.0);
        if rate > 0.0 {
            vec![TaxComponentSpec2 { tax_type: "SALES_TAX".to_string(), rate }]
        } else {
            Vec::new()
        }
    };
    Ok(BookSalesTax { tax_registered, country, region, components })
}

/// Allocates `total_cents` across components in proportion to their rates
/// (largest remainder), so the parts always sum to the combined total the
/// legacy code computed. A single component receives the whole total.
pub fn allocate_tax_cents(total_cents: i64, components: &[TaxComponentSpec2]) -> Vec<i64> {
    if components.is_empty() || total_cents <= 0 {
        return vec![0; components.len()];
    }
    if components.len() == 1 {
        return vec![total_cents];
    }
    let rate_sum: f64 = components.iter().map(|c| c.rate).sum();
    if rate_sum <= 0.0 {
        let mut out = vec![0; components.len()];
        out[0] = total_cents;
        return out;
    }
    let mut floors: Vec<i64> = Vec::with_capacity(components.len());
    let mut remainders: Vec<(usize, f64)> = Vec::with_capacity(components.len());
    for (i, c) in components.iter().enumerate() {
        let exact = total_cents as f64 * c.rate / rate_sum;
        let floor = exact.floor() as i64;
        floors.push(floor);
        remainders.push((i, exact - floor as f64));
    }
    let mut leftover = total_cents - floors.iter().sum::<i64>();
    remainders.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    for (i, _) in remainders {
        if leftover <= 0 {
            break;
        }
        floors[i] += 1;
        leftover -= 1;
    }
    floors
}

/// Like `allocate_tax_cents`, but when the effective rate the caller actually
/// used matches exactly one component (e.g. a BC purchase charged GST only at
/// 5%, or a QST-only charge at 9.975%), the whole tax belongs to that
/// component instead of being spread across the province mix.
pub fn allocate_tax_cents_for_rate(
    total_cents: i64,
    components: &[TaxComponentSpec2],
    effective_rate: f64,
) -> Vec<i64> {
    let combined: f64 = components.iter().map(|c| c.rate).sum();
    if components.len() > 1 && effective_rate > 0.0 && (effective_rate - combined).abs() > 0.000_1 {
        if let Some(idx) = components.iter().position(|c| (c.rate - effective_rate).abs() <= 0.000_1) {
            let mut out = vec![0; components.len()];
            out[idx] = total_cents.max(0);
            return out;
        }
    }
    allocate_tax_cents(total_cents, components)
}

/// Recoverable portion of one component on an expense: GST/HST (and the legacy
/// non-CA sales tax) are ITC, QST is ITR, PST is never recoverable. Meals &
/// entertainment recover only `meals_percent` (50% for the meals account).
/// Returns `(account_code, tax_code, recoverable_cents)`; account is empty when
/// nothing is recoverable.
pub fn recoverable_part(
    tax_type: &str,
    component_cents: i64,
    tax_registered: bool,
    itc_eligible: bool,
    meals_percent: i64,
) -> (&'static str, &'static str, i64) {
    if component_cents <= 0 || !tax_registered || !itc_eligible {
        return ("", "", 0);
    }
    let (account, code) = match tax_type {
        "GST" | "HST" | "SALES_TAX" => (ITC_ACCOUNT, "ITC"),
        "QST" => (ITR_ACCOUNT, "ITR"),
        _ => return ("", "", 0), // PST and anything else: cost, never a credit
    };
    let pct = meals_percent.clamp(0, 100);
    let recoverable = if pct >= 100 {
        component_cents
    } else {
        js_round(component_cents as f64 * pct as f64 / 100.0) as i64
    };
    (account, code, recoverable.clamp(0, component_cents))
}

pub fn payable_account(tax_type: &str) -> &'static str {
    match tax_type {
        "QST" => QST_PAYABLE_ACCOUNT,
        "PST" => PST_PAYABLE_ACCOUNT,
        _ => GST_PAYABLE_ACCOUNT,
    }
}

/// Creates the QST/PST tax accounts on books that predate the split (new books
/// get them from the default account seed). Idempotent.
pub fn ensure_sales_tax_accounts(conn: &DbConn, book_id: &str) -> Result<(), CoreError> {
    for (code, name, kind, sub_kind, side) in [
        (ITR_ACCOUNT, "QST Recoverable (ITR)", "asset", "tax_receivable", "debit"),
        (QST_PAYABLE_ACCOUNT, "QST Payable", "liability", "tax_payable", "credit"),
        (PST_PAYABLE_ACCOUNT, "PST Payable", "liability", "tax_payable", "credit"),
    ] {
        conn.execute(
            r#"INSERT OR IGNORE INTO accounts
               (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
                deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
                is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, 0, 100, 0, 0, 1, 0,
                       strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now'))"#,
            &[
                format!("{book_id}:{code}").into(),
                book_id.into(),
                code.into(),
                name.into(),
                kind.into(),
                sub_kind.into(),
                side.into(),
            ],
        )?;
    }
    Ok(())
}

pub struct ExpenseTaxSplit {
    /// Tax that stays in the expense account (PST, meals half, unregistered…).
    pub cost_tax_cents: i64,
    pub itc_cents: i64,
    pub itr_cents: i64,
    pub lines: Vec<JournalLineInput>,
    pub components_json: Value,
}

/// Builds the recoverable-tax debit lines for an expense and reports how much
/// tax remains in cost. `allocated` pairs each component with its cents.
#[allow(clippy::too_many_arguments)]
pub fn expense_tax_lines(
    conn: &DbConn,
    book_id: &str,
    book_tax: &BookSalesTax,
    allocated: &[(TaxComponentSpec2, i64)],
    itc_eligible: bool,
    meals_percent: i64,
    memo: &str,
    contact_id: &Option<String>,
    single_component_bps: i64,
) -> Result<ExpenseTaxSplit, CoreError> {
    let mut cost_tax_cents = 0i64;
    let mut itc_cents = 0i64;
    let mut itr_cents = 0i64;
    let mut lines = Vec::new();
    let mut components_json = Vec::new();
    let single = allocated.len() <= 1;
    for (spec, cents) in allocated {
        let (account, code, recoverable) = recoverable_part(
            &spec.tax_type,
            *cents,
            book_tax.tax_registered,
            itc_eligible,
            meals_percent,
        );
        cost_tax_cents += cents - recoverable;
        if recoverable > 0 {
            if code == "ITR" {
                itr_cents += recoverable;
            } else {
                itc_cents += recoverable;
            }
            let description = if single {
                format!("ITC on {memo}")
            } else if code == "ITR" {
                format!("QST ITR on {memo}")
            } else {
                format!("{} ITC on {memo}", spec.tax_type)
            };
            lines.push(JournalLineInput {
                id: None,
                account: account.to_string(),
                debit_cents: recoverable,
                credit_cents: 0,
                tax_code: code.to_string(),
                tax_rate_bps: if single {
                    single_component_bps
                } else {
                    (spec.rate * 10_000.0).round() as i64
                },
                report_line_at_entry: String::new(),
                contact_id: contact_id.clone(),
                description,
            });
        }
        components_json.push(json!({
            "type": spec.tax_type,
            "rateBps": (spec.rate * 10_000.0).round() as i64,
            "cents": cents,
            "recoverableCents": recoverable,
        }));
    }
    if lines.iter().any(|l| l.account != ITC_ACCOUNT) {
        ensure_sales_tax_accounts(conn, book_id)?;
    }
    Ok(ExpenseTaxSplit {
        cost_tax_cents,
        itc_cents,
        itr_cents,
        lines,
        components_json: Value::Array(components_json),
    })
}

/// Builds the collected-tax credit lines for income, one per component.
#[allow(clippy::too_many_arguments)]
pub fn income_tax_lines(
    conn: &DbConn,
    book_id: &str,
    allocated: &[(TaxComponentSpec2, i64)],
    memo: &str,
    contact_id: &Option<String>,
    single_component_bps: i64,
) -> Result<(Vec<JournalLineInput>, Value), CoreError> {
    let mut lines = Vec::new();
    let mut components_json = Vec::new();
    let single = allocated.len() <= 1;
    for (spec, cents) in allocated {
        if *cents > 0 {
            lines.push(JournalLineInput {
                id: None,
                account: payable_account(&spec.tax_type).to_string(),
                debit_cents: 0,
                credit_cents: *cents,
                tax_code: "TAX_OUT".to_string(),
                tax_rate_bps: if single {
                    single_component_bps
                } else {
                    (spec.rate * 10_000.0).round() as i64
                },
                report_line_at_entry: String::new(),
                contact_id: contact_id.clone(),
                description: if single {
                    format!("Sales tax on {memo}")
                } else {
                    format!("{} on {memo}", spec.tax_type)
                },
            });
        }
        components_json.push(json!({
            "type": spec.tax_type,
            "rateBps": (spec.rate * 10_000.0).round() as i64,
            "cents": cents,
        }));
    }
    if lines.iter().any(|l| l.account != GST_PAYABLE_ACCOUNT) {
        ensure_sales_tax_accounts(conn, book_id)?;
    }
    Ok((lines, Value::Array(components_json)))
}

/// Stamps `salesTaxSplit` into provenance so reports can tell split entries
/// from legacy combined-tax entries (which are never silently rewritten).
pub fn stamp_sales_tax_split(provenance_json: &str, region: &str, components_json: Value) -> String {
    let stamp = json!({ "v": 2, "region": region, "components": components_json });
    match serde_json::from_str::<Value>(provenance_json) {
        Ok(mut v) if v.is_object() => {
            if let Some(obj) = v.as_object_mut() {
                obj.insert("salesTaxSplit".to_string(), stamp);
            }
            v.to_string()
        }
        _ if provenance_json.trim().is_empty() || provenance_json.trim() == "{}" => {
            json!({ "salesTaxSplit": stamp }).to_string()
        }
        _ => provenance_json.to_string(),
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LegacyTaxTotals {
    /// ITC/payable cents posted by pre-split entries in a mixed-tax province
    /// (BC/MB/SK/QC): the combined tax went to 1200/2200, so GST/HST figures
    /// for the period include PST/QST until those entries are restated.
    pub combined_cents: i64,
    /// ITC cents on pre-split meals entries (claimed at 100%, should be 50%).
    pub meals_itc_cents: i64,
    pub entry_count: i64,
}

/// Detects legacy combined-tax postings in a period. Read-only: history is
/// flagged for the owner/accountant, never rewritten behind their back.
pub fn legacy_tax_totals(
    conn: &DbConn,
    book_id: &str,
    from: &str,
    to: &str,
) -> Result<LegacyTaxTotals, CoreError> {
    let book_tax = match sales_tax_for_book(conn, book_id) {
        Ok(bt) => bt,
        Err(_) => return Ok(LegacyTaxTotals::default()),
    };
    let mixed = book_tax.is_mixed();
    let rows = conn.query_json_rows(
        r#"SELECT a.code AS code,
                  COALESCE(SUM(tl.debit_cents), 0) AS dr,
                  COALESCE(SUM(tl.credit_cents), 0) AS cr,
                  COUNT(DISTINCT t.id) AS entries,
                  COALESCE(SUM(CASE WHEN EXISTS (
                      SELECT 1 FROM transaction_lines tl2
                      INNER JOIN accounts a2 ON a2.id = tl2.account_id
                      WHERE tl2.transaction_id = t.id AND a2.meals_percent < 100
                        AND a2.kind = 'expense'
                  ) THEN tl.debit_cents ELSE 0 END), 0) AS meals_dr
           FROM transaction_lines tl
           INNER JOIN transactions t ON t.id = tl.transaction_id
           INNER JOIN accounts a ON a.id = tl.account_id
           WHERE t.book_id = ? AND t.status = 'posted'
             AND t.date >= ? AND t.date <= ?
             AND a.code IN ('1200', '2200')
             AND json_extract(t.provenance_json, '$.salesTaxSplit') IS NULL
           GROUP BY a.code"#,
        &[book_id.into(), from.into(), to.into()],
    )?;
    let mut totals = LegacyTaxTotals::default();
    for r in &rows {
        let code = r.get("code").and_then(|v| v.as_str()).unwrap_or("");
        let dr = r.get("dr").and_then(|v| v.as_i64()).unwrap_or(0);
        let cr = r.get("cr").and_then(|v| v.as_i64()).unwrap_or(0);
        if mixed {
            totals.combined_cents += if code == "1200" { dr - cr } else { cr - dr };
            totals.entry_count += r.get("entries").and_then(|v| v.as_i64()).unwrap_or(0);
        }
        if code == "1200" {
            totals.meals_itc_cents += r.get("meals_dr").and_then(|v| v.as_i64()).unwrap_or(0);
        }
    }
    if !mixed && totals.meals_itc_cents > 0 {
        // Meals-only legacy entries still count as flagged entries.
        totals.entry_count = rows
            .iter()
            .filter(|r| r.get("code").and_then(|v| v.as_str()) == Some("1200"))
            .map(|r| r.get("entries").and_then(|v| v.as_i64()).unwrap_or(0))
            .sum();
    }
    Ok(totals)
}
