//! 用途：全球自生长区域税包（obb.regional-taxpack/v1）物理边界校验与胶囊打包。
//! Self-growing regional TaxPack (`obb.regional-taxpack/v1`): declarative sales-tax / VAT /
//! GST rates, filing calendar and expense deductibility for regions outside the built-in
//! CA/US pack. Drafted by AI from official sources, **validated here**, installed as a
//! `taxpack` module only after the owner previews it.
//!
//! Guardrails (red line 1 + payroll boundary):
//! * rates are integer basis points (1900 = 19 %), never floats;
//! * unknown fields are rejected (`deny_unknown_fields`) — an AI cannot smuggle in payroll
//!   withholding or executable rules; statutory payroll stays CA/US-only;
//! * at least one https source is mandatory; non-government domains produce warnings.

use crate::errors::CoreError;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};

pub const SCHEMA: &str = "obb.regional-taxpack/v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalTaxPack {
    pub schema: String,
    pub country: String,
    #[serde(default)]
    pub region: Option<String>,
    pub currency: String,
    pub effective_year: i32,
    #[serde(default)]
    pub sales_taxes: Vec<RegionalSalesTax>,
    #[serde(default)]
    pub registration_threshold_minor: Option<i64>,
    #[serde(default)]
    pub filing: Vec<FilingRule>,
    #[serde(default)]
    pub expense_rules: Vec<ExpenseRule>,
    pub sources: Vec<Source>,
    #[serde(default = "draft")]
    pub status: String,
    #[serde(default)]
    pub notes: String,
}

