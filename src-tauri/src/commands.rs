//! The Tauri command surface. The front end drives every interaction through
//! these; heavy file I/O and parsing run off the UI thread.
//!
//! Locking model: the document registry (`Mutex<AppState>`) is held only long
//! enough to look up a document's `Arc<RwLock<Document>>`. Commands then lock
//! that single document, so long-running work on one tab never blocks the
//! others. Long scans/exports go through [`crate::job`] for progress and
//! cancellation instead of holding any lock across the whole operation.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use tauri::State;

use crate::annotations::{
    self, AnnotationExportFormat, AnnotationPredicate, AnnotationRegistry, AnnotationsExport,
    AnnotationsView, RematchReport, RowMarkPatch, TagDef, TagToColumnPreview, TagToColumnTarget,
};
use crate::append::{self, AppendCache, AppendInput, AppendOptions, AppendPreview, AppendReport};
use crate::archive::{self, ArchiveCache, ZipEntryInfo};
use crate::clipboard::{self, CopyFormat};
use crate::cluster::{self, ClusterCache, ClusterReport, ClusterSpec};
use crate::columnar_export::{
    ColumnarExportOptions, ColumnarExportReport, ColumnarExportReportCache,
};
use crate::compare::{self, CompareCache, CompareInfo, ComparePage, CompareSpec, DiffStatus};
use crate::crossval::{self, CrossRule, CrossValCache, CrossValReport};
use crate::dedup::{self, DedupCache, DedupSpec, DuplicateKeepStrategy, DuplicateReport};
use crate::diagnostics::{self, DiagnosticsCache, DiagnosticsReport};
use crate::dialect::{self, CsvDialectOptions, DialectPreview};
use crate::dictionary::{
    self, DictionaryField, DictionaryFormat, DictionaryImportOutcome, DictionaryView, MergeMatchBy,
    MergePlan, MergeResolution,
};
use crate::document::{ChangeSummary, Document};
use crate::dto::{
    BackupPolicy, CellRect, ColumnKind, ColumnSummary, DocumentMeta, EncodingCompatibility,
    EncodingIncompatibility, ExcelExportOptions, ExcelSheetExport, ExportOptions, ExportScope,
    ExternalChange, FileFingerprint, FilterGroup, FindOptions, IndexedOpenStart, JsonExportOptions,
    OpenOptions, ReparsePreview, ReplaceResult, RowsResponse, ScopeCounts, SelectionStats, SortKey,
    SplitOptions,
};
use crate::error::{AppError, AppResult};
use crate::excel::{
    self, ExcelImportOptions, ExcelImportPreview, ExcelInspectCache, ExcelPreviewCache,
    SheetSource, WorkbookInfo,
};
use crate::facets::{
    FacetConfig, FacetConversion, FacetInputs, FacetKind, FacetResultSet, StatusInput,
};
use crate::follow::{self, FollowRegistry};
use crate::groupby::{self, GroupByPreview, GroupBySpec};
use crate::highlight::{
    AnalysisContext, AnnotationMatches, CellExplanation, HighlightCondition, HighlightRule,
    HighlightStore, HighlightWindow, MatchReport, ReportFormat,
};
use crate::job::JobRegistry;
use crate::joins::{self, JoinPreview, JoinSpec};
use crate::journal::{self, RecoverableSession};
use crate::json_import::{JsonImportOptions, JsonImportPreview, JsonImportPreviewCache};
use crate::outlier::{
    self, CachedOutlier, OutlierAction, OutlierActionPreview, OutlierCache, OutlierSpec,
};
use crate::parquet_arrow::{ColumnarInspection, ColumnarOpenOptions};
use crate::parse::{parse, ParseSettings, ParsedFile};
use crate::paste::{self, PasteOptions, PastePreview};
use crate::pii::{self, CachedPii, PiiCache, PiiSpec, RedactionAction, RedactionPreview};
use crate::profile::{self, ColumnProfile, ProfileCache, ProfileOptions, ProfileScope};
use crate::recipe::{self, BatchOptions, BatchReport, RecipeCache};
use crate::record;
use crate::reopen::{self, CurrentInterpretation};
use crate::repair::{self, RepairPreview, RepairSpec};
use crate::reshape::{self, ReshapePreview, ReshapeSpec};
use crate::row_identity::KeySpec;
use crate::sampling::{
    self, SampleDestination, SamplePlan, SamplePreview, SampleRequest, SampleStart,
};
use crate::schema::{ColumnSchema, DocumentSchema, SchemaIssue};
use crate::schema_ops::{
    self, CellEditValidation, ConvertPreview, InvalidSampleReport, SchemaImportOutcome, SchemaInfo,
    SchemaScanCache,
};
use crate::semantic::{
    self, SemanticAction, SemanticActionPreview, SemanticCache, SemanticReport, SemanticType,
};
use crate::settings::{self, AppSettings, FileProfile, ProfileValidation};
use crate::state::{AppState, PendingFiles, SharedDocument};
use crate::tabular::DocumentSource;
use crate::transform::{self, TransformErrorPolicy, TransformPreview, TransformSpec};
use crate::{
    encoding, export, export_scope, filter as filter_mod, find as find_mod, index, json_export,
    save as save_mod, util,
};

type Db<'a> = State<'a, Mutex<AppState>>;

fn lock<'g>(state: &'g Db<'_>) -> AppResult<MutexGuard<'g, AppState>> {
    state
        .lock()
        .map_err(|_| AppError::Other("internal state lock error".into()))
}

/// Fetch the shared handle for a document, holding the registry lock only for
/// the lookup.
fn doc_handle(state: &Db<'_>, doc_id: u64) -> AppResult<SharedDocument> {
    lock(state)?.doc(doc_id)
}

fn poisoned<T>(_: T) -> AppError {
    AppError::Other("internal document lock error".into())
}

/// Run `f` with shared (read) access to one document.
fn read_doc<T>(
    state: &Db<'_>,
    doc_id: u64,
    f: impl FnOnce(&Document) -> AppResult<T>,
) -> AppResult<T> {
    let handle = doc_handle(state, doc_id)?;
    let doc = handle.read().map_err(poisoned)?;
    f(&doc)
}

/// Run `f` with exclusive (write) access to one document.
fn write_doc<T>(
    state: &Db<'_>,
    doc_id: u64,
    f: impl FnOnce(&mut Document) -> AppResult<T>,
) -> AppResult<T> {
    let handle = doc_handle(state, doc_id)?;
    let mut doc = handle.write().map_err(poisoned)?;
    f(&mut doc)
}

/// Translate a visible (display) row index to its absolute index, erroring if
/// out of range. Identity when no filter is active.
fn abs_row(doc: &Document, display: usize) -> AppResult<usize> {
    doc.display_to_abs(display)
        .ok_or_else(|| AppError::invalid("row index out of range"))
}

/// Like [`abs_row`] but allows a display index at the end (for append/insert).
fn abs_insert_row(doc: &Document, display: usize) -> AppResult<usize> {
    doc.display_to_abs_insert(display)
        .ok_or_else(|| AppError::invalid("row index out of range"))
}

/// Heuristic: treat the first row as a header when none of its cells is numeric.
fn looks_like_header(records: &[Vec<String>]) -> bool {
    records
        .first()
        .is_some_and(|first| util::looks_like_header(first))
}

/// Read and parse a file off the UI thread, also capturing its fingerprint.
async fn parse_file(
    path: std::path::PathBuf,
    delimiter: Option<u8>,
    encoding: Option<&'static encoding_rs::Encoding>,
) -> AppResult<(ParsedFile, Option<FileFingerprint>)> {
    parse_source_file(path, delimiter, encoding, None).await
}

/// Save As can turn an ordinary tab into a gzip file. Reparse and recovery
/// must decode the same CSV bytes as an initial archive open.
fn read_source_bytes(path: &Path) -> AppResult<Vec<u8>> {
    use std::io::Read;
    if archive::is_gzip_path(path) {
        let dir = tempfile::tempdir()?;
        let csv = archive::extract_gzip(path, dir.path(), false, &mut |_| Ok(()))?;
        return Ok(std::fs::read(csv)?);
    }
    let mut bytes = Vec::new();
    util::regular_file(path)?.read_to_end(&mut bytes)?;
    Ok(bytes)
}

async fn parse_source_file(
    path: PathBuf,
    delimiter: Option<u8>,
    encoding: Option<&'static encoding_rs::Encoding>,
    dialect: Option<CsvDialectOptions>,
) -> AppResult<(ParsedFile, Option<FileFingerprint>)> {
    tauri::async_runtime::spawn_blocking(move || {
        let fingerprint = util::stat_fingerprint(&path);
        let bytes = read_source_bytes(&path)?;
        if fingerprint != util::stat_fingerprint(&path) {
            return Err(AppError::invalid(
                "the file changed while it was being read",
            ));
        }
        let parsed = match dialect {
            Some(d) => {
                let parsed = dialect::parse_with_dialect(&bytes, &d)?;
                dialect::into_parsed_file(parsed, &d).0
            }
            None => parse(
                &bytes,
                &ParseSettings {
                    delimiter,
                    encoding,
                },
            )?,
        };
        Ok((parsed, fingerprint))
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

// ----- open / new / close ------------------------------------------------

/// Files smaller than this skip the open-time memory estimate entirely (the
/// materialised size of a <64 MiB file can never cross the decision line).
const ESTIMATE_GUARD_MIN: u64 = 64 * 1024 * 1024;

/// The app-cache directory that index caches live under.
fn index_cache_root(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| AppError::Other(format!("no cache directory: {e}")))?
        .join("indexes"))
}

#[tauri::command]
pub async fn open_file(
    path: String,
    options: Option<OpenOptions>,
    app: tauri::AppHandle,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let options = options.unwrap_or_default();
    let opt_delim = options
        .delimiter
        .as_deref()
        .map(util::checked_delimiter)
        .transpose()?;
    let opt_enc = options.encoding.as_deref().map(encoding::from_name);
    let forced_header = options.has_header_row;

    // Guard rail: a file expected to blow the in-memory budget must not be
    // loaded eagerly. The UI probes first and shows the open-mode dialog;
    // "Open editable" comes back here with `force_in_memory`.
    if !options.force_in_memory {
        let probe_path = PathBuf::from(&path);
        let size = std::fs::metadata(&probe_path).map(|m| m.len()).unwrap_or(0);
        if size > ESTIMATE_GUARD_MIN {
            let est = tauri::async_runtime::spawn_blocking(move || index::estimate(&probe_path))
                .await
                .map_err(|e| AppError::Other(format!("background task failed: {e}")))??;
            if est.needs_decision {
                return Err(AppError::invalid(
                    "this file is large — choose how to open it (read-only indexed, or fully in memory)",
                ));
            }
        }
    }

    let (parsed, fingerprint) = parse_file(PathBuf::from(&path), opt_delim, opt_enc).await?;
    let has_header = forced_header.unwrap_or_else(|| looks_like_header(&parsed.records));

    let mut guard = lock(&state)?;
    let id = guard.alloc_id();
    let mut doc = Document::from_parsed(id, Some(PathBuf::from(&path)), parsed, has_header);
    doc.set_fingerprint(fingerprint);
    attach_journal_if_enabled(&app, &mut doc);
    let meta = doc.meta();
    guard.insert(doc);
    Ok(meta)
}

/// F16: attach a fresh crash-recovery journal when the opt-in is on and the
/// document has a source file. Best-effort — journaling never blocks opens.
fn attach_journal_if_enabled(app: &tauri::AppHandle, doc: &mut Document) {
    let Ok(dir) = settings_dir(app) else { return };
    attach_journal_from_settings(&dir, doc);
}

fn attach_journal_from_settings(dir: &Path, doc: &mut Document) {
    if !doc.has_journal() && doc.path.is_some() && settings::load_settings(dir).recovery_enabled {
        create_journal(&dir.join("recovery"), doc);
    }
}

fn create_journal(recovery: &Path, doc: &mut Document) {
    let epoch = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = recovery.join(format!("{}-{epoch}.journal", doc.id));
    if let Ok(writer) = journal::JournalWriter::create(path, &doc.journal_header()) {
        doc.attach_journal(writer);
    }
}

fn recovery_dir(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Other(format!("no data directory: {e}")))?
        .join("recovery"))
}

/// Handles returned by `start_archive_extract` (F17).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveExtractStart {
    pub job_id: u64,
    pub token: u64,
}

/// List the entries of a ZIP archive for the chooser dialog (F17).
#[tauri::command]
pub async fn list_archive_entries(path: String) -> AppResult<Vec<ZipEntryInfo>> {
    tauri::async_runtime::spawn_blocking(move || archive::list_zip_entries(Path::new(&path)))
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Extract a gzip member or a chosen ZIP entry into a guarded cache dir as a
/// cancellable job (progress = decompressed bytes). The result parks under
/// the returned token until `open_archive_document` consumes it or
/// `discard_archive` drops it. `allow_large` overrides the compression-ratio
/// guard after an explicit confirmation.
#[tauri::command]
pub async fn start_archive_extract(
    path: String,
    entry: Option<String>,
    allow_large: bool,
    app: tauri::AppHandle,
    jobs: State<'_, JobRegistry>,
    archives: State<'_, ArchiveCache>,
) -> AppResult<ArchiveExtractStart> {
    let cache_root = index_cache_root(&app)?;
    let token = archives.reserve();
    let sink = (*archives).clone();
    let ctx = jobs.begin_for_app(&app, "archiveExtract", None);
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let pending = archive::extract_to_pending(
                Path::new(&path),
                entry.as_deref(),
                &cache_root,
                allow_large,
                &mut |delta| ctx.advance(delta),
            )?;
            sink.fulfill(token, pending);
            Ok(())
        })
        .await;
    });
    Ok(ArchiveExtractStart { job_id, token })
}

/// Estimate the in-memory cost of the extracted entry, so the UI can offer
/// indexed mode exactly like a plain-file open (F17).
#[tauri::command]
pub async fn pending_archive_estimate(
    token: u64,
    archives: State<'_, ArchiveCache>,
) -> AppResult<index::OpenEstimate> {
    let path = archives
        .data_path(token)
        .ok_or_else(|| AppError::invalid("the extracted file is no longer available"))?;
    tauri::async_runtime::spawn_blocking(move || index::estimate(&path))
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Open a parked extraction as a document (F17). `mode` is "editable"
/// (parse fully, temp released immediately) or "indexed" (background index
/// job; the temp stays alive with the document). Never edits the archive.
#[tauri::command]
pub async fn open_archive_document(
    token: u64,
    mode: String,
    options: Option<OpenOptions>,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    archives: State<'_, ArchiveCache>,
) -> AppResult<IndexedOpenStart> {
    let pending = archives
        .take(token)
        .ok_or_else(|| AppError::invalid("the extracted file is no longer available"))?;
    let options = options.unwrap_or_default();
    let doc_id = lock(&state)?.alloc_id();

    match mode.as_str() {
        "editable" => {
            let opt_delim = options
                .delimiter
                .as_deref()
                .map(util::checked_delimiter)
                .transpose()?;
            let opt_enc = options.encoding.as_deref().map(encoding::from_name);
            let forced_header = options.has_header_row;
            let app_for_job = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                use tauri::Manager;
                let bytes = std::fs::read(&pending.data_path)?;
                let parsed = parse(
                    &bytes,
                    &ParseSettings {
                        delimiter: opt_delim,
                        encoding: opt_enc,
                    },
                )?;
                let has_header =
                    forced_header.unwrap_or_else(|| looks_like_header(&parsed.records));
                let mut doc = Document::from_parsed(doc_id, None, parsed, has_header);
                doc.set_archive_origin(pending.origin.clone(), None);
                let registry = app_for_job.state::<Mutex<AppState>>();
                registry
                    .lock()
                    .map_err(|_| AppError::Other("internal state lock error".into()))?
                    .insert(doc);
                // `pending.guard` drops here: the temp file is gone, the
                // rows live in memory.
                Ok(IndexedOpenStart { job_id: 0, doc_id })
            })
            .await
            .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
        }
        _ => {
            // Indexed: reuse the F10 job kind so the front end's existing
            // openIndexed completion path adds the tab.
            let cache_root = index_cache_root(&app)?;
            let ctx = jobs.begin_for_app(&app, "openIndexed", Some(doc_id));
            let job_id = ctx.id;
            let app_for_job = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::job::run_blocking(ctx, move |ctx| {
                    use tauri::Manager;
                    let total = std::fs::metadata(&pending.data_path)
                        .map(|m| m.len())
                        .unwrap_or(0);
                    ctx.set_total(total);
                    let settings = index::IndexSettings {
                        delimiter: options
                            .delimiter
                            .as_deref()
                            .map(util::checked_delimiter)
                            .transpose()?,
                        encoding: options.encoding.as_deref().map(encoding::from_name),
                        has_header_row: options.has_header_row,
                        chunk_size: 0,
                    };
                    let indexed =
                        index::build_index(&pending.data_path, &cache_root, &settings, &mut |d| {
                            ctx.advance(d)
                        })?;
                    let mut doc = Document::from_index(doc_id, None, indexed);
                    // The index may read the extracted temp directly (UTF-8
                    // path): the guard moves into the document so the file
                    // outlives it.
                    doc.set_archive_origin(pending.origin.clone(), Some(pending.guard));
                    let registry = app_for_job.state::<Mutex<AppState>>();
                    registry
                        .lock()
                        .map_err(|_| AppError::Other("internal state lock error".into()))?
                        .insert(doc);
                    Ok(())
                })
                .await;
            });
            Ok(IndexedOpenStart { job_id, doc_id })
        }
    }
}

/// Drop a parked extraction and delete its cache directory (F17).
#[tauri::command]
pub fn discard_archive(token: u64, archives: State<'_, ArchiveCache>) {
    archives.discard(token);
}

