//! Turn a raw byte buffer into an in-memory grid of string cells, auto-detecting
//! (or honouring overrides for) encoding and delimiter along the way.

use std::collections::HashMap;

use encoding_rs::Encoding;
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::{delimiter, encoding};

/// Cap on retained ragged-record samples (the total count is always exact).
const RAGGED_SAMPLE_LIMIT: usize = 1000;

/// One source record whose field count differed from the modal count.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RaggedSample {
    /// 0-based RECORD index in the source file (the header, when present, is
    /// record 0). Lets F31 cell classification map short records back to
    /// grid rows exactly, without guessing from line numbers.
    pub record: usize,
    /// 1-based line number in the source file where the record starts
    /// (embedded newlines inside quoted fields are accounted for).
    pub line: u64,
    /// Original field count of the record, before padding.
    pub fields: usize,
}

/// Fidelity information captured while parsing the source bytes. Describes the
/// file as it was read — not the current in-memory grid — so the diagnostics
/// panel can report import-time damage that normalisation has since hidden.
#[derive(Debug, Clone, Default)]
pub struct ImportInfo {
    /// Whether decoding replaced malformed byte sequences with U+FFFD.
    pub had_decode_errors: bool,
    /// Records whose original field count differed from the modal count.
    pub ragged_total: usize,
    /// First [`RAGGED_SAMPLE_LIMIT`] ragged records, in file order.
    pub ragged_samples: Vec<RaggedSample>,
    /// The most common field count (ties resolved toward the larger count).
    pub modal_field_count: usize,
}

/// The result of parsing a file: a ragged-normalised grid plus the settings
/// that were actually used (so the UI can show and override them).
pub struct ParsedFile {
    pub records: Vec<Vec<String>>,
    pub n_cols: usize,
    pub delimiter: u8,
    pub encoding: &'static Encoding,
    pub had_bom: bool,
    pub uses_crlf: bool,
    pub import: ImportInfo,
}

/// Optional overrides; `None` means "auto-detect".
#[derive(Default)]
pub struct ParseSettings {
    pub delimiter: Option<u8>,
    pub encoding: Option<&'static Encoding>,
}

/// Parse `bytes` into a [`ParsedFile`]. Rows shorter than the widest row are
/// padded with empty cells so the grid is rectangular.
pub fn parse(bytes: &[u8], settings: &ParseSettings) -> AppResult<ParsedFile> {
    // 1. Encoding: honour the override, else detect.
    let (encoding, had_bom) = match settings.encoding {
        Some(enc) => {
            let had_bom = Encoding::for_bom(bytes)
                .map(|(bom_enc, _)| bom_enc == enc)
                .unwrap_or(false);
            (enc, had_bom)
        }
        None => encoding::detect(bytes),
    };

    let (text, had_decode_errors) = encoding::decode(bytes, encoding);
    parse_decoded(
        &text,
        encoding,
        had_bom,
        had_decode_errors,
        settings.delimiter,
    )
}

