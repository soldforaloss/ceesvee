//! Paste Special (F14): parse clipboard text into a block, apply the
//! selected block transforms (transpose, trim, pattern repeat), and compute
//! a preview — all without touching the document. The actual mutation goes
//! through [`crate::document::Document::paste`] as ONE undo step.

use serde::{Deserialize, Serialize};

use crate::delimiter;
use crate::document::Document;
use crate::error::{AppError, AppResult};

/// WebView2 supplies an already decoded grid. WebKitGTK's native clipboard
/// supplies spreadsheet text. Ordinary paste always treats commas as data.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum PasteBlock {
    Cells(Vec<Vec<String>>),
    Tsv(String),
}

impl PasteBlock {
    pub fn into_cells(self) -> AppResult<Vec<Vec<String>>> {
        match self {
            Self::Cells(cells) => {
                if cells.iter().flatten().any(|s| s.contains('\0')) {
                    return Err(AppError::invalid("the clipboard contains a NUL character"));
                }
                Ok(cells)
            }
            Self::Tsv(text) => clipboard_records(&text, b'\t'),
        }
    }
}

/// The CSV reader skips empty records. In a spreadsheet, each one occupies
/// a row. Inspect only the gap before each record, leaving quoted fields and
/// their embedded line breaks entirely to the CSV reader.
fn clipboard_records(text: &str, delimiter: u8) -> AppResult<Vec<Vec<String>>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    if text.is_empty() {
        return Err(AppError::invalid("the clipboard is empty"));
    }
    if text.contains('\0') {
        return Err(AppError::invalid("the clipboard contains a NUL character"));
    }
    let bytes = text.as_bytes();
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .has_headers(false)
        .flexible(true)
        .from_reader(bytes);
    let mut rows = Vec::new();
    let mut record = csv::StringRecord::new();
    loop {
        let mut start = reader.position().byte() as usize;
        // csv reports the position between CR and LF for CRLF records.
        if start > 0 && bytes[start - 1] == b'\r' && bytes.get(start) == Some(&b'\n') {
            start += 1;
        }
        let mut rest = &bytes[start..];
        while let Some((&end @ (b'\r' | b'\n'), tail)) = rest.split_first() {
            rows.push(vec![String::new()]);
            rest = if end == b'\r' {
                tail.strip_prefix(b"\n").unwrap_or(tail)
            } else {
                tail
            };
        }
        if !reader.read_record(&mut record)? {
            break;
        }
        rows.push(record.iter().map(str::to_owned).collect());
    }
    Ok(rows)
}

/// How pasted rows land in the document.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PasteMode {
    /// Write over cells starting at the anchor, growing the grid as needed.
    #[default]
    Overwrite,
    /// Insert the block as NEW rows at the anchor row.
    InsertRows,
}

/// Options for a Paste Special operation (a closed, validated set).
#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteOptions {
    pub mode: PasteMode,
    /// Swap rows and columns before pasting.
    #[serde(default)]
    pub transpose: bool,
    /// Blank source cells leave the destination cell untouched (overwrite
    /// mode only).
    #[serde(default)]
    pub skip_blanks: bool,
    /// Trim whitespace from every incoming cell.
    #[serde(default)]
    pub trim: bool,
    /// Tile a smaller block across the selected destination rectangle.
    #[serde(default)]
    pub repeat_to_fill: bool,
    /// Use the first pasted row as HEADER names for the target columns.
    #[serde(default)]
    pub first_row_headers: bool,
    /// Visible columns in display order, omitted for the natural layout.
    pub columns: Option<Vec<usize>>,
}

/// What the preview reports before anything mutates.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastePreview {
    /// Block dimensions after all transforms.
    pub rows: usize,
    pub cols: usize,
    /// Destination rectangle (display coordinates, before growth).
    pub target_row: usize,
    pub target_col: usize,
    /// Rows/columns the paste would ADD to the document.
    pub added_rows: usize,
    pub added_cols: usize,
    /// Header names that would change (first-row-headers mode).
    pub header_changes: Vec<String>,
    /// First rows of the final block, for the dialog.
    pub sample: Vec<Vec<String>>,
    pub warnings: Vec<String>,
}