/// Sample a file and estimate the in-memory cost of opening it editable, so
/// the UI can offer read-only (indexed) mode for huge files (F10).
#[tauri::command]
pub async fn probe_open(path: String) -> AppResult<index::OpenEstimate> {
    tauri::async_runtime::spawn_blocking(move || index::estimate(Path::new(&path)))
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Open a file in indexed read-only mode (F10): a background job scans the
/// file once (progress = bytes, cancellable), builds the record index, and
/// registers the document under the returned `doc_id` when it finishes. The
/// front end fetches the meta after the job's `job-finished` event.
#[tauri::command]
pub async fn start_open_indexed(
    path: String,
    options: Option<OpenOptions>,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let options = options.unwrap_or_default();
    let doc_id = lock(&state)?.alloc_id();
    let cache_root = index_cache_root(&app)?;

    let ctx = jobs.begin_for_app(&app, "openIndexed", Some(doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let source = PathBuf::from(&path);
            let total = std::fs::metadata(&source).map(|m| m.len()).unwrap_or(0);
            ctx.set_total(total);
            // Fingerprint from BEFORE the scan: if the file changes while
            // scanning, the external-change watcher flags it afterwards.
            let fingerprint = util::stat_fingerprint(&source);
            let settings = index::IndexSettings {
                delimiter: options
                    .delimiter
                    .as_deref()
                    .map(util::checked_delimiter)
                    .transpose()?,
                encoding: options.encoding.as_deref().map(encoding::from_name),
                has_header_row: options.has_header_row,
                chunk_size: 0,
            };
            let indexed = index::build_index(&source, &cache_root, &settings, &mut |delta| {
                ctx.advance(delta)
            })?;
            let mut doc = Document::from_index(doc_id, Some(source), indexed);
            doc.set_fingerprint(fingerprint);
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart { job_id, doc_id })
}

fn apply_columnar_schemas(doc: &mut Document, schemas: Vec<ColumnSchema>) {
    for generated in schemas {
        // Native declarations were installed at open and the user may have
        // customized or removed them since. Only the null tokens are new.
        if generated.null_tokens.is_empty() {
            continue;
        }
        let mut schema = doc
            .schema()
            .column(&generated.column_id)
            .cloned()
            .unwrap_or_else(|| {
                ColumnSchema::new(
                    generated.column_id,
                    generated.name,
                    crate::schema::LogicalType::Text,
                )
            });
        for token in generated.null_tokens {
            if !schema.null_tokens.contains(&token) {
                schema.null_tokens.push(token);
            }
        }
        doc.set_column_schema(schema);
    }
}

/// Materialise an indexed document into a fully editable in-memory document
/// (F10 convert-to-editable). Re-runs the memory estimate first; pass `force`
/// to convert anyway. Runs as a job (progress = rows, cancellable).
#[tauri::command]
pub async fn start_convert_to_editable(
    doc_id: u64,
    force: bool,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        if doc.is_editable() {
            return Err(AppError::invalid("document is already editable"));
        }
        if !force {
            let minimum = crate::document::grid_bytes(doc.n_rows(), doc.n_cols());
            if minimum > index::MEMORY_DECISION_THRESHOLD {
                return Err(AppError::invalid(format!(
                    "the cells alone would take at least {} MiB — export a slice instead, or convert anyway",
                    minimum / (1024 * 1024)
                )));
            }
            // F32 columnar documents carry their own open-time estimate (the
            // CSV sampler cannot read a binary parquet/arrow file).
            if let Some(columnar) = doc.columnar_handle() {
                if columnar.convert_needs_decision() {
                    return Err(AppError::invalid(format!(
                        "the estimated in-memory size is about {} MB, which may exhaust memory — \
                         export a slice instead, or convert anyway",
                        columnar.editable_estimate() / (1024 * 1024)
                    )));
                }
            } else if let Some(path) = doc.path.as_deref() {
                let est = index::estimate(path)?;
                if est.needs_decision {
                    return Err(AppError::invalid(format!(
                        "the estimated in-memory size is about {} MB, which may exhaust memory — \
                         export a slice instead, or convert anyway",
                        est.estimated_memory / (1024 * 1024)
                    )));
                }
            }
        }
    }

    let ctx = jobs.begin_for_app(&app, "convertEditable", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            // Stream the rows out under a read lock (reads stay available),
            // then commit under a brief write lock, revision-guarded.
            let (rows, schemas, revision) = {
                let doc = handle.read().map_err(poisoned)?;
                if doc.is_editable() {
                    return Err(AppError::invalid("document is already editable"));
                }
                // F32 columnar documents convert through the Option plane so
                // NULL stays distinct from the empty string: each
                // null-containing column gets a collision-free null token
                // recorded in its schema.
                if let Some(columnar) = doc.columnar_handle() {
                    let plan = crate::parquet_arrow::plan_editable(columnar, Some(ctx))?;
                    let mut schemas = plan.schemas;
                    for (i, schema) in schemas.iter_mut().enumerate() {
                        if let Some(id) = doc.column_ids().get(i) {
                            schema.column_id = id.clone();
                        }
                    }
                    (plan.rows, Some(schemas), doc.revision())
                } else {
                    let n = doc.n_rows();
                    ctx.set_total(n as u64);
                    let mut rows: Vec<Vec<String>> = Vec::with_capacity(n);
                    let mut pending = 0u64;
                    doc.visit_rows(0..n, &mut |_, row| {
                        rows.push(row.to_vec());
                        pending += 1;
                        if pending >= 4096 {
                            ctx.advance(pending)?;
                            pending = 0;
                        }
                        Ok(true)
                    })?;
                    ctx.advance(pending)?;
                    (rows, None, doc.revision())
                }
            };
            ctx.check()?; // last cancellation point before the commit

            let mut doc = handle.write().map_err(poisoned)?;
            // A concurrent reindex/filter would have bumped the revision; the
            // materialised rows would no longer match.
            doc.check_revision(revision)?;
            doc.make_editable(rows)?;
            if let Some(schemas) = schemas {
                apply_columnar_schemas(&mut doc, schemas);
                // F32: the editable rows no longer mirror the binary
                // parquet/arrow file — cut the path so a subsequent Save can
                // never write CSV bytes over the columnar source. The
                // document continues as an unsaved derived table (Save asks
                // for a new destination; closing warns).
                doc.path = None;
                doc.set_fingerprint(None);
                doc.mark_derived_unsaved();
            } else if doc.path.is_some() {
                attach_journal_if_enabled(&app, &mut doc);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

fn reindex_settings(doc: &Document) -> index::IndexSettings {
    let meta = doc.meta();
    index::IndexSettings {
        has_header_row: Some(meta.has_header_row),
        encoding: Some(encoding::from_name(&meta.encoding)),
        delimiter: Some(util::delimiter_to_byte(&meta.delimiter)),
        ..Default::default()
    }
}

/// Rebuild an indexed document's record index from its file (the reload path
/// after an external change), keeping the effective parse settings.
/// Runs as a job (progress = bytes, cancellable).
#[tauri::command]
pub async fn start_reindex(
    doc_id: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    let (path, settings, expected_revision) = {
        let doc = handle.read().map_err(poisoned)?;
        if doc.is_editable() {
            return Err(AppError::invalid(
                "only indexed documents reload by re-indexing",
            ));
        }
        // The CSV indexer cannot read a binary columnar file; F32 documents
        // reload by reopening the file through the columnar open flow.
        if doc.columnar_handle().is_some() {
            return Err(AppError::invalid(
                "Parquet/Arrow documents reload by reopening the file",
            ));
        }
        let path = doc
            .path
            .clone()
            .ok_or_else(|| AppError::invalid("document has no file to reload"))?;
        (path, reindex_settings(&doc), doc.revision())
    };
    let cache_root = index_cache_root(&app)?;

    let ctx = jobs.begin_for_app(&app, "reindex", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let total = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            ctx.set_total(total);
            let fingerprint = util::stat_fingerprint(&path);
            let indexed = index::build_index(&path, &cache_root, &settings, &mut |delta| {
                ctx.advance(delta)
            })?;

            let mut doc = handle.write().map_err(poisoned)?;
            ctx.check()?;
            let fresh = Document::from_index(doc_id, Some(path), indexed);
            replace_document(&mut doc, fresh, expected_revision, fingerprint)
        })
        .await;
    });
    Ok(job_id)
}

/// Parse the document's file with new delimiter/encoding/header overrides and
/// describe the outcome WITHOUT touching the open document. The apply step is
/// separate ([`apply_reparse`]) and guarded by the revision echoed back here.
#[tauri::command]
pub async fn preview_reparse(
    doc_id: u64,
    options: OpenOptions,
    max_rows: usize,
    state: Db<'_>,
) -> AppResult<ReparsePreview> {
    let (path, current) = read_doc(&state, doc_id, |doc| {
        doc.ensure_editable()?;
        let path = doc
            .path
            .clone()
            .ok_or_else(|| AppError::invalid("document has no file to reopen"))?;
        Ok((path, CurrentInterpretation::of(doc)))
    })?;

    let opt_delim = options
        .delimiter
        .as_deref()
        .map(util::checked_delimiter)
        .transpose()?;
    let opt_enc = options.encoding.as_deref().map(encoding::from_name);
    let (parsed, _) = parse_file(path, opt_delim, opt_enc).await?;
    let has_header = options.has_header_row.unwrap_or(current.has_header_row);

    Ok(reopen::build_preview(
        parsed, has_header, &current, max_rows,
    ))
}

/// Re-read the document's file with new settings, replacing the open document.
/// Rejected when the document changed since `expected_revision` was captured
/// (so unsaved edits can never be discarded without fresh confirmation); a
/// parse failure leaves the current document untouched.
#[tauri::command]
pub async fn apply_reparse(
    doc_id: u64,
    options: OpenOptions,
    expected_revision: u64,
    preserve_dialect: Option<bool>,
    app: tauri::AppHandle,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let (path, current_header, dialect) = read_doc(&state, doc_id, |doc| {
        // Indexed documents reload through `start_reindex` (streaming), never
        // by materialising the whole file here.
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        let path = doc
            .path
            .clone()
            .ok_or_else(|| AppError::invalid("document has no file to reopen"))?;
        let dialect = if preserve_dialect.unwrap_or(false) {
            doc.dialect().cloned()
        } else {
            None
        };
        Ok((path, doc.has_header_row(), dialect))
    })?;

    let opt_delim = options
        .delimiter
        .as_deref()
        .map(util::checked_delimiter)
        .transpose()?;
    let opt_enc = options.encoding.as_deref().map(encoding::from_name);
    let (parsed, fingerprint) =
        parse_source_file(path.clone(), opt_delim, opt_enc, dialect.clone()).await?;
    let has_header = options.has_header_row.unwrap_or(current_header);

    write_doc(&state, doc_id, |doc| {
        let mut fresh = Document::from_parsed(doc_id, Some(path), parsed, has_header);
        fresh.set_dialect(dialect);
        replace_document(doc, fresh, expected_revision, fingerprint)?;
        attach_journal_if_enabled(&app, doc);
        Ok(doc.meta())
    })
}

// ----- follow / tail mode (F19) -----------------------------------------------

/// Open a plain, uncompressed file in READ-ONLY follow mode (F19): a full
/// parse, then a watcher that appends complete records as the file grows.
#[tauri::command]
pub async fn start_follow(
    path: String,
    app: tauri::AppHandle,
    state: Db<'_>,
    follows: State<'_, FollowRegistry>,
) -> AppResult<DocumentMeta> {
    let source = PathBuf::from(&path);
    if !source.is_file() {
        return Err(AppError::invalid("not a file"));
    }
    let start =
        tauri::async_runtime::spawn_blocking(move || follow::open_snapshot(Path::new(&path)))
            .await
            .map_err(|e| AppError::Other(format!("background task failed: {e}")))??;
    let delimiter = start.parsed.delimiter;
    let has_header = looks_like_header(&start.parsed.records);

    let mut guard = lock(&state)?;
    let id = guard.alloc_id();
    let mut doc = Document::from_parsed(id, Some(source.clone()), start.parsed, has_header);
    doc.set_fingerprint(start.fingerprint);
    doc.set_follow(true);
    let n_cols = doc.n_cols();
    let meta = doc.meta();
    guard.insert(doc);
    let handle = guard.doc(id)?;
    drop(guard);

    let control = follow::spawn_watcher(
        app,
        handle,
        follow::WatcherConfig {
            doc_id: id,
            path: source,
            start_offset: start.offset,
            delimiter,
            n_cols,
            identity: start.identity,
        },
        start.parser,
        start.opening,
    );
    follows.insert(id, control);
    Ok(meta)
}

/// Pause or resume a follow watcher. Pausing stops VIEW updates only —
/// the file keeps its bytes and polling resumes from the same offset.
#[tauri::command]
pub fn set_follow_paused(
    doc_id: u64,
    paused: bool,
    follows: State<'_, FollowRegistry>,
) -> AppResult<()> {
    if follows.set_paused(doc_id, paused) {
        Ok(())
    } else {
        Err(AppError::invalid("that document is not being followed"))
    }
}

/// Filter the grid to rows from `from_row` onward (F19: "only newly added
/// rows"). The range is LIVE — records appended by the watcher extend it —
/// and clearing uses the ordinary clear_filter.
#[tauri::command]
pub fn set_row_range_filter(
    doc_id: u64,
    from_row: usize,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        let rows: Vec<usize> = (from_row.min(doc.n_rows())..doc.n_rows()).collect();
        doc.set_follow_range(Some(from_row));
        doc.set_filter(rows)?;
        Ok(doc.meta())
    })
}

/// Stop following and enable editing. An incomplete or changed snapshot
/// has no destination until the user chooses one with Save As.
#[tauri::command]
pub fn stop_follow(
    doc_id: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    follows: State<'_, FollowRegistry>,
) -> AppResult<()> {
    write_doc(&state, doc_id, |doc| {
        if follows.finish(doc)? && doc.path.is_some() {
            attach_journal_if_enabled(&app, doc);
        }
        Ok(())
    })
}

// ----- advanced dialect / preamble import (F18) -----------------------------------

/// Parse the document's file under a full dialect (preamble skips, comment
/// prefix, custom quoting/escaping, multi-row headers, null tokens) and
/// describe the outcome WITHOUT touching the open document.
#[tauri::command]
pub async fn preview_dialect(
    doc_id: u64,
    mut dialect: CsvDialectOptions,
    state: Db<'_>,
) -> AppResult<DialectPreview> {
    let path = read_doc(&state, doc_id, |doc| {
        doc.ensure_editable()?;
        dialect
            .encoding
            .get_or_insert_with(|| doc.encoding_name().to_string());
        doc.path
            .clone()
            .ok_or_else(|| AppError::invalid("document has no file to reinterpret"))
    })?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_source_bytes(&path)?;
        dialect::preview(&bytes, &dialect)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Commit only if no edit, conversion, Save As or reload raced the parse.
/// Column IDs restart positionally. Schema and dictionary follow those IDs,
/// while annotations remain owned by the document-ID keyed registry.
fn replace_document(
    doc: &mut Document,
    mut fresh: Document,
    expected_revision: u64,
    fingerprint: Option<FileFingerprint>,
) -> AppResult<()> {
    doc.check_revision(expected_revision)?;
    if doc.path != fresh.path {
        return Err(AppError::invalid("the document path changed during reload"));
    }
    // A journal against the old interpretation would replay at stale row
    // coordinates. Remove it only after all commit checks have passed.
    if let Some(journal) = doc.take_journal() {
        journal.delete();
    }
    fresh.set_revision(doc.revision() + 1);
    fresh.set_fingerprint(fingerprint);
    fresh.inherit_schema(doc);
    fresh.inherit_dictionary(doc);
    *doc = fresh;
    Ok(())
}

/// Re-read the document's file under the previewed dialect, replacing the
/// open document — the same guarded reparse workflow as F02: rejected when
/// the document moved past `expected_revision`, so unsaved edits are never
/// silently discarded, and a parse failure leaves everything untouched.
/// Saving afterwards writes only the current grid — skipped preamble and
/// comment records are never re-added.
#[tauri::command]
pub async fn apply_dialect(
    doc_id: u64,
    mut dialect: CsvDialectOptions,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let path = read_doc(&state, doc_id, |doc| {
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        dialect
            .encoding
            .get_or_insert_with(|| doc.encoding_name().to_string());
        doc.path
            .clone()
            .ok_or_else(|| AppError::invalid("document has no file to reinterpret"))
    })?;

    let (parsed_file, fingerprint) =
        parse_source_file(path.clone(), None, None, Some(dialect.clone())).await?;

    write_doc(&state, doc_id, |doc| {
        let has_headers = dialect.header_row_index.is_some();
        let mut fresh = Document::from_parsed(doc_id, Some(path), parsed_file, has_headers);
        fresh.set_dialect(Some(dialect));
        replace_document(doc, fresh, expected_revision, fingerprint)?;
        attach_journal_if_enabled(&app, doc);
        Ok(doc.meta())
    })
}

/// The stored fingerprint of the document's backing file, if any.
#[tauri::command]
pub fn get_file_fingerprint(doc_id: u64, state: Db<'_>) -> AppResult<Option<FileFingerprint>> {
    read_doc(&state, doc_id, |doc| Ok(doc.fingerprint()))
}

/// Compare the stored source fingerprint with the file on disk to detect
/// modifications made outside CEESVEE. Never mutates anything.
#[tauri::command]
pub async fn check_external_change(doc_id: u64, state: Db<'_>) -> AppResult<ExternalChange> {
    let (path, stored) = read_doc(&state, doc_id, |doc| {
        Ok((doc.path.clone(), doc.fingerprint()))
    })?;

    let Some(path) = path else {
        // Unsaved documents have no backing file to drift from.
        return Ok(ExternalChange {
            changed: false,
            exists: false,
            disk: None,
            stored,
        });
    };

    let disk = tauri::async_runtime::spawn_blocking(move || util::stat_fingerprint(&path))
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))?;

    Ok(ExternalChange {
        // Only meaningful when we have a baseline: a missing stored
        // fingerprint (legacy sessions) never reports a change.
        changed: stored.is_some() && disk != stored,
        exists: disk.is_some(),
        disk,
        stored,
    })
}

