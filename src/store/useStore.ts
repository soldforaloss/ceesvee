import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { ask, open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { writeText as writeClipboard } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrentWindow } from "@tauri-apps/api/window";

import * as api from "../lib/tauri";
import { matchAt, matchCount, matchIndexFrom } from "../lib/find";
import { rangeConditions, specOf, valueCondition, withAndConditions } from "../lib/explorer";
import { matchingProfiles, profileFromDocument, profileSettingsDiffer } from "../lib/profiles";
import {
  contiguousRuns,
  emptyLayout,
  layoutIsTrivial,
  layoutOfView,
  projectColumns,
  remapFilterColumns,
  resolveSortKeys,
  widthsFromIds,
  type ColumnLayout,
} from "../lib/viewProjection";
import { hydrateFilter, snapshotView, uniqueViewName, upsertView } from "../lib/views";
import {
  addFacet as addFacetToConfig,
  anyFacetActive,
  clearSelection,
  createFacetSpec,
  describeDropped,
  facetClipboardText,
  moveFacet,
  removeFacet as removeFacetFromConfig,
  setMode,
  setRange,
  summarizeConversion,
  toggleMode,
  toggleValue,
  updateFacet,
  updateSelection,
} from "../lib/facets";
import { annotationExportName } from "../lib/annotations";
import { currentOpenOptions, fingerprintKey } from "../lib/reopen";
import { defaultImportOptions } from "../lib/jsonImport";
import { suggestJsonFileName } from "../lib/jsonExport";
import {
  defaultColumnarOpenOptions,
  isColumnarPath,
  suggestColumnarFileName,
} from "../lib/columnar";
import { buildSpec, canRunExport, suggestTableName, type ExportForm } from "../lib/dbExport";
import { isLegacyEncoding } from "../lib/save";
import {
  availableOnlyChoices,
  buildAnnotationsSection,
  buildLayoutSection,
  buildResolutions,
  buildSources,
  buildTabsSection,
  buildViewsSection,
  gatingWarnings,
  nextProjectOpenStep,
  orderTabsForPlan,
  panelsFromLayout,
  pathKey,
  projectDirty,
  projectSnapshot,
  restoreOpenRoute,
  type PanelLayout,
  type ProjectSnapshot,
  type SourceAnnotationsSection,
  type SourceChoice,
  type SourceViewsSection,
} from "../lib/project";
import type {
  AppSettings,
  CellRect,
  ColumnProfile,
  DiagnosticsReport,
  DocumentMeta,
  EncodingCompatibility,
  ExportOptions,
  ExportScope,
  ExternalChange,
  JsonExportOptions,
  JsonImportOptions,
  JsonImportPreview,
  ColumnarInspection,
  ColumnarOpenOptions,
  ColumnarExportOptions,
  ColumnarExportReport,
  FileProfile,
  FilterGroup,
  FindMatch,
  FindMatches,
  FindOptions,
  JobFinished,
  JobProgress,
  ClusterReport,
  ClusterSpec,
  CompareInfo,
  CompareSpec,
  DedupSpec,
  DuplicateKeepStrategy,
  DuplicateReport,
  OpenEstimate,
  OpenOptions,
  ProfileScope,
  ProfileValidation,
  BatchReport,
  CrossRule,
  FollowAlert,
  FollowAlertKind,
  FollowUpdate,
  NamedView,
  RecoverableSession,
  CrossValReport,
  OutlierReport,
  PiiReport,
  PiiSpec,
  OutlierSpec,
  ReparsePreview,
  SemanticAction,
  SemanticReport,
  SemanticType,
  SortKey,
  SplitOptions,
  TransformErrorPolicy,
  TransformSpec,
  ZipEntryInfo,
  ColumnSchema,
  ConvertPreview,
  InvalidSampleReport,
  SchemaInfo,
  ProjectMeta,
  ProjectOpenPreview,
  ProjectOpenPlan,
  ProjectOpenPending,
  FileFingerprint,
  DictionaryField,
  DictionaryFormat,
  DictionaryImportOutcome,
  DictionaryView,
  MergeMatchBy,
  MergePlan,
  MergeResolution,
  AnnotationsExport,
  AnnotationsView,
  AnnotationPredicate,
  AnnotationExportFormat,
  KeySpec,
  RowMarkPatch,
  TagDef,
  TagToColumnPreview,
  TagToColumnTarget,
  RecordLayout,
  DraftField,
  HighlightRule,
  HighlightReportFormat,
  ExcelImportOptions,
  ExcelImportPreview,
  ExcelExportOptions,
  ExcelWorkbookInfo,
  ExcelSheetExport,
  DbSchemaInfo,
  DbPreview,
  DbRefreshStatus,
  DbExportPreview,
  DbExportResult,
  FacetConfig,
  FacetResultSet,
  FacetSpec,
  FacetKind,
  FacetMode,
  SqlParam,
  SqlSchemaDto,
  SqlValidation,
  SqlPlanNode,
  SqlRunSummary,
  SqlRunRequest,
  SqlTableInfo,
  SqlHistoryEntry,
  SqlSourceSelection,
  SqlLimits,
  SavedQuery,
} from "../types";
import type { GatingWarning } from "../lib/project";
import { clampRecord, type RecordDraft } from "../lib/recordForm";
import { mergeDetectedParams, pushHistoryEntry } from "../lib/sqlWorkspace";
import { isCancelledError } from "../lib/jobs";

export type ThemePref = "light" | "dark" | "system";

const RECENT_KEY = "ceesvee-recent";
const THEME_KEY = "ceesvee-theme";
const MAX_RECENT = 10;

// Debounce timer for the (backend-computed) facet counts + row view (F39), so a
// burst of value toggles coalesces into one apply+compute round-trip.
let facetsTimer: ReturnType<typeof setTimeout> | null = null;
// Monotonic request token for facet syncs (F39). Each `syncFacets` captures the
// value it bumped this to; after every await it re-checks that it is still the
// newest in-flight sync and bails otherwise, so a slower response for an older
// selection can never call `reloadDoc`/write results on top of a newer one.
let facetSyncSeq = 0;

/** Find-match cap for indexed read-only documents (F10). */
export const INDEXED_FIND_LIMIT = 5000;

/** Modal dialogs owned by the store so commands can open them (F11). */
export type ModalName =
  | "sort"
  | "export"
  | "summaries"
  | "filter"
  | "profiles"
  | "transform"
  | "dedup"
  | "compare"
  | "shortcuts"
  | "copyAs"
  | "pasteSpecial"
  | "cluster"
  | "semantic"
  | "crossval"
  | "repair"
  | "outlier"
  | "append"
  | "join"
  | "groupBy"
  | "reshape"
  | "recipes"
  | "pii"
  | "recovery"
  | "dialect"
  | "schema"
  | "dictionary"
  | "jsonExport"
  | "columnarExport"
  | "excelExport"
  | "sampling"
  | "tagToColumn"
  | "annotationExport"
  | "highlight"
  | "views";

const FILE_FILTERS = [
  { name: "Delimited text", extensions: ["csv", "tsv", "tab", "txt", "psv", "dat"] },
  { name: "JSON (F33)", extensions: ["json", "jsonl", "ndjson"] },
  { name: "Columnar (F32)", extensions: ["parquet", "arrow", "feather", "ipc", "arrows"] },
  { name: "Excel (F34)", extensions: ["xlsx"] },
  { name: "SQLite database (F35)", extensions: ["db", "sqlite", "sqlite3", "db3"] },
  { name: "Compressed (F17)", extensions: ["gz", "zip"] },
  { name: "All files", extensions: ["*"] },
];

/** File filters for a Parquet / Arrow export target (F32). */
const COLUMNAR_FILE_FILTERS = [
  { name: "Apache Parquet", extensions: ["parquet"] },
  { name: "Arrow IPC file (Feather v2)", extensions: ["arrow", "feather"] },
  { name: "Arrow IPC stream", extensions: ["arrows", "ipc"] },
  { name: "All files", extensions: ["*"] },
];

/** File filter for the Excel `.xlsx` open/export dialogs (F34). */
const EXCEL_FILE_FILTERS = [{ name: "Excel workbook", extensions: ["xlsx"] }];

/** File filters for a JSON / JSON Lines export target (F33). */
const JSON_FILE_FILTERS = [
  { name: "JSON", extensions: ["json"] },
  { name: "JSON Lines", extensions: ["jsonl", "ndjson"] },
  { name: "All files", extensions: ["*"] },
];

/** File filter for the project open/save dialogs (F37). */
const PROJECT_FILTERS = [{ name: "CEESVEE project", extensions: ["ceesveeproj"] }];

/** File filters for the SQLite database open/export dialogs (F35). */
const DB_FILE_FILTERS = [
  { name: "SQLite database", extensions: ["db", "sqlite", "sqlite3", "db3"] },
  { name: "All files", extensions: ["*"] },
];

interface SearchSource {
  revision: number;
  rect: CellRect | null;
  layout: ColumnLayout | null;
}

export interface FindState {
  open: boolean;
  focusRequest?: number;
  reveal?: FindMatch;
  query: string;
  replacement: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeCell: boolean;
  inSelection: boolean;
  matches: FindMatches;
  resultFor?: SearchSource;
  index: number;
}

const initialFind: FindState = {
  open: false,
  query: "",
  replacement: "",
  regex: false,
  caseSensitive: false,
  wholeCell: false,
  inSelection: false,
  matches: [],
  index: 0,
};

export interface FilterState {
  open: boolean;
  /** The query-builder tree (kept even while not applied, for editing). */
  spec: FilterGroup;
}

/** Diagnostics scan/report state for one document. */
export interface DiagnosticsDocState {
  /** Last completed report (kept visible, marked stale, while rescanning). */
  report: DiagnosticsReport | null;
  /** Running scan job, if any. */
  jobId: number | null;
  processed: number;
  total: number | null;
  /** Terminal error of the last scan, if it failed. */
  scanError: string | null;
  /**
   * The user cancelled the last scan. Suppresses the panel's auto-scan so
   * Cancel actually sticks; cleared when a scan is explicitly started.
   */
  cancelled: boolean;
}

const initialDiagnosticsDocState: DiagnosticsDocState = {
  report: null,
  jobId: null,
  processed: 0,
  total: null,
  scanError: null,
  cancelled: false,
};

/** One-shot request for the grid to scroll to and select a cell. */
export interface JumpTarget {
  row: number;
  col: number;
  /** Distinguishes repeated jumps to the same cell. */
  nonce: number;
}

let jumpNonce = 0;
let autoFitNonce = 0;

/** State of the "Reopen with settings" dialog (active document only). */
export interface ReopenState {
  open: boolean;
  /** Pending setting overrides; unset fields keep the current interpretation. */
  options: OpenOptions;
  preview: ReparsePreview | null;
  loading: boolean;
  error: string | null;
}

const initialReopen: ReopenState = {
  open: false,
  options: {},
  preview: null,
  loading: false,
  error: null,
};

/** A detected on-disk change awaiting the user's decision. */
export interface ExternalPrompt {
  docId: number;
  change: ExternalChange;
}

/** A running save/export job, for the status-bar progress line. */
export interface FileJobState {
  jobId: number;
  docId: number;
  kind: "save" | "export";
  processed: number;
  total: number | null;
  bytesWritten: number | null;
  part: number | null;
}

/** A blocked lossy save/export awaiting the user's encoding decision. */
export interface EncodingIssuesPrompt {
  docId: number;
  expectedRevision: number;
  path: string;
  options: ExportOptions;
  compat: EncodingCompatibility;
  /** What to re-run once the user picks a workable encoding. */
  action:
    | { type: "save" }
    | { type: "export"; scope: ExportScope; split: SplitOptions; writeManifest: boolean };
}

// Resolvers for in-flight save/export jobs, keyed by job id. Module-level:
// promise callbacks don't belong in reactive state.
const jobWaiters = new Map<number, (finished: JobFinished) => void>();

// Fast jobs can emit `job-finished` BEFORE the invoke that started them
// resolves with the job id (the backend spawns the worker and returns
// immediately). Buffer recent terminal events so late subscribers — awaitJob
// and the kind-specific tracking below — reconcile instead of waiting
// forever. Bounded FIFO; job ids are never reused within a session.
const finishedEarly = new Map<number, JobFinished>();
const FINISHED_EARLY_LIMIT = 64;

function rememberFinished(finished: JobFinished) {
  finishedEarly.set(finished.jobId, finished);
  if (finishedEarly.size > FINISHED_EARLY_LIMIT) {
    const oldest = finishedEarly.keys().next().value;
    if (oldest !== undefined) finishedEarly.delete(oldest);
  }
}

function awaitJob(jobId: number): Promise<JobFinished> {
  const early = finishedEarly.get(jobId);
  if (early) {
    finishedEarly.delete(jobId);
    return Promise.resolve(early);
  }
  return new Promise((resolve) => jobWaiters.set(jobId, resolve));
}

// Trailing-debounce timer for persisting the grid scroll position, plus the
// value it will write. Kept module-level so a tab switch inside the debounce
// window can flush the pending position into the OUTGOING tab's snapshot
// instead of leaking it into the next tab's live state.
let scrollTimer: ReturnType<typeof setTimeout> | null = null;
let pendingScroll: { row: number; column: number } | null = null;

// F35: trailing-debounce timer + monotonic token for the database-export
// preview. The preview is a plain invoke (not a job), so a token guards against
// a slower earlier request clobbering a newer one's result.
let dbPreviewTimer: ReturnType<typeof setTimeout> | null = null;
let dbPreviewToken = 0;

/**
 * Everything document-specific about the UI (F08), snapshotted and restored
 * on tab switches so nothing leaks between documents.
 */
export interface DocumentUiState {
  find: FindState;
  filter: FilterState;
  columnWidths: Record<number, number>;
  frozenColumnCount: number;
  selection: CellRect | null;
  selectedRows: number[];
  selectedColumns: number[];
  scrollPosition: { row: number; column: number };
  activeExplorerColumn: number | null;
  lastExportOptions?: ExportOptions;
  /** F12: hidden/pinned/reordered columns, by stable column ID. */
  columnLayout: ColumnLayout | null;
  /** F12: wrap long cell text (taller rows). */
  wrapText: boolean;
  /** F12: the named view last applied to this document, if any. */
  activeViewId: string | null;
  /** F12: the applied non-destructive sort, in physical columns. */
  viewSortKeys: SortKey[];
  /** F12: dismissible missing-column warning from the last view apply. */
  viewWarning: string | null;
  /** F41: per-document record-form position, draft and layout. */
  record: RecordUiState;
}

/**
 * The per-document record-form state (F41): which record is shown, the unsaved
 * field draft, and the persisted layout. Snapshotted/restored with the rest of
 * the document UI state on a tab switch, so a draft or grouping survives it.
 */
export interface RecordUiState {
  /** Current visible (display) row shown in the form. */
  row: number;
  /** Drafted raw values keyed by grid column position (empty = clean). */
  draft: RecordDraft;
  /** Document revision the current draft was started against (null = clean).
   * A refetch at a different revision discards the draft (the row may have
   * remapped under a changed filter), so an edit never lands on a moved row. */
  draftRevision: number | null;
  /** Persisted per-document form layout (null = automatic, schema order). */
  layout: RecordLayout | null;
}

/** A fresh, clean record-form state (fresh objects — never shared). */
const initialRecordUi = (): RecordUiState => ({
  row: 0,
  draft: {},
  draftRevision: null,
  layout: null,
});

/**
 * The outcome of a record-form draft commit (F41): `saved` applied, `noop`
 * nothing changed, `stale` the document moved under the draft (rejected by the
 * server-side revision guard — the draft was discarded), `error` anything else.
 */
export type SaveDraftResult = "saved" | "noop" | "stale" | "error";

/** A matched profile suggestion awaiting the user's decision. */
export interface ProfileSuggestion {
  docId: number;
  profile: FileProfile;
}

/** Compare state (F09): one comparison at a time, across two documents. */
export interface CompareState {
  jobId: number | null;
  processed: number;
  total: number | null;
  compareId: number | null;
  info: CompareInfo | null;
  error: string | null;
}

const initialCompare: CompareState = {
  jobId: null,
  processed: 0,
  total: null,
  compareId: null,
  info: null,
  error: null,
};

/** A large-file open awaiting the user's mode choice (F10/F17). */
export interface OpenDecisionState {
  path: string;
  estimate: OpenEstimate;
  /** Set when the decision is about an extracted archive entry (F17). */
  archiveToken?: number;
}

/** A running index-related job (open, convert, reload, extract, or a database
 * table open/import — F35). */
export interface IndexingState {
  jobId: number;
  docId: number;
  kind:
    | "openIndexed"
    | "convertEditable"
    | "reindex"
    | "archiveExtract"
    | "dbOpenTable"
    | "dbImportTable";
  path: string | null;
  /** Bytes scanned (open/reindex/extract) or rows materialised (convert). */
  processed: number;
  total: number | null;
  /** Unit of `processed`/`total` for progress display. CSV opens scan bytes;
   * columnar (F32) opens count rows. Absent = bytes. */
  unit?: "bytes" | "rows";
  /** Extraction bookkeeping (F17). */
  archiveToken?: number;
  archiveEntry?: string | null;
  /** F35: the table/view being opened or imported (for the force-import prompt). */
  dbObject?: string;
}

/** Fuzzy clustering state (F24), for the ACTIVE document. */
export interface ClusterState {
  scanJobId: number | null;
  processed: number;
  total: number | null;
  report: ClusterReport | null;
  /** The scope the CURRENT report was scanned with — applies use this, not
   * whatever the dialog's scope controls say now. */
  scanScope: ExportScope | null;
  error: string | null;
}

const initialCluster: ClusterState = {
  scanJobId: null,
  processed: 0,
  total: null,
  report: null,
  scanScope: null,
  error: null,
};

/** Semantic-type detection state (F26), for the ACTIVE document. */
export interface SemanticState {
  scanJobId: number | null;
  processed: number;
  total: number | null;
  report: SemanticReport | null;
  error: string | null;
}

const initialSemantic: SemanticState = {
  scanJobId: null,
  processed: 0,
  total: null,
  report: null,
  error: null,
};

/** Cross-column validation state (F27), for the ACTIVE document. */
export interface CrossValState {
  scanJobId: number | null;
  processed: number;
  total: number | null;
  /** The rules the report was computed with (needed to re-derive filters). */
  rules: CrossRule[] | null;
  report: CrossValReport | null;
  error: string | null;
}

const initialCrossVal: CrossValState = {
  scanJobId: null,
  processed: 0,
  total: null,
  rules: null,
  report: null,
  error: null,
};

/** PII scan state (F28), for the ACTIVE document. */
export interface PiiState {
  scanJobId: number | null;
  processed: number;
  total: number | null;
  spec: PiiSpec | null;
  report: PiiReport | null;
  error: string | null;
}

const initialPii: PiiState = {
  scanJobId: null,
  processed: 0,
  total: null,
  spec: null,
  report: null,
  error: null,
};

/** A running batch-recipe job (F25). */
export interface BatchState {
  jobId: number;
  processed: number;
  total: number | null;
  message: string | null;
  report: BatchReport | null;
  error: string | null;
}

/** A running derived-document job (F20–F23: append/join/group/pivot). */
export interface DeriveState {
  jobId: number;
  /** The id the NEW document will register under. */
  docId: number;
  kind: "append" | "join" | "groupBy" | "reshape" | "jsonImport" | "excelImport" | "sqlMaterialize";
  processed: number;
  total: number | null;
  message: string | null;
}

/**
 * JSON / JSON Lines import flow state (F33). Non-null while the import dialog
 * is open. The preview scan runs through the job registry (progress + cancel);
 * the apply step reuses the shared `derive` slot (kind "jsonImport"), so the
 * finished document lands via the same pipeline as every other producer.
 */
export interface JsonImportState {
  path: string;
  fileName: string;
  /** The options the current `preview` was scanned under. */
  options: JsonImportOptions;
  /** In-flight preview scan job id; null when idle. */
  scanJobId: number | null;
  scanProcessed: number;
  scanTotal: number | null;
  preview: JsonImportPreview | null;
  scanError: string | null;
}

/**
 * Parquet / Arrow open flow state (F32). Non-null while the inspect dialog is
 * open. The inspection is fetched once (metadata only); the actual open then
 * runs as an "openIndexed" job whose completion adds the tab through the shared
 * indexing pipeline, so this slice clears the moment an open starts.
 */
export interface ColumnarOpenState {
  path: string;
  fileName: string;
  /** The pre-open inspection, or null while it is still loading. */
  inspection: ColumnarInspection | null;
  loading: boolean;
  error: string | null;
}

/**
 * Result of the most recent Parquet / Arrow export (F32). Drives the export
 * dialog's running/done phases; `report` carries the per-column invalid-cell
 * counts the typed-export warning surface shows.
 */
export interface ColumnarExportState {
  running: boolean;
  report: ColumnarExportReport | null;
  error: string | null;
}

/**
 * Excel `.xlsx` import flow state (F34). Non-null while the open chooser is on
 * screen. Two scans back it: a one-shot workbook inspection (the chooser tree)
 * and a per-source import preview that re-runs as the selected source / options
 * change. Both run through the job registry (kind "scan"); the apply step reuses
 * the shared `derive` slot (kind "excelImport"), so the finished document lands
 * via the same pipeline as every other producer.
 */
export interface ExcelImportState {
  path: string;
  fileName: string;
  /** Workbook inspection (the chooser); null until the inspect job finishes. */
  workbook: ExcelWorkbookInfo | null;
  /** In-flight inspection job id; null when idle. */
  inspectJobId: number | null;
  inspectError: string | null;
  /** The options the current `preview` was scanned under. */
  options: ExcelImportOptions | null;
  preview: ExcelImportPreview | null;
  /** In-flight preview scan job id; null when idle. */
  previewJobId: number | null;
  previewProcessed: number;
  previewTotal: number | null;
  previewError: string | null;
}

/**
 * Local database browser flow (F35). Non-null while the database dialog is
 * open; it pins ONE read-only backend session (the `data_version` baseline is
 * per-connection) that `closeDatabaseDialog` releases. SQLite only this cycle.
 */
export interface DbBrowserState {
  sessionId: number;
  path: string;
  fileName: string;
  schema: DbSchemaInfo;
  /** The object whose preview pane is shown. */
  selected: string | null;
  preview: DbPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  /** External-change probe awaiting a reload decision (null = nothing pending). */
  refresh: DbRefreshStatus | null;
  /** A memory-bounded import awaiting an explicit "import anyway". */
  forceImport: { object: string; message: string } | null;
  /** Last open/import action error, shown inline in the dialog. */
  actionError: string | null;
  /** True while db_open / db_schema is in flight. */
  busy: boolean;
}

/**
 * Database export flow (F35). Non-null while the export dialog is open. The
 * form drives both the (debounced) preview and the write; the write runs as a
 * cancellable `dbExport` job whose report lands in `result`.
 */
export interface DbExportState {
  docId: number;
  docName: string;
  form: ExportForm;
  preview: DbExportPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  /** The database write has been requested but its job ID has not arrived. */
  starting?: boolean;
  /** Running export job id; null when idle. */
  jobId: number | null;
  processed: number;
  total: number | null;
  /** The finished export's report; the dialog shows it and offers to close. */
  result: DbExportResult | null;
  error: string | null;
}

/** A running sampling/partitioning job (F48). Unlike a derive job it can emit
 * MANY new documents (one per partition) or none at all (a direct export). */
export interface SampleState {
  jobId: number;
  /** Ids the new derived documents will register under; empty for exports. */
  docIds: number[];
  destination: "derivedDocuments" | "export";
  processed: number;
  total: number | null;
  message: string | null;
}

/** Outlier-finder state (F30), for the ACTIVE document. */
export interface OutlierState {
  scanJobId: number | null;
  processed: number;
  total: number | null;
  /** The spec the report was computed with (needed for filter/actions). */
  spec: OutlierSpec | null;
  report: OutlierReport | null;
  error: string | null;
}

const initialOutlier: OutlierState = {
  scanJobId: null,
  processed: 0,
  total: null,
  spec: null,
  report: null,
  error: null,
};

/**
 * Conditional-highlighting state (F42) for the ACTIVE document. The rules are a
 * mirror of the backend's per-document store (which is the source of truth);
 * `counts` are the live per-rule match totals shown in the dialog. View-only —
 * nothing here ever dirties the document.
 */
export interface HighlightUiState {
  rules: HighlightRule[];
  /** Whether the rules have been fetched for the active document yet. */
  loaded: boolean;
  /** Per-rule live match count (rule id → count), or null before it loads. */
  counts: Record<string, number> | null;
  /** Last match-report export error, surfaced by the dialog. */
  reportError: string | null;
}

const initialHighlight: HighlightUiState = {
  rules: [],
  loaded: false,
  counts: null,
  reportError: null,
};

/** A running canonical column-conversion job (F31), for the ACTIVE document. */
export interface SchemaConvertState {
  jobId: number;
  /** The column being converted (stable ID). */
  columnId: string;
  processed: number;
  total: number | null;
}

/** In-flight cancellable schema-scan job (F31): inference, invalid-value
 * samples, or a conversion preview — all full-column/full-document scans that
 * run through the job registry so they report progress and can be cancelled. */
export interface SchemaScanState {
  jobId: number;
  kind: "infer" | "invalid" | "preview";
  /** The column being scanned (stable ID); null for whole-document inference. */
  columnId: string | null;
  processed: number;
  total: number | null;
}

/** ZIP entry chooser state (F17). */
export interface ArchivePickState {
  path: string;
  entries: ZipEntryInfo[];
}

/** A blocked suspicious-ratio extraction awaiting confirmation (F17). */
export interface ArchiveLargeConfirmState {
  path: string;
  entry: string | null;
}

/** Duplicate-finder state (F07), for the ACTIVE document. */
export interface DedupState {
  /** The exact options submitted for the running scan or displayed report. */
  scan: { spec: DedupSpec; scope: ExportScope } | null;
  scanJobId: number | null;
  processed: number;
  total: number | null;
  report: DuplicateReport | null;
  error: string | null;
}

const initialDedup: DedupState = {
  scan: null,
  scanJobId: null,
  processed: 0,
  total: null,
  report: null,
  error: null,
};

/** Column-explorer panel state (F05); profile data is for the ACTIVE doc. */
export interface ExplorerState {
  open: boolean;
  scope: ProfileScope;
  profile: ColumnProfile | null;
  jobId: number | null;
  processed: number;
  total: number | null;
  error: string | null;
}

const initialExplorer: ExplorerState = {
  open: false,
  scope: "all",
  profile: null,
  jobId: null,
  processed: 0,
  total: null,
  error: null,
};

/**
 * Multi-facet exploration panel state (F39), for the ACTIVE document. `config`
 * is the set of facet panels and their selections; `results` are the last
 * computed cross-filtered counts. Faceting is non-destructive — nothing here
 * ever dirties the document — but an active selection DOES drive the grid row
 * view (`applied`), exactly like a filter. Config is per-document (columns are
 * referenced by stable ID), so it resets on tab switch while the panel stays
 * open. `dedupContext` remembers the last duplicate-scan spec so a duplicate
 * status facet can resolve without re-prompting.
 */
export interface FacetsUiState {
  open: boolean;
  config: FacetConfig;
  results: FacetResultSet | null;
  loading: boolean;
  error: string | null;
  /** Whether the current selection is driving the grid row view. */
  applied: boolean;
  dedupContext: { spec: DedupSpec; scope: ExportScope } | null;
}

const initialFacets: FacetsUiState = {
  open: false,
  config: { facets: [] },
  results: null,
  loading: false,
  error: null,
  applied: false,
  dedupContext: null,
};

/**
 * Sandboxed SQL query workspace (F36). Not document-scoped: it composes open
 * documents, approved local files and one approved SQLite database, so the
 * state persists across open/close (unlike a doc panel) and `open` gates the
 * dialog. `runJobId`/`exportJobId` are learned from the job's progress events
 * (the run/export commands are awaited and only return at the end), enabling
 * cancel; `running` covers the pre-first-row window before a job id is known.
 * Materialization rides the shared `derive` slot (kind `sqlMaterialize`).
 */
export interface SqlWorkspaceState {
  open: boolean;
  /** The editor's SQL text. */
  sql: string;
  /** Typed named parameters, reconciled from the SQL on every edit. */
  params: SqlParam[];
  /** Ids of the open documents selected as sources. */
  documentIds: number[];
  /** Registered approved-file tables (mirror of the backend registry). */
  files: SqlTableInfo[];
  /** Path of the approved SQLite database source, if any. */
  database: string | null;
  /** Bounded schema / autocomplete payload for the current selection. */
  schema: SqlSchemaDto | null;
  schemaLoading: boolean;
  /** Per-run caps (blank = engine default). */
  limits: SqlLimits;
  /** Prepare-only validation result (null until Validate runs). */
  validation: SqlValidation | null;
  /** EXPLAIN QUERY PLAN tree (null until Explain runs). */
  plan: SqlPlanNode[] | null;
  /** Which secondary pane the results area shows. */
  view: "results" | "plan";
  /** True from run start until the awaited command resolves. */
  running: boolean;
  /** Running query job id once learned from progress (enables cancel). */
  runJobId: number | null;
  runProcessed: number;
  /** The finished run's summary (identity + first window). */
  result: SqlRunSummary | null;
  /** Rows fetched beyond the first window (appended, bounded). */
  extraRows: (string | null)[][];
  loadingMore: boolean;
  /** In-flight direct-export job id (null when idle). */
  exportJobId: number | null;
  exporting: boolean;
  /** True while a file is being approved + registered. */
  addingFile: boolean;
  /** Persisted query history (most recent first) and saved definitions. */
  history: SqlHistoryEntry[];
  saved: SavedQuery[];
  /** Last error, shown inline. */
  error: string | null;
  /** Transient status note (e.g. "Saved to project", "Materializing…"). */
  notice: string | null;
}

const initialSqlWorkspace: SqlWorkspaceState = {
  open: false,
  sql: "",
  params: [],
  documentIds: [],
  files: [],
  database: null,
  schema: null,
  schemaLoading: false,
  limits: {},
  validation: null,
  plan: null,
  view: "results",
  running: false,
  runJobId: null,
  runProcessed: 0,
  result: null,
  extraRows: [],
  loadingMore: false,
  exportJobId: null,
  exporting: false,
  addingFile: false,
  history: [],
  saved: [],
  error: null,
  notice: null,
};

/** F36: approvable file sources (CSV/JSON/Parquet/Arrow). SQLite is added as
 * the separate database source; Excel is not a file-vtab source this cycle. */
const SQL_SOURCE_FILE_FILTERS = [
  { name: "Delimited text", extensions: ["csv", "tsv", "tab", "txt", "psv", "dat"] },
  { name: "JSON", extensions: ["json", "jsonl", "ndjson"] },
  { name: "Columnar", extensions: ["parquet", "arrow", "feather", "ipc", "arrows"] },
  { name: "All files", extensions: ["*"] },
];

/** Build the engine source selection, dropping doc ids whose tab has closed. */
function sqlSelectionOf(tabs: DocumentMeta[], ws: SqlWorkspaceState): SqlSourceSelection {
  const open = new Set(tabs.map((t) => t.id));
  return {
    documents: ws.documentIds.filter((id) => open.has(id)).map((docId) => ({ docId })),
    files: ws.files.map((f) => f.alias),
    database: ws.database,
  };
}

/** Full run/validate/explain request from the current workspace state. */
function sqlRequestOf(tabs: DocumentMeta[], ws: SqlWorkspaceState): SqlRunRequest {
  return {
    sql: ws.sql,
    params: ws.params,
    sources: sqlSelectionOf(tabs, ws),
    limits: ws.limits,
  };
}

/** Restore the empty fields Rust leaves out of project query definitions. */
function savedQueriesOf(queries: Partial<SavedQuery>[] = []): SavedQuery[] {
  return queries.map((query) => ({ id: "", name: "", sql: "", params: [], sources: [], ...query }));
}

const initialFilter: FilterState = {
  open: false,
  spec: {
    type: "group",
    id: "root",
    conjunction: "and",
    nodes: [
      { type: "condition", id: "c0", column: 0, op: "contains", value: "", caseSensitive: false },
    ],
  },
};