/// Parse clipboard text into a rectangular block. Tab-delimited content
/// (Excel) is detected first; otherwise the standard sniffer runs. Quoted
/// fields, embedded newlines, and CRLF are handled by the CSV parser.
pub fn parse_clipboard(text: &str) -> AppResult<Vec<Vec<String>>> {
    let mut rows = clipboard_records(text, delimiter::detect_clipboard(text))?;
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    crate::parse::pad_records(&mut rows, width)?;
    Ok(rows)
}

/// Apply the pure block transforms in a fixed order: trim, then transpose,
/// then pattern-repeat over the destination selection.
pub fn transform_block(
    mut block: Vec<Vec<String>>,
    options: &PasteOptions,
    selection_rows: usize,
    selection_cols: usize,
) -> AppResult<Vec<Vec<String>>> {
    if options.trim {
        for row in &mut block {
            for cell in row {
                let trimmed = cell.trim();
                if trimmed.len() != cell.len() {
                    *cell = trimmed.to_string();
                }
            }
        }
    }
    if options.transpose {
        block = transpose(block);
    }
    if options.repeat_to_fill && !block.is_empty() {
        let block_rows = block.len();
        let block_cols = block.iter().map(Vec::len).max().unwrap_or(0);
        if block_cols == 0 {
            return Err(AppError::invalid("the clipboard contains no columns"));
        }
        // Only tile when the selection is strictly larger in some dimension
        // AND divisible-ish tiling makes sense; partial tiles are cut off.
        let out_rows = selection_rows.max(block_rows);
        let out_cols = selection_cols.max(block_cols);
        if out_rows > block_rows || out_cols > block_cols {
            // A single cell can be tiled millions of times. Include the
            // repeated text, not just the dimensions, before allocating.
            let mut bytes = out_rows.saturating_mul(
                size_of::<Vec<String>>()
                    .saturating_add(out_cols.saturating_mul(size_of::<String>())),
            );
            for (r, row) in block.iter().enumerate() {
                for (c, cell) in row.iter().enumerate() {
                    let repeats = (out_rows - r)
                        .div_ceil(block_rows)
                        .saturating_mul((out_cols - c).div_ceil(block_cols));
                    bytes = bytes.saturating_add(cell.len().saturating_mul(repeats));
                }
            }
            if bytes as u64 > crate::index::MEMORY_DECISION_THRESHOLD {
                return Err(AppError::invalid(
                    "repeating the clipboard would use over 1 GiB",
                ));
            }
            let mut tiled = Vec::with_capacity(out_rows);
            for r in 0..out_rows {
                let src_row = &block[r % block_rows];
                let mut row = Vec::with_capacity(out_cols);
                for c in 0..out_cols {
                    row.push(src_row.get(c % block_cols).cloned().unwrap_or_default());
                }
                tiled.push(row);
            }
            block = tiled;
        }
    }
    Ok(block)
}

fn transpose(block: Vec<Vec<String>>) -> Vec<Vec<String>> {
    let rows = block.len();
    let cols = block.iter().map(Vec::len).max().unwrap_or(0);
    let mut out = vec![vec![String::new(); rows]; cols];
    for (r, row) in block.into_iter().enumerate() {
        for (c, cell) in row.into_iter().enumerate() {
            out[c][r] = cell;
        }
    }
    out
}

/// Resolve the same destination for preview and commit. A block wider
/// than the view grows the document at the end, past any hidden columns.
pub struct Target {
    pub columns: Vec<usize>,
    pub added_cols: usize,
    pub insert_at: usize,
    pub added_rows: usize,
}