/// Follow mode has already decoded the initial snapshot and retained any
/// incomplete final record for its watcher.
pub(crate) fn parse_decoded(
    text: &str,
    encoding: &'static Encoding,
    had_bom: bool,
    had_decode_errors: bool,
    delimiter: Option<u8>,
) -> AppResult<ParsedFile> {
    // A NUL byte in the decoded text is a strong signal this is a binary file,
    // not delimited text (real text encodings, incl. UTF-16, decode without
    // NULs). Reject early with a clear message instead of producing garbage.
    if text.as_bytes().iter().take(8192).any(|&b| b == 0) {
        return Err(AppError::invalid(
            "this does not look like a delimited text file",
        ));
    }

    // 2. Delimiter: honour the override, else sniff.
    let delimiter = delimiter.unwrap_or_else(|| delimiter::detect(text));

    // 3. Line ending: CRLF if the file uses it anywhere, otherwise LF.
    let uses_crlf = text.contains("\r\n");

    // 4. Parse. We manage headers ourselves, so the reader treats every line as
    // a data record; `flexible` tolerates ragged rows.
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .has_headers(false)
        .flexible(true)
        .from_reader(text.as_bytes());

    let mut records: Vec<Vec<String>> = Vec::new();
    let mut n_cols = 0usize;
    let mut shapes = RecordShapes::default();
    // The cells become owned strings below. Reuse the parser's scratch
    // record so it doesn't clone its field buffer and offsets for every row.
    let mut record = csv::StringRecord::new();
    while reader.read_record(&mut record)? {
        let line = record
            .position()
            .map(|p| source_line(text, p, None))
            .unwrap_or(0);
        let row: Vec<String> = record.iter().map(|field| field.to_string()).collect();
        shapes.add(records.len(), line, row.len());
        n_cols = n_cols.max(row.len());
        records.push(row);
    }

    let import = shapes.finish(had_decode_errors);
    if import.ragged_total > 0 {
        pad_records(&mut records, n_cols)?;
    }

    Ok(ParsedFile {
        records,
        n_cols,
        delimiter,
        encoding,
        had_bom,
        uses_crlf,
        import,
    })
}

/// One unusually wide row can turn a tiny file into gigabytes of empty
/// Strings. Bound the extra padding only, before resizing any record.
pub(crate) fn pad_records(records: &mut [Vec<String>], n_cols: usize) -> AppResult<()> {
    let missing = records
        .iter()
        .map(|row| n_cols.saturating_sub(row.len()))
        .fold(0usize, usize::saturating_add);
    if missing.saturating_mul(size_of::<String>()) as u64 > crate::index::MEMORY_DECISION_THRESHOLD
    {
        return Err(AppError::invalid(
            "padding uneven rows would use over 1 GiB. Check the delimiter or open the file in indexed mode",
        ));
    }
    if missing > 0 {
        for row in records {
            row.resize(n_cols, String::new());
        }
    }
    Ok(())
}

/// The CSV reader records the position *before* it skips blank lines, comments
/// and the LF half of a CRLF terminator. Advance to the actual source record.
pub(crate) fn source_line(text: &str, position: &csv::Position, comment: Option<u8>) -> u64 {
    let mut line = position.line();
    let mut rest = &text.as_bytes()[position.byte() as usize..];
    while let Some((&byte, tail)) = rest.split_first() {
        match byte {
            b'\n' => line += 1,
            b'\r' => {}
            _ if Some(byte) == comment => {
                let Some(end) = tail.iter().position(|&b| b == b'\n') else {
                    break;
                };
                rest = &tail[end..];
                continue;
            }
            _ => break,
        }
        rest = tail;
    }
    line
}

/// Track import diagnostics while parsing, without retaining a shape per row.
#[derive(Default)]
pub(crate) struct RecordShapes {
    counts: HashMap<usize, usize>,
    samples: Vec<RaggedSample>,
}

impl RecordShapes {
    pub(crate) fn add(&mut self, record: usize, line: u64, fields: usize) {
        let count = self.counts.entry(fields).or_default();
        *count += 1;
        // Keep at most one sample limit of any width. At two limits total,
        // removing the eventual modal width still leaves a full sample.
        if *count <= RAGGED_SAMPLE_LIMIT && self.samples.len() < 2 * RAGGED_SAMPLE_LIMIT {
            self.samples.push(RaggedSample {
                record,
                line,
                fields,
            });
        }
    }

