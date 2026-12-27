//! Persisted application settings (F08): named file profiles plus safe UI
//! preferences, stored as versioned JSON in the Tauri application-data
//! directory. SQL history can contain sensitive query text and parameters
//! and is only returned by the dedicated history command.
//!
//! Corrupt or unreadable settings fail safely: the broken file is preserved
//! as a `.corrupt` backup and defaults are returned, so one bad write can
//! never brick the app or silently discard the user's profiles.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::document::Document;
use crate::dto::BackupPolicy;
use crate::error::{AppError, AppResult};
use crate::{analyze, save};

pub const SETTINGS_FILE: &str = "settings.json";
pub const SETTINGS_VERSION: u32 = 1;

/// How a profile decides whether it applies to a file path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProfileMatch {
    ExactPath { path: String },
    Directory { directory: String },
    Extension { extension: String },
    Glob { pattern: String },
}

/// Expected data type for a named column, checked by profile validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExpectedType {
    Number,
    Date,
    Bool,
    Text,
}

/// A regex a named column's non-blank values must fully match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegexRule {
    pub column: String,
    pub pattern: String,
}

/// Numeric bounds for a named column (dates can be validated by regex/type).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeRule {
    pub column: String,
    pub min: Option<f64>,
    pub max: Option<f64>,
}

/// One key of a named view's non-destructive sort (F12), by stable column ID
/// so it survives renames AND reorders.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewSortKey {
    pub column_id: String,
    #[serde(default)]
    pub descending: bool,
}

/// A named, reusable, NON-DESTRUCTIVE way of looking at a matching document
/// (F12): row filter + view sort + column layout. Columns are referenced by
/// stable logical IDs (`DocumentMeta::column_ids`); the filter keeps its
/// column indices but carries the ID snapshot they were saved against, so the
/// front end can remap (or warn recoverably) when the structure changed.
/// Applying a view never mutates data and never marks a document dirty.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedView {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub filter: Option<crate::dto::FilterGroup>,
    /// Column IDs at save time, positionally aligned with the document the
    /// filter's indices refer to (used to remap after structural edits).
    #[serde(default)]
    pub filter_column_ids: Vec<String>,
    #[serde(default)]
    pub sort_keys: Vec<ViewSortKey>,
    #[serde(default)]
    pub hidden_column_ids: Vec<String>,
    /// Arbitrary pinned columns (not just a leading count), in pin order.
    #[serde(default)]
    pub pinned_column_ids: Vec<String>,
    /// Display order for unpinned columns; IDs not listed keep file order.
    #[serde(default)]
    pub column_order: Vec<String>,
    /// Column widths in px, keyed by column ID.
    #[serde(default)]
    pub column_widths: std::collections::HashMap<String, f64>,
    #[serde(default)]
    pub wrap_text: bool,
    /// F42: conditional-highlighting rules saved with this view (view-only
    /// decoration; carries no cell data).
    #[serde(default)]
    pub highlight_rules: Vec<crate::highlight::HighlightRule>,
    /// F39: multi-facet exploration configuration saved with this view — the
    /// active facet panels, their selections and (non-computational) panel
    /// layout. Faceting is non-destructive, so this carries no cell data;
    /// restoring a view re-applies the facets exactly. `None` = no facets saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facets: Option<crate::facets::FacetConfig>,
}

