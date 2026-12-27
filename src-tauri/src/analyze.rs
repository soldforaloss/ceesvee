//! Shared cell-value coercion and per-column type detection.
//!
//! Every "is this a number / date / bool?" decision in CEESVEE funnels through
//! this module so sorting, selection statistics, column summaries and filtering
//! all agree on what each type means. The numeric rule mirrors [`crate::sort`]
//! exactly: only a genuinely *finite* f64 counts (literal "nan"/"inf" parse as
//! f64 but are treated as text), which preserves a strict-weak ordering.

use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime};

/// Parse a (possibly untrimmed) cell as a finite number. The single source of
/// truth for "is numeric" across the app.
pub fn as_number(cell: &str) -> Option<f64> {
    cell.trim().parse::<f64>().ok().filter(|n| n.is_finite())
}

/// Include one finite value in a running mean. `count` includes this value.
pub fn update_mean(mean: f64, n: f64, count: usize) -> f64 {
    if count == 1 {
        return n;
    }
    let delta = n - mean;
    if delta.is_finite() {
        mean + delta / count as f64
    } else {
        // Opposite signs can overflow even the difference.
        let weight = 1.0 / count as f64;
        mean * (1.0 - weight) + n * weight
    }
}

/// Interpolate finite endpoints without overflowing their difference.
pub fn interpolate(lo: f64, hi: f64, t: f64) -> f64 {
    let delta = hi - lo;
    if delta.is_finite() {
        lo + delta * t
    } else {
        lo * (1.0 - t) + hi * t
    }
}

/// Whether a cell reads as a boolean. Excludes "0"/"1" on purpose so numeric
/// flag columns stay numeric instead of being mistaken for booleans.
pub fn is_bool(cell: &str) -> bool {
    let s = cell.trim();
    match s.len() {
        1 => matches!(
            s.as_bytes()[0].to_ascii_lowercase(),
            b'y' | b'n' | b't' | b'f'
        ),
        2 => s.eq_ignore_ascii_case("no"),
        3 => s.eq_ignore_ascii_case("yes"),
        4 => s.eq_ignore_ascii_case("true"),
        5 => s.eq_ignore_ascii_case("false"),
        _ => false,
    }
}

/// Date formats recognised for type detection. Both US (M/D/Y) and
/// international (D/M/Y) slash orders are accepted; for a type badge the exact
/// order is immaterial, and chrono rejects impossible dates either way.
pub(crate) const DATE_FORMATS: &[&str] = &[
    "%Y-%m-%d", "%Y/%m/%d", "%m/%d/%Y", "%d/%m/%Y", "%m-%d-%Y", "%d-%m-%Y", "%d.%m.%Y", "%Y.%m.%d",
];

/// Date-time formats recognised in addition to plain dates.
pub(crate) const DATETIME_FORMATS: &[&str] = &[
    "%Y-%m-%d %H:%M:%S",
    "%Y-%m-%d %H:%M:%S%.f",
    "%Y-%m-%d %H:%M",
    "%Y/%m/%d %H:%M:%S",
    "%m/%d/%Y %H:%M:%S",
    "%Y-%m-%dT%H:%M:%S%.f",
];

/// Whether a cell parses as a real calendar date or date-time. Uses chrono so
/// impossible values like "2024-13-40" are rejected.
pub fn is_date(cell: &str) -> bool {
    parse_date(cell).is_some()
}

/// Parse a cell as a date or date-time (dates land at midnight), so callers
/// can order date values. Same acceptance rules as [`is_date`].
pub fn parse_date(cell: &str) -> Option<NaiveDateTime> {
    let s = cell.trim();
    // Every supported format starts with a numeric component. Skip all
    // chrono parsers for ordinary text, retaining signed %Y and RFC 3339.
    if !matches!(s.as_bytes().first(), Some(b'0'..=b'9' | b'+' | b'-')) {
        return None;
    }
    // Require a 4-digit year (>= 1000): chrono's `%Y` otherwise accepts a 1-3
    // digit year, which would mis-classify short hierarchical codes such as
    // "1.2.3" or "1/2/3" (parsed as year 3) as dates.
    let year_ok = |y: i32| (1000..=9999).contains(&y);
    for fmt in DATE_FORMATS {
        if let Ok(d) = NaiveDate::parse_from_str(s, fmt) {
            if year_ok(d.year()) {
                return d.and_hms_opt(0, 0, 0);
            }
        }
    }
    for fmt in DATETIME_FORMATS {
        if let Ok(dt) = NaiveDateTime::parse_from_str(s, fmt) {
            if year_ok(dt.year()) {
                return Some(dt);
            }
        }
    }
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.naive_utc())
}