pub fn target(
    doc: &Document,
    options: &PasteOptions,
    anchor_row: usize,
    anchor_col: usize,
    rows: usize,
    cols: usize,
) -> AppResult<Target> {
    let anchor = doc
        .display_to_abs_insert(anchor_row)
        .ok_or_else(|| AppError::invalid("row index out of range"))?;
    let visible_cols = if let Some(mapping) = &options.columns {
        let mut seen = std::collections::HashSet::new();
        if mapping
            .iter()
            .any(|&c| c >= doc.n_cols() || !seen.insert(c))
        {
            return Err(AppError::invalid("invalid visible column order"));
        }
        mapping.len()
    } else {
        doc.n_cols()
    };
    if anchor_col >= visible_cols {
        return Err(AppError::invalid("column index out of range"));
    }
    let added_cols = cols.saturating_sub(visible_cols - anchor_col);
    let (insert_at, added_rows) = match options.mode {
        PasteMode::Overwrite => (
            doc.n_rows(),
            rows.saturating_sub(doc.visible_len() - anchor_row),
        ),
        PasteMode::InsertRows => (anchor, rows),
    };
    let extra_cells = added_cols
        .saturating_mul(doc.n_rows().saturating_add(1))
        .saturating_add(
            added_rows.saturating_mul(doc.n_cols().saturating_add(added_cols).saturating_add(1)),
        );
    if extra_cells.saturating_mul(size_of::<String>()) as u64
        > crate::index::MEMORY_DECISION_THRESHOLD
    {
        return Err(AppError::invalid(
            "growing the pasted grid would use over 1 GiB",
        ));
    }
    let columns = (anchor_col..anchor_col + cols)
        .map(|c| {
            if c >= visible_cols {
                doc.n_cols() + (c - visible_cols)
            } else {
                options.columns.as_ref().map_or(c, |mapping| mapping[c])
            }
        })
        .collect();
    Ok(Target {
        columns,
        added_cols,
        insert_at,
        added_rows,
    })
}

