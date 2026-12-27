//! Find and replace over a document's data cells.
//!
//! Both plain and regex modes are implemented on top of the `regex` crate: in
//! plain mode the query is escaped, so the same matching/replacement engine
//! serves both. Search can be scoped to a selection spanning hidden columns.

use std::ops::Range;

use regex::{Regex, RegexBuilder};
use serde::Serialize;

use crate::document::Document;
use crate::dto::{CellRect, FindMatch, FindOptions};
use crate::error::{AppError, AppResult};

/// Compile the user's query into a [`Regex`], honouring case sensitivity,
/// whole-cell anchoring and plain-vs-regex mode.
fn build_regex(opts: &FindOptions) -> AppResult<Regex> {
    if opts.query.is_empty() {
        return Err(AppError::invalid("search query is empty"));
    }
    let base = if opts.regex {
        opts.query.clone()
    } else {
        regex::escape(&opts.query)
    };
    let pattern = if opts.whole_cell {
        format!("^(?:{base})$")
    } else {
        base
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!opts.case_sensitive)
        .build()
        .map_err(|e| AppError::invalid(format!("invalid regular expression: {e}")))
}

/// Rows are in display order. A projected selection names its physical
/// columns explicitly, so its width counts columns, not their physical span.
fn scan_scope<'a>(
    doc: &Document,
    opts: &'a FindOptions,
) -> AppResult<(Range<usize>, impl Iterator<Item = usize> + Clone + 'a)> {
    if let Some(revision) = opts.expected_revision {
        doc.check_revision(revision)?;
    }
    let visible = doc.visible_len();
    let rect = opts.selection.unwrap_or(CellRect {
        x: 0,
        y: 0,
        width: doc.n_cols(),
        height: visible,
    });
    let rows = rect.y.min(visible)..rect.y.saturating_add(rect.height).min(visible);
    let projected = opts.columns.as_deref().unwrap_or_default();
    let contiguous = if opts.columns.is_some() {
        if opts.selection.is_none()
            || projected.len() != rect.width
            || projected.first() != Some(&rect.x)
            || projected.last().is_some_and(|&c| c >= doc.n_cols())
            || projected.windows(2).any(|pair| pair[0] >= pair[1])
        {
            return Err(AppError::invalid("invalid selection columns"));
        }
        0..0
    } else {
        rect.x.min(doc.n_cols())..rect.x.saturating_add(rect.width).min(doc.n_cols())
    };
    Ok((rows, contiguous.chain(projected.iter().copied())))
}

/// Map a visible (display) row index to its absolute index (identity unfiltered).
fn abs(view: Option<&[usize]>, display: usize) -> usize {
    match view {
        Some(v) => v[display],
        None => display,
    }
}

/// Return every matching cell (up to `opts.limit`, when set). Rows are
/// reported in DISPLAY coordinates (what the grid sees), so a find under an
/// active filter scrolls to the right cell. Streams through the document's
/// row-visit API, so it works for both editable and indexed backings.
pub fn find(doc: &Document, opts: &FindOptions) -> AppResult<Vec<FindMatch>> {
    scan_matches(doc, opts, |row, col| FindMatch { row, col })
}

/// The default wire format is still a plain array of row/column pairs.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum FindResults {
    Matches(Vec<FindMatch>),
    Compact { stride: u64, cells: Vec<u64> },
}

/// JavaScript integers are exact through 2^53 - 1. Check the largest possible
/// position before scanning so even very large documents need only one pass.
fn compact_stride(rows: usize, cols: usize) -> Option<u64> {
    const MAX_SAFE: u64 = (1 << 53) - 1;
    let stride = cols.max(1) as u64;
    (stride <= MAX_SAFE && (rows as u64).saturating_mul(stride) <= MAX_SAFE + 1).then_some(stride)
}

pub fn find_results(doc: &Document, opts: &FindOptions, compact: bool) -> AppResult<FindResults> {
    if compact {
        if let Some(stride) = compact_stride(doc.visible_len(), doc.n_cols()) {
            let cells = scan_matches(doc, opts, |row, col| row as u64 * stride + col as u64)?;
            return Ok(FindResults::Compact { stride, cells });
        }
    }
    find(doc, opts).map(FindResults::Matches)
}

