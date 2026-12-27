//! 用途：脏表格与多行粘贴的分隔符探测、启发式表头推断与自由格式行解析器。

use super::ColumnMappingSpec;
use crate::bank_import::{normalize_csv_date, parse_csv_amount_cents};
use crate::taxpack::sha256_hex;
use crate::tools::common::parse_ymd;

pub(super) fn split_delimited_line(line: &str, delim: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cur.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                cur.push(ch);
            }
        } else if ch == '"' && cur.trim().is_empty() {
            cur.clear();
            in_quotes = true;
        } else if ch == delim {
            out.push(cur.trim().to_string());
            cur.clear();
        } else {
            cur.push(ch);
        }
    }
    out.push(cur.trim().to_string());
    out
}

pub(super) fn split_two_plus_spaces(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut spaces = 0usize;
    for ch in line.trim().chars() {
        if ch == ' ' {
            spaces += 1;
        } else {
            if spaces >= 2 && !cur.is_empty() {
                out.push(cur.trim().to_string());
                cur.clear();
            } else if spaces == 1 && !cur.is_empty() {
                cur.push(' ');
            }
            spaces = 0;
            cur.push(ch);
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur.trim().to_string());
    }
    out
}

pub(super) fn parse_flexible_date(raw: &str, default_year: i32) -> Option<String> {
    let s = raw.trim();
    if let Ok(d) = normalize_csv_date(s) {
        return Some(d);
    }
    let sep = if s.contains('/') { '/' } else if s.contains('-') { '-' } else { return None };
    let parts: Vec<&str> = s.split(sep).collect();
    if parts.len() == 2 && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit())) {
        let cand = format!("{default_year:04}-{:0>2}-{:0>2}", parts[0], parts[1]);
        if parse_ymd(&cand).is_some() {
            return Some(cand);
        }
    }
    None
}

pub(super) fn direction_from_token(raw: &str) -> Option<&'static str> {
    let l = raw.trim().to_ascii_lowercase();
    if matches!(l.as_str(), "支出" | "借" | "借方" | "消费" | "扣款" | "付款" | "expense" | "debit" | "out" | "dr") {
        Some("expense")
    } else if matches!(l.as_str(), "收入" | "贷" | "贷方" | "进账" | "收款" | "退款" | "income" | "credit" | "in" | "cr") {
        Some("income")
    } else {
        None
    }
}

pub(super) fn has_explicit_plus(raw: &str) -> bool {
    raw.trim().starts_with('+')
}

fn is_fee_keyword(raw: &str) -> Option<Option<i64>> {
    let clean = raw.trim().trim_end_matches([':', '：', '=']);
    let lower = clean.to_ascii_lowercase();
    for kw in ["手续费", "服务费", "佣金", "fee", "commission"] {
        if lower == kw {
            return Some(None);
        }
        if let Some(rest) = lower.strip_prefix(kw) {
            let val_str = rest.trim_start_matches([':', '：', '=', ' ']);
            if let Ok(Some(c)) = parse_csv_amount_cents(val_str) {
                return Some(Some(c.0.abs()));
            }
        }
    }
    None
}

fn looks_like_money_token(tok: &str) -> bool {
    let t = tok.trim();
    if t.is_empty() {
        return false;
    }
    let has_marker = t.starts_with(['+', '-', '$', '¥', '€', '£', '(']) || t.contains('.');
    has_marker && parse_csv_amount_cents(t).ok().flatten().is_some()
}

pub(super) fn detect_delimiter(lines: &[&str], explicit: Option<&str>) -> String {
    if let Some(d) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return match d.to_ascii_lowercase().as_str() {
            "tab" | "\\t" => "\t".to_string(),
            "whitespace" | "space" | "spaces" => "whitespace".to_string(),
            _ => d.to_string(),
        };
    }
    for cand in ['\t', '|', ';', ','] {
        let counts: Vec<usize> = lines.iter().take(8).map(|l| split_delimited_line(l, cand).len()).collect();
        if counts.iter().all(|&c| c >= 2) {
            let min_c = *counts.iter().min().unwrap_or(&0);
            let max_c = *counts.iter().max().unwrap_or(&0);
            if max_c - min_c <= 1 {
                return cand.to_string();
            }
        }
    }
    let sp_counts: Vec<usize> = lines.iter().take(8).map(|l| split_two_plus_spaces(l).len()).collect();
    if sp_counts.len() >= 2 && sp_counts.iter().all(|&c| c >= 3) {
        let min_c = *sp_counts.iter().min().unwrap_or(&0);
        let max_c = *sp_counts.iter().max().unwrap_or(&0);
        if min_c == max_c {
            return "spaces2".to_string();
        }
    }
    "whitespace".to_string()
}

