import {
  CompactSelection,
  DataEditor,
  GridCellKind,
  TextCellEntry,
  type CellClickedEventArgs,
  type DataEditorProps,
  type DataEditorRef,
  type EditableGridCell,
  type GridCell,
  type GridColumn,
  type GridMouseEventArgs,
  type GridSelection,
  type Item,
  type ProvideEditorComponent,
  type Rectangle,
  type Theme,
} from "@glideapps/glide-data-grid";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { buildRecordIndex, cellNoteColumns } from "../lib/annotations";
import { shortcutCommand } from "../lib/commandDefs";
import { resolveCopyTarget } from "../lib/copyTarget";
import { SENSITIVITY_LABELS } from "../lib/dictionary";
import { matchAt } from "../lib/find";
import { indicesToRanges } from "../lib/gridSelection";
import {
  darkGridTheme,
  dirtyCellOverride,
  highlightCellOverride,
  lightGridTheme,
} from "../lib/gridTheme";
import { highlightAccent } from "../lib/highlight";
import { formatCellValue, isNumericType } from "../lib/schema";
import * as api from "../lib/tauri";
import { physicalToDisplay, projectColumns } from "../lib/viewProjection";
import { currentFindMatches, useStore } from "../store/useStore";
import type {
  CellExplanation,
  ColumnKind,
  ColumnSchema,
  DictionaryEntryView,
  DocumentMeta,
  LogicalType,
  PaintedCell,
  RowAnnotationView,
  Sensitivity,
} from "../types";
import { ColumnMenu, type ColumnMenuState } from "./ColumnMenu";

const MAX_PAGE_ROWS = 200;
// Each IPC response contains every physical column, including hidden ones.
// Keep pages smaller on wide sheets, with at least 16 rows per round trip.
const PAGE_CELLS = 32_768;
const MIN_PAGE_ROWS = 16;
const DEFAULT_COL_WIDTH = 160;
/** Grid row heights: default, and taller when wrap text (F12) is on. */
const ROW_HEIGHT = 34;
const WRAP_ROW_HEIGHT = 68;
/** Auto-fit (F12) measures the cached sample and clamps to these bounds. */
const AUTOFIT_MIN = 56;
const AUTOFIT_MAX = 640;
const AUTOFIT_PADDING = 26;

// Header type-badge sprites (Feather-style), rendered by glide-data-grid next
// to a column's title. The `ceesvee*` sprites badge a HEURISTICALLY DETECTED
// type (theme-coloured); the `ceesveeSchema*` sprites badge an EXPLICITLY
// DECLARED F31 logical type and are drawn in a fixed violet so a declaration
// reads distinctly from — and visually wins over — detection.
const DECLARED = "#8b5cf6"; // violet-500: "this type was declared, not guessed"

const glyph = (body: (stroke: string) => string) => (p: { fgColor: string }) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body(
    p.fgColor,
  )}</svg>`;

const NUMBER_BODY = (s: string) =>
  `<g stroke="${s}"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></g>`;
const DATE_BODY = (s: string) =>
  `<g stroke="${s}"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></g>`;
const BOOL_BODY = (s: string) => `<polyline points="20 6 9 17 4 12" stroke="${s}"/>`;
const TEXT_BODY = (s: string) =>
  `<g stroke="${s}"><path d="M4 7V4h16v3"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="8" y1="20" x2="16" y2="20"/></g>`;
const UUID_BODY = (s: string) =>
  `<g stroke="${s}"><circle cx="8" cy="15" r="4"/><line x1="10.85" y1="12.15" x2="19" y2="4"/><line x1="18" y1="5" x2="20" y2="7"/><line x1="15" y1="8" x2="17" y2="10"/></g>`;
const JSON_BODY = (s: string) =>
  `<g stroke="${s}"><path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1"/><path d="M16 3h1a2 2 0 0 1 2 2v5a2 2 0 0 1 2 2 2 2 0 0 1-2 2v5a2 2 0 0 1-2 2h-1"/></g>`;

const HEADER_ICONS: Record<string, (p: { fgColor: string }) => string> = {
  ceesveeNumber: glyph(NUMBER_BODY),
  ceesveeDate: glyph(DATE_BODY),
  ceesveeBool: glyph(BOOL_BODY),
  // Declared (F31): fixed violet, one per logical-type family.
  ceesveeSchemaNumber: glyph(() => NUMBER_BODY(DECLARED)),
  ceesveeSchemaDate: glyph(() => DATE_BODY(DECLARED)),
  ceesveeSchemaBool: glyph(() => BOOL_BODY(DECLARED)),
  ceesveeSchemaText: glyph(() => TEXT_BODY(DECLARED)),
  ceesveeSchemaUuid: glyph(() => UUID_BODY(DECLARED)),
  ceesveeSchemaJson: glyph(() => JSON_BODY(DECLARED)),
};

function iconForKind(kind: ColumnKind): string | undefined {
  switch (kind) {
    case "number":
      return "ceesveeNumber";
    case "date":
      return "ceesveeDate";
    case "bool":
      return "ceesveeBool";
    default:
      return undefined;
  }
}

/** The declared-schema badge sprite for a logical type (violet, F31). */
function iconForLogicalType(lt: LogicalType): string {
  switch (lt) {
    case "integer":
    case "decimal":
    case "float":
      return "ceesveeSchemaNumber";
    case "date":
    case "datetime":
      return "ceesveeSchemaDate";
    case "boolean":
      return "ceesveeSchemaBool";
    case "uuid":
      return "ceesveeSchemaUuid";
    case "json":
      return "ceesveeSchemaJson";
    default:
      return "ceesveeSchemaText";
  }
}

interface GridProps {
  meta: DocumentMeta;
  dataVersion: number;
  dark: boolean;
}

// Glide's text stays inside the overlay until onFinishedEditing fires.
// A file or tab shortcut must wait for that edit before acting on the tab.
const InlineEditor: ProvideEditorComponent<GridCell> = ({
  value,
  isHighlighted,
  validatedSelection,
  onChange,
  onFinishedEditing,
}) => {
  if (value.kind !== GridCellKind.Text) return null;
  return (
    <TextCellEntry
      autoFocus
      altNewline
      highlight={isHighlighted}
      validatedSelection={validatedSelection}
      style={value.allowWrapping ? { padding: "3px 8.5px" } : undefined}
      value={value.data}
      onChange={(e) => onChange({ ...value, data: e.target.value })}
      onKeyDown={async (e) => {
        const command = shortcutCommand(e.nativeEvent);
        if (!command?.allowInEditable || command.unavailableReason?.()) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const state = useStore.getState();
        const id = state.activeId;
        if (id == null) return;
        onFinishedEditing(value);
        const pending = state.pendingCellEdits(id);
        if (pending && !(await pending)) return;
        if (useStore.getState().activeId === id) command.run();
      }}
    />
  );
};

const provideEditor: DataEditorProps["provideEditor"] = (cell) =>
  cell.kind === GridCellKind.Text && !cell.readonly
    ? { editor: InlineEditor, disablePadding: cell.allowWrapping }
    : undefined;

