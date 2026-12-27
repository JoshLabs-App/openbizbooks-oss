//! 用途：整数分金额原语 Cents(i64)、CRA/IRS 四舍五入拆税与 5 列闪电键盘算式求值器。
//! Exact integer-cent money primitives (`Cents`), JS/CRA/IRS-compatible half-up rounding,
//! inclusive/exclusive tax splits, and the 5-column keypad arithmetic evaluator.

use serde::{Deserialize, Serialize};

/// Exact money stored in integer cents (`$12.34` == `Cents(1234)`).
/// Eliminates IEEE-754 floating-point drift across ledger postings, balances, and sync snapshots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Cents(pub i64);

impl Cents {
    pub const ZERO: Self = Self(0);

    #[inline]
    pub fn from_dollars(dollars: f64) -> Self {
        if !dollars.is_finite() {
            return Self::ZERO;
        }
        Self(js_round(dollars * 100.0) as i64)
    }

    #[inline]
    pub fn to_dollars(self) -> f64 {
        (self.0 as f64) / 100.0
    }

    #[inline]
    pub fn to_fixed2(self) -> String {
        let sign = if self.0 < 0 { "-" } else { "" };
        let abs = self.0.unsigned_abs();
        format!("{sign}{}.{:02}", abs / 100, abs % 100)
    }

    #[inline]
    pub fn checked_add(self, rhs: Self) -> Result<Self, String> {
        self.0
            .checked_add(rhs.0)
            .map(Self)
            .ok_or_else(|| "money addition overflow".to_string())
    }

    #[inline]
    pub fn checked_sub(self, rhs: Self) -> Result<Self, String> {
        self.0
            .checked_sub(rhs.0)
            .map(Self)
            .ok_or_else(|| "money subtraction overflow".to_string())
    }

    /// Multiplies `self` by basis points (`10_000` bps == 100%) using JS half-up rounding.
    #[inline]
    pub fn checked_mul_bps(self, bps: i64) -> Result<Self, String> {
        let prod = (self.0 as i128)
            .checked_mul(bps as i128)
            .ok_or_else(|| "money basis-point multiplication overflow".to_string())?;
        let rounded = js_round((prod as f64) / 10_000.0) as i64;
        Ok(Self(rounded))
    }
}

/// JavaScript `Math.round(x)` semantics: nearest integer, ties toward +∞.
/// Required so CRA T4127 and IRS Pub 15-T formulas match frozen golden cases bit-for-bit.
#[inline]
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return 0.0;
    }
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

#[inline]
pub fn round2(n: f64) -> f64 {
    let r = js_round(n * 100.0) / 100.0;
    if r == 0.0 {
        0.0
    } else {
        r
    }
}

#[inline]
pub fn non_neg(n: f64) -> f64 {
    if !n.is_finite() || n <= 0.0 {
        0.0
    } else {
        n
    }
}

#[inline]
pub fn format_fixed2(n: f64) -> String {
    Cents::from_dollars(n).to_fixed2()
}

/// Extract embedded tax from a tax-inclusive gross amount (`gross * rate / (1 + rate)`).
pub fn tax_from_included_cents(gross: Cents, rate: f64) -> Cents {
    if gross.0 <= 0 || !rate.is_finite() || rate <= 0.0 {
        return Cents::ZERO;
    }
    Cents(js_round((gross.0 as f64) * rate / (1.0 + rate)) as i64)
}

/// Compute tax on a pre-tax net amount (`net * rate`).
pub fn tax_from_excluded_cents(net: Cents, rate: f64) -> Cents {
    if net.0 <= 0 || !rate.is_finite() || rate <= 0.0 {
        return Cents::ZERO;
    }
    Cents(js_round((net.0 as f64) * rate) as i64)
}