interface Store {
  tabs: DocumentMeta[];
  activeId: number | null;
  recent: string[];
  /** Session only, never a copy of discarded edits. */
  closedPaths: string[];
  saving: "active" | "all" | null;
  theme: ThemePref;
  /** Bumped to invalidate the grid's row cache after structural changes. */
  dataVersion: number;
  busy: boolean;
  error: string | null;
  selectionRect: CellRect | null;
  selectedRows: number[];
  selectedCols: number[];
  find: FindState;
  filter: FilterState;
  /** Column widths of the ACTIVE document (saved/restored on tab switch). */
  columnWidths: Record<number, number>;
  /** Pinned leading columns of the ACTIVE document. */
  frozenColumnCount: number;
  /** Last grid scroll position of the ACTIVE document. */
  scrollPosition: { row: number; column: number };
  /** Column focused in the explorer panel (F05), per active document. */
  activeExplorerColumn: number | null;
  /** Export options last used for the ACTIVE document, seeding the dialog. */
  lastExportOptions?: ExportOptions;
  /** F12: the ACTIVE document's column layout (hidden/pinned/order, by ID). */
  columnLayout: ColumnLayout | null;
  /** F12: wrap long cell text in the ACTIVE document's grid. */
  wrapText: boolean;
  /** F12: named view last applied to the ACTIVE document, if any. */
  activeViewId: string | null;
  /** F12: the ACTIVE document's non-destructive sort (physical columns). */
  viewSortKeys: SortKey[];
  /** F12: dismissible missing-column warning from the last view apply. */
  viewWarning: string | null;
  /** F41: the ACTIVE document's record-form position, draft and layout. */
  record: RecordUiState;
  /** Whether the record-form side panel is open (F41). */
  recordFormOpen: boolean;
  /** Open/close the record-form panel (one side panel is shown at a time). */
  setRecordFormOpen: (open: boolean) => void;
  /** Move the form to a visible record; resets the draft (a draft can't move). */
  setRecordRow: (row: number) => void;
  /** Set one field's drafted raw value (seeds the draft revision on first edit). */
  setRecordDraftField: (col: number, value: string, original?: string) => void;
  /** A delayed discard may only clear the exact draft the user confirmed. */
  clearRecordDraft: (docId?: number, expected?: RecordDraft) => void;
  /** Commit a record draft (the changed fields of ONE display row) as one
   * revision-guarded, batched set_cells → one undo op. Clears the draft on
   * success; on a stale revision (the document moved under the draft) discards
   * it and returns "stale" so the caller can surface the same notice. */
  saveRecordDraft: (
    row: number,
    edits: DraftField[],
    expectedRevision: number,
    docId?: number,
  ) => Promise<SaveDraftResult>;
  /** Replace the ACTIVE document's record-form layout (null = automatic). */
  setRecordLayout: (layout: RecordLayout | null) => void;
  /** Scroll the grid to a field's column on the current record's row (F41). */
  jumpToRecordColumn: (col: number) => void;
  /** Persist the F41 auto-save-on-navigate preference with the app settings. */
  setAutoSaveRecordOnNavigate: (enabled: boolean) => Promise<void>;
  /** F12: one-shot auto-fit request consumed by the grid. */
  autoFitRequest: { cols: number[] | "all"; nonce: number } | null;
  /** Saved UI state of every non-active document, keyed by document id. */
  uiStates: Record<number, DocumentUiState>;
  /** Whether the diagnostics side panel is shown. */
  diagnosticsOpen: boolean;
  /** Whether the Changes panel is open (F15). */
  changesOpen: boolean;
  setChangesOpen: (open: boolean) => void;
  /** Diagnostics reports and scan state, keyed by document id. */
  diagnostics: Record<number, DiagnosticsDocState>;
  /** One-shot cell-jump request consumed by the grid. */
  jumpTarget: JumpTarget | null;
  /** "Reopen with settings" dialog state (for the active document). */
  reopen: ReopenState;
  /** On-disk change currently awaiting a decision, if any. */
  externalPrompt: ExternalPrompt | null;
  /** Disk fingerprints the user chose to ignore, keyed by document id. */
  ignoredFingerprints: Record<number, string>;
  /** Whether the quit confirmation (dirty tabs) is showing. */
  quitPromptOpen: boolean;
  /**
   * One-shot scope preselection for the next export-dialog open (F28's
   * "Export non-PII columns" must not default to all columns). Consumed and
   * cleared by the dialog.
   */
  exportPreferredScope: "selectedColumns" | "visibleRows" | null;
  setExportPreferredScope: (scope: "selectedColumns" | "visibleRows" | null) => void;
  /** Running save/export jobs, keyed by job id (status-bar progress). */
  fileJobs: Record<number, FileJobState>;
  /** A lossy save blocked by the encoding-compatibility scan, if any. */
  encodingIssues: EncodingIssuesPrompt | null;
  /** Persisted profiles + preferences (null until loaded). */
  settings: AppSettings | null;
  /** A profile matching the active document, awaiting a decision. */
  profileSuggestion: ProfileSuggestion | null;
  /** Latest profile-validation result, for the profiles dialog. */
  profileValidation: ProfileValidation | null;
  /** Column-explorer panel state (F05). */
  explorer: ExplorerState;
  /** Multi-facet exploration panel state (F39). */
  facets: FacetsUiState;
  /** Duplicate-finder state (F07). */
  dedup: DedupState;
  /** Compare state (F09). */
  compare: CompareState;
  /** Large-file open awaiting a mode choice (F10). */
  openDecision: OpenDecisionState | null;
  /** Running index build / conversion / re-index / extraction job. */
  indexing: IndexingState | null;
  /** Fuzzy clustering state (F24). */
  cluster: ClusterState;
  /** Semantic-type detection state (F26). */
  semantic: SemanticState;
  /** Cross-column validation state (F27). */
  crossval: CrossValState;
  /** Outlier-finder state (F30). */
  outlier: OutlierState;
  /** Conditional-highlighting rules + counts (F42) for the active document. */
  highlight: HighlightUiState;
  /** Bumped whenever the active document's highlight rules change, so the grid
   *  refetches its decoration window. */
  highlightVersion: number;
  /** The ACTIVE document's explicit schema (F31), refreshed on load/edit. */
  schemaInfo: SchemaInfo | null;
  /** A running canonical column-conversion job (F31), if any. */
  schemaConvert: SchemaConvertState | null;
  /** A running cancellable schema-scan job — infer / invalid / preview (F31). */
  schemaScan: SchemaScanState | null;
  /** Physical column the schema dialog should focus on open (F31). */
  schemaDialogColumn: number | null;
  /** The ACTIVE document's data dictionary (F38), refreshed on load/edit.
   * Drives the editor and the Grid header tooltips. */
  dictionaryView: DictionaryView | null;
  /** Physical column the dictionary dialog should focus on open (F38). */
  dictionaryDialogColumn: number | null;
  // ----- row bookmarks, tags & notes (F40) -----------------------------------
  /** The ACTIVE document's annotations, resolved against the current view.
   * Drives the grid gutter indicators and the annotations panel; refreshed on
   * load, structural edits and every annotation mutation. Null until loaded. */
  annotationsView: AnnotationsView | null;
  /** Whether the annotations side panel is open (F40). */
  annotationsPanelOpen: boolean;
  /** Note-editor target: a row note (`columnId` null) or a cell note (F40). */
  annotationNoteTarget: {
    displayRow: number;
    columnId: string | null;
    label: string;
    initialText: string;
  } | null;
  /** Tag-picker target: the display rows to apply tags to (F40). */
  annotationTagTarget: { displayRows: number[] } | null;
  /** The tag whose "copy to column" dialog is open, or null (F40). */
  tagToColumnTag: string | null;
  /** Running derived-document job (F20–F23), if any. */
  derive: DeriveState | null;
  /** Error from the last derive job, for the dialog that started it. */
  deriveError: string | null;
  /** JSON / JSON Lines import flow (F33); non-null while its dialog is open. */
  jsonImport: JsonImportState | null;
  /** Parquet / Arrow inspect+open flow (F32); non-null while its dialog is open. */
  columnarOpen: ColumnarOpenState | null;
  /** Result of the most recent Parquet / Arrow export (F32). */
  columnarExportResult: ColumnarExportState;
  /** Excel `.xlsx` import flow (F34); non-null while the open chooser is open. */
  excelImport: ExcelImportState | null;
  /** Local database browser (F35); non-null while its dialog is open. */
  dbBrowser: DbBrowserState | null;
  /** Sandboxed SQL query workspace (F36); `open` gates its dialog. */
  sqlWorkspace: SqlWorkspaceState;
  /** Database export flow (F35); non-null while its dialog is open. */
  dbExport: DbExportState | null;
  /** Running sampling/partitioning job (F48), if any. */
  sample: SampleState | null;
  /** Error from the last sampling job, for the dialog that started it. */
  sampleError: string | null;
  /** Which tab the sampling dialog opens on (set by the command, F48). */
  samplingInitialMode: "sampling" | "partitioning";
  /** Running (or just finished) batch-recipe job (F25), if any. */
  batch: BatchState | null;
  /** PII scan state (F28). */
  pii: PiiState;
  /** Per-followed-document tail state (F19). */
  followState: Record<
    number,
    { baselineRows: number; newRows: number; paused: boolean; alert: FollowAlertKind | null }
  >;
  /** Start following a file into a new read-only tab. */
  startFollowFile: (path: string) => Promise<void>;
  toggleFollowPause: (docId: number) => Promise<void>;
  stopFollowing: (docId: number) => Promise<void>;
  /** Route a follow-update event (rows appended by the watcher). */
  handleFollowUpdate: (update: FollowUpdate) => void;
  handleFollowAlert: (alert: FollowAlert) => void;

  /** Recoverable sessions found at startup (F16). */
  recoverySessions: RecoverableSession[];
  setRecoverySessions: (sessions: RecoverableSession[]) => void;
  /** Add a freshly recovered document as a tab and focus it (F16). */
  adoptRecoveredDoc: (meta: DocumentMeta) => void;
  /** Persist the recovery-journaling opt-in (F16). */
  setRecoveryEnabled: (enabled: boolean) => Promise<void>;
  /** ZIP entry chooser (F17). */
  archivePick: ArchivePickState | null;
  /** Suspicious-ratio extraction awaiting confirmation (F17). */
  archiveLargeConfirm: ArchiveLargeConfirmState | null;

  /** The one open modal dialog, if any (F11: commands open dialogs). */
  activeModal: ModalName | null;
  /** Whether the command palette is open (F11). */
  paletteOpen: boolean;
  /** Command id the palette should open in argument mode for (F11). */
  paletteArgCommandId: string | null;
  /** Target of the multiline cell editor, in display coordinates (F13). */
  cellEditor: { row: number; col: number } | null;

  // lifecycle / chrome
  init: () => () => void;
  setTheme: (theme: ThemePref) => void;
  setError: (error: string | null) => void;
  setModal: (modal: ModalName | null) => void;
  setPaletteOpen: (open: boolean) => void;
  /** Open the palette directly in argument mode for one command (F11). */
  openPaletteForArg: (commandId: string) => void;
  /** Open/close the multiline cell editor (F13). */
  openCellEditor: (row: number, col: number) => void;
  closeCellEditor: () => void;
  /**
   * Persist a shortcut override for a command (F11): a binding string
   * rebinds, `null` unbinds, `undefined` resets to the default.
   */
  setShortcutOverride: (commandId: string, binding: string | null | undefined) => Promise<void>;
  setActive: (id: number) => void;
  setSelection: (rect: CellRect | null, rows: number[], cols: number[]) => void;
  setFrozenCols: (count: number) => void;
  setColumnWidth: (col: number, width: number) => void;
  setColumnWidthsBulk: (widths: Record<number, number>) => void;
  resetColumnWidths: () => void;
  setScrollPosition: (row: number, column: number) => void;
  /** Invalidate the grid's row cache (e.g. after an out-of-grid cell save). */
  invalidateGrid: () => void;

  // named views & column layout (F12)
  /** Hide/unhide one physical column (at least one column stays visible). */
  setColumnHidden: (physicalCol: number, hidden: boolean) => void;
  unhideAllColumns: () => void;
  /** Pin/unpin one physical column (pinned columns display first, frozen). */
  pinColumn: (physicalCol: number, pin: boolean) => void;
  /** Move a DISPLAY column to a new display position (from the grid drag). */
  reorderColumns: (fromDisplay: number, toDisplay: number) => void;
  setWrapText: (wrap: boolean) => void;
  /** Apply (or clear, with empty keys) the non-destructive view sort. */
  applyViewSort: (keys: SortKey[]) => Promise<void>;
  /** Ask the grid to auto-fit the given physical columns (or all visible). */
  requestAutoFit: (cols: number[] | "all") => void;
  clearAutoFitRequest: () => void;
  /** Apply a named view to the active document (never dirties it). */
  applyNamedView: (view: NamedView) => Promise<void>;
  /** Snapshot the current state as a new named view and persist it. */
  saveCurrentViewAs: (name: string) => Promise<void>;
  /** Overwrite an existing view with the current state. */
  replaceNamedView: (viewId: string) => Promise<void>;
  renameNamedView: (viewId: string, name: string) => Promise<void>;
  duplicateNamedView: (viewId: string) => Promise<void>;
  deleteNamedView: (viewId: string) => Promise<void>;
  /** Reset filter, view sort, layout, widths and wrap — never touches data. */
  resetView: () => Promise<void>;
  dismissViewWarning: () => void;
  /** The saved views (and owning profile) matching the active document. */
  viewsForActive: () => { profile: FileProfile | null; views: NamedView[] };
  /**
   * The current selection rectangle in PHYSICAL columns, or null when the
   * display selection maps to more than one physical run (reordered columns)
   * — range-shaped operations (range export) are unavailable then.
   */
  selectionPhysicalRect: () => CellRect | null;
  /** One DISPLAY column translated to its physical column. */
  displayColToPhysical: (col: number) => number;
  /**
   * The selection rectangle's columns as PHYSICAL indices in DISPLAY order
   * (what the user sees left-to-right), or null without a rectangle.
   */
  selectionRectPhysicalCols: () => number[] | null;

  // documents
  openDialog: () => Promise<void>;
  reopenClosed: () => Promise<void>;
  clearRecent: () => void;
  /** File picker filtered to JSON / JSON Lines, routed through the open flow. */
  openJsonDialog: () => Promise<void>;
  /** File picker filtered to Parquet / Arrow, routed through the open flow (F32). */
  openColumnarDialog: () => Promise<void>;
  openPath: (path: string) => Promise<void>;
  newDoc: () => Promise<void>;
  closeTab: (id: number) => Promise<void>;
  setHeaderMode: (hasHeader: boolean) => Promise<void>;
  /** Apply a completed mutation to its source tab. True if that tab is still current. */
  applyDocumentUpdate: (source: DocumentMeta, updated: DocumentMeta) => boolean;

  // indexed read-only mode (F10)
  /** "Open editable" in the open-mode dialog: load fully despite the estimate. */
  confirmOpenEditable: () => Promise<void>;
  /** "Open read-only" in the open-mode dialog: start the indexing job. */
  confirmOpenIndexed: () => Promise<void>;
  dismissOpenDecision: () => void;
  /** Materialise the active indexed document into an editable one. */
  convertActiveToEditable: (force: boolean) => Promise<void>;
  cancelIndexing: () => Promise<void>;

  // fuzzy clustering (F24)
  startClusterScan: (spec: ClusterSpec) => Promise<void>;
  cancelClusterScan: () => Promise<void>;
  clearClusterReport: () => void;
  /** Apply accepted mappings as one undo step; true on success. */
  applyClusters: (
    column: number,
    mapping: [string, string][],
    scope: ExportScope,
    expectedRevision: number,
  ) => Promise<boolean>;

  // semantic data types (F26)
  startSemanticScan: () => Promise<void>;
  cancelSemanticScan: () => Promise<void>;
  clearSemanticReport: () => void;
  /** Re-adopt the backend-cached report (used when the dialog opens). */
  loadCachedSemanticReport: () => Promise<void>;
  /** Filter to rows (in)valid for a type; blanks match neither. */
  applySemanticFilter: (
    column: number,
    semantic: SemanticType,
    keepValid: boolean,
    expectedRevision: number,
  ) => Promise<boolean>;
  /** Apply a previewed semantic quick action as one undo step. */
  applySemanticAction: (
    column: number,
    semantic: SemanticType,
    action: SemanticAction,
    expectedRevision: number,
  ) => Promise<boolean>;

  // cross-column validation (F27)
  startCrossvalScan: (rules: CrossRule[]) => Promise<void>;
  cancelCrossvalScan: () => Promise<void>;
  clearCrossvalReport: () => void;
  /** Re-adopt the backend-cached report (used when the dialog opens). */
  loadCachedCrossvalReport: () => Promise<void>;
  /** Filter to rows violating one rule (index) or any rule (null). */
  applyCrossvalFilter: (rule: number | null) => Promise<boolean>;

  // derived documents (F20–F23)
  /** Track a started derive job so completion adds the new tab. */
  trackDerive: (jobId: number, docId: number, kind: DeriveState["kind"]) => void;
  cancelDerive: () => Promise<void>;

  // sampling & partitioning (F48)
  /** Track a started sample job so completion opens the new documents. */
  trackSample: (jobId: number, docIds: number[], destination: SampleState["destination"]) => void;
  cancelSample: () => Promise<void>;
  clearSampleError: () => void;
  /** Open the sampling dialog on the sampling or partitioning tab (F48). */
  openSamplingDialog: (mode: "sampling" | "partitioning") => void;

  // batch recipes (F25)
  /** Track a started batch job; the report lands on completion. */
  trackBatch: (jobId: number) => void;
  cancelBatch: () => Promise<void>;
  clearBatch: () => void;

  // PII (F28)
  startPiiScan: (spec: PiiSpec) => Promise<void>;
  cancelPiiScan: () => Promise<void>;
  clearPiiReport: () => void;
  /** Re-adopt the backend-cached report (used when the dialog opens). */
  loadCachedPiiReport: () => Promise<void>;

  // outlier finder (F30)
  startOutlierScan: (spec: OutlierSpec) => Promise<void>;
  cancelOutlierScan: () => Promise<void>;
  clearOutlierReport: () => void;
  /** Re-adopt the backend-cached report (used when the dialog opens). */
  loadCachedOutlierReport: () => Promise<void>;
  /** Filter to the rows holding flagged values. */
  applyOutlierFilter: () => Promise<boolean>;

  // conditional highlighting (F42)
  /** Fetch the active document's rules (+ counts) into the store. */
  loadHighlightRules: () => Promise<void>;
  /** Recompute the per-rule live match counts for the active document. */
  loadHighlightCounts: () => Promise<void>;
  /** Insert or replace one rule (backend-validated); never dirties the doc. */
  upsertHighlightRule: (rule: HighlightRule) => Promise<void>;
  /** Remove one rule by id. */
  deleteHighlightRule: (ruleId: string) => Promise<void>;
  /** Replace the whole active rule set (e.g. reorder / bulk edit). */
  setHighlightRules: (rules: HighlightRule[]) => Promise<void>;
  /** Remove every rule from the active document. */
  clearHighlightRules: () => Promise<void>;
  /** Export a highlight match report (JSON or CSV) over a scope. */
  exportHighlightReport: (format: HighlightReportFormat, scope: ExportScope) => Promise<void>;

  // explicit schemas & typed columns (F31)
  /** Open the schema editor, optionally focused on one physical column. */
  openSchemaDialog: (col?: number) => void;
  /** Fetch the active document's schema into the store (badges, formatting). */
  loadSchema: () => Promise<void>;
  /** Assign or replace one column's schema (never dirties the document). */
  setColumnSchema: (schema: ColumnSchema) => Promise<boolean>;
  /** Drop one column's schema entry (back to implicit text). */
  removeColumnSchema: (columnId: string) => Promise<void>;
  /** Infer a schema from the data (cancellable job) and apply every entry. */
  inferAndApplySchema: () => Promise<boolean>;
  /** Import a versioned schema JSON file (REPLACES the schema); prompts. */
  importSchemaFromFile: () => Promise<string | null>;
  /** Export the schema to a versioned JSON file; prompts for a path. */
  exportSchemaToFile: () => Promise<void>;
  /** Scan a column's invalid values as a cancellable job; null on cancel/error. */
  runSchemaInvalidSamples: (
    columnId: string,
    maxSamples: number,
  ) => Promise<InvalidSampleReport | null>;
  /** Compute a conversion preview as a cancellable job; null on cancel/error. */
  runSchemaConvertPreview: (columnId: string, maxSamples: number) => Promise<ConvertPreview | null>;
  /** Cancel the in-flight schema scan (infer / invalid / preview), if any. */
  cancelSchemaScan: () => Promise<void>;
  /** Apply a previewed canonical conversion as ONE undo step (job). Guarded
   * against both the preview's data revision and its schema revision. */
  applyColumnConversion: (
    columnId: string,
    expectedRevision: number,
    expectedSchemaRevision: number,
  ) => Promise<boolean>;
  cancelColumnConversion: () => Promise<void>;

  // data dictionary (F38)
  /** Open the dictionary editor, optionally focused on one physical column. */
  openDictionaryDialog: (col?: number) => void;
  /** Fetch the active document's dictionary into the store (editor + tooltips). */
  loadDictionary: () => Promise<void>;
  /** Insert or replace one column's documentation (metadata: never dirties). */
  setDictionaryField: (field: DictionaryField) => Promise<boolean>;
  /** Drop one column's documentation entry (clear a column, or an orphan). */
  removeDictionaryField: (columnId: string) => Promise<boolean>;
  /** Discard every orphaned entry (documentation whose column is gone). */
  discardDictionaryOrphans: () => Promise<boolean>;
  /** Export the dictionary as JSON / Markdown / CSV; prompts for a path. */
  exportDictionaryToFile: (format: DictionaryFormat) => Promise<void>;
  /** Prompt for a CEESVEE dictionary JSON file to import; null if cancelled. */
  pickDictionaryImportFile: () => Promise<string | null>;
  /** Plan an import merge for a chosen file; null on error. Read-only. */
  previewDictionaryImport: (path: string, matchBy: MergeMatchBy) => Promise<MergePlan | null>;
  /**
   * Apply an import merge under an explicit resolution; null on error.
   * `expectedDictionaryRevision` MUST be the revision the plan was computed
   * against (`MergePlan.dictionaryRevision`), NOT the store's current view — the
   * backend rejects the apply if the dictionary moved since the plan was taken.
   */
  applyDictionaryImport: (
    path: string,
    matchBy: MergeMatchBy,
    resolution: MergeResolution,
    expectedDictionaryRevision: number,
  ) => Promise<DictionaryImportOutcome | null>;

  // row bookmarks, tags & notes (F40)
  /** Fetch the active document's annotations into the store (grid + panel).
   * Reads the doc_id-keyed registry, re-resolving against the current view. */
  loadAnnotations: () => Promise<void>;
  /** Load the active document's annotations from its `.ceesvee-notes.json`
   * sidecar, replacing any current store. Called once when a file opens. */
  hydrateAnnotationsFromSidecar: (docId: number, sourcePath: string | null) => Promise<void>;
  /** Open / close the annotations side panel (mutually exclusive with the
   * other right-rail panels). */
  setAnnotationsPanelOpen: (open: boolean) => void;
  /** Apply a star/flag/tag patch to a set of DISPLAY rows (threads the
   * annotations revision across the batch). Returns false on error. */
  applyRowMarks: (displayRows: number[], patch: RowMarkPatch) => Promise<boolean>;
  /** Set (or clear, with `text = null`) the ROW note on a display row. */
  setRowNote: (displayRow: number, text: string | null) => Promise<boolean>;
  /** Set (or clear, with `text = null`) a CELL note on a display row + column. */
  setCellNote: (displayRow: number, columnId: string, text: string | null) => Promise<boolean>;
  /** Define or update a tag in the per-document namespace. */
  defineAnnotationTag: (tag: TagDef) => Promise<boolean>;
  /** Remove a tag from the namespace and from every row that carries it. */
  removeAnnotationTag: (name: string) => Promise<boolean>;
  /** Delete one whole annotation entry by its stable handle. */
  removeAnnotation: (handle: number) => Promise<boolean>;
  /** Discard every orphaned annotation (no matching row in the document). */
  discardAnnotationOrphans: () => Promise<boolean>;
  /** Set (or clear, with `null`) the default author label for new notes. */
  setAnnotationAuthor: (author: string | null) => Promise<boolean>;
  /** Set (or clear, with `null`) the key columns anchoring new annotations. */
  setAnnotationKeySpec: (keySpec: KeySpec | null) => Promise<boolean>;
  /** Filter the grid to the rows matching an annotation-state predicate. */
  applyAnnotationFilter: (predicate: AnnotationPredicate) => Promise<void>;
  /** Preview copying a tag into a column (read-only); null on error. */
  previewTagToColumn: (tag: string) => Promise<TagToColumnPreview | null>;
  /** Copy a tag into a real column as one undoable op; false on error. */
  applyTagToColumn: (preview: TagToColumnPreview, target: TagToColumnTarget) => Promise<boolean>;
  /** Export the annotations as JSON / CSV; prompts for a path. */
  exportAnnotationsToFile: (format: AnnotationExportFormat) => Promise<void>;
  /** Note-editor dialog: open on a row note, a cell note, or close. The
   * `initialText` prefills the editor with any existing note. */
  openRowNoteEditor: (displayRow: number, label: string, initialText?: string) => void;
  openCellNoteEditor: (
    displayRow: number,
    columnId: string,
    label: string,
    initialText?: string,
  ) => void;
  closeNoteEditor: () => void;
  /** Tag-picker dialog: open for a set of display rows, or close. */
  openTagPicker: (displayRows: number[]) => void;
  closeTagPicker: () => void;
  /** Tag-to-column dialog: open for a tag, or close. */
  openTagToColumn: (tag: string) => void;
  closeTagToColumn: () => void;

  // compressed files (F17)
  /** Start extracting an archive (gzip member or chosen ZIP entry). */
  startArchiveExtract: (path: string, entry: string | null, allowLarge: boolean) => Promise<void>;
  pickArchiveEntry: (entry: string) => Promise<void>;
  dismissArchivePick: () => void;
  confirmArchiveLarge: () => Promise<void>;
  dismissArchiveLarge: () => void;

  // reopen with settings (F02)
  openReopenDialog: (initial?: OpenOptions) => void;
  closeReopenDialog: () => void;
  setReopenOptions: (patch: OpenOptions) => void;
  refreshReopenPreview: () => Promise<void>;
  /** Apply the previewed settings; saves first unless `discard`. */
  confirmReopen: (discard: boolean) => Promise<void>;

  // external changes (F02)
  checkExternalChanges: () => Promise<void>;
  resolveExternalPrompt: (action: "reload" | "ignore" | "saveAs" | "openDisk") => Promise<void>;

  // quit flow (F02)
  setQuitPromptOpen: (open: boolean) => void;
  confirmQuit: (mode: "save" | "discard") => Promise<void>;

  // project workspaces (F37)
  /** The open project's header (name/path/version), or null. */
  project: ProjectMeta | null;
  /** UI snapshot captured at the last save/open, for dirty derivation. */
  projectBaseline: ProjectSnapshot | null;
  /**
   * Whether project-backed annotations changed since the last project save/open.
   * Annotations are not part of the {@link ProjectSnapshot} (they live in the
   * backend registry and are captured into the project's `annotations` section
   * on save), so an annotation edit is tracked with this explicit flag to keep
   * `isProjectDirty()` honest — otherwise adding a note in a project would leave
   * the project falsely clean and quit/discard would drop it.
   */
  projectAnnotationsDirty: boolean;
  /** The open-dialog preview awaiting per-source resolutions, if any. */
  projectOpen: ProjectOpenPreview | null;
  /** Per-source choices in the open dialog, by source id. */
  projectOpenChoices: Record<string, SourceChoice>;
  /** An open being driven source-by-source; non-null while sources are opening. */
  projectOpenPending: ProjectOpenPending | null;
  /** Sources whose saved views were gated on the last open (warn, never break). */
  projectWarnings: GatingWarning[];
  /** Whether the unsaved-project close confirmation is showing. */
  projectClosePromptOpen: boolean;
  /** Whether the open project has drifted from its last-saved snapshot. */
  isProjectDirty: () => boolean;
  /** Create a new project (optionally from a template file), replacing any open one. */
  projectNew: (templatePath?: string) => Promise<void>;
  /** Pick a template file, then create a new project from it. */
  projectNewFromTemplate: () => Promise<void>;
  /** Pick a `.ceesveeproj` and load its per-source open preview into the dialog. */
  projectPickAndOpen: () => Promise<void>;
  /** Set one source's choice in the open dialog. */
  setProjectChoice: (sourceId: string, choice: SourceChoice) => void;
  /** Open a file picker to relink one missing/changed source. */
  projectLocateSource: (sourceId: string) => Promise<void>;
  /** Cancel the whole open (leaves any current project untouched). */
  cancelProjectOpen: () => void;
  /** Apply the open with the current per-source choices. */
  applyProjectOpen: () => Promise<void>;
  /**
   * Drive the queued project open forward: open the next source, or finalize
   * once none are deferred. Idempotent and re-entrancy-safe — the deferred-open
   * completion/cancellation paths call it whenever a source settles (@internal).
   */
  advanceProjectOpen: () => void;
  /** Open every present source and leave missing/moved ones out. */
  projectOpenAvailableOnly: () => Promise<void>;
  /** Capture live sections and save the project (prompting for a path if new). */
  projectSave: (saveAs?: boolean) => Promise<boolean>;
  /** Export the open project as a reusable template (config only, no sources). */
  projectSaveTemplate: () => Promise<void>;
  /** Close the project, guarding unsaved changes. */
  requestCloseProject: () => void;
  /** Close the project immediately (documents stay open). */
  closeProjectNow: () => Promise<void>;
  /** Dismiss the project-warnings banner. */
  dismissProjectWarnings: () => void;

  // save / export pipeline (F03/F04)
  /** Resolve a blocked lossy save: retry with another encoding, or cancel. */
  resolveEncodingIssues: (retryEncoding: string | null) => Promise<void>;
  cancelFileJob: (jobId: number) => Promise<void>;
  /** Scoped/split export of the active document (F04). Prompts for a path. */
  exportScoped: (
    options: ExportOptions,
    scope: ExportScope,
    split: SplitOptions,
    writeManifest: boolean,
  ) => Promise<void>;

  // JSON / JSON Lines interoperability (F33)
  /** Open the JSON import dialog for a file and run the first preview scan. */
  openJsonImport: (path: string) => Promise<void>;
  /** (Re)run the preview scan under the given options (supersedes any in-flight). */
  runJsonScan: (options: JsonImportOptions) => Promise<void>;
  /** Cancel the running preview scan, if any. */
  cancelJsonScan: () => Promise<void>;
  /** Import the file into a NEW document (reuses the shared derive slot). */
  applyJsonImport: (options: JsonImportOptions) => Promise<void>;
  /** Close the JSON import dialog, cancelling any in-flight scan. */
  dismissJsonImport: () => void;
  /** Prompt for a path and export the active document as JSON (F33). */
  exportJson: (options: JsonExportOptions, scope: ExportScope) => Promise<void>;

  // Parquet / Arrow interop (F32)
  /** Inspect a columnar file and open the inspect dialog. */
  openColumnarInspect: (path: string) => Promise<void>;
  /** Restore a columnar source non-interactively (F37): reopen it directly as
   * an indexed read-only document, awaiting the open job, WITHOUT the inspect
   * dialog. Used by project open so a Parquet / Arrow tab is actually created. */
  openColumnarRestore: (path: string) => Promise<void>;
  /** Close the inspect dialog. */
  dismissColumnarInspect: () => void;
  /** Open the inspected file as an indexed READ-ONLY document. */
  columnarOpenIndexed: (options: ColumnarOpenOptions) => Promise<void>;
  /** Open the inspected file fully editable in memory (`force` past the
   * memory guard after an explicit user decision). */
  columnarOpenEditable: (options: ColumnarOpenOptions, force: boolean) => Promise<void>;
  /** Prompt for a path and export the active document to Parquet / Arrow (F32). */
  runColumnarExport: (options: ColumnarExportOptions, scope: ExportScope) => Promise<void>;
  /** Reset the columnar export result (dialog closed / reopened). */
  clearColumnarExport: () => void;

  // Excel .xlsx interoperability (F34)
  /** Prompt for an `.xlsx` file and route it into the open chooser. */
  openExcelDialog: () => Promise<void>;
  /** Open the Excel chooser for a file and run the workbook inspection. */
  openExcelImport: (path: string) => Promise<void>;
  /** (Re)run the import preview for a chosen source/options (supersedes any in-flight). */
  runExcelPreview: (options: ExcelImportOptions) => Promise<void>;
  /** Cancel the running import preview, if any. */
  cancelExcelPreview: () => Promise<void>;
  /** Import the chosen source into a NEW document (reuses the shared derive slot). */
  applyExcelImport: (options: ExcelImportOptions) => Promise<void>;
  /** Close the Excel chooser, cancelling any in-flight inspection/preview. */
  dismissExcelImport: () => void;
  /** Prompt for a path and export the given sheet set to an `.xlsx` workbook (F34). */
  exportExcel: (
    sheets: ExcelSheetExport[],
    options: ExcelExportOptions,
    suggestedName: string,
  ) => Promise<void>;

  // local database browser (F35)
  /** Prompt for a SQLite file and open the database browser dialog. */
  openDatabaseDialog: () => Promise<void>;
  /** Open the database browser for a specific SQLite file path. */
  openDatabasePath: (path: string) => Promise<void>;
  /** Close the browser (releases its pinned read-only session). */
  closeDatabaseDialog: () => Promise<void>;
  /** Show the preview pane for one table/view. */
  selectDbObject: (object: string) => Promise<void>;
  /** Probe whether rows/schema changed outside CEESVEE since the baseline. */
  probeDbRefresh: () => Promise<void>;
  /** Re-read the schema (accepting a refresh) and rebase the baseline. */
  reloadDbSchema: () => Promise<void>;
  /** Open a table/view as an indexed READ-ONLY document (background job). */
  openDbTable: (object: string) => Promise<void>;
  /** Import a table/view into an editable document (`force` overrides the
   * memory bound). */
  importDbTable: (object: string, force: boolean) => Promise<void>;
  /** Dismiss the memory-bound "import anyway" prompt. */
  dismissDbForceImport: () => void;

  // sandboxed SQL query workspace (F36)
  /** Open the workspace dialog (refreshes files, history, saved queries and
   * the schema). Preserves the editor's SQL/params across open/close. */
  openSqlWorkspace: () => Promise<void>;
  /** Close the dialog (cancels an in-flight run/export); keeps editor state. */
  closeSqlWorkspace: () => void;
  /** Replace the editor text and reconcile the typed parameter list. */
  sqlSetText: (sql: string) => void;
  /** Patch one named parameter (type and/or value). */
  sqlSetParam: (name: string, patch: Partial<SqlParam>) => void;
  /** Patch the per-run limits (row / byte / time). */
  sqlSetLimits: (patch: Partial<SqlLimits>) => void;
  /** Switch the results pane between the grid and the plan tree. */
  sqlSetView: (view: "results" | "plan") => void;
  /** Toggle whether an open document is included as a source. */
  sqlToggleDocument: (docId: number) => void;
  /** Pick + approve a SQLite database as the (single) database source. */
  sqlChooseDatabase: () => Promise<void>;
  /** Drop the database source (approval persists in the registry). */
  sqlClearDatabase: () => void;
  /** Pick + approve a CSV/JSON/Parquet/Arrow file and register it as a table. */
  sqlAddFile: () => Promise<void>;
  /** Unregister a file table and revoke its approval. */
  sqlRemoveFile: (alias: string) => Promise<void>;
  /** Refresh the bounded schema/autocomplete payload for the selection. */
  sqlRefreshSchema: () => Promise<void>;
  /** Prepare-only dry run: errors + output columns + parameters. */
  sqlValidate: () => Promise<void>;
  /** Build the EXPLAIN QUERY PLAN tree. */
  sqlExplain: () => Promise<void>;
  /** Run the statement (cancellable); stores the result and first window. */
  sqlRun: () => Promise<void>;
  /** Cancel the running query, if its job id is known yet. */
  sqlCancelRun: () => Promise<void>;
  /** Fetch the next bounded window of the current result. */
  sqlLoadMore: () => Promise<void>;
  /** Materialize the current result as a new derived document. */
  sqlMaterialize: (forceIndexed: boolean) => Promise<void>;
  /** Export the current result directly to a delimited file. */
  sqlExport: () => Promise<void>;
  /** Reload the editor from a history entry (never auto-runs). */
  sqlLoadFromHistory: (entry: SqlHistoryEntry) => void;
  /** Clear the persisted query history. */
  sqlClearHistory: () => Promise<void>;
  /** Save the current SQL + params + sources into the project's queries section. */
  sqlSaveCurrent: (name: string) => Promise<void>;
  /** Load a saved query definition into the editor (never auto-runs). */
  sqlLoadSavedQuery: (query: SavedQuery) => void;
  /** Delete a saved query definition from the project. */
  sqlDeleteSaved: (id: string) => Promise<void>;