// IPC calls cannot be cancelled. Keep two pages in flight per layer (row data
// and highlights), replacing queued work on every viewport change. Each start
// creates a generation so late replies cannot refill an invalidated cache.
function pageLoader(
  cached: (page: number) => boolean,
  load: (page: number, current: () => boolean) => Promise<void>,
) {
  let inFlight: Set<number> | undefined;
  let active = 0;
  let wanted: number[] = [];
  let queued: number[] = [];
  const pump = () => {
    while (inFlight && active < 2 && queued.length) {
      const generation = inFlight;
      const page = queued.shift()!;
      generation.add(page);
      active++;
      void load(page, () => generation === inFlight && wanted.includes(page)).finally(() => {
        generation.delete(page);
        active--;
        pump();
      });
    }
  };
  const request = (pages: number[]) => {
    if (!inFlight) return;
    wanted = pages;
    queued = pages.filter((page) => !inFlight?.has(page) && !cached(page));
    pump();
  };
  return {
    request,
    start(pages: number[]) {
      inFlight = new Set();
      request(pages);
      return () => {
        inFlight = undefined;
        queued = [];
      };
    },
  };
}

export function Grid({ meta, dataVersion, dark }: GridProps) {
  const gridRef = useRef<DataEditorRef>(null);
  const rowCache = useRef<Map<number, string[]>>(new Map());
  const dirtyCache = useRef<Map<number, boolean[]>>(new Map());
  // F40: DISPLAY row -> absolute record number, fetched alongside each page so
  // annotation gutter indicators land on the correct rows under sort/filter.
  const recordCache = useRef<Map<number, number | null>>(new Map());
  const visibleRegion = useRef<Rectangle | null>(null);
  // F42: winning decoration per painted cell, grouped by display row
  // (highlight_window returns display rows and PHYSICAL columns). Fetched per
  // page like row data and invalidated on data / rule changes.
  const highlightCache = useRef<Map<number, Map<number, PaintedCell>>>(new Map());
  const highlightPages = useRef<Set<number>>(new Set());

  // Latest values for use inside stable callbacks.
  const docId = meta.id;
  const colCount = meta.colCount;
  const pageSize = Math.max(
    MIN_PAGE_ROWS,
    Math.min(MAX_PAGE_ROWS, Math.floor(PAGE_CELLS / Math.max(1, colCount))),
  );
  // Document::display_to_abs is the identity unless a row view is active.
  const mappedRows = meta.filtered || !!meta.viewSorted;
  const recordForRow = useCallback(
    (row: number) => (mappedRows ? (recordCache.current.get(row) ?? null) : row),
    [mappedRows],
  );
  const docIdRef = useRef(docId);
  const rowCountRef = useRef(meta.rowCount);
  docIdRef.current = docId;
  rowCountRef.current = meta.rowCount;

  const [selection, setSelectionState] = useState<GridSelection>({
    columns: CompactSelection.empty(),
    rows: CompactSelection.empty(),
  });
  const [menu, setMenu] = useState<ColumnMenuState | null>(null);
  // F13: right-click cell menu (edit in the multiline editor / copy full value).
  // F40 extends it with the row's annotation state so star/flag/note/tag/cell
  // note actions can be offered inline.
  const [cellMenu, setCellMenu] = useState<{
    row: number;
    col: number;
    x: number;
    y: number;
    record: number | null;
    columnId: string | null;
    columnLabel: string;
    entry: RowAnnotationView | undefined;
  } | null>(null);
  // F42: "explain highlighting" popover — the ordered list of rules matching a
  // cell (display row, PHYSICAL col), anchored at the click point.
  const [explainCell, setExplainCell] = useState<{
    row: number;
    col: number;
    x: number;
    y: number;
  } | null>(null);

  const findMatches = useStore(currentFindMatches);
  const findIndex = useStore((s) => s.find.index);
  const findTarget = useStore((s) => (currentFindMatches(s) ? s.find.reveal : undefined));
  // Per-document UI state (F08), saved/restored by the store on tab switches.
  const colWidths = useStore((s) => s.columnWidths);
  const setColumnWidth = useStore((s) => s.setColumnWidth);
  const resetColumnWidths = useStore((s) => s.resetColumnWidths);
  const frozenCols = useStore((s) => s.frozenColumnCount);
  const setScrollPosition = useStore((s) => s.setScrollPosition);
  const jumpTarget = useStore((s) => s.jumpTarget);
  // F12: column layout (hidden/pinned/order by stable ID), wrap, auto-fit.
  const columnLayout = useStore((s) => s.columnLayout);
  const wrapText = useStore((s) => s.wrapText);
  const autoFitRequest = useStore((s) => s.autoFitRequest);
  // F42: bumped whenever the active document's highlight rules change; the
  // number of active rules gates whether we fetch decorations at all.
  const highlightVersion = useStore((s) => s.highlightVersion);
  const highlightRules = useStore((s) => s.highlight.rules);
  const highlightEnabled = highlightRules.some((rule) => rule.enabled);
  // F42: analysis-backed highlight conditions read the diagnostics (F02),
  // cross-column (F27) and outlier (F30) reports. A completed/updated scan moves
  // the report's revision WITHOUT bumping `dataVersion` or `highlightVersion`,
  // so track those revisions to re-run the invalidate+refetch effect below.
  // (Annotation edits and changed-since-save are folded in there via
  // `annotationsView.annotationsRevision` and `meta.dirty`.)
  const diagnosticsRevision = useStore((s) => s.diagnostics[docId]?.report?.revision ?? -1);
  const crossvalRevision = useStore((s) => s.crossval.report?.revision ?? -1);
  const outlierRevision = useStore((s) => s.outlier.report?.revision ?? -1);

  // The grid only needs types. Exact distinct counts and aggregates are
  // computed when the user opens Column summaries.
  const [detected, setDetected] = useState<{
    id: number;
    revision: number;
    kinds: ColumnKind[];
  } | null>(null);
  const columnKinds =
    detected?.id === docId &&
    detected.revision === meta.revision &&
    detected.kinds.length === colCount
      ? detected.kinds
      : null;
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      void api.columnKinds(docId, meta.revision).then(
        (kinds) => {
          if (active) setDetected({ id: docId, revision: meta.revision, kinds });
        },
        (error) => {
          if (!active) return;
          setDetected(null);
          useStore.getState().setError(String(error));
        },
      );
    }, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [docId, meta.revision]);

  // F31: the active document's declared schema, by physical column. A declared
  // logical type wins the header badge over detection and drives display-only
  // formatting + numeric alignment. Keyed by stable column ID so it stays put
  // across reorders.
  const schemaColumns = useStore((s) => s.schemaInfo?.schema.columns ?? null);
  const columnSchemas = useMemo<(ColumnSchema | undefined)[]>(() => {
    const arr: (ColumnSchema | undefined)[] = new Array(colCount).fill(undefined);
    if (schemaColumns) {
      for (let phys = 0; phys < colCount; phys++) {
        const id = meta.columnIds[phys];
        if (id) arr[phys] = schemaColumns[id];
      }
    }
    return arr;
  }, [schemaColumns, meta.columnIds, colCount]);

  // F38: the active document's data dictionary, indexed by stable column ID so
  // header tooltips survive reorders. Only entries with a display name /
  // description / unit / sensitivity produce a tooltip.
  const dictionaryEntries = useStore((s) => s.dictionaryView?.entries ?? null);
  const dictByColumnId = useMemo(() => {
    const map = new Map<string, DictionaryEntryView>();
    if (dictionaryEntries) for (const e of dictionaryEntries) map.set(e.columnId, e);
    return map;
  }, [dictionaryEntries]);

  // F40: the active document's annotations, indexed by resolved record number
  // (matched entries only). Drives the row-gutter glyphs, row tint and per-cell
  // note corners. `cellNoteIndex` is the record -> {column ids with a note} map
  // consulted per cell in the custom draw.
  const annotationsView = useStore((s) => s.annotationsView);
  // F42: F40 bookmark/flag/tag conditions read the resolved annotation marks;
  // an annotation edit moves this revision without a data change, so it feeds
  // the highlight invalidation effect below.
  const annotationsRevision = annotationsView?.annotationsRevision ?? -1;
  const recordIndex = useMemo(() => buildRecordIndex(annotationsView), [annotationsView]);
  const cellNoteIndex = useMemo(() => {
    const map = new Map<number, Set<string>>();
    for (const [record, entry] of recordIndex) {
      const cols = cellNoteColumns(entry);
      if (cols.size > 0) map.set(record, cols);
    }
    return map;
  }, [recordIndex]);

  const tooltipForPhys = useCallback(
    (phys: number): DictionaryTooltip | null => {
      const id = meta.columnIds[phys];
      const entry = id ? dictByColumnId.get(id) : undefined;
      if (!entry) return null;
      const f = entry.field;
      const displayName = f.displayName?.trim() || undefined;
      const description = f.description?.trim() || undefined;
      const unit = f.unit?.trim() || undefined;
      const sensitivity = f.sensitivity;
      if (!displayName && !description && !unit && !sensitivity) return null;
      return { displayName, description, unit, sensitivity };
    },
    [dictByColumnId, meta.columnIds],
  );

  // Header-tooltip overlay (F38): tracked by physical column so a mouse move
  // within the same header does not re-render, and cleared on leave.
  const [headerTip, setHeaderTip] = useState<{ phys: number; x: number; y: number } | null>(null);
  const headerTipCol = useRef<number | null>(null);

  // ----- columns (through the F12 view projection) -------------------------

  // DISPLAY position -> PHYSICAL column index. Everything the grid renders or
  // reports is translated at this boundary; the store and backend always see
  // physical columns (rows stay in display space — the backend maps those).
  const projection = useMemo(
    () => projectColumns(meta.columnIds, columnLayout),
    [meta.columnIds, columnLayout],
  );
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  const displayCount = projection.physical.length;
  const effectiveFreeze = Math.min(
    projection.frozen > 0 ? projection.frozen : frozenCols,
    Math.max(0, displayCount - 1),
  );
  const freezeRef = useRef(effectiveFreeze);
  freezeRef.current = effectiveFreeze;

  const columns = useMemo<GridColumn[]>(
    () =>
      projection.physical.map((phys) => {
        const schema = columnSchemas[phys];
        return {
          title: meta.headers[phys] || `Column ${phys + 1}`,
          id: meta.columnIds[phys] ?? String(phys),
          width: colWidths[phys] ?? DEFAULT_COL_WIDTH,
          hasMenu: true,
          // Declared logical type wins over the detected-kind badge (F31).
          icon: schema
            ? iconForLogicalType(schema.logicalType)
            : iconForKind(columnKinds?.[phys] ?? "text"),
        };
      }),
    [meta.headers, meta.columnIds, colWidths, columnKinds, columnSchemas, projection],
  );

  // ----- windowed data fetching ------------------------------------------

  // Visible pages first, then a neighboring page in either direction.
  const viewportPages = useCallback(() => {
    const region = visibleRegion.current;
    const last = Math.ceil(rowCountRef.current / pageSize) - 1;
    if (last < 0) return [];
    if (!region) return [0];
    const firstVisible = Math.max(0, Math.floor(region.y / pageSize));
    const lastVisible = Math.min(
      last,
      Math.floor((region.y + Math.max(1, region.height) - 1) / pageSize),
    );
    if (firstVisible > lastVisible) return [];
    const pages: number[] = [];
    for (let p = firstVisible; p <= lastVisible; p++) pages.push(p);
    if (lastVisible < last) pages.push(lastVisible + 1);
    if (firstVisible > 0) pages.push(firstVisible - 1);
    return pages;
  }, [pageSize]);

  const repaint = useCallback((start: number, count: number) => {
    const region = visibleRegion.current;
    const width = projectionRef.current.physical.length;
    const from = Math.max(start, region?.y ?? 0);
    const end = Math.min(
      start + count,
      rowCountRef.current,
      region ? region.y + region.height : MAX_PAGE_ROWS,
    );
    const left = Math.max(0, region?.x ?? 0);
    const right = Math.min(width, left + (region?.width ?? 32));
    const updates: { cell: Item }[] = [];
    for (let r = from; r < end; r++) {
      for (let c = 0; c < Math.min(left, freezeRef.current); c++) updates.push({ cell: [c, r] });
      for (let c = left; c < right; c++) updates.push({ cell: [c, r] });
    }
    if (updates.length) gridRef.current?.updateCells(updates);
  }, []);

  const rows = useMemo(
    () =>
      pageLoader(
        (page) => rowCache.current.has(page * pageSize),
        async (page, current) => {
          const start = page * pageSize;
          try {
            const resp = await api.getRows(docId, start, pageSize);
            if (!current()) return;
            for (let i = 0; i < resp.rows.length; i++) {
              rowCache.current.set(resp.start + i, resp.rows[i]);
              if (resp.dirty.length) dirtyCache.current.set(resp.start + i, resp.dirty[i]);
              if (resp.records) recordCache.current.set(resp.start + i, resp.records[i]);
            }
            repaint(resp.start, resp.rows.length);
          } catch (e) {
            if (current()) useStore.getState().setError(String(e));
          }
        },
      ),
    [docId, pageSize, repaint],
  );

  useEffect(() => {
    rowCache.current.clear();
    dirtyCache.current.clear();
    recordCache.current.clear();
    return rows.start(viewportPages());
  }, [rows, dataVersion, viewportPages]);

  const highlights = useMemo(
    () =>
      pageLoader(
        (page) => highlightPages.current.has(page),
        async (page, current) => {
          const start = page * pageSize;
          try {
            const win = await api.highlightWindow(docId, start, pageSize);
            if (!current()) return;
            for (const cell of win.cells) {
              let row = highlightCache.current.get(cell.row);
              if (!row) {
                row = new Map();
                highlightCache.current.set(cell.row, row);
              }
              row.set(cell.col, cell);
            }
            highlightPages.current.add(page);
            // Late row data already repaints the page with the new decorations.
            if (win.cells.length && rowCache.current.has(start)) repaint(start, pageSize);
          } catch {
            // Highlighting is best-effort. Leave cells undecorated on failure.
          }
        },
      ),
    [docId, pageSize, repaint],
  );

  // Rules, annotations, report results and changed-since-save can each
  // invalidate decorations independently of the row data.
  useEffect(() => {
    const hadHighlights = highlightCache.current.size > 0;
    highlightCache.current.clear();
    highlightPages.current.clear();
    if (hadHighlights) repaint(0, rowCountRef.current);
    if (highlightEnabled) return highlights.start(viewportPages());
  }, [
    highlights,
    dataVersion,
    highlightVersion,
    highlightEnabled,
    highlightRules.length,
    annotationsRevision,
    diagnosticsRevision,
    crossvalRevision,
    outlierRevision,
    meta.dirty,
    viewportPages,
    repaint,
  ]);

  // Refresh declared badges and display formatting after structural edits.
  useEffect(() => {
    void useStore.getState().loadSchema();
    // F38: refetch the dictionary alongside so header tooltips (display name /
    // description / unit / sensitivity) track renames and structural edits.
    void useStore.getState().loadDictionary();
    // F40: re-resolve annotations against the (possibly reparsed) document so
    // the gutter indicators and the panel's review list stay in sync.
    void useStore.getState().loadAnnotations();
    // F42: (re)load the active document's highlight rules + live match counts;
    // an edit changes what the rules match, so counts refresh with the data.
    void useStore.getState().loadHighlightRules();
  }, [docId, dataVersion]);

  const onVisibleRegionChanged = useCallback(
    (range: Rectangle) => {
      const prior = visibleRegion.current;
      visibleRegion.current = range;
      const pages = viewportPages();
      if (
        !prior ||
        Math.floor(prior.y / pageSize) !== Math.floor(range.y / pageSize) ||
        Math.floor((prior.y + prior.height - 1) / pageSize) !==
          Math.floor((range.y + range.height - 1) / pageSize)
      ) {
        for (const row of rowCache.current.keys()) {
          if (pages.includes(Math.floor(row / pageSize))) continue;
          rowCache.current.delete(row);
          dirtyCache.current.delete(row);
          recordCache.current.delete(row);
        }
        for (const page of highlightPages.current) {
          if (pages.includes(page)) continue;
          highlightPages.current.delete(page);
          for (let i = 0; i < pageSize; i++) highlightCache.current.delete(page * pageSize + i);
        }
      }
      rows.request(pages);
      highlights.request(pages);
      if (prior?.x !== range.x || prior.y !== range.y) {
        setScrollPosition(Math.max(0, range.y), Math.max(0, range.x));
      }
    },
    [rows, highlights, pageSize, setScrollPosition, viewportPages],
  );

  // Column widths are keyed by position, so reset them when THIS document's
  // column count changes (insert/remove); a tab switch restores the other
  // document's widths instead.
  const prevColCount = useRef(colCount);
  const prevDocId = useRef(docId);
  useEffect(() => {
    if (prevDocId.current === docId && prevColCount.current !== colCount) {
      resetColumnWidths();
    }
    prevDocId.current = docId;
    prevColCount.current = colCount;
  }, [docId, colCount, resetColumnWidths]);

  // Restore the saved scroll position and selection after a tab switch.
  useEffect(() => {
    const s = useStore.getState();
    const pos = s.scrollPosition;
    const rect = s.selectionRect;

    let rows = CompactSelection.empty();
    for (const [start, end] of indicesToRanges(s.selectedRows)) rows = rows.add([start, end]);
    // Stored column selections are PHYSICAL; the grid needs display indices.
    const displayCols = s.selectedCols
      .map((c) => physicalToDisplay(projectionRef.current, c))
      .filter((c): c is number => c !== null)
      .sort((a, b) => a - b);
    let cols = CompactSelection.empty();
    for (const [start, end] of indicesToRanges(displayCols)) cols = cols.add([start, end]);
    setSelectionState({
      columns: cols,
      rows,
      current: rect
        ? {
            cell: [rect.x, rect.y],
            range: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            rangeStack: [],
          }
        : undefined,
    });

    if (pos.row > 0 || pos.column > 0) {
      // Next frame: the editor has swapped to the new document by then.
      requestAnimationFrame(() => {
        gridRef.current?.scrollTo(pos.column, pos.row, "both", 0, 0);
      });
    }
    // Reads go through getState() on purpose: this must run only when the
    // document switches, not on every scroll/selection change.
  }, [docId]);

  // Copy must read the FULL selected range from the backend, not the
  // windowed cache (off-screen rows aren't cached and would copy as blanks).
  // Columns pass through the projection, so copies respect the view order.
  const getCellsForSelection = useCallback((sel: Rectangle) => {
    const id = docIdRef.current;
    const physical = projectionRef.current.physical;
    return async (): Promise<readonly (readonly GridCell[])[]> => {
      const resp = await api.getRows(id, sel.y, sel.height);
      const out: GridCell[][] = [];
      for (let r = 0; r < sel.height; r++) {
        const rowData = resp.rows[r];
        const cells: GridCell[] = [];
        for (let c = sel.x; c < sel.x + sel.width; c++) {
          const value = rowData?.[physical[c]] ?? "";
          cells.push({
            kind: GridCellKind.Text,
            data: value,
            displayData: value,
            allowOverlay: true,
          });
        }
        out.push(cells);
      }
      return out;
    };
  }, []);

  // ----- cell rendering & editing ----------------------------------------

  // Indexed read-only documents (F10): cells render but never open an editor,
  // and paste/fill are inert (the backend refuses them anyway).
  const readOnly = meta.backing === "indexedReadOnly" || !!meta.follow;

  const getCellContent = useCallback(
    ([col, row]: Item): GridCell => {
      const rowData = rowCache.current.get(row);
      if (!rowData) {
        return { kind: GridCellKind.Loading, allowOverlay: false };
      }
      const phys = projection.physical[col] ?? col;
      const value = rowData[phys] ?? "";
      const isDirty = dirtyCache.current.get(row)?.[phys] ?? false;
      // F31: a declared display format changes only what is SHOWN. `data`
      // stays the raw stored text, so the overlay editor and copy/fill always
      // see and write the unformatted value; numeric alignment prefers the
      // declared logical type over heuristic detection.
      const schema = columnSchemas[phys];
      const displayData = schema ? formatCellValue(schema, value) : value;
      const numeric = schema ? isNumericType(schema.logicalType) : columnKinds?.[phys] === "number";
      // F42: a highlight decoration (theme-aware tone tint + text style) wins
      // the cell background over the plain dirty wash; a dirty cell with no
      // decoration keeps the unsaved tint.
      const painted = highlightCache.current.get(row)?.get(phys);
      const themeOverride = painted
        ? highlightCellOverride(painted.decoration, dark)
        : isDirty
          ? dirtyCellOverride
          : undefined;
      return {
        kind: GridCellKind.Text,
        data: value,
        displayData,
        allowOverlay: !readOnly,
        allowWrapping: wrapText,
        contentAlign: numeric ? "right" : undefined,
        themeOverride,
      };
    },
    // Cell data is read from refs; recreated when column types, schema, wrap,
    // the projection or the theme change so cells re-render correctly.
    // Structural + decoration refreshes still go through `updateCells`.
    [columnKinds, columnSchemas, readOnly, wrapText, projection, dark],
  );

  const onCellEdited = useCallback(
    ([col, row]: Item, newValue: EditableGridCell) => {
      if (readOnly || useStore.getState().activeId !== docId) return;
      if (newValue.kind !== GridCellKind.Text) return;
      const value = newValue.data;
      // The backend expects the PHYSICAL column (rows are display-space and
      // translate through the backend's row view) — so an edit made in a
      // sorted/filtered, reordered view lands on the correct source cell.
      const phys = projectionRef.current.physical[col] ?? col;
      const rowData = rowCache.current.get(row);
      if (rowData) {
        rowData[phys] = value;
        // Clean pages have no flag matrix. Allocate just the edited row.
        const dirtyRow = dirtyCache.current.get(row) ?? [];
        dirtyRow[phys] = true;
        dirtyCache.current.set(row, dirtyRow);
      }
      gridRef.current?.updateCells([{ cell: [col, row] }]);
      void useStore.getState().setCell(row, phys, value);
    },
    [readOnly, docId],
  );

  // The built-in fill fetches a pattern, expands it in JS, then sends each
  // value back. A one-cell fill even falls through to ordinary inline editing.
  // Keep it atomic and revision-checked, including while a save is pending.
  const onFillPattern: DataEditorProps["onFillPattern"] = (event) => {
    event.preventDefault();
    const state = useStore.getState();
    if (readOnly || state.activeId !== docId) return;
    const { patternSource, fillDestination } = event;
    const { x, width } = fillDestination;
    const columns = projection.physical.slice(x, x + width);
    void state
      .trackEdit(
        docId,
        api.fillPattern(docId, patternSource, fillDestination, columns, meta.revision),
      )
      .then((updated) => state.applyDocumentUpdate(meta, updated))
      .catch((error) => state.setError(String(error)));
  };

  // Glide otherwise delivers a multi-cell delete as individual edits. Validate the
  // whole range together and refresh only after the backend accepts it.
  const onCellsEdited: DataEditorProps["onCellsEdited"] = (items) => {
    if (items.length < 2) return false;
    const state = useStore.getState();
    if (readOnly || state.activeId !== docId) return true;
    const changes: [number, number, string][] = [];
    for (const {
      location: [col, row],
      value,
    } of items) {
      const physical = projection.physical[col];
      if (physical == null || value.kind !== GridCellKind.Text) {
        state.setError("The selected range cannot be edited.");
        return true;
      }
      changes.push([row, physical, value.data]);
    }
    void state
      .trackEdit(docId, api.setCells(docId, changes, meta.revision))
      .then((updated) => state.applyDocumentUpdate(meta, updated))
      .catch((error) => state.setError(String(error)));
    return true;
  };

  const onPaste = useCallback(
    (target: Item, values: readonly (readonly string[])[]) => {
      if (readOnly || useStore.getState().activeId !== docId) return false;
      const [col, row] = target;
      const block = values.map((line) => Array.from(line));
      const state = useStore.getState();
      void state.pasteBlock(row, col, block).catch((e) => state.setError(String(e)));
      return false; // applied via the backend, which triggers a reload
    },
    [readOnly, docId],
  );

  const onColumnResize = useCallback(
    (_col: GridColumn, newSize: number, colIndex: number) => {
      // Widths are stored by PHYSICAL column so they survive reorders.
      setColumnWidth(projectionRef.current.physical[colIndex] ?? colIndex, newSize);
    },
    [setColumnWidth],
  );

  // F12: drag-reorder updates the layout (display-space move; the store
  // translates it into the ID-based column order).
  const onColumnMoved = useCallback((from: number, to: number) => {
    useStore.getState().reorderColumns(from, to);
  }, []);

  const onGridSelectionChange = useCallback((next: GridSelection) => {
    setSelectionState(next);
    const range = next.current?.range;
    const { physical, identity } = projectionRef.current;
    const state = useStore.getState();

    // Glide can report the same cell repeatedly. Keep its full local selection
    // (including modifier ranges), but avoid restarting store subscribers.
    if (range?.width === 1 && range.height === 1 && !next.rows.length && !next.columns.length) {
      const col = physical[range.x] ?? range.x;
      const prev = state.selectionRect;
      if (
        prev?.width === 1 &&
        prev.height === 1 &&
        prev.x === range.x &&
        prev.y === range.y &&
        state.selectedRows.length === 1 &&
        state.selectedRows[0] === range.y &&
        state.selectedCols.length === 1 &&
        state.selectedCols[0] === col
      )
        return;
      state.setSelection(rectOf(range), [range.y], [col]);
      return;
    }

    const rows = selectedIndices(next.rows, range?.y, range?.height);
    const cols = selectedIndices(next.columns, range?.x, range?.width);
    // The store (and every consumer: transforms, exports, Copy As) sees
    // PHYSICAL columns; the rect stays display-space for grid restore and is
    // translated per consumer.
    if (!identity) {
      for (let i = 0; i < cols.length; i++) cols[i] = physical[cols[i]] ?? cols[i];
      if (cols.length > 1) cols.sort((a, b) => a - b);
    }

    state.setSelection(range ? rectOf(range) : null, rows, cols);
  }, []);

  // ----- header menu (column operations) ---------------------------------

  const onHeaderMenuClick = useCallback((col: number, bounds: Rectangle) => {
    // The menu operates on the PHYSICAL column.
    const phys = projectionRef.current.physical[col] ?? col;
    setMenu({ col: phys, x: bounds.x, y: bounds.y + bounds.height });
  }, []);

  const onCellContextMenu = useCallback(
    (cell: Item, event: CellClickedEventArgs) => {
      const [col, row] = cell;
      if (row < 0 || col < 0) return;
      event.preventDefault();
      const phys = projectionRef.current.physical[col] ?? col;
      const record = recordForRow(row);
      setCellMenu({
        row,
        col: phys,
        x: event.bounds.x + event.localEventX,
        y: event.bounds.y + event.localEventY,
        record,
        columnId: meta.columnIds[phys] ?? null,
        columnLabel: meta.headers[phys] || `Column ${phys + 1}`,
        entry: record == null ? undefined : recordIndex.get(record),
      });
    },
    [recordForRow, recordIndex, meta.columnIds, meta.headers],
  );

  // ----- scroll to the active find match ---------------------------------

  // Keep the scope selected while showing exactly which cell Replace targets.
  const findHighlight = useMemo<DataEditorProps["highlightRegions"]>(() => {
    const hit = findMatches && matchAt(findMatches, findIndex);
    if (!hit) return;
    const x = physicalToDisplay(projection, hit.col);
    if (x === null) return;
    return [
      {
        range: { x, y: hit.row, width: 1, height: 1 },
        color: dark ? "rgba(251, 191, 36, 0.32)" : "rgba(245, 158, 11, 0.24)",
        style: "solid",
      },
    ];
  }, [findMatches, findIndex, projection, dark]);

  useEffect(() => {
    const match = findTarget;
    if (!match) return;
    // Matches carry PHYSICAL columns; scroll in display space. A match in a
    // hidden column still scrolls its row into view (column 0).
    const display = physicalToDisplay(projectionRef.current, match.col);
    gridRef.current?.scrollTo(display ?? 0, match.row, "both", 0, 0, {
      vAlign: "center",
      hAlign: "center",
    });
    if (useStore.getState().find.inSelection) return;
    if (display === null) {
      setSelectionState({ columns: CompactSelection.empty(), rows: CompactSelection.empty() });
      useStore.getState().setSelection(null, [], []);
      return;
    }
    setSelectionState({
      columns: CompactSelection.empty(),
      rows: CompactSelection.empty(),
      current: {
        cell: [display, match.row],
        range: { x: display, y: match.row, width: 1, height: 1 },
        rangeStack: [],
      },
    });
    // Mirror into the store so selection-driven commands (F13 cell editor)
    // target the cell that is actually highlighted.
    useStore.getState().setSelection({ x: display, y: match.row, width: 1, height: 1 }, [], []);
  }, [findTarget]);

  // ----- jump requests (e.g. a diagnostics sample) ------------------------

  useEffect(() => {
    if (!jumpTarget) return;
    const row = Math.min(jumpTarget.row, Math.max(0, meta.rowCount - 1));
    const physCol = Math.min(jumpTarget.col, Math.max(0, colCount - 1));
    // Jump targets carry PHYSICAL columns; translate for the display.
    const col = physicalToDisplay(projectionRef.current, physCol) ?? 0;
    gridRef.current?.scrollTo(col, row, "both", 0, 0, {
      vAlign: "center",
      hAlign: "center",
    });
    setSelectionState({
      columns: CompactSelection.empty(),
      rows: CompactSelection.empty(),
      current: {
        cell: [col, row],
        range: { x: col, y: row, width: 1, height: 1 },
        rangeStack: [],
      },
    });
    // Mirror into the store so selection-driven commands (F13 cell editor)
    // target the cell that is actually highlighted.
    useStore.getState().setSelection({ x: col, y: row, width: 1, height: 1 }, [], []);
    // Depend on the nonce so repeated jumps to the same cell still scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTarget?.nonce]);

  // ----- auto-fit column widths (F12) -------------------------------------

  useEffect(() => {
    if (!autoFitRequest) return;
    const state = useStore.getState();
    const targets =
      autoFitRequest.cols === "all" ? projectionRef.current.physical : autoFitRequest.cols;
    if (targets.length === 0) {
      state.clearAutoFitRequest();
      return;
    }
    // Measure the header plus the CACHED sample (the rows around the visible
    // window) — never the whole document. Consistent with the grid font.
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      state.clearAutoFitRequest();
      return;
    }
    ctx.font = "13px Inter, ui-sans-serif, system-ui, sans-serif";
    const widths: Record<number, number> = {};
    for (const phys of targets) {
      let max = ctx.measureText(meta.headers[phys] ?? "").width + 28; // menu chevron
      let sampled = 0;
      for (const rowData of rowCache.current.values()) {
        const cell = rowData[phys];
        if (cell) {
          // Wrapped cells shouldn't force full single-line width.
          const line = wrapText ? cell.slice(0, 80) : cell;
          const w = ctx.measureText(line).width;
          if (w > max) max = w;
        }
        if (++sampled >= 500) break;
      }
      widths[phys] = Math.min(AUTOFIT_MAX, Math.max(AUTOFIT_MIN, Math.ceil(max) + AUTOFIT_PADDING));
    }
    state.setColumnWidthsBulk(widths);
    state.clearAutoFitRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFitRequest?.nonce]);

  // F38: show a documentation tooltip while hovering a documented header.
  const onItemHovered = useCallback(
    (args: GridMouseEventArgs) => {
      if (args.kind === "header") {
        const phys = projectionRef.current.physical[args.location[0]];
        if (phys != null && tooltipForPhys(phys)) {
          if (headerTipCol.current !== phys) {
            headerTipCol.current = phys;
            setHeaderTip({ phys, x: args.bounds.x, y: args.bounds.y + args.bounds.height });
          }
          return;
        }
      }
      if (headerTipCol.current !== null) {
        headerTipCol.current = null;
        setHeaderTip(null);
      }
    },
    [tooltipForPhys],
  );

  const activeTip = headerTip ? tooltipForPhys(headerTip.phys) : null;

  // ----- F40 annotation indicators ----------------------------------------

  // The resolved annotation for a display row, via the display->record map.
  // Uncertain (ambiguous/orphaned) entries are absent from `recordIndex`, so
  // they never tint a row or draw a glyph.
  const entryForDisplayRow = useCallback(
    (row: number): RowAnnotationView | undefined => {
      if (!recordIndex.size) return undefined;
      const record = recordForRow(row);
      return record == null ? undefined : recordIndex.get(record);
    },
    [recordForRow, recordIndex],
  );

  // Subtly tint annotated rows so they read at a glance even off-glyph. Star
  // wins (amber), then flag (rose), then any other annotation (violet).
  const getRowThemeOverride = useCallback(
    (row: number): Partial<Theme> | undefined => {
      const entry = entryForDisplayRow(row);
      if (!entry) return undefined;
      if (entry.star) return dark ? STAR_ROW_DARK : STAR_ROW_LIGHT;
      if (entry.flag) return dark ? FLAG_ROW_DARK : FLAG_ROW_LIGHT;
      return dark ? NOTE_ROW_DARK : NOTE_ROW_LIGHT;
    },
    [entryForDisplayRow, dark],
  );

  // Overlay the gutter glyphs (first display column) and the per-cell note
  // corner (any column) on top of the normal cell content.
  const drawCell = useCallback(
    (
      args: {
        ctx: CanvasRenderingContext2D;
        rect: Rectangle;
        col: number;
        row: number;
      },
      draw: () => void,
    ) => {
      draw();
      const { ctx, rect, col, row } = args;
      const entry = entryForDisplayRow(row);
      if (!entry) return;
      const record = entry.record;
      const phys = projectionRef.current.physical[col] ?? col;
      const colId = meta.columnIds[phys];
      if (record != null && colId && cellNoteIndex.get(record)?.has(colId)) {
        drawCellNoteCorner(ctx, rect);
      }
      if (col === 0) drawGutterGlyphs(ctx, rect, entry);
    },
    [entryForDisplayRow, cellNoteIndex, meta.columnIds],
  );

  // WebKitGTK does not reliably expose navigator.clipboard for asynchronous
  // grid operations. Use Tauri for focused grid shortcuts on Linux. Keep
  // browser clipboard handling for inline editors and other platforms.
  const nativeClipboard = /linux/i.test(navigator.userAgent);
  const clipboard = async (key: string) => {
    const state = useStore.getState();
    const { selectionRect: rect, selectedRows, selectedCols } = state;
    const visible = projection.physical;
    const current = () => {
      const next = useStore.getState();
      return (
        next.activeId === docId &&
        next.selectionRect === rect &&
        (rect !== null ||
          (next.selectedRows === selectedRows && next.selectedCols === selectedCols)) &&
        next.columnLayout === state.columnLayout &&
        next.tabs.find((t) => t.id === docId)?.revision === meta.revision
      );
    };
    if (key === "v") {
      if (readOnly) return;
      const col = rect?.x ?? (selectedCols.length === 1 ? visible.indexOf(selectedCols[0]) : 0);
      const row = rect?.y ?? (selectedRows.length === 1 ? selectedRows[0] : 0);
      if (col < 0 || (!rect && selectedRows.length !== 1 && selectedCols.length !== 1)) return;
      const text = await readText();
      if (current()) await state.pasteBlock(row, col, text);
      return;
    }
    const target = resolveCopyTarget(
      "selection",
      rect && { y: rect.y, height: rect.height, cols: visible.slice(rect.x, rect.x + rect.width) },
      selectedRows,
      selectedCols,
      visible,
    );
    if (!target) return;
    const text = await api.copyAs(docId, target.rows, target.cols, false, { type: "tsv" });
    if (!current()) return;
    // The serializer terminates its final record. A clipboard block doesn't.
    await writeText(text.endsWith("\n") ? text.slice(0, -1) : text);
    if (key === "x" && rect && !readOnly && current()) {
      // Expand a single quoted empty field on the backend. This uses the
      // same allocation limit, column mapping and validation as a paste.
      if (target.cols.length !== rect.width || rect.width < 1 || rect.height < 1) return;
      const updated = await api.applyPasteSpecial(
        docId,
        '""',
        { mode: "overwrite", repeatToFill: true, columns: visible },
        rect.y,
        rect.x,
        rect.height,
        rect.width,
        meta.revision,
      );
      state.applyDocumentUpdate(meta, updated);
    }
  };

  return (
    <div
      className="gdg-wrapper"
      onKeyDownCapture={(e) => {
        if (
          !nativeClipboard ||
          !e.ctrlKey ||
          e.altKey ||
          e.metaKey ||
          e.shiftKey ||
          e.nativeEvent.isComposing ||
          document.querySelector('[aria-modal="true"]') ||
          (e.target as HTMLElement).closest("input,textarea,button,select,[contenteditable=true]")
        )
          return;
        const key = e.key.toLowerCase();
        if (key !== "c" && key !== "v" && key !== "x") return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const state = useStore.getState();
        const operation = clipboard(key);
        // A paste/cut may still be reading the native clipboard when the
        // next keystroke requests a save. Include that time in the wait.
        if (key !== "c") state.trackEdit(docId, operation);
        void operation.catch((err) => state.setError(String(err)));
      }}
    >
      <DataEditor
        key={docId}
        ref={gridRef}
        provideEditor={provideEditor}
        theme={dark ? darkGridTheme : lightGridTheme}
        columns={columns}
        headerIcons={HEADER_ICONS}
        rows={meta.rowCount}
        rowHeight={wrapText ? WRAP_ROW_HEIGHT : ROW_HEIGHT}
        freezeColumns={effectiveFreeze}
        getCellContent={getCellContent}
        onCellEdited={onCellEdited}
        onCellsEdited={onCellsEdited}
        onFillPattern={onFillPattern}
        onPaste={onPaste}
        onColumnResize={onColumnResize}
        onColumnMoved={onColumnMoved}
        onVisibleRegionChanged={onVisibleRegionChanged}
        onItemHovered={onItemHovered}
        onHeaderMenuClick={onHeaderMenuClick}
        onCellContextMenu={onCellContextMenu}
        getRowThemeOverride={getRowThemeOverride}
        drawCell={drawCell}
        highlightRegions={findHighlight}
        gridSelection={selection}
        onGridSelectionChange={onGridSelectionChange}
        getCellsForSelection={getCellsForSelection}
        rowMarkers="both"
        rangeSelect="multi-rect"
        columnSelect="multi"
        rowSelect="multi"
        smoothScrollX
        smoothScrollY
        fillHandle={!readOnly}
        keybindings={{ search: false }}
        width="100%"
        height="100%"
      />
      {headerTip && activeTip && <HeaderTooltip x={headerTip.x} y={headerTip.y} tip={activeTip} />}
      {menu && (
        <ColumnMenu
          state={menu}
          headers={meta.headers}
          columnIds={meta.columnIds}
          readOnly={readOnly}
          onClose={() => setMenu(null)}
        />
      )}
      {cellMenu && (
        <CellContextMenu
          state={cellMenu}
          docId={meta.id}
          readOnly={readOnly}
          hasHighlights={highlightRules.length > 0}
          onExplain={() => {
            setExplainCell({ ...cellMenu });
            setCellMenu(null);
          }}
          onClose={() => setCellMenu(null)}
        />
      )}
      {explainCell && (
        <HighlightExplainPopover
          docId={meta.id}
          state={explainCell}
          dark={dark}
          onClose={() => setExplainCell(null)}
        />
      )}
    </div>
  );
}