pub(super) fn split_grid(lines: &[&str], delim: &str) -> Vec<Vec<String>> {
    match delim {
        "spaces2" | "whitespace" => lines.iter().map(|l| split_two_plus_spaces(l)).collect(),
        d => {
            let ch = d.chars().next().unwrap_or(',');
            lines.iter().map(|l| split_delimited_line(l, ch)).collect()
        }
    }
}

pub(super) fn is_header_row(row: &[String], default_year: i32) -> bool {
    if row.is_empty() || row.iter().any(|c| parse_flexible_date(c, default_year).is_some()) {
        return false;
    }
    let joined = row.join(" ").to_ascii_lowercase();
    const KEYWORDS: &[&str] = &[
        "日期", "时间", "实收", "收入", "金额", "支出", "借方", "贷方", "手续费", "服务费",
        "佣金", "摘要", "商户", "备注", "商品", "方向", "类型", "date", "time", "amount",
        "total", "net", "debit", "credit", "fee", "commission", "description", "memo",
        "merchant", "type", "dir",
    ];
    KEYWORDS.iter().any(|k| joined.contains(k))
        || row.iter().all(|c| parse_csv_amount_cents(c).ok().flatten().is_none())
}

pub(super) fn compute_fingerprint(delim: &str, has_header: bool, headers: &[String], col_count: usize) -> String {
    let raw = if has_header {
        let norm: Vec<String> = headers.iter().map(|h| h.trim().to_ascii_lowercase()).collect();
        format!("hdr:{delim}:{}", norm.join("|"))
    } else {
        format!("nohdr:{delim}:{col_count}")
    };
    sha256_hex(raw.as_bytes())[..16].to_string()
}