/// A reusable description of a recurring file format.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileProfile {
    pub id: String,
    pub name: String,
    pub matcher: ProfileMatch,
    /// Whether a matching file is reparsed with these settings automatically
    /// (clean documents only — a dirty document is never silently reparsed).
    #[serde(default)]
    pub auto_apply: bool,

    // Parse settings.
    pub delimiter: Option<String>,
    pub encoding: Option<String>,
    pub has_header_row: Option<bool>,

    /// Default export options offered when exporting a matching document.
    #[serde(default)]
    pub default_export: Option<crate::dto::ExportOptions>,

    // Validation rules (all optional).
    /// Expected column names; with `enforce_order`, also their order.
    #[serde(default)]
    pub expected_columns: Vec<String>,
    #[serde(default)]
    pub enforce_order: bool,
    #[serde(default)]
    pub expected_types: Vec<(String, ExpectedType)>,
    #[serde(default)]
    pub required_columns: Vec<String>,
    #[serde(default)]
    pub unique_columns: Vec<String>,
    #[serde(default)]
    pub regex_rules: Vec<RegexRule>,
    #[serde(default)]
    pub range_rules: Vec<RangeRule>,

    /// F26: user overrides of detected semantic types, keyed by column name
    /// so they survive rescans and reopened files. `FreeText` forces a column
    /// back to plain text regardless of what detection says.
    #[serde(default)]
    pub semantic_types: Vec<(String, crate::semantic::SemanticType)>,

    /// F27: cross-column validation rules (closed DTO set, columns by name).
    #[serde(default)]
    pub cross_rules: Vec<crate::crossval::CrossRule>,

    /// F12: named views saved for matching files.
    #[serde(default)]
    pub named_views: Vec<NamedView>,
    /// F12: the view last applied to a matching file, restored on reopen.
    #[serde(default)]
    pub last_view_id: Option<String>,

    /// F38: required data-dictionary documentation. Each rule names the columns
    /// it covers (empty = every column) and the dictionary fields that must be
    /// populated; a gap surfaces as an ordinary `missingDocumentation`
    /// validation issue.
    #[serde(default)]
    pub required_documentation: Vec<crate::dictionary::RequiredDocumentation>,

    /// F42: conditional-highlighting rules applied to matching files (view-only
    /// decoration; carries no cell data).
    #[serde(default)]
    pub highlight_rules: Vec<crate::highlight::HighlightRule>,
}

/// The persisted settings document.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub version: u32,
    #[serde(default)]
    pub profiles: Vec<FileProfile>,
    /// F11: user shortcut overrides, keyed by stable command id. A `null`
    /// value unbinds the command; a missing key keeps its default shortcut.
    /// Bindings use the normalized `mod+shift+k` syntax owned by the front
    /// end — the backend only persists them.
    #[serde(default)]
    pub shortcut_overrides: std::collections::HashMap<String, Option<String>>,
    /// F16: OPT-IN crash-recovery journaling (journals may contain edited
    /// cell values; the UI shows a privacy disclosure).
    #[serde(default)]
    pub recovery_enabled: bool,
    /// F16: journals older than this are swept at startup.
    #[serde(default = "default_recovery_retention")]
    pub recovery_retention_days: u32,
    /// F41: when navigating between records with unsaved field edits, save the
    /// draft automatically instead of prompting. A strict-invalid draft still
    /// prompts (it cannot be committed). Persisted here so the record form's
    /// checkbox survives a restart / settings reload, like every other pref.
    #[serde(default)]
    pub auto_save_record_on_navigate: bool,
    /// F36: SQL workspace query history, most recent first, capped at
    /// [`crate::sql_workspace::SQL_HISTORY_CAP`]. Entries are DATA — loading
    /// them never prepares or executes anything; re-running is always an
    /// explicit user action.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sql_history: Vec<crate::sql_workspace::SqlHistoryEntry>,
}

fn default_recovery_retention() -> u32 {
    7
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            version: SETTINGS_VERSION,
            profiles: Vec::new(),
            shortcut_overrides: std::collections::HashMap::new(),
            recovery_enabled: false,
            recovery_retention_days: default_recovery_retention(),
            auto_save_record_on_navigate: false,
            sql_history: Vec::new(),
        }
    }
}

/// Load settings from `dir`, returning defaults when the file is missing.
/// A file that exists but cannot be parsed is moved aside to
/// `settings.json.corrupt` (preserving the user's data for manual recovery)
/// and defaults are returned.
pub fn load_settings(dir: &Path) -> AppSettings {
    let path = dir.join(SETTINGS_FILE);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return AppSettings::default(),
    };
    match serde_json::from_slice::<AppSettings>(&bytes) {
        Ok(settings) => settings,
        Err(_) => {
            let backup = corrupt_backup_path(&path);
            let _ = std::fs::rename(&path, backup);
            AppSettings::default()
        }
    }
}

/// Keep query text and parameters out of the UI's persisted preferences snapshot.
pub fn load_preferences(dir: &Path) -> AppSettings {
    let mut preferences = load_settings(dir);
    preferences.sql_history.clear();
    preferences
}