function rectOf(range: Rectangle) {
  return { x: range.x, y: range.y, width: range.width, height: range.height };
}

// Merge marker intervals before expanding them. A contiguous selection only
// needs the final store array, even when it spans millions of rows.
function selectedIndices(markers: CompactSelection, start = 0, count = 0): number[] {
  if (markers.length) {
    const merged = count > 0 ? markers.add([start, start + count]) : markers;
    start = merged.first()!;
    count = merged.length;
    if (merged.last() !== start + count - 1) return merged.toArray();
  }
  if (count === 1) return [start];
  const indices = new Array<number>(count);
  for (let i = 0; i < count; i++) indices[i] = start + i;
  return indices;
}

// ----- F40 annotation drawing -------------------------------------------------

const STAR_COLOR = "#f59e0b"; // amber-500
const FLAG_COLOR = "#f43f5e"; // rose-500
const NOTE_COLOR = "#8b5cf6"; // violet-500

// Subtle full-row tints (bgCell + bgCellMedium so alternating stripes match).
const STAR_ROW_LIGHT: Partial<Theme> = { bgCell: "#fef9ec", bgCellMedium: "#fdf4dd" };
const STAR_ROW_DARK: Partial<Theme> = { bgCell: "#221d10", bgCellMedium: "#282111" };
const FLAG_ROW_LIGHT: Partial<Theme> = { bgCell: "#fef2f3", bgCellMedium: "#fde8ea" };
const FLAG_ROW_DARK: Partial<Theme> = { bgCell: "#241417", bgCellMedium: "#2a161a" };
const NOTE_ROW_LIGHT: Partial<Theme> = { bgCell: "#f7f5fe", bgCellMedium: "#efeafd" };
const NOTE_ROW_DARK: Partial<Theme> = { bgCell: "#1c1a2b", bgCellMedium: "#211d33" };

