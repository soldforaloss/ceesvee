//! CEESVEE core library: a Rust-owned, in-memory CSV/delimited-file model
//! exposed to the web front end through a small Tauri command surface.

mod analyze;
/// Public like [`job`]: the F40 annotations engine (row bookmarks, tags and
/// notes anchored by `row_identity` handles, the rematch engine, filter
/// predicates, tag-to-column and versioned sidecar/project-section persistence)
/// is a stable internal API consumed by the command surface and test harness.
pub mod annotations;
mod append;
mod archive;
mod clipboard;
mod cluster;
/// F32 Parquet/Arrow write side: scoped typed exports (declared F31 logical
/// types → arrow types, invalid cells → null + counted warning) to Parquet
/// and Arrow IPC through the atomic-save pipeline. Public like
/// [`parquet_arrow`] so the test harness exercises the round trip directly.
pub mod columnar_export;
mod commands;
mod compare;
mod crossval;
/// Local database browser (F35): SQLite schema browsing, indexed read-only
/// table opens, bounded editable imports and external-change detection.
/// SQLite ONLY this cycle — DuckDB is out of scope (see the module docs).
mod db_browser;
/// Database export (F35 write side): mapping + conversion previews and the
/// single-transaction create/append/replace write path with explicit
/// primary-key conflict policies. The ONE place CEESVEE writes to a database.
mod db_export;
mod dedup;
mod delimiter;
mod derived;
mod diagnostics;
mod dialect;
/// Public like [`job`]: the F38 data-dictionary model (per-column
/// documentation keyed by stable column ID, versioned import/export, the merge
/// engine and the profile/PII integration hooks) is a stable internal API
/// consumed by the profile and PII modules and the test harness.
pub mod dictionary;
mod document;
mod dto;
mod encoding;
mod error;
/// Public like [`job`]: the F34 Excel `.xlsx` interop engine (workbook
/// inspection, the import engine with merged/formula/date-system policies, and
/// the multi-sheet typed export) consumed by the F34 command surface and the
/// test harness.
pub mod excel;
mod export;
mod export_scope;
/// Multi-facet exploration (F39): the cross-filtering facet engine — the ten
/// facet types, single-pass per-facet count recomputation against the
/// other-facets population, the exact row-view producer that composes with the
/// filter/sort/export pipeline, the facets→filter-builder conversion and the
/// F12 named-view facet payload. Public like [`job`] so the command surface,
/// the F12 view persistence and the test harness treat it as a stable internal
/// API.
pub mod facets;
mod filter;
mod find;
mod follow;
mod groupby;
/// Conditional highlighting (F42): the view-only rule engine — rule model,
/// condition evaluation over the document and cached analysis results,
/// per-rule cached match sets with targeted invalidation, the windowed
/// priority-flattened query, explain, and the match-report export. Public like
/// [`job`] so the persistence layer (F12 views / F08 profiles) and the test
/// harness can treat the rule model as a stable internal API.
pub mod highlight;
mod index;
/// Public so downstream features (and the test harness) can treat the job
/// registry, progress plumbing and cancellation as a stable internal API.
pub mod job;
mod joins;
mod journal;
mod json_export;
/// Public like [`job`]: the F33 JSON / JSON Lines import engine (shape
/// detection, streaming JSON Pointer resolution, the JSONL byte-offset
/// record index, flatten/explode policies, preview scan and the
/// document-producing import) consumed by the F33 command surface and the
/// JSON export stage.
pub mod json_import;
mod outlier;
/// Public like [`job`]: the F32 Parquet/Arrow read engine (format detection,
/// inspection, the indexed read-only columnar backing with typed-text
/// conversion and row-group statistics pruning, nested-field policies, and
/// editable materialisation) consumed by the F32 command surface, the export
/// stage and the test harness.
pub mod parquet_arrow;
mod parse;
mod paste;
mod pii;
mod profile;
mod project;
mod recipe;
/// Record-form view (F41): the bounded per-row join (schema + dictionary +
/// semantic), the batched draft pre-check, and the per-row advisory-issue
/// lookup behind the single-record editing form.
mod record;
mod reopen;
mod repair;
mod reshape;
/// Public like [`job`]: the shared row-identity model (editor row ids,
/// source record numbers, normalized composite keys, content hashes and the
/// key→row resolver) consumed by F40 annotations, F46 patches and F47
/// three-way merge.
pub mod row_identity;
/// Public like [`job`]: the SafeQueryEngine core (F35/F36) — approved-source
/// registry, authorizer-guarded read-only SQLite connections, result limits,
/// progress-handler cancellation and the document virtual table with
/// revision snapshot semantics — consumed by the F35 database browser now
/// and the F36 query surface next.
pub mod safe_query;
/// Reproducible sampling & partitioning (F48): seeded PRNG, the eight sampling
/// methods, weighted/stratified/group-preserving partitioning, previews, and
/// manifested execution over the shared [`tabular`] contracts.
mod sampling;
mod save;
/// Public like [`job`]: the F31 schema core (logical types, classification,
/// typed parsing, inference, import/export) is a stable internal API consumed
/// by later feature stages and the test harness.
pub mod schema;
mod schema_ops;
mod semantic;
mod settings;
mod sort;
/// F36 sandboxed SQL query workspace: approved-file tables over the generic
/// tabular vtab, statement pre-validation, typed bound parameters, limited
/// streaming execution with progress/cancel, result materialize/export,
/// settings-persisted history and the project saved-queries section.
mod sql_workspace;
mod state;
/// Public like [`job`]: the shared TabularSource/TabularSink contracts
/// (schema + windowed reads + fingerprints; atomic streamed writes) that
/// upcoming import/export/sampling features implement and consume.
pub mod tabular;
mod transform;
mod util;