    pub(crate) fn finish(mut self, had_decode_errors: bool) -> ImportInfo {
        // Ties resolve toward the larger count, reporting shorter rows as ragged.
        let (modal_field_count, modal_total) = self
            .counts
            .iter()
            .map(|(&fields, &count)| (fields, count))
            .max_by_key(|&(fields, count)| (count, fields))
            .unwrap_or_default();
        self.samples
            .retain(|sample| sample.fields != modal_field_count);
        self.samples.truncate(RAGGED_SAMPLE_LIMIT);
        self.samples.shrink_to_fit();
        ImportInfo {
            had_decode_errors,
            ragged_total: self.counts.values().sum::<usize>() - modal_total,
            ragged_samples: self.samples,
            modal_field_count,
        }
    }
}

/// Advanced import can remove rows and combine headers before reporting shapes.
pub(crate) fn import_info(had_decode_errors: bool, shapes: &[(u64, usize)]) -> ImportInfo {
    let mut collector = RecordShapes::default();
    for (record, &(line, fields)) in shapes.iter().enumerate() {
        collector.add(record, line, fields);
    }
    collector.finish(had_decode_errors)
}

#[cfg(test)]
mod tests {
    use super::*;
    use encoding_rs::UTF_8;

    #[test]
    fn parses_simple_csv() {
        let parsed = parse(b"a,b,c\n1,2,3\n4,5,6", &ParseSettings::default()).unwrap();
        assert_eq!(parsed.delimiter, b',');
        assert_eq!(parsed.n_cols, 3);
        assert_eq!(parsed.records.len(), 3);
        assert_eq!(parsed.records[1], vec!["1", "2", "3"]);
    }

    #[test]
    fn shape_samples_are_bounded_even_with_many_widths() {
        let mut shapes = RecordShapes::default();
        for i in 0..100_000 {
            shapes.add(i, i as u64 + 1, 1 + i % 100);
        }
        assert_eq!(shapes.samples.len(), 2 * RAGGED_SAMPLE_LIMIT);
        let info = shapes.finish(false);
        assert_eq!(info.ragged_total, 99_000);
        assert_eq!(info.modal_field_count, 100);
        assert_eq!(info.ragged_samples.len(), RAGGED_SAMPLE_LIMIT);
        assert_eq!(info.ragged_samples.last().unwrap().record, 1009);
    }

    #[test]
    fn late_modal_width_changes_preserve_the_earliest_ragged_records() {
        let limit = RAGGED_SAMPLE_LIMIT;
        // Repeated widths, many different widths, and a late modal tie.
        let widths = std::iter::repeat_n(2, limit + 1)
            .chain(std::iter::repeat_n(5, limit + 1))
            .chain(6..6 + 3 * limit);
        let mut shapes: Vec<_> = widths
            .enumerate()
            .map(|(i, w)| (i as u64 * 2 + 1, w))
            .collect();
        for (mode, extra) in [(5, 0), (2, 2), (4, 2 * limit)] {
            shapes.extend(std::iter::repeat_n((99_999, mode), extra));
            let info = import_info(false, &shapes);
            let all: Vec<_> = shapes
                .iter()
                .enumerate()
                .filter(|(_, &(_, fields))| fields != mode)
                .map(|(record, &(line, fields))| RaggedSample {
                    record,
                    line,
                    fields,
                })
                .collect();
            assert_eq!(info.modal_field_count, mode);
            assert_eq!(info.ragged_total, all.len());
            assert_eq!(info.ragged_samples, all[..limit]);
        }
    }

    #[test]
    fn excessive_padding_is_rejected_before_any_row_grows() {
        // Impossible capacity exercises the guard without allocating large buffers.
        let mut rows = vec![vec!["keep".to_string()], vec!["two".into(), "cells".into()]];
        let err = pad_records(&mut rows, usize::MAX).unwrap_err();
        assert!(err.to_string().contains("padding"));
        assert_eq!(rows[0], ["keep"]);
        assert_eq!(rows[1], ["two", "cells"]);
    }

    #[test]
    fn pads_ragged_rows() {
        let parsed = parse(b"a,b,c\n1,2\n4", &ParseSettings::default()).unwrap();
        assert_eq!(parsed.n_cols, 3);
        assert_eq!(parsed.records[1], vec!["1", "2", ""]);
        assert_eq!(parsed.records[2], vec!["4", "", ""]);
    }

