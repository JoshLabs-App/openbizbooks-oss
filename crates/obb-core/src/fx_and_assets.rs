//! 用途：多币种结汇自动算汇兑损益（FX Gain/Loss）与固定资产折旧引擎（CRA CCA + IRS Section 179）。
//! All calculations use exact integer cents (`i64`) / `i128` intermediates and integer rate
//! micros (`1_000_000 == 1.000000`) to avoid IEEE-754 floating-point drift.

use crate::errors::CoreError;
use crate::ledger_db::{resolve_account_meta, JournalEntryInput, JournalLineInput};
use crate::money::{js_round, Cents};
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::json;

/// Scale factor for FX exchange rates (`1_000_000 == 1.000000`).
pub const RATE_MICROS_SCALE: i64 = 1_000_000;

/// CRA Class 10.1 passenger vehicle capital cost ceiling ($38,000.00 = 3,800,000 cents).
pub const CLASS_10_1_CAP_CENTS: i64 = 3_800_000;

/// IRS Section 179 maximum first-year deduction limit ($2,500,000.00 = 250,000,000 cents).
pub const SECTION_179_MAX_DEDUCTION_2026_CENTS: i64 = 250_000_000;

/// IRS Section 179 investment phase-out threshold ($4,000,000.00 = 400,000,000 cents).
pub const SECTION_179_PHASEOUT_START_2026_CENTS: i64 = 400_000_000;

pub const FX_GAIN_ACCOUNT_CODE: &str = "4900";
pub const FX_LOSS_ACCOUNT_CODE: &str = "8990";
pub const FIXED_ASSET_ACCOUNT_CODE: &str = "1500";

/// Converts a floating-point FX rate (e.g. `1.3625`) into integer micros (`1_362_500`).
pub fn rate_to_micros(rate: f64) -> Result<i64, CoreError> {
    if !rate.is_finite() || rate <= 0.0 {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            "FX rate must be a finite positive number",
            "Pass a positive rate (e.g. 1.3625 or 1_362_500 micros).",
            None,
        ));
    }
    let micros = js_round(rate * RATE_MICROS_SCALE as f64) as i64;
    if micros <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            "FX rate rounds to zero micros",
            "Pass a rate >= 0.000001.",
            None,
        ));
    }
    Ok(micros)
}

/// Converts integer rate micros back into a display float.
pub fn micros_to_rate(rate_micros: i64) -> f64 {
    (rate_micros as f64) / (RATE_MICROS_SCALE as f64)
}

/// Multiplies integer cents by an integer rate in micros (`1_000_000 == 1.000000`)
/// with exact `i128` arithmetic and half-up rounding (matching JS `Math.round` semantics).
pub fn mul_rate_micros_cents(foreign_cents: i64, rate_micros: i64) -> Result<i64, CoreError> {
    let prod = (foreign_cents as i128)
        .checked_mul(rate_micros as i128)
        .ok_or_else(|| CoreError::invalid_input("FX multiplication overflow"))?;
    let rounded = (prod + (RATE_MICROS_SCALE as i128 / 2)).div_euclid(RATE_MICROS_SCALE as i128);
    i64::try_from(rounded).map_err(|_| CoreError::invalid_input("FX result exceeds i64 cents"))
}

