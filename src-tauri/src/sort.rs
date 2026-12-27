//! Multi-key row comparison used by [`crate::document::Document::sort`].

use std::cmp::Ordering;

use crate::document::Document;
use crate::dto::SortKey;
use crate::error::{AppError, AppResult};
use crate::schema::{self, CellState, ColumnSchema, LogicalType, TypedValue};

/// Indexed, columnar and database rows are borrowed only during the visit.
/// Keep their key text contiguously, with a single end offset per cell.
pub(crate) fn sort_streamed(
    doc: &Document,
    selection: Option<&[usize]>,
    keys: &[SortKey],
    schemas: &[Option<ColumnSchema>],
) -> AppResult<Vec<usize>> {
    let count = selection.map_or_else(|| doc.n_rows(), <[usize]>::len);
    let unavailable = || AppError::invalid("not enough memory to sort the selected rows");
    let capacity = count
        .checked_mul(keys.len())
        .and_then(|n| n.checked_add(1))
        .ok_or_else(unavailable)?;
    let mut order = Vec::new();
    order.try_reserve_exact(count).map_err(|_| unavailable())?;
    let mut offsets = Vec::new();
    offsets
        .try_reserve_exact(capacity)
        .map_err(|_| unavailable())?;
    offsets.push(0);
    let mut text = String::new();
    let mut extract = |_, row: &[String]| {
        for key in keys {
            if let Some(value) = row.get(key.column) {
                text.try_reserve(value.len()).map_err(|_| unavailable())?;
                text.push_str(value);
            }
            offsets.push(text.len());
        }
        Ok(true)
    };
    if let Some(rows) = selection {
        doc.visit_rows_at(rows, &mut extract)?;
    } else {
        doc.visit_rows(0..count, &mut extract)?;
    }
    if offsets.len() != capacity {
        return Err(AppError::invalid("row count changed while sorting"));
    }

    // The visitor emits rows in the requested order, including duplicates.
    // Sort those positions stably before mapping back to absolute row IDs.
    order.extend(0..count);
    let cell = |row: usize, key: usize| {
        let index = row * keys.len() + key;
        &text[offsets[index]..offsets[index + 1]]
    };
    sort_by_cells(
        &mut order,
        keys,
        schemas,
        cell,
        Some(std::convert::identity),
    );
    if let Some(rows) = selection {
        for pos in &mut order {
            *pos = rows[*pos];
        }
    }
    Ok(order)
}

/// Sort the permutation, never the document rows themselves. Parse the
/// leading key once per row; later keys are needed only for ties.
pub(crate) fn sort_indices<'a, I: Copy>(
    order: &mut [I],
    row: impl Fn(I) -> &'a [String],
    keys: &[SortKey],
    schemas: &[Option<ColumnSchema>],
) {
    let cell = |i, key: usize| {
        row(i)
            .get(keys[key].column)
            .map(String::as_str)
            .unwrap_or("")
    };
    sort_by_cells(order, keys, schemas, cell, None);
}

/// The accessor takes a row position and a position within the sort keys.
fn sort_by_cells<'a, I: Copy>(
    order: &mut [I],
    keys: &[SortKey],
    schemas: &[Option<ColumnSchema>],
    cell: impl Fn(I, usize) -> &'a str,
    position: Option<fn(I) -> usize>,
) {
    let Some((first, rest)) = keys.split_first() else {
        return;
    };
    if order.len() < 2 {
        return;
    }
    let primary = |i| cell(i, 0);
    let compare_from =
        |i, j, start| compare_keys(keys, schemas, start, |k| (cell(i, k), cell(j, k)));
    let compare = |ord: Ordering, i, j| {
        let ord = if first.descending { ord.reverse() } else { ord };
        if ord.is_eq() && !rest.is_empty() {
            compare_from(i, j, 1)
        } else {
            ord
        }
    };
    let cached = match schemas.first().and_then(Option::as_ref) {
        None => sort_cached(
            order,
            |i| (heuristic(primary(i)), 0),
            |(a, i), (b, j)| compare(a.partial_cmp(b).expect("finite numbers"), *i, *j),
        ),
        // JSON trees have no bounded per-cell representation. The other
        // variants can account for every string held in the key cache.
        Some(s) if s.logical_type != LogicalType::Json => {
            let classify = |raw: &str| {
                let state = schema::classify(Some(raw), s);
                let extra = match &state {
                    CellState::Valid(TypedValue::Decimal(d)) => d.digits.capacity(),
                    CellState::Valid(TypedValue::Text(v) | TypedValue::Uuid(v))
                    | CellState::Invalid(v) => v.capacity(),
                    _ => 0,
                };
                (state, extra)
            };
            if let Some(index) = position {
                // Dense positions into streamed keys can index states directly.
                // Move only indices, avoiding another full buffer of typed values
                // for the stable sort's scratch space.
                if let Some(states) = cached_keys(order, |i| classify(primary(i))) {
                    let value = |i| (&states[index(i)], primary(i));
                    order.sort_by(|&i, &j| {
                        compare(schema::compare_classified(value(i), value(j)), i, j)
                    });
                    return;
                }
                false
            } else {
                sort_cached(
                    order,
                    |i| {
                        let raw = primary(i);
                        let (state, extra) = classify(raw);
                        ((state, raw), extra)
                    },
                    |((a, av), i), ((b, bv), j)| {
                        compare(schema::compare_classified((a, av), (b, bv)), *i, *j)
                    },
                )
            }
        }
        _ => false,
    };
    if !cached {
        order.sort_by(|&i, &j| compare_from(i, j, 0));
    }
}