#[tauri::command]
pub fn new_document(
    rows: Option<usize>,
    cols: Option<usize>,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let rows = rows.unwrap_or(50);
    let cols = cols.unwrap_or(4).max(1);
    // Include header, ID and revision storage even on a zero-row sheet.
    if crate::document::grid_bytes(rows.saturating_add(4), cols) > index::MEMORY_DECISION_THRESHOLD
    {
        return Err(AppError::invalid(
            "the new table is too large to create in memory",
        ));
    }
    let mut guard = lock(&state)?;
    let id = guard.alloc_id();
    let doc = Document::new_empty(id, cols, rows);
    let meta = doc.meta();
    guard.insert(doc);
    Ok(meta)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn close_document(
    doc_id: u64,
    expected_revision: u64,
    state: Db<'_>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
    profile_cache: State<'_, ProfileCache>,
    schema_scan_cache: State<'_, SchemaScanCache>,
    dedup_cache: State<'_, DedupCache>,
    compare_cache: State<'_, CompareCache>,
    cluster_cache: State<'_, ClusterCache>,
    semantic_cache: State<'_, SemanticCache>,
    crossval_cache: State<'_, CrossValCache>,
    outlier_cache: State<'_, OutlierCache>,
    append_cache: State<'_, AppendCache>,
    pii_cache: State<'_, PiiCache>,
    annotations: State<'_, AnnotationRegistry>,
    highlight_store: State<'_, HighlightStore>,
    follows: State<'_, FollowRegistry>,
) -> AppResult<()> {
    // A newer edit may have landed while the discard prompt was open.
    // A live read-only stream can advance safely because it has no edits.
    write_doc(&state, doc_id, |doc| {
        if doc.is_dirty() {
            doc.check_revision(expected_revision)?;
        }
        lock(&state)?.remove(doc_id);
        if let Some(journal) = doc.take_journal() {
            journal.delete();
        }
        Ok(())
    })?;
    follows.stop(doc_id);
    diagnostics_cache.remove(doc_id);
    profile_cache.remove_doc(doc_id);
    schema_scan_cache.remove_doc(doc_id);
    dedup_cache.remove(doc_id);
    compare_cache.remove_doc(doc_id);
    cluster_cache.remove(doc_id);
    semantic_cache.remove(doc_id);
    crossval_cache.remove(doc_id);
    outlier_cache.remove(doc_id);
    append_cache.remove(doc_id);
    pii_cache.remove(doc_id);
    annotations.remove(doc_id);
    highlight_store.remove_doc(doc_id);
    Ok(())
}

// ----- fuzzy value clustering (F24) ------------------------------------------

/// The last completed cluster report for a document, if any. Carries the
/// revision it was computed against; the UI offers a rescan when stale.
#[tauri::command]
pub fn get_cluster_report(
    doc_id: u64,
    cluster_cache: State<'_, ClusterCache>,
) -> Option<ClusterReport> {
    cluster_cache.get(doc_id)
}

/// Start a clustering scan as a cancellable job (F24). The report lands in
/// the cluster cache; nothing is ever applied automatically.
#[tauri::command]
pub async fn start_cluster_scan(
    doc_id: u64,
    spec: ClusterSpec,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    cluster_cache: State<'_, ClusterCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let sink = cluster_cache.share();
    let ctx = jobs.begin_for_app(&app, "cluster", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report = cluster::scan(&doc, &spec, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, report);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Apply the ACCEPTED cluster mappings as ONE undoable operation (F24),
/// guarded by the revision the report was computed against.
#[tauri::command]
pub fn apply_value_clusters(
    doc_id: u64,
    column: usize,
    mapping: Vec<(String, String)>,
    scope: ExportScope,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        let changes = cluster::mapping_changes(doc, column, &mapping, &scope)?;
        doc.set_cells(changes)?;
        Ok(doc.meta())
    })
}

// ----- semantic data-type detection (F26) ------------------------------------

/// The last completed semantic report for a document, if any. Carries the
/// revision it was computed against and whether it came from a sample.
#[tauri::command]
pub fn get_semantic_report(
    doc_id: u64,
    semantic_cache: State<'_, SemanticCache>,
) -> Option<SemanticReport> {
    semantic_cache.get(doc_id)
}

/// Start a semantic-type scan over every column as a cancellable job (F26).
/// Detection is strictly read-only; large indexed documents are sampled and
/// the report says so.
#[tauri::command]
pub async fn start_semantic_scan(
    doc_id: u64,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    semantic_cache: State<'_, SemanticCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let sink = semantic_cache.share();
    let ctx = jobs.begin_for_app(&app, "semantic", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report = semantic::scan(&doc, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, report);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Filter the grid to rows whose cell in `column` is valid (or invalid) for
/// a semantic type. Blank cells match neither filter.
#[tauri::command]
pub async fn apply_semantic_filter(
    doc_id: u64,
    column: usize,
    semantic: SemanticType,
    keep_valid: bool,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        // Compute against a consistent read snapshot first…
        let rows = {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            semantic::semantic_rows(&doc, column, semantic, keep_valid)?
        };
        // …then swap the filter view in (re-checked: an edit may have raced).
        let mut doc = handle.write().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        doc.set_filter(rows)?;
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Preview exactly what a semantic quick action would change — counts plus
/// leading before/after examples. Nothing is mutated.
#[tauri::command]
pub async fn preview_semantic_action(
    doc_id: u64,
    column: usize,
    semantic: SemanticType,
    action: SemanticAction,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<SemanticActionPreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        // Actions mutate, so previews are for editable documents only.
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        semantic::preview_action(&doc, column, semantic, action)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Apply a previewed semantic action as ONE undoable operation, guarded by
/// the preview's revision. In-place actions commit via `set_cells`; the
/// extraction actions insert a new column right after the source.
#[tauri::command]
pub async fn apply_semantic_action(
    doc_id: u64,
    column: usize,
    semantic: SemanticType,
    action: SemanticAction,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = handle.write().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        let (changes, new_column) = semantic::action_changes(&doc, column, semantic, action)?;
        match new_column {
            Some((name, values)) => {
                doc.replace_columns(Vec::new(), column + 1, vec![(name, values)])?;
            }
            None => doc.set_cells(changes)?,
        }
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

// ----- cross-column validation (F27) -----------------------------------------

/// The last completed cross-validation report (with the rules it ran).
#[tauri::command]
pub fn get_crossval_report(
    doc_id: u64,
    crossval_cache: State<'_, CrossValCache>,
) -> Option<(Vec<CrossRule>, CrossValReport)> {
    crossval_cache.get(doc_id)
}

/// Run cross-column rules as a cancellable job (F27). Rule configurations
/// are validated (shape + column resolution) before any row is read.
#[tauri::command]
pub async fn start_crossval_scan(
    doc_id: u64,
    rules: Vec<CrossRule>,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    crossval_cache: State<'_, CrossValCache>,
) -> AppResult<u64> {
    crossval::validate_rules(&rules)?;
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let sink = crossval_cache.share();
    let ctx = jobs.begin_for_app(&app, "crossval", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report = crossval::scan(&doc, &rules, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, (rules, report));
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Filter the grid to rows violating one rule (`rule`) or any rule (None),
/// guarded by the report's revision so stale results cannot be applied.
#[tauri::command]
pub async fn apply_crossval_filter(
    doc_id: u64,
    rules: Vec<CrossRule>,
    rule: Option<usize>,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let rows = {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            crossval::violating_rows(&doc, &rules, rule)?
        };
        let mut doc = handle.write().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        doc.set_filter(rows)?;
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

// ----- missing-value repair (F29) --------------------------------------------

/// Preview exactly what a repair would do — affected cells, removals, the
/// computed fill values, and leading before/after examples. Never mutates.
#[tauri::command]
pub async fn preview_repair(
    doc_id: u64,
    spec: RepairSpec,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<RepairPreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        Ok(repair::compute(&doc, &spec)?.preview)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Apply a previewed repair as ONE undoable operation, guarded by the
/// preview's revision. Cell fills commit via `set_cells`; the removal
/// operations delete whole rows/columns (explicitly confirmed in the UI).
#[tauri::command]
pub async fn apply_repair(
    doc_id: u64,
    spec: RepairSpec,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = handle.write().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        let computed = repair::compute(&doc, &spec)?;
        if !computed.remove_rows.is_empty() {
            doc.delete_rows(computed.remove_rows)?;
        } else if !computed.remove_columns.is_empty() {
            doc.delete_columns(computed.remove_columns)?;
        } else {
            doc.set_cells(computed.changes)?;
        }
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

// ----- outlier and anomaly finder (F30) --------------------------------------

/// The last completed outlier report + the spec that produced it.
#[tauri::command]
pub fn get_outlier_report(
    doc_id: u64,
    outlier_cache: State<'_, OutlierCache>,
) -> Option<CachedOutlier> {
    outlier_cache.get(doc_id)
}

/// Run an outlier scan as a cancellable job (F30). Read-only — scanning
/// never marks the document dirty.
#[tauri::command]
pub async fn start_outlier_scan(
    doc_id: u64,
    spec: OutlierSpec,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    outlier_cache: State<'_, OutlierCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let sink = outlier_cache.share();
    let ctx = jobs.begin_for_app(&app, "outlier", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report = outlier::scan(&doc, &spec, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, (spec, report));
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Filter the grid to the rows holding flagged values, guarded by the
/// report's revision (a stale report cannot be applied).
#[tauri::command]
pub async fn apply_outlier_filter(
    doc_id: u64,
    spec: OutlierSpec,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let rows = {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            outlier::flagged_rows(&doc, &spec)?
        };
        let mut doc = handle.write().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        doc.set_filter(rows)?;
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Preview a corrective action — counts plus before/after examples.
#[tauri::command]
pub async fn preview_outlier_action(
    doc_id: u64,
    spec: OutlierSpec,
    action: OutlierAction,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<OutlierActionPreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        Ok(outlier::action_changes(&doc, &spec, action)?.preview)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Apply a previewed corrective action as ONE undoable operation.
#[tauri::command]
pub async fn apply_outlier_action(
    doc_id: u64,
    spec: OutlierSpec,
    action: OutlierAction,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = handle.write().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        let computed = outlier::action_changes(&doc, &spec, action)?;
        if !computed.remove_rows.is_empty() {
            // Row removal shifts the absolute indices an active row view
            // refers to — drop it first, like every structural delete path.
            doc.clear_row_view();
            doc.delete_rows(computed.remove_rows)?;
        } else {
            doc.set_cells(computed.changes)?;
        }
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

// ----- multi-file append (F20) ------------------------------------------------

/// Resolve front-end append inputs: open documents to their shared handles
/// (with their display names), files to validated paths.
fn resolve_append_inputs(
    state: &Db<'_>,
    inputs: Vec<AppendInput>,
) -> AppResult<Vec<append::ResolvedInput>> {
    if inputs.is_empty() {
        return Err(AppError::invalid("pick at least one input"));
    }
    let mut resolved = Vec::with_capacity(inputs.len());
    for input in inputs {
        match input {
            AppendInput::OpenDoc { doc_id } => {
                let handle = doc_handle(state, doc_id)?;
                let name = {
                    let doc = handle.read().map_err(poisoned)?;
                    doc.meta().file_name
                };
                resolved.push(append::ResolvedInput::Doc { name, doc: handle });
            }
            AppendInput::File { path } => {
                let path = PathBuf::from(path);
                if !path.is_file() {
                    return Err(AppError::invalid(format!("not a file: {}", path.display())));
                }
                let name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| path.display().to_string());
                resolved.push(append::ResolvedInput::File { name, path });
            }
        }
    }
    Ok(resolved)
}

/// Preview an append: output schema, per-input mappings and warnings,
/// projected rows and backing. Nothing is created.
#[tauri::command]
pub async fn preview_append(
    inputs: Vec<AppendInput>,
    options: AppendOptions,
    state: Db<'_>,
) -> AppResult<AppendPreview> {
    let resolved = resolve_append_inputs(&state, inputs)?;
    tauri::async_runtime::spawn_blocking(move || append::preview(&resolved, &options))
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Run the append as a cancellable job (kind "derive"). The NEW document
/// registers under the returned doc id when the job finishes; input tabs
/// and files are never modified.
#[tauri::command]
pub async fn start_append(
    inputs: Vec<AppendInput>,
    options: AppendOptions,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    append_cache: State<'_, AppendCache>,
) -> AppResult<IndexedOpenStart> {
    let resolved = resolve_append_inputs(&state, inputs)?;
    let doc_id = lock(&state)?.alloc_id();
    let cache_root = index_cache_root(&app)?;
    let sink = append_cache.share();

    let ctx = jobs.begin_for_app(&app, "derive", Some(doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let (doc, report) = append::run(&resolved, &options, doc_id, cache_root, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, report);
            }
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart { job_id, doc_id })
}

/// The per-input outcome report of a finished append.
#[tauri::command]
pub fn get_append_report(
    doc_id: u64,
    append_cache: State<'_, AppendCache>,
) -> Option<AppendReport> {
    append_cache.get(doc_id)
}

// ----- group-by aggregations (F22) ---------------------------------------------

/// Preview a group-by: schema, group count, ignored-invalid counts, and
/// sample output rows. Nothing is created.
#[tauri::command]
pub async fn preview_group_by(
    doc_id: u64,
    spec: GroupBySpec,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<GroupByPreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        groupby::preview(&doc, &spec)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Run a group-by as a cancellable "derive" job into a NEW document (F22).
#[tauri::command]
pub async fn start_group_by(
    doc_id: u64,
    spec: GroupBySpec,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let handle = doc_handle(&state, doc_id)?;
    let new_doc_id = lock(&state)?.alloc_id();
    let cache_root = index_cache_root(&app)?;

    let ctx = jobs.begin_for_app(&app, "derive", Some(new_doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let source = handle.read().map_err(poisoned)?;
            source.check_revision(expected_revision)?;
            let doc = groupby::run(&source, &spec, new_doc_id, cache_root, ctx)?;
            drop(source);
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart {
        job_id,
        doc_id: new_doc_id,
    })
}

// ----- crash recovery (F16) -------------------------------------------------------

/// Recoverable sessions found at startup (expired journals swept first).
#[tauri::command]
pub fn list_recovery_sessions(app: tauri::AppHandle) -> AppResult<Vec<RecoverableSession>> {
    let dir = recovery_dir(&app)?;
    let settings = settings::load_settings(&settings_dir(&app)?);
    journal::sweep_expired(&dir, settings.recovery_retention_days.max(1));
    Ok(journal::scan_recoverable(&dir))
}

/// Guard: a journal path handed back by the UI must live INSIDE the
/// recovery directory — never delete or read arbitrary files.
fn checked_journal_path(app: &tauri::AppHandle, journal_path: &str) -> AppResult<PathBuf> {
    let dir = recovery_dir(app)?;
    checked_recovery_file(&dir, Path::new(journal_path))
}

fn checked_recovery_file(dir: &Path, path: &Path) -> AppResult<PathBuf> {
    let canonical_dir = dir
        .canonicalize()
        .map_err(|_| AppError::invalid("no recovery data"))?;
    let canonical = path
        .canonicalize()
        .map_err(|_| AppError::invalid("that recovery session no longer exists"))?;
    if canonical.parent() != Some(canonical_dir.as_path())
        || canonical.extension().and_then(|ext| ext.to_str()) != Some("journal")
        || !path.symlink_metadata()?.is_file()
        || journal::is_active(&canonical)
    {
        return Err(AppError::invalid("not a recovery journal"));
    }
    Ok(canonical)
}

/// Recover a journaled session: reparse the source with the journal's
/// interpretation, replay the operations, and register the result as a
/// DIRTY document. The source file is never written. `open_copy` recovers
/// into an unsaved copy (required when the source changed underneath).
#[tauri::command]
pub async fn recover_session(
    journal_path: String,
    open_copy: bool,
    app: tauri::AppHandle,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let journal_file = checked_journal_path(&app, &journal_path)?;
    let (header, records) = journal::read_journal(&journal_file)?;
    let source = PathBuf::from(&header.path);
    if !source.is_file() {
        return Err(AppError::invalid(
            "the source file no longer exists — use Show Location to find the journal",
        ));
    }
    let disk = util::stat_fingerprint(&source);
    let changed = match (&header.fingerprint, &disk) {
        (Some(a), Some(b)) => a != b,
        _ => true,
    };
    if changed && !open_copy {
        return Err(AppError::invalid(
            "the source file changed since journaling — blind replay is \
             blocked; recover as a copy instead",
        ));
    }

    let id = lock(&state)?.alloc_id();
    let mut doc = recover_baseline(id, &header, open_copy).await?;
    if !open_copy {
        // Journal onward from the recovered baseline BEFORE replay, so the
        // replayed operations are immediately protected again.
        attach_journal_if_enabled(&app, &mut doc);
    } else {
        doc.mark_derived_unsaved();
    }
    let applied = tauri::async_runtime::spawn_blocking(move || -> AppResult<(Document, usize)> {
        let applied = doc.replay_journal_records(&records).inspect_err(|_| {
            // A partial replay isn't a second valid recovery session.
            if let Some(writer) = doc.take_journal() {
                writer.delete();
            }
        })?;
        Ok((doc, applied))
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?;
    let (doc, _applied) = applied?;
    let meta = doc.meta();
    let dir = settings_dir(&app)?;
    let protected = {
        let mut guard = lock(&state)?;
        register_recovered(&dir, &mut guard, doc)
    };
    // Open Copy has no source to journal against. Preserve the original
    // recovery file until the user explicitly discards it in that case.
    if protected {
        let _ = std::fs::remove_file(&journal_file);
    }
    Ok(meta)
}

fn register_recovered(dir: &Path, state: &mut AppState, mut doc: Document) -> bool {
    // The opt-in can change while a long replay runs outside the registry.
    // Check under the registry lock so an opt-out either sees this document
    // in its snapshot, or prevents it from registering a live writer.
    if doc.has_journal() && !settings::load_settings(dir).recovery_enabled {
        if let Some(writer) = doc.take_journal() {
            writer.delete();
        }
    }
    let protected = doc.has_journal();
    state.insert(doc);
    protected
}

async fn recover_baseline(
    id: u64,
    header: &journal::JournalHeader,
    open_copy: bool,
) -> AppResult<Document> {
    let source = PathBuf::from(&header.path);
    let (parsed, fingerprint) = parse_source_file(
        source.clone(),
        Some(util::checked_delimiter(&header.delimiter)?),
        Some(encoding::from_name(&header.encoding)),
        header.dialect.clone(),
    )
    .await?;
    let mut doc = Document::from_parsed(
        id,
        (!open_copy).then_some(source),
        parsed,
        header.has_header_row,
    );
    doc.restore_journal_columns(header)?;
    if !open_copy {
        if header.fingerprint != fingerprint {
            return Err(AppError::invalid("the source file changed during recovery"));
        }
        doc.set_fingerprint(fingerprint);
        doc.set_dialect(header.dialect.clone());
    }
    Ok(doc)
}

/// Discard one recovery session (deletes its journal).
#[tauri::command]
pub fn discard_recovery_session(journal_path: String, app: tauri::AppHandle) -> AppResult<()> {
    let path = checked_journal_path(&app, &journal_path)?;
    std::fs::remove_file(path)?;
    Ok(())
}

/// "Delete all recovery data": wipe every journal.
#[tauri::command]
pub fn delete_all_recovery(app: tauri::AppHandle, state: Db<'_>) -> AppResult<usize> {
    let dir = recovery_dir(&app)?;
    let docs = lock(&state)?.documents();
    clear_recovery_files(&dir, &docs)
}

fn clear_recovery_files(dir: &Path, docs: &[SharedDocument]) -> AppResult<usize> {
    // A writer must never keep appending to an unlinked or deleted file.
    for handle in docs {
        drop(handle.write().map_err(poisoned)?.take_journal());
    }
    Ok(journal::delete_all(dir))
}

// ----- change inspector / selective revert (F15) ---------------------------------

/// Unsaved operations plus whether the saved state sits in the REDO branch
/// (the user undid past the last save — nothing to list, but the document
/// is dirty and Redo returns to the saved state).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesReport {
    pub saved_in_redo: bool,
    pub changes: Vec<ChangeSummary>,
}

/// Every unsaved operation, oldest first, with cell-level samples.
#[tauri::command]
pub fn get_changes(doc_id: u64, state: Db<'_>) -> AppResult<ChangesReport> {
    read_doc(&state, doc_id, |doc| {
        Ok(ChangesReport {
            saved_in_redo: doc.saved_in_redo_branch(),
            changes: doc.changes_since_save(),
        })
    })
}

/// Revert one whole operation (as a NEW, undoable operation).
#[tauri::command]
pub fn revert_change(
    doc_id: u64,
    op_id: u64,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.check_revision(expected_revision)?;
        doc.revert_stack_op(op_id)?;
        Ok(doc.meta())
    })
}

/// Revert specific cells of one cell-edit operation.
#[tauri::command]
pub fn revert_change_cells(
    doc_id: u64,
    op_id: u64,
    cells: Vec<(usize, usize)>,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.check_revision(expected_revision)?;
        doc.revert_cells_of_op(op_id, &cells)?;
        Ok(doc.meta())
    })
}

/// Revert every unsaved edit in one column to its value at the last save.
#[tauri::command]
pub fn revert_column_changes(
    doc_id: u64,
    col: usize,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.check_revision(expected_revision)?;
        doc.revert_column_edits(col)?;
        Ok(doc.meta())
    })
}

/// Revert EVERYTHING since the last save as one undoable operation.
#[tauri::command]
pub fn revert_all_changes(
    doc_id: u64,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.check_revision(expected_revision)?;
        doc.revert_all_changes()?;
        Ok(doc.meta())
    })
}

// ----- PII detection and redaction (F28) -----------------------------------------

/// Append one line to the LOCAL-ONLY audit log: counts and kinds, never
/// values. Best-effort — a failing audit write never blocks a redaction.
fn append_pii_audit(app: &tauri::AppHandle, line: &str) {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("pii-audit.log");
    let epoch = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        use std::io::Write;
        let _ = writeln!(file, "{epoch} {line}");
    }
}

/// Only serve the scan while its data and dictionary are both current.
#[tauri::command]
pub fn get_pii_report(
    doc_id: u64,
    state: Db<'_>,
    pii_cache: State<'_, PiiCache>,
) -> AppResult<Option<CachedPii>> {
    read_doc(&state, doc_id, |doc| Ok(pii_cache.get(doc)))
}

/// Run a PII scan as a cancellable job (F28). Read-only; report samples
/// are masked — raw values never leave the scan.
#[tauri::command]
pub async fn start_pii_scan(
    doc_id: u64,
    spec: PiiSpec,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    pii_cache: State<'_, PiiCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let sink = pii_cache.share();
    let ctx = jobs.begin_for_app(&app, "pii", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report = pii::scan(&doc, &spec, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, (spec, report));
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Preview a redaction: affected counts and MASKED before/after examples.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn preview_redaction(
    doc_id: u64,
    spec: PiiSpec,
    detector: usize,
    column: usize,
    action: RedactionAction,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<RedactionPreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        Ok(pii::redaction_changes(&doc, &spec, detector, column, &action)?.preview)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Apply a previewed redaction as ONE undoable operation, and append a
/// value-free line to the local audit log.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn apply_redaction(
    doc_id: u64,
    spec: PiiSpec,
    detector: usize,
    column: usize,
    action: RedactionAction,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    let result =
        tauri::async_runtime::spawn_blocking(move || -> AppResult<(DocumentMeta, String)> {
            let mut doc = handle.write().map_err(poisoned)?;
            doc.ensure_editable()?;
            doc.check_revision(expected_revision)?;
            let computed = pii::redaction_changes(&doc, &spec, detector, column, &action)?;
            let affected;
            if let Some(col) = computed.remove_column {
                affected = 1;
                doc.delete_columns(vec![col])?;
            } else if !computed.remove_rows.is_empty() {
                affected = computed.remove_rows.len();
                doc.delete_rows(computed.remove_rows)?;
            } else {
                affected = computed.changes.len();
                doc.set_cells(computed.changes)?;
            }
            let detector_label = spec
                .detectors
                .get(detector)
                .map(|d| d.label())
                .unwrap_or_default();
            let action_kind = match action {
                RedactionAction::FixedReplacement { .. } => "fixedReplacement",
                RedactionAction::KeepLast { .. } => "keepLast",
                RedactionAction::FullMask => "fullMask",
                RedactionAction::Pseudonymize { .. } => "pseudonymize",
                RedactionAction::RemoveColumn => "removeColumn",
                RedactionAction::RemoveRows => "removeRows",
            };
            let audit = format!(
                "doc=\"{}\" detector=\"{detector_label}\" column={column} \
             action={action_kind} affected={affected}",
                doc.meta().file_name
            );
            Ok((doc.meta(), audit))
        })
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))??;
    let (meta, audit) = result;
    append_pii_audit(&app, &audit);
    Ok(meta)
}

// ----- data dictionary (F38) ----------------------------------------------------

/// The dictionary editor surface: one row per current column (technical name +
/// inferred F31 type prefilled, stored entry when documented) plus any orphaned
/// entries. `dictionaryRevision` is the metadata revision used to guard edits;
/// documentation edits never move the document `revision` or the dirty flag.
#[tauri::command]
pub fn get_dictionary(doc_id: u64, state: Db<'_>) -> AppResult<DictionaryView> {
    read_doc(&state, doc_id, |doc| Ok(dictionary::view(doc)))
}

/// Insert or replace one column's documentation. An entry with no populated
/// field is removed rather than stored empty. Metadata only: not undoable,
/// never dirties the document. Guarded by the dictionary revision.
#[tauri::command]
pub fn set_dictionary_field(
    doc_id: u64,
    field: DictionaryField,
    expected_dictionary_revision: u64,
    state: Db<'_>,
) -> AppResult<DictionaryView> {
    write_doc(&state, doc_id, |doc| {
        doc.check_dictionary_revision(expected_dictionary_revision)?;
        dictionary::validate_field(&field)?;
        // The entry must key on a column that exists (present or orphaned is
        // fine — it is keyed by stable ID either way).
        if field.is_documented() {
            doc.set_dictionary_field(field);
        } else {
            doc.remove_dictionary_field(&field.column_id);
        }
        Ok(dictionary::view(doc))
    })
}

/// Drop one column's documentation entry (clearing a column, or discarding a
/// single orphan). Guarded by the dictionary revision.
#[tauri::command]
pub fn remove_dictionary_field(
    doc_id: u64,
    column_id: String,
    expected_dictionary_revision: u64,
    state: Db<'_>,
) -> AppResult<DictionaryView> {
    write_doc(&state, doc_id, |doc| {
        doc.check_dictionary_revision(expected_dictionary_revision)?;
        doc.remove_dictionary_field(&column_id);
        Ok(dictionary::view(doc))
    })
}

/// Discard EVERY orphaned entry (documentation whose column is gone). The
/// user's explicit "clean up orphans" action. Guarded by the dictionary
/// revision.
#[tauri::command]
pub fn discard_dictionary_orphans(
    doc_id: u64,
    expected_dictionary_revision: u64,
    state: Db<'_>,
) -> AppResult<DictionaryView> {
    write_doc(&state, doc_id, |doc| {
        doc.check_dictionary_revision(expected_dictionary_revision)?;
        let orphan_ids: Vec<String> = dictionary::orphans(doc)
            .into_iter()
            .map(|o| o.column_id)
            .collect();
        if !orphan_ids.is_empty() {
            let mut dict = doc.dictionary().clone();
            for id in &orphan_ids {
                dict.remove(id);
            }
            doc.set_dictionary(dict);
        }
        Ok(dictionary::view(doc))
    })
}

/// Export the dictionary as versioned JSON, Markdown documentation, or tabular
/// CSV documentation (atomic write via the F03 pipeline).
#[tauri::command]
pub async fn export_dictionary(
    doc_id: u64,
    path: String,
    format: DictionaryFormat,
    state: Db<'_>,
) -> AppResult<()> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let rendered = {
            let doc = handle.read().map_err(poisoned)?;
            dictionary::export_as(&doc, format)?
        };
        save_mod::atomic_write(Path::new(&path), BackupPolicy::None, |file| {
            use std::io::Write;
            file.write_all(rendered.as_bytes())?;
            Ok(rendered.len() as u64)
        })?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Plan a dictionary import: parse the CEESVEE dictionary JSON at `path`, match
/// its entries to current columns by ID or mapped name, and return the merge
/// plan (clean additions + the field-level conflicts that must be resolved
/// before applying). Read-only — nothing changes.
#[tauri::command]
pub async fn preview_dictionary_import(
    doc_id: u64,
    path: String,
    match_by: MergeMatchBy,
    state: Db<'_>,
) -> AppResult<MergePlan> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let json = std::fs::read_to_string(&path)?;
        let imported = dictionary::parse_import(&json)?;
        let doc = handle.read().map_err(poisoned)?;
        Ok(dictionary::plan_merge(&doc, &imported, match_by))
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Apply a dictionary import under an explicit conflict resolution. Fails
/// (changing nothing) if any reported conflict is left unresolved, or if the
/// dictionary moved since the plan was taken. Metadata only: never dirties the
/// document.
#[tauri::command]
pub async fn apply_dictionary_import(
    doc_id: u64,
    path: String,
    match_by: MergeMatchBy,
    resolution: MergeResolution,
    expected_dictionary_revision: u64,
    state: Db<'_>,
) -> AppResult<DictionaryImportOutcome> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let json = std::fs::read_to_string(&path)?;
        let imported = dictionary::parse_import(&json)?;
        let mut doc = handle.write().map_err(poisoned)?;
        doc.check_dictionary_revision(expected_dictionary_revision)?;
        let applied = dictionary::apply_merge(&doc, &imported, match_by, &resolution)?;
        doc.set_dictionary(applied.dictionary);
        Ok(DictionaryImportOutcome {
            matched_columns: applied.matched_columns,
            new_entries: applied.new_entries,
            updated_entries: applied.updated_entries,
            fields_added: applied.fields_added,
            conflicts_resolved: applied.conflicts_resolved,
            unmatched: applied.unmatched,
            view: dictionary::view(&doc),
        })
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

// ----- row bookmarks, tags and notes (F40) ---------------------------------------
//
// Annotations live in the doc_id-keyed [`AnnotationRegistry`], deliberately
// OUTSIDE the document: they survive the whole-`Document` replacement a reparse
// / reindex / convert-to-editable performs (the id is stable) and are re-resolved
// lazily against the current content on every read, so those flows need no change
// — the front end calls `annotations_rematch` after a reload to surface the
// ambiguous / orphaned review list. All edits are metadata: never undoable, never
// dirtying the document, guarded by the store's own revision. Reads run a bounded
// scan of the document (like `apply_diagnostic_filter`); a huge indexed source is
// only ever fully scanned when a record anchor's content drifted (which an
// immutable indexed backing never does) or a key spec is in use.

/// Run `f` with read access to the document and mutable access to its
/// annotation store (both created/looked-up here). Lock order is always
/// document-then-registry.
fn edit_annotations<T>(
    state: &Db<'_>,
    annotations: &State<'_, AnnotationRegistry>,
    doc_id: u64,
    f: impl FnOnce(&Document, &mut annotations::AnnotationStore) -> AppResult<T>,
) -> AppResult<T> {
    let handle = doc_handle(state, doc_id)?;
    let doc = handle.read().map_err(poisoned)?;
    annotations.try_with(doc_id, |store| f(&doc, store))
}

/// Snapshot the annotations panel surface (rematched against the current doc).
#[tauri::command]
pub fn annotations_view(
    doc_id: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.view(&DocumentSource::new(doc), doc.revision(), None)
    })
}

/// Re-resolve every annotation against the current document and return the
/// matched tally plus the ambiguous / orphaned review list. The front end calls
/// this after any reparse / reindex / external-change reload.
#[tauri::command]
pub fn annotations_rematch(
    doc_id: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<RematchReport> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.rematch_report(&DocumentSource::new(doc), None)
    })
}

/// Set (or clear, with `None`) the key columns used to anchor NEW annotations,
/// then re-anchor the matched existing ones to the new mechanism.
#[tauri::command]
pub fn annotations_set_key_spec(
    doc_id: u64,
    key_spec: Option<KeySpec>,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        let source = DocumentSource::new(doc);
        // Re-anchor the existing annotations under the new spec, resolving them
        // under the OLD spec first so keyed notes are not orphaned or silently
        // reattached to the wrong row.
        store.set_key_spec_and_reanchor(&source, key_spec, None)?;
        store.view(&source, doc.revision(), None)
    })
}

/// Set (or clear, with `None`) the default author label carried on new notes.
#[tauri::command]
pub fn annotations_set_author(
    doc_id: u64,
    author: Option<String>,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        store.set_author(author);
        store.view(&DocumentSource::new(doc), doc.revision(), None)
    })
}

/// Star / flag / add or remove tags on the row at `display_row` (translated to
/// its absolute record). Creates the annotation if absent; prunes it if empty.
#[tauri::command]
pub fn annotations_edit_row(
    doc_id: u64,
    display_row: usize,
    patch: RowMarkPatch,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        let record = abs_row(doc, display_row)? as u64;
        let source = DocumentSource::new(doc);
        store.edit_row_marks(&source, record, &patch, None)?;
        store.view(&source, doc.revision(), None)
    })
}

