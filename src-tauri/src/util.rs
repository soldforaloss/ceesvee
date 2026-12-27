//! Small shared helpers for translating wire values into core values.

use std::path::Path;

use crate::dto::FileFingerprint;
use crate::error::{AppError, AppResult};

pub(crate) fn same_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

/// The CSV parser and writer both take one structural byte. Truncating a
/// Unicode character to its first byte would produce unreadable output.
pub fn checked_delimiter(s: &str) -> AppResult<u8> {
    if s == "\\t" {
        return Ok(b'\t');
    }
    match s.as_bytes() {
        [byte] if byte.is_ascii() && !matches!(*byte, b'\n' | b'\r' | b'\0' | b'"') => Ok(*byte),
        _ => Err(AppError::invalid(
            "use one ASCII delimiter other than a quote, line break or NUL",
        )),
    }
}

/// Check before opening: even opening a FIFO for reading can block forever.
/// Check the handle too, in case the path was replaced between those calls.
pub fn regular_file(path: &Path) -> AppResult<std::fs::File> {
    if !std::fs::metadata(path)?.is_file() {
        return Err(AppError::invalid("the source is not a regular file"));
    }
    let file = std::fs::File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err(AppError::invalid("the source is not a regular file"));
    }
    Ok(file)
}

/// Convert a one-character delimiter string from the UI into a byte. Accepts an
/// actual tab character or the literal escape `\t`; falls back to a comma.
pub fn delimiter_to_byte(s: &str) -> u8 {
    match s {
        "\\t" | "\t" => b'\t',
        _ => s.bytes().next().unwrap_or(b','),
    }
}

/// Heuristic shared by every open path: treat the first record as a header
/// when none of its cells is numeric.
pub fn looks_like_header(first_record: &[String]) -> bool {
    if first_record.is_empty() {
        return false;
    }
    first_record.iter().all(|cell| {
        let trimmed = cell.trim();
        trimmed.is_empty() || trimmed.parse::<f64>().is_err()
    })
}

/// Stat a file into its identity fingerprint (size + mtime in millis).
/// `None` for a missing, non-regular or inaccessible file.
pub fn stat_fingerprint(path: &Path) -> Option<FileFingerprint> {
    let meta = std::fs::metadata(path).ok()?;
    metadata_fingerprint(&meta)
}

pub fn metadata_fingerprint(meta: &std::fs::Metadata) -> Option<FileFingerprint> {
    // A project source can point to a folder or a pipe. Opening a pipe to
    // probe the header would block the project preview indefinitely.
    if !meta.is_file() {
        return None;
    }
    let modified_at_ms = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    Some(FileFingerprint {
        size: meta.len(),
        modified_at_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_delimiters_cannot_be_truncated_or_confused_with_csv_controls() {
        for bad in ["é", "🍊", "", "::", "\r", "\n", "\0", "\""] {
            assert!(checked_delimiter(bad).is_err(), "{bad:?}");
        }
        for good in [";", "\t", "\\t", " ", ",", "|"] {
            assert_eq!(checked_delimiter(good).unwrap(), delimiter_to_byte(good));
        }
    }

    #[test]
    fn parses_delimiters() {
        assert_eq!(delimiter_to_byte(","), b',');
        assert_eq!(delimiter_to_byte(";"), b';');
        assert_eq!(delimiter_to_byte("\t"), b'\t');
        assert_eq!(delimiter_to_byte("\\t"), b'\t');
        assert_eq!(delimiter_to_byte("|"), b'|');
        assert_eq!(delimiter_to_byte(""), b',');
    }

    #[test]
    fn fingerprint_tracks_size_and_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.csv");
        std::fs::write(&path, b"a,b\n1,2\n").unwrap();
        let first = stat_fingerprint(&path).expect("fingerprint");
        assert_eq!(first.size, 8);

        // Grow the file; the size (and usually the mtime) must change.
        std::fs::write(&path, b"a,b\n1,2\n3,4\n").unwrap();
        let second = stat_fingerprint(&path).expect("fingerprint");
        assert_ne!(first, second);
        assert_eq!(second.size, 12);

        // Missing files have no fingerprint.
        assert!(stat_fingerprint(&dir.path().join("gone.csv")).is_none());
        assert!(stat_fingerprint(dir.path()).is_none());
    }
}