    #[test]
    fn honours_quoted_fields_with_embedded_delimiter() {
        let parsed = parse(b"name,note\n\"Doe, John\",hi", &ParseSettings::default()).unwrap();
        assert_eq!(parsed.records[1], vec!["Doe, John", "hi"]);
    }

    #[test]
    fn detects_crlf() {
        let parsed = parse(b"a,b\r\n1,2\r\n", &ParseSettings::default()).unwrap();
        assert!(parsed.uses_crlf);
    }

    #[test]
    fn rejects_binary_with_nul() {
        // A buffer containing NUL bytes (e.g. the start of a zip/binary) is
        // rejected rather than parsed into garbage rows.
        assert!(parse(
            b"PK\x03\x04\x00\x00\x08\x00garbage",
            &ParseSettings::default()
        )
        .is_err());
    }

    #[test]
    fn respects_delimiter_override() {
        let settings = ParseSettings {
            delimiter: Some(b';'),
            encoding: Some(UTF_8),
        };
        // A comma-looking line but forced to split on ';'.
        let parsed = parse(b"a,b;c,d", &settings).unwrap();
        assert_eq!(parsed.records[0], vec!["a,b", "c,d"]);
    }

    #[test]
    fn import_info_reports_ragged_records_with_lines() {
        let parsed = parse(b"a,b,c\n1,2\n4,5,6\n7\n", &ParseSettings::default()).unwrap();
        let info = &parsed.import;
        assert_eq!(info.modal_field_count, 3);
        assert_eq!(info.ragged_total, 2);
        assert_eq!(
            info.ragged_samples,
            vec![
                RaggedSample {
                    record: 1,
                    line: 2,
                    fields: 2
                },
                RaggedSample {
                    record: 3,
                    line: 4,
                    fields: 1
                },
            ]
        );
        assert!(!info.had_decode_errors);
    }

    #[test]
    fn import_info_accounts_for_quoted_embedded_newlines() {
        // The quoted field spans two physical lines, so the record after it
        // starts on line 4, not line 3.
        let parsed = parse(b"a,b\n\"x\ny\",2\n3", &ParseSettings::default()).unwrap();
        let info = &parsed.import;
        assert_eq!(info.modal_field_count, 2);
        assert_eq!(info.ragged_total, 1);
        assert_eq!(
            info.ragged_samples,
            vec![RaggedSample {
                record: 2,
                line: 4,
                fields: 1
            }]
        );
    }

    #[test]
    fn ragged_lines_count_crlf_and_skipped_blank_lines() {
        let parsed = parse(b"a,b\r\n\r\n1\r\n2,ok\r\n3\r\n", &ParseSettings::default()).unwrap();
        let lines: Vec<_> = parsed
            .import
            .ragged_samples
            .iter()
            .map(|s| s.line)
            .collect();
        assert_eq!(lines, vec![3, 5]);
    }

    #[test]
    fn import_info_flags_decode_errors() {
        // 0xFF is not valid UTF-8, so forcing UTF-8 produces a replacement
        // character and sets the decode-error flag.
        let settings = ParseSettings {
            delimiter: Some(b','),
            encoding: Some(UTF_8),
        };
        let parsed = parse(b"a,b\n\xFF,2\n", &settings).unwrap();
        assert!(parsed.import.had_decode_errors);
        assert!(parsed.records[1][0].contains('\u{FFFD}'));
    }

    #[test]
    fn import_info_clean_file_reports_nothing() {
        let parsed = parse(b"a,b\n1,2\n3,4\n", &ParseSettings::default()).unwrap();
        assert!(!parsed.import.had_decode_errors);
        assert_eq!(parsed.import.ragged_total, 0);
        assert!(parsed.import.ragged_samples.is_empty());
    }
}