/// Cap auxiliary storage independently of file size. A larger sort or an
/// unavailable allocation uses the original stable index comparator.
fn cached_keys<I: Copy, K>(order: &[I], key: impl Fn(I) -> (K, usize)) -> Option<Vec<K>> {
    const MAX_CACHE_BYTES: usize = 32 * 1024 * 1024;
    let mut cache = Vec::new();
    let mut bytes = order.len().saturating_mul(size_of::<K>());
    if bytes > MAX_CACHE_BYTES || cache.try_reserve_exact(order.len()).is_err() {
        return None;
    }
    for &i in order.iter() {
        let (value, extra) = key(i);
        bytes = bytes.saturating_add(extra);
        if bytes > MAX_CACHE_BYTES {
            return None;
        }
        cache.push(value);
    }
    Some(cache)
}

fn sort_cached<I: Copy, K>(
    order: &mut [I],
    key: impl Fn(I) -> (K, usize),
    compare: impl Fn(&(K, I), &(K, I)) -> Ordering,
) -> bool {
    let Some(mut cache) = cached_keys(order, |i| {
        let (value, extra) = key(i);
        ((value, i), extra)
    }) else {
        return false;
    };
    cache.sort_by(compare);
    for (slot, (_, i)) in order.iter_mut().zip(cache) {
        *slot = i;
    }
    true
}