fn draft() -> String {
    "draft".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalSalesTax {
    pub code: String,
    pub name: String,
    pub rate_bps: i64,
    /// "standard" rates are the book default; "reduced" / "zero" / "exempt" are selectable per entry.
    #[serde(default = "standard")]
    pub applies_to: String,
    /// Whether tax paid on purchases is recoverable (input credit) for registered businesses.
    #[serde(default = "yes")]
    pub recoverable: bool,
}

fn standard() -> String {
    "standard".into()
}
fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FilingRule {
    pub name: String,
    pub frequency: String,
    #[serde(default)]
    pub due_days_after_period: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpenseRule {
    pub category: String,
    pub deductible_percent: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub publisher: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedPack {
    pub pack: RegionalTaxPack,
    pub module_id: String,
    pub standard_rate_bps: i64,
    pub is_official: bool,
    pub warnings: Vec<String>,
    pub sha256: String,
}

const GOV_MARKERS: &[&str] = &[
    ".gov", ".gouv.", ".gob.", ".govt.", ".gv.", ".gc.ca", ".canada.ca", ".admin.ch", ".bund.de",
    ".bzst.de", ".service.gov.uk", ".hmrc.gov.uk", ".ato.gov.au", ".ird.govt.nz", ".europa.eu",
    ".agenziaentrate.", ".impots.gouv.fr", ".belastingdienst.nl", ".skatteverket.se", ".sat.gob.mx",
    ".iras.gov.sg", ".nta.go.jp", ".go.jp", ".go.kr", ".gov.cn", ".chinatax.gov.cn", ".gov.hk", ".revenuquebec.ca",
];

fn is_upper_alpha(s: &str, n: usize) -> bool {
    s.len() == n && s.chars().all(|c| c.is_ascii_uppercase())
}

fn host_of(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let host = rest.split(['/', '?', '#']).next()?.to_ascii_lowercase();
    if host.is_empty() || !host.contains('.') {
        None
    } else {
        Some(host)
    }
}

pub fn module_id_for(pack: &RegionalTaxPack) -> String {
    match &pack.region {
        Some(r) if !r.is_empty() => format!("taxpack-{}-{}-{}", pack.country.to_lowercase(), r.to_lowercase(), pack.effective_year),
        _ => format!("taxpack-{}-{}", pack.country.to_lowercase(), pack.effective_year),
    }
}

/// Parses and validates a regional pack. Hard violations are errors; soft concerns are warnings
/// that the owner sees on the preview card.
pub fn validate_regional_pack(raw: &str) -> Result<ValidatedPack, CoreError> {
    let bad = |m: String| CoreError::with_recovery("TAXPACK_INVALID", m, "Fix the draft (or regenerate it) and validate again; nothing was installed.", None);
    let pack: RegionalTaxPack = serde_json::from_str(raw).map_err(|e| bad(format!("not a valid {SCHEMA} document: {e}")))?;
    if pack.schema != SCHEMA {
        return Err(bad(format!("schema must be '{SCHEMA}'")));
    }
    if !is_upper_alpha(&pack.country, 2) {
        return Err(bad("country must be an ISO 3166-1 alpha-2 code, e.g. DE".into()));
    }
    if matches!(pack.country.as_str(), "CA" | "US") && pack.region.as_deref().unwrap_or("").is_empty() {
        return Err(bad("CA and US are covered by the built-in pack; a regional pack must name a region".into()));
    }
    if !is_upper_alpha(&pack.currency, 3) {
        return Err(bad("currency must be an ISO 4217 code, e.g. EUR".into()));
    }
    if !(2000..=2100).contains(&pack.effective_year) {
        return Err(bad("effectiveYear out of range".into()));
    }
    if !matches!(pack.status.as_str(), "draft" | "verified") {
        return Err(bad("status must be draft or verified".into()));
    }
    let mut warnings = Vec::new();
    let mut codes = std::collections::HashSet::new();
    for t in &pack.sales_taxes {
        if t.code.trim().is_empty() || !codes.insert(t.code.to_ascii_uppercase()) {
            return Err(bad(format!("sales tax code '{}' is empty or duplicated", t.code)));
        }
        if !(0..=5000).contains(&t.rate_bps) {
            return Err(bad(format!("{} rate {} bps is outside 0–50 %", t.code, t.rate_bps)));
        }
        if !matches!(t.applies_to.as_str(), "standard" | "reduced" | "zero" | "exempt") {
            return Err(bad(format!("{} appliesTo must be standard|reduced|zero|exempt", t.code)));
        }
    }
    if pack.sales_taxes.is_empty() {
        warnings.push("No sales tax / VAT listed: the book will record purchases without tax.".into());
    }
    for f in &pack.filing {
        if !matches!(f.frequency.as_str(), "monthly" | "quarterly" | "annual") {
            return Err(bad(format!("filing '{}' frequency must be monthly|quarterly|annual", f.name)));
        }
    }
    for r in &pack.expense_rules {
        if !(0..=100).contains(&r.deductible_percent) {
            return Err(bad(format!("expense rule '{}' deductiblePercent must be 0–100", r.category)));
        }
    }
    if let Some(t) = pack.registration_threshold_minor {
        if t < 0 {
            return Err(bad("registrationThresholdMinor must be >= 0".into()));
        }
    }
    if pack.sources.is_empty() {
        return Err(bad("at least one official source (https URL) is required".into()));
    }
    let mut gov = 0;
    for s in &pack.sources {
        let host = host_of(&s.url).ok_or_else(|| bad(format!("source '{}' must be an https URL", s.url)))?;
        let dotted = format!(".{host}.");
        if GOV_MARKERS.iter().any(|m| dotted.contains(m) || format!(".{host}").ends_with(m.trim_end_matches('.'))) {
            gov += 1;
        }
    }
    if gov == 0 {
        warnings.push("None of the sources is on a recognised government domain; verify the rates with the tax authority before relying on them.".into());
    }
    if pack.status == "draft" {
        warnings.push("AI-drafted pack: rates are applied as drafted; confirm against the cited sources.".into());
    }
    let standard_rate_bps = pack
        .sales_taxes
        .iter()
        .filter(|t| t.applies_to == "standard")
        .map(|t| t.rate_bps)
        .sum();
    Ok(ValidatedPack {
        module_id: module_id_for(&pack),
        standard_rate_bps,
        is_official: false,
        warnings,
        sha256: crate::taxpack::sha256_hex(raw.as_bytes()),
        pack,
    })
}

/// Standard sales-tax rate (bps) from an enabled regional pack matching the book's
/// country/region, if any. Region-specific packs win over country-wide ones.
pub fn regional_standard_rate_bps(conn: &DbConn, book_id: &str, country: &str, region: &str) -> Result<Option<i64>, CoreError> {
    let rows = conn.query_json_rows(
        "SELECT manifest_json FROM module_registry WHERE book_id = ? AND kind = 'taxpack' AND enabled = 1",
        &[book_id.into()],
    )?;
    let mut best: Option<(bool, i64)> = None;
    for r in rows {
        let m: serde_json::Value = serde_json::from_str(r.get("manifest_json").and_then(|v| v.as_str()).unwrap_or("{}")).unwrap_or_default();
        let Some(p) = m.get("regionalPack") else { continue };
        let Ok(pack) = serde_json::from_value::<RegionalTaxPack>(p.clone()) else { continue };
        if pack.country != country {
            continue;
        }
        let specific = match pack.region.as_deref() {
            Some(rg) if !rg.is_empty() => {
                if !rg.eq_ignore_ascii_case(region) {
                    continue;
                }
                true
            }
            _ => false,
        };
        let rate: i64 = pack.sales_taxes.iter().filter(|t| t.applies_to == "standard").map(|t| t.rate_bps).sum();
        if best.map(|(s, _)| specific && !s).unwrap_or(true) {
            best = Some((specific, rate));
        }
    }
    Ok(best.map(|(_, r)| r))
}