/// Compute the preview for a paste at a DISPLAY-space anchor.
pub fn preview(
    doc: &Document,
    block: &[Vec<String>],
    options: &PasteOptions,
    anchor_row: usize,
    anchor_col: usize,
) -> AppResult<PastePreview> {
    let mut warnings = Vec::new();
    let data_rows = if options.first_row_headers && !block.is_empty() {
        &block[1..]
    } else {
        block
    };
    let rows = data_rows.len();
    let cols = block.iter().map(Vec::len).max().unwrap_or(0);

    let widths: std::collections::HashSet<usize> = block.iter().map(Vec::len).collect();
    if widths.len() > 1 {
        warnings.push("Rows have differing widths; shorter rows pad with blanks".to_string());
    }

    let target = target(doc, options, anchor_row, anchor_col, rows, cols)?;
    if options.skip_blanks && options.mode == PasteMode::InsertRows {
        warnings.push("Skip blanks has no effect when inserting new rows".to_string());
    }

    let mut header_changes = Vec::new();
    if options.first_row_headers {
        if let Some(first) = block.first() {
            for (i, name) in first.iter().enumerate() {
                let col = target.columns[i];
                let current = doc.headers().get(col);
                if !name.is_empty() && current.map(String::as_str) != Some(name.as_str()) {
                    header_changes.push(format!(
                        "{} → {}",
                        current
                            .cloned()
                            .unwrap_or_else(|| format!("Column {}", col + 1)),
                        name
                    ));
                }
            }
        }
    }

    Ok(PastePreview {
        rows,
        cols,
        target_row: anchor_row,
        target_col: anchor_col,
        added_rows: target.added_rows,
        added_cols: target.added_cols,
        header_changes,
        sample: data_rows.iter().take(10).cloned().collect(),
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::{parse as parse_csv, ParseSettings};

    fn doc(csv: &str) -> Document {
        let parsed = parse_csv(csv.as_bytes(), &ParseSettings::default()).unwrap();
        Document::from_parsed(1, None, parsed, true)
    }

    fn options(mode: PasteMode) -> PasteOptions {
        PasteOptions {
            mode,
            ..Default::default()
        }
    }

    #[test]
    fn ordinary_clipboard_preserves_commas_empty_cells_and_quoted_line_breaks() {
        let plain = PasteBlock::Tsv("a,b\tc\r\n\r\nd\t\r\n".into())
            .into_cells()
            .unwrap();
        assert_eq!(plain, vec![vec!["a,b", "c"], vec![""], vec!["d", ""]]);
        let quoted = PasteBlock::Tsv("\"one\ntwo\"\t\"x\ty\"\r\n".into())
            .into_cells()
            .unwrap();
        assert_eq!(quoted, vec![vec!["one\ntwo", "x\ty"]]);
        let block: PasteBlock = serde_json::from_str(r#"[["hello"]]"#).unwrap();
        assert_eq!(block.into_cells().unwrap(), vec![vec!["hello"]]);
    }

    #[test]
    fn quoted_clipboard_data_keeps_blank_row_positions_in_both_modes() {
        for separator in ["\n", "\r\n", "\r"] {
            let text = ["", "a", "", "\"one\ntwo\"", "", ""].join(separator);
            let expected = vec![vec![""], vec!["a"], vec![""], vec!["one\ntwo"], vec![""]];
            assert_eq!(
                PasteBlock::Tsv(text.clone()).into_cells().unwrap(),
                expected
            );
            assert_eq!(parse_clipboard(&text).unwrap(), expected);
        }
        assert_eq!(
            parse_clipboard("a,b\n\n1,2").unwrap(),
            vec![vec!["a", "b"], vec!["", ""], vec!["1", "2"]]
        );
        assert_eq!(parse_clipboard("\n\n").unwrap(), vec![vec![""], vec![""]]);
    }

    #[test]
    fn clipboard_rejects_nuls_that_prevent_reopening_the_saved_file() {
        assert!(PasteBlock::Tsv("a\0b".into()).into_cells().is_err());
        assert!(PasteBlock::Cells(vec![vec!["a\0b".into()]])
            .into_cells()
            .is_err());
        assert!(parse_clipboard("a\0b").is_err());
    }

    #[test]
    fn cutting_a_reordered_range_clears_only_visible_cells_in_one_step() {
        let mut d = doc("a,b,c\nx,hidden,y\nz,secret,w\n");
        let options = PasteOptions {
            repeat_to_fill: true,
            columns: Some(vec![2, 0]),
            ..Default::default()
        };
        let block = transform_block(parse_clipboard("\"\"").unwrap(), &options, 2, 2).unwrap();
        d.paste(0, 0, block, &options).unwrap();
        assert_eq!(d.rows(), &[vec!["", "hidden", ""], vec!["", "secret", ""]]);
        d.undo().unwrap();
        assert_eq!(
            d.rows(),
            &[vec!["x", "hidden", "y"], vec!["z", "secret", "w"]]
        );
        assert!(!d.is_dirty());
    }

    #[test]
    fn clipboard_prefers_tabs_and_handles_quotes() {
        let block = parse_clipboard("a\tb\n\"x\ty\"\tz").unwrap();
        assert_eq!(block[0], vec!["a", "b"]);
        assert_eq!(block[1], vec!["x\ty", "z"]);
        let csv = parse_clipboard("a,b\n1,2").unwrap();
        assert_eq!(csv[1], vec!["1", "2"]);
        assert!(parse_clipboard("").is_err());
    }

    #[test]
    fn clipboard_ignores_tabs_inside_quoted_csv_cells() {
        let rows = parse_clipboard("id,note\n1,\"two\twords\"\n").unwrap();
        assert_eq!(rows, vec![vec!["id", "note"], vec!["1", "two\twords"]]);
        let rows = parse_clipboard("a,b,c\td,e,f\n1,2,3\t4,5,6").unwrap();
        assert_eq!(rows[0], vec!["a,b,c", "d,e,f"]);
    }

    #[test]
    fn transpose_swaps_dimensions() {
        let block = vec![
            vec!["a".to_string(), "b".to_string(), "c".to_string()],
            vec!["1".to_string(), "2".to_string(), "3".to_string()],
        ];
        let mut opts = options(PasteMode::Overwrite);
        opts.transpose = true;
        let out = transform_block(block, &opts, 0, 0).unwrap();
        assert_eq!(out.len(), 3);
        assert_eq!(out[0], vec!["a", "1"]);
        assert_eq!(out[2], vec!["c", "3"]);
    }

    #[test]
    fn repeat_tiles_a_smaller_pattern_over_the_selection() {
        let block = vec![vec!["x".to_string()], vec!["y".to_string()]];
        let mut opts = options(PasteMode::Overwrite);
        opts.repeat_to_fill = true;
        let out = transform_block(block, &opts, 5, 2).unwrap();
        assert_eq!(out.len(), 5);
        assert_eq!(out[0], vec!["x", "x"]);
        assert_eq!(out[1], vec!["y", "y"]);
        assert_eq!(out[4], vec!["x", "x"]);
    }

    #[test]
    fn trim_strips_incoming_whitespace_only() {
        let block = vec![vec!["  padded  ".to_string(), "clean".to_string()]];
        let mut opts = options(PasteMode::Overwrite);
        opts.trim = true;
        let out = transform_block(block, &opts, 0, 0).unwrap();
        assert_eq!(out[0], vec!["padded", "clean"]);
    }

    #[test]
    fn preview_reports_only_header_changes_that_will_be_applied() {
        let mut doc = doc("a,b\n1,2\n");
        let mut opt = options(PasteMode::Overwrite);
        opt.first_row_headers = true;
        let block = parse_clipboard("\tname\n3\t4").unwrap();
        let p = preview(&doc, &block, &opt, 0, 0).unwrap();
        assert_eq!(p.header_changes, ["b → name"]);
        doc.paste(0, 0, block, &opt).unwrap();
        assert_eq!(doc.headers(), ["a", "name"]);
    }

    #[test]
    fn preview_reports_growth_and_header_changes_without_mutation() {
        let d = doc("a,b\n1,2\n3,4");
        let revision = d.revision();
        let block = vec![
            vec!["NewA".to_string(), "NewB".to_string(), "NewC".to_string()],
            vec!["x".to_string(), "y".to_string(), "z".to_string()],
            vec!["p".to_string(), "q".to_string(), "r".to_string()],
        ];
        let mut opts = options(PasteMode::Overwrite);
        opts.first_row_headers = true;
        let p = preview(&d, &block, &opts, 1, 0).unwrap();
        assert_eq!(p.rows, 2); // header row consumed
        assert_eq!(p.cols, 3);
        assert_eq!(p.added_rows, 1); // rows 1..3 exist? doc has 2 data rows; anchor 1 + 2 rows = 3 -> +1
        assert_eq!(p.added_cols, 1);
        assert_eq!(p.header_changes.len(), 3);
        assert_eq!(d.revision(), revision, "preview never mutates");
    }

    #[test]
    fn preview_and_paste_respect_hidden_columns_and_filtered_rows_during_growth() {
        let mut d = doc("a,b,c\n1,hidden,3\n4,also hidden,6\n");
        d.set_filter(vec![1]).unwrap();
        let opts = PasteOptions {
            columns: Some(vec![2, 0]),
            first_row_headers: true,
            ..Default::default()
        };
        let block = parse_clipboard("C\tA\tD\nx\ty\tz\np\tq\tr").unwrap();
        let p = preview(&d, &block, &opts, 0, 0).unwrap();
        assert_eq!(
            (p.target_row, p.target_col, p.added_rows, p.added_cols),
            (0, 0, 1, 1)
        );
        assert_eq!(p.header_changes, ["c → C", "a → A", "Column 4 → D"]);
        d.paste(0, 0, block, &opts).unwrap();
        assert_eq!(d.headers(), ["A", "b", "C", "D"]);
        assert_eq!(d.rows()[0], ["1", "hidden", "3", ""]);
        assert_eq!(d.rows()[1], ["y", "also hidden", "x", "z"]);
        assert_eq!(d.rows()[2], ["q", "", "p", "r"]);
        d.undo().unwrap();
        assert_eq!(d.headers(), ["a", "b", "c"]);
        assert_eq!(d.rows()[1], ["4", "also hidden", "6"]);
        assert!(!d.can_undo());
    }

    #[test]
    fn invalid_projections_and_excessive_expansion_are_rejected_before_allocation() {
        let mut d = doc("a,b\n1,2\n");
        for mapping in [vec![2], vec![1, 1], vec![]] {
            let opts = PasteOptions {
                columns: Some(mapping),
                ..Default::default()
            };
            let block = vec![vec!["x".into()]];
            assert!(preview(&d, &block, &opts, 0, 0).is_err());
            assert!(d.paste(0, 0, block, &opts).is_err());
        }
        let opts = PasteOptions {
            repeat_to_fill: true,
            ..Default::default()
        };
        assert!(transform_block(vec![vec!["x".repeat(1024)]], &opts, 1_100_000, 1).is_err());
        assert!(transform_block(vec![vec![String::new()]], &opts, usize::MAX, usize::MAX).is_err());
        assert!(target(&d, &opts, 0, 0, usize::MAX, 1).is_err());
        assert!(!d.is_dirty());
    }

    #[test]
    fn insert_mode_preview_counts_all_rows_as_added() {
        let d = doc("a\n1");
        let block = vec![vec!["x".to_string()], vec!["y".to_string()]];
        let p = preview(&d, &block, &options(PasteMode::InsertRows), 0, 0).unwrap();
        assert_eq!(p.added_rows, 2);
        assert_eq!(p.added_cols, 0);
    }
}