/// Set (or clear, with `text = None`) the ROW note on `display_row`.
#[tauri::command]
pub fn annotations_set_row_note(
    doc_id: u64,
    display_row: usize,
    text: Option<String>,
    author: Option<String>,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        let record = abs_row(doc, display_row)? as u64;
        let source = DocumentSource::new(doc);
        store.set_row_note(&source, record, text, author, None)?;
        store.view(&source, doc.revision(), None)
    })
}

/// Set (or clear, with `text = None`) a CELL note on `column_id` of
/// `display_row`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn annotations_set_cell_note(
    doc_id: u64,
    display_row: usize,
    column_id: String,
    text: Option<String>,
    author: Option<String>,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        let record = abs_row(doc, display_row)? as u64;
        let source = DocumentSource::new(doc);
        store.set_cell_note(&source, record, &column_id, text, author, None)?;
        store.view(&source, doc.revision(), None)
    })
}

/// Delete one whole annotation entry by its stable handle (e.g. discarding a
/// single orphan from the review list).
#[tauri::command]
pub fn annotations_remove_row(
    doc_id: u64,
    handle: u64,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        store.remove_row(handle);
        store.view(&DocumentSource::new(doc), doc.revision(), None)
    })
}

/// Discard every orphaned annotation (no matching row in the current document).
#[tauri::command]
pub fn annotations_discard_orphans(
    doc_id: u64,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        let source = DocumentSource::new(doc);
        store.discard_orphans(&source, None)?;
        store.view(&source, doc.revision(), None)
    })
}

/// Define or update a tag in the namespace.
#[tauri::command]
pub fn annotations_define_tag(
    doc_id: u64,
    tag: TagDef,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        store.define_tag(tag)?;
        store.view(&DocumentSource::new(doc), doc.revision(), None)
    })
}

/// Remove a tag from the namespace and from every row that carries it.
#[tauri::command]
pub fn annotations_remove_tag(
    doc_id: u64,
    name: String,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.check_revision(expected_annotations_revision)?;
        store.remove_tag(&name);
        store.view(&DocumentSource::new(doc), doc.revision(), None)
    })
}

/// Filter the grid to the rows matching an annotation-state predicate
/// (starred / flagged / tagged / has-note …), via the existing row-filter view.
/// Only MATCHED rows contribute — an ambiguous or orphaned annotation is never
/// filtered onto. Guarded by the document revision.
#[tauri::command]
pub fn apply_annotation_filter(
    doc_id: u64,
    predicate: AnnotationPredicate,
    expected_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    let mut doc = handle.write().map_err(poisoned)?;
    doc.check_revision(expected_revision)?;
    let records = {
        let source = DocumentSource::new(&doc);
        annotations.try_with(doc_id, |store| {
            store.matching_records(&source, &predicate, None)
        })?
    };
    let rows: Vec<usize> = records.into_iter().map(|r| r as usize).collect();
    doc.set_filter(rows)?;
    Ok(doc.meta())
}

/// Preview copying a tag into a column (how many rows are affected, what is
/// skipped as ambiguous / orphaned, a bounded sample). The result carries
/// both revisions checked on apply.
#[tauri::command]
pub fn preview_tag_to_column(
    doc_id: u64,
    tag: String,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<TagToColumnPreview> {
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.preview_tag_to_column(&DocumentSource::new(doc), &tag, doc.revision(), None)
    })
}

/// Copy a tag into a real column as ONE undoable document operation: a fresh
/// column (filled for tagged rows, blank elsewhere) or writes into an existing
/// column (only the tagged rows). Guarded by both document and annotation
/// revisions. The notes themselves are untouched.
#[tauri::command]
pub fn apply_tag_to_column(
    doc_id: u64,
    tag: String,
    target: TagToColumnTarget,
    expected_revision: u64,
    expected_annotations_revision: u64,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    let mut doc = handle.write().map_err(poisoned)?;
    doc.check_revision(expected_revision)?;
    doc.ensure_editable()?;
    // record → tag value, computed against a read snapshot of the same doc.
    let writes = {
        let source = DocumentSource::new(&doc);
        annotations.try_with(doc_id, |store| {
            store.tag_to_column_writes(&source, &tag, expected_annotations_revision, None)
        })?
    };
    match target {
        TagToColumnTarget::NewColumn { name } => {
            let n_rows = doc.n_rows();
            let mut values = vec![String::new(); n_rows];
            for (record, value) in writes {
                if let Some(slot) = values.get_mut(record as usize) {
                    *slot = value;
                }
            }
            let insert_at = doc.n_cols();
            doc.replace_columns(Vec::new(), insert_at, vec![(name, values)])?;
        }
        TagToColumnTarget::ExistingColumn { column } => {
            if column >= doc.n_cols() {
                return Err(AppError::invalid("column index out of range"));
            }
            let changes: Vec<(usize, usize, String)> = writes
                .into_iter()
                .map(|(record, value)| (record as usize, column, value))
                .collect();
            // Route through the F31 validation path, exactly like an ordinary
            // cell edit: a strict integer/date/boolean target rejects the whole
            // batch instead of committing tag text it would otherwise refuse;
            // an advisory column applies and records issues. Same undo shape as
            // a direct set_cells.
            schema_ops::apply_validated_cells(&mut doc, changes)?;
        }
    }
    Ok(doc.meta())
}

/// Export the annotations as versioned JSON or flat CSV (atomic write via the
/// F03 pipeline). An EXPLICIT action — notes never leave through an ordinary
/// data export.
#[tauri::command]
pub fn export_annotations(
    doc_id: u64,
    path: String,
    format: AnnotationExportFormat,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<()> {
    let rendered = edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.export_as(&DocumentSource::new(doc), format, None)
    })?;
    save_mod::atomic_write(Path::new(&path), BackupPolicy::None, |file| {
        use std::io::Write;
        file.write_all(rendered.as_bytes())?;
        Ok(rendered.len() as u64)
    })?;
    Ok(())
}

/// The full annotations export envelope for `doc_id` — what the front end writes
/// into the project's `annotations` section, or a sidecar.
#[tauri::command]
pub fn annotations_get_export(
    doc_id: u64,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsExport> {
    annotations.try_with(doc_id, |store| Ok(store.to_export()))
}

/// Hydrate a document's annotation store from an export envelope (from the
/// project section on project open, say). Replaces any current store.
#[tauri::command]
pub fn annotations_load_export(
    doc_id: u64,
    export: AnnotationsExport,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    annotations.set(doc_id, annotations::AnnotationStore::from_export(export))?;
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.view(&DocumentSource::new(doc), doc.revision(), None)
    })
}

