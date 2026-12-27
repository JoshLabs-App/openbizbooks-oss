//! 用途：按月/季/年与财年结束月计算销售税申报税期起止日及法定截止日。
//! Sales-tax filing calendar: which period a date falls in and when its return is due.
//!
//! Driven by `books.tax_reporting_period` (`monthly` | `quarterly` | `annual` | `auto`).
//! `auto` (unknown) is treated as quarterly and flagged `assumed: true` so the UI can say so.
//! Deadlines follow the CRA GST/HST convention: monthly / quarterly filers are due one month
//! after the period ends; annual filers three months after the fiscal year end, except a sole
//! proprietor with a December year end, who files by June 15.

use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct FilingPeriod {
    pub frequency: &'static str,
    pub assumed: bool,
    pub start: String,
    pub end: String,
    pub due: String,
}

impl FilingPeriod {
    pub fn to_json(&self) -> Value {
        json!({ "frequency": self.frequency, "assumed": self.assumed, "periodStart": self.start, "periodEnd": self.end, "dueDate": self.due })
    }
}

fn ymd(s: &str) -> (i64, u32) {
    let y = s.get(0..4).and_then(|v| v.parse().ok()).unwrap_or(1970);
    let m = s.get(5..7).and_then(|v| v.parse().ok()).unwrap_or(1);
    (y, m)
}

fn dim(y: i64, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 { 29 } else { 28 },
    }
}

/// (year, month) shifted by `delta` months.
fn shift(y: i64, m: u32, delta: i64) -> (i64, u32) {
    let idx = y * 12 + (m as i64 - 1) + delta;
    (idx.div_euclid(12), (idx.rem_euclid(12) + 1) as u32)
}

fn month_end(y: i64, m: u32) -> String { format!("{y:04}-{m:02}-{:02}", dim(y, m)) }

fn normalize(freq: &str) -> (&'static str, bool) {
    match freq {
        "monthly" => ("monthly", false),
        "quarterly" => ("quarterly", false),
        "annual" | "annually" | "yearly" => ("annual", false),
        _ => ("quarterly", true),
    }
}

/// The filing period containing `date`, shifted back `back` periods (0 = current, 1 = previous).
pub fn filing_period(freq: &str, fye_month: u32, legal_form: &str, date: &str, back: i64) -> FilingPeriod {
    let (frequency, assumed) = normalize(freq);
    let (y, m) = ymd(date);
    let fye = if (1..=12).contains(&fye_month) { fye_month } else { 12 };
    let (sy, sm, months) = match frequency {
        "monthly" => { let (a, b) = shift(y, m, -back); (a, b, 1) }
        "annual" => {
            // Fiscal year that contains `date`: starts the month after the FYE.
            let (fy_start_y, fy_start_m) = if m > fye { shift(y, fye, 1) } else { shift(y - 1, fye, 1) };
            let (a, b) = shift(fy_start_y, fy_start_m, -12 * back);
            (a, b, 12)
        }
        _ => {
            let qs = ((m - 1) / 3) * 3 + 1;
            let (a, b) = shift(y, qs, -3 * back);
            (a, b, 3)
        }
    };
    let (ey, em) = shift(sy, sm, months - 1);
    let due = if frequency == "annual" {
        if legal_form == "sole_prop" && em == 12 { format!("{:04}-06-15", ey + 1) } else { let (dy, dm) = shift(ey, em, 3); month_end(dy, dm) }
    } else {
        let (dy, dm) = shift(ey, em, 1);
        month_end(dy, dm)
    };
    FilingPeriod { frequency, assumed, start: format!("{sy:04}-{sm:02}-01"), end: month_end(ey, em), due }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calendar() {
        let q = filing_period("auto", 12, "sole_prop", "2026-11-21", 0);
        assert_eq!((q.frequency, q.assumed, q.start.as_str(), q.end.as_str(), q.due.as_str()), ("quarterly", true, "2026-10-01", "2026-12-31", "2027-01-31"));
        let pq = filing_period("quarterly", 12, "sole_prop", "2026-01-10", 1);
        assert_eq!((pq.start.as_str(), pq.end.as_str(), pq.due.as_str()), ("2025-10-01", "2025-12-31", "2026-01-31"));
        let m = filing_period("monthly", 12, "sole_prop", "2026-03-05", 1);
        assert_eq!((m.start.as_str(), m.end.as_str(), m.due.as_str()), ("2026-02-01", "2026-02-28", "2026-03-31"));
        let a = filing_period("annual", 12, "sole_prop", "2026-05-01", 1);
        assert_eq!((a.start.as_str(), a.end.as_str(), a.due.as_str()), ("2025-01-01", "2025-12-31", "2026-06-15"));
        let c = filing_period("annual", 3, "corporation", "2026-05-01", 0);
        assert_eq!((c.start.as_str(), c.end.as_str(), c.due.as_str()), ("2026-04-01", "2027-03-31", "2027-06-30"));
    }
}