/// The UI edits preferences from a startup snapshot. SQL history has its own
/// commands and may have changed or been explicitly cleared since then.
/// Return whether the recovery opt-in changed in this write.
pub fn save_preferences(dir: &Path, mut preferences: AppSettings) -> AppResult<bool> {
    let mut recovery_changed = false;
    update_settings(dir, |current| {
        recovery_changed = current.recovery_enabled != preferences.recovery_enabled;
        preferences.sql_history = std::mem::take(&mut current.sql_history);
        *current = preferences;
    })?;
    Ok(recovery_changed)
}

/// Serialize the whole read/modify/write, including history edits from SQL jobs.
/// Never replace an unreadable file with defaults during a partial update.
pub fn update_settings(dir: &Path, edit: impl FnOnce(&mut AppSettings)) -> AppResult<()> {
    static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = WRITER
        .lock()
        .map_err(|_| AppError::Other("settings lock poisoned".into()))?;
    let mut settings = match std::fs::read(dir.join(SETTINGS_FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| AppError::Other(format!("cannot update invalid settings: {e}")))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => AppSettings::default(),
        Err(e) => return Err(e.into()),
    };
    edit(&mut settings);
    save_settings(dir, &settings)
}

/// Persist settings atomically (via the F03 staging + swap pipeline).
fn save_settings(dir: &Path, settings: &AppSettings) -> AppResult<()> {
    std::fs::create_dir_all(dir)?;
    let json = serde_json::to_vec_pretty(settings)
        .map_err(|e| AppError::Other(format!("settings serialization failed: {e}")))?;
    let path = dir.join(SETTINGS_FILE);
    save::atomic_write(&path, BackupPolicy::None, |file| {
        use std::io::Write;
        file.write_all(&json)?;
        Ok(json.len() as u64)
    })?;
    Ok(())
}

fn corrupt_backup_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".corrupt");
    path.with_file_name(name)
}

// ----- validation ---------------------------------------------------------------

/// One violated rule, with enough context to render and (roughly) locate it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileIssue {
    pub kind: String,
    pub column: Option<String>,
    pub detail: String,
    pub affected_count: usize,
}

/// The outcome of checking a document against a profile's expectations.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileValidation {
    pub profile_id: String,
    pub ok: bool,
    pub issues: Vec<ProfileIssue>,
}

