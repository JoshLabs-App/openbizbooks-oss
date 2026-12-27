//! 用途：银行与信用卡 CSV 日期规范化、整数分金额解析、表头识别及借贷方向判定。

use super::{parse_csv_records, ParsedBankRow};
use crate::errors::CoreError;
use crate::money::Cents;
use crate::tools::common::{days_from_civil, days_in_month, parse_ymd};

/// Normalizes `YYYY-MM-DD`, `YYYY/MM/DD`, `MM/DD/YYYY`, or `MM-DD-YYYY` into `YYYY-MM-DD`.
pub fn normalize_csv_date(raw: &str) -> Result<String, CoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::invalid_input("CSV date is empty"));
    }
    let date_part = trimmed
        .split(['T', ' '])
        .next()
        .unwrap_or(trimmed)
        .trim();

    let sep = if date_part.contains('-') {
        '-'
    } else if date_part.contains('/') {
        '/'
    } else {
        return Err(CoreError::invalid_input(format!(
            "unsupported CSV date format '{trimmed}'"
        )));
    };

    let parts: Vec<&str> = date_part.split(sep).collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_digit())) {
        return Err(CoreError::invalid_input(format!(
            "invalid CSV date '{trimmed}'"
        )));
    }

    let (year, month, day) = if parts[0].len() == 4 {
        // YYYY-MM-DD or YYYY/MM/DD
        let y: i64 = parts[0]
            .parse()
            .map_err(|_| CoreError::invalid_input(format!("invalid year in '{trimmed}'")))?;
        let m: u32 = parts[1]
            .parse()
            .map_err(|_| CoreError::invalid_input(format!("invalid month in '{trimmed}'")))?;
        let d: u32 = parts[2]
            .parse()
            .map_err(|_| CoreError::invalid_input(format!("invalid day in '{trimmed}'")))?;
        (y, m, d)
    } else if parts[2].len() == 4 {
        // MM/DD/YYYY or MM-DD-YYYY
        let m: u32 = parts[0]
            .parse()
            .map_err(|_| CoreError::invalid_input(format!("invalid month in '{trimmed}'")))?;
        let d: u32 = parts[1]
            .parse()
            .map_err(|_| CoreError::invalid_input(format!("invalid day in '{trimmed}'")))?;
        let y: i64 = parts[2]
            .parse()
            .map_err(|_| CoreError::invalid_input(format!("invalid year in '{trimmed}'")))?;
        (y, m, d)
    } else {
        return Err(CoreError::invalid_input(format!(
            "unsupported CSV date format '{trimmed}'; expected YYYY-MM-DD, YYYY/MM/DD, or MM/DD/YYYY"
        )));
    };

    if !(1900..=2100).contains(&year) || !(1..=12).contains(&month) || day == 0 || day > days_in_month(year, month) {
        return Err(CoreError::invalid_input(format!(
            "calendar date out of range: '{trimmed}'"
        )));
    }

    Ok(format!("{year:04}-{month:02}-{day:02}"))
}

/// Parses currency strings (`$1,234.56`, `-45.20`, `(45.20)`, `CA$9.99`) into exact `Cents(i64)` without floats.
pub fn parse_csv_amount_cents(raw: &str) -> Result<Option<Cents>, CoreError> {
    let mut s = raw.trim();
    if s.is_empty() {
        return Ok(None);
    }

    let mut negative = false;
    if s.starts_with('(') && s.ends_with(')') && s.len() >= 2 {
        negative = true;
        s = s[1..s.len() - 1].trim();
    }

    if let Some(rest) = s.strip_suffix('-') {
        negative = !negative;
        s = rest.trim();
    }

    let mut cleaned = String::with_capacity(s.len());
    let mut idx = 0usize;
    let bytes = s.as_bytes();
    while idx < bytes.len() {
        let rest = &s[idx..];
        if rest.starts_with("CA$") || rest.starts_with("US$") || rest.starts_with("CAD") || rest.starts_with("USD") {
            idx += 3;
            continue;
        }
        let ch = rest.chars().next().unwrap();
        idx += ch.len_utf8();
        match ch {
            '$' | ',' | ' ' | '\t' => {}
            '+' => {}
            '-' => negative = !negative,
            c if c.is_ascii_digit() || c == '.' => cleaned.push(c),
            _ => {
                return Err(CoreError::invalid_input(format!(
                    "invalid monetary amount '{raw}'"
                )));
            }
        }
    }

    if cleaned.is_empty() || cleaned == "." {
        return Ok(None);
    }

    let mut parts = cleaned.split('.');
    let int_part = parts.next().unwrap_or("");
    let frac_part = parts.next();
    if parts.next().is_some() {
        return Err(CoreError::invalid_input(format!(
            "invalid monetary amount '{raw}'"
        )));
    }

    let int_val: i64 = if int_part.is_empty() {
        0
    } else {
        int_part
            .parse()
            .map_err(|_| CoreError::invalid_input(format!("amount overflow '{raw}'")))?
    };

    let frac_val: i64 = match frac_part {
        None | Some("") => 0,
        Some(f) if f.len() == 1 => {
            f.parse::<i64>().unwrap_or(0) * 10
        }
        Some(f) if f.len() == 2 => f
            .parse::<i64>()
            .map_err(|_| CoreError::invalid_input(format!("invalid cents in '{raw}'")))?,
        Some(f) => {
            let base: i64 = f[..2]
                .parse()
                .map_err(|_| CoreError::invalid_input(format!("invalid cents in '{raw}'")))?;
            let round_digit = f.as_bytes()[2];
            if round_digit >= b'5' {
                base + 1
            } else {
                base
            }
        }
    };

    let abs_cents = int_val
        .checked_mul(100)
        .and_then(|v| v.checked_add(frac_val))
        .ok_or_else(|| CoreError::invalid_input(format!("amount overflow '{raw}'")))?;

    let signed = if negative {
        abs_cents
            .checked_neg()
            .ok_or_else(|| CoreError::invalid_input(format!("amount overflow '{raw}'")))?
    } else {
        abs_cents
    };
    Ok(Some(Cents(signed)))
}