fn scan_matches<T>(
    doc: &Document,
    opts: &FindOptions,
    encode: impl Fn(usize, usize) -> T,
) -> AppResult<Vec<T>> {
    let (rows, columns) = scan_scope(doc, opts)?;
    let re = build_regex(opts)?;
    let limit = opts.limit.unwrap_or(usize::MAX);

    let mut matches = Vec::new();
    if rows.is_empty() || limit == 0 {
        return Ok(matches);
    }
    // Scan one row; returns whether the caller should keep going.
    let mut on_row = |disp: usize, row: &[String]| -> bool {
        for c in columns.clone() {
            let Some(cell) = row.get(c) else { break };
            if re.is_match(cell) {
                matches.push(encode(disp, c));
                if matches.len() >= limit {
                    return false;
                }
            }
        }
        true
    };
    match doc.filter_view() {
        // Unfiltered: display == absolute.
        None => doc.visit_rows(rows, &mut |i, row| Ok(on_row(i, row)))?,
        Some(view) => {
            let mut display = rows.start;
            doc.visit_rows_at(&view[rows], &mut |_, row| {
                let keep_going = on_row(display, row);
                display += 1;
                Ok(keep_going)
            })?
        }
    }
    Ok(matches)
}

/// Apply one scoped or whole-file replacement as a single validated edit.
pub fn apply_replacement(
    doc: &mut Document,
    opts: &FindOptions,
    replacement: &str,
) -> AppResult<usize> {
    let changes = replace_all(doc, opts, replacement)?;
    let count = changes.len();
    crate::schema_ops::apply_validated_cells(doc, changes)?;
    Ok(count)
}

