//! 用途：银行与信用卡 CSV 账单导入解析、±2 天防重核对与幂等 AI 提案暂存。

//! Bank & Credit Card CSV Statement Importer and Deterministic Reconciliation Engine.
//!
//! Safety & Accounting Guarantees:
//! 1. Pure-Rust tolerant RFC 4180 CSV parser (no external crate), exact integer `Cents(i64)` parsing.
//! 2. Deterministic +/- 2-day & exact-cent same-direction matching against existing `posted`
//!    transactions so receipt-snapped entries are never double-posted.
//! 3. Intra-file duplicate rows receive deterministic 1-based `occurrence` ordinals and stable
//!    SHA-256 `idempotency_key`s (`book_id + account + date + kind + cents + desc + occurrence`).
//! 4. Unmatched rows only stage Tier 1 `ai_proposals` cards (`post_journal`) with zero `jm_oplog`
//!    or ledger pollution until confirmed in-app by the business owner.

#[path = "bank_import_parse.rs"]
mod parse;
#[path = "bank_import_stage.rs"]
mod stage;

pub use parse::{normalize_csv_date, parse_csv_amount_cents};
pub use stage::{preview_bank_csv_import, stage_bank_csv_import};

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BankCsvImportOptions {
    /// `"bank"` or `"credit_card"`. If omitted, inferred from the target account's `sub_kind`/`kind`.
    pub account_kind: Option<String>,
    /// Sign convention for single-`Amount` credit card CSVs:
    /// `"auto"` (default) | `"positive_is_expense"` | `"negative_is_expense"`.
    pub credit_card_sign: Option<String>,
    /// Fallback expense account code/id when no merchant rule matches (default `"9270"`).
    pub default_expense_account: Option<String>,
    /// Fallback revenue account code/id for income/credit rows (default `"4000"`).
    pub default_income_account: Option<String>,
    /// Whether CSV amounts are tax-inclusive gross (default `true`).
    pub amount_is_gross: Option<bool>,
    /// Optional explicit tax rate override (e.g. `0.13` or `0.0`).
    pub tax_rate: Option<f64>,
    /// Maximum date tolerance in days for matching existing posted transactions (default `2`).
    pub date_tolerance_days: Option<i64>,
    /// Optional source file label stored in `ai_proposals.source_ref`.
    pub source_label: Option<String>,
    /// Optional actor label stored in `ai_proposals.actor` (default `"bank_csv_import"`).
    pub actor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankCsvPreviewRow {
    pub row_number: usize,
    pub occurrence: usize,
    pub idempotency_key: String,
    pub date: String,
    pub description: String,
    pub entry_kind: String,
    pub amount_cents: i64,
    pub color_role: String,
    /// `"new"` | `"matched_existing"`
    pub status: String,
    pub matched_transaction_id: Option<String>,
    pub matched_date_diff_days: Option<i64>,
    pub recommended_account_id: Option<String>,
    pub recommended_account_code: Option<String>,
    pub matched_rule_pattern: Option<String>,
    pub subtotal_cents: i64,
    pub tax_cents: i64,
    pub itc_cents: i64,
    pub total_cents: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankCsvPreview {
    pub book_id: String,
    pub account_id: String,
    pub account_code: String,
    pub account_kind: String,
    pub detected_format: String,
    pub currency: String,
    pub tax_registered: bool,
    pub default_tax_rate: f64,
    pub total_rows: usize,
    pub new_count: usize,
    pub matched_existing_count: usize,
    pub rows: Vec<BankCsvPreviewRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankCsvStageItem {
    pub row_number: usize,
    pub occurrence: usize,
    pub idempotency_key: String,
    pub date: String,
    pub description: String,
    pub entry_kind: String,
    pub amount_cents: i64,
    /// `"staged"` | `"deduplicated"` | `"dry_run"` | `"skipped_matched"`
    pub outcome: String,
    pub matched_transaction_id: Option<String>,
    pub proposal_id: Option<String>,
    pub deduplicated: bool,
    pub diff: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankCsvStageResult {
    pub book_id: String,
    pub account_id: String,
    pub account_code: String,
    pub account_kind: String,
    pub detected_format: String,
    pub dry_run: bool,
    pub total_rows: usize,
    pub staged_count: usize,
    pub deduplicated_count: usize,
    pub skipped_matched_count: usize,
    pub items: Vec<BankCsvStageItem>,
}

#[derive(Debug, Clone)]
pub(super) struct ParsedBankRow {
    pub(super) row_number: usize,
    pub(super) date: String,
    pub(super) date_days: i64,
    pub(super) description: String,
    pub(super) entry_kind: String,
    pub(super) amount_cents: i64,
}

/// Parses CSV text per RFC 4180 with tolerant handling of CRLF/LF, UTF-8 BOM,
/// quoted commas, escaped quotes (`""`), and blank trailing lines.
pub fn parse_csv_records(raw: &str) -> Vec<Vec<String>> {
    let input = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut at_field_start = true;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(ch);
            }
            continue;
        }

        match ch {
            '"' if at_field_start => {
                in_quotes = true;
                at_field_start = false;
            }
            ',' => {
                current_row.push(std::mem::take(&mut field));
                at_field_start = true;
            }
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                current_row.push(std::mem::take(&mut field));
                if current_row.iter().any(|c| !c.trim().is_empty()) {
                    rows.push(std::mem::take(&mut current_row));
                } else {
                    current_row.clear();
                }
                at_field_start = true;
            }
            '\n' => {
                current_row.push(std::mem::take(&mut field));
                if current_row.iter().any(|c| !c.trim().is_empty()) {
                    rows.push(std::mem::take(&mut current_row));
                } else {
                    current_row.clear();
                }
                at_field_start = true;
            }
            c if at_field_start && (c == ' ' || c == '\t') => {
                // Tolerate whitespace before an opening quote or value
                if chars.peek() != Some(&'"') {
                    field.push(c);
                    at_field_start = false;
                }
            }
            c => {
                field.push(c);
                at_field_start = false;
            }
        }
    }

    if !field.is_empty() || !current_row.is_empty() {
        current_row.push(field);
        if current_row.iter().any(|c| !c.trim().is_empty()) {
            rows.push(current_row);
        }
    }

    rows
}