/** A small filled five-point star centred at (cx, cy). */
function drawStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const radius = i % 2 === 0 ? r : r * 0.45;
    const angle = (Math.PI / 5) * i - Math.PI / 2;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = STAR_COLOR;
  ctx.fill();
}

/** A small pennant flag with its centre near (cx, cy). */
function drawFlag(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  const top = cy - r;
  const bottom = cy + r;
  const poleX = cx - r * 0.7;
  ctx.strokeStyle = FLAG_COLOR;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(poleX, top);
  ctx.lineTo(poleX, bottom);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(poleX, top);
  ctx.lineTo(poleX + r * 1.5, top + r * 0.55);
  ctx.lineTo(poleX, top + r * 1.1);
  ctx.closePath();
  ctx.fillStyle = FLAG_COLOR;
  ctx.fill();
}

/** A small "note" chit (rounded square) for a row note, or a dot for tags. */
function drawNoteMark(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  kind: "note" | "tag",
) {
  ctx.fillStyle = NOTE_COLOR;
  if (kind === "tag") {
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.7, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const s = r * 1.5;
  const x = cx - s / 2;
  const y = cy - s / 2;
  const rad = 2;
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + s, y, x + s, y + s, rad);
  ctx.arcTo(x + s, y + s, x, y + s, rad);
  ctx.arcTo(x, y + s, x, y, rad);
  ctx.arcTo(x, y, x + s, y, rad);
  ctx.closePath();
  ctx.fill();
}