/// Multiplies integer cents by basis points (`10_000 == 100.00%`) using exact `i128` half-up math.
pub fn mul_bps_cents(cents: i64, bps: i64) -> Result<i64, CoreError> {
    let prod = (cents as i128)
        .checked_mul(bps as i128)
        .ok_or_else(|| CoreError::invalid_input("basis-point multiplication overflow"))?;
    let rounded = (prod + 5_000).div_euclid(10_000);
    i64::try_from(rounded).map_err(|_| CoreError::invalid_input("basis-point result exceeds i64"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FxAccountSuggestion {
    pub code: String,
    pub name: String,
    pub kind: String,
    pub sub_kind: String,
    pub normal_side: String,
    pub report_line: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FxPreviewLine {
    pub account: String,
    pub account_name: String,
    pub debit_cents: i64,
    pub credit_cents: i64,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FxSettlementPreview {
    pub foreign_currency: String,
    pub home_currency: String,
    pub foreign_cents: i64,
    pub invoice_rate_micros: i64,
    pub settlement_rate_micros: i64,
    pub invoice_rate: f64,
    pub settlement_rate: f64,
    pub booked_home_cents: i64,
    pub settled_home_cents: i64,
    /// Positive = FX Gain, Negative = FX Loss, Zero = No FX difference.
    pub fx_gain_loss_cents: i64,
    pub outcome: String,
    pub color_role: String,
    pub fx_account_code: Option<String>,
    pub suggested_accounts: Vec<FxAccountSuggestion>,
    pub lines: Vec<FxPreviewLine>,
    pub total_debit_cents: i64,
    pub total_credit_cents: i64,
    pub balanced: bool,
}

fn standard_fx_account_suggestions() -> Vec<FxAccountSuggestion> {
    vec![
        FxAccountSuggestion {
            code: FX_GAIN_ACCOUNT_CODE.to_string(),
            name: "Foreign Exchange Gain".to_string(),
            kind: "revenue".to_string(),
            sub_kind: "fx_gain".to_string(),
            normal_side: "credit".to_string(),
            report_line: "8230".to_string(),
        },
        FxAccountSuggestion {
            code: FX_LOSS_ACCOUNT_CODE.to_string(),
            name: "Foreign Exchange Loss".to_string(),
            kind: "expense".to_string(),
            sub_kind: "fx_loss".to_string(),
            normal_side: "debit".to_string(),
            report_line: "9270".to_string(),
        },
    ]
}

fn normalize_currency(code: &str, field: &str) -> Result<String, CoreError> {
    let trimmed = code.trim().to_ascii_uppercase();
    if trimmed.is_empty() || trimmed.len() > 12 {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("{field} must be a valid currency code (e.g. USD, CAD)"),
            "Pass a 3-letter ISO currency code such as USD or CAD.",
            None,
        ));
    }
    Ok(trimmed)
}

/// Computes deterministic multi-currency settlement figures and a 100%-balanced double-entry
/// journal preview (Dr Operating Bank `1000`, Cr Accounts Receivable `1100`, plus Cr `4900`
/// FX Gain or Dr `8990` FX Loss).
pub fn preview_fx_settlement(
    foreign_cents: i64,
    invoice_rate_micros: i64,
    settlement_rate_micros: i64,
    foreign_currency: &str,
    home_currency: &str,
) -> Result<FxSettlementPreview, CoreError> {
    if foreign_cents <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_AMOUNT",
            "foreign_cents must be positive",
            "Pass a positive foreign currency amount in integer cents.",
            None,
        ));
    }
    if invoice_rate_micros <= 0 || settlement_rate_micros <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            "invoice_rate_micros and settlement_rate_micros must be positive",
            "Pass rates in integer micros where 1_000_000 equals 1.000000.",
            None,
        ));
    }
    let f_cur = normalize_currency(foreign_currency, "foreign_currency")?;
    let h_cur = normalize_currency(home_currency, "home_currency")?;

    let booked_home_cents = mul_rate_micros_cents(foreign_cents, invoice_rate_micros)?;
    let settled_home_cents = mul_rate_micros_cents(foreign_cents, settlement_rate_micros)?;
    if booked_home_cents <= 0 || settled_home_cents <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_AMOUNT",
            "converted home currency amounts must be positive",
            "Ensure foreign_cents and exchange rates produce at least 1 cent.",
            None,
        ));
    }
    let fx_gain_loss_cents = settled_home_cents
        .checked_sub(booked_home_cents)
        .ok_or_else(|| CoreError::invalid_input("FX gain/loss subtraction overflow"))?;

    let f_display = Cents(foreign_cents).to_fixed2();
    let mut lines = vec![FxPreviewLine {
        account: "1000".to_string(),
        account_name: "Operating Bank".to_string(),
        debit_cents: settled_home_cents,
        credit_cents: 0,
        description: format!(
            "FX settlement received {f_cur} {f_display} @ {:.6} -> {h_cur}",
            micros_to_rate(settlement_rate_micros)
        ),
    }];

    let (outcome, color_role, fx_account_code) = if fx_gain_loss_cents > 0 {
        lines.push(FxPreviewLine {
            account: "1100".to_string(),
            account_name: "Accounts Receivable".to_string(),
            debit_cents: 0,
            credit_cents: booked_home_cents,
            description: format!(
                "Clear {f_cur} {f_display} booked @ {:.6}",
                micros_to_rate(invoice_rate_micros)
            ),
        });
        lines.push(FxPreviewLine {
            account: FX_GAIN_ACCOUNT_CODE.to_string(),
            account_name: "Foreign Exchange Gain".to_string(),
            debit_cents: 0,
            credit_cents: fx_gain_loss_cents,
            description: format!("Realized FX gain ({f_cur}/{h_cur})"),
        });
        (
            "gain".to_string(),
            "income_green".to_string(),
            Some(FX_GAIN_ACCOUNT_CODE.to_string()),
        )
    } else if fx_gain_loss_cents < 0 {
        let loss_cents = fx_gain_loss_cents.abs();
        lines.push(FxPreviewLine {
            account: FX_LOSS_ACCOUNT_CODE.to_string(),
            account_name: "Foreign Exchange Loss".to_string(),
            debit_cents: loss_cents,
            credit_cents: 0,
            description: format!("Realized FX loss ({f_cur}/{h_cur})"),
        });
        lines.push(FxPreviewLine {
            account: "1100".to_string(),
            account_name: "Accounts Receivable".to_string(),
            debit_cents: 0,
            credit_cents: booked_home_cents,
            description: format!(
                "Clear {f_cur} {f_display} booked @ {:.6}",
                micros_to_rate(invoice_rate_micros)
            ),
        });
        (
            "loss".to_string(),
            "expense_red".to_string(),
            Some(FX_LOSS_ACCOUNT_CODE.to_string()),
        )
    } else {
        lines.push(FxPreviewLine {
            account: "1100".to_string(),
            account_name: "Accounts Receivable".to_string(),
            debit_cents: 0,
            credit_cents: booked_home_cents,
            description: format!(
                "Clear {f_cur} {f_display} settled at booked rate {:.6}",
                micros_to_rate(invoice_rate_micros)
            ),
        });
        ("neutral".to_string(), "neutral".to_string(), None)
    };

    let total_debit_cents: i64 = lines.iter().map(|l| l.debit_cents).sum();
    let total_credit_cents: i64 = lines.iter().map(|l| l.credit_cents).sum();

    Ok(FxSettlementPreview {
        foreign_currency: f_cur,
        home_currency: h_cur,
        foreign_cents,
        invoice_rate_micros,
        settlement_rate_micros,
        invoice_rate: micros_to_rate(invoice_rate_micros),
        settlement_rate: micros_to_rate(settlement_rate_micros),
        booked_home_cents,
        settled_home_cents,
        fx_gain_loss_cents,
        outcome,
        color_role,
        fx_account_code,
        suggested_accounts: standard_fx_account_suggestions(),
        lines,
        total_debit_cents,
        total_credit_cents,
        balanced: total_debit_cents == total_credit_cents && total_debit_cents > 0,
    })
}