/// Compute the cell changes for a replace-all. Returns `(row, col, new_value)`
/// tuples for cells whose value actually changes; the caller applies them as a
/// single undoable batch.
fn replace_all(
    doc: &Document,
    opts: &FindOptions,
    replacement: &str,
) -> AppResult<Vec<(usize, usize, String)>> {
    // Replace is a mutation; the in-memory row slice below is only valid for
    // the editable backing.
    let (display_rows, columns) = scan_scope(doc, opts)?;
    doc.ensure_editable()?;
    let re = build_regex(opts)?;
    let rows = doc.rows();
    let view = doc.filter_view();

    // Changes are returned in ABSOLUTE coordinates because the caller applies
    // them via `Document::set_cells`, which works in absolute space.
    let mut changes = Vec::new();
    for disp in display_rows {
        let r = abs(view, disp);
        let row = &rows[r];
        for c in columns.clone() {
            let Some(cell) = row.get(c) else { break };
            if !re.is_match(cell) {
                continue;
            }
            // In plain mode, treat the replacement literally ($ is not a group
            // reference). In regex mode, allow `$1` / `${name}` expansion.
            let new_value = if opts.regex {
                re.replace_all(cell, replacement).into_owned()
            } else {
                re.replace_all(cell, regex::NoExpand(replacement))
                    .into_owned()
            };
            if &new_value != cell {
                changes.push((r, c, new_value));
            }
        }
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::{parse, ParseSettings};

    fn doc(csv: &str) -> Document {
        let parsed = parse(csv.as_bytes(), &ParseSettings::default()).unwrap();
        Document::from_parsed(1, None, parsed, true)
    }

    fn opts(query: &str) -> FindOptions {
        FindOptions {
            query: query.to_string(),
            ..Default::default()
        }
    }

    fn projected(query: &str) -> FindOptions {
        FindOptions {
            selection: Some(CellRect {
                x: 1,
                y: 0,
                width: 2,
                height: usize::MAX,
            }),
            columns: Some(vec![1, 3]),
            ..opts(query)
        }
    }

    #[test]
    fn projected_matches_use_display_rows_and_physical_columns_in_both_wire_formats() {
        let mut d = doc("a,b,c,d\nx,x,x,x\nx,x,x,x\nx,z,x,X");
        d.set_filter(vec![2, 0]).unwrap();
        let mut o = projected("x");
        let hits = [
            FindMatch { row: 0, col: 3 },
            FindMatch { row: 1, col: 1 },
            FindMatch { row: 1, col: 3 },
        ];
        for limit in [None, Some(0), Some(1), Some(2), Some(usize::MAX)] {
            o.limit = limit;
            let expected = &hits[..limit.unwrap_or(hits.len()).min(hits.len())];
            assert_eq!(find(&d, &o).unwrap(), expected);
            let result =
                |compact| serde_json::to_value(find_results(&d, &o, compact).unwrap()).unwrap();
            assert_eq!(result(false), serde_json::json!(expected));
            let cells: Vec<_> = expected.iter().map(|h| h.row * 4 + h.col).collect();
            assert_eq!(
                result(true),
                serde_json::json!({"stride": 4, "cells": cells})
            );
        }
        // A display hit cap never limits Replace All. Hidden and filtered
        // cells must survive, and a single undo restores the whole edit.
        o.limit = Some(1);
        let before = d.rows().to_vec();
        assert_eq!(apply_replacement(&mut d, &o, "$1").unwrap(), 3);
        assert_eq!(d.rows()[0], ["x", "$1", "x", "$1"]);
        assert_eq!(d.rows()[1], ["x", "x", "x", "x"]);
        assert_eq!(d.rows()[2], ["x", "z", "x", "$1"]);
        d.undo().unwrap();
        assert_eq!(d.rows(), before);
        assert!(!d.can_undo());
    }

    #[test]
    fn projected_regex_uses_the_selected_display_row_and_validates_the_entire_batch() {
        use crate::schema::{ColumnSchema, LogicalType, ValidationMode};
        let mut d = doc("a,b,c,d\n10,11,12,13\n20,21,22,23\n30,31,32,33");
        d.set_filter(vec![2, 0]).unwrap();
        let mut strict = ColumnSchema::new(&d.column_ids()[3], "d", LogicalType::Integer);
        strict.validation_mode = ValidationMode::Strict;
        d.set_column_schema(strict);
        let mut o = projected(r"(\d+)");
        o.regex = true;
        o.selection.as_mut().unwrap().y = 1;
        assert_eq!(
            find(&d, &o).unwrap(),
            [FindMatch { row: 1, col: 1 }, FindMatch { row: 1, col: 3 }]
        );
        let before = d.rows().to_vec();
        assert!(apply_replacement(&mut d, &o, "bad$1").is_err());
        assert_eq!(d.rows(), before);
        assert!(!d.can_undo());
        assert_eq!(apply_replacement(&mut d, &o, "9$1").unwrap(), 2);
        assert_eq!(d.rows()[0], ["10", "911", "12", "913"]);
        assert_eq!(d.rows()[1..], before[1..]);
    }

    #[test]
    fn invalid_projections_never_expand_to_a_rectangular_or_whole_file_edit() {
        let mut d = doc("a,b,c,d\nx,x,x,x");
        let o = projected("x");
        let rect = o.selection.unwrap();
        for (selection, columns) in [
            (None, vec![1, 3]),
            (Some(CellRect { width: 0, ..rect }), vec![]),
            (Some(rect), vec![1]),
            (Some(rect), vec![0, 3]),
            (Some(rect), vec![1, 1]),
            (Some(rect), vec![1, 0]),
            (Some(rect), vec![1, 4]),
            (Some(rect), vec![1, usize::MAX]),
        ] {
            let invalid = FindOptions {
                selection,
                columns: Some(columns),
                ..opts("x")
            };
            assert!(find(&d, &invalid).is_err());
            assert!(find_results(&d, &invalid, true).is_err());
            assert!(apply_replacement(&mut d, &invalid, "bad").is_err());
        }
        assert_eq!(d.rows()[0], ["x", "x", "x", "x"]);
        assert!(!d.can_undo());
    }

    #[test]
    fn revision_guard_rejects_stale_coordinates_after_a_view_change() {
        let mut d = doc("a,b,c,d\nx,x,x,x\nx,x,x,x");
        let o: FindOptions = serde_json::from_value(serde_json::json!({
            "query": "x", "expectedRevision": d.revision(), "columns": [1, 3],
            "selection": {"x": 1, "y": 0, "width": 2, "height": 1}
        }))
        .unwrap();
        assert_eq!(find(&d, &o).unwrap().len(), 2);
        d.set_filter(vec![1]).unwrap();
        assert!(matches!(find(&d, &o), Err(AppError::StaleRevision { .. })));
        assert!(matches!(
            find_results(&d, &o, true),
            Err(AppError::StaleRevision { .. })
        ));
        assert!(matches!(
            apply_replacement(&mut d, &o, "bad"),
            Err(AppError::StaleRevision { .. })
        ));
        assert!(!d.can_undo());
    }

    #[test]
    fn compact_coordinates_are_exact_javascript_integers() {
        assert_eq!(compact_stride(0, 0), Some(1));
        assert_eq!(compact_stride(usize::MAX, usize::MAX), None);
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(compact_stride(1 << 52, 2), Some(2));
            assert_eq!(compact_stride((1 << 52) + 1, 2), None);
            assert_eq!(compact_stride(1, 1 << 53), None);
        }
    }

    #[test]
    fn plain_case_insensitive_substring() {
        let d = doc("a,b\nHello,world\nfoo,HELLO");
        let m = find(&d, &opts("hello")).unwrap();
        assert_eq!(m.len(), 2);
    }

    #[test]
    fn case_sensitive_matches_exact_case() {
        let d = doc("a,b\nHello,hello");
        let o = FindOptions {
            query: "hello".into(),
            case_sensitive: true,
            ..Default::default()
        };
        let m = find(&d, &o).unwrap();
        assert_eq!(m, vec![FindMatch { row: 0, col: 1 }]);
    }

    #[test]
    fn whole_cell_only() {
        let d = doc("a\ncat\ncatalog");
        let o = FindOptions {
            query: "cat".into(),
            whole_cell: true,
            ..Default::default()
        };
        let m = find(&d, &o).unwrap();
        assert_eq!(m, vec![FindMatch { row: 0, col: 0 }]);
    }

    #[test]
    fn regex_mode() {
        let d = doc("a\nfoo123\nbar\nbaz9");
        let o = FindOptions {
            query: r"\d+".into(),
            regex: true,
            ..Default::default()
        };
        let m = find(&d, &o).unwrap();
        assert_eq!(m.len(), 2);
    }

    #[test]
    fn replace_plain_is_literal() {
        let d = doc("a\nprice $5\ncost $5");
        let o = opts("$5");
        let changes = replace_all(&d, &o, "$10").unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].2, "price $10");
    }

    #[test]
    fn replace_regex_with_capture() {
        let d = doc("a\n2026-01-02");
        let o = FindOptions {
            query: r"(\d{4})-(\d{2})-(\d{2})".into(),
            regex: true,
            ..Default::default()
        };
        let changes = replace_all(&d, &o, "$3/$2/$1").unwrap();
        assert_eq!(changes[0].2, "02/01/2026");
    }

    #[test]
    fn replacing_one_cell_honours_case_anchors_and_rust_regex_syntax() {
        let mut d = doc("a,b\nHello Hello,Hello\nhello,HELLO");
        let mut o = FindOptions {
            whole_cell: true,
            selection: Some(CellRect {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
            }),
            ..opts("hello")
        };
        assert_eq!(apply_replacement(&mut d, &o, "hi").unwrap(), 0);
        o.whole_cell = false;
        o.case_sensitive = true;
        assert_eq!(apply_replacement(&mut d, &o, "hi").unwrap(), 0);
        o.case_sensitive = false;
        assert_eq!(apply_replacement(&mut d, &o, "hi").unwrap(), 1);
        assert_eq!(d.rows()[0], ["hi hi", "Hello"]);
        o.regex = true;
        o.query = "(?i)(?<word>HI)".into();
        assert_eq!(apply_replacement(&mut d, &o, "${word}!").unwrap(), 1);
        assert_eq!(d.rows()[0], ["hi! hi!", "Hello"]);
        assert_eq!(d.rows()[1], ["hello", "HELLO"]);
    }

    #[test]
    fn replacement_respects_strict_columns_atomically() {
        use crate::schema::{ColumnSchema, LogicalType, ValidationMode};
        let mut d = doc("text,n\n12,12");
        let mut schema = ColumnSchema::new(&d.column_ids()[1], "n", LogicalType::Integer);
        schema.validation_mode = ValidationMode::Strict;
        d.set_column_schema(schema);
        assert!(apply_replacement(&mut d, &opts("12"), "abc").is_err());
        assert_eq!(d.rows()[0], ["12", "12"]);
        assert!(!d.can_undo());
    }

    #[test]
    fn scoped_to_selection() {
        let d = doc("a,b,c\nx,x,x\nx,x,x");
        let o = FindOptions {
            query: "x".into(),
            selection: Some(CellRect {
                x: 0,
                y: 0,
                width: 1,
                height: 2,
            }),
            ..Default::default()
        };
        let m = find(&d, &o).unwrap();
        assert_eq!(m.len(), 2);
        assert!(m.iter().all(|hit| hit.col == 0));
    }
}