/// Load a document's annotations from its sidecar file (`<source>` →
/// `<source>.ceesvee-notes.json`), replacing any current store. An absent
/// sidecar yields an empty store. Used when no project is open.
#[tauri::command]
pub fn annotations_load_sidecar(
    doc_id: u64,
    source_path: String,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<AnnotationsView> {
    let store = annotations::load_sidecar(Path::new(&source_path))?;
    annotations.set(doc_id, store)?;
    edit_annotations(&state, &annotations, doc_id, |doc, store| {
        store.view(&DocumentSource::new(doc), doc.revision(), None)
    })
}

/// Save a document's annotations to its sidecar file (atomic). An empty store
/// deletes the sidecar. When a project is open the front end persists into the
/// project's `annotations` section instead (the project absorbs the sidecar on
/// save — the simple migration rule).
#[tauri::command]
pub fn annotations_save_sidecar(
    doc_id: u64,
    source_path: String,
    annotations: State<'_, AnnotationRegistry>,
) -> AppResult<()> {
    // A fire-and-forget save can race a tab close that already removed the
    // registry entry. Do NOT resurrect an empty store on a miss — that would
    // delete the existing notes file. No store means nothing to persist.
    let Some(store) = annotations.clone_existing(doc_id)? else {
        return Ok(());
    };
    annotations::save_sidecar(Path::new(&source_path), &store)
}

// ----- batch recipes (F25) ------------------------------------------------------

/// Validate a batch (recipe version, steps, templates, distinct output
/// names) without running anything.
#[tauri::command]
pub fn validate_recipe_batch(options: BatchOptions, app: tauri::AppHandle) -> AppResult<()> {
    let profiles = settings::load_settings(&settings_dir(&app)?).profiles;
    recipe::validate_batch(&options, &profiles)
}

/// Run a batch recipe as a cancellable job (kind "batch"). The structured
/// report (one entry per input file) lands in the cache under the job id.
/// A dry run performs every step but writes nothing.
#[tauri::command]
pub async fn start_recipe_batch(
    options: BatchOptions,
    app: tauri::AppHandle,
    jobs: State<'_, JobRegistry>,
    recipe_cache: State<'_, RecipeCache>,
) -> AppResult<u64> {
    let profiles = settings::load_settings(&settings_dir(&app)?).profiles;
    recipe::validate_batch(&options, &profiles)?;
    let sink = recipe_cache.share();
    let ctx = jobs.begin_for_app(&app, "batch", None);
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let report = recipe::run_batch(&options, &profiles, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(job_id, report);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// The report of a finished batch, by its job id.
#[tauri::command]
pub fn get_batch_report(
    job_id: u64,
    consume: Option<bool>,
    recipe_cache: State<'_, RecipeCache>,
) -> Option<BatchReport> {
    recipe_cache.get(job_id, consume)
}

// ----- pivot / unpivot / transpose (F23) ---------------------------------------

/// Preview a reshape: projected dimensions, duplicate pivot coordinates,
/// and column limits. Nothing is created.
#[tauri::command]
pub async fn preview_reshape(
    doc_id: u64,
    spec: ReshapeSpec,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<ReshapePreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        reshape::preview(&doc, &spec)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Run a reshape as a cancellable "derive" job into a NEW document (F23).
#[tauri::command]
pub async fn start_reshape(
    doc_id: u64,
    spec: ReshapeSpec,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let handle = doc_handle(&state, doc_id)?;
    let new_doc_id = lock(&state)?.alloc_id();
    let cache_root = index_cache_root(&app)?;

    let ctx = jobs.begin_for_app(&app, "derive", Some(new_doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let source = handle.read().map_err(poisoned)?;
            source.check_revision(expected_revision)?;
            let doc = reshape::run(&source, &spec, new_doc_id, cache_root, ctx)?;
            drop(source);
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart {
        job_id,
        doc_id: new_doc_id,
    })
}

// ----- relational joins (F21) --------------------------------------------------

/// Cardinality preview of a join — match/unmatched/duplicate-key counts and
/// the projected output size. Nothing is created.
#[tauri::command]
pub async fn preview_join(
    left_doc: u64,
    right_doc: u64,
    spec: JoinSpec,
    left_revision: u64,
    right_revision: u64,
    state: Db<'_>,
) -> AppResult<JoinPreview> {
    let left = doc_handle(&state, left_doc)?;
    let right = doc_handle(&state, right_doc)?;
    tauri::async_runtime::spawn_blocking(move || {
        let left = left.read().map_err(poisoned)?;
        let right = right.read().map_err(poisoned)?;
        left.check_revision(left_revision)?;
        right.check_revision(right_revision)?;
        joins::preview(&left, &right, &spec)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Run a join as a cancellable "derive" job (F21). The NEW document
/// registers under the returned doc id; both sources stay untouched.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_join(
    left_doc: u64,
    right_doc: u64,
    spec: JoinSpec,
    left_revision: u64,
    right_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let left = doc_handle(&state, left_doc)?;
    let right = doc_handle(&state, right_doc)?;
    let doc_id = lock(&state)?.alloc_id();
    let cache_root = index_cache_root(&app)?;

    let ctx = jobs.begin_for_app(&app, "derive", Some(doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let left = left.read().map_err(poisoned)?;
            let right = right.read().map_err(poisoned)?;
            left.check_revision(left_revision)?;
            right.check_revision(right_revision)?;
            let doc = joins::run(&left, &right, &spec, doc_id, cache_root, ctx)?;
            drop(left);
            drop(right);
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart { job_id, doc_id })
}

/// Preview a sampling/partitioning run (F48): resolves the seed (drawing a
/// crypto-random one when none is supplied), sizes the scope, and reports both
/// the projected and the exact per-output counts (plus a strata table and any
/// warnings). Read-only and revision-guarded; nothing is created.
#[tauri::command]
pub async fn preview_sample(
    doc_id: u64,
    request: SampleRequest,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<SamplePreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        let source = DocumentSource::new(&doc);
        let universe = sampling::universe_for(&doc, request.scope);
        sampling::preview(&source, &universe, &request, doc.revision(), None)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Run a sampling/partitioning operation as a cancellable job (F48). `seed` is
/// the value surfaced by [`preview_sample`] — pass it back for reproducibility.
/// Outputs become NEW derived documents (the returned `doc_ids`, registered
/// only once the whole job succeeds so a cancel leaves nothing behind) or CSV
/// files with an optional manifest (a cancel removes every committed file).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_sample(
    doc_id: u64,
    request: SampleRequest,
    seed: u64,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<SampleStart> {
    let handle = doc_handle(&state, doc_id)?;
    let n_outputs = match &request.plan {
        SamplePlan::Sampling(_) => 1,
        SamplePlan::Partitioning(spec) => spec.parts.len(),
    };
    let derived = matches!(request.destination, SampleDestination::DerivedDocuments);
    let cache_root = index_cache_root(&app)?;

    // Reserve the output document ids up front (derived destination only).
    let doc_ids: Vec<u64> = if derived {
        let mut guard = lock(&state)?;
        (0..n_outputs).map(|_| guard.alloc_id()).collect()
    } else {
        Vec::new()
    };

    let job_doc = doc_ids.first().copied().or(Some(doc_id));
    let ctx = jobs.begin_for_app(&app, "sample", job_doc);
    let job_id = ctx.id;
    let app_for_job = app.clone();
    let doc_ids_for_job = doc_ids.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let source_doc = handle.read().map_err(poisoned)?;
            source_doc.check_revision(expected_revision)?;
            let source = DocumentSource::new(&source_doc);
            let universe = sampling::universe_for(&source_doc, request.scope);
            let total = universe.len();
            let plan = sampling::plan_for(&source, &universe, &request, seed, Some(ctx))?;
            match &request.destination {
                SampleDestination::DerivedDocuments => {
                    let (docs, _manifest) = sampling::execute_to_derived(
                        &source,
                        &plan.outputs,
                        &doc_ids_for_job,
                        cache_root,
                        seed,
                        request.scope,
                        request.order,
                        total,
                        &plan.method_label,
                        ctx,
                    )?;
                    // The new documents are registered only after the whole job
                    // succeeds, so a cancellation leaves nothing behind. The
                    // source read guard (a different document's lock) is safe to
                    // hold while taking the registry lock — no lock-order cycle.
                    let registry = app_for_job.state::<Mutex<AppState>>();
                    let mut guard = registry
                        .lock()
                        .map_err(|_| AppError::Other("internal state lock error".into()))?;
                    for doc in docs {
                        guard.insert(doc);
                    }
                    Ok(())
                }
                SampleDestination::Export {
                    dir,
                    base_name,
                    options,
                    write_manifest,
                } => {
                    sampling::execute_to_export(
                        &source,
                        &plan.outputs,
                        Path::new(dir),
                        base_name,
                        options,
                        *write_manifest,
                        seed,
                        request.scope,
                        request.order,
                        total,
                        &plan.method_label,
                        ctx,
                    )?;
                    Ok(())
                }
            }
        })
        .await;
    });
    Ok(SampleStart { job_id, doc_ids })
}

// ----- conditional highlighting (F42) -----------------------------------------

/// Whether any rule references an F40 annotation condition, so the annotation
/// snapshot (and the rematch that resolves it) is built only when needed.
fn needs_annotations(rules: &[HighlightRule]) -> bool {
    rules.iter().any(|r| {
        matches!(
            r.condition,
            HighlightCondition::Bookmarked
                | HighlightCondition::Flagged
                | HighlightCondition::Tagged { .. }
        )
    })
}

/// Translate the annotation store's resolved marks (absolute records) into the
/// highlight evaluator's absolute row indices — the same identity the annotation
/// row-filter uses (a matched record IS the current absolute row).
fn annotation_matches_from(idx: annotations::MarkIndex) -> AnnotationMatches {
    let to_rows = |records: Vec<u64>| records.into_iter().map(|r| r as usize).collect::<Vec<_>>();
    AnnotationMatches {
        revision: idx.revision,
        starred: to_rows(idx.starred),
        flagged: to_rows(idx.flagged),
        tagged: idx
            .tagged
            .into_iter()
            .map(|(tag, records)| (tag, to_rows(records)))
            .collect(),
    }
}

/// Snapshot the analysis caches a highlight query may consume (cloned so the
/// evaluator never holds a cache lock while scanning). When a rule references
/// F40 annotations, the resolved marks are attached too — memoized in the
/// highlight store keyed by the (document, annotation) revisions, so a plain
/// windowed scroll never re-runs the annotation rematch.
#[allow(clippy::too_many_arguments)]
fn analysis_context(
    doc_id: u64,
    doc: &Document,
    rules: &[HighlightRule],
    store: &State<'_, HighlightStore>,
    annotations: &State<'_, AnnotationRegistry>,
    diagnostics_cache: &State<'_, DiagnosticsCache>,
    crossval_cache: &State<'_, CrossValCache>,
    outlier_cache: &State<'_, OutlierCache>,
) -> AppResult<AnalysisContext> {
    let annotation_matches = if needs_annotations(rules) {
        let annotation_revision = annotations.try_with(doc_id, |ann| Ok(ann.revision()))?;
        let matches =
            store.annotation_matches(doc_id, doc.revision(), annotation_revision, || {
                let source = DocumentSource::new(doc);
                let idx = annotations.try_with(doc_id, |ann| ann.mark_index(&source, None))?;
                Ok(annotation_matches_from(idx))
            })?;
        Some(matches)
    } else {
        None
    };
    Ok(AnalysisContext {
        outlier: outlier_cache.get(doc_id),
        crossval: crossval_cache.get(doc_id),
        diagnostics: diagnostics_cache.get(doc_id),
        annotations: annotation_matches,
    })
}

/// The active highlight rules for a document.
#[tauri::command]
pub fn highlight_list_rules(
    doc_id: u64,
    store: State<'_, HighlightStore>,
) -> AppResult<Vec<HighlightRule>> {
    store.list_rules(doc_id)
}

/// Replace the whole active rule set (e.g. applying a named view / profile).
/// Each rule is validated (regex compile / range errors surfaced); unchanged
/// rules keep their cached match sets.
#[tauri::command]
pub fn highlight_set_rules(
    doc_id: u64,
    rules: Vec<HighlightRule>,
    store: State<'_, HighlightStore>,
) -> AppResult<()> {
    store.set_rules(doc_id, rules)
}

/// Insert or replace ONE rule; invalidates only its own cached match set.
#[tauri::command]
pub fn highlight_upsert_rule(
    doc_id: u64,
    rule: HighlightRule,
    store: State<'_, HighlightStore>,
) -> AppResult<()> {
    store.upsert_rule(doc_id, rule)
}

/// Remove one rule (and its cache). Returns whether it existed.
#[tauri::command]
pub fn highlight_delete_rule(
    doc_id: u64,
    rule_id: String,
    store: State<'_, HighlightStore>,
) -> AppResult<bool> {
    store.delete_rule(doc_id, &rule_id)
}

/// Clear every highlight rule for a document.
#[tauri::command]
pub fn highlight_clear(doc_id: u64, store: State<'_, HighlightStore>) -> AppResult<()> {
    store.clear(doc_id)
}

/// Resolve decorations for one bounded display window, already priority-
/// flattened server-side to one winning decoration per cell.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn highlight_window(
    doc_id: u64,
    start: usize,
    count: usize,
    state: Db<'_>,
    store: State<'_, HighlightStore>,
    annotations: State<'_, AnnotationRegistry>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
    crossval_cache: State<'_, CrossValCache>,
    outlier_cache: State<'_, OutlierCache>,
) -> AppResult<HighlightWindow> {
    let rules = store.list_rules(doc_id)?;
    read_doc(&state, doc_id, |doc| {
        let actx = analysis_context(
            doc_id,
            doc,
            &rules,
            &store,
            &annotations,
            &diagnostics_cache,
            &crossval_cache,
            &outlier_cache,
        )?;
        store.window(doc_id, doc, &actx, start, count)
    })
}

/// List every rule matching one display cell, in winning (priority) order.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn highlight_explain(
    doc_id: u64,
    row: usize,
    col: usize,
    state: Db<'_>,
    store: State<'_, HighlightStore>,
    annotations: State<'_, AnnotationRegistry>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
    crossval_cache: State<'_, CrossValCache>,
    outlier_cache: State<'_, OutlierCache>,
) -> AppResult<CellExplanation> {
    let rules = store.list_rules(doc_id)?;
    read_doc(&state, doc_id, |doc| {
        let actx = analysis_context(
            doc_id,
            doc,
            &rules,
            &store,
            &annotations,
            &diagnostics_cache,
            &crossval_cache,
            &outlier_cache,
        )?;
        store.explain(doc_id, doc, &actx, row, col)
    })
}

/// Per-rule live match counts (rule id → count), for the rules dialog.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn highlight_counts(
    doc_id: u64,
    state: Db<'_>,
    store: State<'_, HighlightStore>,
    annotations: State<'_, AnnotationRegistry>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
    crossval_cache: State<'_, CrossValCache>,
    outlier_cache: State<'_, OutlierCache>,
) -> AppResult<Vec<(String, usize)>> {
    let rules = store.list_rules(doc_id)?;
    read_doc(&state, doc_id, |doc| {
        let actx = analysis_context(
            doc_id,
            doc,
            &rules,
            &store,
            &annotations,
            &diagnostics_cache,
            &crossval_cache,
            &outlier_cache,
        )?;
        store.counts(doc_id, doc, &actx)
    })
}

/// Export a highlight match report (JSON or CSV) atomically as a cancellable
/// job. Read-only — building the report never touches the document.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_highlight_report(
    doc_id: u64,
    path: String,
    format: ReportFormat,
    scope: ExportScope,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    store: State<'_, HighlightStore>,
    annotations: State<'_, AnnotationRegistry>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
    crossval_cache: State<'_, CrossValCache>,
    outlier_cache: State<'_, OutlierCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    let rules = store.list_rules(doc_id)?;
    // Resolve the analysis + annotation snapshot up front (against the current
    // revision), so the off-thread report scans a stable, owned context.
    let actx = {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        analysis_context(
            doc_id,
            &doc,
            &rules,
            &store,
            &annotations,
            &diagnostics_cache,
            &crossval_cache,
            &outlier_cache,
        )?
    };
    // Register under the shared "export" kind so the running report is tracked
    // in `fileJobs` and gets the StatusBar progress + Cancel control (and its
    // cancel request actually reaches the row loop below via `ctx`).
    let ctx = jobs.begin_for_app(&app, "export", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report: MatchReport =
                crate::highlight::build_report(rules, &doc, &actx, &scope, Some(ctx))?;
            let bytes = crate::highlight::serialize_report(&report, format)?;
            save_mod::atomic_write(Path::new(&path), BackupPolicy::None, |f| {
                use std::io::Write;
                f.write_all(&bytes)?;
                Ok(bytes.len() as u64)
            })?;
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- multi-facet exploration (F39) -----------------------------------------

/// Snapshot the status-facet row memberships the config asks for, from the live
/// analysis caches (cloned so the engine never holds a cache lock while it
/// scans). Only the status facets actually present in `config` are resolved;
/// any that cannot be sourced are left `None`, so the engine renders them
/// `unresolved` (the UI explains what scan to run). Value facets read the
/// document directly and need no inputs.
///
/// * annotation — always resolvable: the F40 marks are re-resolved against the
///   current document (a matched record IS the current absolute row).
/// * diagnostics — resolvable once a diagnostics report (F02) is cached.
/// * validation — always resolvable: the document's advisory schema issues
///   (F31) are folded with any cached cross-column rules (F27).
/// * duplicate — resolvable when the caller passes the dedup spec/scope (F05);
///   the dedup cache stores only a report, so the rows are recomputed exactly.
#[allow(clippy::too_many_arguments)]
fn facet_inputs(
    doc_id: u64,
    doc: &Document,
    config: &FacetConfig,
    dedup: Option<&DedupSpec>,
    dedup_scope: Option<&ExportScope>,
    annotations: &State<'_, AnnotationRegistry>,
    diagnostics_cache: &State<'_, DiagnosticsCache>,
    crossval_cache: &State<'_, CrossValCache>,
) -> AppResult<FacetInputs> {
    let has = |kind: FacetKind| config.facets.iter().any(|f| f.kind == kind);
    let mut inputs = FacetInputs::default();

    if has(FacetKind::Annotation) {
        let source = DocumentSource::new(doc);
        let idx = annotations.try_with(doc_id, |ann| ann.mark_index(&source, None))?;
        inputs.annotation = Some(StatusInput::from_marks(&idx));
    }
    if has(FacetKind::Diagnostics) {
        if let Some(report) = diagnostics_cache.get(doc_id) {
            inputs.diagnostics = Some(StatusInput::from_diagnostics(doc, &report)?);
        }
    }
    if has(FacetKind::Validation) {
        let rules = crossval_cache
            .get(doc_id)
            .map(|(rules, _)| rules)
            .unwrap_or_default();
        inputs.validation = Some(StatusInput::from_validation(
            doc,
            &rules,
            doc.schema_issues(),
        )?);
    }
    if has(FacetKind::Duplicate) {
        if let (Some(spec), Some(scope)) = (dedup, dedup_scope) {
            inputs.duplicate = Some(StatusInput::from_duplicates(doc, spec, scope)?);
        }
    }
    Ok(inputs)
}

/// Compute every facet's cross-filtered bucket counts against the current
/// document (F39). Read-only: never mutates or dirties the document, so it is
/// safe to recompute on every selection change. Guarded by `expected_revision`.
/// Counts on a very large indexed document may be estimated from a leading
/// sample (`FacetResultSet::sampled`); the applied filter is always exact.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn compute_facets(
    doc_id: u64,
    config: FacetConfig,
    expected_revision: u64,
    dedup: Option<DedupSpec>,
    dedup_scope: Option<ExportScope>,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
    crossval_cache: State<'_, CrossValCache>,
) -> AppResult<FacetResultSet> {
    read_doc(&state, doc_id, |doc| {
        doc.check_revision(expected_revision)?;
        let inputs = facet_inputs(
            doc_id,
            doc,
            &config,
            dedup.as_ref(),
            dedup_scope.as_ref(),
            &annotations,
            &diagnostics_cache,
            &crossval_cache,
        )?;
        crate::facets::compute(doc, &config, &inputs, None)
    })
}

/// Drive the grid row view from the current facet selection (F39): an exact
/// full-document scan of the matching absolute rows, handed to the existing
/// row-filter pipeline so view sort, scoped previews and visible-row export all
/// compose. When no facet is active the facet-driven filter is cleared. A view
/// operation — never enters the undo stack and never dirties the document.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn apply_facets(
    doc_id: u64,
    config: FacetConfig,
    expected_revision: u64,
    dedup: Option<DedupSpec>,
    dedup_scope: Option<ExportScope>,
    state: Db<'_>,
    annotations: State<'_, AnnotationRegistry>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
    crossval_cache: State<'_, CrossValCache>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    let mut doc = handle.write().map_err(poisoned)?;
    doc.check_revision(expected_revision)?;
    if !config.any_active() {
        doc.clear_filter()?;
        return Ok(doc.meta());
    }
    let inputs = facet_inputs(
        doc_id,
        &doc,
        &config,
        dedup.as_ref(),
        dedup_scope.as_ref(),
        &annotations,
        &diagnostics_cache,
        &crossval_cache,
    )?;
    match crate::facets::narrowing_rows(&doc, &config, &inputs)? {
        Some(rows) => doc.set_filter(rows)?,
        // A selection is active, but every active facet is unresolved (e.g. a
        // saved view referencing a deleted column, or a status facet with no
        // cached scan). Applying `matching_rows` here would pass every row and
        // install an all-rows filter that falsely marks the document filtered.
        // Clear the facet-driven view instead — the facet result already reports
        // the facet as unresolved, and it must not narrow anything.
        None => doc.clear_filter()?,
    }
    Ok(doc.meta())
}

/// Convert the active facets to the standard filter-builder tree (F39): a
/// deliberately one-way, lossy conversion. Facets with no faithful column-filter
/// equivalent (semantic, the four status facets, some nullability/boolean
/// exclusions) are reported in `dropped` so the UI can explain what it left out.
#[tauri::command]
pub fn convert_facets_to_filter(
    doc_id: u64,
    config: FacetConfig,
    state: Db<'_>,
) -> AppResult<FacetConversion> {
    read_doc(&state, doc_id, |doc| {
        Ok(crate::facets::to_filter_group(doc, &config))
    })
}

#[tauri::command]
pub fn get_meta(doc_id: u64, state: Db<'_>) -> AppResult<DocumentMeta> {
    read_doc(&state, doc_id, |doc| Ok(doc.meta()))
}

#[tauri::command]
pub fn list_encodings() -> Vec<String> {
    encoding::SUPPORTED.iter().map(|s| s.to_string()).collect()
}

/// Drain and return any files passed at launch (e.g. via "Open with CEESVEE").
#[tauri::command]
pub fn take_pending_files(pending: State<'_, PendingFiles>) -> Vec<String> {
    pending
        .0
        .lock()
        .map(|mut files| std::mem::take(&mut *files))
        .unwrap_or_default()
}

// ----- jobs ----------------------------------------------------------------

/// Request cooperative cancellation of a running background job. Returns
/// whether a job with that id was still running.
#[tauri::command]
pub fn cancel_job(job_id: u64, jobs: State<'_, JobRegistry>) -> bool {
    jobs.cancel(job_id)
}

// ----- diagnostics ---------------------------------------------------------

/// The last completed diagnostics report for a document, if any. The report
/// carries the revision it was computed against; the UI offers a rescan when
/// the document has moved on.
#[tauri::command]
pub fn get_diagnostics(
    doc_id: u64,
    diagnostics_cache: State<'_, DiagnosticsCache>,
) -> Option<DiagnosticsReport> {
    diagnostics_cache.get(doc_id)
}

/// Start a background diagnostics scan, returning its job id immediately.
/// Progress streams over `job-progress`; on `job-finished` (done) the report
/// is available via `get_diagnostics`. Rejected up front when
/// `expected_revision` no longer matches the document.
#[tauri::command]
pub async fn start_diagnostics_scan(
    doc_id: u64,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    diagnostics_cache: State<'_, DiagnosticsCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    // Fail fast (before spawning a job) when the caller's snapshot is stale.
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }

    let ctx = jobs.begin_for_app(&app, "diagnostics", Some(doc_id));
    let job_id = ctx.id;
    let sink = diagnostics_cache.share();
    tauri::async_runtime::spawn(async move {
        // Terminal status (done / cancelled / failed) is emitted by
        // run_blocking; the report only becomes visible on success.
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            // The document may have changed between the fast check above and
            // the read lock being granted; a stale scan would waste work and
            // its result would have to be discarded anyway.
            doc.check_revision(expected_revision)?;
            let report = diagnostics::scan(&doc, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, report);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Replace the document's filter view with the rows affected by a
/// row-filterable diagnostic issue.
#[tauri::command]
pub fn apply_diagnostic_filter(
    doc_id: u64,
    issue_id: String,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.check_revision(expected_revision)?;
        let rows = diagnostics::issue_rows(doc, &issue_id)?;
        doc.set_filter(rows)?;
        Ok(doc.meta())
    })
}

// ----- settings / profiles (F08) -------------------------------------------

fn settings_dir(app: &tauri::AppHandle) -> AppResult<std::path::PathBuf> {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .map_err(|e| AppError::Other(format!("application-data directory unavailable: {e}")))
}

/// Load persisted profiles + preferences (defaults when missing; a corrupt
/// file is preserved as a backup and defaults returned).
#[tauri::command]
pub fn get_settings(app: tauri::AppHandle) -> AppResult<AppSettings> {
    Ok(settings::load_preferences(&settings_dir(&app)?))
}

/// Persist profiles + preferences atomically.
#[tauri::command]
pub fn set_settings(settings: AppSettings, app: tauri::AppHandle, state: Db<'_>) -> AppResult<()> {
    apply_settings(&settings_dir(&app)?, settings, state.inner())
}

fn apply_settings(dir: &Path, settings: AppSettings, state: &Mutex<AppState>) -> AppResult<()> {
    let enabled = settings.recovery_enabled;
    if !settings::save_preferences(dir, settings)? {
        return Ok(());
    }
    let recovery = dir.join("recovery");
    let docs = state.lock().map_err(poisoned)?.documents();
    for handle in docs {
        let mut doc = handle.write().map_err(poisoned)?;
        if !enabled {
            if let Some(mut writer) = doc.take_journal() {
                writer.pause();
                doc.attach_journal(writer);
            }
        } else if !doc.is_dirty()
            && doc.ensure_editable().is_ok()
            && doc.fingerprint().is_some()
            && doc
                .path
                .as_deref()
                .is_some_and(|p| util::stat_fingerprint(p) == doc.fingerprint())
        {
            // Edits made while disabled cannot be reconstructed from disk.
            // Dirty tabs wait for start_save to establish a new baseline.
            doc.reset_journal_baseline();
            if !doc.has_journal() {
                create_journal(&recovery, &mut doc);
            }
        }
    }
    Ok(())
}

/// Check a document against a profile's column and data rules. Read-only.
#[tauri::command]
pub fn validate_profile(
    doc_id: u64,
    profile: FileProfile,
    state: Db<'_>,
) -> AppResult<ProfileValidation> {
    read_doc(&state, doc_id, |doc| {
        settings::validate_profile(doc, &profile)
    })
}

// ----- CSV compare (F09) --------------------------------------------------------

/// Start a comparison of two open documents; returns the job id, which also
/// identifies the stored result. Strictly read-only for both documents.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_compare(
    left_doc_id: u64,
    right_doc_id: u64,
    spec: CompareSpec,
    expected_left_revision: u64,
    expected_right_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    compare_cache: State<'_, CompareCache>,
) -> AppResult<u64> {
    if left_doc_id == right_doc_id {
        return Err(AppError::invalid("pick two different documents to compare"));
    }
    let left_handle = doc_handle(&state, left_doc_id)?;
    let right_handle = doc_handle(&state, right_doc_id)?;
    {
        let (left, right) =
            compare::read_both(&left_handle, &right_handle, left_doc_id, right_doc_id)?;
        left.check_revision(expected_left_revision)?;
        right.check_revision(expected_right_revision)?;
    }

    let ctx = jobs.begin_for_app(&app, "compare", Some(left_doc_id));
    let job_id = ctx.id;
    let sink = compare_cache.share();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let result = {
                let (left, right) =
                    compare::read_both(&left_handle, &right_handle, left_doc_id, right_doc_id)?;
                left.check_revision(expected_left_revision)?;
                right.check_revision(expected_right_revision)?;
                compare::compare(&left, &right, &spec, ctx)?
                // Both read guards drop here, BEFORE the cache lock (keeps
                // the cache -> documents lock order globally consistent).
            };
            if let Ok(mut map) = sink.lock() {
                map.insert(job_id, result);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Summary + identity of a stored comparison.
#[tauri::command]
pub fn get_compare_info(
    compare_id: u64,
    compare_cache: State<'_, CompareCache>,
) -> Option<CompareInfo> {
    compare_cache.with(compare_id, |result| result.info(compare_id))
}

/// One page of hydrated results (keys + cell differences), optionally
/// filtered by status. Rejected once either document moved past the compared
/// revision — stale results are never served.
#[tauri::command]
pub fn get_compare_results(
    compare_id: u64,
    offset: usize,
    count: usize,
    statuses: Option<Vec<String>>,
    state: Db<'_>,
    compare_cache: State<'_, CompareCache>,
) -> AppResult<ComparePage> {
    let filter: Option<Vec<DiffStatus>> = statuses
        .map(|names| {
            names
                .iter()
                .map(|n| {
                    DiffStatus::parse(n)
                        .ok_or_else(|| AppError::invalid(format!("unknown status: {n}")))
                })
                .collect::<AppResult<Vec<_>>>()
        })
        .transpose()?;

    compare_cache
        .with(compare_id, |result| -> AppResult<ComparePage> {
            let left_handle = doc_handle(&state, result.left_doc)?;
            let right_handle = doc_handle(&state, result.right_doc)?;
            let (left, right) = compare::read_both(
                &left_handle,
                &right_handle,
                result.left_doc,
                result.right_doc,
            )?;
            let (records, total_filtered) =
                compare::results_page(result, &left, &right, offset, count, filter.as_deref())?;
            Ok(ComparePage {
                records,
                total_filtered,
            })
        })
        .ok_or_else(|| AppError::invalid("comparison no longer exists"))?
}

/// Export the added / removed / changed rows of a comparison to a file using
/// the atomic streaming pipeline, or a structured JSON change report.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_compare_export(
    compare_id: u64,
    which: String,
    path: String,
    options: ExportOptions,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    compare_cache: State<'_, CompareCache>,
) -> AppResult<u64> {
    let ctx = jobs.begin_for_app(&app, "export", None);
    let job_id = ctx.id;
    let sink = compare_cache.share();
    // Resolve the compare's documents BEFORE touching AppState: every path
    // nests the cache mutex outside the registry mutex (get_compare_results
    // does cache -> doc lookup too), so an ABBA deadlock cannot form.
    let (left_doc, right_doc) = compare_cache
        .with(compare_id, |r| (r.left_doc, r.right_doc))
        .ok_or_else(|| AppError::invalid("comparison no longer exists"))?;
    // Resolve document handles up front (the job outlives this command).
    let state_docs = lock(&state)?;
    let left_handle = state_docs.doc(left_doc)?;
    let right_handle = state_docs.doc(right_doc)?;
    drop(state_docs);

    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let map = sink
                .lock()
                .map_err(|_| AppError::Other("internal compare lock error".into()))?;
            let result = map
                .get(&compare_id)
                .ok_or_else(|| AppError::invalid("comparison no longer exists"))?;
            let (left, right) =
                compare::read_both(&left_handle, &right_handle, left_doc, right_doc)?;
            left.check_revision(result.left_revision)?;
            right.check_revision(result.right_revision)?;

            let dest = std::path::PathBuf::from(&path);
            match which.as_str() {
                "report" => {
                    // Stream the full hydrated record list as a JSON array.
                    save_mod::atomic_write(&dest, options.backup, |file| {
                        use std::io::Write;
                        let mut written: u64 = 0;
                        let mut w = |bytes: &[u8], file: &mut std::fs::File| -> AppResult<()> {
                            file.write_all(bytes)?;
                            written += bytes.len() as u64;
                            Ok(())
                        };
                        w(b"[", file)?;
                        const PAGE: usize = 2048;
                        let mut offset = 0;
                        let mut first = true;
                        loop {
                            ctx.check()?;
                            let (records, _) =
                                compare::results_page(result, &left, &right, offset, PAGE, None)?;
                            if records.is_empty() {
                                break;
                            }
                            for record in &records {
                                if !first {
                                    w(b",\n", file)?;
                                }
                                first = false;
                                let json = serde_json::to_vec(record).map_err(|e| {
                                    AppError::Other(format!("report serialization failed: {e}"))
                                })?;
                                w(&json, file)?;
                            }
                            offset += PAGE;
                        }
                        w(b"]\n", file)?;
                        Ok(written)
                    })?;
                }
                _ => {
                    let status = DiffStatus::parse(&which)
                        .ok_or_else(|| AppError::invalid("unknown export selection"))?;
                    let rows = compare::rows_for_status(result, status);
                    ctx.set_total(rows.len() as u64);
                    // Added rows live in the RIGHT document; everything else
                    // exports from the left.
                    let doc: &Document = if status == DiffStatus::Added {
                        &right
                    } else {
                        &left
                    };
                    let cols: Vec<usize> = (0..doc.n_cols()).collect();
                    save_mod::atomic_write(&dest, options.backup, |file| {
                        export::write_view(doc, &rows, &cols, &options, file, Some(ctx))
                    })?;
                }
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- duplicate finder (F07) --------------------------------------------------

/// The last completed duplicate report for a document, if any (the report
/// carries the revision it was computed against; the UI offers a rescan when
/// the document moves on).
#[tauri::command]
pub fn get_duplicate_report(
    doc_id: u64,
    dedup_cache: State<'_, DedupCache>,
) -> Option<DuplicateReport> {
    dedup_cache.get(doc_id)
}

/// Start a background duplicate scan; returns the job id. On completion the
/// report is cached and available via `get_duplicate_report`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_duplicate_scan(
    doc_id: u64,
    spec: DedupSpec,
    scope: ExportScope,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    dedup_cache: State<'_, DedupCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let ctx = jobs.begin_for_app(&app, "dedup", Some(doc_id));
    let job_id = ctx.id;
    let sink = dedup_cache.share();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report = dedup::find_duplicates(&doc, &spec, &scope, Some(ctx))?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, report);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Filter the grid to every row belonging to a duplicate group.
#[tauri::command]
pub async fn apply_duplicate_filter(
    doc_id: u64,
    spec: DedupSpec,
    scope: ExportScope,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        // Compute against a consistent read snapshot first…
        let rows = {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            dedup::duplicate_row_indices(&doc, &spec, &scope)?
        };
        // …then swap the filter view in (re-checked: an edit may have raced).
        let mut doc = handle.write().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        doc.set_filter(rows)?;
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Remove the non-kept rows of every duplicate group as ONE undoable
/// operation, guarded by the report's revision. Runs as a job (the scan is
/// cancellable; the commit itself is brief).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn apply_deduplicate(
    doc_id: u64,
    spec: DedupSpec,
    scope: ExportScope,
    keep_strategy: DuplicateKeepStrategy,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let ctx = jobs.begin_for_app(&app, "dedup", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let removals = {
                let doc = handle.read().map_err(poisoned)?;
                doc.check_revision(expected_revision)?;
                dedup::removal_rows(&doc, &spec, &scope, keep_strategy, Some(ctx))?
            };
            ctx.check()?; // last cancellation point before the commit
            let mut doc = handle.write().map_err(poisoned)?;
            // Results cannot be applied after the document revision changes.
            doc.check_revision(expected_revision)?;
            doc.clear_row_view();
            doc.delete_rows(removals)?;
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- data-cleaning transformations (F06) -----------------------------------

/// Compute a transform's full effect WITHOUT mutating the document: affected
/// counts, before/after examples, parse failures, and column changes. Bad
/// parameters (invalid regex or date format) fail here, before any scan.
#[tauri::command]
pub async fn preview_transform(
    doc_id: u64,
    spec: TransformSpec,
    scope: ExportScope,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<TransformPreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        // Transforms mutate; the engine reads the in-memory rows directly.
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        Ok(transform::compute(&doc, &spec, &scope, None)?.preview)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Apply a previewed transform as ONE undoable operation, guarded by the
/// preview's revision. Runs as a job: the change list is computed under the
/// read lock (cancellable, with progress), then committed under a brief
/// write lock. `failAll` refuses to commit when any cell cannot convert.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn apply_transform(
    doc_id: u64,
    spec: TransformSpec,
    scope: ExportScope,
    policy: TransformErrorPolicy,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
    }

    let ctx = jobs.begin_for_app(&app, "transform", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let computed = {
                let doc = handle.read().map_err(poisoned)?;
                doc.check_revision(expected_revision)?;
                transform::compute(&doc, &spec, &scope, Some(ctx))?
                // Read lock released here; commit re-validates below.
            };
            if policy == TransformErrorPolicy::FailAll && computed.preview.parse_failures > 0 {
                return Err(AppError::invalid(format!(
                    "{} cell(s) cannot be converted — fix them or apply with \"skip invalid\"",
                    computed.preview.parse_failures
                )));
            }
            ctx.check()?; // last cancellation point before the commit

            let mut doc = handle.write().map_err(poisoned)?;
            // An edit may have raced between the locks; never commit against
            // data the preview didn't see.
            doc.check_revision(expected_revision)?;
            // Cell values (and possibly column structure) change: the filter
            // view may no longer be correct, so drop it. The front end
            // re-applies its filter spec afterwards.
            doc.clear_row_view();
            transform::commit(&mut doc, computed.changes)?;
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- column profiling (F05) -----------------------------------------------

/// A still-valid cached profile for (column, scope), if one exists. Validity
/// is per column: edits to other columns don't evict it.
#[tauri::command]
pub fn get_column_profile(
    doc_id: u64,
    column: usize,
    scope: ProfileScope,
    state: Db<'_>,
    profile_cache: State<'_, ProfileCache>,
) -> AppResult<Option<ColumnProfile>> {
    let handle = doc_handle(&state, doc_id)?;
    let doc = handle.read().map_err(poisoned)?;
    Ok(profile_cache.get_valid(&doc, column, scope))
}

/// Start a background profile scan for one column; returns the job id.
/// Progress/cancellation via the shared job events; on completion the result
/// is cached and available through `get_column_profile`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_column_profile(
    doc_id: u64,
    column: usize,
    scope: ProfileScope,
    options: Option<ProfileOptions>,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    profile_cache: State<'_, ProfileCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        if column >= doc.n_cols() {
            return Err(AppError::invalid("column out of range"));
        }
    }

    let options = options.unwrap_or_default();
    let ctx = jobs.begin_for_app(&app, "profile", Some(doc_id));
    let job_id = ctx.id;
    let sink = profile_cache.share();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let profile = profile::profile_column(&doc, column, scope, &options, ctx)?;
            if let Ok(mut map) = sink.lock() {
                map.insert((doc_id, column, scope), profile);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- windowed reads ----------------------------------------------------

#[tauri::command]
pub async fn get_rows(
    doc_id: u64,
    start: usize,
    count: usize,
    state: Db<'_>,
) -> AppResult<RowsResponse> {
    scan_doc(&state, doc_id, None, move |doc| doc.get_rows(start, count)).await
}

/// Absolute source record numbers for a DISPLAY-row window (F40). Under a sort
/// or filter the display row is not the record, so the front end needs this map
/// to place per-row annotation indicators on the correct rows. Like get_rows,
/// the returned window ends at the last visible row.
#[tauri::command]
pub fn display_records(
    doc_id: u64,
    start: usize,
    count: usize,
    state: Db<'_>,
) -> AppResult<Vec<Option<u64>>> {
    read_doc(&state, doc_id, |doc| {
        Ok((start..start.saturating_add(count).min(doc.visible_len()))
            .map(|display| doc.display_to_abs(display).map(|abs| abs as u64))
            .collect())
    })
}

/// The COMPLETE content of one cell (display coordinates), read through the
/// backing-aware path so the F13 cell editor never operates on truncated
/// grid text. Works for indexed documents (inspection is read-only there).
#[tauri::command]
pub fn get_cell(doc_id: u64, row: usize, col: usize, state: Db<'_>) -> AppResult<String> {
    read_doc(&state, doc_id, |doc| {
        let abs = abs_row(doc, row)?;
        if col >= doc.n_cols() {
            return Err(AppError::invalid("cell index out of range"));
        }
        let rows = doc.fetch_rows(&[abs])?;
        Ok(rows
            .into_iter()
            .next()
            .and_then(|mut r| {
                if col < r.len() {
                    Some(r.swap_remove(col))
                } else {
                    None
                }
            })
            .unwrap_or_default())
    })
}

// These reads can cover millions of cells. Do the scan and any indexed file
// I/O off the UI thread, without holding the global document registry lock.
async fn scan_doc<T: Send + 'static>(
    state: &Db<'_>,
    doc_id: u64,
    expected_revision: Option<u64>,
    scan: impl FnOnce(&Document) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let handle = doc_handle(state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        if let Some(revision) = expected_revision {
            doc.check_revision(revision)?;
        }
        scan(&doc)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

#[tauri::command]
pub async fn selection_stats(
    doc_id: u64,
    rect: CellRect,
    columns: Option<Vec<usize>>,
    expected_revision: Option<u64>,
    state: Db<'_>,
) -> AppResult<SelectionStats> {
    scan_doc(
        &state,
        doc_id,
        expected_revision,
        move |doc| match columns {
            Some(cols) => doc.selection_stats_projected(rect, &cols),
            None => doc.selection_stats(rect),
        },
    )
    .await
}

#[tauri::command]
pub async fn column_kinds(
    doc_id: u64,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<Vec<ColumnKind>> {
    scan_doc(
        &state,
        doc_id,
        Some(expected_revision),
        Document::column_kinds,
    )
    .await
}

#[tauri::command]
pub async fn column_summaries(
    doc_id: u64,
    expected_revision: Option<u64>,
    state: Db<'_>,
) -> AppResult<Vec<ColumnSummary>> {
    scan_doc(
        &state,
        doc_id,
        expected_revision,
        Document::column_summaries,
    )
    .await
}

// ----- cell editing ------------------------------------------------------

/// Cell edits go through F31 schema validation BEFORE the model: a strict
/// column rejects an invalid value here, an advisory column applies it and
/// records a retrievable issue.
#[tauri::command]
pub fn set_cell(
    doc_id: u64,
    row: usize,
    col: usize,
    value: String,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        let abs = abs_row(doc, row)?;
        schema_ops::apply_validated_cells(doc, vec![(abs, col, value)])?;
        Ok(doc.meta())
    })
}

/// Batched cell edits; same F31 validation as [`set_cell`] (one strict
/// violation rejects the whole batch before anything applies).
#[tauri::command]
pub fn set_cells(
    doc_id: u64,
    changes: Vec<(usize, usize, String)>,
    expected_revision: Option<u64>,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        if let Some(revision) = expected_revision {
            doc.check_revision(revision)?;
        }
        let mut translated = Vec::with_capacity(changes.len());
        for (row, col, value) in changes {
            translated.push((abs_row(doc, row)?, col, value));
        }
        schema_ops::apply_validated_cells(doc, translated)?;
        Ok(doc.meta())
    })
}

/// Keep the pattern read and its writes on the same view under one lock.
#[tauri::command]
pub async fn fill_pattern(
    doc_id: u64,
    source: CellRect,
    destination: CellRect,
    columns: Vec<usize>,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = handle.write().map_err(poisoned)?;
        doc.fill_pattern(source, destination, &columns, expected_revision)?;
        Ok(doc.meta())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

// ----- record form (F41) -------------------------------------------------

/// Assemble the F41 record-form view for ONE visible row (display coordinates,
/// so filters and the view sort are honoured): per field the raw + display
/// text, the five-way classification, the stored value's current validity, and
/// the joined schema / dictionary / semantic metadata. Bounded — exactly one
/// row is read, even on an indexed document. The returned revisions let the
/// form refetch when the model, schema or dictionary moves and guard a later
/// draft save against a row that a changed filter would have remapped.
#[tauri::command]
pub fn fetch_record(
    doc_id: u64,
    row: usize,
    state: Db<'_>,
    semantic_cache: State<'_, SemanticCache>,
) -> AppResult<record::RecordView> {
    // The cached semantic report (if any) is read outside the document lock;
    // the join treats its badges as advisory.
    let semantic = semantic_cache.get(doc_id);
    read_doc(&state, doc_id, |doc| {
        let abs = abs_row(doc, row)?;
        let cells = doc
            .fetch_rows(&[abs])?
            .into_iter()
            .next()
            .unwrap_or_default();
        Ok(record::assemble_record(
            doc,
            row,
            abs,
            &cells,
            semantic.as_ref(),
        ))
    })
}

/// Validate a whole record draft (the changed fields of one row) BEFORE the
/// commit: per-field verdicts plus whether a strict column blocks the batch.
/// Pure — records nothing; the `set_cells` apply path stays the single
/// recorder of advisory issues, so this cannot double-count.
#[tauri::command]
pub fn validate_record_draft(
    doc_id: u64,
    edits: Vec<record::DraftField>,
    state: Db<'_>,
) -> AppResult<record::DraftValidation> {
    read_doc(&state, doc_id, |doc| {
        Ok(record::validate_draft(doc, &edits))
    })
}

/// The recorded advisory schema issues for ONE visible row (display
/// coordinates), oldest first — the per-row slice of `get_schema_issues` the
/// record form surfaces for the active record.
#[tauri::command]
pub fn get_record_issues(doc_id: u64, row: usize, state: Db<'_>) -> AppResult<Vec<SchemaIssue>> {
    read_doc(&state, doc_id, |doc| {
        let abs = abs_row(doc, row)?;
        Ok(record::issues_for_row(doc, abs))
    })
}

/// Commit a record-form draft — all changed fields of ONE visible row (display
/// coordinates) — as a single F31-validated `set_cells` batch (one undo step).
/// Revision-guarded: if the document moved since `expected_revision` (the
/// revision the form's fields were read at), the commit is rejected with
/// [`AppError::StaleRevision`] BEFORE the display row is translated or any cell
/// changes — so a stale draft can never be written onto a row a changed
/// filter/sort/structural edit has since remapped under the same display index.
#[tauri::command]
pub fn save_record_draft(
    doc_id: u64,
    row: usize,
    edits: Vec<record::DraftField>,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        record::commit_draft(doc, row, &edits, expected_revision)?;
        Ok(doc.meta())
    })
}

/// Copy As (F14): serialize a selection into a structured clipboard format.
/// Runs on the blocking pool — a large off-screen selection reads through
/// Rust's row-visit API, never the front-end cache.
#[tauri::command]
pub async fn copy_as(
    doc_id: u64,
    rows: Option<Vec<usize>>,
    cols: Vec<usize>,
    include_headers: bool,
    format: CopyFormat,
    state: Db<'_>,
) -> AppResult<String> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        // Display rows -> absolute rows (honours an active filter). `None`
        // means every visible row — kept off the IPC wire so a million-row
        // copy doesn't ship a million-entry array.
        let abs: Vec<usize> = match rows {
            Some(rows) => rows
                .iter()
                .map(|&d| abs_row(&doc, d))
                .collect::<AppResult<_>>()?,
            None => match doc.filter_view() {
                Some(view) => view.to_vec(),
                None => (0..doc.n_rows()).collect(),
            },
        };
        clipboard::serialize_selection(&doc, &abs, &cols, include_headers, &format)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Paste Special preview (F14): parse the clipboard text, apply the block
/// transforms, and report exactly what would change — without mutating.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn preview_paste_special(
    doc_id: u64,
    text: String,
    options: PasteOptions,
    anchor_row: usize,
    anchor_col: usize,
    selection_rows: usize,
    selection_cols: usize,
    state: Db<'_>,
) -> AppResult<PastePreview> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        let block = paste::parse_clipboard(&text)?;
        let block = paste::transform_block(block, &options, selection_rows, selection_cols)?;
        paste::preview(&doc, &block, &options, anchor_row, anchor_col)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Apply a previewed Paste Special as ONE undoable operation, guarded by the