struct HeaderColumns {
    format_name: String,
    date_idx: usize,
    desc_idx: usize,
    desc2_idx: Option<usize>,
    debit_idx: Option<usize>,
    credit_idx: Option<usize>,
    amount_cols: Vec<usize>,
    type_idx: Option<usize>,
    has_post_date_header: bool,
}

fn normalize_header_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.trim().chars() {
        let lc = ch.to_ascii_lowercase();
        if lc.is_ascii_alphanumeric() || lc == '$' {
            out.push(lc);
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

fn find_header_index(norm_headers: &[String], candidates: &[&str]) -> Option<usize> {
    for cand in candidates {
        if let Some(idx) = norm_headers.iter().position(|h| h == cand) {
            return Some(idx);
        }
    }
    None
}

fn detect_header_columns(row0: &[String]) -> Result<HeaderColumns, CoreError> {
    let norm: Vec<String> = row0.iter().map(|h| normalize_header_name(h)).collect();

    let date_idx = find_header_index(
        &norm,
        &[
            "transaction date",
            "trans date",
            "txn date",
            "date",
            "posting date",
            "posted date",
            "post date",
        ],
    )
    .ok_or_else(|| {
        CoreError::invalid_input(
            "unable to detect Date column in CSV header (expected Date, Transaction Date, or Posted Date)",
        )
    })?;

    let desc_idx = find_header_index(
        &norm,
        &[
            "description",
            "description 1",
            "merchant",
            "merchant name",
            "payee",
            "name",
            "narrative",
            "memo",
            "details",
        ],
    )
    .ok_or_else(|| {
        CoreError::invalid_input(
            "unable to detect Description/Merchant column in CSV header",
        )
    })?;

    let desc2_idx = find_header_index(&norm, &["description 2"])
        .or_else(|| find_header_index(&norm, &["memo"]).filter(|&i| i != desc_idx));

    let debit_idx = find_header_index(
        &norm,
        &[
            "debit",
            "debits",
            "withdrawal",
            "withdrawals",
            "debit amount",
            "outflow",
            "charge",
            "charges",
            "money out",
        ],
    );
    let credit_idx = find_header_index(
        &norm,
        &[
            "credit",
            "credits",
            "deposit",
            "deposits",
            "credit amount",
            "inflow",
            "payment",
            "payments",
            "money in",
        ],
    );

    let mut amount_cols = Vec::new();
    for (idx, h) in norm.iter().enumerate() {
        if matches!(
            h.as_str(),
            "amount"
                | "transaction amount"
                | "amount cad"
                | "amount usd"
                | "cad$"
                | "usd$"
                | "cad"
                | "usd"
                | "total"
                | "amt"
        ) {
            amount_cols.push(idx);
        }
    }

    if debit_idx.is_none() && credit_idx.is_none() && amount_cols.is_empty() {
        return Err(CoreError::invalid_input(
            "unable to detect Amount or Debit/Credit columns in CSV header",
        ));
    }

    let type_idx = find_header_index(&norm, &["type", "transaction type", "tx type"])
        .or_else(|| find_header_index(&norm, &["details"]).filter(|&i| i != desc_idx));

    let has_post_date_header = norm
        .iter()
        .any(|h| matches!(h.as_str(), "post date" | "posting date" | "posted date"));

    let format_name = if debit_idx.is_some() || credit_idx.is_some() {
        "headered_debit_credit".to_string()
    } else if norm.iter().any(|h| h == "cad$" || h == "description 1") {
        "rbc_headered_amount".to_string()
    } else if has_post_date_header && type_idx.is_some() {
        "chase_headered_amount".to_string()
    } else {
        "headered_amount".to_string()
    };

    Ok(HeaderColumns {
        format_name,
        date_idx,
        desc_idx,
        desc2_idx,
        debit_idx,
        credit_idx,
        amount_cols,
        type_idx,
        has_post_date_header,
    })
}

fn collapse_description(parts: &[&str]) -> String {
    parts
        .iter()
        .flat_map(|p| p.split_whitespace())
        .collect::<Vec<_>>()
        .join(" ")
}

struct PendingAmountRow {
    row_number: usize,
    date: String,
    date_days: i64,
    description: String,
    signed_cents: i64,
    raw_type: String,
}

pub(super) fn parse_bank_csv_rows(
    csv_text: &str,
    account_kind: &str,
    cc_sign: &str,
) -> Result<(String, Vec<ParsedBankRow>), CoreError> {
    let records = parse_csv_records(csv_text);
    if records.is_empty() {
        return Err(CoreError::invalid_input("CSV contains no rows"));
    }

    let first = &records[0];
    let looks_headerless_4_or_5 = (first.len() == 4 || first.len() == 5)
        && normalize_csv_date(&first[0]).is_ok()
        && (parse_csv_amount_cents(&first[2]).is_ok() || parse_csv_amount_cents(&first[3]).is_ok());
    let looks_headerless_3 = first.len() == 3
        && normalize_csv_date(&first[0]).is_ok()
        && parse_csv_amount_cents(&first[2]).is_ok();

    if looks_headerless_4_or_5 {
        let fmt = if first.len() == 5 {
            "td_rbc_headerless_5col".to_string()
        } else {
            "td_rbc_headerless_4col".to_string()
        };
        let mut out = Vec::with_capacity(records.len());
        for (i, rec) in records.iter().enumerate() {
            let row_number = i + 1;
            if rec.len() < 4 {
                return Err(CoreError::invalid_input(format!(
                    "CSV row {row_number} has {} columns; expected at least 4",
                    rec.len()
                )));
            }
            let date = normalize_csv_date(&rec[0])?;
            let (y, m, d) = parse_ymd(&date).unwrap();
            let desc = collapse_description(&[&rec[1]]);
            let debit = parse_csv_amount_cents(&rec[2])?;
            let credit = parse_csv_amount_cents(&rec[3])?;
            if let Some((entry_kind, amount_cents)) = resolve_debit_credit_pair(row_number, debit, credit)? {
                out.push(ParsedBankRow {
                    row_number,
                    date,
                    date_days: days_from_civil(y, m, d),
                    description: desc,
                    entry_kind,
                    amount_cents,
                });
            }
        }
        return Ok((fmt, out));
    }

    let (cols, data_start) = if looks_headerless_3 {
        (
            HeaderColumns {
                format_name: "headerless_3col_amount".to_string(),
                date_idx: 0,
                desc_idx: 1,
                desc2_idx: None,
                debit_idx: None,
                credit_idx: None,
                amount_cols: vec![2],
                type_idx: None,
                has_post_date_header: false,
            },
            0usize,
        )
    } else {
        (detect_header_columns(first)?, 1usize)
    };

    if cols.debit_idx.is_some() || cols.credit_idx.is_some() {
        let mut out = Vec::with_capacity(records.len().saturating_sub(data_start));
        for (offset, rec) in records[data_start..].iter().enumerate() {
            let row_number = offset + 1;
            let raw_date = rec.get(cols.date_idx).map(String::as_str).unwrap_or("");
            if raw_date.trim().is_empty() {
                continue;
            }
            let date = normalize_csv_date(raw_date)?;
            let (y, m, d) = parse_ymd(&date).unwrap();
            let d1 = rec.get(cols.desc_idx).map(String::as_str).unwrap_or("");
            let d2 = cols
                .desc2_idx
                .and_then(|idx| rec.get(idx))
                .map(String::as_str)
                .unwrap_or("");
            let desc = collapse_description(&[d1, d2]);
            let debit = cols
                .debit_idx
                .and_then(|idx| rec.get(idx))
                .map(String::as_str)
                .map(parse_csv_amount_cents)
                .transpose()?
                .flatten();
            let credit = cols
                .credit_idx
                .and_then(|idx| rec.get(idx))
                .map(String::as_str)
                .map(parse_csv_amount_cents)
                .transpose()?
                .flatten();
            if let Some((entry_kind, amount_cents)) = resolve_debit_credit_pair(row_number, debit, credit)? {
                out.push(ParsedBankRow {
                    row_number,
                    date,
                    date_days: days_from_civil(y, m, d),
                    description: desc,
                    entry_kind,
                    amount_cents,
                });
            }
        }
        return Ok((cols.format_name, out));
    }

    let mut pending = Vec::with_capacity(records.len().saturating_sub(data_start));
    for (offset, rec) in records[data_start..].iter().enumerate() {
        let row_number = offset + 1;
        let raw_date = rec.get(cols.date_idx).map(String::as_str).unwrap_or("");
        if raw_date.trim().is_empty() {
            continue;
        }
        let date = normalize_csv_date(raw_date)?;
        let (y, m, d) = parse_ymd(&date).unwrap();
        let d1 = rec.get(cols.desc_idx).map(String::as_str).unwrap_or("");
        let d2 = cols
            .desc2_idx
            .and_then(|idx| rec.get(idx))
            .map(String::as_str)
            .unwrap_or("");
        let desc = collapse_description(&[d1, d2]);
        let raw_type = cols
            .type_idx
            .and_then(|idx| rec.get(idx))
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();

        let mut picked: Option<Cents> = None;
        for &col_idx in &cols.amount_cols {
            if let Some(cell) = rec.get(col_idx) {
                if let Some(c) = parse_csv_amount_cents(cell)? {
                    picked = Some(c);
                    break;
                }
            }
        }
        let Some(amt) = picked else {
            continue;
        };
        if amt.0 == 0 {
            continue;
        }
        pending.push(PendingAmountRow {
            row_number,
            date,
            date_days: days_from_civil(y, m, d),
            description: desc,
            signed_cents: amt.0,
            raw_type,
        });
    }

    let cc_positive_is_expense = if account_kind == "credit_card" {
        determine_cc_positive_is_expense(cc_sign, cols.has_post_date_header, &pending)
    } else {
        false
    };

    let out = pending
        .into_iter()
        .map(|p| {
            let entry_kind = if account_kind == "credit_card" {
                let is_expense = if cc_positive_is_expense {
                    p.signed_cents > 0
                } else {
                    p.signed_cents < 0
                };
                if is_expense {
                    "expense".to_string()
                } else {
                    "income".to_string()
                }
            } else if p.signed_cents < 0 {
                "expense".to_string()
            } else {
                "income".to_string()
            };
            ParsedBankRow {
                row_number: p.row_number,
                date: p.date,
                date_days: p.date_days,
                description: p.description,
                entry_kind,
                amount_cents: p.signed_cents.abs(),
            }
        })
        .collect();

    Ok((cols.format_name, out))
}

fn resolve_debit_credit_pair(
    row_number: usize,
    debit: Option<Cents>,
    credit: Option<Cents>,
) -> Result<Option<(String, i64)>, CoreError> {
    let d = debit.map(|c| c.0.abs()).unwrap_or(0);
    let c = credit.map(|c| c.0.abs()).unwrap_or(0);
    match (d > 0, c > 0) {
        (true, true) => Err(CoreError::invalid_input(format!(
            "CSV row {row_number} has both Debit and Credit populated"
        ))),
        (true, false) => Ok(Some(("expense".to_string(), d))),
        (false, true) => Ok(Some(("income".to_string(), c))),
        (false, false) => Ok(None),
    }
}

fn determine_cc_positive_is_expense(
    cc_sign: &str,
    has_post_date_header: bool,
    rows: &[PendingAmountRow],
) -> bool {
    match cc_sign {
        "positive_is_expense" => return true,
        "negative_is_expense" => return false,
        _ => {}
    }

    // 1. Explicit transaction type column (e.g. Chase "Sale" vs "Payment"/"Return")
    for r in rows {
        if matches!(
            r.raw_type.as_str(),
            "sale" | "purchase" | "debit" | "fee" | "charge"
        ) {
            return r.signed_cents > 0;
        }
        if matches!(
            r.raw_type.as_str(),
            "payment" | "return" | "refund" | "credit"
        ) {
            return r.signed_cents < 0;
        }
    }

    // 2. Payment/thank-you keywords in description reliably identify the non-expense side
    for r in rows {
        let up = r.description.to_ascii_uppercase();
        if up.contains("PAYMENT THANK YOU")
            || up.contains("PAYMENT RECEIVED")
            || up.contains("ONLINE PAYMENT")
            || up.contains("AUTOPAY")
            || up.contains("PAIEMENT")
        {
            return r.signed_cents < 0;
        }
    }

    // 3. Majority sign across rows (credit card statements consist mostly of charges)
    let pos = rows.iter().filter(|r| r.signed_cents > 0).count();
    let neg = rows.iter().filter(|r| r.signed_cents < 0).count();
    if neg > pos {
        return false;
    }
    if pos > neg {
        return true;
    }

    // 4. Tie-breaker: Chase exports include Post Date; Amex exports default to positive charges
    !has_post_date_header
}
