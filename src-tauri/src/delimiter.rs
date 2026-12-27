//! Delimiter auto-detection.
//!
//! The `csv` crate has no built-in sniffer, so we use a small heuristic: count
//! how often each candidate delimiter appears *outside* quoted fields on the
//! first several records, and pick the candidate whose per-record count is both
//! non-zero and the most consistent across records.

/// Delimiters we try to detect, in priority order for tie-breaks.
pub const CANDIDATES: [u8; 4] = *b",\t;|";

const MAX_SAMPLE_LINES: usize = 50;

/// Guess the delimiter of a decoded text sample. Falls back to a comma when the
/// sample is empty or inconclusive.
pub fn detect(sample: &str) -> u8 {
    sniff(sample, false)
}

/// Spreadsheet clipboards prefer tabs, but a literal tab inside a quoted
/// CSV cell does not count as a separator.
pub fn detect_clipboard(sample: &str) -> u8 {
    sniff(sample, true)
}

fn sniff(sample: &str, prefer_tabs: bool) -> u8 {
    let mut counts: [Vec<usize>; CANDIDATES.len()] = Default::default();
    let mut row = [0; CANDIDATES.len()];
    let mut quoted = false;
    let mut field_start = true;
    let mut nonempty = false;
    for byte in sample.bytes().chain(std::iter::once(b'\n')) {
        if !quoted && matches!(byte, b'\n' | b'\r') {
            if nonempty {
                for (column, count) in counts.iter_mut().zip(row) {
                    column.push(count);
                }
                if counts[0].len() == MAX_SAMPLE_LINES {
                    break;
                }
                row.fill(0);
                nonempty = false;
            }
            field_start = true;
            continue;
        }
        nonempty |= !byte.is_ascii_whitespace() || byte == b'\t';
        if byte == b'"' && (quoted || field_start) {
            // A quote immediately after a closing quote re-enters the field
            // (the escaped double quote). Quotes in plain text stay literal.
            quoted = !quoted;
            field_start = !quoted;
        } else if !quoted {
            let index = CANDIDATES.iter().position(|&d| d == byte);
            field_start = index.is_some();
            if let Some(i) = index {
                if prefer_tabs && byte == b'\t' {
                    return b'\t';
                }
                row[i] += 1;
            }
        }
    }

    let mut best = b',';
    let mut best_score = (0, 0);

    for (candidate, counts) in CANDIDATES.into_iter().zip(counts) {
        let mode = mode_of(&counts);
        if mode == 0 {
            continue; // delimiter never appears as a real separator
        }

        let consistent = counts.iter().filter(|&&c| c == mode).count();
        // Reward consistency first, then the number of columns it implies.
        let score = (consistent, mode);

        if score > best_score {
            best_score = score;
            best = candidate;
        }
    }

    best
}

/// The most frequent value in `counts` (the statistical mode). Ties resolve to
/// the larger value, which favours rows that actually contain the delimiter.
fn mode_of(counts: &[usize]) -> usize {
    use std::collections::HashMap;
    let mut freq: HashMap<usize, usize> = HashMap::new();
    for &c in counts {
        *freq.entry(c).or_insert(0) += 1;
    }
    freq.into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then(a.0.cmp(&b.0)))
        .map(|(value, _)| value)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_comma() {
        let sample = "a,b,c\n1,2,3\n4,5,6";
        assert_eq!(detect(sample), b',');
    }

    #[test]
    fn detects_tab() {
        let sample = "a\tb\tc\n1\t2\t3";
        assert_eq!(detect(sample), b'\t');
    }

    #[test]
    fn detects_semicolon() {
        let sample = "a;b;c\n1;2;3\n4;5;6";
        assert_eq!(detect(sample), b';');
    }

    #[test]
    fn detects_pipe() {
        let sample = "a|b|c\n1|2|3";
        assert_eq!(detect(sample), b'|');
    }

    #[test]
    fn ignores_delimiters_inside_quotes() {
        // Commas inside quotes should not beat the real semicolon delimiter.
        let sample = "\"a,b,c,d\";x\n\"e,f,g,h\";y";
        assert_eq!(detect(sample), b';');
    }

    #[test]
    fn ignores_separators_inside_multiline_fields() {
        let sample = "id;note\r\n1;\"a\r\nx,y,z\r\nw,x,y\r\nq,r,s\r\ns,t,u\r\nz\"\r\n2;ok";
        assert_eq!(detect(sample), b';');
    }

    #[test]
    fn consistent_columns_beat_very_wide_fields() {
        let sample = format!("id;note\n1;{0}\n2;{0}\n", ",".repeat(300));
        assert_eq!(detect(&sample), b';');
    }

    #[test]
    fn empty_sample_defaults_to_comma() {
        assert_eq!(detect(""), b',');
        assert_eq!(detect("\n\n   \n"), b',');
    }
}