/// preview's revision.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn apply_paste_special(
    doc_id: u64,
    text: String,
    options: PasteOptions,
    anchor_row: usize,
    anchor_col: usize,
    selection_rows: usize,
    selection_cols: usize,
    expected_revision: u64,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        let block = paste::parse_clipboard(&text)?;
        let block = paste::transform_block(block, &options, selection_rows, selection_cols)?;
        doc.paste(anchor_row, anchor_col, block, &options)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn paste(
    doc_id: u64,
    anchor_row: usize,
    anchor_col: usize,
    block: paste::PasteBlock,
    columns: Option<Vec<usize>>,
    expected_revision: Option<u64>,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        if let Some(revision) = expected_revision {
            doc.check_revision(revision)?;
        }
        let options = PasteOptions {
            columns,
            ..Default::default()
        };
        doc.paste(anchor_row, anchor_col, block.into_cells()?, &options)?;
        Ok(doc.meta())
    })
}

// ----- row operations ----------------------------------------------------

#[tauri::command]
pub fn insert_rows(doc_id: u64, at: usize, count: usize, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        let abs = abs_insert_row(doc, at)?;
        doc.insert_rows(abs, count)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn delete_rows(doc_id: u64, indices: Vec<usize>, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        let mut abs = Vec::with_capacity(indices.len());
        for d in indices {
            abs.push(abs_row(doc, d)?);
        }
        doc.delete_rows(abs)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn move_row(doc_id: u64, from: usize, to: usize, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        let from_abs = abs_row(doc, from)?;
        let to_abs = abs_row(doc, to)?;
        doc.move_row(from_abs, to_abs)?;
        Ok(doc.meta())
    })
}

// ----- column operations -------------------------------------------------

#[tauri::command]
pub fn insert_column(
    doc_id: u64,
    at: usize,
    name: String,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.insert_column(at, name)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn delete_columns(doc_id: u64, indices: Vec<usize>, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.delete_columns(indices)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn rename_column(
    doc_id: u64,
    col: usize,
    name: String,
    state: Db<'_>,
) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.rename_column(col, name)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn move_column(doc_id: u64, from: usize, to: usize, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.move_column(from, to)?;
        Ok(doc.meta())
    })
}

// ----- analysis ----------------------------------------------------------

#[tauri::command]
pub fn sort(doc_id: u64, keys: Vec<SortKey>, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.sort(&keys)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn set_header_mode(doc_id: u64, has_header: bool, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.set_header_mode(has_header)?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub async fn find(
    doc_id: u64,
    mut options: FindOptions,
    compact: Option<bool>,
    state: Db<'_>,
) -> AppResult<find_mod::FindResults> {
    scan_doc(
        &state,
        doc_id,
        options.expected_revision.take(),
        move |doc| find_mod::find_results(doc, &options, compact.unwrap_or(false)),
    )
    .await
}

#[tauri::command]
pub fn replace_all(
    doc_id: u64,
    options: FindOptions,
    replacement: String,
    state: Db<'_>,
) -> AppResult<ReplaceResult> {
    write_doc(&state, doc_id, |doc| {
        let replaced = find_mod::apply_replacement(doc, &options, &replacement)?;
        Ok(ReplaceResult {
            replaced,
            meta: doc.meta(),
        })
    })
}

// ----- filtering ---------------------------------------------------------

#[tauri::command]
pub fn set_filter(doc_id: u64, spec: FilterGroup, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        // An ordinary filter replaces the F19 live "only new rows" range.
        doc.set_follow_range(None);
        let view = filter_mod::matching_rows(doc, &spec)?;
        // A filter that excludes nothing isn't an active filter — avoids reporting
        // "N of N rows · filtered" for a match-all or empty spec. An active view
        // sort (F12) is preserved either way.
        if view.len() == doc.n_rows() {
            doc.clear_filter()?;
        } else {
            doc.set_filter(view)?;
        }
        Ok(doc.meta())
    })
}

/// Drop the row filter. A non-destructive view sort (F12) stays applied;
/// `reset_row_view` clears both.
#[tauri::command]
pub fn clear_filter(doc_id: u64, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.clear_filter()?;
        Ok(doc.meta())
    })
}

/// Set (or clear, with empty `keys`) the non-destructive view sort (F12).
/// Orders the DISPLAY view only: source rows never move, nothing enters the
/// undo stack, and the document never becomes dirty. Works on read-only
/// (indexed / follow) documents; composes with an active filter.
#[tauri::command]
pub fn set_view_sort(doc_id: u64, keys: Vec<SortKey>, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.set_view_sort(keys)?;
        Ok(doc.meta())
    })
}

/// Drop BOTH row-view ingredients (filter and view sort) in one step —
/// "Reset view", and jumps that need display == absolute coordinates.
#[tauri::command]
pub fn reset_row_view(doc_id: u64, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.clear_row_view();
        Ok(doc.meta())
    })
}

// ----- history -----------------------------------------------------------

#[tauri::command]
pub fn undo(doc_id: u64, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.undo()?;
        Ok(doc.meta())
    })
}

#[tauri::command]
pub fn redo(doc_id: u64, state: Db<'_>) -> AppResult<DocumentMeta> {
    write_doc(&state, doc_id, |doc| {
        doc.redo()?;
        Ok(doc.meta())
    })
}

// ----- explicit schemas and typed columns (F31) ---------------------------

/// The document's explicit schema, entry names refreshed from the CURRENT
/// headers by stable column ID. `schemaRevision` moves on schema edits; the
/// document `revision` (and the dirty flag) deliberately does not.
#[tauri::command]
pub fn get_schema(doc_id: u64, state: Db<'_>) -> AppResult<SchemaInfo> {
    read_doc(&state, doc_id, |doc| Ok(schema_ops::schema_info(doc)))
}

/// The completed inference result for a document, if a `start_infer_schema`
/// job has finished since the last fetch. Read-once (taken from the cache).
#[tauri::command]
pub fn take_inferred_schema(
    doc_id: u64,
    schema_scan_cache: State<'_, SchemaScanCache>,
) -> Option<DocumentSchema> {
    schema_scan_cache.take_infer(doc_id)
}

/// Start a schema-inference scan over every column as a cancellable job.
/// READ-ONLY: nothing is assigned until the user applies entries via
/// `set_column_schema` or an import. An editable document is scanned in full
/// (testing every candidate type per cell), so it runs through the job
/// registry for progress + cancellation like the F26 semantic scan; the
/// inferred schema is fetched with `take_inferred_schema` once the job ends.
/// Indexed documents scan a bounded leading sample.
#[tauri::command]
pub async fn start_infer_schema(
    doc_id: u64,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    schema_scan_cache: State<'_, SchemaScanCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
    }
    let sink = schema_scan_cache.infer_sink();
    let ctx = jobs.begin_for_app(&app, "schemaScan", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let schema = crate::schema::infer_schema(&doc, Some(ctx))?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, schema);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Assign or replace ONE column's schema. The entry is validated (time zone,
/// input formats), the column ID must exist, and the display name is
/// refreshed from the header (the header is the source of truth). Schema
/// edits are metadata: not undoable, never dirty the document.
#[tauri::command]
pub fn set_column_schema(
    doc_id: u64,
    schema: ColumnSchema,
    state: Db<'_>,
) -> AppResult<SchemaInfo> {
    write_doc(&state, doc_id, |doc| {
        crate::schema::validate_column_schema(&schema)?;
        let col = schema_ops::column_index(doc, &schema.column_id)?;
        let mut schema = schema;
        schema.name = doc.headers()[col].clone();
        doc.set_column_schema(schema);
        Ok(schema_ops::schema_info(doc))
    })
}

/// Drop one column's schema entry (back to implicit text).
#[tauri::command]
pub fn remove_column_schema(
    doc_id: u64,
    column_id: String,
    state: Db<'_>,
) -> AppResult<SchemaInfo> {
    write_doc(&state, doc_id, |doc| {
        doc.remove_column_schema(&column_id);
        Ok(schema_ops::schema_info(doc))
    })
}

/// Export the schema as versioned JSON (atomic write; entries in the
/// document's current column order, names refreshed from headers).
#[tauri::command]
pub async fn export_schema(doc_id: u64, path: String, state: Db<'_>) -> AppResult<()> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let json = {
            let doc = handle.read().map_err(poisoned)?;
            let info = schema_ops::schema_info(&doc);
            crate::schema::export_to_json(&info.schema, doc.column_ids())?
        };
        save_mod::atomic_write(Path::new(&path), BackupPolicy::None, |file| {
            use std::io::Write;
            file.write_all(json.as_bytes())?;
            Ok(json.len() as u64)
        })?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Import a versioned schema JSON file, REPLACING the document's schema.
/// Entries whose column ID does not exist here are skipped and reported.
#[tauri::command]
pub async fn import_schema(
    doc_id: u64,
    path: String,
    state: Db<'_>,
) -> AppResult<SchemaImportOutcome> {
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let json = std::fs::read_to_string(&path)?;
        let imported = crate::schema::import_from_json(&json)?;
        let mut doc = handle.write().map_err(poisoned)?;
        schema_ops::import_into(&mut doc, imported)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Pure pre-check for the cell editor: how the declared schema judges a
/// proposed value (strict paths block on it BEFORE calling `set_cell`).
/// Records nothing — the apply path is the single recorder of issues.
#[tauri::command]
pub fn validate_cell_edit(
    doc_id: u64,
    col: usize,
    value: String,
    state: Db<'_>,
) -> AppResult<CellEditValidation> {
    read_doc(&state, doc_id, |doc| {
        Ok(schema_ops::check_edit(doc, col, &value))
    })
}

/// The advisory-validation issues recorded on the document (bounded,
/// oldest first).
#[tauri::command]
pub fn get_schema_issues(doc_id: u64, state: Db<'_>) -> AppResult<Vec<SchemaIssue>> {
    read_doc(&state, doc_id, |doc| Ok(doc.schema_issues().to_vec()))
}

#[tauri::command]
pub fn clear_schema_issues(doc_id: u64, state: Db<'_>) -> AppResult<()> {
    write_doc(&state, doc_id, |doc| {
        doc.clear_schema_issues();
        Ok(())
    })
}

/// The completed invalid-value scan for a document, if a
/// `start_schema_invalid_samples` job has finished since the last fetch.
/// Read-once (taken from the cache).
#[tauri::command]
pub fn take_schema_invalid_samples(
    doc_id: u64,
    schema_scan_cache: State<'_, SchemaScanCache>,
) -> Option<InvalidSampleReport> {
    schema_scan_cache.take_invalid(doc_id)
}

/// Start a bounded invalid-value scan of one column under its declared type
/// (exact five-state counts + samples) as a cancellable job. A full-column
/// scan of an editable document is unbounded, so — like `start_column_profile`
/// — it runs through the job registry for progress + cancellation; the report
/// is fetched with `take_schema_invalid_samples` once the job ends.
/// Data-revision-guarded up front so a stale panel request fails cleanly.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_schema_invalid_samples(
    doc_id: u64,
    column_id: String,
    max_samples: usize,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    schema_scan_cache: State<'_, SchemaScanCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        // Fail fast on a missing/undeclared column before spawning a job.
        schema_ops::column_index(&doc, &column_id)?;
    }
    let sink = schema_scan_cache.invalid_sink();
    let ctx = jobs.begin_for_app(&app, "schemaScan", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let report = schema_ops::invalid_samples(&doc, &column_id, max_samples, Some(ctx))?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, report);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// The completed conversion preview for a document, if a