fn ensure_standard_account(
    conn: &DbConn,
    book_id: &str,
    code: &str,
    name: &str,
    kind: &str,
    sub_kind: &str,
    normal_side: &str,
    report_line: &str,
    deductible: i64,
    now_iso: &str,
) -> Result<String, CoreError> {
    if let Ok(existing) = resolve_account_meta(conn, book_id, code) {
        return Ok(existing.id);
    }
    let acc_id = format!("{book_id}:{code}");
    conn.execute(
        r#"INSERT OR IGNORE INTO accounts
           (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
            deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
            is_system, archived, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 100, 0, 0, 1, 0, ?, ?)"#,
        &[
            acc_id.as_str().into(),
            book_id.into(),
            code.into(),
            name.into(),
            kind.into(),
            sub_kind.into(),
            normal_side.into(),
            report_line.into(),
            deductible.into(),
            now_iso.into(),
            now_iso.into(),
        ],
    )?;
    Ok(resolve_account_meta(conn, book_id, code)?.id)
}

/// Ensures standard FX account `4900` (Foreign Exchange Gain) or `8990` (Foreign Exchange Loss)
/// exists on `book_id`, creating it idempotently if absent.
pub fn ensure_fx_account(
    conn: &DbConn,
    book_id: &str,
    code: &str,
    now_iso: &str,
) -> Result<String, CoreError> {
    match code {
        FX_GAIN_ACCOUNT_CODE => ensure_standard_account(
            conn,
            book_id,
            FX_GAIN_ACCOUNT_CODE,
            "Foreign Exchange Gain",
            "revenue",
            "fx_gain",
            "credit",
            "8230",
            0,
            now_iso,
        ),
        FX_LOSS_ACCOUNT_CODE => ensure_standard_account(
            conn,
            book_id,
            FX_LOSS_ACCOUNT_CODE,
            "Foreign Exchange Loss",
            "expense",
            "fx_loss",
            "debit",
            "9270",
            1,
            now_iso,
        ),
        other => Err(CoreError::invalid_input(format!(
            "unsupported FX account code '{other}'; expected 4900 or 8990"
        ))),
    }
}