/** Draw the row's annotation glyphs (star / flag / note or tag) stacked at the
 * left edge of the first display column — the grid's "gutter" next to the row
 * marker. */
function drawGutterGlyphs(
  ctx: CanvasRenderingContext2D,
  rect: Rectangle,
  entry: RowAnnotationView,
) {
  const r = 5;
  const cy = rect.y + rect.height / 2;
  let cx = rect.x + r + 2;
  const step = r * 2 + 2;
  ctx.save();
  if (entry.star) {
    drawStar(ctx, cx, cy, r);
    cx += step;
  }
  if (entry.flag) {
    drawFlag(ctx, cx, cy, r);
    cx += step;
  }
  if (entry.note != null) {
    drawNoteMark(ctx, cx, cy, r, "note");
    cx += step;
  } else if ((entry.tags?.length ?? 0) > 0) {
    drawNoteMark(ctx, cx, cy, r, "tag");
    cx += step;
  }
  ctx.restore();
}

/** A small filled corner triangle marking a cell note (top-right, like a
 * spreadsheet comment marker). */
function drawCellNoteCorner(ctx: CanvasRenderingContext2D, rect: Rectangle) {
  const size = 7;
  const x = rect.x + rect.width;
  const y = rect.y;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x - size, y);
  ctx.lineTo(x, y);
  ctx.lineTo(x, y + size);
  ctx.closePath();
  ctx.fillStyle = NOTE_COLOR;
  ctx.fill();
  ctx.restore();
}