/// `start_convert_column_preview` job has finished since the last fetch.
/// Read-once (taken from the cache).
#[tauri::command]
pub fn take_convert_column_preview(
    doc_id: u64,
    schema_scan_cache: State<'_, SchemaScanCache>,
) -> Option<ConvertPreview> {
    schema_scan_cache.take_preview(doc_id)
}

/// Start a conversion preview of one column WITHOUT mutating (five-state
/// counts, how many cells would change, before/after samples, the invalid
/// cells that would keep their text) as a cancellable job — the same
/// full-column scan `convert_column_apply` performs, so it gets the same
/// progress + cancellation. Fetch the preview with `take_convert_column_preview`
/// once the job ends and hand its `revision` + `schemaRevision` back to
/// `convert_column_apply`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_convert_column_preview(
    doc_id: u64,
    column_id: String,
    max_samples: usize,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    schema_scan_cache: State<'_, SchemaScanCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        schema_ops::column_index(&doc, &column_id)?;
    }
    let sink = schema_scan_cache.preview_sink();
    let ctx = jobs.begin_for_app(&app, "schemaScan", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            let preview = schema_ops::convert_preview(&doc, &column_id, max_samples, Some(ctx))?;
            if let Ok(mut map) = sink.lock() {
                map.insert(doc_id, preview);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// Apply a previewed canonical conversion as ONE undoable operation, as a
/// job (progress + cancellation; the commit is guarded against BOTH the
/// preview's data revision and its schema revision). Invalid cells keep their
/// original text — the preview already reported their count.
#[tauri::command]
pub async fn convert_column_apply(
    doc_id: u64,
    column_id: String,
    expected_revision: u64,
    expected_schema_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        doc.check_schema_revision(expected_schema_revision)?;
    }
    let ctx = jobs.begin_for_app(&app, "schemaConvert", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let mut doc = handle.write().map_err(poisoned)?;
            // Editable documents are in-memory; the scan+commit runs under
            // one write lock so the change list can never go stale between
            // computing and committing.
            schema_ops::apply_conversion(
                &mut doc,
                &column_id,
                expected_revision,
                expected_schema_revision,
                Some(ctx),
            )?;
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- save / export -------------------------------------------------------

/// Scan for characters the target encoding cannot represent, so the UI can
/// block a lossy export up front (nothing is ever substituted silently).
/// `scope` limits the scan to what will actually be written (default: all).
#[tauri::command]
pub async fn check_encoding_compatibility(
    doc_id: u64,
    encoding: String,
    scope: Option<ExportScope>,
    include_headers: Option<bool>,
    state: Db<'_>,
) -> AppResult<EncodingCompatibility> {
    const SAMPLE_LIMIT: usize = 100;
    let handle = doc_handle(&state, doc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let doc = handle.read().map_err(poisoned)?;
        let target = encoding::from_name(&encoding);
        let resolved = export_scope::resolve_scope(&doc, &scope.unwrap_or(ExportScope::All))?;
        let mut affected = 0usize;
        let mut samples = Vec::new();
        let mut record = |row: Option<usize>, col: usize, value: &str| {
            affected += 1;
            if samples.len() < SAMPLE_LIMIT {
                samples.push(EncodingIncompatibility {
                    row,
                    col,
                    value: value.chars().take(80).collect(),
                });
            }
        };
        // Skipped headers are never written, so they must not block the
        // export (default: included, matching the export options default).
        if include_headers.unwrap_or(true) && doc.has_header_row() {
            let headers = doc.headers();
            for &col in &resolved.cols {
                if encoding::has_unmappable(&headers[col], target) {
                    record(None, col, &headers[col]);
                }
            }
        }
        doc.visit_rows_at(&resolved.rows, &mut |r, row| {
            for &c in &resolved.cols {
                if encoding::has_unmappable(&row[c], target) {
                    record(Some(r), c, &row[c]);
                }
            }
            Ok(true)
        })?;
        Ok(EncodingCompatibility {
            encoding: target.name().to_string(),
            compatible: affected == 0,
            affected_cells: affected,
            samples,
        })
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// The row/column counts a scoped export would write, for the export dialog.
#[tauri::command]
pub fn export_scope_counts(
    doc_id: u64,
    scope: ExportScope,
    state: Db<'_>,
) -> AppResult<ScopeCounts> {
    read_doc(&state, doc_id, |doc| {
        export_scope::scope_counts(doc, &scope)
    })
}

/// Start an atomic streaming save of the COMPLETE document (Ctrl+S always
/// writes everything). Returns the job id; progress (rows + bytes) streams
/// over the shared job events, and `get_meta` reflects the saved state once
/// the job finishes. Guarded by `expected_revision`.
#[tauri::command]
pub async fn start_save(
    doc_id: u64,
    path: String,
    options: ExportOptions,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    let baseline = {
        let doc = handle.read().map_err(poisoned)?;
        doc.ensure_editable()?;
        doc.check_revision(expected_revision)?;
        (doc.path.clone(), doc.fingerprint())
    };
    let ctx = jobs.begin_for_app(&app, "save", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            // Keep the document readable while streaming. Publication, moving
            // the save point, and journal compaction share one write lock.
            let writer = {
                let doc = handle.read().map_err(poisoned)?;
                doc.check_revision(expected_revision)?;
                stage_document_save(&doc, Path::new(&path), &options, ctx)?
            };
            let mut doc = handle.write().map_err(poisoned)?;
            // A tab closed while a save was waiting must not publish later.
            app.state::<Mutex<AppState>>()
                .lock()
                .map_err(poisoned)?
                .doc(doc_id)?;
            finish_document_save(&mut doc, writer, &options, expected_revision, baseline, ctx)?;
            attach_journal_if_enabled(&app, &mut doc);
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

fn stage_document_save(
    doc: &Document,
    dest: &Path,
    options: &ExportOptions,
    ctx: &crate::job::JobCtx,
) -> AppResult<save_mod::AtomicWriter> {
    doc.ensure_editable()?;
    ctx.check()?;
    if archive::is_zip_path(dest)
        || doc
            .archive_path()
            .is_some_and(|origin| util::same_path(origin, dest))
    {
        return Err(AppError::invalid(
            "save to a separate delimited file, not the original archive",
        ));
    }
    if (doc.has_header_row() && !options.include_headers)
        || !matches!(
            options.quote_style.as_str(),
            "minimal" | "necessary" | "always"
        )
    {
        return Err(AppError::invalid(
            "use Export to omit headers or turn off quoting",
        ));
    }
    let mut writer = save_mod::AtomicWriter::create(dest, options.backup)?;
    if doc
        .path
        .as_deref()
        .is_some_and(|source| util::same_path(source, dest))
        && doc.fingerprint().is_some()
        && util::stat_fingerprint(dest) != doc.fingerprint()
    {
        return Err(AppError::invalid(
            "the source changed outside CEESVEE. Use Save As to save your edits to a different file.",
        ));
    }
    ctx.set_total(doc.n_rows() as u64);
    if archive::is_gzip_path(dest) {
        let mut encoder =
            flate2::write::GzEncoder::new(writer.file_mut(), flate2::Compression::default());
        export::write_document(doc, options, &mut encoder, Some(ctx))?;
        encoder.finish()?;
    } else {
        export::write_document(doc, options, writer.file_mut(), Some(ctx))?;
    }
    Ok(writer)
}

fn finish_document_save(
    doc: &mut Document,
    writer: save_mod::AtomicWriter,
    options: &ExportOptions,
    expected_revision: u64,
    baseline: (Option<PathBuf>, Option<FileFingerprint>),
    ctx: &crate::job::JobCtx,
) -> AppResult<()> {
    doc.ensure_editable()?;
    doc.check_revision(expected_revision)?;
    if doc.path != baseline.0 || doc.fingerprint() != baseline.1 {
        return Err(AppError::invalid(
            "another save completed first. Check the file name and try again.",
        ));
    }
    ctx.check()?;
    let dest = writer.destination().to_path_buf();
    writer.commit_checked(|| ctx.check())?;
    doc.set_fingerprint(util::stat_fingerprint(&dest));
    doc.mark_saved_as(dest, options);
    doc.reset_journal_baseline();
    Ok(())
}

/// Start a scoped, optionally split, atomic streaming export (F04). Writes
/// the requested slice to one or more files (plus an optional manifest) and
/// never touches the document's save point, path, or fingerprint.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_export(
    doc_id: u64,
    path: String,
    options: ExportOptions,
    scope: ExportScope,
    split: SplitOptions,
    write_manifest: bool,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        // Validate the scope up front so obvious mistakes fail the invoke
        // instead of a background job.
        export_scope::resolve_scope(&doc, &scope)?;
    }

    let ctx = jobs.begin_for_app(&app, "export", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            doc.check_revision(expected_revision)?;
            export_scope::run_export(
                &doc,
                Path::new(&path),
                &options,
                &scope,
                &split,
                write_manifest,
                ctx,
            )?;
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- JSON / JSON Lines interoperability (F33) --------------------------------

/// Start a full-pass JSON import preview scan as a cancellable job (kind
/// "scan"): detected shape + pointer candidates, the deterministic key
/// union, per-column present/null/missing counts, nested-object and
/// array-field reports, projected dimensions and bounded sample rows.
/// Nothing is created; fetch the result with `get_json_import_preview`
/// after the `job-finished` event.
#[tauri::command]
pub async fn json_import_preview(
    path: String,
    options: Option<JsonImportOptions>,
    app: tauri::AppHandle,
    jobs: State<'_, JobRegistry>,
    json_previews: State<'_, JsonImportPreviewCache>,
) -> AppResult<u64> {
    let options = options.unwrap_or_default();
    let sink = json_previews.share();
    let ctx = jobs.begin_for_app(&app, "scan", None);
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let scan = crate::json_import::scan(Path::new(&path), &options, Some(ctx))?;
            ctx.store_preview(&sink, scan.preview)
        })
        .await;
    });
    Ok(job_id)
}

/// The preview of a finished JSON import scan, by its job id.
#[tauri::command]
pub fn get_json_import_preview(
    job_id: u64,
    consume: Option<bool>,
    json_previews: State<'_, JsonImportPreviewCache>,
) -> Option<JsonImportPreview> {
    json_previews.get(job_id, consume)
}

/// Run a JSON / JSON Lines import as a cancellable job (kind "derive"): the
/// engine re-validates the WHOLE input first, then the NEW document
/// registers under the returned doc id when the job finishes — through the
/// same derived-document pipeline as every other producer (dirty tracking,
/// tabs, spill-to-indexed for large results). Invalid input fails the job
/// and leaves no document and no stray cache files behind.
#[tauri::command]
pub async fn json_import_apply(
    path: String,
    options: Option<JsonImportOptions>,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let options = options.unwrap_or_default();
    let doc_id = lock(&state)?.alloc_id();
    let cache_root = index_cache_root(&app)?;

    let ctx = jobs.begin_for_app(&app, "derive", Some(doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let doc = crate::json_import::import(
                Path::new(&path),
                &options,
                &cache_root,
                doc_id,
                Some(ctx),
            )?;
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart { job_id, doc_id })
}

/// Start a scoped JSON / JSON Lines export as a cancellable job (kind
/// "export"): objects, arrays or JSON Lines through the atomic-save
/// pipeline. Options validate, the scope resolves and duplicate output
/// paths are rejected BEFORE the job spawns (and re-checked inside it,
/// revision-guarded); failure or cancellation removes the staging file and
/// never touches an existing destination.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn json_export(
    doc_id: u64,
    path: String,
    options: JsonExportOptions,
    scope: ExportScope,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        // Fail fast: stale snapshots, invalid option combinations and
        // duplicate output paths reject the invoke, not a background job.
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        json_export::plan(&doc, &options, &scope)?;
    }

    let ctx = jobs.begin_for_app(&app, "export", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            json_export::run(
                &doc,
                Path::new(&path),
                &options,
                &scope,
                expected_revision,
                ctx,
            )?;
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

// ----- Parquet / Arrow interop (F32) -------------------------------------------

/// Inspect a Parquet / Arrow IPC file BEFORE any open: container format
/// (Feather v2 IS the Arrow IPC file format — say so in UI copy), row and
/// row-group/batch counts, columns mapped to the F31 logical types,
/// compression codecs, nested (complex) fields, and the editable-memory
/// estimate with its decision flag.
#[tauri::command]
pub async fn columnar_inspect(path: String) -> AppResult<ColumnarInspection> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::parquet_arrow::inspect(Path::new(&path), None)
    })
    .await
    .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

/// Open a Parquet / Arrow file as an indexed READ-ONLY document: windowed
/// columnar reads behind the same grid/filter/export machinery as an F10
/// indexed CSV, with convert-to-editable available later
/// (`start_convert_to_editable` handles columnar documents). Runs under the
/// F10 job kind ("openIndexed") so the front end's existing completion path
/// adds the tab; the document registers under the returned doc id when the
/// job finishes. Explode policies are rejected here — they change the row
/// count, which an indexed backing cannot represent; use
/// `columnar_open_editable`. Creates no on-disk caches, so cancellation
/// leaves nothing behind.
#[tauri::command]
pub async fn columnar_open_indexed(
    path: String,
    options: Option<ColumnarOpenOptions>,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let options = options.unwrap_or_default();
    let doc_id = lock(&state)?.alloc_id();
    let ctx = jobs.begin_for_app(&app, "openIndexed", Some(doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let source = PathBuf::from(&path);
            let fingerprint = util::stat_fingerprint(&source);
            let file = crate::parquet_arrow::open_indexed(&source, &options, Some(ctx))?;
            let mut doc = Document::from_columnar(doc_id, Some(source), file);
            doc.set_fingerprint(fingerprint);
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart { job_id, doc_id })
}

/// Open a Parquet / Arrow file straight into a fully editable in-memory
/// document, honouring EVERY complex-field policy including exploding one
/// list column into rows. Re-runs the memory estimate first; pass `force`
/// after an explicit user decision. NULLs stay distinct from empty strings
/// via collision-free per-column null tokens recorded on the generated
/// schemas. The document opens UNSAVED with no path: its rows no longer
/// mirror the binary columnar file, and Save must never write CSV bytes
/// over a .parquet/.arrow source.
#[tauri::command]
pub async fn columnar_open_editable(
    path: String,
    options: Option<ColumnarOpenOptions>,
    force: bool,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let options = options.unwrap_or_default();
    if !force {
        let probe = path.clone();
        let inspection = tauri::async_runtime::spawn_blocking(move || {
            crate::parquet_arrow::inspect(Path::new(&probe), None)
        })
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))??;
        if inspection.needs_decision {
            return Err(AppError::invalid(format!(
                "the estimated in-memory size is about {} MB, which may exhaust memory — \
                 open read-only (indexed) instead, or open editable anyway",
                inspection.estimated_memory / (1024 * 1024)
            )));
        }
    }
    let doc_id = lock(&state)?.alloc_id();
    let ctx = jobs.begin_for_app(&app, "openIndexed", Some(doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let table =
                crate::parquet_arrow::open_editable_rows(Path::new(&path), &options, Some(ctx))?;
            let n_cols = table.headers.len();
            let mut records = Vec::with_capacity(table.rows.len() + 1);
            records.push(table.headers);
            records.extend(table.rows);
            let parsed = ParsedFile {
                records,
                n_cols,
                delimiter: b',',
                encoding: encoding_rs::UTF_8,
                had_bom: false,
                uses_crlf: false,
                import: crate::parse::ImportInfo::default(),
            };
            let mut doc = Document::from_parsed(doc_id, None, parsed, true);
            for (i, mut schema) in table.schemas.into_iter().enumerate() {
                if let Some(id) = doc.column_ids().get(i) {
                    schema.column_id = id.clone();
                }
                doc.set_column_schema(schema);
            }
            doc.mark_derived_unsaved();
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart { job_id, doc_id })
}

/// Start a scoped, typed export to Parquet (uncompressed/Snappy/Zstd) or
/// Arrow IPC file/stream as a cancellable job (kind "export"). Typing rules,
/// null semantics and the invalid-cell policy (null + counted warning) are
/// documented on [`crate::columnar_export`]. The scope resolves and the
/// revision is checked BEFORE the job spawns (and re-checked inside it);
/// everything streams through the atomic-save pipeline, so failure or
/// cancellation removes the staging file and never touches an existing
/// destination. Fetch the outcome (rows, bytes, per-column warning counts)
/// with `get_columnar_export_report` after the `job-finished` event.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn columnar_export(
    doc_id: u64,
    path: String,
    options: ColumnarExportOptions,
    scope: ExportScope,
    expected_revision: u64,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
    reports: State<'_, ColumnarExportReportCache>,
) -> AppResult<u64> {
    let handle = doc_handle(&state, doc_id)?;
    {
        // Fail fast: a stale snapshot or an invalid scope rejects the
        // invoke, not a background job.
        let doc = handle.read().map_err(poisoned)?;
        doc.check_revision(expected_revision)?;
        export_scope::resolve_scope(&doc, &scope)?;
    }

    let sink = reports.share();
    let ctx = jobs.begin_for_app(&app, "export", Some(doc_id));
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let doc = handle.read().map_err(poisoned)?;
            let report = crate::columnar_export::run(
                &doc,
                Path::new(&path),
                &options,
                &scope,
                expected_revision,
                ctx,
            )?;
            if let Ok(mut map) = sink.lock() {
                map.insert(job_id, report);
            }
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

/// The report of a finished columnar export, by its job id.
#[tauri::command]
pub fn get_columnar_export_report(
    job_id: u64,
    consume: Option<bool>,
    reports: State<'_, ColumnarExportReportCache>,
) -> Option<ColumnarExportReport> {
    reports.get(job_id, consume)
}

// ----- Excel .xlsx interoperability (F34) --------------------------------------

/// Start a workbook inspection as a cancellable job (kind "scan"): sheets (with
/// visibility), named tables, named ranges, used ranges + dimensions, formula
/// and merged-cell counts, header candidates and bounded previews. Nothing is
/// opened; fetch the result with `get_excel_inspect` after `job-finished`.
#[tauri::command]
pub async fn excel_inspect(
    path: String,
    app: tauri::AppHandle,
    jobs: State<'_, JobRegistry>,
    excel_inspects: State<'_, ExcelInspectCache>,
) -> AppResult<u64> {
    let sink = excel_inspects.share();
    let ctx = jobs.begin_for_app(&app, "scan", None);
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let info = excel::inspect(Path::new(&path), Some(ctx))?;
            ctx.store_preview(&sink, info)
        })
        .await;
    });
    Ok(job_id)
}

/// The inspection of a finished workbook scan, by its job id.
#[tauri::command]
pub fn get_excel_inspect(
    job_id: u64,
    consume: Option<bool>,
    excel_inspects: State<'_, ExcelInspectCache>,
) -> Option<WorkbookInfo> {
    excel_inspects.get(job_id, consume)
}

/// Start an import preview of the chosen source/options as a cancellable job
/// (kind "scan"): columns with inferred types, sample rows, projected
/// dimensions and warnings (including formula cells with no cached result).
/// Fetch the result with `get_excel_import_preview` after `job-finished`.
#[tauri::command]
pub async fn excel_import_preview(
    path: String,
    options: Option<ExcelImportOptions>,
    app: tauri::AppHandle,
    jobs: State<'_, JobRegistry>,
    excel_previews: State<'_, ExcelPreviewCache>,
) -> AppResult<u64> {
    let options = options.unwrap_or_default();
    let sink = excel_previews.share();
    let ctx = jobs.begin_for_app(&app, "scan", None);
    let job_id = ctx.id;
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let preview = excel::preview(Path::new(&path), &options, Some(ctx))?;
            ctx.store_preview(&sink, preview)
        })
        .await;
    });
    Ok(job_id)
}

/// The preview of a finished Excel import scan, by its job id.
#[tauri::command]
pub fn get_excel_import_preview(
    job_id: u64,
    consume: Option<bool>,
    excel_previews: State<'_, ExcelPreviewCache>,
) -> Option<ExcelImportPreview> {
    excel_previews.get(job_id, consume)
}

/// Run an Excel import as a cancellable job (kind "derive"): the selected sheet
/// / table / named range (optionally a cell sub-range) is read under the chosen
/// merged / formula / date-system / trimming options into a NEW CEESVEE
/// document that registers under the returned doc id when the job finishes. The
/// original workbook is never modified; a failure leaves no document behind.
#[tauri::command]
pub async fn excel_import_apply(
    path: String,
    options: Option<ExcelImportOptions>,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<IndexedOpenStart> {
    let options = options.unwrap_or_default();
    let doc_id = lock(&state)?.alloc_id();
    let cache_root = index_cache_root(&app)?;

    let ctx = jobs.begin_for_app(&app, "derive", Some(doc_id));
    let job_id = ctx.id;
    let app_for_job = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            use tauri::Manager;
            let doc = excel::import(Path::new(&path), &options, &cache_root, doc_id, Some(ctx))?;
            let registry = app_for_job.state::<Mutex<AppState>>();
            registry
                .lock()
                .map_err(|_| AppError::Other("internal state lock error".into()))?
                .insert(doc);
            Ok(())
        })
        .await;
    });
    Ok(IndexedOpenStart { job_id, doc_id })
}