/// Compare two rows by an ordered list of sort keys, where a key whose
/// column has a DECLARED schema (F31)
/// compares in typed order instead of the text/f64 heuristics: integers as
/// i128, decimals exactly, dates chronologically, text lexicographically.
/// Null-ish cells (empty or a configured null token) sort first ascending and
/// invalid cells last — see [`crate::schema::compare_cells`]. `schemas` runs
/// parallel to `keys` (missing/`None` entries keep the heuristic order).
fn compare_keys<'a>(
    keys: &[SortKey],
    schemas: &[Option<ColumnSchema>],
    start: usize,
    cells: impl Fn(usize) -> (&'a str, &'a str),
) -> Ordering {
    for (i, key) in keys.iter().enumerate().skip(start) {
        let (av, bv) = cells(i);
        let mut ord = match schemas.get(i).and_then(Option::as_ref) {
            Some(schema) => crate::schema::compare_cells(schema, av, bv),
            None => compare_values(av, bv),
        };
        if key.descending {
            ord = ord.reverse();
        }
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

// Variant order is the ordering across mixed cells. Numeric ties (such as
// "02" and "2") preserve their relative order, unlike declared typed ties.
#[derive(PartialEq, PartialOrd)]
enum Heuristic<'a> {
    Blank(&'a str),
    Number(f64),
    Text(&'a str),
}

fn heuristic(cell: &str) -> Heuristic<'_> {
    if cell.trim().is_empty() {
        Heuristic::Blank(cell)
    } else if let Some(n) = crate::analyze::as_number(cell) {
        Heuristic::Number(n)
    } else {
        Heuristic::Text(cell)
    }
}

fn compare_values(a: &str, b: &str) -> Ordering {
    heuristic(a)
        .partial_cmp(&heuristic(b))
        .expect("finite numbers")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    fn compare_rows_schema(
        a: &[String],
        b: &[String],
        keys: &[SortKey],
        schemas: &[Option<ColumnSchema>],
    ) -> Ordering {
        compare_keys(keys, schemas, 0, |i| {
            let col = keys[i].column;
            (
                a.get(col).map(String::as_str).unwrap_or(""),
                b.get(col).map(String::as_str).unwrap_or(""),
            )
        })
    }

    /// The schema-less (heuristic) order the pre-F31 tests exercise.
    fn compare_rows(a: &[String], b: &[String], keys: &[SortKey]) -> Ordering {
        compare_rows_schema(a, b, keys, &[])
    }

    #[test]
    fn cached_orders_match_the_stable_comparator_with_raw_ties_and_secondary_keys() {
        let rows = [
            row(&["2", "10"]),
            row(&["02", "9"]),
            row(&["2", "3"]),
            row(&["NULL", "2"]),
            row(&[""]),
            row(&[" "]),
            row(&["-0"]),
            row(&["0"]),
            row(&["9007199254740993"]),
            row(&["9007199254740992"]),
            row(&["nan"]),
            row(&["inf"]),
            row(&["true"]),
            row(&["False"]),
            row(&["2024-03-01"]),
            row(&["2024-02-29T23:00:00-02:00"]),
            row(&["2024-03-01T00:00:00Z"]),
            row(&["2", "3"]),
            row(&[]),
        ];
        for ty in [
            None,
            Some(LogicalType::Integer),
            Some(LogicalType::Decimal),
            Some(LogicalType::Float),
            Some(LogicalType::Boolean),
            Some(LogicalType::Date),
            Some(LogicalType::Datetime),
            Some(LogicalType::Text),
            Some(LogicalType::Json),
        ] {
            let schemas = [
                ty.map(|t| {
                    let mut s = ColumnSchema::new("c0", "first", t);
                    s.null_tokens.push("NULL".into());
                    s
                }),
                Some(ColumnSchema::new("c1", "next", LogicalType::Integer)),
            ];
            for descending in [true, false] {
                let keys = [
                    SortKey {
                        column: 0,
                        descending,
                    },
                    SortKey {
                        column: 1,
                        descending: !descending,
                    },
                ];
                for keys in [&keys[..1], &keys[..]] {
                    let mut actual: Vec<_> = (0..rows.len()).rev().collect();
                    let mut expected = actual.clone();
                    expected
                        .sort_by(|&a, &b| compare_rows_schema(&rows[a], &rows[b], keys, &schemas));
                    sort_indices(&mut actual, |i| &rows[i], keys, &schemas);
                    assert_eq!(actual, expected, "{ty:?}, {keys:?}");
                }
            }
        }
    }

    #[test]
    fn oversized_cache_falls_back_before_materializing_any_keys() {
        let mut order = vec![42_u8; 65_536];
        let cached = sort_cached(
            &mut order,
            |_| -> ([u8; 512], usize) { panic!("oversized cache") },
            |_, _| Ordering::Equal,
        );
        assert!(!cached);
        assert!(order.iter().all(|&i| i == 42));
    }

    #[test]
    fn abandoning_a_cache_preserves_the_original_permutation() {
        let mut order = [2, 1, 0];
        let cached = sort_cached(
            &mut order,
            |i| (i, if i == 0 { usize::MAX } else { 0 }),
            |a, b| a.cmp(b),
        );
        assert!(!cached);
        assert_eq!(order, [2, 1, 0]);
    }

    #[test]
    fn numeric_when_both_numeric() {
        let keys = [SortKey {
            column: 0,
            descending: false,
        }];
        // "9" vs "10": numeric => 9 < 10 (lexicographic would say "10" < "9").
        assert_eq!(
            compare_rows(&row(&["9"]), &row(&["10"]), &keys),
            Ordering::Less
        );
    }

    #[test]
    fn lexicographic_when_text() {
        let keys = [SortKey {
            column: 0,
            descending: false,
        }];
        assert_eq!(
            compare_rows(&row(&["apple"]), &row(&["banana"]), &keys),
            Ordering::Less
        );
    }

    #[test]
    fn mixed_number_and_text_comparisons_are_transitive() {
        // Comparing the numeric pair as numbers and the others as text used
        // to form a cycle: 2 < 11 < 1a < 2. Rust sorting may panic on this.
        let values = ["", " ", "2", "02", "11", "1a", "nan", "inf", "apple"];
        for a in values {
            for b in values {
                for c in values {
                    if compare_values(a, b).is_le() && compare_values(b, c).is_le() {
                        assert!(compare_values(a, c).is_le(), "{a:?} <= {b:?} <= {c:?}");
                    }
                }
            }
        }
        assert!(compare_values("", "-10").is_lt());
        assert!(compare_values("2", "1a").is_lt());
    }

    #[test]
    fn descending_reverses() {
        let keys = [SortKey {
            column: 0,
            descending: true,
        }];
        assert_eq!(
            compare_rows(&row(&["1"]), &row(&["2"]), &keys),
            Ordering::Greater
        );
    }

    #[test]
    fn nan_and_inf_text_sorts_lexicographically() {
        let keys = [SortKey {
            column: 0,
            descending: false,
        }];
        // "nan"/"inf" parse as f64 but must NOT take the numeric path (NaN would
        // break ordering). They compare as text instead.
        assert_eq!(
            compare_rows(&row(&["inf"]), &row(&["apple"]), &keys),
            Ordering::Greater // 'i' > 'a' lexicographically
        );
        // A literal "nan" must compare consistently (text), not pin as Equal.
        assert_ne!(
            compare_rows(&row(&["nan"]), &row(&["1"]), &keys),
            Ordering::Equal
        );
    }

    #[test]
    fn secondary_key_breaks_ties() {
        let keys = [
            SortKey {
                column: 0,
                descending: false,
            },
            SortKey {
                column: 1,
                descending: false,
            },
        ];
        assert_eq!(
            compare_rows(&row(&["a", "2"]), &row(&["a", "1"]), &keys),
            Ordering::Greater
        );
    }
}