  // database export (F35)
  /** Open the export dialog for the active editable document. */
  openDbExport: () => Promise<void>;
  /** Close the export dialog (cancels an in-flight write). */
  closeDbExport: () => void;
  /** Merge a patch into the export form and re-run the preview (debounced). */
  patchDbExportForm: (patch: Partial<ExportForm>) => void;
  /** Pick the target database file (`create` = a new file via save dialog). */
  chooseDbExportTarget: (create: boolean) => Promise<void>;
  /** Recompute the export preview now (used internally after form/target edits). */
  previewDbExport: () => Promise<void>;
  /** Start the export as a cancellable job. */
  runDbExport: () => Promise<void>;
  /** Cancel the running export job, if any. */
  cancelDbExport: () => Promise<void>;

  // data-cleaning transforms (F06)
  /**
   * Apply a previewed transform (one undo step). Returns whether it was
   * committed; re-applies the active filter afterwards.
   */
  applyTransformSpec: (
    spec: TransformSpec,
    scope: ExportScope,
    policy: TransformErrorPolicy,
    expectedRevision: number,
  ) => Promise<boolean>;

  // compare (F09)
  runCompare: (rightDocId: number, spec: CompareSpec) => Promise<void>;
  cancelCompare: () => Promise<void>;
  clearCompare: () => void;
  /** Export added/removed/changed rows or the JSON report (prompts for path). */
  exportCompare: (which: import("../types").DiffStatus | "report") => Promise<void>;
  /** Activate a document and jump the grid to a row. */
  jumpToDocCell: (docId: number, row: number) => Promise<void>;

  // duplicate finder (F07)
  startDuplicateScan: (spec: DedupSpec, scope: ExportScope) => Promise<void>;
  cancelDuplicateScan: () => Promise<void>;
  clearDuplicateReport: () => void;
  filterToDuplicates: (spec: DedupSpec, scope: ExportScope) => Promise<boolean>;
  /** Remove duplicates (one undo step). Returns whether it was committed. */
  applyDedup: (
    spec: DedupSpec,
    scope: ExportScope,
    keep: DuplicateKeepStrategy,
    expectedRevision: number,
  ) => Promise<boolean>;

  // column explorer (F05)
  setExplorerOpen: (open: boolean) => void;
  setExplorerColumn: (column: number) => void;
  setExplorerScope: (scope: ProfileScope) => void;
  /** Fetch (cached) or compute the profile for the current column/scope. */
  refreshExplorerProfile: () => Promise<void>;
  cancelExplorerProfile: () => Promise<void>;
  /** Filter actions from a selected value ("only" | "exclude" | "and"). */
  applyValueFilter: (value: string, mode: "only" | "exclude" | "and") => Promise<void>;
  applyRangeFilter: (min: string | null, max: string | null) => Promise<void>;

  // multi-facet exploration (F39)
  setFacetsOpen: (open: boolean) => void;
  /** Replace the whole facet configuration (e.g. restoring a saved view). */
  setFacetConfig: (config: FacetConfig) => void;
  /** Add a facet panel for a column (or a status facet). */
  addFacet: (kind: FacetKind, columnId?: string | null, semantic?: SemanticType | null) => void;
  removeFacet: (id: string) => void;
  /** Mutate one facet's spec (pin / collapse / width / search / top-n / bins). */
  patchFacet: (id: string, patch: Partial<FacetSpec>) => void;
  /** Toggle one categorical value inside a facet's OR set. */
  toggleFacetValue: (id: string, key: string) => void;
  setFacetMode: (id: string, mode: FacetMode) => void;
  toggleFacetMode: (id: string) => void;
  setFacetRange: (id: string, min: string | null, max: string | null) => void;
  clearFacet: (id: string) => void;
  /** Clear every facet's selection (keeps the panels). */
  clearAllFacets: () => void;
  reorderFacet: (from: number, to: number) => void;
  /** Recompute counts + drive the grid row view from the current selection. */
  syncFacets: () => Promise<void>;
  /** Copy a facet's values+counts to the clipboard (TSV). */
  copyFacet: (id: string) => Promise<void>;
  /** Convert the active facets to a filter and open the FilterDialog on it. */
  convertFacetsToFilter: () => Promise<void>;

  // file profiles (F08)
  saveProfiles: (profiles: FileProfile[]) => Promise<void>;
  /** Apply a profile via the previewed reopen flow (safe for dirty docs). */
  applyProfile: (profile: FileProfile) => void;
  dismissProfileSuggestion: () => void;
  runProfileValidation: (profile: FileProfile) => Promise<void>;
  clearProfileValidation: () => void;

  // editing
  setCell: (row: number, col: number, value: string) => Promise<boolean>;
  trackEdit: <T>(docId: number, operation: Promise<T>) => Promise<T>;
  pendingCellEdits: (docId?: number) => Promise<boolean> | undefined;
  pasteBlock: (row: number, col: number, block: string[][] | string) => Promise<void>;
  insertRows: (at: number, count: number) => Promise<void>;
  deleteRows: (indices: number[]) => Promise<void>;
  moveRow: (from: number, to: number) => Promise<void>;
  insertColumn: (at: number, name: string) => Promise<void>;
  deleteColumns: (indices: number[]) => Promise<void>;
  renameColumn: (col: number, name: string) => Promise<void>;
  sortBy: (keys: SortKey[]) => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  saveActive: (saveAs: boolean, exportOptions?: Partial<ExportOptions>) => Promise<void>;
  saveAllTabs: () => Promise<boolean>;

  // find / replace
  setFindOpen: (open: boolean) => void;
  updateFind: (patch: Partial<FindState>) => void;
  runFind: (after?: FindMatch) => Promise<void>;
  gotoMatch: (delta: number) => void;
  replaceCurrent: () => Promise<void>;
  replaceAllMatches: () => Promise<void>;

  // filter
  setFilterOpen: (open: boolean) => void;
  updateFilterSpec: (spec: FilterGroup) => void;
  applyFilter: (spec: FilterGroup) => Promise<void>;
  clearFilter: () => Promise<void>;

  // diagnostics
  setDiagnosticsOpen: (open: boolean) => void;
  runDiagnosticsScan: () => Promise<void>;
  cancelDiagnosticsScan: () => Promise<void>;
  applyIssueFilter: (issueId: string) => Promise<void>;
  jumpToCell: (row: number, col: number) => Promise<void>;

  // background-job events (wired to the Tauri event listeners in App)
  handleJobProgress: (progress: JobProgress) => void;
  handleJobFinished: (finished: JobFinished) => Promise<void>;
}

// Only the active tab's live form is authoritative. Its stored UI snapshot
// may still contain a draft that has since been saved or discarded.
function recordForTab(s: Store, id: number) {
  return s.activeId === id ? s.record : s.uiStates[id]?.record;
}

export function hasUnsavedChanges(s: Store, tab: DocumentMeta): boolean {
  return tab.dirty || recordForTab(s, tab.id)?.draftRevision != null;
}

function sameSearchSource(s: Store, source: SearchSource) {
  return (
    s.tabs.find((tab) => tab.id === s.activeId)?.revision === source.revision &&
    (!s.find.inSelection || (s.selectionRect === source.rect && s.columnLayout === source.layout))
  );
}

export function currentFindMatches(s: Store) {
  return s.find.resultFor && sameSearchSource(s, s.find.resultFor) ? s.find.matches : null;
}

export function useUnsavedTabs() {
  return useStore(useShallow((s) => s.tabs.filter((tab) => hasUnsavedChanges(s, tab))));
}

export function hasOpenEditor(s: Store): boolean {
  return !!(
    s.cellEditor ||
    s.annotationNoteTarget ||
    (typeof document !== "undefined" && document.querySelector("#portal textarea"))
  );
}

function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const paths: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(paths)) return [];
    return paths
      .filter((path): path is string => typeof path === "string" && path.length > 0)
      .slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

function loadTheme(): ThemePref {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    // A webview without storage can still follow the system theme.
    return "system";
  }
}

function applyThemeClass(theme: ThemePref) {
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const dark = theme === "dark" || (theme === "system" && prefersDark);
  document.documentElement.classList.toggle("dark", dark);
}