/// Start an Excel `.xlsx` export as a cancellable job (kind "export"): one sheet
/// from one document, or several sheets (one per selected tab) into a single
/// workbook. Revisions, scopes, sheet names and Excel's row/column limits are
/// validated BEFORE the job spawns (and again inside it); the workbook is
/// committed through the atomic-save pipeline, so a failure or cancellation
/// never touches an existing destination.
#[tauri::command]
pub async fn excel_export(
    sheets: Vec<ExcelSheetExport>,
    path: String,
    options: ExcelExportOptions,
    app: tauri::AppHandle,
    state: Db<'_>,
    jobs: State<'_, JobRegistry>,
) -> AppResult<u64> {
    if sheets.is_empty() {
        return Err(AppError::invalid(
            "an Excel export needs at least one sheet",
        ));
    }
    // Resolve every sheet's document handle up front.
    let handles: Vec<SharedDocument> = sheets
        .iter()
        .map(|s| doc_handle(&state, s.doc_id))
        .collect::<AppResult<_>>()?;
    // Fail fast: revisions, scopes, sheet names and Excel limits reject the
    // invoke, not a background job.
    {
        let guards: Vec<_> = handles
            .iter()
            .map(|h| h.read().map_err(poisoned))
            .collect::<AppResult<Vec<_>>>()?;
        let sources: Vec<SheetSource> = guards
            .iter()
            .zip(&sheets)
            .map(|(g, s)| SheetSource {
                doc: g,
                name: s.name.clone(),
                scope: s.scope.clone(),
                expected_revision: s.expected_revision,
                grid_widths_px: s.grid_widths_px.clone(),
            })
            .collect();
        excel::plan_export(&sources)?;
    }

    let first_doc = sheets.first().map(|s| s.doc_id);
    let ctx = jobs.begin_for_app(&app, "export", first_doc);
    let job_id = ctx.id;
    let dest = PathBuf::from(&path);
    tauri::async_runtime::spawn(async move {
        let _ = crate::job::run_blocking(ctx, move |ctx| {
            let guards: Vec<_> = handles
                .iter()
                .map(|h| h.read().map_err(poisoned))
                .collect::<AppResult<Vec<_>>>()?;
            let sources: Vec<SheetSource> = guards
                .iter()
                .zip(&sheets)
                .map(|(g, s)| SheetSource {
                    doc: g,
                    name: s.name.clone(),
                    scope: s.scope.clone(),
                    expected_revision: s.expected_revision,
                    grid_widths_px: s.grid_widths_px.clone(),
                })
                .collect();
            excel::export(&sources, &dest, &options, ctx)?;
            Ok(())
        })
        .await;
    });
    Ok(job_id)
}

#[cfg(test)]
mod reopen_tests {
    use super::*;
    use crate::schema::LogicalType;

    fn dialect() -> CsvDialectOptions {
        serde_json::from_value(serde_json::json!({
            "delimiter":";", "quoteCharacter":"\"", "commentPrefix":"#",
            "skipLeadingRecords":1, "headerRowIndex":0, "encoding":"UTF-8"
        }))
        .unwrap()
    }

    #[test]
    fn reindex_keeps_explicit_encoding_delimiter_and_header_choice() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("custom.csv");
        std::fs::write(&path, b"city~label\nParis~caf\xc3\xa9\n").unwrap();
        let original = index::IndexSettings {
            delimiter: Some(b'~'),
            encoding: Some(encoding_rs::WINDOWS_1252),
            has_header_row: Some(false),
            ..Default::default()
        };
        let build = |settings: &index::IndexSettings| {
            let index = index::build_index(&path, dir.path(), settings, &mut |_| Ok(())).unwrap();
            Document::from_index(1, Some(path.clone()), index)
        };
        let doc = build(&original);
        let reloaded = build(&reindex_settings(&doc));
        assert_eq!(reloaded.n_cols(), 2);
        assert_eq!(reloaded.encoding_name(), doc.encoding_name());
        assert_eq!(reloaded.has_header_row(), doc.has_header_row());
        assert_eq!(
            reloaded.fetch_rows(&[0, 1]).unwrap(),
            doc.fetch_rows(&[0, 1]).unwrap()
        );
    }

    #[test]
    fn dialect_replacement_preserves_metadata_and_discards_only_the_old_journal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.csv");
        let mut doc = Document::from_parsed(
            1,
            Some(path.clone()),
            parse(b"id,name\n01,Ada\n", &ParseSettings::default()).unwrap(),
            true,
        );
        let schema = ColumnSchema::new("c0", "id", LogicalType::Text);
        let mut field = DictionaryField::empty("c0");
        field.description = Some("Customer id".into());
        doc.set_column_schema(schema.clone());
        doc.set_dictionary_field(field.clone());
        let old = dir.path().join("old.journal");
        doc.attach_journal(
            journal::JournalWriter::create(old.clone(), &doc.journal_header()).unwrap(),
        );
        let before = doc.revision();
        let create = || {
            let d = dialect();
            let parsed = dialect::parse_with_dialect(b"skip\nid;name\n01;Ada\n", &d).unwrap();
            let (file, header) = dialect::into_parsed_file(parsed, &d);
            Document::from_parsed(1, Some(path.clone()), file, header)
        };
        assert!(replace_document(&mut doc, create(), before + 1, None).is_err());
        assert!(old.exists());
        let mut wrong_path = create();
        wrong_path.path = Some(dir.path().join("other.csv"));
        assert!(replace_document(&mut doc, wrong_path, before, None).is_err());
        assert!(old.exists());
        replace_document(&mut doc, create(), before, None).unwrap();
        assert_eq!(doc.column_schema_at(0), Some(&schema));
        assert_eq!(doc.dictionary().field("c0"), Some(&field));
        assert_eq!(doc.revision(), before + 1);
        assert!(!old.exists());
    }

    #[test]
    fn repeated_recovery_uses_the_original_dialect_until_saved() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("orders.csv");
        let bytes = b"report\nid;name\n# note\n01;Ada\n02;Bob\n";
        std::fs::write(&path, bytes).unwrap();
        let d = dialect();
        let parsed = dialect::parse_with_dialect(bytes, &d).unwrap();
        let (file, header) = dialect::into_parsed_file(parsed, &d);
        let mut doc = Document::from_parsed(1, Some(path.clone()), file, header);
        doc.set_fingerprint(util::stat_fingerprint(&path));
        doc.set_dialect(Some(d.clone()));
        let mut journal = dir.path().join("0.journal");
        doc.attach_journal(
            journal::JournalWriter::create(journal.clone(), &doc.journal_header()).unwrap(),
        );
        for n in 1..=2 {
            doc.set_cell(n - 1, 1, format!("edited {n}")).unwrap();
            drop(doc.take_journal());
            let (header, records) = journal::read_journal(&journal).unwrap();
            assert_eq!(records.len(), n);
            doc = tauri::async_runtime::block_on(recover_baseline(1, &header, false)).unwrap();
            assert_eq!(doc.headers(), ["id", "name"]);
            assert_eq!(doc.dialect(), Some(&d));
            journal = dir.path().join(format!("{n}.journal"));
            doc.attach_journal(
                journal::JournalWriter::create(journal.clone(), &doc.journal_header()).unwrap(),
            );
            doc.replay_journal_records(&records).unwrap();
            assert_eq!(doc.rows()[0], ["01", "edited 1"]);
            assert_eq!(doc.rows()[1][1], if n == 1 { "Bob" } else { "edited 2" });
        }
        doc.mark_saved(Some(path));
        doc.reset_journal_baseline();
        drop(doc.take_journal());
        let (header, records) = journal::read_journal(&journal).unwrap();
        assert!(header.dialect.is_none());
        assert!(records.is_empty());
    }

    #[test]
    fn recovery_actions_are_limited_to_inactive_journals_and_wipe_detaches_writers() {
        let dir = tempfile::tempdir().unwrap();
        let mut doc = Document::new_empty(1, 2, 1);
        let live = dir.path().join("live.journal");
        doc.attach_journal(
            journal::JournalWriter::create(live.clone(), &doc.journal_header()).unwrap(),
        );
        let idle = dir.path().join("idle.journal");
        drop(journal::JournalWriter::create(idle.clone(), &doc.journal_header()).unwrap());
        let other = dir.path().join("other.csv");
        std::fs::write(&other, b"untouched").unwrap();
        assert!(checked_recovery_file(dir.path(), &other).is_err());
        assert!(checked_recovery_file(dir.path(), &live).is_err());
        assert!(checked_recovery_file(dir.path(), &idle).is_ok());
        let mut state = AppState::default();
        state.insert(doc);
        assert_eq!(
            clear_recovery_files(dir.path(), &state.documents()).unwrap(),
            2
        );
        assert!(!state.doc(1).unwrap().read().unwrap().has_journal());
        assert!(other.exists());
        assert!(!live.exists());
    }

    fn recovery_document(dir: &Path, id: u64) -> Document {
        let source = dir.join(format!("source-{id}.csv"));
        std::fs::write(&source, b"\"\"\n").unwrap();
        let mut doc = Document::new_empty(id, 1, 1);
        doc.set_fingerprint(util::stat_fingerprint(&source));
        doc.mark_saved(Some(source));
        doc
    }

    fn recovery_enabled() -> AppSettings {
        AppSettings {
            recovery_enabled: true,
            ..Default::default()
        }
    }

    #[test]
    fn recovery_opt_out_stops_live_writes_and_preserves_prior_sessions() {
        let dir = tempfile::tempdir().unwrap();
        settings::save_preferences(dir.path(), recovery_enabled()).unwrap();
        let mut doc = recovery_document(dir.path(), 1);
        let live = dir.path().join("recovery/live.journal");
        let idle = dir.path().join("recovery/idle.journal");
        doc.attach_journal(
            journal::JournalWriter::create(live.clone(), &doc.journal_header()).unwrap(),
        );
        doc.set_cell(0, 0, "before".into()).unwrap();
        let before = std::fs::read(&live).unwrap();
        std::fs::write(&idle, &before).unwrap();
        let mut state = AppState::default();
        state.insert(doc);
        let handle = state.doc(1).unwrap();
        let state = Mutex::new(state);
        apply_settings(dir.path(), AppSettings::default(), &state).unwrap();
        {
            let mut doc = handle.write().unwrap();
            doc.set_cell(0, 0, "private".into()).unwrap();
            doc.undo().unwrap();
            doc.redo().unwrap();
        }
        assert_eq!(std::fs::read(&live).unwrap(), before);
        apply_settings(dir.path(), recovery_enabled(), &state).unwrap();
        let mut doc = handle.write().unwrap();
        doc.set_cell(0, 0, "still dirty".into()).unwrap();
        assert_eq!(std::fs::read(&live).unwrap(), before);
        assert_eq!(std::fs::read(idle).unwrap(), before);
        doc.take_journal().unwrap().delete();
        assert!(!live.exists(), "close still cleans up its journal");
    }

    #[test]
    fn enabling_recovery_attaches_only_to_safe_open_baselines() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = AppState::default();
        for id in 1..=4 {
            let mut doc = recovery_document(dir.path(), id);
            if id == 2 {
                doc.set_cell(0, 0, "private".into()).unwrap();
            } else if id == 3 {
                doc.set_follow(true);
            } else if id == 4 {
                std::fs::write(doc.path.as_ref().unwrap(), b"changed elsewhere\n").unwrap();
            }
            state.insert(doc);
        }
        state.insert(Document::new_empty(5, 1, 1));
        let state = Mutex::new(state);
        apply_settings(dir.path(), recovery_enabled(), &state).unwrap();
        for id in 1..=5 {
            let handle = state.lock().unwrap().doc(id).unwrap();
            assert_eq!(handle.read().unwrap().has_journal(), id == 1);
        }
        apply_settings(dir.path(), AppSettings::default(), &state).unwrap();
        apply_settings(dir.path(), recovery_enabled(), &state).unwrap();
        let handle = state.lock().unwrap().doc(1).unwrap();
        let mut doc = handle.write().unwrap();
        doc.set_cell(0, 0, "after".into()).unwrap();
        drop(doc.take_journal());
        let sessions = journal::scan_recoverable(&dir.path().join("recovery"));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].operation_count, 1);
    }

    #[test]
    fn recovery_opt_out_during_replay_cannot_publish_a_live_writer() {
        let dir = tempfile::tempdir().unwrap();
        let mut doc = recovery_document(dir.path(), 1);
        let replay = dir.path().join("recovery/replay.journal");
        doc.attach_journal(
            journal::JournalWriter::create(replay.clone(), &doc.journal_header()).unwrap(),
        );
        doc.set_cell(0, 0, "prior edit".into()).unwrap();
        let mut state = AppState::default();
        assert!(!register_recovered(dir.path(), &mut state, doc));
        assert!(!replay.exists());
        assert!(!state.doc(1).unwrap().read().unwrap().has_journal());
    }

    #[test]
    fn recovery_opt_out_excludes_private_save_as_until_a_new_opt_in() {
        for reenable in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let mut state = AppState::default();
            state.insert(recovery_document(dir.path(), 1));
            let handle = state.doc(1).unwrap();
            let state = Mutex::new(state);
            apply_settings(dir.path(), recovery_enabled(), &state).unwrap();
            apply_settings(dir.path(), AppSettings::default(), &state).unwrap();
            handle
                .write()
                .unwrap()
                .set_cell(0, 0, "private".into())
                .unwrap();
            if reenable {
                apply_settings(dir.path(), recovery_enabled(), &state).unwrap();
            }
            let mut doc = handle.write().unwrap();
            let dest = dir.path().join("private.csv");
            let ctx = JobRegistry::default().begin("save", Some(1), |_| {});
            let opts = save_options();
            let revision = doc.revision();
            let baseline = (doc.path.clone(), doc.fingerprint());
            let writer = stage_document_save(&doc, &dest, &opts, &ctx).unwrap();
            finish_document_save(&mut doc, writer, &opts, revision, baseline, &ctx).unwrap();
            attach_journal_from_settings(dir.path(), &mut doc);
            assert_eq!(doc.has_journal(), reenable);
            doc.set_cell(0, 0, "after save".into()).unwrap();
            drop(doc.take_journal());
            let recovery = dir.path().join("recovery");
            assert_eq!(
                std::fs::read_dir(&recovery).unwrap().count(),
                usize::from(reenable)
            );
            if reenable {
                let sessions = journal::scan_recoverable(&recovery);
                assert_eq!(sessions[0].operation_count, 1);
                assert_eq!(Path::new(&sessions[0].source_path), dest);
            }
        }
    }

    fn save_options() -> ExportOptions {
        ExportOptions {
            delimiter: ";".into(),
            encoding: "UTF-16LE".into(),
            quote_style: "minimal".into(),
            line_ending: "crlf".into(),
            bom: true,
            include_headers: true,
            backup: BackupPolicy::None,
        }
    }

    #[test]
    fn recovery_preserves_column_ids_when_undo_crosses_a_save() {
        for deleted in [0, 1] {
            let dir = tempfile::tempdir().unwrap();
            let journal = dir.path().join("columns.journal");
            let dest = dir.path().join("saved.csv");
            let mut live = Document::from_parsed(
                1,
                None,
                parse(b"a,b\n1,2\n", &ParseSettings::default()).unwrap(),
                true,
            );
            live.attach_journal(
                journal::JournalWriter::create(journal.clone(), &live.journal_header()).unwrap(),
            );
            live.delete_columns(vec![deleted]).unwrap();
            let ctx = JobRegistry::default().begin("save", Some(1), |_| {});
            let opts = save_options();
            let revision = live.revision();
            let writer = stage_document_save(&live, &dest, &opts, &ctx).unwrap();
            finish_document_save(&mut live, writer, &opts, revision, (None, None), &ctx).unwrap();
            live.undo().unwrap();
            drop(live.take_journal());
            let (header, records) = journal::read_journal(&journal).unwrap();
            for open_copy in [false, true] {
                let mut recovered =
                    tauri::async_runtime::block_on(recover_baseline(2, &header, open_copy))
                        .unwrap();
                recovered.replay_journal_records(&records).unwrap();
                assert_eq!(recovered.rows(), live.rows());
                assert_eq!(recovered.column_ids(), live.column_ids());
                recovered.insert_column(2, "next".into()).unwrap();
                assert_eq!(recovered.column_ids(), ["c0", "c1", "c2"]);
            }
        }
    }

    #[test]
    fn recovery_remembers_allocated_column_ids_after_the_last_column_was_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("saved.csv");
        std::fs::write(&path, b"a\n1\n").unwrap();
        let mut live = Document::from_parsed(
            1,
            Some(path.clone()),
            parse(b"a,b\n1,2\n", &ParseSettings::default()).unwrap(),
            true,
        );
        live.delete_columns(vec![1]).unwrap();
        live.mark_saved(None);
        live.set_fingerprint(util::stat_fingerprint(&path));
        let mut recovered =
            tauri::async_runtime::block_on(recover_baseline(2, &live.journal_header(), false))
                .unwrap();
        recovered.insert_column(1, "next".into()).unwrap();
        assert_eq!(recovered.column_ids(), ["c0", "c2"]);
    }

    #[test]
    fn saving_adopts_the_actual_format_for_future_saves_and_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("live.journal");
        let dest = dir.path().join("orders.csv.gz");
        let mut doc = Document::from_parsed(
            1,
            None,
            parse(b"id,name\n01,Ada\n", &ParseSettings::default()).unwrap(),
            true,
        );
        doc.attach_journal(
            journal::JournalWriter::create(journal.clone(), &doc.journal_header()).unwrap(),
        );
        doc.set_cell(0, 1, "東京".into()).unwrap();
        let ctx = JobRegistry::default().begin("save", Some(1), |_| {});
        let opts = save_options();
        let revision = doc.revision();
        let writer = stage_document_save(&doc, &dest, &opts, &ctx).unwrap();
        assert!(!dest.exists());
        finish_document_save(&mut doc, writer, &opts, revision, (None, None), &ctx).unwrap();
        assert!(!doc.is_dirty());
        let meta = doc.meta();
        assert_eq!(meta.encoding, "UTF-16LE");
        assert_eq!(meta.delimiter, ";");
        assert!(meta.had_bom);
        assert_eq!(meta.line_ending, "crlf");
        assert_eq!(doc.fingerprint(), util::stat_fingerprint(&dest));
        assert!(read_source_bytes(&dest).unwrap().starts_with(&[0xff, 0xfe]));
        doc.set_cell(0, 0, "02".into()).unwrap();
        drop(doc.take_journal());
        let (header, records) = journal::read_journal(&journal).unwrap();
        let mut recovered =
            tauri::async_runtime::block_on(recover_baseline(1, &header, false)).unwrap();
        assert_eq!(recovered.rows()[0], ["01", "東京"]);
        recovered.replay_journal_records(&records).unwrap();
        assert_eq!(recovered.rows(), doc.rows());
    }

    #[test]
    fn save_commit_checks_for_undo_cancellation_and_competing_save_as() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("existing.csv");
        std::fs::write(&dest, b"safe").unwrap();
        for case in ["undo", "cancel", "save as"] {
            let mut doc = Document::new_empty(1, 2, 1);
            doc.set_cell(0, 0, "new".into()).unwrap();
            let registry = JobRegistry::default();
            let ctx = registry.begin("save", Some(1), |_| {});
            let opts = save_options();
            let revision = doc.revision();
            let writer = stage_document_save(&doc, &dest, &opts, &ctx).unwrap();
            match case {
                "undo" => doc.undo().unwrap(),
                "cancel" => assert!(registry.cancel(ctx.id)),
                _ => doc.mark_saved(Some(dir.path().join("second.csv"))),
            }
            let before = doc.meta();
            assert!(
                finish_document_save(&mut doc, writer, &opts, revision, (None, None), &ctx)
                    .is_err()
            );
            assert_eq!(std::fs::read(&dest).unwrap(), b"safe");
            assert_eq!(doc.meta().dirty, before.dirty);
            assert_eq!(doc.meta().path, before.path);
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn save_guards_external_changes_archives_and_incomplete_writes() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("original.csv");
        std::fs::write(&source, b"id,name\n01,Ada\n").unwrap();
        let mut doc = Document::from_parsed(
            1,
            Some(source.clone()),
            parse(b"id,name\n01,Ada\n", &ParseSettings::default()).unwrap(),
            true,
        );
        doc.set_fingerprint(util::stat_fingerprint(&source));
        doc.set_cell(0, 0, "02".into()).unwrap();
        let ctx = JobRegistry::default().begin("save", Some(1), |_| {});
        let opts = save_options();
        std::fs::write(&source, b"another app").unwrap();
        assert!(stage_document_save(&doc, &source, &opts, &ctx).is_err());
        let copy = dir.path().join("copy.csv");
        assert!(stage_document_save(&doc, &copy, &opts, &ctx).is_ok());
        for bad in [
            ExportOptions {
                include_headers: false,
                ..opts.clone()
            },
            ExportOptions {
                quote_style: "never".into(),
                ..opts.clone()
            },
            ExportOptions {
                delimiter: "·".into(),
                ..opts.clone()
            },
        ] {
            assert!(stage_document_save(&doc, &copy, &bad, &ctx).is_err());
        }
        assert!(stage_document_save(&doc, &dir.path().join("unsafe.zip"), &opts, &ctx).is_err());
        doc.path = None;
        doc.set_archive_origin(
            archive::ArchiveOrigin {
                archive_path: source.display().to_string(),
                entry_name: None,
                archive_fingerprint: None,
            },
            None,
        );
        assert!(stage_document_save(&doc, &source, &opts, &ctx).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"another app");
        assert!(doc.is_dirty());
        assert!(!copy.exists());
    }

    #[test]
    fn reopening_a_saved_gzip_file_uses_the_decoded_csv() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("data.csv.gz");
        let mut gz = flate2::write::GzEncoder::new(
            std::fs::File::create(&source).unwrap(),
            flate2::Compression::default(),
        );
        gz.write_all(b"id;name\n01;Ada\n").unwrap();
        gz.finish().unwrap();
        let (parsed, fingerprint) =
            tauri::async_runtime::block_on(parse_file(source.clone(), Some(b';'), None)).unwrap();
        assert_eq!(parsed.records[0], ["id", "name"]);
        assert_eq!(parsed.records[1], ["01", "Ada"]);
        assert_eq!(fingerprint, util::stat_fingerprint(&source));
    }

    #[test]
    fn conversion_adds_generated_null_tokens_without_losing_user_schema() {
        let mut doc = Document::new_empty(1, 2, 1);
        let mut user = ColumnSchema::new("c0", "id", LogicalType::Text);
        user.null_tokens = vec!["n/a".into()];
        user.display_format = Some("thousands".into());
        doc.set_column_schema(user.clone());
        let mut generated = ColumnSchema::new("c0", "id", LogicalType::Integer);
        generated.null_tokens.push("NULL#1".into());
        let cleared = ColumnSchema::new("c1", "name", LogicalType::Text);
        apply_columnar_schemas(&mut doc, vec![generated, cleared]);
        user.null_tokens.push("NULL#1".into());
        assert_eq!(doc.column_schema_at(0), Some(&user));
        assert!(doc.column_schema_at(1).is_none());
    }
}