/// Check `doc` against `profile`'s column and data rules. Read-only.
pub fn validate_profile(doc: &Document, profile: &FileProfile) -> AppResult<ProfileValidation> {
    let mut issues: Vec<ProfileIssue> = Vec::new();
    let headers = doc.headers();
    let col_index = |name: &str| headers.iter().position(|h| h == name);

    // Missing / extra / misordered columns.
    if !profile.expected_columns.is_empty() {
        for expected in &profile.expected_columns {
            if col_index(expected).is_none() {
                issues.push(ProfileIssue {
                    kind: "missingColumn".into(),
                    column: Some(expected.clone()),
                    detail: format!("expected column “{expected}” is missing"),
                    affected_count: 1,
                });
            }
        }
        for (i, header) in headers.iter().enumerate() {
            if !profile.expected_columns.iter().any(|e| e == header) {
                issues.push(ProfileIssue {
                    kind: "extraColumn".into(),
                    column: Some(header.clone()),
                    detail: format!("column {} (“{header}”) is not in the profile", i + 1),
                    affected_count: 1,
                });
            }
        }
        if profile.enforce_order {
            let actual_order: Vec<&String> = headers
                .iter()
                .filter(|h| profile.expected_columns.contains(h))
                .collect();
            let expected_order: Vec<&String> = profile
                .expected_columns
                .iter()
                .filter(|e| col_index(e).is_some())
                .collect();
            if actual_order != expected_order {
                issues.push(ProfileIssue {
                    kind: "columnOrder".into(),
                    column: None,
                    detail: "columns are not in the profile's expected order".into(),
                    affected_count: 1,
                });
            }
        }
    }

    for required in &profile.required_columns {
        let Some(c) = col_index(required) else {
            // Missing entirely — covered above when listed in expected_columns;
            // still report so required-only profiles get a clear signal.
            issues.push(ProfileIssue {
                kind: "missingColumn".into(),
                column: Some(required.clone()),
                detail: format!("required column “{required}” is missing"),
                affected_count: 1,
            });
            continue;
        };
        let mut blanks = 0usize;
        doc.visit_rows(0..doc.n_rows(), &mut |_, row| {
            if row[c].trim().is_empty() {
                blanks += 1;
            }
            Ok(true)
        })?;
        if blanks > 0 {
            issues.push(ProfileIssue {
                kind: "requiredBlank".into(),
                column: Some(required.clone()),
                detail: format!("“{required}” has {blanks} blank cell(s) but is required"),
                affected_count: blanks,
            });
        }
    }

    for unique in &profile.unique_columns {
        let Some(c) = col_index(unique) else { continue };
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut dupes = 0usize;
        doc.visit_rows(0..doc.n_rows(), &mut |_, row| {
            if seen.contains(&row[c]) {
                dupes += 1;
            } else {
                seen.insert(row[c].clone());
            }
            Ok(true)
        })?;
        if dupes > 0 {
            issues.push(ProfileIssue {
                kind: "nonUnique".into(),
                column: Some(unique.clone()),
                detail: format!("“{unique}” has {dupes} duplicated value(s) but must be unique"),
                affected_count: dupes,
            });
        }
    }

    for (name, expected) in &profile.expected_types {
        let Some(c) = col_index(name) else { continue };
        let mut bad = 0usize;
        doc.visit_rows(0..doc.n_rows(), &mut |_, row| {
            let cell = row[c].trim();
            if !cell.is_empty() {
                let ok = match expected {
                    ExpectedType::Number => analyze::as_number(cell).is_some(),
                    ExpectedType::Date => analyze::is_date(cell),
                    ExpectedType::Bool => analyze::is_bool(cell),
                    ExpectedType::Text => true,
                };
                if !ok {
                    bad += 1;
                }
            }
            Ok(true)
        })?;
        if bad > 0 {
            issues.push(ProfileIssue {
                kind: "typeMismatch".into(),
                column: Some(name.clone()),
                detail: format!("“{name}” has {bad} cell(s) that are not {expected:?}"),
                affected_count: bad,
            });
        }
    }

    for rule in &profile.regex_rules {
        let Some(c) = col_index(&rule.column) else {
            continue;
        };
        // The rule requires the WHOLE (trimmed) value to match, so anchor the
        // user's pattern; a bare `is_match` would accept any substring hit
        // (e.g. `\d{5}` passing "abc12345xyz").
        let re = regex::Regex::new(&format!("^(?:{})$", rule.pattern))
            .map_err(|e| AppError::invalid(format!("profile regex is invalid: {e}")))?;
        let mut bad = 0usize;
        doc.visit_rows(0..doc.n_rows(), &mut |_, row| {
            let cell = row[c].trim();
            if !cell.is_empty() && !re.is_match(cell) {
                bad += 1;
            }
            Ok(true)
        })?;
        if bad > 0 {
            issues.push(ProfileIssue {
                kind: "regexMismatch".into(),
                column: Some(rule.column.clone()),
                detail: format!(
                    "“{}” has {bad} cell(s) not matching {}",
                    rule.column, rule.pattern
                ),
                affected_count: bad,
            });
        }
    }

    for rule in &profile.range_rules {
        let Some(c) = col_index(&rule.column) else {
            continue;
        };
        let mut bad = 0usize;
        doc.visit_rows(0..doc.n_rows(), &mut |_, row| {
            let cell = row[c].trim();
            if !cell.is_empty() {
                match analyze::as_number(cell) {
                    Some(n) => {
                        if rule.min.is_some_and(|min| n < min)
                            || rule.max.is_some_and(|max| n > max)
                        {
                            bad += 1;
                        }
                    }
                    None => bad += 1,
                }
            }
            Ok(true)
        })?;
        if bad > 0 {
            issues.push(ProfileIssue {
                kind: "outOfRange".into(),
                column: Some(rule.column.clone()),
                detail: format!(
                    "“{}” has {bad} cell(s) outside the allowed range",
                    rule.column
                ),
                affected_count: bad,
            });
        }
    }

    // F38: required data-dictionary documentation. Gaps in a column's
    // documentation surface as ordinary validation issues.
    for gap in crate::dictionary::documentation_gaps(doc, &profile.required_documentation) {
        let missing: Vec<&str> = gap.missing.iter().map(|k| k.label()).collect();
        issues.push(ProfileIssue {
            kind: "missingDocumentation".into(),
            column: Some(gap.column_name.clone()),
            detail: format!(
                "“{}” is missing required documentation: {}",
                gap.column_name,
                missing.join(", ")
            ),
            affected_count: gap.missing.len(),
        });
    }

    Ok(ProfileValidation {
        profile_id: profile.id.clone(),
        ok: issues.is_empty(),
        issues,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::{parse, ParseSettings};

    fn doc_from(csv: &str) -> Document {
        let parsed = parse(csv.as_bytes(), &ParseSettings::default()).unwrap();
        Document::from_parsed(1, None, parsed, true)
    }

    fn profile() -> FileProfile {
        FileProfile {
            id: "p1".into(),
            name: "orders".into(),
            matcher: ProfileMatch::Extension {
                extension: "csv".into(),
            },
            auto_apply: false,
            delimiter: Some(",".into()),
            encoding: None,
            has_header_row: Some(true),
            default_export: None,
            expected_columns: vec!["id".into(), "amount".into(), "email".into()],
            enforce_order: true,
            expected_types: vec![("amount".into(), ExpectedType::Number)],
            required_columns: vec!["id".into()],
            unique_columns: vec!["id".into()],
            regex_rules: vec![RegexRule {
                column: "email".into(),
                pattern: "^[^@]+@[^@]+$".into(),
            }],
            range_rules: vec![RangeRule {
                column: "amount".into(),
                min: Some(0.0),
                max: Some(1000.0),
            }],
            semantic_types: Vec::new(),
            cross_rules: Vec::new(),
            named_views: Vec::new(),
            last_view_id: None,
            required_documentation: Vec::new(),
            highlight_rules: Vec::new(),
        }
    }

    #[test]
    fn named_views_round_trip_and_default_empty() {
        use crate::dto::{Conjunction, FilterCondition, FilterGroup, FilterNode, FilterOp};
        let dir = tempfile::tempdir().unwrap();
        let mut settings = AppSettings::default();
        let mut p = profile();
        assert!(p.named_views.is_empty());
        assert!(p.last_view_id.is_none());

        p.named_views = vec![NamedView {
            id: "v1".into(),
            name: "QA slice".into(),
            filter: Some(FilterGroup {
                conjunction: Conjunction::And,
                nodes: vec![FilterNode::Condition(FilterCondition {
                    column: 1,
                    op: FilterOp::NotEmpty,
                    value: String::new(),
                    case_sensitive: false,
                })],
            }),
            filter_column_ids: vec!["c0".into(), "c1".into()],
            sort_keys: vec![ViewSortKey {
                column_id: "c1".into(),
                descending: true,
            }],
            hidden_column_ids: vec!["c0".into()],
            pinned_column_ids: vec!["c2".into()],
            column_order: vec!["c2".into(), "c1".into()],
            column_widths: std::collections::HashMap::from([("c1".to_string(), 240.0)]),
            wrap_text: true,
            highlight_rules: Vec::new(),
            facets: None,
        }];
        p.last_view_id = Some("v1".into());
        settings.profiles.push(p);
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert_eq!(
            loaded.profiles[0].named_views,
            settings.profiles[0].named_views
        );
        assert_eq!(loaded.profiles[0].last_view_id, Some("v1".to_string()));
    }

    #[test]
    fn cross_rules_round_trip_and_default_empty() {
        use crate::crossval::CrossRule;
        let dir = tempfile::tempdir().unwrap();
        let mut settings = AppSettings::default();
        let mut p = profile();
        assert!(p.cross_rules.is_empty());
        p.cross_rules = vec![CrossRule::ColumnsEqual {
            left: "a".into(),
            right: "b".into(),
            negate: true,
        }];
        settings.profiles.push(p);
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert_eq!(
            loaded.profiles[0].cross_rules,
            settings.profiles[0].cross_rules
        );
    }

    #[test]
    fn highlight_rules_round_trip_and_default_empty() {
        use crate::highlight::{Decoration, HighlightCondition, HighlightRule, HighlightTarget};
        let dir = tempfile::tempdir().unwrap();
        let mut settings = AppSettings::default();
        let mut p = profile();
        // Default empty on both the F08 profile and its F12 views.
        assert!(p.highlight_rules.is_empty());

        let rule = HighlightRule {
            id: "h1".into(),
            name: "non-positive amount".into(),
            condition: HighlightCondition::NumericRange {
                column_id: Some("c1".into()),
                min: None,
                max: Some(0.0),
                inclusive: true,
            },
            target: HighlightTarget::Row,
            priority: 5,
            decoration: Decoration::default(),
            enabled: true,
        };
        p.highlight_rules = vec![rule.clone()];
        p.named_views = vec![NamedView {
            id: "v1".into(),
            name: "flagged".into(),
            filter: None,
            filter_column_ids: Vec::new(),
            sort_keys: Vec::new(),
            hidden_column_ids: Vec::new(),
            pinned_column_ids: Vec::new(),
            column_order: Vec::new(),
            column_widths: std::collections::HashMap::new(),
            wrap_text: false,
            highlight_rules: vec![rule],
            facets: None,
        }];
        settings.profiles.push(p);
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert_eq!(
            loaded.profiles[0].highlight_rules,
            settings.profiles[0].highlight_rules
        );
        assert_eq!(
            loaded.profiles[0].named_views[0].highlight_rules,
            settings.profiles[0].named_views[0].highlight_rules
        );
    }

    #[test]
    fn view_facets_round_trip_and_default_none() {
        use crate::facets::{
            FacetConfig, FacetKind, FacetMode, FacetRange, FacetSelection, FacetSpec,
        };
        let dir = tempfile::tempdir().unwrap();
        let mut settings = AppSettings::default();
        let mut p = profile();

        let mut view = NamedView {
            id: "v1".into(),
            name: "facet slice".into(),
            filter: None,
            filter_column_ids: Vec::new(),
            sort_keys: Vec::new(),
            hidden_column_ids: Vec::new(),
            pinned_column_ids: Vec::new(),
            column_order: Vec::new(),
            column_widths: std::collections::HashMap::new(),
            wrap_text: false,
            highlight_rules: Vec::new(),
            facets: None,
        };
        // Defaults to None (a view without facets saved).
        assert!(view.facets.is_none());

        view.facets = Some(FacetConfig {
            facets: vec![
                FacetSpec {
                    id: "city".into(),
                    kind: FacetKind::Text,
                    column_id: Some("c0".into()),
                    semantic: None,
                    selection: FacetSelection {
                        mode: FacetMode::Include,
                        values: vec!["NYC".into(), "LA".into()],
                        range: FacetRange::default(),
                    },
                    top_n: Some(25),
                    search: None,
                    bins: None,
                    pinned: true,
                    collapsed: false,
                    width: Some(220.0),
                },
                FacetSpec {
                    id: "age".into(),
                    kind: FacetKind::Number,
                    column_id: Some("c1".into()),
                    semantic: None,
                    selection: FacetSelection {
                        mode: FacetMode::Exclude,
                        values: Vec::new(),
                        range: FacetRange {
                            min: Some("18".into()),
                            max: Some("65".into()),
                        },
                    },
                    top_n: None,
                    search: None,
                    bins: Some(12),
                    pinned: false,
                    collapsed: true,
                    width: None,
                },
            ],
        });
        p.named_views = vec![view];
        settings.profiles.push(p);
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert_eq!(
            loaded.profiles[0].named_views[0].facets,
            settings.profiles[0].named_views[0].facets
        );
    }

    #[test]
    fn semantic_overrides_round_trip_and_default_empty() {
        use crate::semantic::SemanticType;
        let dir = tempfile::tempdir().unwrap();
        // A pre-F26 profile (no semanticTypes key) still loads, empty.
        std::fs::write(
            dir.path().join(SETTINGS_FILE),
            br#"{"version":1,"profiles":[{"id":"p","name":"n",
                 "matcher":{"type":"extension","extension":"csv"},
                 "delimiter":null,"encoding":null,"hasHeaderRow":null}]}"#,
        )
        .unwrap();
        let mut settings = load_settings(dir.path());
        assert!(settings.profiles[0].semantic_types.is_empty());

        // Overrides persist across save/load (they survive rescans by
        // keying on the column NAME, not its position).
        settings.profiles[0].semantic_types = vec![
            ("email".into(), SemanticType::Email),
            ("notes".into(), SemanticType::FreeText),
        ];
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert_eq!(
            loaded.profiles[0].semantic_types,
            vec![
                ("email".into(), SemanticType::Email),
                ("notes".into(), SemanticType::FreeText),
            ]
        );
    }

    #[test]
    fn valid_document_passes() {
        let d = doc_from("id,amount,email\n1,10,a@b.c\n2,20,x@y.z");
        let v = validate_profile(&d, &profile()).unwrap();
        assert!(v.ok, "{:?}", v.issues);
    }

    #[test]
    fn reports_missing_extra_and_misordered_columns() {
        let d = doc_from("amount,id,bonus\n10,1,x");
        let v = validate_profile(&d, &profile()).unwrap();
        let kinds: Vec<&str> = v.issues.iter().map(|i| i.kind.as_str()).collect();
        assert!(kinds.contains(&"missingColumn"), "email is missing");
        assert!(kinds.contains(&"extraColumn"), "bonus is extra");
        assert!(kinds.contains(&"columnOrder"), "amount/id are swapped");
    }

    #[test]
    fn reports_blank_required_nonunique_type_regex_and_range() {
        let d = doc_from("id,amount,email\n1,10,a@b.c\n1,oops,bad-email\n,2000,x@y.z");
        let v = validate_profile(&d, &profile()).unwrap();
        let kind = |k: &str| v.issues.iter().find(|i| i.kind == k);
        assert!(kind("requiredBlank").is_some(), "blank id");
        assert!(kind("nonUnique").is_some(), "duplicate id 1");
        assert_eq!(kind("typeMismatch").unwrap().affected_count, 1, "oops");
        assert!(kind("regexMismatch").is_some(), "bad-email");
        // 2000 exceeds max AND "oops" is non-numeric: both out of range.
        assert_eq!(kind("outOfRange").unwrap().affected_count, 2);
    }

    #[test]
    fn required_documentation_surfaces_as_validation_issues() {
        use crate::dictionary::{DictionaryField, DictionaryFieldKey, RequiredDocumentation};
        let mut d = doc_from("id,amount,email\n1,10,a@b.c");
        // Document only the id column, and only with a description.
        let mut f = DictionaryField::empty(d.column_ids()[0].clone());
        f.description = Some("primary key".into());
        d.set_dictionary_field(f);

        let mut p = profile();
        // Trim the noisier data rules so the documentation issues stand alone.
        p.regex_rules.clear();
        p.range_rules.clear();
        p.expected_types.clear();
        p.required_documentation = vec![RequiredDocumentation {
            columns: vec![],
            fields: vec![DictionaryFieldKey::Description, DictionaryFieldKey::Owner],
        }];
        let v = validate_profile(&d, &p).unwrap();
        let doc_issues: Vec<&ProfileIssue> = v
            .issues
            .iter()
            .filter(|i| i.kind == "missingDocumentation")
            .collect();
        // id: missing owner; amount + email: missing both.
        assert_eq!(doc_issues.len(), 3);
        let id_issue = doc_issues
            .iter()
            .find(|i| i.column.as_deref() == Some("id"))
            .unwrap();
        assert!(id_issue.detail.contains("owner"));
        assert!(
            !id_issue.detail.contains("description"),
            "description is set"
        );
        assert!(!v.ok);

        // Fully documenting id + owner-only rule clears id's issue.
        let mut full = DictionaryField::empty(d.column_ids()[0].clone());
        full.description = Some("primary key".into());
        full.owner = Some("data-team".into());
        d.set_dictionary_field(full);
        let scoped = FileProfile {
            required_documentation: vec![RequiredDocumentation {
                columns: vec!["id".into()],
                fields: vec![DictionaryFieldKey::Description, DictionaryFieldKey::Owner],
            }],
            ..profile()
        };
        let v2 = validate_profile(&d, &scoped).unwrap();
        assert!(
            v2.issues.iter().all(|i| i.kind != "missingDocumentation"),
            "id is fully documented"
        );
    }

    #[test]
    fn shortcut_overrides_round_trip_and_default_empty() {
        let dir = tempfile::tempdir().unwrap();
        // A pre-F11 settings file (no shortcutOverrides key) still loads.
        std::fs::write(
            dir.path().join(SETTINGS_FILE),
            br#"{"version":1,"profiles":[]}"#,
        )
        .unwrap();
        let loaded = load_settings(dir.path());
        assert!(loaded.shortcut_overrides.is_empty());

        // Overrides persist, including explicit unbinds (null).
        let mut settings = AppSettings::default();
        settings
            .shortcut_overrides
            .insert("file.save".into(), Some("mod+shift+s".into()));
        settings.shortcut_overrides.insert("edit.redo".into(), None);
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert_eq!(
            loaded.shortcut_overrides.get("file.save"),
            Some(&Some("mod+shift+s".to_string()))
        );
        assert_eq!(loaded.shortcut_overrides.get("edit.redo"), Some(&None));
    }

    #[test]
    fn auto_save_record_on_navigate_round_trips_and_defaults_off() {
        let dir = tempfile::tempdir().unwrap();
        // A pre-F41 settings file (no autoSaveRecordOnNavigate key) still loads,
        // and the preference defaults to off (prompt on navigate).
        std::fs::write(
            dir.path().join(SETTINGS_FILE),
            br#"{"version":1,"profiles":[]}"#,
        )
        .unwrap();
        let loaded = load_settings(dir.path());
        assert!(
            !loaded.auto_save_record_on_navigate,
            "absent key defaults to off"
        );

        // Enabling it persists across a save/load cycle (the bug: the frontend
        // key was dropped by serde because the Rust struct had no field, so the
        // checkbox reverted after a restart).
        let settings = AppSettings {
            auto_save_record_on_navigate: true,
            ..Default::default()
        };
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert!(
            loaded.auto_save_record_on_navigate,
            "the preference survives a restart / settings reload"
        );

        // It serializes under the camelCase key the frontend AppSettings shape
        // reads, so the round trip is end-to-end and not just Rust-internal.
        let json = serde_json::to_string(&settings).unwrap();
        assert!(
            json.contains("\"autoSaveRecordOnNavigate\":true"),
            "serialized under the camelCase key the frontend reads"
        );
    }

    #[test]
    fn regex_rules_require_a_full_match_not_a_substring() {
        // An unanchored pattern must still validate the WHOLE value: "12345"
        // embedded in surrounding text is a mismatch, not a pass.
        let mut p = profile();
        p.regex_rules = vec![RegexRule {
            column: "email".into(),
            pattern: r"\d{5}".into(),
        }];
        let d = doc_from("id,amount,email\n1,10,12345\n2,20,abc12345xyz");
        let v = validate_profile(&d, &p).unwrap();
        let issue = v.issues.iter().find(|i| i.kind == "regexMismatch");
        assert_eq!(
            issue.map(|i| i.affected_count),
            Some(1),
            "only the embedded value fails"
        );
    }

    #[test]
    fn invalid_profile_regex_is_reported_not_panicked() {
        let mut p = profile();
        p.regex_rules[0].pattern = "([".into();
        let d = doc_from("id,amount,email\n1,10,a@b.c");
        assert!(validate_profile(&d, &p).is_err());
    }

    #[test]
    fn settings_round_trip_and_defaults() {
        let dir = tempfile::tempdir().unwrap();
        // Missing file -> defaults.
        let loaded = load_settings(dir.path());
        assert_eq!(loaded.version, SETTINGS_VERSION);
        assert!(loaded.profiles.is_empty());

        let mut settings = AppSettings::default();
        settings.profiles.push(profile());
        save_settings(dir.path(), &settings).unwrap();
        let loaded = load_settings(dir.path());
        assert_eq!(loaded.profiles.len(), 1);
        assert_eq!(loaded.profiles[0].name, "orders");
    }

    #[test]
    fn preference_update_preserves_an_invalid_settings_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        std::fs::write(&path, b"{ not json !!!").unwrap();
        assert!(save_preferences(dir.path(), AppSettings::default()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{ not json !!!");
    }

    #[test]
    fn corrupt_settings_fail_safely_and_preserve_a_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        std::fs::write(&path, b"{ not json !!!").unwrap();

        let loaded = load_settings(dir.path());
        assert!(loaded.profiles.is_empty(), "defaults on corruption");
        assert!(!path.exists(), "corrupt file moved aside");
        let backup = dir.path().join(format!("{SETTINGS_FILE}.corrupt"));
        assert_eq!(std::fs::read(&backup).unwrap(), b"{ not json !!!");
    }

    #[test]
    fn settings_json_contains_no_cell_data_fields() {
        // The persisted schema carries configuration only; spot-check the
        // serialized form of a full profile for data-bearing fields.
        let mut settings = AppSettings::default();
        settings.profiles.push(profile());
        let json = serde_json::to_string(&settings).unwrap();
        for forbidden in ["cells", "rows", "samples", "values", "clipboard"] {
            assert!(
                !json.contains(&format!("\"{forbidden}\"")),
                "settings JSON must not contain {forbidden}"
            );
        }
    }
}