pub(super) fn infer_mapping(
    delim: &str,
    has_header: bool,
    headers: &[String],
    data_rows: &[Vec<String>],
    default_year: i32,
) -> (ColumnMappingSpec, bool, i64) {
    let mut spec = ColumnMappingSpec {
        delimiter: Some(delim.to_string()),
        has_header,
        default_year: Some(default_year),
        ..Default::default()
    };
    let mut date_found = false;

    if has_header {
        for (i, h) in headers.iter().enumerate() {
            let hl = h.trim().to_ascii_lowercase();
            if !date_found && ["日期", "时间", "date", "time"].iter().any(|k| hl.contains(k)) {
                spec.date_col = i;
                date_found = true;
            } else if spec.fee_col.is_none() && ["手续费", "服务费", "佣金", "fee", "commission"].iter().any(|k| hl.contains(k)) {
                spec.fee_col = Some(i);
            } else if spec.debit_col.is_none() && ["支出", "借方", "debit", "outflow", "withdrawal"].iter().any(|k| hl.contains(k)) {
                spec.debit_col = Some(i);
            } else if spec.credit_col.is_none() && ["贷方", "credit", "inflow", "deposit"].iter().any(|k| hl.contains(k)) {
                spec.credit_col = Some(i);
            } else if spec.amount_col.is_none() && ["实收", "收入", "金额", "amount", "total", "net"].iter().any(|k| hl.contains(k)) {
                spec.amount_col = Some(i);
            } else if spec.direction_col.is_none() && ["方向", "类型", "type", "dir", "收支"].iter().any(|k| hl.contains(k)) {
                spec.direction_col = Some(i);
            } else if spec.desc_col.is_none() && ["摘要", "商户", "备注", "商品", "description", "memo", "merchant", "payee"].iter().any(|k| hl.contains(k)) {
                spec.desc_col = Some(i);
            }
        }
    }

    let max_cols = data_rows.iter().map(|r| r.len()).max().unwrap_or(headers.len());
    let sample_n = data_rows.len().min(10);
    if sample_n > 0 && (!date_found || (spec.amount_col.is_none() && spec.debit_col.is_none())) {
        let mut money_cols = Vec::new();
        let mut text_scores: Vec<(usize, usize)> = Vec::new();
        for c in 0..max_cols {
            let (mut dates, mut moneys, mut dirs, mut text_len) = (0usize, 0usize, 0usize, 0usize);
            for r in data_rows.iter().take(sample_n) {
                let cell = r.get(c).map(String::as_str).unwrap_or("").trim();
                if parse_flexible_date(cell, default_year).is_some() {
                    dates += 1;
                } else if parse_csv_amount_cents(cell).ok().flatten().is_some() {
                    moneys += 1;
                } else if direction_from_token(cell).is_some() {
                    dirs += 1;
                } else if !cell.is_empty() {
                    text_len += cell.chars().count();
                }
            }
            let thresh = (sample_n * 6).div_ceil(10).max(1);
            if !date_found && dates >= thresh {
                spec.date_col = c;
                date_found = true;
            } else if moneys >= thresh && Some(c) != spec.fee_col {
                money_cols.push(c);
            } else if spec.direction_col.is_none() && dirs >= thresh {
                spec.direction_col = Some(c);
            } else if text_len > 0 {
                text_scores.push((c, text_len));
            }
        }
        if spec.amount_col.is_none() && spec.debit_col.is_none() && !money_cols.is_empty() {
            spec.amount_col = Some(money_cols[0]);
        }
        if spec.desc_col.is_none() {
            text_scores.sort_by(|a, b| b.1.cmp(&a.1));
            spec.desc_col = text_scores.first().map(|x| x.0);
        }
    }

    let has_amt = spec.amount_col.is_some() || (spec.debit_col.is_some() && spec.credit_col.is_some());
    let confident = date_found && has_amt;
    (spec, !confident, if confident { 9000 } else { 4500 })
}

#[allow(clippy::type_complexity)]
pub(super) fn parse_freeform_line(line: &str, default_year: i32, invert_sign: bool) -> Option<(String, String, String, i64, i64)> {
    let mut date: Option<String> = None;
    let mut gross_signed: Option<(i64, bool)> = None;
    let mut fee_cents = 0i64;
    let mut dir_hint: Option<&'static str> = None;
    let mut desc_parts: Vec<String> = Vec::new();
    let mut expect_fee = false;

    for tok in line.split_whitespace() {
        if expect_fee {
            expect_fee = false;
            if let Ok(Some(c)) = parse_csv_amount_cents(tok) {
                fee_cents += c.0.abs();
                continue;
            }
        }
        if date.is_none() {
            if let Some(d) = parse_flexible_date(tok, default_year) {
                date = Some(d);
                continue;
            }
        }
        if let Some(maybe_fee) = is_fee_keyword(tok) {
            match maybe_fee {
                Some(fc) => fee_cents += fc,
                None => expect_fee = true,
            }
            continue;
        }
        if dir_hint.is_none() {
            if let Some(dir) = direction_from_token(tok) {
                dir_hint = Some(dir);
                continue;
            }
        }
        if gross_signed.is_none() && looks_like_money_token(tok) {
            if let Ok(Some(c)) = parse_csv_amount_cents(tok) {
                gross_signed = Some((c.0, has_explicit_plus(tok)));
                continue;
            }
        }
        desc_parts.push(tok.to_string());
    }

    let date = date?;
    let (raw_amt, explicit_plus) = gross_signed?;
    if raw_amt == 0 {
        return None;
    }
    let mut is_income = match dir_hint {
        Some("income") => true,
        Some("expense") => false,
        None => raw_amt > 0 && explicit_plus,
        _ => false,
    };
    if dir_hint.is_none() && invert_sign {
        is_income = !is_income;
    }
    let desc = if desc_parts.is_empty() { "导入记录".to_string() } else { desc_parts.join(" ") };
    Some((date, desc, if is_income { "income" } else { "expense" }.to_string(), raw_amt.abs(), fee_cents))
}