/// The coarse class of one cell value, shared by diagnostics and profiling so
/// every feature agrees on what "mixed types" means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellClass {
    Blank,
    Number,
    Date,
    Bool,
    Text,
}

/// Classify a single cell. Blank beats everything; then the same precedence
/// as column-kind detection (number, bool, date, text).
pub fn classify(cell: &str) -> CellClass {
    let trimmed = cell.trim();
    if trimmed.is_empty() {
        CellClass::Blank
    } else if as_number(trimmed).is_some() {
        CellClass::Number
    } else if is_bool(trimmed) {
        CellClass::Bool
    } else if is_date(trimmed) {
        CellClass::Date
    } else {
        CellClass::Text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_finite_only() {
        assert_eq!(as_number(" 3.5 "), Some(3.5));
        assert_eq!(as_number("-2"), Some(-2.0));
        assert!(as_number("nan").is_none());
        assert!(as_number("inf").is_none());
        assert!(as_number("abc").is_none());
    }

    #[test]
    fn running_mean_survives_overflowing_sums_and_differences() {
        let first = update_mean(0.0, f64::MAX, 1);
        assert_eq!(update_mean(first, f64::MAX, 2), f64::MAX);
        assert_eq!(update_mean(first, -f64::MAX, 2), 0.0);
        assert_eq!(update_mean(3.0, 6.0, 3), 4.0);
    }

    #[test]
    fn bools_exclude_numeric_flags() {
        assert!(is_bool("true"));
        assert!(is_bool("No"));
        assert!(is_bool("Y"));
        assert!(!is_bool("0"));
        assert!(!is_bool("1"));
        assert!(!is_bool("maybe"));
    }

    #[test]
    fn boolean_scan_preserves_ascii_and_unicode_whitespace_rules() {
        for s in [
            " Y ",
            "n",
            "T",
            "F",
            "YeS",
            "NO",
            "True",
            "\u{2003}FaLsE",
            "é",
            "Ｎ",
            "0",
            "",
            "false!",
        ] {
            let expected = matches!(
                s.trim().to_ascii_lowercase().as_str(),
                "true" | "false" | "yes" | "no" | "y" | "n" | "t" | "f"
            );
            assert_eq!(is_bool(s), expected, "{s:?}");
        }
    }

    #[test]
    fn dates_validate_calendar() {
        assert!(is_date("2024-01-31"));
        assert!(is_date("01/31/2024"));
        assert!(is_date("2024-01-02T03:04:05Z"));
        assert!(is_date("2024-01-02 03:04:05.123"));
        assert!(!is_date("2024-13-40"));
        assert!(!is_date("hello"));
        // Short version-like codes must NOT be treated as dates.
        assert!(!is_date("1.2.3"));
        assert!(!is_date("1/2/3"));
        assert!(!is_date("1-2-3"));
    }

    #[test]
    fn date_scan_keeps_all_default_formats_and_signed_years() {
        let date = NaiveDate::from_ymd_opt(2024, 3, 3).unwrap();
        for fmt in DATE_FORMATS {
            let text = format!("\u{2003}{} ", date.format(fmt));
            assert_eq!(parse_date(&text), date.and_hms_opt(0, 0, 0), "{fmt}");
        }
        let time = date.and_hms_opt(14, 2, 0).unwrap();
        for fmt in DATETIME_FORMATS {
            assert_eq!(
                parse_date(&time.format(fmt).to_string()),
                Some(time),
                "{fmt}"
            );
        }
        assert_eq!(parse_date("+2024-03-03"), date.and_hms_opt(0, 0, 0));
        assert_eq!(parse_date("2024-03-03T16:02:00+02:00"), Some(time));
        assert!(!is_date("東京"));
    }
}