/// Splits line tax into `(tax_amount_cents, itc_amount_cents)` according to book GST registration & category ITC eligibility.
pub fn stored_line_tax_cents(
    entry_type: &str,
    line_tax: Cents,
    gst_registered: bool,
    itc_eligible: bool,
) -> (Cents, Cents) {
    if line_tax.0 <= 0 {
        return (Cents::ZERO, Cents::ZERO);
    }
    if entry_type == "expense" && gst_registered && itc_eligible {
        (Cents::ZERO, line_tax)
    } else {
        (line_tax, Cents::ZERO)
    }
}

const MAX_KEYPAD_DOLLARS: f64 = 99_999_999.0;

/// Evaluates the 5-column entry keypad arithmetic expression (`+`, `-`, `*`, `/`, parentheses).
/// Returns exact `Cents` if `0 < result <= 99,999,999.00`, otherwise `None`.
pub fn evaluate_keypad_expression(raw: &str) -> Option<Cents> {
    let expr: Vec<char> = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if expr.is_empty() {
        return None;
    }
    if !expr
        .iter()
        .all(|c| matches!(c, '0'..='9' | '.' | '+' | '-' | '*' | '/' | '(' | ')'))
    {
        return None;
    }
    for win in expr.windows(2) {
        let is_op = |ch: char| matches!(ch, '+' | '-' | '*' | '/');
        if is_op(win[0]) && is_op(win[1]) {
            return None;
        }
    }

    let mut parser = ExprParser { s: &expr, pos: 0 };
    let val = parser.parse_expr()?;
    if parser.pos != expr.len() || !val.is_finite() {
        return None;
    }
    let rounded = round2(val);
    if rounded <= 0.0 || rounded > MAX_KEYPAD_DOLLARS {
        return None;
    }
    Some(Cents::from_dollars(rounded))
}

struct ExprParser<'a> {
    s: &'a [char],
    pos: usize,
}

impl<'a> ExprParser<'a> {
    fn parse_expr(&mut self) -> Option<f64> {
        let mut lhs = self.parse_term()?;
        while self.pos < self.s.len() && matches!(self.s[self.pos], '+' | '-') {
            let op = self.s[self.pos];
            self.pos += 1;
            let rhs = self.parse_term()?;
            lhs = if op == '+' { lhs + rhs } else { lhs - rhs };
        }
        Some(lhs)
    }

    fn parse_term(&mut self) -> Option<f64> {
        let mut lhs = self.parse_factor()?;
        while self.pos < self.s.len() && matches!(self.s[self.pos], '*' | '/') {
            let op = self.s[self.pos];
            self.pos += 1;
            let rhs = self.parse_factor()?;
            if op == '/' {
                if rhs == 0.0 {
                    return None;
                }
                lhs /= rhs;
            } else {
                lhs *= rhs;
            }
        }
        Some(lhs)
    }

    fn parse_factor(&mut self) -> Option<f64> {
        if self.pos >= self.s.len() {
            return None;
        }
        if matches!(self.s[self.pos], '-' | '+') {
            let op = self.s[self.pos];
            self.pos += 1;
            let v = self.parse_factor()?;
            return Some(if op == '-' { -v } else { v });
        }
        if self.s[self.pos] == '(' {
            self.pos += 1;
            let inner = self.parse_expr()?;
            if self.pos >= self.s.len() || self.s[self.pos] != ')' {
                return None;
            }
            self.pos += 1;
            return Some(inner);
        }
        let start = self.pos;
        let mut dots = 0usize;
        while self.pos < self.s.len()
            && (self.s[self.pos].is_ascii_digit() || self.s[self.pos] == '.')
        {
            if self.s[self.pos] == '.' {
                dots += 1;
            }
            self.pos += 1;
        }
        let token: String = self.s[start..self.pos].iter().collect();
        if token.is_empty() || dots > 1 || token == "." {
            return None;
        }
        let bytes = token.as_bytes();
        if bytes.len() > 1 && bytes[0] == b'0' && bytes[1].is_ascii_digit() {
            return None;
        }
        let normalized = if token.starts_with('.') {
            format!("0{token}")
        } else if token.ends_with('.') {
            format!("{token}0")
        } else {
            token
        };
        normalized.parse::<f64>().ok()
    }
}