/// Ensures standard `1500` Fixed Assets & Equipment account exists on `book_id`.
pub fn ensure_fixed_asset_account(
    conn: &DbConn,
    book_id: &str,
    now_iso: &str,
) -> Result<String, CoreError> {
    ensure_standard_account(
        conn,
        book_id,
        FIXED_ASSET_ACCOUNT_CODE,
        "Fixed Assets & Equipment",
        "asset",
        "fixed_asset",
        "debit",
        "",
        0,
        now_iso,
    )
}

/// Builds a 100%-balanced `JournalEntryInput` ready for `post_journal_entry` for a multi-currency
/// settlement, auto-creating `4900` (Foreign Exchange Gain) or `8990` (Foreign Exchange Loss)
/// on demand if missing from the book's chart of accounts.
#[allow(clippy::too_many_arguments)]
pub fn build_fx_settlement_journal(
    conn: &DbConn,
    book_id: &str,
    tx_id: &str,
    date: &str,
    foreign_cents: i64,
    invoice_rate_micros: i64,
    settlement_rate_micros: i64,
    foreign_currency: &str,
    home_currency: &str,
    deposit_account: Option<&str>,
    receivable_account: Option<&str>,
    contact_id: Option<String>,
    source_doc_id: Option<String>,
    memo: Option<&str>,
    now_iso: &str,
) -> Result<(FxSettlementPreview, JournalEntryInput), CoreError> {
    let preview = preview_fx_settlement(
        foreign_cents,
        invoice_rate_micros,
        settlement_rate_micros,
        foreign_currency,
        home_currency,
    )?;

    let dep_ref = deposit_account
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("1000");
    let ar_ref = receivable_account
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("1100");
    let dep_meta = resolve_account_meta(conn, book_id, dep_ref)?;
    let ar_meta = resolve_account_meta(conn, book_id, ar_ref)?;

    let mut lines = vec![JournalLineInput {
        id: None,
        account: dep_meta.id,
        debit_cents: preview.settled_home_cents,
        credit_cents: 0,
        tax_code: String::new(),
        tax_rate_bps: 0,
        report_line_at_entry: dep_meta.report_line,
        contact_id: contact_id.clone(),
        description: format!(
            "FX settlement {} {} @ {:.6}",
            preview.foreign_currency,
            Cents(preview.foreign_cents).to_fixed2(),
            preview.settlement_rate
        ),
    }];

    if preview.fx_gain_loss_cents > 0 {
        let gain_acc_id = ensure_fx_account(conn, book_id, FX_GAIN_ACCOUNT_CODE, now_iso)?;
        let gain_meta = resolve_account_meta(conn, book_id, &gain_acc_id)?;
        lines.push(JournalLineInput {
            id: None,
            account: ar_meta.id,
            debit_cents: 0,
            credit_cents: preview.booked_home_cents,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: ar_meta.report_line,
            contact_id: contact_id.clone(),
            description: format!(
                "Clear AR {} {} booked @ {:.6}",
                preview.foreign_currency,
                Cents(preview.foreign_cents).to_fixed2(),
                preview.invoice_rate
            ),
        });
        lines.push(JournalLineInput {
            id: None,
            account: gain_meta.id,
            debit_cents: 0,
            credit_cents: preview.fx_gain_loss_cents,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: gain_meta.report_line,
            contact_id: contact_id.clone(),
            description: format!(
                "Foreign exchange gain ({}/{})",
                preview.foreign_currency, preview.home_currency
            ),
        });
    } else if preview.fx_gain_loss_cents < 0 {
        let loss_acc_id = ensure_fx_account(conn, book_id, FX_LOSS_ACCOUNT_CODE, now_iso)?;
        let loss_meta = resolve_account_meta(conn, book_id, &loss_acc_id)?;
        lines.push(JournalLineInput {
            id: None,
            account: loss_meta.id,
            debit_cents: preview.fx_gain_loss_cents.abs(),
            credit_cents: 0,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: loss_meta.report_line,
            contact_id: contact_id.clone(),
            description: format!(
                "Foreign exchange loss ({}/{})",
                preview.foreign_currency, preview.home_currency
            ),
        });
        lines.push(JournalLineInput {
            id: None,
            account: ar_meta.id,
            debit_cents: 0,
            credit_cents: preview.booked_home_cents,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: ar_meta.report_line,
            contact_id: contact_id.clone(),
            description: format!(
                "Clear AR {} {} booked @ {:.6}",
                preview.foreign_currency,
                Cents(preview.foreign_cents).to_fixed2(),
                preview.invoice_rate
            ),
        });
    } else {
        lines.push(JournalLineInput {
            id: None,
            account: ar_meta.id,
            debit_cents: 0,
            credit_cents: preview.booked_home_cents,
            tax_code: String::new(),
            tax_rate_bps: 0,
            report_line_at_entry: ar_meta.report_line,
            contact_id: contact_id.clone(),
            description: format!(
                "Clear AR {} {} @ {:.6}",
                preview.foreign_currency,
                Cents(preview.foreign_cents).to_fixed2(),
                preview.invoice_rate
            ),
        });
    }

    let default_memo = format!(
        "FX settlement {} {} ({:.6} -> {:.6} {})",
        preview.foreign_currency,
        Cents(preview.foreign_cents).to_fixed2(),
        preview.invoice_rate,
        preview.settlement_rate,
        preview.home_currency
    );

    let entry = JournalEntryInput {
        id: tx_id.to_string(),
        book_id: book_id.to_string(),
        entry_kind: "fx_settlement".to_string(),
        date: date.to_string(),
        status: "posted".to_string(),
        memo: memo
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or(default_memo),
        contact_id,
        source_module_id: None,
        source_doc_id,
        drive_file_id: None,
        source_proposal_id: None,
        provenance_json: json!({
            "fxSettlement": {
                "foreignCurrency": preview.foreign_currency,
                "homeCurrency": preview.home_currency,
                "foreignCents": preview.foreign_cents,
                "invoiceRateMicros": preview.invoice_rate_micros,
                "settlementRateMicros": preview.settlement_rate_micros,
                "bookedHomeCents": preview.booked_home_cents,
                "settledHomeCents": preview.settled_home_cents,
                "fxGainLossCents": preview.fx_gain_loss_cents,
                "outcome": preview.outcome
            }
        })
        .to_string(),
        tax_cents: 0,
        lines,
    };

    Ok((preview, entry))
}