export const useStore = create<Store>((set, get) => {
  // ----- internal helpers -------------------------------------------------
  const savingDrafts = new Set<number>();
  const searches = new Map<number, Promise<FindMatches>>();
  const cellEdits = new Map<Promise<boolean>, number>();
  let quitAttempt = 0;

  const activeMeta = (): DocumentMeta | null => {
    const { tabs, activeId } = get();
    return tabs.find((t) => t.id === activeId) ?? null;
  };

  const defaultUiState = (): DocumentUiState => ({
    find: initialFind,
    filter: initialFilter,
    columnWidths: {},
    frozenColumnCount: 0,
    selection: null,
    selectedRows: [],
    selectedColumns: [],
    scrollPosition: { row: 0, column: 0 },
    activeExplorerColumn: null,
    lastExportOptions: undefined,
    columnLayout: null,
    wrapText: false,
    activeViewId: null,
    viewSortKeys: [],
    viewWarning: null,
    record: initialRecordUi(),
  });

  /**
   * The state patch for making `id` the active document (F08): snapshot the
   * current document's UI state, then restore the target's (or defaults).
   * Nothing document-specific survives the switch outside its snapshot.
   */
  const switchPatch = (s: Store, id: number | null): Partial<Store> => {
    // Flush a scroll update still sitting in the debounce window: it belongs
    // to the OUTGOING document, so snapshot it there rather than letting the
    // timer fire later and pollute the incoming tab's live state.
    if (scrollTimer !== null) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    const flushedScroll = pendingScroll ?? s.scrollPosition;
    pendingScroll = null;

    const uiStates = { ...s.uiStates };
    if (s.activeId != null && s.tabs.some((t) => t.id === s.activeId)) {
      uiStates[s.activeId] = {
        find: { ...s.find, reveal: undefined },
        filter: s.filter,
        columnWidths: s.columnWidths,
        frozenColumnCount: s.frozenColumnCount,
        selection: s.selectionRect,
        selectedRows: s.selectedRows,
        selectedColumns: s.selectedCols,
        scrollPosition: flushedScroll,
        activeExplorerColumn: s.activeExplorerColumn,
        lastExportOptions: s.lastExportOptions,
        columnLayout: s.columnLayout,
        wrapText: s.wrapText,
        activeViewId: s.activeViewId,
        viewSortKeys: s.viewSortKeys,
        viewWarning: s.viewWarning,
        record: s.record,
      };
    }
    const next = (id != null ? uiStates[id] : undefined) ?? defaultUiState();
    return {
      uiStates,
      activeId: id,
      find: next.find,
      filter: next.filter,
      columnWidths: next.columnWidths,
      frozenColumnCount: next.frozenColumnCount,
      selectionRect: next.selection,
      selectedRows: next.selectedRows,
      selectedCols: next.selectedColumns,
      scrollPosition: next.scrollPosition,
      activeExplorerColumn: next.activeExplorerColumn,
      lastExportOptions: next.lastExportOptions,
      columnLayout: next.columnLayout,
      wrapText: next.wrapText,
      activeViewId: next.activeViewId,
      viewSortKeys: next.viewSortKeys,
      viewWarning: next.viewWarning,
      record: next.record,
      cellEditor: null,
      autoFitRequest: null,
      jumpTarget: null,
      reopen: initialReopen,
      profileSuggestion:
        s.profileSuggestion && s.profileSuggestion.docId === id ? s.profileSuggestion : null,
      // The panel stays open across switches, but the profile is per-doc.
      explorer: {
        ...s.explorer,
        profile: null,
        jobId: null,
        processed: 0,
        total: null,
        error: null,
      },
      // F39: the facet config is per-document (columns by stable ID); keep the
      // panel open across switches but drop the previous doc's facets/results.
      facets: { ...initialFacets, open: s.facets.open },
      dedup: initialDedup,
      // Cluster reports are per-document; never let one leak across tabs.
      cluster: initialCluster,
      // Per-doc reports; the dialogs re-adopt the backend cache on open.
      semantic: initialSemantic,
      crossval: initialCrossVal,
      outlier: initialOutlier,
      pii: initialPii,
      // F42: highlight rules are per-document (backend-owned); the Grid reloads
      // them for the new tab, and the version bump refetches the paint window.
      highlight: initialHighlight,
      highlightVersion: s.highlightVersion + 1,
      // F31: the schema is per-document; the Grid reloads it for the new tab.
      schemaInfo: null,
      schemaConvert: null,
      schemaScan: null,
      schemaDialogColumn: null,
      // F38: the dictionary is per-document; the Grid reloads it for the tab.
      dictionaryView: null,
      dictionaryDialogColumn: null,
      // F40: annotations are per-document (the Grid reloads them for the tab);
      // any open annotation editor targets the outgoing document, so drop it.
      annotationsView: null,
      annotationNoteTarget: null,
      annotationTagTarget: null,
      tagToColumnTag: null,
    };
  };

  // An OS launch or a delayed open can arrive after typing has started.
  // Add the tab in the background and leave the current editor mounted.
  const switchOnOpen = (s: Store, id: number) => (hasOpenEditor(s) ? {} : switchPatch(s, id));

  /** Surface (or auto-apply) a matching profile after a document opens. */
  const suggestProfileFor = async (meta: DocumentMeta) => {
    const profiles = get().settings?.profiles ?? [];
    if (!meta.path) return;
    const matches = matchingProfiles(profiles, meta.path);
    if (matches.length === 0) return;

    const current = get().tabs.find((t) => t.id === meta.id);
    if (!current) return;
    // First matching profile that would actually CHANGE the interpretation:
    // a broad already-satisfied profile must not shadow a later, more
    // specific one that differs.
    const profile = matches.find((m) => profileSettingsDiffer(m, current));
    if (!profile) return; // already interpreted this way

    // Automatic application requires the profile's explicit opt-in AND a
    // clean document — a dirty document is never silently reparsed.
    if (profile.autoApply && !hasUnsavedChanges(get(), current)) {
      try {
        const updated = await api.applyReparse(
          meta.id,
          {
            delimiter: profile.delimiter ?? undefined,
            encoding: profile.encoding ?? undefined,
            hasHeaderRow: profile.hasHeaderRow ?? undefined,
          },
          current.revision,
        );
        reloadDoc(updated);
        return;
      } catch {
        // Fall through to a manual suggestion on any failure.
      }
    }
    set({ profileSuggestion: { docId: meta.id, profile } });
  };

  // ----- named views (F12) -------------------------------------------------

  /**
   * Map a DISPLAY-space selection rectangle onto PHYSICAL column runs. The
   * identity layout returns the rect unchanged; a hidden/reordered layout may
   * split it into several rectangles (columns adjacent on screen need not be
   * adjacent in the file).
   */
  const selectionPhysicalRects = (rect: CellRect): CellRect[] => {
    const meta = activeMeta();
    const layout = get().columnLayout;
    if (!meta || layoutIsTrivial(layout)) return [rect];
    const proj = projectColumns(meta.columnIds, layout);
    const phys = proj.physical.slice(rect.x, rect.x + rect.width).sort((a, b) => a - b);
    return contiguousRuns(phys).map((run) => ({
      x: run.start,
      y: rect.y,
      width: run.len,
      height: rect.height,
    }));
  };

  const searchSource = (meta: DocumentMeta, find: FindState): SearchSource => ({
    revision: meta.revision,
    rect: find.inSelection ? get().selectionRect : null,
    layout: find.inSelection ? get().columnLayout : null,
  });

  const currentSearch = (id: number, find: FindState, source: SearchSource) =>
    get().activeId === id && get().find.matches === find.matches && sameSearchSource(get(), source);

  // A single displayed rectangle can skip hidden columns or cross reordered
  // columns. Send the exact source indices only when a rectangle won't do.
  const findOptions = (find: FindState, source: SearchSource): FindOptions | null => {
    const { rect, layout, revision } = source;
    const options: FindOptions = {
      query: find.query,
      regex: find.regex,
      caseSensitive: find.caseSensitive,
      wholeCell: find.wholeCell,
      expectedRevision: revision,
    };
    if (!find.inSelection) return options;
    const projected = !layoutIsTrivial(layout);
    const columns = projected
      ? get()
          .selectionRectPhysicalCols()
          ?.sort((a, b) => a - b)
      : undefined;
    if (
      !rect ||
      rect.width < 1 ||
      rect.height < 1 ||
      (projected && columns?.length !== rect.width)
    ) {
      set({
        find: { ...find, matches: [], index: 0, resultFor: undefined },
        error: "Select a range of cells to search.",
      });
      return null;
    }
    options.selection = { ...rect, x: columns?.[0] ?? rect.x };
    if (columns && columns[columns.length - 1] - columns[0] + 1 !== rect.width)
      options.columns = columns;
    return options;
  };

  /** The profile owning the active doc's views (first path match), if any. */
  const viewProfileFor = (meta: DocumentMeta): FileProfile | null => {
    if (!meta.path) return null;
    const profiles = get().settings?.profiles ?? [];
    const matches = matchingProfiles(profiles, meta.path);
    // Prefer a matching profile that already stores views.
    return matches.find((p) => (p.namedViews?.length ?? 0) > 0) ?? matches[0] ?? null;
  };

  /** Persist a profile change (upserting the profile when it is new). */
  const persistProfile = async (profile: FileProfile) => {
    const current = get().settings ?? { version: 1, profiles: [] };
    const exists = current.profiles.some((p) => p.id === profile.id);
    const next = {
      ...current,
      profiles: exists
        ? current.profiles.map((p) => (p.id === profile.id ? profile : p))
        : [...current.profiles, profile],
    };
    await api.setSettings(next);
    set({ settings: next });
  };

  /** Update the owning profile's views (creating a profile if needed). */
  const persistViews = async (
    meta: DocumentMeta,
    update: (views: NamedView[]) => NamedView[],
    lastViewId?: string | null,
  ) => {
    const owner = viewProfileFor(meta) ?? profileFromDocument(meta.fileName || "Views", meta);
    const namedViews = update(owner.namedViews ?? []);
    const next: FileProfile = {
      ...owner,
      namedViews,
      lastViewId: lastViewId === undefined ? (owner.lastViewId ?? null) : lastViewId,
    };
    await persistProfile(next);
  };

  /**
   * Apply a named view to the ACTIVE document. Row parts (filter + view
   * sort) go through the backend — never entering the undo stack or marking
   * the document dirty — and column parts resolve by stable ID. Columns that
   * no longer exist produce a recoverable warning; the view itself is never
   * modified.
   */
  const applyNamedViewInner = async (view: NamedView, persistLast: boolean) => {
    const meta = activeMeta();
    if (!meta) return;
    const ids = meta.columnIds;
    const missing: string[] = [];
    const note = (more: string[]) => {
      for (const id of more) if (!missing.includes(id)) missing.push(id);
    };

    const layout = layoutOfView(view);
    note(projectColumns(ids, layout).missing);

    let appliedSort: SortKey[] = [];
    try {
      // Row filter (all-or-nothing per filter; skipping a single condition
      // could silently widen an AND group).
      if (view.filter) {
        const remapped = remapFilterColumns(view.filter, view.filterColumnIds, ids);
        note(remapped.missing);
        if (remapped.filter) {
          const hydrated = hydrateFilter(remapped.filter);
          set((s) => ({ filter: { ...s.filter, spec: hydrated } }));
          reloadDoc(await api.setFilter(meta.id, hydrated));
        } else if (meta.filtered) {
          // The view's filter could not be applied (missing columns) — a
          // PREVIOUS filter must not survive as if it were this view's.
          reloadDoc(await api.clearFilter(meta.id));
        }
      } else if (meta.filtered) {
        reloadDoc(await api.clearFilter(meta.id));
      }

      // Non-destructive view sort (missing keys are skipped — benign).
      const resolved = resolveSortKeys(view.sortKeys, ids);
      note(resolved.missing);
      if (resolved.keys.length > 0 || meta.viewSorted) {
        reloadDoc(await api.setViewSort(meta.id, resolved.keys));
      }
      appliedSort = resolved.keys;
    } catch (e) {
      set({ error: String(e) });
      return;
    }

    if (get().activeId !== meta.id) return;
    // F42: the view's conditional-highlighting rules REPLACE the active set
    // (a view is a complete way of looking — an older view with none clears
    // them). View-only: pushing rules never dirties the document.
    const highlightRules = (view.highlightRules ?? []).map((r) => ({ ...r }));
    try {
      await api.highlightSetRules(meta.id, highlightRules);
    } catch (e) {
      set({ error: String(e) });
    }

    if (get().activeId !== meta.id) return;
    // F39: restore the view's facet configuration (or clear it when the view
    // has none). Faceting is view-only: it never dirties the document. The
    // config resolves against the CURRENT columns by stable ID; a facet whose
    // column no longer exists renders unresolved (never silently applied).
    const restoredFacets: FacetConfig = view.facets
      ? { facets: view.facets.facets.map((f) => ({ ...f })) }
      : { facets: [] };

    set((s) => ({
      columnLayout: layoutIsTrivial(layout) ? null : layout,
      wrapText: view.wrapText,
      // REPLACE the width map: widths the view does not specify return to
      // defaults — merging would leave the previous layout's widths behind
      // and the named view would not actually be restored.
      columnWidths: widthsFromIds(view.columnWidths, ids),
      activeViewId: view.id,
      viewSortKeys: appliedSort,
      highlight: { ...initialHighlight, rules: highlightRules, loaded: true },
      highlightVersion: s.highlightVersion + 1,
      facets: { ...s.facets, config: restoredFacets },
      viewWarning:
        missing.length > 0
          ? `This view references ${missing.length} column${missing.length === 1 ? "" : "s"} that no longer exist (deleted or from an older file layout). The rest of the view was applied; the view itself is unchanged.`
          : null,
    }));
    void get().loadHighlightCounts();
    // Apply the restored facets' row view + counts (only when the panel is open,
    // or when a selection is active so the grid reflects the saved view).
    if (restoredFacets.facets.length > 0 || get().facets.applied) {
      void get().syncFacets();
    }

    if (persistLast && meta.path) {
      await persistViews(meta, (views) => views, view.id).catch(() => undefined);
    }
  };

  /** Restore a matching profile's last-selected view after a file opens. */
  const restoreLastViewFor = async (meta: DocumentMeta) => {
    if (!meta.path) return;
    const owner = viewProfileFor(meta);
    const view = owner?.lastViewId
      ? (owner.namedViews ?? []).find((v) => v.id === owner.lastViewId)
      : undefined;
    if (!view) return;
    // Only restore into the still-active document: layout state is applied
    // to the active slots, and the user may have switched tabs meanwhile.
    if (get().activeId !== meta.id) return;
    await applyNamedViewInner(view, false);
  };

  /** Replace a tab's metadata (dirty/undo flags) without reloading the grid. */
  const refreshMeta = (meta: DocumentMeta) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === meta.id && t.revision <= meta.revision ? meta : t)),
    }));

  /** Invalidate the grid only for the tab that actually changed. */
  const reloadDoc = (meta: DocumentMeta, source?: DocumentMeta) => {
    if (source && source.id !== meta.id) throw new Error("Unexpected document in update response.");
    const s = get();
    const current = s.tabs.find((tab) => tab.id === meta.id);
    // A newer reply may already have landed. Even at the same revision a
    // concurrent save can have changed the path and cleared the dirty marker.
    if (
      !current ||
      current.revision > meta.revision ||
      (source && source !== current && current.revision === meta.revision)
    )
      return false;
    const active = meta.id === s.activeId;
    const saved = s.uiStates[meta.id];
    set({
      tabs: s.tabs.map((t) => (t.id === meta.id ? meta : t)),
      dataVersion: active ? s.dataVersion + 1 : s.dataVersion,
      // Structural mutations drop the backend row view (filter + view sort);
      // clear the matching tab's sort, including its snapshot if inactive.
      viewSortKeys: active && !meta.viewSorted && s.viewSortKeys.length ? [] : s.viewSortKeys,
      uiStates:
        !active && !meta.viewSorted && saved?.viewSortKeys.length
          ? { ...s.uiStates, [meta.id]: { ...saved, viewSortKeys: [] } }
          : s.uiStates,
    });
    return active;
  };

  const pushRecent = (path: string) => {
    const key = pathKey(path);
    const next = [path, ...get().recent.filter((p) => pathKey(p) !== key)].slice(0, MAX_RECENT);
    set({ recent: next, closedPaths: get().closedPaths.filter((p) => pathKey(p) !== key) });
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };

  /**
   * Replace the facet config (F39) and schedule a debounced recompute that both
   * refreshes the cross-filtered counts and drives the grid row view. Setting
   * the config is synchronous (the cards react immediately); the backend round
   * trip is coalesced so rapid toggling stays responsive.
   */
  const applyFacetConfig = (config: FacetConfig) => {
    set((s) => ({ facets: { ...s.facets, config } }));
    if (facetsTimer !== null) clearTimeout(facetsTimer);
    facetsTimer = setTimeout(() => {
      facetsTimer = null;
      void get().syncFacets();
    }, 120);
  };

  /** Run a structural mutation against the active doc with error handling. */
  const mutate = async (fn: (id: number) => Promise<DocumentMeta>) => {
    const id = get().activeId;
    if (id == null) return;
    try {
      const meta = await get().trackEdit(id, fn(id));
      reloadDoc(meta);
    } catch (e) {
      set({ error: String(e) });
    }
  };

  /**
   * Persist a document's annotations before reporting a successful edit (F40).
   *
   * The two backing stores are mutually exclusive per the spec's migration
   * rule: when a PROJECT is open the annotations live in the project's
   * `annotations` section (captured into the ProjectStore on the next project
   * save, exactly like tabs/layout/views — never in the sidecar), so instead of
   * writing a sidecar we mark the project dirty, so quit/close prompts to save
   * the edit rather than dropping it. With no project open the durable store is
   * the source's `.ceesvee-notes.json` sidecar; an empty store deletes it (the
   * backend handles that). A path-less document (new/derived) has nowhere to
   * write, so this is a no-op there too.
   */
  let annotationEdits = 0;
  const persistAnnotationSidecar = async (docId: number, path: string | null) => {
    if (get().project) {
      annotationEdits++;
      if (!get().projectAnnotationsDirty) set({ projectAnnotationsDirty: true });
      return;
    }
    if (!path) return;
    await api.annotationsSaveSidecar(docId, path);
  };

  /** Merge a partial update into one document's diagnostics state. */
  const patchDiagnostics = (docId: number, patch: Partial<DiagnosticsDocState>) => {
    set((s) => ({
      diagnostics: {
        ...s.diagnostics,
        [docId]: { ...(s.diagnostics[docId] ?? initialDiagnosticsDocState), ...patch },
      },
    }));
  };

  /**
   * A tracked job may have finished before its id was recorded (fast jobs
   * race the invoke's round trip). Call right after storing a job id: if the
   * terminal event already arrived, replay it through the normal handler.
   */
  const consumeEarlyFinish = (jobId: number) => {
    const finished = finishedEarly.get(jobId);
    if (finished) {
      finishedEarly.delete(jobId);
      // Resume a queued project open once the (possibly tab-adding) handler has
      // run — mirrors the live job-finished dispatch in App.tsx.
      void get()
        .handleJobFinished(finished)
        .finally(() => get().advanceProjectOpen());
    }
  };

  /** Merge a patch into the (always-present) SQL workspace slice (F36). */
  const patchWs = (patch: Partial<SqlWorkspaceState>) => {
    set({ sqlWorkspace: { ...get().sqlWorkspace, ...patch } });
  };

  // projectSetSection replaces the entire list. A pending or failed refresh of
  // the SQL menu must never turn a one-query edit into an empty project section.
  let savingQueries = false;
  const editSavedQueries = async (edit: (saved: SavedQuery[]) => SavedQuery[], notice?: string) => {
    const project = get().project;
    if (!project || savingQueries) return;
    savingQueries = true;
    try {
      const current = await api.projectGet();
      if (get().project !== project) return;
      if (!current || current.meta.path !== project.path) throw new Error("Project changed.");
      const saved = edit(savedQueriesOf(current.sections.queries));
      const updated = await api.projectSetSection("queries", saved);
      if (get().project !== project) return;
      set({
        project: updated,
        sqlWorkspace: { ...get().sqlWorkspace, saved, notice: notice ?? null, error: null },
      });
    } catch (e) {
      if (get().project === project) patchWs({ error: String(e) });
    } finally {
      savingQueries = false;
    }
  };

  /**
   * A completed write can be an older snapshot. Only return true if quitting
   * or reopening is safe for this document.
   */
  const runSaveJob = async (
    id: number,
    path: string,
    options: ExportOptions,
    expectedRevision: number,
  ): Promise<boolean> => {
    try {
      const jobId = await api.startSave(id, path, options, expectedRevision);
      const finished = await awaitJob(jobId);
      if (finished.status === "done") {
        const updated = await api.getMeta(id);
        reloadDoc(updated);
        if (updated.path) pushRecent(updated.path);
        if (hasUnsavedChanges(get(), updated)) {
          set({ error: "The file was saved, but newer edits are still unsaved." });
          return false;
        }
        return true;
      }
      if (finished.status === "failed") {
        set({ error: finished.error ?? "save failed" });
      }
      return false; // failed or cancelled
    } catch (e) {
      set({ error: String(e) });
      return false;
    }
  };

  /**
   * Save one document (any tab, not just the active one). Returns whether the
   * file was actually written — false when the user cancels the Save As
   * dialog, the encoding scan blocks the write, or the write fails, so
   * callers (reopen, quit) can abort safely.
   */
  const saveDocById = async (
    id: number,
    saveAs: boolean,
    exportOptions?: Partial<ExportOptions>,
  ): Promise<boolean> => {
    const pending = get().pendingCellEdits(id);
    if (pending && !(await pending)) return false;
    let meta = get().tabs.find((t) => t.id === id);
    if (!meta) return false;
    const record = recordForTab(get(), id);
    let path = meta.path;
    if (saveAs || !path) {
      try {
        const chosen = await saveFileDialog({
          defaultPath: meta.fileName,
          filters: FILE_FILTERS,
        });
        if (!chosen) return false;
        path = chosen;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    }
    // Save As cancellation leaves the form untouched. Once a destination is
    // chosen, commit the draft to its own document before taking the snapshot.
    if (recordForTab(get(), id)?.draft !== record?.draft) {
      set({ error: "The record changed while choosing a file. Please save again." });
      return false;
    }
    if (record?.draftRevision != null) {
      const edits = Object.entries(record.draft).map(([col, value]) => ({
        col: Number(col),
        value,
      }));
      const result = await get().saveRecordDraft(record.row, edits, record.draftRevision, id);
      if (result === "stale")
        set({ error: "The document changed. Review the record before saving." });
      if (result !== "saved") return false;
      meta = get().tabs.find((t) => t.id === id);
      if (!meta) return false;
      if (recordForTab(get(), id)?.draftRevision != null) {
        set({ error: "The record has newer edits. Please save again." });
        return false;
      }
    }
    const options: ExportOptions = {
      delimiter: meta.delimiter || ",",
      encoding: meta.encoding || "UTF-8",
      quoteStyle: "minimal",
      lineEnding: meta.lineEnding,
      bom: meta.hadBom,
      includeHeaders: true,
      backup: "none",
      ...exportOptions,
    };

    // Block lossy legacy-encoding writes up front (F03): the user decides
    // between UTF-8, another encoding, or cancelling — never silent loss.
    if (isLegacyEncoding(options.encoding)) {
      try {
        const compat = await api.checkEncodingCompatibility(
          id,
          options.encoding,
          undefined,
          options.includeHeaders,
        );
        if (!compat.compatible) {
          set({
            encodingIssues: {
              docId: id,
              expectedRevision: meta.revision,
              path,
              options,
              compat,
              action: { type: "save" },
            },
          });
          return false;
        }
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    }

    return runSaveJob(id, path, options, meta.revision);
  };

  // Use the same save path for a batch and for Save all and quit. Never
  // write intervening edits in a later tab or continue past a cancelled save.
  const saveChangedTabs = async (attempt?: number): Promise<boolean> => {
    if (get().saving) return false;
    set({ saving: "all" });
    const cancelled = () => attempt != null && attempt !== quitAttempt;
    const stopped = attempt != null ? "Quit cancelled" : "Save all stopped";
    try {
      const pending = get().pendingCellEdits();
      if ((pending && !(await pending)) || cancelled()) return false;
      const start = get();
      const dirty = start.tabs.filter((tab) => hasUnsavedChanges(start, tab));
      for (const tab of dirty) {
        const current = get();
        const latest = current.tabs.find((t) => t.id === tab.id);
        if (
          latest?.revision !== tab.revision ||
          latest.path !== tab.path ||
          recordForTab(current, tab.id)?.draft !== recordForTab(start, tab.id)?.draft ||
          current.pendingCellEdits(tab.id)
        ) {
          set({
            error: `${stopped} — “${tab.fileName}” changed. Please review it and save again.`,
          });
          return false;
        }
        const saved = await saveDocById(tab.id, false);
        if (cancelled()) return false;
        if (!saved) {
          const reason = get().error !== current.error ? get().error : null;
          set({
            error: `${stopped} — “${tab.fileName}” was not saved.${reason ? " " + reason : ""}`,
          });
          return false;
        }
      }
      const end = get();
      if (
        end.tabs.some((tab) => hasUnsavedChanges(end, tab)) ||
        cellEdits.size ||
        hasOpenEditor(end)
      ) {
        set({ error: `${stopped} — there are newer unsaved changes.` });
        return false;
      }
      return true;
    } finally {
      set({ saving: null });
    }
  };

  /** Run one scoped export job to completion (F04). */
  const runExportJob = async (
    id: number,
    path: string,
    options: ExportOptions,
    scope: ExportScope,
    split: SplitOptions,
    writeManifest: boolean,
    expectedRevision: number,
  ): Promise<boolean> => {
    try {
      const jobId = await api.startExport(
        id,
        path,
        options,
        scope,
        split,
        writeManifest,
        expectedRevision,
      );
      const finished = await awaitJob(jobId);
      if (finished.status === "failed") {
        set({ error: finished.error ?? "export failed" });
      }
      return finished.status === "done";
    } catch (e) {
      set({ error: String(e) });
      return false;
    }
  };

  // ----- project workspaces (F37) ------------------------------------------

  /** Current panel-open flags, as the project's layout section tracks them. */
  const currentPanels = (s: Store): PanelLayout => ({
    diagnostics: s.diagnosticsOpen,
    explorer: s.explorer.open,
    changes: s.changesOpen,
  });

  /** Each open tab's active named-view id (live active tab + saved per-tab). */
  const activeViewByTab = (s: Store): Record<number, string | null> => {
    const out: Record<number, string | null> = {};
    for (const t of s.tabs) {
      out[t.id] = t.id === s.activeId ? s.activeViewId : (s.uiStates[t.id]?.activeViewId ?? null);
    }
    return out;
  };

  /** The live project-relevant UI snapshot (open docs, active, panels, views). */
  const currentProjectSnapshot = (): ProjectSnapshot => {
    const s = get();
    return projectSnapshot(s.tabs, s.activeId, currentPanels(s), activeViewByTab(s));
  };

  /**
   * Confirm discarding the current project's unsaved changes before an action
   * that would replace it (new / open). Returns whether to proceed.
   */
  const guardDiscardProject = async (): Promise<boolean> => {
    if (!get().isProjectDirty()) return true;
    return ask("Discard unsaved changes to the current project?", {
      title: "Discard project changes",
      kind: "warning",
    });
  };

  /**
   * Push the live sources/tabs/layout/views/annotations into the backend
   * ProjectStore (THE persistence boundary). Reuses existing source ids by path
   * so ids stay stable across saves. Captures configuration only — never cell
   * data (the annotations envelope references rows by identity + content hash).
   * Schemas, recipes, joins, comparisons and row keys are NOT captured from the
   * live session this cycle; they round-trip when a template or existing
   * project file carries them (see CHANGELOG for the deferred scope).
   */
  const captureProjectSections = async () => {
    const s = get();
    const docs = s.tabs.filter((t) => t.path);
    const fingerprints: Record<number, FileFingerprint | null> = {};
    const exports: Record<number, AnnotationsExport | null> = {};
    await Promise.all(
      docs.map(async (t) => {
        fingerprints[t.id] = await api.getFileFingerprint(t.id);
        // F40: the backend registry is the live source of truth; pull each open
        // document's export envelope so the project absorbs its annotations.
        exports[t.id] = await api.annotationsGetExport(t.id);
      }),
    );
    const state = await api.projectGet();
    if (!state || get().project !== s.project || state.meta.path !== s.project?.path) {
      throw new Error("The project changed before it could be saved.");
    }
    const existingSources = state?.sections.sources ?? [];
    const existingViews = (state?.sections.views as SourceViewsSection[] | undefined) ?? [];
    const existingAnnotations =
      (state?.sections.annotations as SourceAnnotationsSection[] | undefined) ?? [];
    const sources = buildSources(s.tabs, existingSources, fingerprints);
    const views = buildViewsSection(
      sources,
      s.tabs,
      existingViews,
      (tab) => viewProfileFor(tab)?.namedViews ?? [],
      (tab) =>
        tab.id === s.activeId ? s.activeViewId : (s.uiStates[tab.id]?.activeViewId ?? null),
    );
    const annotations = buildAnnotationsSection(
      sources,
      s.tabs,
      existingAnnotations,
      (tab) => exports[tab.id] ?? null,
    );
    await api.projectSetSection("sources", sources);
    await api.projectSetSection("tabs", buildTabsSection(sources, s.tabs, s.activeId));
    await api.projectSetSection("layout", buildLayoutSection(currentPanels(s)));
    await api.projectSetSection("views", views);
    await api.projectSetSection("annotations", annotations);
  };

  const findOpenTab = (path: string) => {
    const key = pathKey(path);
    return get().tabs.find((t) => t.path && pathKey(t.path) === key);
  };

  // A chooser can disappear before its native command returns a job ID.
  // An unrelated job completion must not advance the queue during this gap.
  let startingOpen = false;
  const openIsDeferred = (s: Store): boolean =>
    startingOpen ||
    s.openDecision != null ||
    s.archivePick != null ||
    s.archiveLargeConfirm != null ||
    s.jsonImport != null ||
    s.excelImport != null ||
    s.columnarOpen != null ||
    s.dbBrowser != null ||
    s.indexing != null ||
    s.derive?.kind === "jsonImport" ||
    s.derive?.kind === "excelImport";

  /**
   * Finalize a fully-opened project: restore tab order/panel layout, reapply
   * EVERY opened source's saved view (not just the active tab's) when the gating
   * allows, end focused on the saved active tab, then capture the baseline. Runs
   * only once the queue has drained so the baseline reflects every tab (never
   * dirtying the just-opened project). NEVER runs recipes/queries/joins/exports.
   */
  const finalizeProjectOpen = async (plan: ProjectOpenPlan) => {
    // Restore saved tab order (project docs first, extras appended).
    set((s) => {
      const order = orderTabsForPlan(s.tabs, plan.entries);
      const byId = new Map(s.tabs.map((t) => [t.id, t]));
      const tabs = order.map((id) => byId.get(id)).filter((t): t is DocumentMeta => !!t);
      return { tabs };
    });
    const state = await api.projectGet().catch(() => null);
    // Restore the saved panel layout (front-end config only; runs nothing).
    const panels = panelsFromLayout(state?.sections.layout ?? null);
    set((s) => ({
      diagnosticsOpen: panels.diagnostics,
      changesOpen: panels.changes,
      explorer: { ...s.explorer, open: panels.explorer },
    }));

    // F40: hydrate each opened source's annotations FROM THE PROJECT SECTION
    // (authoritative over any sidecar), by matching the section's stable source
    // id to the plan entry that opened the tab. A source still pending a
    // large-file decision or archive extraction has no tab yet — it is skipped,
    // mirroring the view-reapply gate below.
    const savedAnnotations =
      (state?.sections.annotations as SourceAnnotationsSection[] | undefined) ?? [];
    const bySourceId = new Map(savedAnnotations.map((a) => [a.sourceId, a]));
    for (const entry of plan.entries) {
      const saved = bySourceId.get(entry.sourceId);
      const tab = saved ? findOpenTab(entry.path) : undefined;
      if (!saved || !tab) continue;
      await api.annotationsLoadExport(tab.id, saved.annotations).catch(() => undefined);
    }

    // Reapply each opened source's saved view against ITS OWN document. A
    // source left out or that failed to open has no tab — skip it rather than
    // applying its view to whatever document is active. applyNamedView targets
    // the active document, so switch to each source's tab first; the saved
    // active tab is done LAST so the session ends focused on it.
    const reapplyOrder = [
      ...plan.entries.filter((e) => e.sourceId !== plan.activeTab),
      ...plan.entries.filter((e) => e.sourceId === plan.activeTab),
    ];
    for (const entry of reapplyOrder) {
      if (!entry.reapplyViews || !entry.activeViewId) continue;
      const tab = findOpenTab(entry.path);
      if (!tab) continue;
      const view = entry.views.find((v) => v.id === entry.activeViewId);
      if (!view) continue;
      set((s) => switchPatch(s, tab.id));
      await get()
        .applyNamedView(view)
        .catch(() => undefined);
    }
    // End focused on the saved active tab when it actually opened.
    const activeEntry = plan.entries.find((e) => e.sourceId === plan.activeTab);
    const activeTab = activeEntry ? findOpenTab(activeEntry.path) : undefined;
    if (activeTab) set((s) => switchPatch(s, activeTab.id));

    set({
      project: plan.meta,
      projectBaseline: currentProjectSnapshot(),
      projectAnnotationsDirty: false,
      projectWarnings: gatingWarnings(plan.entries),
      projectOpenPending: null,
    });
    // Refresh the annotations surface for the now-active document from the
    // registry the project section just populated.
    void get().loadAnnotations();
  };

  // Only one queue pump runs at a time; the deferred-open completion paths
  // re-invoke the pump when a source settles, and any re-entrant call while it
  // is mid-flight (awaiting an openPath) must be ignored.
  let pumpingProjectOpen = false;
  const queuedPaths: string[] = [];

  /**
   * Drive a queued project open one source at a time through the ordinary open
   * pipeline. A source that routes through a deferred flow (large-file decision,
   * archive extraction, JSON import) pauses the queue — opening the next source
   * would overwrite the single pending decision — until it settles, at which
   * point its completion/cancellation path calls `advanceProjectOpen` to resume.
   * Finalizes once nothing is left and nothing is deferred.
   */
  const pumpProjectOpen = async () => {
    if (pumpingProjectOpen) return;
    pumpingProjectOpen = true;
    try {
      for (;;) {
        const pending = get().projectOpenPending;
        // Shell launches and drops use the same single set of choosers as
        // project sources. Finish the project baseline before adding extra tabs.
        if (!pending) {
          if (openIsDeferred(get())) return;
          const path = queuedPaths.shift();
          if (path == null) return;
          await openPathNow(path);
          continue;
        }
        const step = nextProjectOpenStep(pending.remaining, openIsDeferred(get()));
        if (step.kind === "wait") return;
        if (step.kind === "finalize") {
          await finalizeProjectOpen(pending.plan);
          continue;
        }
        set({ projectOpenPending: { plan: pending.plan, remaining: step.remaining } });
        // A restore is non-interactive: a columnar (Parquet / Arrow) source
        // must NOT route through the interactive inspect dialog `openPath`
        // would open — that returns without creating a tab, leaving the
        // restored source missing until the user manually confirmed it. Reopen
        // it directly as an indexed read-only document instead (F37).
        if (restoreOpenRoute(step.path) === "columnarIndexed") {
          await get().openColumnarRestore(step.path);
        } else {
          await openPathNow(step.path);
        }
      }
    } finally {
      pumpingProjectOpen = false;
    }
  };

  // The registered job now owns the open. If it failed to start or already
  // finished, let the next waiting source proceed.
  const finishStartingOpen = () => {
    startingOpen = false;
    void pumpProjectOpen();
  };

  const reportDeriveError = (kind: DeriveState["kind"], message: string) => {
    // A dismissed import cannot show inline errors. Keep the failure visible
    // without carrying it over to the next file's dialog.
    if (
      (kind === "jsonImport" && !get().jsonImport) ||
      (kind === "excelImport" && !get().excelImport)
    ) {
      set({ error: message });
    } else {
      set({ deriveError: message });
    }
  };

  /**
   * Begin driving an open plan. Closes the open dialog immediately and queues
   * every referenced source; `pumpProjectOpen` opens them (finalizing the
   * baseline/warnings only once all have settled).
   */
  const applyProjectPlan = async (plan: ProjectOpenPlan) => {
    set({
      projectOpen: null,
      projectOpenChoices: {},
      projectOpenPending: { plan, remaining: plan.entries.map((e) => e.path) },
    });
    await pumpProjectOpen();
  };

  const openPathNow = async (path: string) => {
    const existing = findOpenTab(path);
    if (existing) {
      set((s) => switchOnOpen(s, existing.id));
      return;
    }
    // F17: compressed files route through extraction first.
    const lower = path.toLowerCase();
    if (lower.endsWith(".zip")) {
      set({ busy: true });
      try {
        const entries = await api.listArchiveEntries(path);
        const openable = entries.filter((e) => !e.encrypted);
        if (openable.length === 1 && entries.length === 1) {
          set({ busy: false });
          await get().startArchiveExtract(path, openable[0].name, false);
        } else {
          set({ busy: false, archivePick: { path, entries } });
        }
      } catch (e) {
        set({ error: String(e), busy: false });
      }
      return;
    }
    if (lower.endsWith(".gz")) {
      await get().startArchiveExtract(path, null, false);
      return;
    }
    // F33: structured JSON / JSON Lines routes through the import preview
    // dialog instead of the CSV open path.
    if (lower.endsWith(".json") || lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) {
      await get().openJsonImport(path);
      return;
    }
    // F32: Parquet / Arrow IPC route through the inspect dialog (metadata,
    // schema, open-indexed vs convert-editable choice).
    if (isColumnarPath(path)) {
      await get().openColumnarInspect(path);
      return;
    }
    // F34: Excel workbooks route through the open chooser (sheet/table/range
    // selection + import options), never the CSV open path.
    if (lower.endsWith(".xlsx")) {
      await get().openExcelImport(path);
      return;
    }
    // F35: SQLite databases route to the database browser (schema + previews),
    // not the CSV open path.
    if (
      lower.endsWith(".sqlite") ||
      lower.endsWith(".sqlite3") ||
      lower.endsWith(".db") ||
      lower.endsWith(".db3")
    ) {
      await get().openDatabasePath(path);
      return;
    }
    // Let App dismiss the previous file's error toast on its normal timer.
    // The next queued file can start before React renders the failure.
    set({ busy: true });
    try {
      // F10: estimate the in-memory cost first. Large files pause here and
      // let the user pick editable vs indexed read-only.
      const estimate = await api.probeOpen(path);
      if (estimate.needsDecision) {
        set({ busy: false, openDecision: { path, estimate } });
        return;
      }
      const meta = await api.openFile(path);
      set((s) => ({
        ...switchOnOpen(s, meta.id),
        tabs: [...s.tabs, meta],
        busy: false,
      }));
      pushRecent(path);
      // F40: hydrate annotations from the source's sidecar so bookmarks /
      // tags / notes persist across sessions when no project is open.
      void get().hydrateAnnotationsFromSidecar(meta.id, meta.path);
      // The saved layout belongs to the active tab. Finish restoring it
      // before the next queued file can replace that tab's live view.
      await suggestProfileFor(meta);
      await restoreLastViewFor(meta);
    } catch (e) {
      set({ error: String(e), busy: false });
    }
  };

  return {
    tabs: [],
    activeId: null,
    recent: [],
    closedPaths: [],
    saving: null,
    theme: "system",
    dataVersion: 0,
    busy: false,
    error: null,
    activeModal: null,
    paletteOpen: false,
    paletteArgCommandId: null,
    cellEditor: null,
    selectionRect: null,
    selectedRows: [],
    selectedCols: [],
    find: initialFind,
    filter: initialFilter,
    columnWidths: {},
    frozenColumnCount: 0,
    scrollPosition: { row: 0, column: 0 },
    activeExplorerColumn: null,
    lastExportOptions: undefined,
    columnLayout: null,
    wrapText: false,
    activeViewId: null,
    viewSortKeys: [],
    viewWarning: null,
    record: initialRecordUi(),
    recordFormOpen: false,
    autoFitRequest: null,
    uiStates: {},
    diagnosticsOpen: false,
    changesOpen: false,
    diagnostics: {},
    jumpTarget: null,
    reopen: initialReopen,
    openDecision: null,
    indexing: null,
    cluster: initialCluster,
    semantic: initialSemantic,
    crossval: initialCrossVal,
    outlier: initialOutlier,
    highlight: initialHighlight,
    highlightVersion: 0,
    schemaInfo: null,
    schemaConvert: null,
    schemaScan: null,
    schemaDialogColumn: null,
    dictionaryView: null,
    dictionaryDialogColumn: null,
    annotationsView: null,
    annotationsPanelOpen: false,
    annotationNoteTarget: null,
    annotationTagTarget: null,
    tagToColumnTag: null,
    derive: null,
    deriveError: null,
    jsonImport: null,
    columnarOpen: null,
    columnarExportResult: { running: false, report: null, error: null },
    excelImport: null,
    dbBrowser: null,
    sqlWorkspace: initialSqlWorkspace,
    dbExport: null,
    sample: null,
    sampleError: null,
    samplingInitialMode: "sampling",
    batch: null,
    pii: initialPii,
    followState: {},
    recoverySessions: [],
    archivePick: null,
    archiveLargeConfirm: null,
    externalPrompt: null,
    ignoredFingerprints: {},
    quitPromptOpen: false,
    project: null,
    projectBaseline: null,
    projectAnnotationsDirty: false,
    projectOpen: null,
    projectOpenChoices: {},
    projectOpenPending: null,
    projectWarnings: [],
    projectClosePromptOpen: false,
    exportPreferredScope: null,
    fileJobs: {},
    encodingIssues: null,
    settings: null,
    profileSuggestion: null,
    profileValidation: null,
    explorer: initialExplorer,
    facets: initialFacets,
    dedup: initialDedup,
    compare: initialCompare,

    init: () => {
      const theme = loadTheme();
      applyThemeClass(theme);
      set({ recent: loadRecent(), theme });
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      const updateTheme = () => {
        if (get().theme === "system") applyThemeClass("system");
      };
      media.addEventListener("change", updateTheme);
      let disposed = false;
      // Load persisted profiles (corrupt files fall back to defaults in Rust).
      void api
        .getSettings()
        .then((settings) => !disposed && set({ settings }))
        .catch(() => !disposed && set({ settings: { version: 1, profiles: [] } }));
      // F16: offer crash recovery when journals survived a previous session.
      void api
        .listRecoverySessions()
        .then((sessions) => {
          if (!disposed && sessions.length > 0) {
            set({ recoverySessions: sessions, activeModal: "recovery" });
          }
        })
        .catch(() => undefined);
      return () => {
        disposed = true;
        media.removeEventListener("change", updateTheme);
      };
    },

    setModal: (modal) => set({ activeModal: modal }),

    setPaletteOpen: (open) =>
      set(open ? { paletteOpen: true } : { paletteOpen: false, paletteArgCommandId: null }),

    openPaletteForArg: (commandId) => set({ paletteOpen: true, paletteArgCommandId: commandId }),

    openCellEditor: (row, col) => set({ cellEditor: { row, col } }),

    closeCellEditor: () => set({ cellEditor: null }),

    setShortcutOverride: async (commandId, binding) => {
      const current = get().settings ?? { version: 1, profiles: [] };
      const overrides = { ...(current.shortcutOverrides ?? {}) };
      if (binding === undefined) {
        delete overrides[commandId];
      } else {
        overrides[commandId] = binding;
      }
      const next = { ...current, shortcutOverrides: overrides };
      try {
        await api.setSettings(next);
        set({ settings: next });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    setTheme: (theme) => {
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch {
        /* ignore */
      }
      applyThemeClass(theme);
      set({ theme });
    },

    setError: (error) => set({ error }),

    setExportPreferredScope: (scope) => set({ exportPreferredScope: scope }),

    setActive: (id) => set((s) => switchPatch(s, id)),

    setSelection: (rect, rows, cols) =>
      set({ selectionRect: rect, selectedRows: rows, selectedCols: cols }),

    setFrozenCols: (count) => set({ frozenColumnCount: Math.max(0, count) }),

    setColumnWidth: (col, width) =>
      set((s) => ({ columnWidths: { ...s.columnWidths, [col]: width } })),

    setColumnWidthsBulk: (widths) =>
      set((s) => ({ columnWidths: { ...s.columnWidths, ...widths } })),

    resetColumnWidths: () => set({ columnWidths: {} }),

    // ----- named views & column layout (F12) --------------------------------

    setColumnHidden: (physicalCol, hidden) => {
      const meta = activeMeta();
      if (!meta) return;
      const id = meta.columnIds[physicalCol];
      if (id === undefined) return;
      const layout = get().columnLayout ?? emptyLayout();
      const hiddenIds = hidden
        ? layout.hiddenColumnIds.includes(id)
          ? layout.hiddenColumnIds
          : [...layout.hiddenColumnIds, id]
        : layout.hiddenColumnIds.filter((h) => h !== id);
      const next = { ...layout, hiddenColumnIds: hiddenIds };
      if (hidden && projectColumns(meta.columnIds, next).physical.length === 0) {
        set({ error: "At least one column must stay visible" });
        return;
      }
      set({ columnLayout: layoutIsTrivial(next) ? null : next });
    },

    unhideAllColumns: () =>
      set((s) => {
        if (!s.columnLayout) return {};
        const next = { ...s.columnLayout, hiddenColumnIds: [] };
        return { columnLayout: layoutIsTrivial(next) ? null : next };
      }),

    pinColumn: (physicalCol, pin) => {
      const meta = activeMeta();
      if (!meta) return;
      const id = meta.columnIds[physicalCol];
      if (id === undefined) return;
      const layout = get().columnLayout ?? emptyLayout();
      const pinnedIds = pin
        ? layout.pinnedColumnIds.includes(id)
          ? layout.pinnedColumnIds
          : [...layout.pinnedColumnIds, id]
        : layout.pinnedColumnIds.filter((p) => p !== id);
      const next = { ...layout, pinnedColumnIds: pinnedIds };
      set({ columnLayout: layoutIsTrivial(next) ? null : next });
    },

    reorderColumns: (fromDisplay, toDisplay) => {
      const meta = activeMeta();
      if (!meta) return;
      const s = get();
      const proj = projectColumns(meta.columnIds, s.columnLayout);
      const count = proj.physical.length;
      if (fromDisplay < 0 || fromDisplay >= count || fromDisplay === toDisplay) return;
      // Drags stay within their region: a pinned column reorders among the
      // pins, an unpinned one among the rest (pin/unpin is its own action).
      const inPins = fromDisplay < proj.frozen;
      const lo = inPins ? 0 : proj.frozen;
      const hi = inPins ? proj.frozen - 1 : count - 1;
      const target = Math.min(Math.max(toDisplay, lo), hi);
      if (target === fromDisplay) return;

      const displayIds = proj.physical.map((p) => meta.columnIds[p]);
      const [moved] = displayIds.splice(fromDisplay, 1);
      displayIds.splice(target, 0, moved);

      const layout = s.columnLayout ?? emptyLayout();
      const next: ColumnLayout = {
        ...layout,
        pinnedColumnIds: displayIds.slice(0, proj.frozen),
        columnOrder: displayIds.slice(proj.frozen),
      };
      set({ columnLayout: layoutIsTrivial(next) ? null : next });
    },

    setWrapText: (wrap) => set({ wrapText: wrap }),

    applyViewSort: async (keys) => {
      await mutate((id) => api.setViewSort(id, keys));
      const meta = activeMeta();
      set({ viewSortKeys: meta?.viewSorted ? keys : [] });
    },

    requestAutoFit: (cols) => {
      autoFitNonce += 1;
      set({ autoFitRequest: { cols, nonce: autoFitNonce } });
    },

    clearAutoFitRequest: () => set({ autoFitRequest: null }),

    applyNamedView: (view) => applyNamedViewInner(view, true),

    saveCurrentViewAs: async (name) => {
      const meta = activeMeta();
      if (!meta) return;
      if (!meta.path) {
        set({ error: "Save the file first — named views are stored per source file" });
        return;
      }
      const s = get();
      const existing = get().viewsForActive().views;
      const view = snapshotView({
        name: uniqueViewName(
          existing.map((v) => v.name),
          name,
        ),
        meta,
        filter: meta.filtered ? s.filter.spec : null,
        viewSortKeys: s.viewSortKeys,
        layout: s.columnLayout,
        columnWidths: s.columnWidths,
        wrapText: s.wrapText,
        highlightRules: s.highlight.rules,
        facets: s.facets.config,
      });
      try {
        await persistViews(meta, (views) => upsertView(views, view), view.id);
        set({ activeViewId: view.id, viewWarning: null });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    replaceNamedView: async (viewId) => {
      const meta = activeMeta();
      if (!meta) return;
      const s = get();
      const existing = get()
        .viewsForActive()
        .views.find((v) => v.id === viewId);
      if (!existing) return;
      const view = snapshotView({
        id: viewId,
        name: existing.name,
        meta,
        filter: meta.filtered ? s.filter.spec : null,
        viewSortKeys: s.viewSortKeys,
        layout: s.columnLayout,
        columnWidths: s.columnWidths,
        wrapText: s.wrapText,
        highlightRules: s.highlight.rules,
        facets: s.facets.config,
      });
      try {
        await persistViews(meta, (views) => upsertView(views, view), viewId);
        set({ activeViewId: viewId });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    renameNamedView: async (viewId, name) => {
      const meta = activeMeta();
      if (!meta) return;
      const views = get().viewsForActive().views;
      const target = views.find((v) => v.id === viewId);
      if (!target) return;
      const unique = uniqueViewName(
        views.filter((v) => v.id !== viewId).map((v) => v.name),
        name,
      );
      await persistViews(meta, (all) =>
        all.map((v) => (v.id === viewId ? { ...v, name: unique } : v)),
      ).catch((e) => set({ error: String(e) }));
    },

    duplicateNamedView: async (viewId) => {
      const meta = activeMeta();
      if (!meta) return;
      const views = get().viewsForActive().views;
      const target = views.find((v) => v.id === viewId);
      if (!target) return;
      const copy: NamedView = {
        ...target,
        id: `${viewId}-copy-${Date.now().toString(36)}`,
        name: uniqueViewName(
          views.map((v) => v.name),
          target.name,
        ),
      };
      await persistViews(meta, (all) => [...all, copy]).catch((e) => set({ error: String(e) }));
    },

    deleteNamedView: async (viewId) => {
      const meta = activeMeta();
      if (!meta) return;
      const owner = viewProfileFor(meta);
      if (!owner) return;
      const nextLast = owner.lastViewId === viewId ? null : undefined;
      try {
        await persistViews(meta, (all) => all.filter((v) => v.id !== viewId), nextLast);
        if (get().activeViewId === viewId) set({ activeViewId: null });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    resetView: async () => {
      const meta = activeMeta();
      if (!meta) return;
      try {
        if (meta.filtered || meta.viewSorted) {
          reloadDoc(await api.resetRowView(meta.id));
        }
      } catch (e) {
        set({ error: String(e) });
        return;
      }
      set((s) => ({
        columnLayout: null,
        wrapText: false,
        columnWidths: {},
        frozenColumnCount: 0,
        activeViewId: null,
        viewSortKeys: [],
        viewWarning: null,
        filter: { ...initialFilter, open: s.filter.open },
      }));
      if (meta.path) {
        await persistViews(meta, (views) => views, null).catch(() => undefined);
      }
    },

    dismissViewWarning: () => set({ viewWarning: null }),

    viewsForActive: () => {
      const meta = activeMeta();
      if (!meta) return { profile: null, views: [] };
      const profile = viewProfileFor(meta);
      return { profile, views: profile?.namedViews ?? [] };
    },

    selectionPhysicalRect: () => {
      const rect = get().selectionRect;
      if (!rect) return null;
      const rects = selectionPhysicalRects(rect);
      return rects.length === 1 ? rects[0] : null;
    },

    displayColToPhysical: (col) => {
      const meta = activeMeta();
      const layout = get().columnLayout;
      if (!meta || layoutIsTrivial(layout)) return col;
      return projectColumns(meta.columnIds, layout).physical[col] ?? col;
    },

    selectionRectPhysicalCols: () => {
      const rect = get().selectionRect;
      const meta = activeMeta();
      if (!rect || !meta) return null;
      const layout = get().columnLayout;
      return projectColumns(meta.columnIds, layout).physical.slice(rect.x, rect.x + rect.width);
    },

    invalidateGrid: () => set((s) => ({ dataVersion: s.dataVersion + 1 })),

    setScrollPosition: (row, column) => {
      // Trailing debounce: visible-region events fire on every scroll frame.
      pendingScroll = { row, column };
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        const latest = pendingScroll;
        pendingScroll = null;
        if (!latest) return;
        const current = get().scrollPosition;
        if (current.row !== latest.row || current.column !== latest.column) {
          set({ scrollPosition: latest });
        }
      }, 250);
    },

    openDialog: async () => {
      try {
        const selected = await openFileDialog({ multiple: true, filters: FILE_FILTERS });
        if (selected == null) return;
        const paths = Array.isArray(selected) ? selected : [selected];
        if (paths.some((path) => typeof path !== "string" || !path)) {
          throw new Error("The file picker returned an invalid path.");
        }
        const seen = new Set<string>();
        for (const path of paths) {
          const key = pathKey(path);
          if (seen.has(key)) continue;
          seen.add(key);
          queuedPaths.push(path);
        }
        await pumpProjectOpen();
      } catch (e) {
        set({ error: String(e) });
      }
    },

    reopenClosed: async () => {
      const path = get().closedPaths[0];
      if (!path || pumpingProjectOpen || openIsDeferred(get())) return;
      // A successful open consumes the path in pushRecent. Leave it in
      // place if a network file is unavailable or the user cancels.
      await get().openPath(path);
    },

    clearRecent: () => {
      try {
        localStorage.removeItem(RECENT_KEY);
        set({ recent: [], closedPaths: [] });
      } catch (e) {
        set({ error: `Could not clear recent files. ${String(e)}` });
      }
    },

    openJsonDialog: async () => {
      const selected = await openFileDialog({ multiple: false, filters: JSON_FILE_FILTERS });
      if (typeof selected === "string") await get().openPath(selected);
    },

    openColumnarDialog: async () => {
      const selected = await openFileDialog({ multiple: false, filters: COLUMNAR_FILE_FILTERS });
      if (typeof selected === "string") await get().openPath(selected);
    },

    openExcelDialog: async () => {
      const selected = await openFileDialog({ multiple: false, filters: EXCEL_FILE_FILTERS });
      if (typeof selected === "string") await get().openPath(selected);
    },

    openPath: async (path) => {
      queuedPaths.push(path);
      await pumpProjectOpen();
    },

    // ----- indexed read-only mode (F10) --------------------------------------

    confirmOpenEditable: async () => {
      const decision = get().openDecision;
      if (!decision || startingOpen) return;
      startingOpen = true;
      set({ openDecision: null, busy: true, error: null });
      try {
        if (decision.archiveToken != null) {
          // F17: consume the parked extraction as a fully in-memory doc.
          const started = await api.openArchiveDocument(decision.archiveToken, "editable");
          const meta = await api.getMeta(started.docId);
          set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta], busy: false }));
          pushRecent(decision.path);
          void get().hydrateAnnotationsFromSidecar(meta.id, meta.path);
          return;
        }
        const meta = await api.openFile(decision.path, { forceInMemory: true });
        set((s) => ({
          ...switchOnOpen(s, meta.id),
          tabs: [...s.tabs, meta],
          busy: false,
        }));
        pushRecent(decision.path);
        void get().hydrateAnnotationsFromSidecar(meta.id, meta.path);
        await suggestProfileFor(meta);
        await restoreLastViewFor(meta);
      } catch (e) {
        set({ error: String(e), busy: false });
      } finally {
        finishStartingOpen();
      }
    },

    confirmOpenIndexed: async () => {
      const decision = get().openDecision;
      if (!decision || startingOpen) return;
      startingOpen = true;
      set({ openDecision: null, error: null });
      try {
        if (decision.archiveToken != null) {
          // F17: index the extracted entry; the job reuses the openIndexed
          // completion path, which adds the tab.
          const started = await api.openArchiveDocument(decision.archiveToken, "indexed");
          set({
            indexing: {
              jobId: started.jobId,
              docId: started.docId,
              kind: "openIndexed",
              path: decision.path,
              processed: 0,
              total: decision.estimate.fileSize,
            },
          });
          consumeEarlyFinish(started.jobId);
          return;
        }
        const started = await api.startOpenIndexed(decision.path);
        set({
          indexing: {
            jobId: started.jobId,
            docId: started.docId,
            kind: "openIndexed",
            path: decision.path,
            processed: 0,
            total: decision.estimate.fileSize,
          },
        });
        consumeEarlyFinish(started.jobId);
      } catch (e) {
        set({ error: String(e) });
      } finally {
        finishStartingOpen();
      }
    },

    dismissOpenDecision: () => {
      const token = get().openDecision?.archiveToken;
      if (token != null) void api.discardArchive(token).catch(() => undefined);
      set({ openDecision: null });
      // The paused source was skipped; move a queued project open along.
      void pumpProjectOpen();
    },

    convertActiveToEditable: async (force) => {
      const id = get().activeId;
      if (id == null || get().indexing) return;
      try {
        const jobId = await api.startConvertToEditable(id, force);
        set({
          indexing: {
            jobId,
            docId: id,
            kind: "convertEditable",
            path: null,
            processed: 0,
            total: null,
          },
          error: null,
        });
        consumeEarlyFinish(jobId);
      } catch (e) {
        // Typically the memory-estimate refusal; the SourceBar offers force.
        set({ error: String(e) });
      }
    },

    cancelIndexing: async () => {
      const indexing = get().indexing;
      if (indexing) await api.cancelJob(indexing.jobId).catch(() => undefined);
    },

    // ----- fuzzy clustering (F24) ---------------------------------------------

    startClusterScan: async (spec) => {
      const meta = activeMeta();
      if (!meta || get().cluster.scanJobId != null) return;
      // Never pair a previous report with this scan's scope, even on failure.
      const pending = { ...initialCluster, scanScope: spec.scope };
      set({ cluster: pending });
      try {
        const jobId = await api.startClusterScan(meta.id, spec, meta.revision);
        if (get().cluster !== pending) return;
        set({ cluster: { ...pending, scanJobId: jobId } });
        consumeEarlyFinish(jobId);
      } catch (e) {
        if (get().cluster === pending) set({ cluster: { ...pending, error: String(e) } });
      }
    },

    cancelClusterScan: async () => {
      const jobId = get().cluster.scanJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    clearClusterReport: () => set({ cluster: initialCluster }),

    applyClusters: async (column, mapping, scope, expectedRevision) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        const updated = await api.applyValueClusters(
          meta.id,
          column,
          mapping,
          scope,
          expectedRevision,
        );
        reloadDoc(updated);
        // The document changed; the report is stale by definition.
        set({ cluster: initialCluster });
        return true;
      } catch (e) {
        set((s) => ({ cluster: { ...s.cluster, error: String(e) } }));
        return false;
      }
    },

    // ----- semantic data types (F26) -------------------------------------------

    startSemanticScan: async () => {
      const meta = activeMeta();
      if (!meta || get().semantic.scanJobId != null) return;
      const pending = { ...initialSemantic };
      set({ semantic: pending });
      try {
        const jobId = await api.startSemanticScan(meta.id, meta.revision);
        if (get().semantic !== pending) return;
        set({ semantic: { ...pending, scanJobId: jobId } });
        consumeEarlyFinish(jobId);
      } catch (e) {
        if (get().semantic === pending) set({ semantic: { ...pending, error: String(e) } });
      }
    },

    cancelSemanticScan: async () => {
      const jobId = get().semantic.scanJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    clearSemanticReport: () => set({ semantic: initialSemantic }),

    loadCachedSemanticReport: async () => {
      const meta = activeMeta();
      const semantic = get().semantic;
      if (!meta || semantic !== initialSemantic) return;
      const report = await api.getSemanticReport(meta.id).catch(() => null);
      if (report && get().activeId === meta.id && get().semantic === semantic) {
        set({ semantic: { ...semantic, report } });
      }
    },

    applySemanticFilter: async (column, semantic, keepValid, expectedRevision) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        const updated = await api.applySemanticFilter(
          meta.id,
          column,
          semantic,
          keepValid,
          expectedRevision,
        );
        reloadDoc(updated);
        return true;
      } catch (e) {
        set((s) => ({ semantic: { ...s.semantic, error: String(e) } }));
        return false;
      }
    },

    applySemanticAction: async (column, semantic, action, expectedRevision) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        const updated = await api.applySemanticAction(
          meta.id,
          column,
          semantic,
          action,
          expectedRevision,
        );
        reloadDoc(updated);
        // The document changed; the report is stale by definition.
        set((s) => ({ semantic: { ...s.semantic, report: null } }));
        return true;
      } catch (e) {
        set((s) => ({ semantic: { ...s.semantic, error: String(e) } }));
        return false;
      }
    },

    // ----- cross-column validation (F27) ---------------------------------------

    startCrossvalScan: async (rules) => {
      const meta = activeMeta();
      if (!meta || get().crossval.scanJobId != null) return;
      const pending = { ...initialCrossVal, rules };
      set({ crossval: pending });
      try {
        const jobId = await api.startCrossvalScan(meta.id, rules, meta.revision);
        if (get().crossval !== pending) return;
        set({ crossval: { ...pending, scanJobId: jobId } });
        consumeEarlyFinish(jobId);
      } catch (e) {
        if (get().crossval === pending) set({ crossval: { ...pending, error: String(e) } });
      }
    },

    cancelCrossvalScan: async () => {
      const jobId = get().crossval.scanJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    clearCrossvalReport: () => set({ crossval: initialCrossVal }),

    loadCachedCrossvalReport: async () => {
      const meta = activeMeta();
      const crossval = get().crossval;
      if (!meta || crossval.report || crossval.rules || crossval.scanJobId != null) return;
      const cached = await api.getCrossvalReport(meta.id).catch(() => null);
      if (cached && get().activeId === meta.id && get().crossval === crossval) {
        const [rules, report] = cached;
        set({ crossval: { ...crossval, rules, report } });
      }
    },

    applyCrossvalFilter: async (rule) => {
      const meta = activeMeta();
      const { rules, report } = get().crossval;
      if (!meta || !rules || !report) return false;
      try {
        const updated = await api.applyCrossvalFilter(meta.id, rules, rule, report.revision);
        reloadDoc(updated);
        return true;
      } catch (e) {
        set((s) => ({ crossval: { ...s.crossval, error: String(e) } }));
        return false;
      }
    },

    // ----- derived documents (F20–F23) -------------------------------------------

    trackDerive: (jobId, docId, kind) => {
      set({
        derive: { jobId, docId, kind, processed: 0, total: null, message: null },
        deriveError: null,
      });
      consumeEarlyFinish(jobId);
    },

    cancelDerive: async () => {
      const derive = get().derive;
      if (derive) await api.cancelJob(derive.jobId).catch(() => undefined);
    },

    // ----- sampling & partitioning (F48) -----------------------------------------

    trackSample: (jobId, docIds, destination) => {
      set({
        sample: { jobId, docIds, destination, processed: 0, total: null, message: null },
        sampleError: null,
      });
      consumeEarlyFinish(jobId);
    },

    cancelSample: async () => {
      const sample = get().sample;
      // A cancel removes any incomplete outputs (the backend cleans partial
      // exports and never registers derived docs until the whole job succeeds).
      if (sample) await api.cancelJob(sample.jobId).catch(() => undefined);
    },

    clearSampleError: () => set({ sampleError: null }),

    openSamplingDialog: (mode) => set({ samplingInitialMode: mode, activeModal: "sampling" }),

    // ----- batch recipes (F25) ---------------------------------------------------

    trackBatch: (jobId) => {
      set({
        batch: { jobId, processed: 0, total: null, message: null, report: null, error: null },
      });
      consumeEarlyFinish(jobId);
    },

    cancelBatch: async () => {
      const batch = get().batch;
      if (batch) await api.cancelJob(batch.jobId).catch(() => undefined);
    },

    clearBatch: () => set({ batch: null }),

    // ----- PII (F28) -------------------------------------------------------------

    startPiiScan: async (spec) => {
      const meta = activeMeta();
      if (!meta || get().pii.scanJobId != null) return;
      // Detector indexes in a report only refer to the scan that produced it.
      const pending = { ...initialPii, spec };
      set({ pii: pending });
      try {
        const jobId = await api.startPiiScan(meta.id, spec, meta.revision);
        if (get().pii !== pending) return;
        set({ pii: { ...pending, scanJobId: jobId } });
        consumeEarlyFinish(jobId);
      } catch (e) {
        if (get().pii === pending) set({ pii: { ...pending, error: String(e) } });
      }
    },

    cancelPiiScan: async () => {
      const jobId = get().pii.scanJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    clearPiiReport: () => set({ pii: initialPii }),

    // ----- follow mode (F19) -------------------------------------------------------

    startFollowFile: async (path) => {
      try {
        const meta = await api.startFollow(path);
        set((s) => ({
          ...switchOnOpen(s, meta.id),
          tabs: [...s.tabs, meta],
          followState: {
            ...s.followState,
            [meta.id]: {
              baselineRows: meta.totalRowCount,
              newRows: 0,
              paused: false,
              alert: null,
            },
          },
        }));
        pushRecent(path);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    toggleFollowPause: async (docId) => {
      const current = get().followState[docId];
      if (!current) return;
      const paused = !current.paused;
      try {
        await api.setFollowPaused(docId, paused);
        const { followState } = get();
        const latest = followState[docId];
        if (!latest) return;
        set({ followState: { ...followState, [docId]: { ...latest, paused } } });
      } catch (e) {
        if (get().followState[docId]) set({ error: String(e) });
      }
    },

    stopFollowing: async (docId) => {
      const source = get().tabs.find((tab) => tab.id === docId);
      if (!source || !get().followState[docId]) return;
      try {
        await api.stopFollow(docId);
        if (!get().followState[docId]) return;
        // Stop may detach the snapshot from its path. Keep the retry control
        // until the backend confirms the snapshot's actual metadata.
        const updated = await api.getMeta(docId);
        if (!get().followState[docId]) return;
        if (updated.follow) throw new Error("The document is still being followed.");
        reloadDoc(updated, source);
        set((s) => {
          const next = { ...s.followState };
          delete next[docId];
          return { followState: next };
        });
      } catch (e) {
        if (get().followState[docId]) set({ error: String(e) });
      }
    },

    handleFollowUpdate: (update) => {
      const { docId, totalRows, revision } = update;
      const { tabs, followState, activeId } = get();
      const current = followState[docId];
      const source = tabs.find((tab) => tab.id === docId);
      if (!current || !source?.follow) return;
      // Appends only grow the document. A cumulative count tolerates dropped,
      // reordered and duplicate events without ever counting a row twice.
      const newRows = totalRows - current.baselineRows;
      if (newRows <= current.newRows) return;
      set({ followState: { ...followState, [docId]: { ...current, newRows } } });
      if (revision <= source.revision) return;
      if (activeId !== docId && !source.filtered && revision === source.revision + 1) {
        reloadDoc({ ...source, totalRowCount: totalRows, rowCount: totalRows, revision }, source);
        return;
      }
      // Only the backend knows how many appended rows a live filter shows.
      void api
        .getMeta(docId)
        .then((updated) => {
          if (get().followState[docId]?.newRows !== newRows || !updated.follow) return;
          reloadDoc(updated, source);
        })
        .catch((e) => {
          if (get().followState[docId]?.newRows === newRows) set({ error: String(e) });
        });
    },

    handleFollowAlert: (alert) => {
      const current = get().followState[alert.docId];
      if (!current) return;
      set((s) => ({
        followState: {
          ...s.followState,
          [alert.docId]: { ...current, alert: alert.kind },
        },
      }));
    },

    // ----- crash recovery (F16) --------------------------------------------------

    setRecoverySessions: (sessions) => set({ recoverySessions: sessions }),

    adoptRecoveredDoc: (meta) =>
      set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta] })),

    setRecoveryEnabled: async (enabled) => {
      const settings: AppSettings = {
        ...(get().settings ?? { version: 1, profiles: [] }),
        recoveryEnabled: enabled,
      };
      try {
        await api.setSettings(settings);
        set({ settings });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    loadCachedPiiReport: async () => {
      const meta = activeMeta();
      const pii = get().pii;
      if (!meta || pii.report || pii.spec || pii.scanJobId != null) return;
      const cached = await api.getPiiReport(meta.id).catch(() => null);
      if (cached && get().activeId === meta.id && get().pii === pii) {
        const [spec, report] = cached;
        set((s) => ({ pii: { ...s.pii, spec, report } }));
      }
    },

    // ----- outlier finder (F30) --------------------------------------------------

    startOutlierScan: async (spec) => {
      const meta = activeMeta();
      if (!meta || get().outlier.scanJobId != null) return;
      // Immediately retire the previous report, including during job startup.
      const pending = { ...initialOutlier, spec };
      set({ outlier: pending });
      try {
        const jobId = await api.startOutlierScan(meta.id, spec, meta.revision);
        if (get().outlier !== pending) return;
        set({ outlier: { ...pending, scanJobId: jobId } });
        consumeEarlyFinish(jobId);
      } catch (e) {
        if (get().outlier === pending) set({ outlier: { ...pending, error: String(e) } });
      }
    },

    cancelOutlierScan: async () => {
      const jobId = get().outlier.scanJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    clearOutlierReport: () => set({ outlier: initialOutlier }),

    loadCachedOutlierReport: async () => {
      const meta = activeMeta();
      const outlier = get().outlier;
      if (!meta || outlier.report || outlier.spec || outlier.scanJobId != null) return;
      const cached = await api.getOutlierReport(meta.id).catch(() => null);
      if (cached && get().activeId === meta.id && get().outlier === outlier) {
        const [spec, report] = cached;
        set((s) => ({ outlier: { ...s.outlier, spec, report } }));
      }
    },

    applyOutlierFilter: async () => {
      const meta = activeMeta();
      const { spec, report } = get().outlier;
      if (!meta || !spec || !report) return false;
      try {
        const updated = await api.applyOutlierFilter(meta.id, spec, report.revision);
        return reloadDoc(updated, meta);
      } catch (e) {
        if (get().activeId === meta.id && get().outlier.report === report) {
          set((s) => ({ outlier: { ...s.outlier, error: String(e) } }));
        } else set({ error: String(e) });
        return false;
      }
    },

    // ----- conditional highlighting (F42) ----------------------------------------

    loadHighlightRules: async () => {
      const id = get().activeId;
      if (id == null) {
        set({ highlight: initialHighlight });
        return;
      }
      try {
        const rules = await api.highlightListRules(id);
        // A tab switch may have raced this fetch — only adopt for the live doc.
        if (get().activeId !== id) return;
        set((s) => ({ highlight: { ...s.highlight, rules, loaded: true } }));
        await get().loadHighlightCounts();
      } catch (e) {
        set({ error: String(e) });
      }
    },

    loadHighlightCounts: async () => {
      const id = get().activeId;
      if (id == null) return;
      try {
        const pairs = await api.highlightCounts(id);
        if (get().activeId !== id) return;
        const counts: Record<string, number> = {};
        for (const [ruleId, count] of pairs) counts[ruleId] = count;
        set((s) => ({ highlight: { ...s.highlight, counts } }));
      } catch {
        // Counts are advisory; a failure leaves the last value in place.
      }
    },

    upsertHighlightRule: async (rule) => {
      const id = get().activeId;
      if (id == null) return;
      try {
        await api.highlightUpsertRule(id, rule);
        // Reflect the new/changed rule locally (append or replace by id).
        set((s) => {
          const rules = s.highlight.rules.some((r) => r.id === rule.id)
            ? s.highlight.rules.map((r) => (r.id === rule.id ? rule : r))
            : [...s.highlight.rules, rule];
          return {
            highlight: { ...s.highlight, rules, loaded: true },
            highlightVersion: s.highlightVersion + 1,
          };
        });
        await get().loadHighlightCounts();
      } catch (e) {
        // A validation failure means the rule was NOT stored — surface it and
        // re-sync from the backend so the mirror never drifts.
        set({ error: String(e) });
        await get().loadHighlightRules();
      }
    },

    deleteHighlightRule: async (ruleId) => {
      const id = get().activeId;
      if (id == null) return;
      try {
        await api.highlightDeleteRule(id, ruleId);
        set((s) => ({
          highlight: {
            ...s.highlight,
            rules: s.highlight.rules.filter((r) => r.id !== ruleId),
          },
          highlightVersion: s.highlightVersion + 1,
        }));
        await get().loadHighlightCounts();
      } catch (e) {
        set({ error: String(e) });
      }
    },

    setHighlightRules: async (rules) => {
      const id = get().activeId;
      if (id == null) return;
      try {
        await api.highlightSetRules(id, rules);
        set((s) => ({
          highlight: { ...s.highlight, rules, loaded: true },
          highlightVersion: s.highlightVersion + 1,
        }));
        await get().loadHighlightCounts();
      } catch (e) {
        set({ error: String(e) });
        await get().loadHighlightRules();
      }
    },

    clearHighlightRules: async () => {
      const id = get().activeId;
      if (id == null) return;
      try {
        await api.highlightClear(id);
        set((s) => ({
          highlight: { ...s.highlight, rules: [], counts: {} },
          highlightVersion: s.highlightVersion + 1,
        }));
      } catch (e) {
        set({ error: String(e) });
      }
    },

    exportHighlightReport: async (format, scope) => {
      const meta = activeMeta();
      if (!meta) return;
      const chosen = await saveFileDialog({
        defaultPath: `${meta.fileName || "highlights"}.matches.${format}`,
        filters: [
          format === "json"
            ? { name: "JSON", extensions: ["json"] }
            : { name: "CSV", extensions: ["csv"] },
          { name: "All files", extensions: ["*"] },
        ],
      });
      if (!chosen) return;
      set((s) => ({ highlight: { ...s.highlight, reportError: null } }));
      try {
        const jobId = await api.startHighlightReport(meta.id, chosen, format, scope, meta.revision);
        const finished = await awaitJob(jobId);
        if (finished.status === "failed") {
          set((s) => ({
            highlight: {
              ...s.highlight,
              reportError: finished.error ?? "match report export failed",
            },
          }));
        }
      } catch (e) {
        set((s) => ({ highlight: { ...s.highlight, reportError: String(e) } }));
      }
    },

    // ----- explicit schemas & typed columns (F31) --------------------------------

    openSchemaDialog: (col) => set({ schemaDialogColumn: col ?? null, activeModal: "schema" }),

    loadSchema: async () => {
      const meta = activeMeta();
      if (!meta) {
        set({ schemaInfo: null });
        return;
      }
      try {
        const info = await api.getSchema(meta.id);
        // A tab switch may have landed during the await; don't cross-install.
        if (get().activeId === meta.id) set({ schemaInfo: info });
      } catch {
        // A schema fetch failure is non-fatal: badges/formatting stay off.
      }
    },

    setColumnSchema: async (schema) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        const info = await api.setColumnSchema(meta.id, schema);
        // Schema edits never dirty the document (metadata only); just refresh
        // the schema so the grid repaints declared badges + display formats.
        if (get().activeId === meta.id) set({ schemaInfo: info });
        // The declared type re-derives any open column profile (typed stats,
        // inferredKind, null exclusion), which the backend keys on the schema
        // revision — re-request so the explorer panel repaints, not stale.
        void get().refreshExplorerProfile();
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    removeColumnSchema: async (columnId) => {
      const meta = activeMeta();
      if (!meta) return;
      try {
        const info = await api.removeColumnSchema(meta.id, columnId);
        if (get().activeId === meta.id) set({ schemaInfo: info });
        void get().refreshExplorerProfile();
      } catch (e) {
        set({ error: String(e) });
      }
    },

    inferAndApplySchema: async () => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        // Inference is a full-document scan (every column, every candidate
        // type) — run it as a cancellable job, then apply the entries.
        const jobId = await api.startInferSchema(meta.id, meta.revision);
        set({ schemaScan: { jobId, kind: "infer", columnId: null, processed: 0, total: null } });
        consumeEarlyFinish(jobId);
        const finished = await awaitJob(jobId);
        set({ schemaScan: null });
        if (finished.status !== "done") {
          if (finished.status === "failed") {
            set({ error: finished.error ?? "schema inference failed" });
          }
          return false;
        }
        const inferred = await api.takeInferredSchema(meta.id);
        if (!inferred) return false;
        // Apply each inferred entry (cheap, non-dirty, non-undoable metadata).
        for (const entry of Object.values(inferred.columns)) {
          await api.setColumnSchema(meta.id, entry);
        }
        const info = await api.getSchema(meta.id);
        if (get().activeId === meta.id) set({ schemaInfo: info });
        void get().refreshExplorerProfile();
        return true;
      } catch (e) {
        set({ schemaScan: null, error: String(e) });
        return false;
      }
    },

    importSchemaFromFile: async () => {
      const meta = activeMeta();
      if (!meta) return null;
      const chosen = await openFileDialog({
        filters: [{ name: "Schema JSON", extensions: ["json"] }],
      });
      if (typeof chosen !== "string") return null;
      try {
        const outcome = await api.importSchema(meta.id, chosen);
        if (get().activeId === meta.id) set({ schemaInfo: outcome.info });
        const applied = `Applied ${outcome.applied} column schema${outcome.applied === 1 ? "" : "s"}`;
        return outcome.skippedUnknown.length > 0
          ? `${applied}; skipped ${outcome.skippedUnknown.length} entr${
              outcome.skippedUnknown.length === 1 ? "y" : "ies"
            } for columns not in this document.`
          : `${applied}.`;
      } catch (e) {
        set({ error: String(e) });
        return null;
      }
    },

    exportSchemaToFile: async () => {
      const meta = activeMeta();
      if (!meta) return;
      const base = (meta.fileName || "schema").replace(/\.[^.]+$/, "");
      const chosen = await saveFileDialog({
        defaultPath: `${base}.schema.json`,
        filters: [{ name: "Schema JSON", extensions: ["json"] }],
      });
      if (!chosen) return;
      try {
        await api.exportSchema(meta.id, chosen);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    runSchemaInvalidSamples: async (columnId, maxSamples) => {
      const meta = activeMeta();
      if (!meta) return null;
      try {
        const jobId = await api.startSchemaInvalidSamples(
          meta.id,
          columnId,
          maxSamples,
          meta.revision,
        );
        set({ schemaScan: { jobId, kind: "invalid", columnId, processed: 0, total: null } });
        consumeEarlyFinish(jobId);
        const finished = await awaitJob(jobId);
        set({ schemaScan: null });
        if (finished.status !== "done") {
          if (finished.status === "failed") set({ error: finished.error ?? "scan failed" });
          return null;
        }
        const report = await api.takeSchemaInvalidSamples(meta.id);
        // Defensive: the cache is keyed by document, so verify the report is
        // for the column we asked about before surfacing it.
        return report && report.columnId === columnId ? report : null;
      } catch (e) {
        set({ schemaScan: null, error: String(e) });
        return null;
      }
    },

    runSchemaConvertPreview: async (columnId, maxSamples) => {
      const meta = activeMeta();
      if (!meta) return null;
      try {
        const jobId = await api.startConvertColumnPreview(
          meta.id,
          columnId,
          maxSamples,
          meta.revision,
        );
        set({ schemaScan: { jobId, kind: "preview", columnId, processed: 0, total: null } });
        consumeEarlyFinish(jobId);
        const finished = await awaitJob(jobId);
        set({ schemaScan: null });
        if (finished.status !== "done") {
          if (finished.status === "failed") set({ error: finished.error ?? "preview failed" });
          return null;
        }
        const preview = await api.takeConvertColumnPreview(meta.id);
        return preview && preview.columnId === columnId ? preview : null;
      } catch (e) {
        set({ schemaScan: null, error: String(e) });
        return null;
      }
    },

    cancelSchemaScan: async () => {
      const scan = get().schemaScan;
      if (scan) await api.cancelJob(scan.jobId).catch(() => undefined);
    },

    applyColumnConversion: async (columnId, expectedRevision, expectedSchemaRevision) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        const jobId = await api.convertColumnApply(
          meta.id,
          columnId,
          expectedRevision,
          expectedSchemaRevision,
        );
        set({ schemaConvert: { jobId, columnId, processed: 0, total: null } });
        consumeEarlyFinish(jobId);
        const finished = await awaitJob(jobId);
        set({ schemaConvert: null });
        if (finished.status !== "done") {
          if (finished.status === "failed") {
            set({ error: finished.error ?? "conversion failed" });
          }
          return false;
        }
        const updated = await api.getMeta(meta.id);
        reloadDoc(updated);
        // The document revision moved; keep the badge/formatting schema fresh.
        void get().loadSchema();
        return true;
      } catch (e) {
        set({ schemaConvert: null, error: String(e) });
        return false;
      }
    },

    cancelColumnConversion: async () => {
      const convert = get().schemaConvert;
      if (convert) await api.cancelJob(convert.jobId).catch(() => undefined);
    },

    // ----- data dictionary (F38) ---------------------------------------------

    openDictionaryDialog: (col) =>
      set({ dictionaryDialogColumn: col ?? null, activeModal: "dictionary" }),

    loadDictionary: async () => {
      const meta = activeMeta();
      if (!meta) {
        set({ dictionaryView: null });
        return;
      }
      try {
        const view = await api.getDictionary(meta.id);
        // A tab switch may have landed during the await; don't cross-install.
        if (get().activeId === meta.id) set({ dictionaryView: view });
      } catch {
        // A dictionary fetch failure is non-fatal: header tooltips stay off.
      }
    },

    setDictionaryField: async (field) => {
      const meta = activeMeta();
      const view = get().dictionaryView;
      if (!meta || !view) return false;
      try {
        // Guarded by the metadata revision the current view was taken at; a
        // documentation edit never dirties the document or moves `revision`.
        const next = await api.setDictionaryField(meta.id, field, view.dictionaryRevision);
        // Sensitivity flags are part of the PII report but dictionary edits
        // do not advance the document revision used to check its freshness.
        if (get().activeId === meta.id) set({ dictionaryView: next, pii: { ...initialPii } });
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    removeDictionaryField: async (columnId) => {
      const meta = activeMeta();
      const view = get().dictionaryView;
      if (!meta || !view) return false;
      try {
        const next = await api.removeDictionaryField(meta.id, columnId, view.dictionaryRevision);
        if (get().activeId === meta.id) set({ dictionaryView: next, pii: { ...initialPii } });
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    discardDictionaryOrphans: async () => {
      const meta = activeMeta();
      const view = get().dictionaryView;
      if (!meta || !view) return false;
      try {
        const next = await api.discardDictionaryOrphans(meta.id, view.dictionaryRevision);
        if (get().activeId === meta.id) set({ dictionaryView: next });
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    exportDictionaryToFile: async (format) => {
      const meta = activeMeta();
      if (!meta) return;
      const base = (meta.fileName || "dictionary").replace(/\.[^.]+$/, "");
      const ext = format === "json" ? "json" : format === "markdown" ? "md" : "csv";
      const filterName =
        format === "json"
          ? "Dictionary JSON"
          : format === "markdown"
            ? "Markdown documentation"
            : "CSV documentation";
      const chosen = await saveFileDialog({
        defaultPath: `${base}.dictionary.${ext}`,
        filters: [{ name: filterName, extensions: [ext] }],
      });
      if (!chosen) return;
      try {
        await api.exportDictionary(meta.id, chosen, format);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    pickDictionaryImportFile: async () => {
      const chosen = await openFileDialog({
        filters: [{ name: "Dictionary JSON", extensions: ["json"] }],
      });
      return typeof chosen === "string" ? chosen : null;
    },

    previewDictionaryImport: async (path, matchBy) => {
      const meta = activeMeta();
      if (!meta) return null;
      try {
        // Read-only: nothing changes until the user resolves conflicts + applies.
        return await api.previewDictionaryImport(meta.id, path, matchBy);
      } catch (e) {
        set({ error: String(e) });
        return null;
      }
    },

    applyDictionaryImport: async (path, matchBy, resolution, expectedDictionaryRevision) => {
      const meta = activeMeta();
      if (!meta) return null;
      try {
        // Guard with the revision the PLAN was computed against — not the live
        // view — so a documentation edit landed after the preview (which bumps
        // the dictionary revision) makes the backend reject this stale apply
        // instead of silently overwriting the fresher edit.
        const outcome = await api.applyDictionaryImport(
          meta.id,
          path,
          matchBy,
          resolution,
          expectedDictionaryRevision,
        );
        if (get().activeId === meta.id) {
          set({ dictionaryView: outcome.view, pii: { ...initialPii } });
        }
        return outcome;
      } catch (e) {
        set({ error: String(e) });
        return null;
      }
    },

    // ----- row bookmarks, tags & notes (F40) ---------------------------------

    loadAnnotations: async () => {
      const meta = activeMeta();
      if (!meta) {
        set({ annotationsView: null });
        return;
      }
      try {
        // Reads the registry and re-resolves against the current view; a tab
        // switch may have landed during the await, so don't cross-install.
        const view = await api.annotationsView(meta.id);
        if (get().activeId === meta.id) set({ annotationsView: view });
      } catch {
        // Non-fatal: the grid simply shows no indicators until the next load.
      }
    },

    hydrateAnnotationsFromSidecar: async (docId, sourcePath) => {
      try {
        // With a project open (or one mid-open — `projectOpenPending` spans the
        // whole queued open, including deferred pauses), the project's
        // `annotations` section is authoritative — never let the per-source
        // sidecar clobber it (F40 migration rule: the project absorbs the
        // sidecar on save). Fall back to a plain registry view so the grid
        // indicators still refresh without reading — or overwriting — the
        // sidecar.
        const useSidecar = !!sourcePath && !get().projectOpenPending && !get().project;
        const view = useSidecar
          ? await api.annotationsLoadSidecar(docId, sourcePath as string)
          : await api.annotationsView(docId);
        if (get().activeId === docId) set({ annotationsView: view });
      } catch {
        // A malformed/absent sidecar must never block opening the file.
      }
    },

    setAnnotationsPanelOpen: (open) => {
      set((s) => ({
        annotationsPanelOpen: open,
        diagnosticsOpen: open ? false : s.diagnosticsOpen,
        changesOpen: open ? false : s.changesOpen,
        explorer: open ? { ...s.explorer, open: false } : s.explorer,
        facets: open ? { ...s.facets, open: false } : s.facets,
        // One side panel at a time — the record form (F41) shares the rail.
        recordFormOpen: open ? false : s.recordFormOpen,
      }));
      if (open) void get().loadAnnotations();
    },

    applyRowMarks: async (displayRows, patch) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view || displayRows.length === 0) return false;
      let rev = view.annotationsRevision;
      let next = view;
      try {
        // Each edit bumps the annotations revision, so thread it across the
        // batch. A mid-batch failure leaves the store ahead of our revision;
        // resync by reloading.
        for (const row of displayRows) {
          next = await api.annotationsEditRow(meta.id, row, patch, rev);
          rev = next.annotationsRevision;
        }
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        void get().loadAnnotations();
        return false;
      }
    },

    setRowNote: async (displayRow, text) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        // author = null: the backend fills the store's configured default.
        const next = await api.annotationsSetRowNote(
          meta.id,
          displayRow,
          text,
          null,
          view.annotationsRevision,
        );
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    setCellNote: async (displayRow, columnId, text) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        const next = await api.annotationsSetCellNote(
          meta.id,
          displayRow,
          columnId,
          text,
          null,
          view.annotationsRevision,
        );
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    defineAnnotationTag: async (tag) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        const next = await api.annotationsDefineTag(meta.id, tag, view.annotationsRevision);
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    removeAnnotationTag: async (name) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        const next = await api.annotationsRemoveTag(meta.id, name, view.annotationsRevision);
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    removeAnnotation: async (handle) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        const next = await api.annotationsRemoveRow(meta.id, handle, view.annotationsRevision);
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    discardAnnotationOrphans: async () => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        const next = await api.annotationsDiscardOrphans(meta.id, view.annotationsRevision);
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    setAnnotationAuthor: async (author) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        const next = await api.annotationsSetAuthor(meta.id, author, view.annotationsRevision);
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    setAnnotationKeySpec: async (keySpec) => {
      const meta = activeMeta();
      const view = get().annotationsView;
      if (!meta || !view) return false;
      try {
        const next = await api.annotationsSetKeySpec(meta.id, keySpec, view.annotationsRevision);
        if (get().activeId === meta.id) set({ annotationsView: next });
        await persistAnnotationSidecar(meta.id, meta.path);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    applyAnnotationFilter: async (predicate) => {
      const meta = activeMeta();
      if (!meta) return;
      try {
        // Integrates with the existing row-filter view; only MATCHED rows are
        // filtered onto (the backend refuses to filter onto uncertain rows).
        const updated = await api.applyAnnotationFilter(meta.id, predicate, meta.revision);
        reloadDoc(updated);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    previewTagToColumn: async (tag) => {
      const meta = activeMeta();
      if (!meta) return null;
      try {
        return await api.previewTagToColumn(meta.id, tag);
      } catch (e) {
        set({ error: String(e) });
        return null;
      }
    },

    applyTagToColumn: async (preview, target) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        // One undoable document op; the notes themselves are untouched. The
        // grid reload re-resolves the annotations against the new structure.
        const updated = await api.applyTagToColumn(
          meta.id,
          preview.tag,
          target,
          preview.revision,
          preview.annotationsRevision,
        );
        reloadDoc(updated);
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    exportAnnotationsToFile: async (format) => {
      const meta = activeMeta();
      if (!meta) return;
      const ext = format === "json" ? "json" : "csv";
      const chosen = await saveFileDialog({
        defaultPath: annotationExportName(meta.fileName || "annotations", ext),
        filters: [
          { name: format === "json" ? "Annotations JSON" : "Annotations CSV", extensions: [ext] },
        ],
      });
      if (typeof chosen !== "string") return;
      try {
        await api.exportAnnotations(meta.id, chosen, format);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    openRowNoteEditor: (displayRow, label, initialText = "") =>
      set({ annotationNoteTarget: { displayRow, columnId: null, label, initialText } }),
    openCellNoteEditor: (displayRow, columnId, label, initialText = "") =>
      set({ annotationNoteTarget: { displayRow, columnId, label, initialText } }),
    closeNoteEditor: () => set({ annotationNoteTarget: null }),
    openTagPicker: (displayRows) => set({ annotationTagTarget: { displayRows } }),
    closeTagPicker: () => set({ annotationTagTarget: null }),
    openTagToColumn: (tag) => set({ tagToColumnTag: tag, activeModal: "tagToColumn" }),
    closeTagToColumn: () => set({ tagToColumnTag: null, activeModal: null }),

    // ----- compressed files (F17) --------------------------------------------

    startArchiveExtract: async (path, entry, allowLarge) => {
      if (get().indexing || startingOpen) return;
      startingOpen = true;
      try {
        const started = await api.startArchiveExtract(path, entry, allowLarge);
        set({
          indexing: {
            jobId: started.jobId,
            docId: 0,
            kind: "archiveExtract",
            path,
            processed: 0,
            total: null, // decompressed size is unknown up front
            archiveToken: started.token,
            archiveEntry: entry,
          },
        });
        consumeEarlyFinish(started.jobId);
      } catch (e) {
        set({ error: String(e) });
      } finally {
        finishStartingOpen();
      }
    },

    pickArchiveEntry: async (entry) => {
      const pick = get().archivePick;
      if (!pick) return;
      set({ archivePick: null });
      await get().startArchiveExtract(pick.path, entry, false);
    },

    dismissArchivePick: () => {
      set({ archivePick: null });
      // The paused source was skipped; move a queued project open along.
      void pumpProjectOpen();
    },

    confirmArchiveLarge: async () => {
      const confirm = get().archiveLargeConfirm;
      if (!confirm) return;
      set({ archiveLargeConfirm: null });
      await get().startArchiveExtract(confirm.path, confirm.entry, true);
    },

    dismissArchiveLarge: () => {
      set({ archiveLargeConfirm: null });
      void pumpProjectOpen();
    },

    applyDocumentUpdate: (source, updated) => reloadDoc(updated, source),

    newDoc: async () => {
      try {
        const meta = await api.newDocument(50, 4);
        set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta] }));
      } catch (e) {
        set({ error: String(e) });
      }
    },

    closeTab: async (id) => {
      if (get().saving) {
        set({ error: "Wait for the save to finish before closing a tab." });
        return;
      }
      const pending = get().pendingCellEdits(id);
      if (pending && !(await pending)) return;
      const tab = get().tabs.find((t) => t.id === id);
      if (!tab) return;
      try {
        if (hasUnsavedChanges(get(), tab)) {
          const draft = recordForTab(get(), id)?.draft;
          const ok = await ask(`Discard unsaved changes to “${tab.fileName}”?`, {
            title: "Unsaved changes",
            kind: "warning",
          });
          if (!ok || recordForTab(get(), id)?.draft !== draft) return;
        }
        await api.closeDocument(id, tab.revision);
      } catch (e) {
        set({ error: String(e) });
        return;
      }
      set((s) => {
        const tabs = s.tabs.filter((t) => t.id !== id);
        const closingActive = s.activeId === id;
        const nextActive = closingActive
          ? tabs.length
            ? tabs[tabs.length - 1].id
            : null
          : s.activeId;
        // Switch first (snapshots the outgoing active state), then drop every
        // trace of the closed document's transient state.
        const patch = closingActive ? switchPatch({ ...s, tabs } as Store, nextActive) : {};
        const uiStates = { ...(patch.uiStates ?? s.uiStates) };
        delete uiStates[id];
        const diagnostics = { ...s.diagnostics };
        delete diagnostics[id];
        const followState = { ...s.followState };
        delete followState[id];
        const ignoredFingerprints = { ...s.ignoredFingerprints };
        delete ignoredFingerprints[id];
        // Only invalidate the grid cache when the active document actually
        // changed; closing a background tab must not refetch the active grid.
        return {
          ...patch,
          tabs,
          activeId: nextActive,
          closedPaths:
            tab.path && !tab.archive
              ? [tab.path, ...s.closedPaths.filter((p) => pathKey(p) !== pathKey(tab.path!))].slice(
                  0,
                  MAX_RECENT,
                )
              : s.closedPaths,
          uiStates,
          diagnostics,
          followState,
          ignoredFingerprints,
          externalPrompt: s.externalPrompt?.docId === id ? null : s.externalPrompt,
          profileSuggestion: s.profileSuggestion?.docId === id ? null : s.profileSuggestion,
          dataVersion: closingActive ? s.dataVersion + 1 : s.dataVersion,
        };
      });
    },

    setHeaderMode: (hasHeader) => mutate((id) => api.setHeaderMode(id, hasHeader)),

    // The dirty flag and revision only change when Rust replies. Keep a
    // completion signal for Save and Close without swallowing caller errors.
    trackEdit: (id, operation) => {
      const done = operation.then(
        () => true,
        () => false,
      );
      cellEdits.set(done, id);
      void done.then(() => cellEdits.delete(done));
      return operation;
    },

    pendingCellEdits: (docId) => {
      const pending = [...cellEdits].filter(([, id]) => docId == null || id === docId);
      if (pending.length === 0) return;
      return Promise.all(pending.map(([edit]) => edit)).then((ok) => ok.every(Boolean));
    },

    setCell: async (row, col, value) => {
      const id = get().activeId;
      if (id == null) return false;
      try {
        const meta = await get().trackEdit(id, api.setCell(id, row, col, value));
        refreshMeta(meta);
        return true;
      } catch (e) {
        // Repaint the original value if strict validation rejects an
        // optimistic inline edit. Only the originating grid is affected.
        set({ error: String(e) });
        if (id === get().activeId) get().invalidateGrid();
        return false;
      }
    },
    pasteBlock: async (row, col, block) => {
      const meta = activeMeta();
      if (!meta || meta.follow || meta.backing === "indexedReadOnly") return;
      const layout = get().columnLayout;
      const columns = layoutIsTrivial(layout)
        ? undefined
        : projectColumns(meta.columnIds, layout).physical;
      // Propagate validation failures to the native clipboard operation so
      // a save waiting on its initial read also observes the rejection.
      const updated = await get().trackEdit(
        meta.id,
        api.paste(meta.id, row, col, block, columns, meta.revision),
      );
      reloadDoc(updated, meta);
    },
    insertRows: (at, count) => mutate((id) => api.insertRows(id, at, count)),
    deleteRows: (indices) => mutate((id) => api.deleteRows(id, indices)),
    moveRow: (from, to) => mutate((id) => api.moveRow(id, from, to)),
    insertColumn: (at, name) => {
      // Keep the frozen boundary on the same logical columns.
      set((s) => ({
        frozenColumnCount: at < s.frozenColumnCount ? s.frozenColumnCount + 1 : s.frozenColumnCount,
      }));
      return mutate((docId) => api.insertColumn(docId, at, name));
    },
    deleteColumns: (indices) => {
      set((s) => {
        const removedBelow = indices.filter((c) => c < s.frozenColumnCount).length;
        return {
          frozenColumnCount: Math.max(0, s.frozenColumnCount - removedBelow),
        };
      });
      return mutate((docId) => api.deleteColumns(docId, indices));
    },
    renameColumn: (col, name) => mutate((id) => api.renameColumn(id, col, name)),
    sortBy: (keys) => mutate((id) => api.sort(id, keys)),
    undo: () => mutate((id) => api.undo(id)),
    redo: () => mutate((id) => api.redo(id)),

    saveActive: async (saveAs, exportOptions) => {
      const id = get().activeId;
      if (id == null || get().saving) return;
      set({ busy: true, saving: "active" });
      try {
        await saveDocById(id, saveAs, exportOptions);
      } finally {
        set({ busy: false, saving: null });
      }
    },

    saveAllTabs: () => saveChangedTabs(),

    // ----- find / replace -------------------------------------------------

    setFindOpen: (open) =>
      set((s) => ({
        find: {
          ...s.find,
          open,
          focusRequest: open ? (s.find.focusRequest ?? 0) + 1 : undefined,
          reveal: undefined,
          matches: open ? s.find.matches : [],
          resultFor: open ? s.find.resultFor : undefined,
        },
      })),

    updateFind: (patch) =>
      set((s) => {
        const find = { ...s.find, ...patch };
        if (
          find.query !== s.find.query ||
          find.regex !== s.find.regex ||
          find.caseSensitive !== s.find.caseSensitive ||
          find.wholeCell !== s.find.wholeCell ||
          find.inSelection !== s.find.inSelection
        ) {
          find.matches = [];
          find.resultFor = undefined;
          find.reveal = undefined;
          find.index = 0;
        }
        return { find };
      }),

    runFind: async (after) => {
      const meta = activeMeta();
      const { find } = get();
      if (!meta || !find.query) {
        set({ find: { ...find, matches: [], index: 0, resultFor: undefined } });
        return;
      }
      const { id } = meta;
      const source = searchSource(meta, find);
      const options = findOptions(find, source);
      if (!options) return;
      if (meta.backing === "indexedReadOnly") options.limit = INDEXED_FIND_LIMIT;
      // Let a slow read finish. Only the query that is still current gets
      // to start another scan for this document.
      while (searches.has(id)) {
        await searches.get(id)!.catch(() => undefined); // its caller reports the failure
        if (!currentSearch(id, find, source)) return;
      }
      try {
        const scan = api.find(id, options);
        searches.set(id, scan);
        const matches = await scan;
        if (!currentSearch(id, find, source)) return;
        // A background refresh (an edit or Follow update) must not move the
        // viewport or change which cell the user is editing.
        const refresh = !after && !!find.resultFor;
        const anchor = after ?? matchAt(find.matches, find.index);
        const index = anchor ? matchIndexFrom(matches, anchor, refresh ? "atOrAfter" : "after") : 0;
        const reveal = refresh ? undefined : matchAt(matches, index);
        set((s) => ({ find: { ...s.find, matches, index, resultFor: source, reveal } }));
      } catch (e) {
        if (currentSearch(id, find, source))
          set({
            error: String(e),
            find: { ...get().find, matches: [], index: 0, resultFor: undefined },
          });
      } finally {
        searches.delete(id);
      }
    },

    gotoMatch: (delta) =>
      set((s) => {
        const n = matchCount(s.find.matches);
        if (n === 0 || !currentFindMatches(s)) return s;
        const index = (s.find.index + delta + n) % n;
        return { find: { ...s.find, index, reveal: { ...matchAt(s.find.matches, index)! } } };
      }),

    replaceCurrent: async () => {
      const meta = activeMeta();
      const { find } = get();
      const match = matchAt(find.matches, find.index);
      if (!meta || !match || !find.query) return;
      const source = searchSource(meta, find);
      const options = findOptions(find, source);
      if (!options) return;
      const rect = options.selection;
      if (
        !currentFindMatches(get()) ||
        (rect &&
          (match.row < rect.y ||
            match.row >= rect.y + rect.height ||
            (options.columns
              ? !options.columns.includes(match.col)
              : match.col < rect.x || match.col >= rect.x + rect.width)))
      ) {
        set({ find: { ...find, matches: [], index: 0, resultFor: undefined } });
        return;
      }
      try {
        // Replace just this hit. Its physical column is already known.
        const cell = { x: match.col, y: match.row, width: 1, height: 1 };
        const result = await get().trackEdit(
          meta.id,
          api.replaceAll(
            meta.id,
            { ...options, selection: cell, columns: undefined },
            find.replacement,
          ),
        );
        if (result.replaced > 0) reloadDoc(result.meta);
        if (currentSearch(meta.id, find, { ...source, revision: result.meta.revision }))
          await get().runFind(match);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    replaceAllMatches: async () => {
      const meta = activeMeta();
      const { find } = get();
      if (!meta || !find.query) return;
      const source = searchSource(meta, find);
      const options = findOptions(find, source);
      if (!options) return;
      try {
        const result = await get().trackEdit(
          meta.id,
          api.replaceAll(meta.id, options, find.replacement),
        );
        reloadDoc(result.meta);
        if (!currentSearch(meta.id, find, { ...source, revision: result.meta.revision })) return;
        set((s) => ({ find: { ...s.find, matches: [], index: 0, resultFor: undefined } }));
      } catch (e) {
        set({ error: String(e) });
      }
    },

    // ----- filter ---------------------------------------------------------

    setFilterOpen: (open) => set((s) => ({ filter: { ...s.filter, open } })),

    updateFilterSpec: (spec) => set((s) => ({ filter: { ...s.filter, spec } })),

    // Applying/clearing a filter changes the visible row set, so both go through
    // reloadDoc (bumping dataVersion) to refetch the grid against the new view.
    applyFilter: async (spec) => {
      set((s) => ({ filter: { ...s.filter, spec } }));
      await mutate((id) => api.setFilter(id, spec));
    },

    clearFilter: () => mutate((id) => api.clearFilter(id)),

    // ----- diagnostics ------------------------------------------------------

    setDiagnosticsOpen: (open) =>
      set((s) => ({
        diagnosticsOpen: open,
        // The side area shows one panel at a time.
        changesOpen: open ? false : s.changesOpen,
        explorer: open ? { ...s.explorer, open: false } : s.explorer,
        facets: open ? { ...s.facets, open: false } : s.facets,
        annotationsPanelOpen: open ? false : s.annotationsPanelOpen,
        recordFormOpen: open ? false : s.recordFormOpen,
      })),

    setChangesOpen: (open) =>
      set((s) => ({
        changesOpen: open,
        diagnosticsOpen: open ? false : s.diagnosticsOpen,
        explorer: open ? { ...s.explorer, open: false } : s.explorer,
        facets: open ? { ...s.facets, open: false } : s.facets,
        annotationsPanelOpen: open ? false : s.annotationsPanelOpen,
        recordFormOpen: open ? false : s.recordFormOpen,
      })),

    // ----- record form (F41) ------------------------------------------------

    setRecordFormOpen: (open) =>
      set((s) => {
        const meta = s.tabs.find((t) => t.id === s.activeId);
        // Clamp the remembered record into the current visible range on open,
        // so a filter applied since it was last shown can't strand the form.
        const row = clampRecord(s.record.row, meta?.rowCount ?? 0) ?? 0;
        // If the row had to move, its draft no longer belongs to the shown
        // record — drop it; an unchanged row keeps its draft across a reopen.
        const record = !open
          ? s.record
          : row === s.record.row
            ? { ...s.record, row }
            : { ...s.record, row, draft: {}, draftRevision: null };
        return {
          recordFormOpen: open,
          record,
          // One side panel at a time.
          changesOpen: open ? false : s.changesOpen,
          diagnosticsOpen: open ? false : s.diagnosticsOpen,
          explorer: open ? { ...s.explorer, open: false } : s.explorer,
          facets: open ? { ...s.facets, open: false } : s.facets,
          annotationsPanelOpen: open ? false : s.annotationsPanelOpen,
        };
      }),

    setRecordRow: (row) =>
      set((s) => ({
        // Moving to another record always starts clean — a draft belongs to the
        // record it was made on; the caller resolves it (save/discard) first.
        record: { ...s.record, row, draft: {}, draftRevision: null },
      })),

    setRecordDraftField: (col, value, original) =>
      set((s) => {
        const draft = { ...s.record.draft, [col]: value };
        // During a pending commit, returning to the old value is a new edit.
        if (value === original && s.activeId != null && !savingDrafts.has(s.activeId))
          delete draft[col];
        const draftRevision = Object.keys(draft).length
          ? (s.record.draftRevision ?? activeMeta()?.revision ?? null)
          : null;
        return { record: { ...s.record, draft, draftRevision } };
      }),

    clearRecordDraft: (docId, expected) => {
      const s = get();
      const id = docId ?? s.activeId;
      if (id == null) return;
      const current = recordForTab(s, id);
      if (!current || (expected && current.draft !== expected)) return;
      const record = { ...current, draft: {}, draftRevision: null };
      if (id === s.activeId) set({ record });
      else set({ uiStates: { ...s.uiStates, [id]: { ...s.uiStates[id], record } } });
    },

    saveRecordDraft: async (row, edits, expectedRevision, docId) => {
      const id = docId ?? get().activeId;
      if (id == null) return "error";
      if (savingDrafts.has(id)) {
        set({ error: "A record is still being saved. Please wait for it to finish." });
        return "error";
      }
      if (edits.length === 0) return "noop";
      const submitted = recordForTab(get(), id)?.draft;
      if (!submitted) return "error";
      savingDrafts.add(id);
      // A tab switch snapshots the originating record into uiStates. The
      // revision-checked SetCells write preserves the row mapping, so later
      // keystrokes on this row can follow this save's revision only.
      const settleSubmitted = (savedRevision?: number) => {
        const { activeId, record, uiStates } = get();
        const tab = uiStates[id];
        const current = id === activeId ? record : tab?.record;
        if (current?.row !== row) return;
        let next: RecordUiState;
        if (current.draft === submitted) {
          next = { ...current, draft: {}, draftRevision: null };
        } else if (savedRevision != null && current.draftRevision === expectedRevision) {
          const draft = { ...current.draft };
          for (const { col, value } of edits) {
            if (draft[col] === value) delete draft[col];
          }
          next = {
            ...current,
            draft,
            draftRevision: Object.keys(draft).length ? savedRevision : null,
          };
        } else return;
        if (id === activeId) set({ record: next });
        else set({ uiStates: { ...uiStates, [id]: { ...tab, record: next } } });
      };
      try {
        // One batched, F31-validated, revision-guarded commit → exactly one undo
        // step for the whole record. A strict-invalid batch is rejected here
        // (the UI gates Save on the pre-check, so that is defence in depth), and
        // a document that moved under the draft is rejected by the server-side
        // revision guard before any cell changes.
        const meta = await api.saveRecordDraft(id, row, edits, expectedRevision);
        settleSubmitted(meta.revision);
        reloadDoc(meta);
        return "saved";
      } catch (e) {
        // The form reports a remapped row and reloads it. File saves can
        // target an inactive tab, so leave that draft for the user to review.
        if (String(e).includes("stale revision")) {
          if (docId == null) settleSubmitted();
          return "stale";
        }
        set({ error: String(e) });
        return "error";
      } finally {
        savingDrafts.delete(id);
      }
    },

    setRecordLayout: (layout) => set((s) => ({ record: { ...s.record, layout } })),

    jumpToRecordColumn: (col) => {
      // The record row is a DISPLAY coordinate already (fetch_record used
      // display coords), so — unlike a diagnostics jump — the row view must NOT
      // be reset; the grid maps the physical column to its display position.
      jumpNonce += 1;
      set((s) => ({ jumpTarget: { row: s.record.row, col, nonce: jumpNonce } }));
    },

    setAutoSaveRecordOnNavigate: async (enabled) => {
      const settings: AppSettings = {
        ...(get().settings ?? { version: 1, profiles: [] }),
        autoSaveRecordOnNavigate: enabled,
      };
      try {
        await api.setSettings(settings);
        set({ settings });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    runDiagnosticsScan: async () => {
      const meta = activeMeta();
      if (!meta) return;
      const existing = get().diagnostics[meta.id];
      if (existing?.jobId != null) return; // a scan is already running
      try {
        const jobId = await api.startDiagnosticsScan(meta.id, meta.revision);
        patchDiagnostics(meta.id, {
          jobId,
          processed: 0,
          total: null,
          scanError: null,
          cancelled: false,
        });
        consumeEarlyFinish(jobId);
      } catch (e) {
        patchDiagnostics(meta.id, { scanError: String(e) });
      }
    },

    cancelDiagnosticsScan: async () => {
      const id = get().activeId;
      if (id == null) return;
      const jobId = get().diagnostics[id]?.jobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    applyIssueFilter: async (issueId) => {
      const meta = activeMeta();
      if (!meta) return;
      try {
        const updated = await api.applyDiagnosticFilter(meta.id, issueId, meta.revision);
        reloadDoc(updated);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    jumpToCell: async (row, col) => {
      const meta = activeMeta();
      if (!meta) return;
      // Diagnostic samples use absolute row indices; a jump while filtered
      // or view-sorted (F12) would land on the wrong (display) row and the
      // target may be hidden anyway, so drop the whole row view first.
      if (meta.filtered || meta.viewSorted) {
        try {
          const updated = await api.resetRowView(meta.id);
          if (!reloadDoc(updated, meta)) return;
        } catch (e) {
          set({ error: String(e) });
          return;
        }
      }
      // The grid can translate a physical target only once it is visible.
      if (get().columnLayout?.hiddenColumnIds.includes(meta.columnIds[col])) {
        get().setColumnHidden(col, false);
      }
      jumpNonce += 1;
      set({ jumpTarget: { row, col, nonce: jumpNonce } });
    },

    // ----- background-job events -------------------------------------------

    handleJobProgress: (progress) => {
      // Import, SQL and batch jobs may have no document. Require a document
      // only for the save/export and diagnostics records that use its ID.
      if (
        progress.kind === "openIndexed" ||
        progress.kind === "convertEditable" ||
        progress.kind === "reindex" ||
        progress.kind === "archiveExtract" ||
        progress.kind === "dbOpenTable" ||
        progress.kind === "dbImportTable"
      ) {
        if (get().indexing?.jobId !== progress.jobId) return;
        set((s) => ({
          indexing: s.indexing && {
            ...s.indexing,
            processed: progress.processed,
            total: progress.total ?? s.indexing.total,
          },
        }));
        return;
      }

      const docId = progress.docId;

      if (docId != null && (progress.kind === "save" || progress.kind === "export")) {
        set((s) => ({
          fileJobs: {
            ...s.fileJobs,
            [progress.jobId]: {
              jobId: progress.jobId,
              docId,
              kind: progress.kind as "save" | "export",
              processed: progress.processed,
              total: progress.total,
              bytesWritten: progress.bytesWritten,
              part: progress.part,
            },
          },
        }));
        return;
      }

      if (progress.kind === "profile") {
        if (get().explorer.jobId !== progress.jobId) return;
        set((s) => ({
          explorer: { ...s.explorer, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      if (progress.kind === "dedup") {
        if (get().dedup.scanJobId !== progress.jobId) return;
        set((s) => ({
          dedup: { ...s.dedup, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      if (progress.kind === "compare") {
        if (get().compare.jobId !== progress.jobId) return;
        set((s) => ({
          compare: { ...s.compare, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      if (progress.kind === "semantic") {
        if (get().semantic.scanJobId !== progress.jobId) return;
        set((s) => ({
          semantic: { ...s.semantic, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      if (progress.kind === "crossval") {
        if (get().crossval.scanJobId !== progress.jobId) return;
        set((s) => ({
          crossval: { ...s.crossval, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      if (progress.kind === "outlier") {
        if (get().outlier.scanJobId !== progress.jobId) return;
        set((s) => ({
          outlier: { ...s.outlier, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      if (progress.kind === "derive") {
        const derive = get().derive;
        if (derive?.jobId !== progress.jobId) return;
        set({
          derive: {
            ...derive,
            processed: progress.processed,
            total: progress.total,
            message: progress.message ?? derive.message,
          },
        });
        return;
      }

      if (progress.kind === "sample") {
        const sample = get().sample;
        if (sample?.jobId !== progress.jobId) return;
        set({
          sample: {
            ...sample,
            processed: progress.processed,
            total: progress.total,
            message: progress.message ?? sample.message,
          },
        });
        return;
      }

      // F35: database export write progress (rows written).
      if (progress.kind === "dbExport") {
        const dbExport = get().dbExport;
        if (dbExport?.jobId !== progress.jobId) return;
        set({ dbExport: { ...dbExport, processed: progress.processed, total: progress.total } });
        return;
      }

      // F36: the SQL run/export commands are awaited (they return only at the
      // end), so their job id first reaches us HERE — capture it to enable the
      // cancel button, and mirror the rows-produced / rows-written count.
      if (progress.kind === "sqlQuery") {
        const ws = get().sqlWorkspace;
        if (!ws.running) return;
        set({
          sqlWorkspace: {
            ...ws,
            runJobId: progress.jobId,
            runProcessed: progress.processed,
          },
        });
        return;
      }
      if (progress.kind === "sqlExport") {
        const ws = get().sqlWorkspace;
        if (!ws.exporting) return;
        set({ sqlWorkspace: { ...ws, exportJobId: progress.jobId } });
        return;
      }

      if (progress.kind === "pii") {
        if (get().pii.scanJobId !== progress.jobId) return;
        set((s) => ({
          pii: { ...s.pii, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      // F33/F34: JSON and Excel import scans share the "scan" job kind, so match
      // on our own in-flight job ids (a stray "scan" job never touches state).
      if (progress.kind === "scan") {
        const js = get().jsonImport;
        if (js && js.scanJobId === progress.jobId) {
          set({
            jsonImport: { ...js, scanProcessed: progress.processed, scanTotal: progress.total },
          });
          return;
        }
        const xl = get().excelImport;
        if (xl && (xl.previewJobId === progress.jobId || xl.inspectJobId === progress.jobId)) {
          set({
            excelImport: {
              ...xl,
              previewProcessed: progress.processed,
              previewTotal: progress.total,
            },
          });
          return;
        }
        return;
      }

      if (progress.kind === "batch") {
        const batch = get().batch;
        if (batch?.jobId !== progress.jobId) return;
        set({
          batch: {
            ...batch,
            processed: progress.processed,
            total: progress.total,
            message: progress.message ?? batch.message,
          },
        });
        return;
      }

      if (progress.kind === "cluster") {
        if (get().cluster.scanJobId !== progress.jobId) return;
        set((s) => ({
          cluster: { ...s.cluster, processed: progress.processed, total: progress.total },
        }));
        return;
      }

      if (progress.kind === "schemaConvert") {
        const convert = get().schemaConvert;
        if (convert?.jobId !== progress.jobId) return;
        set({
          schemaConvert: { ...convert, processed: progress.processed, total: progress.total },
        });
        return;
      }

      if (progress.kind === "schemaScan") {
        const scan = get().schemaScan;
        if (scan?.jobId !== progress.jobId) return;
        set({ schemaScan: { ...scan, processed: progress.processed, total: progress.total } });
        return;
      }

      if (progress.kind !== "diagnostics" || docId == null) return;
      // Only track the scan we started (guards against reused ids after e.g.
      // an app-side restart of the job system).
      if (get().diagnostics[docId]?.jobId !== progress.jobId) return;
      patchDiagnostics(docId, { processed: progress.processed, total: progress.total });
    },

    handleJobFinished: async (finished) => {
      // Buffer first: a start-job invoke that has not resolved yet finds the
      // event here (see rememberFinished). Ids are unique, so a consumed
      // entry lingering until FIFO eviction is harmless.
      rememberFinished(finished);
      // Resolve any promise waiting on this job (save/export flows).
      const waiter = jobWaiters.get(finished.jobId);
      if (waiter) {
        jobWaiters.delete(finished.jobId);
        waiter(finished);
      }
      if (finished.kind === "save" || finished.kind === "export") {
        set((s) => {
          const fileJobs = { ...s.fileJobs };
          delete fileJobs[finished.jobId];
          return { fileJobs };
        });
        return;
      }

      if (finished.kind === "archiveExtract") {
        const indexing = get().indexing;
        if (indexing?.jobId !== finished.jobId) return;
        const token = indexing.archiveToken;
        const path = indexing.path ?? "";
        const entry = indexing.archiveEntry ?? null;
        if (finished.status !== "done") {
          set({ indexing: null });
          if (finished.status === "failed") {
            const message = finished.error ?? "extraction failed";
            if (message.includes("suspicious compression ratio")) {
              // The ratio guard tripped: offer an explicit confirmation.
              set({ archiveLargeConfirm: { path, entry } });
            } else {
              set({ error: message });
            }
          }
          return;
        }
        try {
          if (token == null) return;
          // Same decision flow as a plain-file open, over the extracted file.
          const estimate = await api.pendingArchiveEstimate(token);
          if (estimate.needsDecision) {
            set({ openDecision: { path, estimate, archiveToken: token } });
            return;
          }
          const started = await api.openArchiveDocument(token, "editable");
          const meta = await api.getMeta(started.docId);
          set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta] }));
          pushRecent(path);
          // F40: hydrate annotations from the extracted file's sidecar so a
          // later edit merges into any existing notes instead of overwriting
          // an empty store on top of them.
          void get().hydrateAnnotationsFromSidecar(meta.id, meta.path);
        } catch (e) {
          set({ error: String(e) });
        } finally {
          set({ indexing: null });
        }
        return;
      }

      // F35: a database table/view opened read-only, or imported editable.
      // Both register a NEW document and open it in a fresh tab (no source file,
      // so no recents / sidecar). A memory-bounded import failure offers the
      // "import anyway" prompt back in the browser dialog.
      if (finished.kind === "dbOpenTable" || finished.kind === "dbImportTable") {
        const indexing = get().indexing;
        if (indexing?.jobId !== finished.jobId) return;
        const object = indexing.dbObject ?? "";
        if (finished.status !== "done") {
          set({ indexing: null });
          if (finished.status === "failed") {
            const message = finished.error ?? "the database open failed";
            const browser = get().dbBrowser;
            const memoryBound =
              finished.kind === "dbImportTable" && /\bmemory\b/i.test(message) && object;
            if (browser && memoryBound) {
              set({ dbBrowser: { ...browser, forceImport: { object, message } } });
            } else if (browser) {
              set({ dbBrowser: { ...browser, actionError: message } });
            } else {
              set({ error: message });
            }
          }
          return;
        }
        try {
          const meta = await api.getMeta(indexing.docId);
          set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta] }));
        } catch (e) {
          set({ error: String(e) });
        } finally {
          set({ indexing: null });
        }
        return;
      }

      if (
        finished.kind === "openIndexed" ||
        finished.kind === "convertEditable" ||
        finished.kind === "reindex"
      ) {
        const indexing = get().indexing;
        if (indexing?.jobId !== finished.jobId) return;
        if (finished.status !== "done") {
          set({ indexing: null });
          if (finished.status === "failed") {
            set({ error: finished.error ?? "indexing failed" });
          }
          return;
        }
        try {
          const meta = await api.getMeta(indexing.docId);
          if (finished.kind === "openIndexed") {
            set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta] }));
            if (indexing.path) pushRecent(indexing.path);
            // F40: hydrate annotations from the source's sidecar. Indexed
            // (F10) opens land here too; without this an annotation edit on a
            // large read-only document would overwrite its existing sidecar
            // with an otherwise-empty store. Skipped for the in-place
            // convert/reindex cases below — the doc id (and its registry
            // store) is stable across those.
            void get().hydrateAnnotationsFromSidecar(meta.id, meta.path);
            // F12: restore the matching profile's last-selected view (works
            // on indexed documents — layout, filter and view sort are all
            // non-destructive).
            await restoreLastViewFor(meta);
          } else {
            // Conversion / re-index changed the document in place.
            reloadDoc(meta);
            if (finished.kind === "reindex" && get().activeId === meta.id) {
              // Matches may point at rows the reload removed.
              set((s) => ({
                find: { ...s.find, matches: [], index: 0, resultFor: undefined },
              }));
            }
          }
        } catch (e) {
          set({ error: String(e) });
        } finally {
          set({ indexing: null });
        }
        return;
      }

      if (finished.kind === "compare") {
        if (get().compare.jobId !== finished.jobId) return;
        if (finished.status === "done") {
          const info = await api.getCompareInfo(finished.jobId).catch(() => null);
          set((s) => ({
            compare: { ...s.compare, jobId: null, compareId: finished.jobId, info },
          }));
        } else {
          set((s) => ({
            compare: {
              ...s.compare,
              jobId: null,
              error: finished.status === "failed" ? (finished.error ?? "comparison failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind === "semantic") {
        if (get().semantic.scanJobId !== finished.jobId) return;
        if (finished.status === "done") {
          const report =
            finished.docId != null
              ? await api.getSemanticReport(finished.docId).catch(() => null)
              : null;
          if (get().semantic.scanJobId !== finished.jobId) return;
          set((s) => ({
            semantic: {
              ...s.semantic,
              scanJobId: null,
              report,
              error: report ? null : "Could not load the semantic report. Scan again.",
            },
          }));
        } else {
          set((s) => ({
            semantic: {
              ...s.semantic,
              scanJobId: null,
              error: finished.status === "failed" ? (finished.error ?? "scan failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind === "crossval") {
        if (get().crossval.scanJobId !== finished.jobId) return;
        if (finished.status === "done") {
          const cached =
            finished.docId != null
              ? await api.getCrossvalReport(finished.docId).catch(() => null)
              : null;
          if (get().crossval.scanJobId !== finished.jobId) return;
          set((s) => ({
            crossval: {
              ...s.crossval,
              scanJobId: null,
              rules: cached ? cached[0] : s.crossval.rules,
              report: cached ? cached[1] : null,
              error: cached ? null : "Could not load the validation report. Scan again.",
            },
          }));
        } else {
          set((s) => ({
            crossval: {
              ...s.crossval,
              scanJobId: null,
              error: finished.status === "failed" ? (finished.error ?? "scan failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind === "pii") {
        if (get().pii.scanJobId !== finished.jobId) return;
        if (finished.status === "done") {
          const cached =
            finished.docId != null
              ? await api.getPiiReport(finished.docId).catch(() => null)
              : null;
          if (get().pii.scanJobId !== finished.jobId) return;
          set((s) => ({
            pii: {
              ...s.pii,
              scanJobId: null,
              spec: cached ? cached[0] : s.pii.spec,
              report: cached ? cached[1] : null,
              error: cached ? null : "Could not load the personal data report. Scan again.",
            },
          }));
        } else {
          set((s) => ({
            pii: {
              ...s.pii,
              scanJobId: null,
              error: finished.status === "failed" ? (finished.error ?? "scan failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind === "batch") {
        const batch = get().batch;
        if (batch?.jobId !== finished.jobId) return;
        if (finished.status === "done") {
          try {
            const report = await api.getBatchReport(batch.jobId);
            if (!report) throw new Error("The batch finished but its report is unavailable.");
            if (get().batch?.jobId === batch.jobId)
              set({ batch: { ...batch, report, error: null } });
          } catch (e) {
            if (get().batch?.jobId === batch.jobId) set({ batch: { ...batch, error: String(e) } });
          }
        } else {
          set({
            batch: {
              ...batch,
              error:
                finished.status === "failed" ? (finished.error ?? "the batch failed") : "cancelled",
            },
          });
        }
        return;
      }

      if (finished.kind === "derive") {
        const derive = get().derive;
        if (derive?.jobId !== finished.jobId) return;
        if (finished.status !== "done") {
          set({ derive: null });
          if (finished.status === "failed") {
            // F36: surface a materialize failure inside the workspace (which
            // stays open) rather than only as a global toast.
            if (derive.kind === "sqlMaterialize") {
              const ws = get().sqlWorkspace;
              set({ sqlWorkspace: { ...ws, error: finished.error ?? "materialize failed" } });
            } else {
              reportDeriveError(derive.kind, finished.error ?? "the operation failed");
            }
          }
          return;
        }
        try {
          // The job registered the NEW document; add its tab and focus it.
          const meta = await api.getMeta(derive.docId);
          set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta] }));
          // F33/F34: a successful JSON/Excel import closes its dialog (the
          // document is now open); a failure above leaves it open to show why.
          if (derive.kind === "jsonImport") set({ jsonImport: null });
          if (derive.kind === "excelImport") set({ excelImport: null });
          // F36: the workspace stays open (a tool, not an import), so confirm
          // the new document inline instead of closing.
          if (derive.kind === "sqlMaterialize") {
            const ws = get().sqlWorkspace;
            set({
              sqlWorkspace: {
                ...ws,
                notice: `Materialized ${meta.fileName} — opened in a new tab`,
                error: null,
              },
            });
          }
        } catch (e) {
          reportDeriveError(derive.kind, String(e));
        } finally {
          set({ derive: null });
        }
        return;
      }

      // F35: a database export write finished. Fetch its (take-once) report and
      // show it in the dialog; the write was fully transactional either way.
      if (finished.kind === "dbExport") {
        const dbExport = get().dbExport;
        if (dbExport?.jobId !== finished.jobId) return;
        if (finished.status === "done") {
          const result = await api.dbExportReport(finished.jobId).catch(() => null);
          const current = get().dbExport;
          if (current?.jobId !== finished.jobId) return;
          set({
            dbExport: {
              ...current,
              jobId: null,
              result,
              preview: result ? current.preview : null,
              error: result
                ? null
                : "The database write completed but its report is unavailable. Check the table before exporting again.",
            },
          });
        } else {
          set((s) =>
            s.dbExport
              ? {
                  dbExport: {
                    ...s.dbExport,
                    jobId: null,
                    error:
                      finished.status === "failed" ? (finished.error ?? "the export failed") : null,
                  },
                }
              : {},
          );
        }
        return;
      }

      if (finished.kind === "sample") {
        const sample = get().sample;
        if (sample?.jobId !== finished.jobId) return;
        set({ sample: null });
        if (finished.status !== "done") {
          // A cancel is silent (incomplete outputs were already removed); only
          // a genuine failure surfaces to the dialog.
          if (finished.status === "failed") {
            set({ sampleError: finished.error ?? "the operation failed" });
          }
          return;
        }
        // Direct exports leave nothing to open; derived outputs each registered
        // a NEW document — add every tab and focus the first.
        if (sample.destination === "derivedDocuments" && sample.docIds.length > 0) {
          try {
            const metas = await Promise.all(sample.docIds.map((id) => api.getMeta(id)));
            set((s) => ({ ...switchOnOpen(s, metas[0].id), tabs: [...s.tabs, ...metas] }));
          } catch (e) {
            set({ sampleError: String(e) });
          }
        }
        return;
      }

      if (finished.kind === "outlier") {
        if (get().outlier.scanJobId !== finished.jobId) return;
        if (finished.status === "done") {
          const cached =
            finished.docId != null
              ? await api.getOutlierReport(finished.docId).catch(() => null)
              : null;
          if (get().outlier.scanJobId !== finished.jobId) return;
          set((s) => ({
            outlier: {
              ...s.outlier,
              scanJobId: null,
              spec: cached ? cached[0] : s.outlier.spec,
              report: cached ? cached[1] : null,
              error: cached ? null : "Could not load the outlier report. Scan again.",
            },
          }));
        } else {
          set((s) => ({
            outlier: {
              ...s.outlier,
              scanJobId: null,
              error: finished.status === "failed" ? (finished.error ?? "scan failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind === "cluster") {
        if (get().cluster.scanJobId !== finished.jobId) return;
        if (finished.status === "done") {
          // A report belongs to the document it was scanned on; if the user
          // switched tabs meanwhile, drop it rather than install it against
          // a different document (values could coincidentally match).
          if (finished.docId !== get().activeId) {
            set((s) => ({ cluster: { ...s.cluster, scanJobId: null } }));
            return;
          }
          const report =
            finished.docId != null
              ? await api.getClusterReport(finished.docId).catch(() => null)
              : null;
          if (get().cluster.scanJobId !== finished.jobId) return;
          set((s) => ({
            cluster: {
              ...s.cluster,
              scanJobId: null,
              report,
              error: report ? null : "Could not load the cluster report. Scan again.",
            },
          }));
        } else {
          set((s) => ({
            cluster: {
              ...s.cluster,
              scanJobId: null,
              error: finished.status === "failed" ? (finished.error ?? "scan failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind === "dedup") {
        // Only the SCAN job feeds the report; apply jobs resolve via waiters.
        if (get().dedup.scanJobId !== finished.jobId) return;
        if (finished.status === "done") {
          const report =
            finished.docId != null
              ? await api.getDuplicateReport(finished.docId).catch(() => null)
              : null;
          if (get().dedup.scanJobId !== finished.jobId) return;
          set((s) => ({
            dedup: {
              ...s.dedup,
              scanJobId: null,
              report,
              error: report ? null : "Could not load the duplicate report. Scan again.",
            },
          }));
        } else {
          set((s) => ({
            dedup: {
              ...s.dedup,
              scanJobId: null,
              error: finished.status === "failed" ? (finished.error ?? "scan failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind === "profile") {
        if (get().explorer.jobId !== finished.jobId) return;
        if (finished.status === "done") {
          // The job cached its result; fetch it (still-valid or recompute).
          set((s) => ({ explorer: { ...s.explorer, jobId: null } }));
          void get().refreshExplorerProfile();
        } else {
          set((s) => ({
            explorer: {
              ...s.explorer,
              jobId: null,
              error: finished.status === "failed" ? (finished.error ?? "profiling failed") : null,
            },
          }));
        }
        return;
      }

      if (finished.kind !== "diagnostics" || finished.docId == null) return;
      const docId = finished.docId;
      if (get().diagnostics[docId]?.jobId !== finished.jobId) return;
      if (finished.status === "done") {
        const report = await api.getDiagnostics(docId).catch(() => null);
        patchDiagnostics(docId, { jobId: null, report, scanError: null, cancelled: false });
      } else {
        patchDiagnostics(docId, {
          jobId: null,
          scanError: finished.status === "failed" ? (finished.error ?? "scan failed") : null,
          // Remember an explicit cancel so the panel does not immediately
          // auto-start another scan of the same document.
          cancelled: finished.status === "cancelled",
        });
      }
    },

    // ----- reopen with settings (F02) ---------------------------------------

    openReopenDialog: (initial = {}) => {
      const meta = activeMeta();
      if (!meta?.path) return; // nothing on disk to reopen
      set({
        reopen: { ...initialReopen, open: true, options: initial, loading: true },
      });
      void get().refreshReopenPreview();
    },

    closeReopenDialog: () => set({ reopen: initialReopen }),

    setReopenOptions: (patch) => {
      set((s) => ({
        reopen: { ...s.reopen, options: { ...s.reopen.options, ...patch } },
      }));
      void get().refreshReopenPreview();
    },

    refreshReopenPreview: async () => {
      const meta = activeMeta();
      const { reopen } = get();
      if (!meta || !reopen.open) return;
      const pending = { ...reopen, preview: null, loading: true, error: null };
      set({ reopen: pending });
      try {
        const preview = await api.previewReparse(meta.id, pending.options, 100);
        if (get().reopen === pending) {
          set({ reopen: { ...pending, preview, loading: false } });
        }
      } catch (e) {
        if (get().reopen === pending) {
          set({ reopen: { ...pending, error: String(e), loading: false } });
        }
      }
    },

    confirmReopen: async (discard) => {
      const meta = activeMeta();
      const { reopen } = get();
      const preview = reopen.preview;
      if (!meta || !preview || reopen.loading || reopen.error) return;

      // A dirty document must be saved (or explicitly discarded) first.
      let expectedRevision = preview.expectedRevision;
      const originalDraft = get().record.draft;
      if (hasUnsavedChanges(get(), meta) && !discard) {
        const saved = await saveDocById(meta.id, false);
        if (!saved) return; // save cancelled or failed: abort, keep the dialog
        if (get().reopen !== reopen || get().activeId !== meta.id) return;
        // The save just wrote the CURRENT document, so the preview (parsed
        // from the pre-save bytes) may no longer describe what a reparse
        // loads. Re-parse the fresh bytes and apply against that instead.
        await get().refreshReopenPreview();
        if (get().reopen.options !== reopen.options || get().activeId !== meta.id) return;
        const fresh = get().reopen.preview;
        if (!fresh) return; // refresh failed; its error is already showing
        expectedRevision = fresh.expectedRevision;
      }

      const applying = get().reopen;
      try {
        // Saving does not bump the revision, so the (possibly refreshed)
        // preview stays valid here.
        const updated = await api.applyReparse(meta.id, reopen.options, expectedRevision);
        reloadDoc(updated, meta);
        if (discard) get().clearRecordDraft(meta.id, originalDraft);
        if (get().reopen !== applying) return;
        set({
          reopen: initialReopen,
          // The reopened document has fresh contents; stale matches would
          // point at cells that may no longer exist.
          find: { ...get().find, matches: [], index: 0, resultFor: undefined },
        });
      } catch (e) {
        // Most likely a stale revision (an edit raced the dialog): surface it
        // and refresh the preview so the next confirm can succeed.
        if (get().reopen !== applying) return;
        set((s) => ({ reopen: { ...s.reopen, error: String(e) } }));
        void get().refreshReopenPreview();
      }
    },

    // ----- external changes (F02) -------------------------------------------

    checkExternalChanges: async () => {
      const { tabs, externalPrompt, ignoredFingerprints, reopen, quitPromptOpen, indexing } = get();
      // One dialog at a time; don't stack prompts over other modal flows.
      // A running index job (open/convert/reload) also suppresses checks: a
      // reindex refreshes the fingerprint only when it finishes.
      if (externalPrompt || reopen.open || quitPromptOpen || indexing) return;
      for (const tab of tabs) {
        if (!tab.path || tab.follow) continue;
        try {
          const change = await api.checkExternalChange(tab.id);
          if (!change.changed) continue;
          if (ignoredFingerprints[tab.id] === fingerprintKey(change.disk)) continue;
          set({ externalPrompt: { docId: tab.id, change } });
          return;
        } catch {
          // Stat failures are not worth interrupting the user for.
        }
      }
    },

    resolveExternalPrompt: async (action) => {
      const prompt = get().externalPrompt;
      if (!prompt) return;
      const meta = get().tabs.find((t) => t.id === prompt.docId);
      set({ externalPrompt: null });
      if (!meta) return;

      switch (action) {
        case "reload": {
          if (hasUnsavedChanges(get(), meta)) {
            set({ externalPrompt: prompt });
            return;
          }
          try {
            if (meta.backing === "indexedReadOnly") {
              // Indexed documents reload by re-scanning the file (job-based);
              // the meta refreshes when the job finishes.
              const jobId = await api.startReindex(meta.id);
              set({
                indexing: {
                  jobId,
                  docId: meta.id,
                  kind: "reindex",
                  path: meta.path,
                  processed: 0,
                  total: null,
                },
              });
              consumeEarlyFinish(jobId);
              // Return (not break): the shared tail would immediately re-run
              // checkExternalChanges, and the still-old fingerprint would
              // re-surface this same prompt while the reload job runs.
              return;
            }
            // Reload keeps the current parse settings; never offered (or
            // valid) for dirty documents.
            const updated = await api.applyReparse(
              meta.id,
              currentOpenOptions(meta),
              meta.revision,
              true,
            );
            reloadDoc(updated);
            // Matches may point at rows the reload removed.
            set((s) => ({
              find: { ...s.find, matches: [], index: 0, resultFor: undefined },
            }));
          } catch (e) {
            set({ error: String(e) });
          }
          break;
        }
        case "ignore":
          set((s) => ({
            ignoredFingerprints: {
              ...s.ignoredFingerprints,
              [meta.id]: fingerprintKey(prompt.change.disk),
            },
          }));
          break;
        case "saveAs": {
          const saved = await saveDocById(meta.id, true);
          if (!saved) {
            // Nothing was written; re-surface the prompt on the next check.
          }
          break;
        }
        case "openDisk": {
          // Minimal "compare with disk": open the on-disk version as its own
          // tab next to the edited one (a structured diff arrives with F09).
          if (meta.path) {
            set((s) => ({
              ignoredFingerprints: {
                ...s.ignoredFingerprints,
                [meta.id]: fingerprintKey(prompt.change.disk),
              },
            }));
            try {
              const opened = await api.openFile(meta.path);
              set((s) => ({ ...switchOnOpen(s, opened.id), tabs: [...s.tabs, opened] }));
            } catch (e) {
              set({ error: String(e) });
            }
          }
          break;
        }
      }
      // Surface the next pending change, if any.
      void get().checkExternalChanges();
    },

    // ----- quit flow (F02) ----------------------------------------------------

    setQuitPromptOpen: (open) => {
      if (!open) quitAttempt++;
      set({ quitPromptOpen: open });
    },

    confirmQuit: async (mode) => {
      if (get().saving) return;
      // Cancel can dismiss and reopen this dialog during an asynchronous
      // save. An older attempt can finish writing but must never quit.
      const attempt = ++quitAttempt;
      if (mode === "save") {
        const ready = await saveChangedTabs(attempt);
        if (attempt !== quitAttempt) return;
        if (!ready) {
          set({ quitPromptOpen: false });
          return;
        }
        // Persist the project too, so a dirty workspace isn't lost on quit.
        if (get().isProjectDirty()) {
          const saved = await get().projectSave(false);
          if (attempt !== quitAttempt) return;
          if (!saved) {
            set({
              quitPromptOpen: false,
              error: "Quit cancelled — the project was not saved.",
            });
            return;
          }
        }
        if (
          get().tabs.some((tab) => hasUnsavedChanges(get(), tab)) ||
          get().isProjectDirty() ||
          hasOpenEditor(get()) ||
          cellEdits.size
        ) {
          set({
            quitPromptOpen: false,
            error: "Quit cancelled — there are newer unsaved changes.",
          });
          return;
        }
      }
      set({ quitPromptOpen: false });
      await getCurrentWindow().destroy();
    },

    // ----- project workspaces (F37) -------------------------------------------

    isProjectDirty: () => {
      const s = get();
      if (!s.project) return false;
      if (s.projectAnnotationsDirty) return true;
      return projectDirty(s.project.dirty, s.projectBaseline, currentProjectSnapshot());
    },

    projectNew: async (templatePath) => {
      if (!(await guardDiscardProject())) return;
      try {
        const meta = await api.projectNew(templatePath);
        set({
          project: meta,
          projectBaseline: currentProjectSnapshot(),
          projectAnnotationsDirty: false,
          projectWarnings: [],
          projectOpen: null,
          projectOpenChoices: {},
        });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    projectNewFromTemplate: async () => {
      const chosen = await openFileDialog({ multiple: false, filters: PROJECT_FILTERS });
      if (typeof chosen === "string") await get().projectNew(chosen);
    },

    projectPickAndOpen: async () => {
      if (!(await guardDiscardProject())) return;
      const chosen = await openFileDialog({ multiple: false, filters: PROJECT_FILTERS });
      if (typeof chosen !== "string") return;
      try {
        const preview = await api.projectOpenPreview(chosen);
        set({ projectOpen: preview, projectOpenChoices: {} });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    setProjectChoice: (sourceId, choice) =>
      set((s) => ({ projectOpenChoices: { ...s.projectOpenChoices, [sourceId]: choice } })),

    projectLocateSource: async (sourceId) => {
      const chosen = await openFileDialog({ multiple: false, filters: FILE_FILTERS });
      if (typeof chosen !== "string") return;
      set((s) => ({
        projectOpenChoices: {
          ...s.projectOpenChoices,
          [sourceId]: { action: "locate", locatePath: chosen },
        },
      }));
    },

    cancelProjectOpen: () => set({ projectOpen: null, projectOpenChoices: {} }),

    applyProjectOpen: async () => {
      const preview = get().projectOpen;
      if (!preview) return;
      const resolutions = buildResolutions(preview.sources, get().projectOpenChoices);
      try {
        const plan = await api.projectOpenApply(preview.path, resolutions);
        await applyProjectPlan(plan);
        if (preview.path) pushRecent(preview.path);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    advanceProjectOpen: () => void pumpProjectOpen(),

    projectOpenAvailableOnly: async () => {
      const preview = get().projectOpen;
      if (!preview) return;
      set({ projectOpenChoices: availableOnlyChoices(preview.sources) });
      await get().applyProjectOpen();
    },

    projectSave: async (saveAs) => {
      const project = get().project;
      if (!project) return false;
      try {
        const baseline = currentProjectSnapshot();
        const capturedEdits = annotationEdits;
        await captureProjectSections();
        let meta: ProjectMeta;
        if (saveAs || !project.path) {
          const chosen = await saveFileDialog({
            defaultPath: `${project.name || "project"}.ceesveeproj`,
            filters: PROJECT_FILTERS,
          });
          if (!chosen) return false;
          meta = await api.projectSaveAs(chosen);
        } else {
          meta = await api.projectSave();
        }
        set({
          project: meta,
          projectBaseline: baseline,
          projectAnnotationsDirty: annotationEdits !== capturedEdits,
        });
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    projectSaveTemplate: async () => {
      if (!get().project) return;
      const chosen = await saveFileDialog({
        defaultPath: "template.ceesveeproj",
        filters: PROJECT_FILTERS,
      });
      if (!chosen) return;
      try {
        // Persist live sections first so the template reflects current config.
        await captureProjectSections();
        await api.projectSaveTemplate(chosen);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    requestCloseProject: () => {
      if (get().isProjectDirty()) set({ projectClosePromptOpen: true });
      else void get().closeProjectNow();
    },

    closeProjectNow: async () => {
      await api.projectClose().catch(() => undefined);
      set({
        project: null,
        projectBaseline: null,
        projectAnnotationsDirty: false,
        projectWarnings: [],
        projectClosePromptOpen: false,
        projectOpen: null,
        projectOpenChoices: {},
      });
    },

    dismissProjectWarnings: () => set({ projectWarnings: [] }),

    // ----- save / export pipeline (F03) ---------------------------------------

    resolveEncodingIssues: async (retryEncoding) => {
      const prompt = get().encodingIssues;
      set({ encodingIssues: null });
      if (!prompt || retryEncoding === null) return;
      const options: ExportOptions = {
        ...prompt.options,
        encoding: retryEncoding,
        // A UTF-16 retry needs a byte-order mark for automatic detection.
        bom: /^utf-?16/i.test(retryEncoding) || prompt.options.bom,
      };
      const scope = prompt.action.type === "export" ? prompt.action.scope : undefined;
      // Re-run the gate for the new encoding (a no-op for Unicode targets).
      if (isLegacyEncoding(retryEncoding)) {
        try {
          const compat = await api.checkEncodingCompatibility(
            prompt.docId,
            retryEncoding,
            scope,
            options.includeHeaders,
          );
          if (!compat.compatible) {
            set({ encodingIssues: { ...prompt, options, compat } });
            return;
          }
        } catch (e) {
          set({ error: String(e) });
          return;
        }
      }
      if (prompt.action.type === "save") {
        await runSaveJob(prompt.docId, prompt.path, options, prompt.expectedRevision);
      } else {
        const { scope: s, split, writeManifest } = prompt.action;
        await runExportJob(
          prompt.docId,
          prompt.path,
          options,
          s,
          split,
          writeManifest,
          prompt.expectedRevision,
        );
      }
    },

    cancelFileJob: async (jobId) => {
      await api.cancelJob(jobId).catch(() => undefined);
    },

    exportScoped: async (options, scope, split, writeManifest) => {
      const meta = activeMeta();
      if (!meta) return;
      const chosen = await saveFileDialog({
        defaultPath: meta.fileName,
        filters: FILE_FILTERS,
      }).catch((e) => {
        set({ error: String(e) });
        return null;
      });
      if (!chosen) return;

      // Gate lossy encodings against exactly the cells this export writes.
      if (isLegacyEncoding(options.encoding)) {
        try {
          const compat = await api.checkEncodingCompatibility(
            meta.id,
            options.encoding,
            scope,
            options.includeHeaders,
          );
          if (!compat.compatible) {
            set({
              encodingIssues: {
                docId: meta.id,
                expectedRevision: meta.revision,
                path: chosen,
                options,
                compat,
                action: { type: "export", scope, split, writeManifest },
              },
            });
            return;
          }
        } catch (e) {
          set({ error: String(e) });
          return;
        }
      }

      // Remember the options per document, to seed the next export dialog.
      const { activeId, uiStates } = get();
      if (activeId === meta.id) set({ lastExportOptions: options });
      else if (uiStates[meta.id]) {
        set({
          uiStates: {
            ...uiStates,
            [meta.id]: { ...uiStates[meta.id], lastExportOptions: options },
          },
        });
      }
      await runExportJob(meta.id, chosen, options, scope, split, writeManifest, meta.revision);
    },

    // ----- JSON / JSON Lines interoperability (F33) -------------------------------

    openJsonImport: async (path) => {
      const fileName = path.split(/[\\/]/).pop() ?? path;
      set({
        jsonImport: {
          path,
          fileName,
          options: defaultImportOptions(),
          scanJobId: null,
          scanProcessed: 0,
          scanTotal: null,
          preview: null,
          scanError: null,
        },
      });
      await get().runJsonScan(defaultImportOptions());
    },

    runJsonScan: async (options) => {
      const st = get().jsonImport;
      if (!st) return;
      // Supersede any in-flight scan: cancel it and reset progress.
      if (st.scanJobId != null) void api.cancelJob(st.scanJobId).catch(() => undefined);
      const pending = {
        ...st,
        scanJobId: null,
        scanProcessed: 0,
        scanTotal: null,
        scanError: null,
      };
      set({ jsonImport: pending });
      let jobId: number | null = null;
      try {
        jobId = await api.jsonImportPreview(st.path, options);
        if (get().jsonImport !== pending) {
          await api.cancelJob(jobId).catch(() => undefined);
          return;
        }
        set({ jsonImport: { ...pending, scanJobId: jobId } });
        const finished = await awaitJob(jobId);
        // A newer scan may have superseded this one.
        if (get().jsonImport?.scanJobId !== jobId) return;
        if (finished.status === "done") {
          const preview = await api.getJsonImportPreview(jobId);
          if (get().jsonImport?.scanJobId !== jobId) return;
          if (!preview) throw new Error("Could not load the JSON preview. Scan again.");
          set((s) =>
            s.jsonImport
              ? {
                  jsonImport: {
                    ...s.jsonImport,
                    scanJobId: null,
                    preview,
                    options,
                    scanError: null,
                  },
                }
              : {},
          );
        } else if (finished.status === "failed") {
          set((s) =>
            s.jsonImport
              ? {
                  jsonImport: {
                    ...s.jsonImport,
                    scanJobId: null,
                    scanError: finished.error ?? "scan failed",
                  },
                }
              : {},
          );
        } else {
          // Cancelled: just clear the in-flight marker.
          set((s) => (s.jsonImport ? { jsonImport: { ...s.jsonImport, scanJobId: null } } : {}));
        }
      } catch (e) {
        const current = get().jsonImport;
        if (!current || (jobId == null ? current !== pending : current.scanJobId !== jobId)) return;
        set({ jsonImport: { ...current, scanJobId: null, scanError: String(e) } });
      }
    },

    cancelJsonScan: async () => {
      const jobId = get().jsonImport?.scanJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    applyJsonImport: async (options) => {
      const st = get().jsonImport;
      // One derive slot at a time (shared with append/join/group/reshape).
      if (!st || get().derive || startingOpen) return;
      startingOpen = true;
      set({ deriveError: null });
      try {
        const started = await api.jsonImportApply(st.path, options);
        get().trackDerive(started.jobId, started.docId, "jsonImport");
        pushRecent(st.path);
      } catch (e) {
        reportDeriveError("jsonImport", String(e));
      } finally {
        finishStartingOpen();
      }
    },

    dismissJsonImport: () => {
      const jobId = get().jsonImport?.scanJobId;
      if (jobId != null) void api.cancelJob(jobId).catch(() => undefined);
      set({ jsonImport: null, deriveError: null });
      // The paused source was skipped; move a queued project open along.
      void pumpProjectOpen();
    },

    // ----- local database browser (F35) ------------------------------------------

    openDatabaseDialog: async () => {
      const selected = await openFileDialog({ multiple: false, filters: DB_FILE_FILTERS });
      if (typeof selected === "string") await get().openDatabasePath(selected);
    },

    openDatabasePath: async (path) => {
      // Reopening while a browser is open? Release the previous session first.
      const prev = get().dbBrowser;
      if (prev) void api.dbClose(prev.sessionId).catch(() => undefined);
      set({ dbBrowser: null });
      try {
        const info = await api.dbOpen(path);
        const fileName = info.path.split(/[\\/]/).pop() ?? info.path;
        const first = info.schema.objects[0]?.name ?? null;
        set({
          dbBrowser: {
            sessionId: info.sessionId,
            path: info.path,
            fileName,
            schema: info.schema,
            selected: first,
            preview: null,
            previewLoading: false,
            previewError: null,
            refresh: null,
            forceImport: null,
            actionError: null,
            busy: false,
          },
        });
        if (first) void get().selectDbObject(first);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    closeDatabaseDialog: async () => {
      const st = get().dbBrowser;
      set({ dbBrowser: null });
      // Releasing the session drops its pinned connection. Any table already
      // opened as a document keeps its OWN backing/connection, so this is safe.
      if (st) await api.dbClose(st.sessionId).catch(() => undefined);
      void pumpProjectOpen();
    },

    selectDbObject: async (object) => {
      const st = get().dbBrowser;
      if (!st) return;
      set({
        dbBrowser: {
          ...st,
          selected: object,
          preview: null,
          previewLoading: true,
          previewError: null,
        },
      });
      try {
        const preview = await api.dbPreview(st.sessionId, object);
        // Guard against a tab-away or a newer selection while the invoke ran.
        const cur = get().dbBrowser;
        if (!cur || cur.sessionId !== st.sessionId || cur.selected !== object) return;
        set({ dbBrowser: { ...cur, preview, previewLoading: false } });
      } catch (e) {
        const cur = get().dbBrowser;
        if (!cur || cur.sessionId !== st.sessionId || cur.selected !== object) return;
        set({ dbBrowser: { ...cur, previewLoading: false, previewError: String(e) } });
      }
    },

    probeDbRefresh: async () => {
      const st = get().dbBrowser;
      if (!st) return;
      try {
        const refresh = await api.dbRefreshProbe(st.sessionId);
        const cur = get().dbBrowser;
        if (!cur || cur.sessionId !== st.sessionId) return;
        // Only surface the reload banner when something actually changed.
        const changed = refresh.rowsChanged || refresh.schemaChanged;
        set({ dbBrowser: { ...cur, refresh: changed ? refresh : null } });
      } catch {
        /* a probe failure is non-fatal; the schema is still browsable */
      }
    },

    reloadDbSchema: async () => {
      const st = get().dbBrowser;
      if (!st) return;
      set({ dbBrowser: { ...st, busy: true, actionError: null } });
      try {
        const schema = await api.dbSchema(st.sessionId);
        const cur = get().dbBrowser;
        if (!cur || cur.sessionId !== st.sessionId) return;
        // Keep the selection when it still exists; otherwise fall back to the
        // first object.
        const keep = cur.selected && schema.objects.some((o) => o.name === cur.selected);
        const selected = keep ? cur.selected : (schema.objects[0]?.name ?? null);
        set({ dbBrowser: { ...cur, schema, selected, refresh: null, busy: false } });
        if (selected) void get().selectDbObject(selected);
      } catch (e) {
        const cur = get().dbBrowser;
        if (!cur || cur.sessionId !== st.sessionId) return;
        set({ dbBrowser: { ...cur, busy: false, actionError: String(e) } });
      }
    },

    openDbTable: async (object) => {
      const st = get().dbBrowser;
      if (!st) return;
      if (get().indexing || startingOpen) {
        set({ dbBrowser: { ...st, actionError: "Another open is already in progress." } });
        return;
      }
      startingOpen = true;
      set({ dbBrowser: { ...st, actionError: null } });
      try {
        const started = await api.startDbOpenTable(st.sessionId, object);
        set({
          indexing: {
            jobId: started.jobId,
            docId: started.docId,
            kind: "dbOpenTable",
            path: st.path,
            processed: 0,
            total: null,
            dbObject: object,
          },
        });
        consumeEarlyFinish(started.jobId);
      } catch (e) {
        const cur = get().dbBrowser;
        if (cur?.sessionId === st.sessionId) set({ dbBrowser: { ...cur, actionError: String(e) } });
        else set({ error: String(e) });
      } finally {
        finishStartingOpen();
      }
    },

    importDbTable: async (object, force) => {
      const st = get().dbBrowser;
      if (!st) return;
      if (get().indexing || startingOpen) {
        set({ dbBrowser: { ...st, actionError: "Another open is already in progress." } });
        return;
      }
      startingOpen = true;
      set({ dbBrowser: { ...st, actionError: null, forceImport: null } });
      try {
        const started = await api.startDbImportTable(st.sessionId, object, force);
        set({
          indexing: {
            jobId: started.jobId,
            docId: started.docId,
            kind: "dbImportTable",
            path: st.path,
            processed: 0,
            total: null,
            dbObject: object,
          },
        });
        consumeEarlyFinish(started.jobId);
      } catch (e) {
        const cur = get().dbBrowser;
        if (cur?.sessionId === st.sessionId) set({ dbBrowser: { ...cur, actionError: String(e) } });
        else set({ error: String(e) });
      } finally {
        finishStartingOpen();
      }
    },

    dismissDbForceImport: () => {
      const st = get().dbBrowser;
      if (st) set({ dbBrowser: { ...st, forceImport: null } });
    },

    // ----- sandboxed SQL query workspace (F36) -----------------------------------

    openSqlWorkspace: async () => {
      const ws = get().sqlWorkspace;
      // Default to including the active document the first time it opens.
      const documentIds =
        ws.documentIds.length === 0 && get().activeId != null
          ? [get().activeId as number]
          : ws.documentIds;
      patchWs({ open: true, documentIds, error: null, notice: null });
      // Refresh the registry-backed lists (files persist in the backend across
      // close; history + saved queries are re-read fresh).
      await Promise.all([
        get().sqlRefreshSchema(),
        (async () => {
          const files = await api.sqlListFiles().catch(() => [] as SqlTableInfo[]);
          patchWs({ files });
        })(),
        (async () => {
          const history = await api.sqlHistory().catch(() => [] as SqlHistoryEntry[]);
          patchWs({ history });
        })(),
        (async () => {
          const project = get().project;
          try {
            const state = await api.projectGet();
            if (get().project === project) {
              patchWs({ saved: savedQueriesOf(state?.sections.queries) });
            }
          } catch (e) {
            if (get().project === project) patchWs({ saved: [], error: String(e) });
          }
        })(),
      ]);
    },

    closeSqlWorkspace: () => {
      const ws = get().sqlWorkspace;
      // Cancel anything in flight; the editor state itself is preserved.
      if (ws.runJobId != null) void api.cancelJob(ws.runJobId).catch(() => undefined);
      if (ws.exportJobId != null) void api.cancelJob(ws.exportJobId).catch(() => undefined);
      patchWs({ open: false, running: false, runJobId: null, exporting: false, exportJobId: null });
    },

    sqlSetText: (sql) => {
      const ws = get().sqlWorkspace;
      // Reconcile the typed parameter list; validation/plan go stale on edit.
      patchWs({ sql, params: mergeDetectedParams(ws.params, sql), validation: null, plan: null });
    },

    sqlSetParam: (name, patch) => {
      const ws = get().sqlWorkspace;
      patchWs({
        params: ws.params.map((p) => (p.name === name ? { ...p, ...patch } : p)),
      });
    },

    sqlSetLimits: (patch) => {
      const ws = get().sqlWorkspace;
      patchWs({ limits: { ...ws.limits, ...patch } });
    },

    sqlSetView: (view) => patchWs({ view }),

    sqlToggleDocument: (docId) => {
      const ws = get().sqlWorkspace;
      const has = ws.documentIds.includes(docId);
      patchWs({
        documentIds: has ? ws.documentIds.filter((id) => id !== docId) : [...ws.documentIds, docId],
        validation: null,
        plan: null,
      });
      void get().sqlRefreshSchema();
    },

    sqlChooseDatabase: async () => {
      const selected = await openFileDialog({ multiple: false, filters: DB_FILE_FILTERS });
      if (typeof selected !== "string") return;
      try {
        // dbOpen approves the path (and pins a session); we only need the
        // approval, so release the session immediately — the approval persists.
        const info = await api.dbOpen(selected);
        await api.dbClose(info.sessionId).catch(() => undefined);
        patchWs({ database: info.path, validation: null, plan: null, error: null });
        await get().sqlRefreshSchema();
      } catch (e) {
        patchWs({ error: String(e) });
      }
    },

    sqlClearDatabase: () => {
      patchWs({ database: null, validation: null, plan: null });
      void get().sqlRefreshSchema();
    },

    sqlAddFile: async () => {
      const selected = await openFileDialog({
        multiple: false,
        filters: SQL_SOURCE_FILE_FILTERS,
      });
      if (typeof selected !== "string") return;
      patchWs({ addingFile: true, error: null });
      try {
        await api.sqlRegisterFile(selected);
        const files = await api.sqlListFiles();
        patchWs({ files, addingFile: false, validation: null, plan: null });
        await get().sqlRefreshSchema();
      } catch (e) {
        patchWs({ addingFile: false, error: String(e) });
      }
    },

    sqlRemoveFile: async (alias) => {
      try {
        await api.sqlUnregisterFile(alias);
      } catch (e) {
        patchWs({ error: String(e) });
      }
      const files = await api.sqlListFiles().catch(() => get().sqlWorkspace.files);
      patchWs({ files, validation: null, plan: null });
      await get().sqlRefreshSchema();
    },

    sqlRefreshSchema: async () => {
      const ws = get().sqlWorkspace;
      const selection = sqlSelectionOf(get().tabs, ws);
      patchWs({ schemaLoading: true });
      try {
        const schema = await api.sqlSchema(selection);
        if (!get().sqlWorkspace.open) return;
        patchWs({ schema, schemaLoading: false });
      } catch (e) {
        patchWs({ schemaLoading: false, error: String(e) });
      }
    },

    sqlValidate: async () => {
      const request = sqlRequestOf(get().tabs, get().sqlWorkspace);
      patchWs({ error: null });
      try {
        const validation = await api.sqlValidate(request);
        patchWs({ validation, plan: null, view: "results" });
      } catch (e) {
        patchWs({ error: String(e) });
      }
    },

    sqlExplain: async () => {
      const request = sqlRequestOf(get().tabs, get().sqlWorkspace);
      patchWs({ error: null });
      try {
        const plan = await api.sqlExplain(request);
        patchWs({ plan, view: "plan" });
      } catch (e) {
        patchWs({ error: String(e), plan: null });
      }
    },

    sqlRun: async () => {
      const ws0 = get().sqlWorkspace;
      if (ws0.running) return;
      const request = sqlRequestOf(get().tabs, ws0);
      patchWs({
        running: true,
        runJobId: null,
        runProcessed: 0,
        error: null,
        notice: null,
        result: null,
        extraRows: [],
        loadingMore: false,
        view: "results",
      });
      try {
        const result = await api.sqlRun(request);
        patchWs({ result, running: false, runJobId: null });
      } catch (e) {
        if (isCancelledError(e)) {
          patchWs({ running: false, runJobId: null, notice: "Query cancelled" });
        } else {
          patchWs({ running: false, runJobId: null, error: String(e) });
        }
      }
      // The engine appended this run to the persisted history whatever the
      // outcome; re-read it so the dropdown reflects it (optimistic + reconcile).
      const optimistic = pushHistoryEntry(get().sqlWorkspace.history, {
        sql: request.sql,
        params: request.params,
        sources: [],
        ranAtMs: Date.now(),
        status: get().sqlWorkspace.result ? "done" : "failed",
      });
      patchWs({ history: optimistic });
      const history = await api.sqlHistory().catch(() => get().sqlWorkspace.history);
      patchWs({ history });
    },

    sqlCancelRun: async () => {
      const ws = get().sqlWorkspace;
      if (ws.runJobId != null) await api.cancelJob(ws.runJobId).catch(() => undefined);
    },

    sqlLoadMore: async () => {
      const ws = get().sqlWorkspace;
      if (!ws.result || ws.loadingMore) return;
      const loaded = ws.result.rows.length + ws.extraRows.length;
      if (loaded >= ws.result.rowCount) return;
      patchWs({ loadingMore: true });
      try {
        const window = await api.sqlResultRows(ws.result.resultId, loaded, 500);
        const cur = get().sqlWorkspace;
        if (cur.result?.resultId !== ws.result.resultId) return;
        patchWs({ extraRows: [...cur.extraRows, ...window.rows], loadingMore: false });
      } catch (e) {
        if (get().sqlWorkspace.result?.resultId !== ws.result.resultId) return;
        patchWs({ loadingMore: false, error: String(e) });
      }
    },

    sqlMaterialize: async (forceIndexed) => {
      const ws = get().sqlWorkspace;
      if (!ws.result) return;
      if (get().derive) {
        patchWs({ error: "Another derived-document job is already running." });
        return;
      }
      patchWs({ error: null, notice: null });
      try {
        const started = await api.sqlMaterialize(ws.result.resultId, forceIndexed);
        set({
          derive: {
            jobId: started.jobId,
            docId: started.docId,
            kind: "sqlMaterialize",
            processed: 0,
            total: null,
            message: null,
          },
        });
        consumeEarlyFinish(started.jobId);
      } catch (e) {
        patchWs({ error: String(e) });
      }
    },

    sqlExport: async () => {
      const ws = get().sqlWorkspace;
      if (!ws.result || ws.exporting) return;
      const dest = await saveFileDialog({
        defaultPath: "query-result.csv",
        filters: [
          { name: "CSV", extensions: ["csv"] },
          { name: "TSV", extensions: ["tsv"] },
        ],
      });
      if (typeof dest !== "string") return;
      const options: ExportOptions = {
        delimiter: dest.toLowerCase().endsWith(".tsv") ? "\t" : ",",
        encoding: "utf-8",
        quoteStyle: "minimal",
        lineEnding: "lf",
        bom: false,
        includeHeaders: true,
      };
      patchWs({ exporting: true, exportJobId: null, error: null, notice: null });
      try {
        const rows = await api.sqlExport(ws.result.resultId, dest, options);
        patchWs({
          exporting: false,
          exportJobId: null,
          notice: `Exported ${rows.toLocaleString()} row${rows === 1 ? "" : "s"}`,
        });
      } catch (e) {
        if (isCancelledError(e)) {
          patchWs({ exporting: false, exportJobId: null, notice: "Export cancelled" });
        } else {
          patchWs({ exporting: false, exportJobId: null, error: String(e) });
        }
      }
    },

    sqlLoadFromHistory: (entry) => {
      patchWs({
        sql: entry.sql,
        params: mergeDetectedParams(entry.params, entry.sql),
        validation: null,
        plan: null,
        notice: null,
        error: null,
      });
    },

    sqlClearHistory: async () => {
      try {
        await api.sqlHistoryClear();
        patchWs({ history: [] });
      } catch (e) {
        patchWs({ error: String(e) });
      }
    },

    sqlSaveCurrent: async (name) => {
      const ws = get().sqlWorkspace;
      const trimmed = name.trim();
      if (trimmed === "") return;
      const selection = sqlSelectionOf(get().tabs, ws);
      const sources = [
        ...selection.documents.map((d) => `doc:${d.docId}`),
        ...selection.files,
        ...(selection.database ? [selection.database] : []),
      ];
      const query: SavedQuery = {
        id:
          globalThis.crypto?.randomUUID?.() ??
          `query-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: trimmed,
        sql: ws.sql,
        params: ws.params,
        sources,
      };
      await editSavedQueries(
        (saved) => [...saved.filter((q) => q.name !== trimmed), query],
        `Saved query "${trimmed}" to the project`,
      );
    },

    sqlLoadSavedQuery: (query) => {
      patchWs({
        sql: query.sql,
        params: mergeDetectedParams(query.params, query.sql),
        validation: null,
        plan: null,
        notice: `Loaded "${query.name}"`,
        error: null,
      });
    },

    sqlDeleteSaved: (id) =>
      editSavedQueries((saved) => {
        const kept = saved.filter((q) => q.id !== id);
        if (!id || kept.length !== saved.length - 1) {
          throw new Error("Cannot delete this saved query without a unique ID.");
        }
        return kept;
      }),

    // ----- database export (F35) -------------------------------------------------

    openDbExport: async () => {
      const meta = activeMeta();
      if (!meta || get().dbExport) return;
      const form: ExportForm = {
        path: null,
        table: suggestTableName(meta.fileName),
        mode: "create",
        conflictPolicy: "abort",
        confirmReplace: false,
        overrides: {},
      };
      set({
        dbExport: {
          docId: meta.id,
          docName: meta.fileName,
          form,
          preview: null,
          previewLoading: false,
          previewError: null,
          jobId: null,
          processed: 0,
          total: null,
          result: null,
          error: null,
        },
      });
      // First preview immediately (empty target = default mapping + conversion
      // scan); a target is only required to actually run the write.
      await get().previewDbExport();
    },

    closeDbExport: () => {
      if (dbPreviewTimer !== null) {
        clearTimeout(dbPreviewTimer);
        dbPreviewTimer = null;
      }
      const st = get().dbExport;
      if (st?.jobId != null) void api.cancelJob(st.jobId).catch(() => undefined);
      set({ dbExport: null });
    },

    patchDbExportForm: (patch) => {
      const st = get().dbExport;
      if (!st || st.starting || st.jobId != null) return;
      // Invalidate the current preview synchronously: it was computed for the
      // OLD form and must not stay actionable against the patched one. Bumping
      // the token makes any preview invoke already in flight fail its staleness
      // guard when it resolves, so an earlier response cannot repopulate a
      // preview for the previous path/mapping. Clearing `preview` disables the
      // Export button until a fresh preview for the new form lands (the
      // debounced refresh below), so a user can never start an export whose
      // blockers/failure counts were measured against a different spec.
      dbPreviewToken++;
      const form = { ...st.form, ...patch };
      if (
        form.path !== st.form.path ||
        form.table !== st.form.table ||
        form.mode !== st.form.mode
      ) {
        form.confirmReplace = false;
      }
      set({
        dbExport: {
          ...st,
          form,
          preview: null,
          previewLoading: true,
          previewError: null,
          result: null,
          error: null,
        },
      });
      if (dbPreviewTimer !== null) clearTimeout(dbPreviewTimer);
      dbPreviewTimer = setTimeout(() => {
        dbPreviewTimer = null;
        void get().previewDbExport();
      }, 300);
    },

    chooseDbExportTarget: async (create) => {
      const st = get().dbExport;
      if (!st || st.starting || st.jobId != null) return;
      const chosen = create
        ? await saveFileDialog({
            defaultPath: `${suggestTableName(st.docName)}.sqlite`,
            filters: DB_FILE_FILTERS,
          })
        : await openFileDialog({ multiple: false, filters: DB_FILE_FILTERS });
      if (typeof chosen !== "string" || get().dbExport?.form !== st.form) return;
      // Picking a brand-new file forces create mode (append/replace need an
      // existing table).
      const patch: Partial<ExportForm> = create
        ? { path: chosen, mode: "create" }
        : { path: chosen };
      get().patchDbExportForm(patch);
    },

    previewDbExport: async () => {
      const st = get().dbExport;
      if (!st || st.starting || st.jobId != null) return;
      const token = ++dbPreviewToken;
      set({ dbExport: { ...st, previewLoading: true, previewError: null } });
      try {
        const preview = await api.dbExportPreview(st.docId, buildSpec(st.form));
        // Ignore a stale response (a newer edit superseded this one).
        const cur = get().dbExport;
        if (!cur || cur.docId !== st.docId || token !== dbPreviewToken) return;
        set({ dbExport: { ...cur, preview, previewLoading: false } });
      } catch (e) {
        const cur = get().dbExport;
        if (!cur || cur.docId !== st.docId || token !== dbPreviewToken) return;
        set({
          dbExport: { ...cur, preview: null, previewLoading: false, previewError: String(e) },
        });
      }
    },

    runDbExport: async () => {
      const st = get().dbExport;
      if (!st || st.starting || st.jobId != null || st.previewLoading) return;
      if (!st.preview || !canRunExport(st.form, st.preview)) return;
      const pending = { ...st, starting: true, error: null, result: null };
      set({ dbExport: pending });
      try {
        const jobId = await api.startDbExport(st.docId, st.preview.revision, buildSpec(st.form));
        if (get().dbExport !== pending) {
          await api.cancelJob(jobId).catch(() => undefined);
          return;
        }
        set({ dbExport: { ...pending, starting: false, jobId, processed: 0, total: null } });
        consumeEarlyFinish(jobId);
      } catch (e) {
        if (get().dbExport === pending) {
          set({ dbExport: { ...pending, starting: false, error: String(e) } });
        }
      }
    },

    cancelDbExport: async () => {
      const jobId = get().dbExport?.jobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    exportJson: async (options, scope) => {
      const meta = activeMeta();
      if (!meta) return;
      const chosen = await saveFileDialog({
        defaultPath: suggestJsonFileName(meta.fileName, options.format),
        filters: JSON_FILE_FILTERS,
      });
      if (!chosen) return;
      try {
        // plan() rejects invalid options / duplicate output paths here, BEFORE
        // any job spawns — the invoke itself throws and we surface it.
        const jobId = await api.jsonExport(meta.id, chosen, options, scope, meta.revision);
        const finished = await awaitJob(jobId);
        if (finished.status === "failed") {
          set({ error: finished.error ?? "JSON export failed" });
        }
      } catch (e) {
        set({ error: String(e) });
      }
    },

    // ----- Parquet / Arrow interop (F32) ------------------------------------------

    openColumnarInspect: async (path) => {
      // Reuse an already-open tab for this source rather than re-inspecting.
      const existing = findOpenTab(path);
      if (existing) {
        set((s) => switchOnOpen(s, existing.id));
        return;
      }
      const fileName = path.split(/[\\/]/).pop() ?? path;
      set({ columnarOpen: { path, fileName, inspection: null, loading: true, error: null } });
      try {
        const inspection = await api.columnarInspect(path);
        // The dialog may have been dismissed while the invoke was in flight.
        if (get().columnarOpen?.path !== path) return;
        set((s) =>
          s.columnarOpen ? { columnarOpen: { ...s.columnarOpen, inspection, loading: false } } : {},
        );
      } catch (e) {
        if (get().columnarOpen?.path !== path) return;
        set((s) =>
          s.columnarOpen
            ? { columnarOpen: { ...s.columnarOpen, loading: false, error: String(e) } }
            : {},
        );
      }
    },

    // ----- Excel .xlsx interoperability (F34) --------------------------------------

    openExcelImport: async (path) => {
      const fileName = path.split(/[\\/]/).pop() ?? path;
      set({
        excelImport: {
          path,
          fileName,
          workbook: null,
          inspectJobId: null,
          inspectError: null,
          options: null,
          preview: null,
          previewJobId: null,
          previewProcessed: 0,
          previewTotal: null,
          previewError: null,
        },
      });
      // Inspect the workbook (the chooser tree). The dialog drives the per-source
      // preview once this lands and it has picked a default source.
      const pending = get().excelImport;
      let jobId: number | null = null;
      try {
        jobId = await api.excelInspect(path);
        if (get().excelImport !== pending) {
          await api.cancelJob(jobId).catch(() => undefined);
          return;
        }
        set((s) =>
          s.excelImport ? { excelImport: { ...s.excelImport, inspectJobId: jobId } } : {},
        );
        const finished = await awaitJob(jobId);
        if (get().excelImport?.inspectJobId !== jobId) return;
        if (finished.status === "done") {
          const workbook = await api.getExcelInspect(jobId);
          if (get().excelImport?.inspectJobId !== jobId) return;
          if (!workbook) throw new Error("Could not load the workbook. Open it again.");
          set((s) =>
            s.excelImport
              ? { excelImport: { ...s.excelImport, workbook, inspectJobId: null } }
              : {},
          );
        } else if (finished.status === "failed") {
          set((s) =>
            s.excelImport
              ? {
                  excelImport: {
                    ...s.excelImport,
                    inspectJobId: null,
                    inspectError: finished.error ?? "could not read the workbook",
                  },
                }
              : {},
          );
        } else {
          set((s) =>
            s.excelImport ? { excelImport: { ...s.excelImport, inspectJobId: null } } : {},
          );
        }
      } catch (e) {
        const current = get().excelImport;
        if (!current || (jobId == null ? current !== pending : current.inspectJobId !== jobId)) {
          return;
        }
        set({ excelImport: { ...current, inspectJobId: null, inspectError: String(e) } });
      }
    },

    openColumnarRestore: async (path) => {
      // Non-interactive columnar restore (F37 project open). Reuse an already
      // open tab, otherwise reopen the source as an indexed READ-ONLY document
      // with default policies — no inspect dialog. Indexed is the memory-safe,
      // prompt-free reproduction of a columnar source (it never hits the F10
      // memory decision, and indexed documents stay read-only unless the user
      // later converts them). The open is a job, so await it here rather than
      // via the shared `indexing` pipeline: the restore's later steps (tab
      // order, annotations, view reapply) need the tab to exist synchronously.
      const existing = findOpenTab(path);
      if (existing) {
        set((s) => switchOnOpen(s, existing.id));
        return;
      }
      try {
        const started = await api.columnarOpenIndexed(path, defaultColumnarOpenOptions());
        const finished = await awaitJob(started.jobId);
        if (finished.status !== "done") {
          // A restore only warns on incompatibility; a failed columnar open
          // surfaces its message but never blocks the rest of the project.
          if (finished.status === "failed") {
            set({ error: finished.error ?? `Could not restore ${path}` });
          }
          return;
        }
        const meta = await api.getMeta(started.docId);
        set((s) => ({ ...switchOnOpen(s, meta.id), tabs: [...s.tabs, meta] }));
        pushRecent(path);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    dismissColumnarInspect: () => {
      set({ columnarOpen: null });
      void pumpProjectOpen();
    },

    columnarOpenIndexed: async (options) => {
      const st = get().columnarOpen;
      if (!st || get().indexing || startingOpen) return;
      startingOpen = true;
      // The open job reports progress in rows (ctx.set_total = row count); use
      // the inspected row count as the placeholder until the first event.
      const total = st.inspection?.rowCount ?? null;
      try {
        const started = await api.columnarOpenIndexed(st.path, options);
        // Hand off to the shared indexing pipeline; its completion adds the tab.
        set({
          columnarOpen: null,
          indexing: {
            jobId: started.jobId,
            docId: started.docId,
            kind: "openIndexed",
            path: st.path,
            processed: 0,
            total,
            unit: "rows",
          },
        });
        consumeEarlyFinish(started.jobId);
      } catch (e) {
        // Keep the dialog open and surface the failure inline.
        set((s) =>
          s.columnarOpen
            ? { columnarOpen: { ...s.columnarOpen, error: String(e) } }
            : { error: String(e) },
        );
      } finally {
        finishStartingOpen();
      }
    },

    columnarOpenEditable: async (options, force) => {
      const st = get().columnarOpen;
      if (!st || get().indexing || startingOpen) return;
      startingOpen = true;
      // Reports progress in rows, like the indexed open above.
      const total = st.inspection?.rowCount ?? null;
      try {
        const started = await api.columnarOpenEditable(st.path, options, force);
        set({
          columnarOpen: null,
          indexing: {
            jobId: started.jobId,
            docId: started.docId,
            kind: "openIndexed",
            path: st.path,
            processed: 0,
            total,
            unit: "rows",
          },
        });
        consumeEarlyFinish(started.jobId);
      } catch (e) {
        // Typically the memory-estimate refusal (force=false); keep the dialog
        // open so the user can choose "open editable anyway".
        set((s) =>
          s.columnarOpen
            ? { columnarOpen: { ...s.columnarOpen, error: String(e) } }
            : { error: String(e) },
        );
      } finally {
        finishStartingOpen();
      }
    },

    runColumnarExport: async (options, scope) => {
      const meta = activeMeta();
      if (!meta || get().columnarExportResult.running) return;
      const chosen = await saveFileDialog({
        defaultPath: suggestColumnarFileName(meta.fileName, options.format),
        filters: COLUMNAR_FILE_FILTERS,
      });
      if (!chosen) return;
      set({ columnarExportResult: { running: true, report: null, error: null } });
      try {
        // The invoke resolves the scope and checks the revision up front, so an
        // invalid scope / stale snapshot rejects here before any job spawns.
        const jobId = await api.columnarExport(meta.id, chosen, options, scope, meta.revision);
        const finished = await awaitJob(jobId);
        if (finished.status === "done") {
          const report = await api.getColumnarExportReport(jobId).catch(() => null);
          set({ columnarExportResult: { running: false, report, error: null } });
        } else if (finished.status === "failed") {
          set({
            columnarExportResult: {
              running: false,
              report: null,
              error: finished.error ?? "export failed",
            },
          });
        } else {
          // Cancelled: back to the config phase with nothing written.
          set({ columnarExportResult: { running: false, report: null, error: null } });
        }
      } catch (e) {
        set({ columnarExportResult: { running: false, report: null, error: String(e) } });
      }
    },

    clearColumnarExport: () =>
      set({ columnarExportResult: { running: false, report: null, error: null } }),

    runExcelPreview: async (options) => {
      const st = get().excelImport;
      if (!st) return;
      // Supersede any in-flight preview: cancel it and reset progress.
      if (st.previewJobId != null) void api.cancelJob(st.previewJobId).catch(() => undefined);
      const pending = {
        ...st,
        previewJobId: null,
        previewProcessed: 0,
        previewTotal: null,
        previewError: null,
      };
      set({ excelImport: pending });
      let jobId: number | null = null;
      try {
        jobId = await api.excelImportPreview(st.path, options);
        if (get().excelImport !== pending) {
          await api.cancelJob(jobId).catch(() => undefined);
          return;
        }
        set({ excelImport: { ...pending, previewJobId: jobId } });
        const finished = await awaitJob(jobId);
        // A newer preview may have superseded this one.
        if (get().excelImport?.previewJobId !== jobId) return;
        if (finished.status === "done") {
          const preview = await api.getExcelImportPreview(jobId);
          if (get().excelImport?.previewJobId !== jobId) return;
          if (!preview) throw new Error("Could not load the Excel preview. Scan again.");
          set((s) =>
            s.excelImport
              ? {
                  excelImport: {
                    ...s.excelImport,
                    previewJobId: null,
                    preview,
                    options,
                    previewError: null,
                  },
                }
              : {},
          );
        } else if (finished.status === "failed") {
          set((s) =>
            s.excelImport
              ? {
                  excelImport: {
                    ...s.excelImport,
                    previewJobId: null,
                    previewError: finished.error ?? "preview failed",
                  },
                }
              : {},
          );
        } else {
          set((s) =>
            s.excelImport ? { excelImport: { ...s.excelImport, previewJobId: null } } : {},
          );
        }
      } catch (e) {
        const current = get().excelImport;
        if (!current || (jobId == null ? current !== pending : current.previewJobId !== jobId)) {
          return;
        }
        set({ excelImport: { ...current, previewJobId: null, previewError: String(e) } });
      }
    },

    cancelExcelPreview: async () => {
      const jobId = get().excelImport?.previewJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    applyExcelImport: async (options) => {
      const st = get().excelImport;
      // One derive slot at a time (shared with append/join/group/reshape/json).
      if (!st || get().derive || startingOpen) return;
      startingOpen = true;
      set({ deriveError: null });
      try {
        const started = await api.excelImportApply(st.path, options);
        get().trackDerive(started.jobId, started.docId, "excelImport");
        pushRecent(st.path);
      } catch (e) {
        reportDeriveError("excelImport", String(e));
      } finally {
        finishStartingOpen();
      }
    },

    dismissExcelImport: () => {
      const st = get().excelImport;
      if (st?.inspectJobId != null) void api.cancelJob(st.inspectJobId).catch(() => undefined);
      if (st?.previewJobId != null) void api.cancelJob(st.previewJobId).catch(() => undefined);
      set({ excelImport: null, deriveError: null });
      void pumpProjectOpen();
    },

    exportExcel: async (sheets, options, suggestedName) => {
      if (sheets.length === 0) return;
      const chosen = await saveFileDialog({
        defaultPath: suggestedName,
        filters: EXCEL_FILE_FILTERS,
      });
      if (!chosen) return;
      try {
        // plan_export() runs BEFORE the job spawns — revisions, sheet names and
        // Excel's row/column limits reject the invoke synchronously, so an
        // over-limit export never begins writing. We surface that rejection here.
        const jobId = await api.excelExport(sheets, chosen, options);
        const finished = await awaitJob(jobId);
        if (finished.status === "failed") {
          set({ error: finished.error ?? "Excel export failed" });
        }
      } catch (e) {
        set({ error: String(e) });
      }
    },

    // ----- compare (F09) -----------------------------------------------------------

    runCompare: async (rightDocId, spec) => {
      const left = activeMeta();
      const right = get().tabs.find((t) => t.id === rightDocId);
      if (!left || !right || get().compare.jobId != null) return;
      try {
        const jobId = await api.startCompare(
          left.id,
          rightDocId,
          spec,
          left.revision,
          right.revision,
        );
        set({
          compare: { ...initialCompare, jobId },
        });
        consumeEarlyFinish(jobId);
      } catch (e) {
        set((s) => ({ compare: { ...s.compare, error: String(e) } }));
      }
    },

    cancelCompare: async () => {
      const jobId = get().compare.jobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    clearCompare: () => set({ compare: initialCompare }),

    exportCompare: async (which) => {
      const { compare } = get();
      if (compare.compareId == null || !compare.info) return;
      const left = get().tabs.find((t) => t.id === compare.info?.leftDoc);
      const suggested =
        which === "report"
          ? `${left?.fileName ?? "compare"}.changes.json`
          : `${left?.fileName ?? "compare"}.${which}.csv`;
      const chosen = await saveFileDialog({ defaultPath: suggested, filters: FILE_FILTERS });
      if (!chosen) return;
      const options: ExportOptions = {
        delimiter: left?.delimiter || ",",
        encoding: "UTF-8",
        quoteStyle: "minimal",
        lineEnding: left?.lineEnding ?? "lf",
        bom: false,
        includeHeaders: true,
        backup: "none",
      };
      try {
        const jobId = await api.startCompareExport(compare.compareId, which, chosen, options);
        const finished = await awaitJob(jobId);
        if (finished.status === "failed") {
          set({ error: finished.error ?? "export failed" });
        }
      } catch (e) {
        set({ error: String(e) });
      }
    },

    jumpToDocCell: async (docId, row) => {
      if (get().activeId !== docId && get().tabs.some((t) => t.id === docId)) {
        get().setActive(docId);
      }
      await get().jumpToCell(row, 0);
    },

    // ----- duplicate finder (F07) -------------------------------------------------

    startDuplicateScan: async (spec, scope) => {
      const meta = activeMeta();
      if (!meta || get().dedup.scanJobId != null) return;
      const scan = { spec, scope };
      set({ dedup: { ...initialDedup, scan } });
      try {
        const jobId = await api.startDuplicateScan(meta.id, spec, scope, meta.revision);
        if (get().dedup.scan !== scan) return;
        set((s) => ({
          dedup: { ...s.dedup, scanJobId: jobId },
          // F39: remember the spec/scope so a duplicate-status facet resolves
          // against the same grouping without re-prompting.
          facets: { ...s.facets, dedupContext: { spec, scope } },
        }));
        consumeEarlyFinish(jobId);
      } catch (e) {
        if (get().dedup.scan !== scan) return;
        set((s) => ({ dedup: { ...s.dedup, error: String(e) } }));
      }
    },

    cancelDuplicateScan: async () => {
      const jobId = get().dedup.scanJobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    clearDuplicateReport: () => set({ dedup: initialDedup }),

    filterToDuplicates: async (spec, scope) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        const updated = await api.applyDuplicateFilter(meta.id, spec, scope, meta.revision);
        reloadDoc(updated);
        return get().activeId === meta.id && updated.filtered;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    applyDedup: async (spec, scope, keep, expectedRevision) => {
      const meta = activeMeta();
      if (!meta) return false;
      try {
        const jobId = await api.applyDeduplicate(meta.id, spec, scope, keep, expectedRevision);
        const finished = await awaitJob(jobId);
        if (finished.status !== "done") {
          if (finished.status === "failed") {
            set({ error: finished.error ?? "deduplication failed" });
          }
          return false;
        }
        const updated = await api.getMeta(meta.id);
        reloadDoc(updated);
        set((s) => ({ dedup: { ...s.dedup, report: null } }));
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    // ----- data-cleaning transforms (F06) ----------------------------------------

    applyTransformSpec: async (spec, scope, policy, expectedRevision) => {
      const meta = activeMeta();
      if (!meta) return false;
      const hadFilter = meta.filtered;
      // Capture THIS document's filter spec now: by the time the job ends the
      // user may have switched tabs (restoring another document's filter
      // state) or closed the dialog.
      const filterSpec = get().filter.spec;
      try {
        const jobId = await api.applyTransform(meta.id, spec, scope, policy, expectedRevision);
        const finished = await awaitJob(jobId);
        if (finished.status !== "done") {
          if (finished.status === "failed") {
            set({ error: finished.error ?? "transform failed" });
          }
          return false;
        }
        const updated = await api.getMeta(meta.id);
        reloadDoc(updated);
        // The backend dropped the filter view before committing; recompute it
        // from the captured filter spec so the user's view survives the edit.
        if (hadFilter) {
          try {
            const refiltered = await api.setFilter(meta.id, filterSpec);
            reloadDoc(refiltered);
          } catch {
            // The spec may reference a column the transform removed.
          }
        }
        return true;
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
    },

    // ----- column explorer (F05) ------------------------------------------------

    setExplorerOpen: (open) => {
      set((s) => ({
        explorer: { ...s.explorer, open },
        // The side area shows one panel at a time.
        diagnosticsOpen: open ? false : s.diagnosticsOpen,
        recordFormOpen: open ? false : s.recordFormOpen,
        facets: open ? { ...s.facets, open: false } : s.facets,
      }));
    },

    setExplorerColumn: (column) => {
      set({ activeExplorerColumn: column });
    },

    setExplorerScope: (scope) => {
      set((s) => ({ explorer: { ...s.explorer, scope } }));
    },

    refreshExplorerProfile: async () => {
      const meta = activeMeta();
      const { explorer, activeExplorerColumn } = get();
      if (!meta || !explorer.open || meta.colCount === 0) return;
      const column = Math.min(activeExplorerColumn ?? 0, meta.colCount - 1);
      try {
        // Served from the per-column cache whenever it is still valid.
        const cached = await api.getColumnProfile(meta.id, column, explorer.scope);
        if (cached) {
          set((s) => ({
            explorer: { ...s.explorer, profile: cached, jobId: null, error: null },
          }));
          return;
        }
        const jobId = await api.startColumnProfile(meta.id, column, explorer.scope, meta.revision);
        set((s) => ({
          explorer: { ...s.explorer, jobId, processed: 0, total: null, error: null },
        }));
        consumeEarlyFinish(jobId);
      } catch (e) {
        set((s) => ({ explorer: { ...s.explorer, error: String(e), jobId: null } }));
      }
    },

    cancelExplorerProfile: async () => {
      const jobId = get().explorer.jobId;
      if (jobId != null) await api.cancelJob(jobId).catch(() => undefined);
    },

    applyValueFilter: async (value, mode) => {
      const { activeExplorerColumn, filter } = get();
      const column = activeExplorerColumn ?? 0;
      const condition = valueCondition(column, value, mode === "exclude");
      const spec =
        mode === "and" ? withAndConditions(filter.spec, [condition]) : specOf([condition]);
      set((s) => ({ filter: { ...s.filter, spec } }));
      await mutate((id) => api.setFilter(id, spec));
      void get().refreshExplorerProfile();
    },

    applyRangeFilter: async (min, max) => {
      const { activeExplorerColumn, filter } = get();
      const column = activeExplorerColumn ?? 0;
      const conditions = rangeConditions(column, min, max);
      if (conditions.length === 0) return;
      const spec = withAndConditions(filter.spec, conditions);
      set((s) => ({ filter: { ...s.filter, spec } }));
      await mutate((id) => api.setFilter(id, spec));
      void get().refreshExplorerProfile();
    },

    // ----- multi-facet exploration (F39) ---------------------------------------

    setFacetsOpen: (open) => {
      set((s) => ({
        facets: { ...s.facets, open },
        // The side rail shows one panel at a time.
        explorer: open ? { ...s.explorer, open: false } : s.explorer,
        diagnosticsOpen: open ? false : s.diagnosticsOpen,
        changesOpen: open ? false : s.changesOpen,
        annotationsPanelOpen: open ? false : s.annotationsPanelOpen,
        recordFormOpen: open ? false : s.recordFormOpen,
      }));
    },

    setFacetConfig: (config) => applyFacetConfig(config),

    addFacet: (kind, columnId, semantic) =>
      applyFacetConfig(
        addFacetToConfig(get().facets.config, createFacetSpec(kind, columnId, semantic)),
      ),

    removeFacet: (id) => applyFacetConfig(removeFacetFromConfig(get().facets.config, id)),

    patchFacet: (id, patch) => {
      // Layout-only tweaks (pin/collapse/width) never need a backend round trip;
      // display tuning (search/topN/bins) does, since it changes the buckets.
      const next = updateFacet(get().facets.config, id, (f) => ({ ...f, ...patch }));
      const recompute =
        "search" in patch || "topN" in patch || "bins" in patch || "semantic" in patch;
      if (recompute) applyFacetConfig(next);
      else set((s) => ({ facets: { ...s.facets, config: next } }));
    },

    toggleFacetValue: (id, key) =>
      applyFacetConfig(updateSelection(get().facets.config, id, (sel) => toggleValue(sel, key))),

    setFacetMode: (id, mode) =>
      applyFacetConfig(updateSelection(get().facets.config, id, (sel) => setMode(sel, mode))),

    toggleFacetMode: (id) =>
      applyFacetConfig(updateSelection(get().facets.config, id, (sel) => toggleMode(sel))),

    setFacetRange: (id, min, max) =>
      applyFacetConfig(updateSelection(get().facets.config, id, (sel) => setRange(sel, min, max))),

    clearFacet: (id) =>
      applyFacetConfig(updateSelection(get().facets.config, id, (sel) => clearSelection(sel))),

    clearAllFacets: () =>
      applyFacetConfig({
        facets: get().facets.config.facets.map((f) => ({
          ...f,
          selection: clearSelection(f.selection),
        })),
      }),

    reorderFacet: (from, to) => applyFacetConfig(moveFacet(get().facets.config, from, to)),

    syncFacets: async () => {
      const meta = activeMeta();
      const { facets } = get();
      // Not gated on the panel being open: restoring a saved view must apply the
      // facet row view even while the panel is collapsed. Callers that only care
      // when the panel is visible guard at their own call site.
      if (!meta) return;
      const { config, dedupContext } = facets;
      const dedup = dedupContext?.spec ?? null;
      const dedupScope = dedupContext?.scope ?? null;
      const active = anyFacetActive(config);
      // Claim the newest-sync token before any await. A later sync (a newer
      // selection) bumps this again; each await below re-checks it so a stale
      // response for an older config can't clobber the newer one.
      const token = ++facetSyncSeq;
      const superseded = () => facetSyncSeq !== token || get().activeId !== meta.id;
      set((s) => ({ facets: { ...s.facets, loading: true, error: null } }));
      try {
        // 1. Drive the grid row view — but only touch the filter when a facet is
        //    (or was) active, so merely opening the empty panel never clears a
        //    filter applied by other means. A view op: bumps the revision, never
        //    dirties, never enters undo.
        let working = meta;
        if (active || facets.applied) {
          const applied = await api.applyFacets(meta.id, config, meta.revision, dedup, dedupScope);
          // A newer selection started syncing while applyFacets was in flight:
          // drop this response so it can't apply an older config's row view.
          if (superseded()) return;
          reloadDoc(applied);
          working = applied;
        }
        // 2. Cross-filtered counts against the (possibly bumped) revision.
        const results = await api.computeFacets(
          working.id,
          config,
          working.revision,
          dedup,
          dedupScope,
        );
        if (superseded()) return; // newer sync (or doc switch) owns the state now
        set((s) => ({
          facets: { ...s.facets, results, applied: active, loading: false, error: null },
        }));
      } catch (e) {
        // Only the newest sync owns the loading/error state; a superseded sync
        // that errors (e.g. a stale-revision rejection) must stay silent.
        if (facetSyncSeq !== token) return;
        set((s) => ({ facets: { ...s.facets, loading: false, error: String(e) } }));
      }
    },

    copyFacet: async (id) => {
      const result = get().facets.results?.facets.find((f) => f.id === id);
      if (!result) return;
      await writeClipboard(facetClipboardText(result)).catch(() => undefined);
    },

    convertFacetsToFilter: async () => {
      const meta = activeMeta();
      const { config } = get().facets;
      if (!meta) return;
      try {
        const conversion = await api.convertFacetsToFilter(meta.id, config);
        const summary = summarizeConversion(conversion);
        if (summary.empty) {
          set({
            error:
              summary.dropped.length > 0
                ? `No facet could be converted to a filter. ${describeDropped(summary.dropped)}`
                : "There are no active facets to convert.",
          });
          return;
        }
        // Surface the built filter in the existing FilterDialog for review/edit.
        const hydrated = hydrateFilter(conversion.filter);
        const spec: FilterGroup = { ...hydrated, type: "group", id: hydrated.id ?? "root" };
        set((s) => ({
          filter: { ...s.filter, spec },
          activeModal: "filter",
          error: summary.dropped.length > 0 ? describeDropped(summary.dropped) : s.error,
        }));
      } catch (e) {
        set({ error: String(e) });
      }
    },

    // ----- file profiles (F08) -------------------------------------------------

    saveProfiles: async (profiles) => {
      const settings: AppSettings = {
        ...(get().settings ?? { version: 1, profiles: [] }),
        profiles,
      };
      set({ settings });
      try {
        await api.setSettings(settings);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    applyProfile: (profile) => {
      // Manual application always goes through the previewed reopen flow, so
      // a dirty document gets its Save/Discard/Cancel confirmation (F02).
      set({ profileSuggestion: null });
      get().openReopenDialog({
        delimiter: profile.delimiter ?? undefined,
        encoding: profile.encoding ?? undefined,
        hasHeaderRow: profile.hasHeaderRow ?? undefined,
      });
    },

    dismissProfileSuggestion: () => set({ profileSuggestion: null }),

    runProfileValidation: async (profile) => {
      const meta = activeMeta();
      if (!meta) return;
      try {
        const validation = await api.validateProfile(meta.id, profile);
        set({ profileValidation: validation });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    clearProfileValidation: () => set({ profileValidation: null }),
  };
});

/** Convenience selector for the active document's metadata. */
export function useActiveMeta(): DocumentMeta | null {
  return useStore((s) => s.tabs.find((t) => t.id === s.activeId) ?? null);
}

/**
 * Whether the open project has unsaved changes (F37). Derived reactively from
 * the open documents, active tab, panel layout, each document's active named
 * view and the annotations-dirty flag versus the snapshot captured at the last
 * save/open, OR'd with the backend's own dirty flag (a relink/removal applied
 * while opening is already unsaved even though the snapshot matches its
 * just-captured baseline), so the dirty dot updates without event bookkeeping.
 */
export function useProjectDirty(): boolean {
  return useStore((s) => {
    if (s.project == null) return false;
    if (s.projectAnnotationsDirty) return true;
    const activeViews: Record<number, string | null> = {};
    for (const t of s.tabs) {
      activeViews[t.id] =
        t.id === s.activeId ? s.activeViewId : (s.uiStates[t.id]?.activeViewId ?? null);
    }
    return projectDirty(
      s.project.dirty,
      s.projectBaseline,
      projectSnapshot(
        s.tabs,
        s.activeId,
        {
          diagnostics: s.diagnosticsOpen,
          explorer: s.explorer.open,
          changes: s.changesOpen,
        },
        activeViews,
      ),
    );
  });
}