use std::path::Path;
use std::sync::Mutex;

use crate::compare::CompareCache;
use crate::dedup::DedupCache;
use crate::diagnostics::DiagnosticsCache;
use crate::job::JobRegistry;
use crate::profile::ProfileCache;
use crate::state::{AppState, PendingFiles};

/// Extract file paths from a process argument list, skipping the executable and
/// any flags, and keeping only arguments that point at an existing file. This is
/// how "Open with CEESVEE" hands us the file on Windows and Linux.
fn files_from_args(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .filter_map(|arg| {
            // The single-instance callback runs in the first process, whose
            // working directory can differ from the one that opened the file.
            let path = if arg.starts_with("file://") {
                tauri::Url::parse(&arg).ok()?.to_file_path().ok()?
            } else {
                cwd.join(arg)
            };
            if !path.is_absolute() || !path.is_file() {
                return None;
            }
            path.into_os_string().into_string().ok()
        })
        .collect()
}

/// AppRun changes into the bundle's usr/ before starting the binary. Restore
/// the launch directory before single-instance registration: a second launch
/// sends its process cwd to the first window along with the original argv.
#[cfg(target_os = "linux")]
fn appimage_launch_dir(
    cwd: &Path,
    appdir: &Path,
    original: Option<&Path>,
    pwd: Option<&Path>,
) -> Option<std::path::PathBuf> {
    if !appdir.is_absolute() || cwd != appdir.join("usr") {
        return None;
    }
    [original, pwd]
        .into_iter()
        .flatten()
        .find(|dir| dir.is_absolute() && dir.is_dir() && !dir.starts_with(appdir))
        .map(Path::to_owned)
}