// ---------------------------------------------------------------------------
// Fixed Asset Depreciation Engine (CRA CCA + IRS Section 179)
// ---------------------------------------------------------------------------

struct CcaClassSpec {
    canonical: &'static str,
    label: &'static str,
    rate_bps: i64,
    cap_cents: Option<i64>,
}

pub fn parse_cca_class(raw: &str) -> Result<(&'static str, &'static str, i64, Option<i64>), CoreError> {
    let norm = raw
        .trim()
        .to_ascii_lowercase()
        .replace("class", "")
        .replace("cca", "")
        .replace([' ', '_'], "");
    let spec = match norm.as_str() {
        "8" => CcaClassSpec {
            canonical: "8",
            label: "Class 8 (20% — Machinery, equipment, furniture)",
            rate_bps: 2_000,
            cap_cents: None,
        },
        "10" => CcaClassSpec {
            canonical: "10",
            label: "Class 10 (30% — General-purpose vehicles & trailers)",
            rate_bps: 3_000,
            cap_cents: None,
        },
        "10.1" => CcaClassSpec {
            canonical: "10.1",
            label: "Class 10.1 (30% — Passenger vehicle, $38,000 cap)",
            rate_bps: 3_000,
            cap_cents: Some(CLASS_10_1_CAP_CENTS),
        },
        "12" => CcaClassSpec {
            canonical: "12",
            label: "Class 12 (100% — Tools < $500, software, dies)",
            rate_bps: 10_000,
            cap_cents: None,
        },
        "50" => CcaClassSpec {
            canonical: "50",
            label: "Class 50 (55% — Computers & systems software)",
            rate_bps: 5_500,
            cap_cents: None,
        },
        _ => {
            return Err(CoreError::with_recovery(
                "INVALID_INPUT",
                format!("unsupported CRA CCA class '{raw}'"),
                "Use one of the supported CRA CCA classes: 8 (20%), 10 (30%), 10.1 (30%, $38,000 cap), 12 (100%), or 50 (55%).",
                None,
            ));
        }
    };
    Ok((spec.canonical, spec.label, spec.rate_bps, spec.cap_cents))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcaYearRow {
    pub year: i32,
    pub year_index: usize,
    pub opening_ucc_cents: i64,
    pub rate_bps: i64,
    pub effective_rate_bps: i64,
    pub half_year_applied: bool,
    pub cca_deduction_cents: i64,
    pub closing_ucc_cents: i64,
    pub cumulative_cca_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcaScheduleResult {
    pub cca_class: String,
    pub class_label: String,
    pub rate_bps: i64,
    pub original_cost_cents: i64,
    pub eligible_cost_cents: i64,
    pub cap_cents: Option<i64>,
    pub capped_excess_cents: i64,
    pub purchase_year: i32,
    pub years_projected: usize,
    pub half_year_rule: bool,
    pub total_deducted_cents: i64,
    pub ending_ucc_cents: i64,
    pub schedule: Vec<CcaYearRow>,
}

/// Computes a multi-year CRA Capital Cost Allowance (CCA) schedule in exact integer cents.
/// Supports Class 8 (20%), Class 10 (30%), Class 10.1 (30%, $38,000 cap), Class 12 (100%),
/// and Class 50 (55%), applying the first-year 50% half-year rule when `half_year_rule` is true.
pub fn calculate_cca_schedule(
    cost_cents: i64,
    cca_class: &str,
    purchase_year: i32,
    years_to_project: usize,
    half_year_rule: bool,
) -> Result<CcaScheduleResult, CoreError> {
    if cost_cents <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_AMOUNT",
            "asset cost_cents must be positive",
            "Pass a positive asset cost in integer cents.",
            None,
        ));
    }
    if years_to_project == 0 || years_to_project > 50 {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("years_to_project must be between 1 and 50, got {years_to_project}"),
            "Pass a projection horizon between 1 and 50 years.",
            None,
        ));
    }

    let (canonical, label, rate_bps, cap_cents) = parse_cca_class(cca_class)?;
    let eligible_cost_cents = match cap_cents {
        Some(cap) => cost_cents.min(cap),
        None => cost_cents,
    };
    let capped_excess_cents = cost_cents - eligible_cost_cents;

    let mut schedule = Vec::with_capacity(years_to_project);
    let mut ucc = eligible_cost_cents;
    let mut cumulative_cca = 0i64;

    for idx in 0..years_to_project {
        let opening_ucc_cents = ucc;
        let is_first_year = idx == 0;
        let apply_half_year = is_first_year && half_year_rule;
        let effective_rate_bps = if apply_half_year {
            rate_bps / 2
        } else {
            rate_bps
        };
        let cca_deduction_cents = mul_bps_cents(opening_ucc_cents, effective_rate_bps)?
            .min(opening_ucc_cents)
            .max(0);
        let closing_ucc_cents = opening_ucc_cents - cca_deduction_cents;
        cumulative_cca += cca_deduction_cents;
        ucc = closing_ucc_cents;

        schedule.push(CcaYearRow {
            year: purchase_year + idx as i32,
            year_index: idx + 1,
            opening_ucc_cents,
            rate_bps,
            effective_rate_bps,
            half_year_applied: apply_half_year,
            cca_deduction_cents,
            closing_ucc_cents,
            cumulative_cca_cents: cumulative_cca,
        });
    }

    Ok(CcaScheduleResult {
        cca_class: canonical.to_string(),
        class_label: label.to_string(),
        rate_bps,
        original_cost_cents: cost_cents,
        eligible_cost_cents,
        cap_cents,
        capped_excess_cents,
        purchase_year,
        years_projected: years_to_project,
        half_year_rule,
        total_deducted_cents: cumulative_cca,
        ending_ucc_cents: ucc,
        schedule,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Section179Result {
    pub original_cost_cents: i64,
    pub business_use_bps: i64,
    pub qualified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disqualified_reason: Option<String>,
    pub business_cost_cents: i64,
    pub statutory_cap_cents: i64,
    pub elected_amount_cents: i64,
    pub taxable_income_cap_cents: i64,
    pub deductible_year1_cents: i64,
    pub carryforward_cents: i64,
    pub remaining_basis_cents: i64,
}

/// Computes US IRS Section 179 year-1 deduction and carryforward in exact integer cents.
/// Property must be used more than 50% (`business_use_bps > 5000`) for business to qualify.
pub fn calculate_us_section_179(
    cost_cents: i64,
    business_use_bps: i64,
    taxable_income_cap_cents: i64,
) -> Result<Section179Result, CoreError> {
    if cost_cents <= 0 {
        return Err(CoreError::with_recovery(
            "INVALID_AMOUNT",
            "asset cost_cents must be positive",
            "Pass a positive asset cost in integer cents.",
            None,
        ));
    }
    if !(0..=10_000).contains(&business_use_bps) {
        return Err(CoreError::with_recovery(
            "INVALID_INPUT",
            format!("business_use_bps must be between 0 and 10000, got {business_use_bps}"),
            "Pass business use in basis points where 10000 equals 100%.",
            None,
        ));
    }

    let business_cost_cents = mul_bps_cents(cost_cents, business_use_bps)?;
    let qualified = business_use_bps > 5_000;
    let excess_investment = (cost_cents - SECTION_179_PHASEOUT_START_2026_CENTS).max(0);
    let statutory_cap_cents = (SECTION_179_MAX_DEDUCTION_2026_CENTS - excess_investment).max(0);
    let effective_income_cap = taxable_income_cap_cents.max(0);

    if !qualified {
        return Ok(Section179Result {
            original_cost_cents: cost_cents,
            business_use_bps,
            qualified: false,
            disqualified_reason: Some(
                "Business use must exceed 50% (> 5000 bps) to qualify for IRS Section 179 expensing."
                    .to_string(),
            ),
            business_cost_cents,
            statutory_cap_cents,
            elected_amount_cents: 0,
            taxable_income_cap_cents: effective_income_cap,
            deductible_year1_cents: 0,
            carryforward_cents: 0,
            remaining_basis_cents: business_cost_cents,
        });
    }

    let elected_amount_cents = business_cost_cents.min(statutory_cap_cents);
    let deductible_year1_cents = elected_amount_cents.min(effective_income_cap);
    let carryforward_cents = elected_amount_cents - deductible_year1_cents;
    let remaining_basis_cents = business_cost_cents - elected_amount_cents;

    Ok(Section179Result {
        original_cost_cents: cost_cents,
        business_use_bps,
        qualified: true,
        disqualified_reason: None,
        business_cost_cents,
        statutory_cap_cents,
        elected_amount_cents,
        taxable_income_cap_cents: effective_income_cap,
        deductible_year1_cents,
        carryforward_cents,
        remaining_basis_cents,
    })
}