/** The documentation shown in a column header tooltip (F38). */
interface DictionaryTooltip {
  displayName?: string;
  description?: string;
  unit?: string;
  sensitivity?: Sensitivity;
}

const SENSITIVITY_BADGE: Record<Sensitivity, string> = {
  public: "bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200",
  internal: "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-200",
  confidential: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200",
  restricted: "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-200",
};

/**
 * A read-only documentation tooltip anchored under a column header (F38).
 * Fixed-positioned from the header cell's viewport-relative bounds (the same
 * convention the column header menu uses); never intercepts pointer events.
 */
function HeaderTooltip({ x, y, tip }: { x: number; y: number; tip: DictionaryTooltip }) {
  return (
    <div
      className="pointer-events-none fixed z-40 max-w-xs rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs shadow-lg dark:border-zinc-700 dark:bg-zinc-800"
      style={{ left: x, top: y + 2 }}
    >
      {tip.displayName && (
        <div className="font-medium text-zinc-800 dark:text-zinc-100">{tip.displayName}</div>
      )}
      {tip.description && (
        <div className="mt-0.5 text-zinc-600 dark:text-zinc-300">{tip.description}</div>
      )}
      {(tip.unit || tip.sensitivity) && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {tip.unit && (
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">Unit: {tip.unit}</span>
          )}
          {tip.sensitivity && (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${SENSITIVITY_BADGE[tip.sensitivity]}`}
            >
              {SENSITIVITY_LABELS[tip.sensitivity]}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Right-click cell menu (F13): open the multiline editor or copy the FULL
 * value (fetched from Rust — the grid cache may hold only visible rows). F40
 * adds inline annotation actions (star / flag / tag / row note / cell note)
 * for the row under the cursor; these never touch the source data. */
function CellContextMenu({
  state,
  docId,
  readOnly,
  hasHighlights,
  onExplain,
  onClose,
}: {
  state: {
    row: number;
    col: number;
    x: number;
    y: number;
    record: number | null;
    columnId: string | null;
    columnLabel: string;
    entry: RowAnnotationView | undefined;
  };
  docId: number;
  readOnly: boolean;
  hasHighlights: boolean;
  onExplain: () => void;
  onClose: () => void;
}) {
  const openCellEditor = useStore((s) => s.openCellEditor);
  const applyRowMarks = useStore((s) => s.applyRowMarks);
  const openRowNoteEditor = useStore((s) => s.openRowNoteEditor);
  const openCellNoteEditor = useStore((s) => s.openCellNoteEditor);
  const openTagPicker = useStore((s) => s.openTagPicker);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const copyFull = async () => {
    try {
      const value = await api.getCell(docId, state.row, state.col);
      await writeText(value);
    } catch (err) {
      useStore.getState().setError(String(err));
    }
    onClose();
  };

  const item =
    "block w-full px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-700";

  const entry = state.entry;
  const starred = entry?.star ?? false;
  const flagged = entry?.flag ?? false;
  // A record number labels the row for note dialogs (1-based, human).
  const rowLabel = state.record != null ? `Row ${state.record + 1}` : `Row ${state.row + 1}`;
  const hasCellNote = !!(
    state.columnId && entry?.cellNotes?.some((n) => n.columnId === state.columnId)
  );
  const act = (fn: () => void) => {
    fn();
    onClose();
  };

  return (
    <div
      ref={ref}
      className="fixed z-50 w-52 overflow-hidden rounded-lg border border-zinc-200 bg-white py-1 shadow-xl dark:border-zinc-700 dark:bg-zinc-800"
      style={{ left: state.x, top: state.y }}
    >
      <button
        className={item}
        onClick={() => act(() => void applyRowMarks([state.row], { star: !starred }))}
      >
        {starred ? "Remove star" : "Star row"}
      </button>
      <button
        className={item}
        onClick={() => act(() => void applyRowMarks([state.row], { flag: !flagged }))}
      >
        {flagged ? "Remove flag" : "Flag row"}
      </button>
      <button className={item} onClick={() => act(() => openTagPicker([state.row]))}>
        Tags…
      </button>
      <button
        className={item}
        onClick={() => act(() => openRowNoteEditor(state.row, rowLabel, entry?.note?.text ?? ""))}
      >
        {entry?.note ? "Edit row note…" : "Add row note…"}
      </button>
      {state.columnId && (
        <button
          className={item}
          onClick={() =>
            act(() =>
              openCellNoteEditor(
                state.row,
                state.columnId!,
                `${rowLabel} · ${state.columnLabel}`,
                entry?.cellNotes?.find((n) => n.columnId === state.columnId)?.note.text ?? "",
              ),
            )
          }
        >
          {hasCellNote ? "Edit cell note…" : "Add cell note…"}
        </button>
      )}
      <div className="my-1 border-t border-zinc-200 dark:border-zinc-700" />
      <button
        className={item}
        onClick={() => {
          openCellEditor(state.row, state.col);
          onClose();
        }}
      >
        {readOnly ? "Inspect cell…" : "Edit cell…"}
      </button>
      <button className={item} onClick={() => void copyFull()}>
        Copy full value
      </button>
      {hasHighlights && (
        <button className={item} onClick={onExplain}>
          Explain highlighting…
        </button>
      )}
    </div>
  );
}

/**
 * "Explain highlighting" popover (F42): the rules matching one cell in winning
 * (priority) order — the first is what the grid paints; any others are what it
 * beats. Fetched from the backend (the frontend only caches the visible
 * window's winning decoration, not the full per-cell rule list).
 */
function HighlightExplainPopover({
  docId,
  state,
  dark,
  onClose,
}: {
  docId: number;
  state: { row: number; col: number; x: number; y: number };
  dark: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<CellExplanation | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    setLoading(true);
    api
      .highlightExplain(docId, state.row, state.col)
      .then((res) => {
        if (live) setData(res);
      })
      .catch(() => {
        if (live) setData({ row: state.row, col: state.col, rules: [] });
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [docId, state.row, state.col]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="fixed z-50 w-72 overflow-hidden rounded-lg border border-zinc-200 bg-white py-1.5 text-sm shadow-xl dark:border-zinc-700 dark:bg-zinc-800"
      style={{ left: state.x, top: state.y }}
    >
      <div className="border-b border-zinc-100 px-3 pb-1.5 text-xs font-medium text-zinc-500 dark:border-zinc-700/60 dark:text-zinc-400">
        Highlighting for this cell
      </div>
      {loading ? (
        <div className="px-3 py-2 text-xs text-zinc-500 dark:text-zinc-400">Checking rules…</div>
      ) : data && data.rules.length > 0 ? (
        <ul className="max-h-64 overflow-y-auto py-1">
          {data.rules.map((r) => (
            <li key={r.ruleId} className="flex items-center gap-2 px-3 py-1">
              <span
                className="h-3 w-3 shrink-0 rounded-sm"
                style={{ backgroundColor: highlightAccent(r.decoration.tone, dark) }}
              />
              <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-200">
                {r.decoration.icon ? `${r.decoration.icon} ` : ""}
                {r.name || r.ruleId}
              </span>
              <span className="shrink-0 text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500">
                p{r.priority}
              </span>
              {r.winning && (
                <span className="shrink-0 rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:bg-violet-500/20 dark:text-violet-200">
                  wins
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <div className="px-3 py-2 text-xs text-zinc-500 dark:text-zinc-400">
          No highlight rules match this cell.
        </div>
      )}
    </div>
  );
}