/// The queue is the source of truth even during webview initialization.
/// A notification can be missed before the listener attaches, or coalesced.
#[cfg(desktop)]
fn queue_files(app: &tauri::AppHandle, files: Vec<String>) {
    use tauri::{Emitter, Manager};
    if files.is_empty() {
        return;
    }
    app.state::<PendingFiles>()
        .0
        .lock()
        .expect("file queue poisoned")
        .extend(files);
    let _ = app.emit("open-files", ());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    let bundle_dir = std::env::var_os("APPDIR").and_then(|appdir| {
        let cwd = std::env::current_dir().ok()?;
        let launch = appimage_launch_dir(
            &cwd,
            Path::new(&appdir),
            std::env::var_os("OWD").as_deref().map(Path::new),
            std::env::var_os("PWD").as_deref().map(Path::new),
        )?;
        if let Err(error) = std::env::set_current_dir(&launch) {
            eprintln!("Could not restore the AppImage launch directory: {error}");
            return None;
        }
        Some(cwd)
    });
    let initial_files = files_from_args(
        std::env::args_os().map(|arg| arg.into_string().unwrap_or_default()),
        &std::env::current_dir().unwrap_or_default(),
    );

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    // Single-instance must be registered first so it can intercept a second
    // launch (e.g. opening another CSV) before a new window is created, and
    // forward the file to the window that's already open.
    #[cfg(desktop)]
    {
        use tauri::Manager;
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            queue_files(app, files_from_args(argv, Path::new(&cwd)));
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }

    let app = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(Mutex::new(AppState::default()))
        .manage(PendingFiles(Mutex::new(initial_files)))
        .manage(JobRegistry::default())
        .manage(DiagnosticsCache::default())
        .manage(ProfileCache::default())
        .manage(crate::schema_ops::SchemaScanCache::default())
        .manage(DedupCache::default())
        .manage(CompareCache::default())
        .manage(crate::archive::ArchiveCache::default())
        .manage(crate::cluster::ClusterCache::default())
        .manage(crate::semantic::SemanticCache::default())
        .manage(crate::crossval::CrossValCache::default())
        .manage(crate::outlier::OutlierCache::default())
        .manage(crate::append::AppendCache::default())
        .manage(crate::recipe::RecipeCache::default())
        .manage(crate::pii::PiiCache::default())
        .manage(crate::follow::FollowRegistry::default())
        .manage(crate::json_import::JsonImportPreviewCache::default())
        .manage(crate::columnar_export::ColumnarExportReportCache::default())
        .manage(crate::project::ProjectStore::default())
        .manage(crate::annotations::AnnotationRegistry::default())
        .manage(crate::highlight::HighlightStore::default())
        .manage(crate::excel::ExcelInspectCache::default())
        .manage(crate::excel::ExcelPreviewCache::default())
        .manage(crate::safe_query::ApprovedSources::default())
        .manage(crate::db_browser::DbBrowserCache::default())
        .manage(crate::db_export::DbExportReports::default())
        .manage(crate::sql_workspace::SqlWorkspace::default())
        .setup(|app| {
            // Delete index caches orphaned by an abnormal termination. Live
            // instances hold their cache's lock file, so they are skipped.
            use tauri::Manager;
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                let root = cache_dir.join("indexes");
                std::thread::spawn(move || index::sweep_stale(&root));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::open_file,
            commands::list_archive_entries,
            commands::start_archive_extract,
            commands::pending_archive_estimate,
            commands::open_archive_document,
            commands::discard_archive,
            commands::probe_open,
            commands::start_open_indexed,
            commands::start_convert_to_editable,
            commands::start_reindex,
            commands::preview_reparse,
            commands::apply_reparse,
            commands::preview_dialect,
            commands::apply_dialect,
            commands::start_follow,
            commands::set_follow_paused,
            commands::stop_follow,
            commands::set_row_range_filter,
            commands::get_file_fingerprint,
            commands::check_external_change,
            commands::new_document,
            commands::close_document,
            commands::get_meta,
            commands::list_encodings,
            commands::take_pending_files,
            commands::cancel_job,
            commands::get_diagnostics,
            commands::start_diagnostics_scan,
            commands::apply_diagnostic_filter,
            commands::get_rows,
            commands::get_cell,
            commands::selection_stats,
            commands::column_kinds,
            commands::column_summaries,
            commands::set_cell,
            commands::set_cells,
            commands::fill_pattern,
            commands::fetch_record,
            commands::validate_record_draft,
            commands::get_record_issues,
            commands::save_record_draft,
            commands::paste,
            commands::copy_as,
            commands::preview_paste_special,
            commands::apply_paste_special,
            commands::insert_rows,
            commands::delete_rows,
            commands::move_row,
            commands::insert_column,
            commands::delete_columns,
            commands::rename_column,
            commands::move_column,
            commands::sort,
            commands::set_header_mode,
            commands::set_filter,
            commands::clear_filter,
            commands::set_view_sort,
            commands::reset_row_view,
            commands::find,
            commands::replace_all,
            commands::undo,
            commands::redo,
            commands::get_schema,
            commands::start_infer_schema,
            commands::take_inferred_schema,
            commands::set_column_schema,
            commands::remove_column_schema,
            commands::export_schema,
            commands::import_schema,
            commands::validate_cell_edit,
            commands::get_schema_issues,
            commands::clear_schema_issues,
            commands::start_schema_invalid_samples,
            commands::take_schema_invalid_samples,
            commands::start_convert_column_preview,
            commands::take_convert_column_preview,
            commands::convert_column_apply,
            commands::check_encoding_compatibility,
            commands::export_scope_counts,
            commands::start_save,
            commands::start_export,
            commands::json_import_preview,
            commands::get_json_import_preview,
            commands::json_import_apply,
            commands::json_export,
            commands::columnar_inspect,
            commands::columnar_open_indexed,
            commands::columnar_open_editable,
            commands::columnar_export,
            commands::get_columnar_export_report,
            commands::get_settings,
            commands::set_settings,
            commands::validate_profile,
            commands::get_column_profile,
            commands::start_column_profile,
            commands::preview_transform,
            commands::apply_transform,
            commands::get_duplicate_report,
            commands::start_duplicate_scan,
            commands::apply_duplicate_filter,
            commands::apply_deduplicate,
            commands::get_cluster_report,
            commands::start_cluster_scan,
            commands::apply_value_clusters,
            commands::get_semantic_report,
            commands::start_semantic_scan,
            commands::apply_semantic_filter,
            commands::preview_semantic_action,
            commands::apply_semantic_action,
            commands::get_crossval_report,
            commands::start_crossval_scan,
            commands::apply_crossval_filter,
            commands::preview_repair,
            commands::apply_repair,
            commands::get_outlier_report,
            commands::start_outlier_scan,
            commands::apply_outlier_filter,
            commands::preview_outlier_action,
            commands::apply_outlier_action,
            commands::preview_append,
            commands::start_append,
            commands::get_append_report,
            commands::preview_join,
            commands::start_join,
            commands::preview_group_by,
            commands::start_group_by,
            commands::preview_reshape,
            commands::start_reshape,
            commands::validate_recipe_batch,
            commands::start_recipe_batch,
            commands::get_batch_report,
            commands::get_pii_report,
            commands::start_pii_scan,
            commands::preview_redaction,
            commands::apply_redaction,
            commands::get_dictionary,
            commands::set_dictionary_field,
            commands::remove_dictionary_field,
            commands::discard_dictionary_orphans,
            commands::export_dictionary,
            commands::preview_dictionary_import,
            commands::apply_dictionary_import,
            commands::get_changes,
            commands::revert_change,
            commands::revert_change_cells,
            commands::revert_column_changes,
            commands::revert_all_changes,
            commands::list_recovery_sessions,
            commands::recover_session,
            commands::discard_recovery_session,
            commands::delete_all_recovery,
            commands::start_compare,
            commands::get_compare_info,
            commands::get_compare_results,
            commands::start_compare_export,
            project::project_new,
            project::project_get,
            project::project_set_section,
            project::project_save,
            project::project_save_as,
            project::project_save_template,
            project::project_close,
            project::project_open_preview,
            project::project_open_apply,
            commands::preview_sample,
            commands::start_sample,
            commands::display_records,
            commands::annotations_view,
            commands::annotations_rematch,
            commands::annotations_set_key_spec,
            commands::annotations_set_author,
            commands::annotations_edit_row,
            commands::annotations_set_row_note,
            commands::annotations_set_cell_note,
            commands::annotations_remove_row,
            commands::annotations_discard_orphans,
            commands::annotations_define_tag,
            commands::annotations_remove_tag,
            commands::apply_annotation_filter,
            commands::preview_tag_to_column,
            commands::apply_tag_to_column,
            commands::export_annotations,
            commands::annotations_get_export,
            commands::annotations_load_export,
            commands::annotations_load_sidecar,
            commands::annotations_save_sidecar,
            commands::highlight_list_rules,
            commands::highlight_set_rules,
            commands::highlight_upsert_rule,
            commands::highlight_delete_rule,
            commands::highlight_clear,
            commands::highlight_window,
            commands::highlight_explain,
            commands::highlight_counts,
            commands::start_highlight_report,
            commands::excel_inspect,
            commands::get_excel_inspect,
            commands::excel_import_preview,
            commands::get_excel_import_preview,
            commands::excel_import_apply,
            commands::excel_export,
            db_browser::db_open,
            db_browser::db_close,
            db_browser::db_schema,
            db_browser::db_preview,
            db_browser::db_refresh_probe,
            db_browser::start_db_open_table,
            db_browser::start_db_import_table,
            db_browser::db_doc_refresh_probe,
            db_export::db_export_preview,
            db_export::start_db_export,
            db_export::db_export_report,
            commands::compute_facets,
            commands::apply_facets,
            commands::convert_facets_to_filter,
            sql_workspace::sql_register_file,
            sql_workspace::sql_unregister_file,
            sql_workspace::sql_list_files,
            sql_workspace::sql_schema,
            sql_workspace::sql_validate,
            sql_workspace::sql_explain,
            sql_workspace::sql_run,
            sql_workspace::sql_result_rows,
            sql_workspace::sql_materialize,
            sql_workspace::sql_export,
            sql_workspace::sql_history,
            sql_workspace::sql_history_clear,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // Single-instance forwarding has finished. The bundled WebKit uses
    // relative paths to find its network and web subprocesses at window
    // creation, so AppRun's working directory is required from here on.
    #[cfg(target_os = "linux")]
    if let Some(dir) = bundle_dir {
        std::env::set_current_dir(dir).expect("cannot access the AppImage runtime directory");
    }
    app.run(|_app, _event| {
        // macOS delivers "Open with" via an application event, not argv.
        #[cfg(target_os = "macos")]
        {
            if let tauri::RunEvent::Opened { urls } = _event {
                let files: Vec<String> = urls
                    .iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().to_string())
                    .collect();
                queue_files(_app, files);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn appimage_recovers_only_the_original_launch_directory() {
        let root = tempfile::tempdir().unwrap();
        let appdir = root.path().join("squashfs-root");
        let cwd = appdir.join("usr");
        let launch = root.path().join("work files");
        let missing = root.path().join("missing");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir(&launch).unwrap();
        let resolve = |original, pwd| appimage_launch_dir(&cwd, &appdir, original, pwd);
        assert_eq!(
            resolve(Some(&launch), Some(root.path())),
            Some(launch.clone())
        );
        assert_eq!(resolve(None, Some(&launch)), Some(launch.clone()));
        assert_eq!(resolve(Some(&missing), Some(&launch)), Some(launch.clone()));
        assert_eq!(resolve(Some(Path::new(".")), Some(&cwd)), None);
        assert_eq!(
            appimage_launch_dir(root.path(), &appdir, None, Some(&launch)),
            None
        );
    }

    #[test]
    fn file_arguments_resolve_in_the_launching_directory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("some data.tsv");
        std::fs::write(&path, "a\tb").unwrap();
        let uri = tauri::Url::from_file_path(&path).unwrap();
        let args = [
            "ceesvee",
            "--flag",
            "missing",
            ".",
            "some data.tsv",
            uri.as_str(),
        ];
        let files = files_from_args(args.into_iter().map(String::from), dir.path());
        assert_eq!(files, vec![path.to_str().unwrap(); 2]);
    }
}
