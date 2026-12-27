import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AnnotationsView,
  DbExportPreview,
  DictionaryView,
  DocumentMeta,
  FacetConfig,
  FacetResultSet,
  PlanEntry,
  ProjectMeta,
  ProjectOpenPlan,
  ProjectOpenPreview,
  SourcePreviewEntry,
} from "../types";
import type { ExportForm } from "../lib/dbExport";

const destroy = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn(), ask: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ destroy, onCloseRequested: vi.fn() }),
}));
vi.mock("../lib/tauri", () => ({
  closeDocument: vi.fn().mockResolvedValue(undefined),
  saveRecordDraft: vi.fn(),
  startSave: vi.fn(),
  startExport: vi.fn(),
  checkEncodingCompatibility: vi.fn(),
  applyReparse: vi.fn(),
  applyTagToColumn: vi.fn(),
  projectSetSection: vi.fn(),
  projectSave: vi.fn(),
  getFileFingerprint: vi.fn(),
  probeOpen: vi.fn(),
  openFile: vi.fn(),
  checkExternalChange: vi.fn(),
  setCell: vi.fn(),
  replaceAll: vi.fn(),
  startOpenIndexed: vi.fn(),
  getMeta: vi.fn(),
  find: vi.fn().mockResolvedValue([]),
  cancelJob: vi.fn().mockResolvedValue(true),
  setSettings: vi.fn().mockResolvedValue(undefined),
  listArchiveEntries: vi.fn(),
  startArchiveExtract: vi.fn(),
  pendingArchiveEstimate: vi.fn(),
  openArchiveDocument: vi.fn(),
  discardArchive: vi.fn(),
  applyDictionaryImport: vi.fn(),
  // F40 annotation persistence (sidecar vs project).
  annotationsEditRow: vi.fn(),
  annotationsSaveSidecar: vi.fn().mockResolvedValue(undefined),
  annotationsLoadSidecar: vi.fn(),
  annotationsView: vi.fn(),
  annotationsGetExport: vi.fn(),
  annotationsLoadExport: vi.fn().mockResolvedValue(undefined),
  // F39 facets: apply drives the row view, compute returns cross-filtered counts.
  applyFacets: vi.fn(),
  computeFacets: vi.fn(),
  // F35 database export preview.
  dbExportPreview: vi.fn(),
  projectOpenApply: vi.fn(),
  projectGet: vi.fn(),
}));

import { ask, save } from "@tauri-apps/plugin-dialog";
import * as api from "../lib/tauri";
import { INDEXED_FIND_LIMIT, useStore, type DbExportState } from "./useStore";

function meta(id: number, backing: DocumentMeta["backing"] = "editable"): DocumentMeta {
  return {
    id,
    path: `C:/data/doc-${id}.csv`,
    fileName: `doc-${id}.csv`,
    rowCount: 100,
    totalRowCount: 100,
    filtered: false,
    colCount: 3,
    headers: ["a", "b", "c"],
    columnIds: ["c0", "c1", "c2"],
    viewSorted: false,
    hasHeaderRow: true,
    delimiter: ",",
    encoding: "UTF-8",
    hadBom: false,
    lineEnding: "lf",
    dirty: false,
    canUndo: false,
    canRedo: false,
    revision: 1,
    backing,
    archive: null,
  };
}

describe("per-document UI state (F08)", () => {
  beforeEach(() => {
    useStore.setState({
      tabs: [meta(1), meta(2)],
      activeId: 1,
      uiStates: {},
      record: useStore.getInitialState().record,
      quitPromptOpen: false,
      find: { ...useStore.getState().find, query: "", open: false, matches: [], index: 0 },
      columnWidths: {},
      frozenColumnCount: 0,
      selectionRect: null,
      selectedRows: [],
      selectedCols: [],
      scrollPosition: { row: 0, column: 0 },
      columnLayout: null,
      wrapText: false,
      activeViewId: null,
      viewSortKeys: [],
      viewWarning: null,
      error: null,
    });
  });

  it("keeps find, widths, frozen, selection and scroll independent per tab", () => {
    const s = useStore.getState();

    // Configure document 1's view.
    s.updateFind({ query: "alpha", open: true });
    s.setColumnWidth(0, 333);
    s.setFrozenCols(2);
    useStore.setState({
      selectionRect: { x: 1, y: 2, width: 3, height: 4 },
      selectedRows: [2, 3],
      selectedCols: [1],
      scrollPosition: { row: 50, column: 3 },
    });

    // Switching to document 2 exposes fresh defaults, not document 1's state.
    useStore.getState().setActive(2);
    let now = useStore.getState();
    expect(now.find.query).toBe("");
    expect(now.columnWidths).toEqual({});
    expect(now.frozenColumnCount).toBe(0);
    expect(now.selectionRect).toBeNull();
    expect(now.scrollPosition).toEqual({ row: 0, column: 0 });

    // Configure document 2 differently.
    useStore.getState().updateFind({ query: "beta" });
    useStore.getState().setColumnWidth(1, 99);

    // Back to document 1: everything restored exactly.
    useStore.getState().setActive(1);
    now = useStore.getState();
    expect(now.find.query).toBe("alpha");
    expect(now.find.open).toBe(true);
    expect(now.columnWidths).toEqual({ 0: 333 });
    expect(now.frozenColumnCount).toBe(2);
    expect(now.selectionRect).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(now.selectedRows).toEqual([2, 3]);
    expect(now.selectedCols).toEqual([1]);
    expect(now.scrollPosition).toEqual({ row: 50, column: 3 });

    // And document 2's own state is intact too.
    useStore.getState().setActive(2);
    now = useStore.getState();
    expect(now.find.query).toBe("beta");
    expect(now.columnWidths).toEqual({ 1: 99 });
  });

  it("keeps failed edits distinct from successful saves and resets the editor on tab change", async () => {
    const s = useStore.getState();
    s.openCellEditor(0, 0);
    vi.mocked(api.setCell).mockRejectedValueOnce(new Error("strict validation"));
    expect(await s.setCell(0, 0, "bad")).toBe(false);
    expect(useStore.getState().error).toContain("strict validation");
    expect(useStore.getState().dataVersion).toBeGreaterThan(s.dataVersion);
    vi.mocked(api.setCell).mockResolvedValueOnce({ ...meta(1), dirty: true });
    expect(await s.setCell(0, 0, "good")).toBe(true);
    expect(useStore.getState().tabs[0].dirty).toBe(true);
    s.setActive(2);
    expect(useStore.getState().cellEditor).toBeNull();
  });

  it("does not prompt for external changes to a live file being followed", async () => {
    useStore.setState({ tabs: [{ ...meta(1), follow: true }, meta(2)] });
    await useStore.getState().checkExternalChanges();
    expect(api.checkExternalChange).not.toHaveBeenCalledWith(1);
    expect(api.checkExternalChange).toHaveBeenCalledWith(2);
  });

  it("never replaces a dirty tab from a stale external-change prompt", async () => {
    const change = { changed: true, exists: true, disk: null, stored: null };
    useStore.setState({
      tabs: [{ ...meta(1), dirty: true }],
      externalPrompt: { docId: 1, change },
    });
    await useStore.getState().resolveExternalPrompt("reload");
    expect(api.applyReparse).not.toHaveBeenCalled();
    expect(useStore.getState().externalPrompt?.docId).toBe(1);
    useStore.setState({ externalPrompt: null });
  });

  it("retains the current dialect when reloading an externally changed file", async () => {
    const change = { changed: true, exists: true, disk: null, stored: null };
    useStore.setState({ externalPrompt: { docId: 1, change } });
    vi.mocked(api.applyReparse).mockResolvedValueOnce(meta(1));
    await useStore.getState().resolveExternalPrompt("reload");
    expect(api.applyReparse).toHaveBeenCalledWith(1, expect.any(Object), meta(1).revision, true);
  });

  it("keeps the export tied to the reviewed revision across the file picker and encoding retry", async () => {
    vi.mocked(save).mockResolvedValueOnce("copy.csv");
    vi.mocked(api.checkEncodingCompatibility).mockResolvedValueOnce({
      compatible: false,
      encoding: "windows-1252",
      affectedCells: 1,
      samples: [],
    });
    const operation = useStore.getState().exportScoped(
      {
        delimiter: ",",
        encoding: "windows-1252",
        quoteStyle: "minimal",
        lineEnding: "lf",
        bom: false,
        includeHeaders: true,
      },
      { type: "visibleRows" },
      { type: "none" },
      false,
    );
    await operation;
    useStore.setState({ tabs: [{ ...meta(1), revision: 3 }] });
    vi.mocked(api.startExport).mockRejectedValueOnce("stale revision");
    await useStore.getState().resolveEncodingIssues("UTF-8");
    expect(api.startExport).toHaveBeenCalledWith(
      1,
      "copy.csv",
      expect.anything(),
      { type: "visibleRows" },
      { type: "none" },
      false,
      1,
    );
  });

  it.each(["UTF-16LE", "UTF-16BE"])("makes a %s save retry auto-detectable", async (encoding) => {
    useStore.setState({ tabs: [{ ...meta(1), path: "legacy.csv", encoding: "windows-1252" }] });
    vi.mocked(api.checkEncodingCompatibility).mockResolvedValueOnce({
      compatible: false,
      encoding: "windows-1252",
      affectedCells: 1,
      samples: [],
    });
    await useStore.getState().saveActive(false);
    vi.mocked(api.startSave).mockRejectedValueOnce("cancelled");
    await useStore.getState().resolveEncodingIssues(encoding);
    expect(api.startSave).toHaveBeenCalledWith(
      1,
      "legacy.csv",
      expect.objectContaining({ encoding, bom: true }),
      1,
    );
  });

  it("surfaces a failed Save As dialog and clears the busy indicator", async () => {
    vi.mocked(save).mockRejectedValueOnce(new Error("dialog unavailable"));
    await useStore.getState().saveActive(true);
    expect(useStore.getState().busy).toBe(false);
    expect(useStore.getState().error).toContain("dialog unavailable");
  });

  it("ignores a search that finishes in a different tab or after a query change", async () => {
    const s = useStore.getState();
    s.updateFind({ open: true, query: "first" });
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 0, col: 1 }]);
    const pending = s.runFind();
    s.updateFind({ query: "second" });
    await pending;
    expect(useStore.getState().find.matches).toEqual([]);
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 0, col: 2 }]);
    const second = s.runFind();
    s.setActive(2);
    await second;
    expect(useStore.getState().find.matches).toEqual([]);
  });

  it("coalesces duplicate refresh requests queued behind a slow search", async () => {
    const s = useStore.getState();
    const find = vi.mocked(api.find);
    find.mockClear();
    find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ row: 0, col: 1 }])
      .mockResolvedValueOnce([]);
    s.updateFind({ open: true, query: "old" });
    const start = s.runFind();
    s.updateFind({ query: "new" });
    await Promise.all([start, s.runFind(), s.runFind()]);
    expect(api.find).toHaveBeenCalledTimes(2);
    expect(useStore.getState().find.matches).toEqual([{ row: 0, col: 1 }]);
    find.mockReset().mockResolvedValue([]);
  });

  it("never expands a missing selection to a whole-file replacement", async () => {
    const s = useStore.getState();
    vi.mocked(api.replaceAll).mockClear();
    s.updateFind({ open: true, query: "x", replacement: "y", inSelection: true });
    await s.replaceAllMatches();
    expect(api.replaceAll).not.toHaveBeenCalled();
    expect(useStore.getState().error).toContain("Select");
  });

  it("checks the current selection before replacing a stale match", async () => {
    const s = useStore.getState();
    s.updateFind({ open: true, query: "x", replacement: "y", inSelection: true });
    useStore.setState({
      selectionRect: { x: 0, y: 0, width: 1, height: 2 },
      find: { ...useStore.getState().find, matches: [{ row: 0, col: 2 }] },
    });
    vi.mocked(api.replaceAll).mockClear();
    await s.replaceCurrent();
    expect(api.replaceAll).not.toHaveBeenCalled();
    expect(useStore.getState().find.matches).toEqual([]);
  });

  it("replaces just one physical cell with the same engine as Replace all", async () => {
    const s = useStore.getState();
    s.reorderColumns(2, 0);
    s.updateFind({ open: true, query: "(?i)x", regex: true, replacement: "y", inSelection: true });
    const selection = { x: 0, y: 0, width: 1, height: 3 };
    useStore.setState({ selectionRect: selection });
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 0, col: 2 }]);
    await s.runFind();
    vi.mocked(api.replaceAll).mockResolvedValueOnce({ replaced: 1, meta: meta(1) });
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 1, col: 2 }]);
    await s.replaceCurrent();
    expect(api.replaceAll).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ selection: { x: 2, y: 0, width: 1, height: 1 } }),
      "y",
    );
    expect(api.find).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ selection: { ...selection, x: 2 } }),
    );
    expect(useStore.getState().find.matches).toEqual([{ row: 1, col: 2 }]);
  });

  it("scopes search and replace to disjoint visible columns and never widens a single-hit replacement", async () => {
    const s = useStore.getState();
    s.reorderColumns(2, 0);
    s.updateFind({ open: true, query: "x", replacement: "new", inSelection: true });
    const selection = { x: 0, y: 3, width: 2, height: 4 };
    useStore.setState({ selectionRect: selection });
    const options = { selection, columns: [0, 2], expectedRevision: 1 };
    vi.mocked(api.find).mockResolvedValueOnce({ stride: 3, cells: [9, 11, 12, 14] });
    await s.runFind();
    expect(api.find).toHaveBeenLastCalledWith(1, expect.objectContaining(options));
    s.gotoMatch(-1);
    expect(useStore.getState().find.index).toBe(3);
    s.gotoMatch(2);
    expect(useStore.getState().find.index).toBe(1);
    vi.mocked(api.replaceAll).mockResolvedValueOnce({
      replaced: 1,
      meta: { ...meta(1), revision: 2 },
    });
    vi.mocked(api.find).mockResolvedValueOnce({ stride: 3, cells: [9, 12, 14] });
    await s.replaceCurrent();
    const calls = vi.mocked(api.replaceAll).mock.calls;
    const single = calls[calls.length - 1][1];
    expect(single.selection).toEqual({ x: 2, y: 3, width: 1, height: 1 });
    expect(single.columns).toBeUndefined();
    expect(single.expectedRevision).toBe(1);
    expect(api.find).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ ...options, expectedRevision: 2 }),
    );
    expect(useStore.getState().find.index).toBe(1);
    vi.mocked(api.replaceAll).mockResolvedValueOnce({
      replaced: 3,
      meta: { ...meta(1), revision: 3 },
    });
    await s.replaceAllMatches();
    expect(api.replaceAll).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ ...options, expectedRevision: 2 }),
      "new",
    );
  });

  it("discards a search if the source revision or the selected column layout changes", async () => {
    const s = useStore.getState();
    s.updateFind({ open: true, query: "x", inSelection: true });
    useStore.setState({ selectionRect: { x: 0, y: 1, width: 2, height: 1 } });
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 1, col: 0 }]);
    const pending = s.runFind();
    s.reorderColumns(2, 0);
    await pending;
    expect(useStore.getState().find.matches).toEqual([]);
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 1, col: 2 }]);
    const next = s.runFind();
    useStore.setState({ tabs: [{ ...meta(1), revision: 2 }] });
    await next;
    expect(useStore.getState().find.matches).toEqual([]);
  });

  it("does not apply a stale hit if an edit or column move changes its meaning", async () => {
    const s = useStore.getState();
    s.updateFind({ open: true, query: "x", inSelection: true });
    useStore.setState({ selectionRect: { x: 0, y: 1, width: 2, height: 1 } });
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 1, col: 1 }]);
    await s.runFind();
    vi.mocked(api.replaceAll).mockClear();
    s.reorderColumns(2, 0);
    await s.replaceCurrent();
    expect(api.replaceAll).not.toHaveBeenCalled();
    vi.mocked(api.find).mockResolvedValueOnce([{ row: 1, col: 0 }]);
    await s.runFind();
    useStore.setState({ tabs: [{ ...meta(1), revision: 2 }] });
    await s.replaceCurrent();
    expect(api.replaceAll).not.toHaveBeenCalled();
  });

  it("filter-builder contents do not leak between documents", () => {
    const s = useStore.getState();
    s.updateFilterSpec({
      type: "group",
      id: "root",
      conjunction: "and",
      nodes: [
        {
          type: "condition",
          id: "c0",
          column: 2,
          op: "equals",
          value: "doc1-only",
          caseSensitive: false,
        },
      ],
    });
    useStore.getState().setActive(2);
    const specB = useStore.getState().filter.spec;
    expect(JSON.stringify(specB)).not.toContain("doc1-only");
    useStore.getState().setActive(1);
    const specA = useStore.getState().filter.spec;
    expect(JSON.stringify(specA)).toContain("doc1-only");
  });

  it("requires discard confirmation when a command closes a dirty tab", async () => {
    useStore.setState({ tabs: [{ ...meta(1), dirty: true }, meta(2)] });
    vi.mocked(api.closeDocument).mockClear();
    vi.mocked(ask).mockResolvedValueOnce(false);
    await useStore.getState().closeTab(1);
    expect(api.closeDocument).not.toHaveBeenCalled();
    expect(useStore.getState().activeId).toBe(1);
    vi.mocked(ask).mockResolvedValueOnce(true);
    await useStore.getState().closeTab(1);
    expect(api.closeDocument).toHaveBeenCalledWith(1, 1);
    expect(useStore.getState().activeId).toBe(2);
  });

  it("keeps a tab open when the backend rejects a stale close", async () => {
    vi.mocked(api.closeDocument).mockRejectedValueOnce(new Error("document changed"));
    await useStore.getState().closeTab(1);
    expect(useStore.getState().activeId).toBe(1);
    expect(useStore.getState().error).toContain("document changed");
  });

  it.each([1, 2])("checks for a record draft on close with tab %i active", async (active) => {
    const s = useStore.getState();
    s.setRecordDraftField(0, "pending");
    s.setActive(active);
    vi.mocked(api.closeDocument).mockClear();
    vi.mocked(ask).mockResolvedValueOnce(false);
    await s.closeTab(1);
    expect(api.closeDocument).not.toHaveBeenCalled();
    s.setActive(1);
    expect(useStore.getState().record.draft).toEqual({ 0: "pending" });
    vi.mocked(ask).mockResolvedValueOnce(true);
    await s.closeTab(1);
    expect(api.closeDocument).toHaveBeenCalledWith(1, 1);
  });

  it("keeps a newer draft when the discard answer arrives late", async () => {
    const s = useStore.getState();
    s.setRecordDraftField(0, "first");
    vi.mocked(api.closeDocument).mockClear();
    vi.mocked(ask).mockResolvedValueOnce(true);
    const pending = s.closeTab(1);
    s.setRecordDraftField(0, "second");
    await pending;
    expect(api.closeDocument).not.toHaveBeenCalled();
    expect(useStore.getState().record.draft).toEqual({ 0: "second" });
  });

  it("waits for an inline edit before taking the file snapshot", async () => {
    const s = useStore.getState();
    let resolve!: (tab: DocumentMeta) => void;
    vi.mocked(api.setCell).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    vi.mocked(api.startSave).mockClear().mockRejectedValueOnce("cancelled");
    const edit = s.setCell(0, 0, "new");
    const save = s.saveActive(false);
    const early = vi.mocked(api.startSave).mock.calls.length;
    resolve({ ...meta(1), revision: 2, dirty: true });
    await Promise.all([edit, save]);
    expect(early).toBe(0);
    expect(api.startSave).toHaveBeenCalledExactlyOnceWith(1, meta(1).path, expect.anything(), 2);
  });

  it("does not save or close while an inline edit is being rejected", async () => {
    const s = useStore.getState();
    vi.mocked(api.startSave).mockClear().mockRejectedValueOnce("cancelled");
    vi.mocked(api.closeDocument).mockClear();
    vi.mocked(api.setCell).mockRejectedValueOnce("invalid amount");
    await Promise.all([s.setCell(0, 0, "invalid"), s.saveActive(false), s.closeTab(1)]);
    expect(api.startSave).not.toHaveBeenCalled();
    expect(api.closeDocument).not.toHaveBeenCalled();
    expect(useStore.getState().error).toBe("invalid amount");
    vi.mocked(api.startSave).mockReset();
  });

  it("saves a background record draft to its own file before quitting", async () => {
    destroy.mockClear();
    const s = useStore.getState();
    s.setRecordRow(5);
    s.setRecordDraftField(2, "pending");
    s.setActive(2);
    vi.mocked(api.saveRecordDraft).mockResolvedValueOnce({ ...meta(1), revision: 2, dirty: true });
    vi.mocked(api.startSave).mockResolvedValueOnce(913);
    vi.mocked(api.getMeta).mockResolvedValueOnce({ ...meta(1), revision: 2 });
    const quit = s.confirmQuit("save");
    await s.handleJobFinished({ jobId: 913, docId: 1, kind: "save", status: "done", error: null });
    await quit;
    expect(api.saveRecordDraft).toHaveBeenCalledWith(1, 5, [{ col: 2, value: "pending" }], 1);
    expect(api.startSave).toHaveBeenCalledWith(1, meta(1).path, expect.anything(), 2);
    expect(useStore.getState().uiStates[1].record.draftRevision).toBeNull();
    expect(useStore.getState().activeId).toBe(2);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("keeps an invalid draft during Save and Save All instead of writing the old contents", async () => {
    destroy.mockClear();
    const s = useStore.getState();
    s.setRecordDraftField(0, "invalid");
    vi.mocked(api.startSave).mockClear();
    vi.mocked(api.saveRecordDraft).mockRejectedValue(new Error("invalid amount"));
    await s.saveActive(false);
    expect(useStore.getState().error).toContain("invalid amount");
    await s.confirmQuit("save");
    expect(api.startSave).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(useStore.getState().record.draft).toEqual({ 0: "invalid" });
  });

  it("does not reload over a record draft on another tab", async () => {
    const s = useStore.getState();
    s.setRecordDraftField(0, "pending");
    s.setActive(2);
    vi.mocked(api.applyReparse).mockClear();
    const change = { changed: true, exists: true, disk: null, stored: null };
    useStore.setState({ externalPrompt: { docId: 1, change } });
    await s.resolveExternalPrompt("reload");
    expect(api.applyReparse).not.toHaveBeenCalled();
    expect(useStore.getState().externalPrompt?.docId).toBe(1);
    useStore.setState({ externalPrompt: null });
  });

  it("does not quit after saving a snapshot that has since changed", async () => {
    destroy.mockClear();
    useStore.setState({ tabs: [{ ...meta(1), dirty: true }], quitPromptOpen: true });
    vi.mocked(api.startSave).mockResolvedValueOnce(902);
    vi.mocked(api.getMeta).mockResolvedValueOnce({ ...meta(1), revision: 2, dirty: true });
    const quit = useStore.getState().confirmQuit("save");
    await useStore.getState().handleJobFinished({
      jobId: 902,
      docId: 1,
      kind: "save",
      status: "done",
      error: null,
    });
    await quit;
    expect(destroy).not.toHaveBeenCalled();
    expect(useStore.getState().tabs[0].dirty).toBe(true);
    expect(useStore.getState().error).toContain("Quit cancelled");
  });

  it("respects Cancel even when a Save All request finishes after reopening the prompt", async () => {
    destroy.mockClear();
    const s = useStore.getState();
    useStore.setState({ tabs: [{ ...meta(1), dirty: true }], quitPromptOpen: true });
    vi.mocked(api.startSave).mockResolvedValueOnce(914);
    vi.mocked(api.getMeta).mockResolvedValueOnce(meta(1));
    const quit = s.confirmQuit("save");
    s.setQuitPromptOpen(false);
    s.setQuitPromptOpen(true);
    await s.handleJobFinished({ jobId: 914, docId: 1, kind: "save", status: "done", error: null });
    await quit;
    expect(destroy).not.toHaveBeenCalled();
    expect(useStore.getState().quitPromptOpen).toBe(true);
    expect(useStore.getState().tabs[0].dirty).toBe(false);
    s.setQuitPromptOpen(false);
  });

  it("clears grid edit marks after saving and only quits if every tab is clean", async () => {
    destroy.mockClear();
    useStore.setState({ tabs: [{ ...meta(1), dirty: true }, meta(2)], quitPromptOpen: true });
    vi.mocked(api.startSave).mockResolvedValueOnce(903);
    vi.mocked(api.getMeta).mockResolvedValueOnce(meta(1));
    const s = useStore.getState();
    const quit = s.confirmQuit("save");
    useStore.setState({ tabs: [s.tabs[0], { ...meta(2), dirty: true }] });
    await s.handleJobFinished({ jobId: 903, docId: 1, kind: "save", status: "done", error: null });
    await quit;
    expect(destroy).not.toHaveBeenCalled();
    expect(useStore.getState().dataVersion).toBeGreaterThan(s.dataVersion);
    expect(useStore.getState().error).toContain("Quit cancelled");
    vi.mocked(api.startSave).mockResolvedValueOnce(904);
    vi.mocked(api.getMeta).mockResolvedValueOnce(meta(2));
    const retry = s.confirmQuit("save");
    await s.handleJobFinished({ jobId: 904, docId: 2, kind: "save", status: "done", error: null });
    await retry;
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("closing a tab removes its transient state", async () => {
    const s = useStore.getState();
    s.updateFind({ query: "alpha" });
    s.setActive(2);
    expect(useStore.getState().uiStates[1]).toBeDefined();

    await useStore.getState().closeTab(1);
    const now = useStore.getState();
    expect(now.uiStates[1]).toBeUndefined();
    expect(now.tabs.map((t) => t.id)).toEqual([2]);
    expect(now.activeId).toBe(2);
  });

  it("closing the active tab restores the neighbour's state", async () => {
    // Configure doc 1, switch to doc 2, configure it, then close doc 2.
    useStore.getState().updateFind({ query: "alpha" });
    useStore.getState().setActive(2);
    useStore.getState().updateFind({ query: "beta" });

    await useStore.getState().closeTab(2);
    const now = useStore.getState();
    expect(now.activeId).toBe(1);
    expect(now.find.query).toBe("alpha");
    expect(now.uiStates[2]).toBeUndefined();
  });

  it("keeps the F12 column layout, wrap and view state per tab", async () => {
    const s = useStore.getState();
    // Hide column b, pin c, wrap text on document 1.
    s.setColumnHidden(1, true);
    s.pinColumn(2, true);
    s.setWrapText(true);
    useStore.setState({ activeViewId: "view-x", viewWarning: "missing" });

    useStore.getState().setActive(2);
    let now = useStore.getState();
    expect(now.columnLayout).toBeNull();
    expect(now.wrapText).toBe(false);
    expect(now.activeViewId).toBeNull();
    expect(now.viewWarning).toBeNull();

    useStore.getState().setActive(1);
    now = useStore.getState();
    expect(now.columnLayout?.hiddenColumnIds).toEqual(["c1"]);
    expect(now.columnLayout?.pinnedColumnIds).toEqual(["c2"]);
    expect(now.wrapText).toBe(true);
    expect(now.activeViewId).toBe("view-x");
    expect(now.viewWarning).toBe("missing");

    // Closing drops every trace, layout included.
    useStore.getState().setActive(2);
    await useStore.getState().closeTab(1);
    expect(useStore.getState().uiStates[1]).toBeUndefined();
  });

  it("refuses to hide the last visible column", () => {
    const s = useStore.getState();
    s.setColumnHidden(0, true);
    s.setColumnHidden(1, true);
    s.setColumnHidden(2, true);
    const now = useStore.getState();
    expect(now.columnLayout?.hiddenColumnIds).toEqual(["c0", "c1"]);
    expect(now.error).toContain("At least one column");
  });

  it("reorders display columns into an ID-based order", () => {
    const s = useStore.getState();
    // Natural display = [a, b, c]; move display 0 to display 2.
    s.reorderColumns(0, 2);
    const now = useStore.getState();
    expect(now.columnLayout?.columnOrder).toEqual(["c1", "c2", "c0"]);
    expect(now.columnLayout?.pinnedColumnIds).toEqual([]);
  });
});

describe("indexed read-only open flow (F10)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.setState({
      tabs: [],
      activeId: null,
      uiStates: {},
      openDecision: null,
      indexing: null,
      busy: false,
      error: null,
    });
  });

  const estimate = (needsDecision: boolean) => ({
    fileSize: 2_000_000_000,
    estimatedRows: 20_000_000,
    estimatedMemory: 6_000_000_000,
    needsDecision,
    encoding: "UTF-8",
  });

  it("pauses large opens on the mode decision instead of loading", async () => {
    vi.mocked(api.probeOpen).mockResolvedValue(estimate(true));
    await useStore.getState().openPath("C:/data/huge.csv");
    const s = useStore.getState();
    expect(s.openDecision?.path).toBe("C:/data/huge.csv");
    expect(s.busy).toBe(false);
    expect(api.openFile).not.toHaveBeenCalled();
  });

  it("opens small files directly after the probe", async () => {
    vi.mocked(api.probeOpen).mockResolvedValue(estimate(false));
    vi.mocked(api.openFile).mockResolvedValue(meta(7));
    await useStore.getState().openPath("C:/data/small.csv");
    const s = useStore.getState();
    expect(s.openDecision).toBeNull();
    expect(s.tabs.map((t) => t.id)).toEqual([7]);
    expect(api.openFile).toHaveBeenCalledWith("C:/data/small.csv");
  });

  it("confirmOpenEditable forces the in-memory load", async () => {
    useStore.setState({ openDecision: { path: "C:/data/huge.csv", estimate: estimate(true) } });
    vi.mocked(api.openFile).mockResolvedValue(meta(3));
    await useStore.getState().confirmOpenEditable();
    expect(api.openFile).toHaveBeenCalledWith("C:/data/huge.csv", { forceInMemory: true });
    expect(useStore.getState().tabs.map((t) => t.id)).toEqual([3]);
  });

  it("confirmOpenIndexed tracks the job and adds the tab on finish", async () => {
    useStore.setState({ openDecision: { path: "C:/data/huge.csv", estimate: estimate(true) } });
    vi.mocked(api.startOpenIndexed).mockResolvedValue({ jobId: 41, docId: 9 });
    await useStore.getState().confirmOpenIndexed();
    let s = useStore.getState();
    expect(s.openDecision).toBeNull();
    expect(s.indexing).toMatchObject({ jobId: 41, docId: 9, kind: "openIndexed" });

    const indexedMeta = meta(9, "indexedReadOnly");
    vi.mocked(api.getMeta).mockResolvedValue(indexedMeta);
    await useStore.getState().handleJobFinished({
      jobId: 41,
      docId: 9,
      kind: "openIndexed",
      status: "done",
      error: null,
    });
    s = useStore.getState();
    expect(s.indexing).toBeNull();
    expect(s.tabs.map((t) => t.id)).toEqual([9]);
    expect(s.activeId).toBe(9);
    expect(s.tabs[0].backing).toBe("indexedReadOnly");
  });

  it("surfaces a failed indexing job as an error", async () => {
    useStore.setState({
      indexing: {
        jobId: 5,
        docId: 2,
        kind: "openIndexed",
        path: "C:/x.csv",
        processed: 0,
        total: null,
      },
    });
    await useStore.getState().handleJobFinished({
      jobId: 5,
      docId: 2,
      kind: "openIndexed",
      status: "failed",
      error: "disk error",
    });
    const s = useStore.getState();
    expect(s.indexing).toBeNull();
    expect(s.error).toBe("disk error");
    expect(s.tabs).toHaveLength(0);
  });

  it("caps find matches for indexed documents only", async () => {
    useStore.setState({
      tabs: [meta(1, "indexedReadOnly"), meta(2)],
      activeId: 1,
      find: { ...useStore.getState().find, query: "x", open: true },
    });
    await useStore.getState().runFind();
    expect(vi.mocked(api.find).mock.calls[0][1].limit).toBe(INDEXED_FIND_LIMIT);

    useStore.getState().setActive(2);
    useStore.setState({ find: { ...useStore.getState().find, query: "x" } });
    await useStore.getState().runFind();
    expect(vi.mocked(api.find).mock.calls[1][1].limit).toBeUndefined();
  });
});

describe("shortcut overrides and modals (F11)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.setState({
      settings: { version: 1, profiles: [] },
      activeModal: null,
      paletteOpen: false,
      paletteArgCommandId: null,
      error: null,
    });
  });

  it("persists rebinds, unbinds, and resets through settings", async () => {
    await useStore.getState().setShortcutOverride("file.save", "mod+shift+x");
    expect(useStore.getState().settings?.shortcutOverrides).toEqual({
      "file.save": "mod+shift+x",
    });

    await useStore.getState().setShortcutOverride("edit.undo", null);
    expect(useStore.getState().settings?.shortcutOverrides).toEqual({
      "file.save": "mod+shift+x",
      "edit.undo": null,
    });

    await useStore.getState().setShortcutOverride("file.save", undefined);
    expect(useStore.getState().settings?.shortcutOverrides).toEqual({ "edit.undo": null });
    expect(vi.mocked(api.setSettings)).toHaveBeenCalledTimes(3);
  });

  it("keeps the store state on a failed settings write", async () => {
    vi.mocked(api.setSettings).mockRejectedValueOnce(new Error("disk full"));
    await useStore.getState().setShortcutOverride("file.save", "mod+1");
    expect(useStore.getState().settings?.shortcutOverrides).toBeUndefined();
    expect(useStore.getState().error).toContain("disk full");
  });

  it("opening the palette in argument mode records the command", () => {
    useStore.getState().openPaletteForArg("nav.goToRow");
    expect(useStore.getState().paletteOpen).toBe(true);
    expect(useStore.getState().paletteArgCommandId).toBe("nav.goToRow");
    useStore.getState().setPaletteOpen(false);
    expect(useStore.getState().paletteArgCommandId).toBeNull();
  });

  it("modals are owned by the store, one at a time", () => {
    useStore.getState().setModal("sort");
    expect(useStore.getState().activeModal).toBe("sort");
    useStore.getState().setModal("export");
    expect(useStore.getState().activeModal).toBe("export");
    useStore.getState().setModal(null);
    expect(useStore.getState().activeModal).toBeNull();
  });
});

describe("compressed file open flow (F17)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.setState({
      tabs: [],
      activeId: null,
      uiStates: {},
      openDecision: null,
      indexing: null,
      archivePick: null,
      archiveLargeConfirm: null,
      busy: false,
      error: null,
    });
  });

  it("routes .zip opens through the entry chooser when several entries exist", async () => {
    const entries = [
      {
        name: "a.csv",
        compressedSize: 10,
        uncompressedSize: 100,
        ratio: 10,
        encrypted: false,
        likelyDelimiter: ",",
        likelyEncoding: "UTF-8",
      },
      {
        name: "b.csv",
        compressedSize: 10,
        uncompressedSize: 100,
        ratio: 10,
        encrypted: false,
        likelyDelimiter: ",",
        likelyEncoding: "UTF-8",
      },
    ];
    vi.mocked(api.listArchiveEntries).mockResolvedValue(entries);
    await useStore.getState().openPath("C:/data/bundle.zip");
    expect(useStore.getState().archivePick?.entries).toHaveLength(2);
    expect(api.startArchiveExtract).not.toHaveBeenCalled();
  });

  it("extracts .gz directly and tracks the job", async () => {
    vi.mocked(api.startArchiveExtract).mockResolvedValue({ jobId: 7, token: 3 });
    await useStore.getState().openPath("C:/data/log.csv.gz");
    const s = useStore.getState();
    expect(s.indexing).toMatchObject({
      jobId: 7,
      kind: "archiveExtract",
      archiveToken: 3,
    });
    expect(api.startArchiveExtract).toHaveBeenCalledWith("C:/data/log.csv.gz", null, false);
  });

  it("a suspicious-ratio failure surfaces the confirm instead of an error", async () => {
    useStore.setState({
      indexing: {
        jobId: 9,
        docId: 0,
        kind: "archiveExtract",
        path: "C:/x.zip",
        processed: 0,
        total: null,
        archiveToken: 5,
        archiveEntry: "big.csv",
      },
    });
    await useStore.getState().handleJobFinished({
      jobId: 9,
      docId: null,
      kind: "archiveExtract",
      status: "failed",
      error: "invalid argument: suspicious compression ratio (over 200:1)",
    });
    const s = useStore.getState();
    expect(s.archiveLargeConfirm).toEqual({ path: "C:/x.zip", entry: "big.csv" });
    expect(s.error).toBeNull();
  });

  it("a finished extraction below the threshold opens editable directly", async () => {
    useStore.setState({
      indexing: {
        jobId: 11,
        docId: 0,
        kind: "archiveExtract",
        path: "C:/data/log.csv.gz",
        processed: 0,
        total: null,
        archiveToken: 8,
        archiveEntry: null,
      },
    });
    vi.mocked(api.pendingArchiveEstimate).mockResolvedValue({
      fileSize: 1000,
      estimatedRows: 10,
      estimatedMemory: 4000,
      needsDecision: false,
      encoding: "UTF-8",
    });
    vi.mocked(api.openArchiveDocument).mockResolvedValue({ jobId: 0, docId: 4 });
    vi.mocked(api.getMeta).mockResolvedValue(meta(4));
    await useStore.getState().handleJobFinished({
      jobId: 11,
      docId: null,
      kind: "archiveExtract",
      status: "done",
      error: null,
    });
    const s = useStore.getState();
    expect(api.openArchiveDocument).toHaveBeenCalledWith(8, "editable");
    expect(s.tabs.map((t) => t.id)).toEqual([4]);
  });

  it("dismissing an archive decision discards the pending extraction", async () => {
    vi.mocked(api.discardArchive).mockResolvedValue(undefined);
    useStore.setState({
      openDecision: {
        path: "C:/x.zip",
        estimate: {
          fileSize: 1,
          estimatedRows: 1,
          estimatedMemory: 1,
          needsDecision: true,
          encoding: "UTF-8",
        },
        archiveToken: 12,
      },
    });
    useStore.getState().dismissOpenDecision();
    expect(api.discardArchive).toHaveBeenCalledWith(12);
    expect(useStore.getState().openDecision).toBeNull();
  });
});

describe("dictionary import stale-plan guard (F38)", () => {
  const dictView = (rev: number): DictionaryView => ({
    dictionaryRevision: rev,
    revision: 1,
    entries: [],
    orphans: [],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useStore.setState({
      tabs: [meta(1)],
      activeId: 1,
      // The LIVE view has moved on (an edit was saved after the preview).
      dictionaryView: dictView(9),
      error: null,
    });
  });

  it("applies the plan-time revision, not the live view's, so a stale apply is guarded", async () => {
    vi.mocked(api.applyDictionaryImport).mockResolvedValue({
      matchedColumns: 0,
      newEntries: 0,
      updatedEntries: 0,
      fieldsAdded: 0,
      conflictsResolved: 0,
      unmatched: [],
      view: dictView(10),
    });

    // The dialog passes the revision captured when the plan was previewed (7),
    // even though the store's current view is at 9.
    await useStore
      .getState()
      .applyDictionaryImport("C:/x.dictionary.json", "auto", { type: "keepAllExisting" }, 7);

    const call = vi.mocked(api.applyDictionaryImport).mock.calls[0];
    // (docId, path, matchBy, resolution, expectedDictionaryRevision)
    expect(call[4]).toBe(7);
    expect(call[4]).not.toBe(9);
  });
});

describe("annotation persistence: sidecar vs project (F40)", () => {
  const annView = (rev: number): AnnotationsView => ({
    annotationsRevision: rev,
    revision: 1,
    tags: [],
    matched: 0,
    ambiguous: 0,
    orphaned: 0,
    entries: [],
  });

  const project = (): ProjectMeta => ({
    path: "C:/proj/work.ceesveeproj",
    name: "work",
    dirty: false,
    revision: 1,
    formatVersion: "1",
    appVersion: "0.4.0",
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useStore.setState({
      tabs: [meta(1)],
      activeId: 1,
      project: null,
      projectBaseline: null,
      projectAnnotationsDirty: false,
      annotationsView: annView(0),
      error: null,
    });
    vi.mocked(api.annotationsEditRow).mockResolvedValue(annView(1));
  });

  it("writes the sidecar on an edit when NO project is open", async () => {
    const ok = await useStore.getState().applyRowMarks([0], { star: true });
    expect(ok).toBe(true);
    expect(api.annotationsEditRow).toHaveBeenCalled();
    expect(api.annotationsSaveSidecar).toHaveBeenCalledWith(1, "C:/data/doc-1.csv");
  });

  it("reports a failed note write and keeps the in-memory changes available", async () => {
    vi.mocked(api.annotationsSaveSidecar).mockRejectedValueOnce(new Error("read-only directory"));
    vi.mocked(api.annotationsView).mockResolvedValueOnce(annView(1));
    const ok = await useStore.getState().applyRowMarks([0], { star: true });
    expect(ok).toBe(false);
    expect(useStore.getState().error).toContain("read-only directory");
    expect(useStore.getState().annotationsView?.annotationsRevision).toBe(1);
  });

  it("does not replace a project section when collecting annotations fails", async () => {
    useStore.setState({ project: project(), projectAnnotationsDirty: true });
    vi.mocked(api.getFileFingerprint).mockResolvedValueOnce(null);
    vi.mocked(api.annotationsGetExport).mockRejectedValueOnce(new Error("unavailable notes"));
    vi.mocked(api.projectGet).mockResolvedValue({ meta: project(), sections: {} });
    expect(await useStore.getState().projectSave()).toBe(false);
    expect(api.projectSetSection).not.toHaveBeenCalled();
    expect(api.projectSave).not.toHaveBeenCalled();
    expect(useStore.getState().projectAnnotationsDirty).toBe(true);
    expect(useStore.getState().error).toContain("unavailable notes");
  });

  it("passes the revisions captured by the tag preview instead of the latest document revision", async () => {
    const target = { type: "existingColumn", column: 0 } as const;
    const preview = {
      revision: 1,
      annotationsRevision: 7,
      tag: "green",
      rowsAffected: 2,
      ambiguousSkipped: 0,
      orphanedSkipped: 0,
      sample: [],
    };
    useStore.setState({ tabs: [{ ...meta(1), revision: 2 }] });
    vi.mocked(api.applyTagToColumn).mockRejectedValueOnce("stale revision");
    expect(await useStore.getState().applyTagToColumn(preview, target)).toBe(false);
    expect(api.applyTagToColumn).toHaveBeenCalledWith(1, "green", target, 1, 7);
  });

  it("does NOT touch the sidecar on an edit when a project IS open", async () => {
    useStore.setState({ project: project() });
    const ok = await useStore.getState().applyRowMarks([0], { star: true });
    expect(ok).toBe(true);
    // The edit still lands in the registry (captured into the project on save),
    // but the per-source sidecar is never written — the two are exclusive.
    expect(api.annotationsEditRow).toHaveBeenCalled();
    expect(api.annotationsSaveSidecar).not.toHaveBeenCalled();
  });

  it("marks the project dirty on an edit when a project IS open", async () => {
    useStore.setState({ project: project() });
    // A freshly opened/saved project is clean.
    expect(useStore.getState().isProjectDirty()).toBe(false);

    const ok = await useStore.getState().applyRowMarks([0], { star: true });
    expect(ok).toBe(true);

    // Project-backed annotations live outside the project snapshot, so the edit
    // must flip the explicit dirty flag — otherwise quit/close would drop it.
    expect(api.annotationsSaveSidecar).not.toHaveBeenCalled();
    expect(useStore.getState().projectAnnotationsDirty).toBe(true);
    expect(useStore.getState().isProjectDirty()).toBe(true);
  });

  it("does not mark a project dirty for a sidecar (no-project) edit", async () => {
    const ok = await useStore.getState().applyRowMarks([0], { star: true });
    expect(ok).toBe(true);
    expect(api.annotationsSaveSidecar).toHaveBeenCalled();
    expect(useStore.getState().projectAnnotationsDirty).toBe(false);
  });

  it("hydrates the sidecar when an INDEXED open finishes", async () => {
    useStore.setState({
      tabs: [],
      activeId: null,
      project: null,
      indexing: {
        jobId: 41,
        docId: 9,
        kind: "openIndexed",
        path: "C:/data/doc-9.csv",
        processed: 0,
        total: null,
      },
    });
    vi.mocked(api.getMeta).mockResolvedValue(meta(9, "indexedReadOnly"));
    vi.mocked(api.annotationsLoadSidecar).mockResolvedValue(annView(0));

    await useStore.getState().handleJobFinished({
      jobId: 41,
      docId: 9,
      kind: "openIndexed",
      status: "done",
      error: null,
    });

    // The large read-only document reads its existing sidecar on open, so a
    // later edit merges instead of overwriting an empty store onto it.
    expect(api.annotationsLoadSidecar).toHaveBeenCalledWith(9, "C:/data/doc-9.csv");
  });
});

describe("facet sync stale-response guard (F39)", () => {
  interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
  }
  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }
  // Flush microtasks so a syncFacets awaiting a just-resolved deferred can run
  // its next step before we resolve the following one.
  const flush = () => new Promise((r) => setTimeout(r, 0));

  function textConfig(id: string, value: string): FacetConfig {
    return {
      facets: [
        {
          id,
          kind: "text",
          columnId: "c0",
          selection: { mode: "include", values: [value], range: {} },
          pinned: false,
          collapsed: false,
        },
      ],
    };
  }

  function resultSet(matchedRows: number): FacetResultSet {
    return {
      revision: 2,
      matchedRows,
      totalRows: 100,
      scannedRows: 100,
      sampled: false,
      facets: [],
    };
  }

  const initialFacetsState = {
    open: true,
    config: { facets: [] } as FacetConfig,
    results: null,
    loading: false,
    error: null,
    applied: false,
    dedupContext: null,
  };

  beforeEach(() => {
    vi.mocked(api.applyFacets).mockReset();
    vi.mocked(api.computeFacets).mockReset();
    useStore.setState({
      tabs: [meta(1)],
      activeId: 1,
      facets: { ...initialFacetsState },
    });
  });

  it("drops a slower response for an older selection instead of clobbering the newer one", async () => {
    const applyDeferreds: Deferred<DocumentMeta>[] = [];
    const computeDeferreds: Deferred<FacetResultSet>[] = [];
    vi.mocked(api.applyFacets).mockImplementation(() => {
      const d = deferred<DocumentMeta>();
      applyDeferreds.push(d);
      return d.promise;
    });
    vi.mocked(api.computeFacets).mockImplementation(() => {
      const d = deferred<FacetResultSet>();
      computeDeferreds.push(d);
      return d.promise;
    });

    // Sync A (selection "NYC") starts and blocks in applyFacets.
    useStore.setState({
      facets: { ...useStore.getState().facets, config: textConfig("f", "NYC") },
    });
    const syncA = useStore.getState().syncFacets();

    // The user changes the selection to "LA"; sync B starts and blocks too.
    useStore.setState({ facets: { ...useStore.getState().facets, config: textConfig("f", "LA") } });
    const syncB = useStore.getState().syncFacets();

    expect(applyDeferreds).toHaveLength(2);

    // Newer sync B resolves fully first (fast backend for the newer config).
    const metaB: DocumentMeta = { ...meta(1), revision: 2 };
    applyDeferreds[1].resolve(metaB);
    await flush();
    const resultsB = resultSet(11);
    computeDeferreds[0].resolve(resultsB);
    await syncB;

    // State now reflects B.
    expect(useStore.getState().facets.results).toEqual(resultsB);
    expect(useStore.getState().facets.applied).toBe(true);
    expect(useStore.getState().tabs[0].revision).toBe(2);

    // Now the STALE sync A finally returns from applyFacets. It must bail: no
    // reloadDoc (revision stays B's 2, not A's 99) and no compute call for A.
    const metaA: DocumentMeta = { ...meta(1), revision: 99 };
    applyDeferreds[0].resolve(metaA);
    await syncA;

    expect(useStore.getState().tabs[0].revision).toBe(2); // A did not clobber
    expect(useStore.getState().facets.results).toEqual(resultsB); // still B
    expect(api.computeFacets).toHaveBeenCalledTimes(1); // A bailed before compute
  });
});

describe("database export preview invalidation (F35)", () => {
  const exportForm = (over: Partial<ExportForm> = {}): ExportForm => ({
    path: "/tmp/out.sqlite",
    table: "customers",
    mode: "create",
    conflictPolicy: "abort",
    confirmReplace: false,
    overrides: {},
    ...over,
  });

  const preview = (over: Partial<DbExportPreview> = {}): DbExportPreview => ({
    revision: 3,
    tableExists: false,
    targetRows: null,
    columns: [],
    blocking: [],
    failures: [],
    failureCount: 0,
    rowsScanned: 10,
    scanComplete: true,
    ...over,
  });

  const exportState = (over: Partial<DbExportState> = {}): DbExportState => ({
    docId: 1,
    docName: "doc-1.csv",
    form: exportForm(),
    preview: null,
    previewLoading: false,
    previewError: null,
    jobId: null,
    processed: 0,
    total: null,
    result: null,
    error: null,
    ...over,
  });

  beforeEach(() => {
    vi.mocked(api.dbExportPreview).mockReset();
    useStore.setState({ dbExport: exportState() });
  });

  afterEach(() => {
    // Clears the debounce timer patchDbExportForm scheduled so it can never
    // fire into a later test.
    useStore.getState().closeDbExport();
  });

  it.each([{ table: "new_table" }, { path: "/tmp/another.sqlite" }, { mode: "append" as const }])(
    "requires fresh replacement consent when the target changes (%o)",
    (patch) => {
      const form = exportForm({ mode: "replace", confirmReplace: true });
      useStore.setState({ dbExport: exportState({ form }) });
      useStore.getState().patchDbExportForm(patch);
      expect(useStore.getState().dbExport?.form.confirmReplace).toBe(false);
    },
  );

  it("clears an existing preview synchronously so Export cannot run against a changed form", () => {
    // A clean preview is present (Export would be enabled)…
    useStore.setState({ dbExport: exportState({ preview: preview() }) });
    expect(useStore.getState().dbExport?.preview).not.toBeNull();

    // …changing the form drops it immediately, before any new preview runs.
    useStore.getState().patchDbExportForm({ table: "renamed" });
    const st = useStore.getState().dbExport;
    expect(st?.preview).toBeNull();
    expect(st?.previewLoading).toBe(true);
    expect(st?.form.table).toBe("renamed");
    // The old, resolved-but-now-stale response never gets a chance to run.
    expect(api.dbExportPreview).not.toHaveBeenCalled();
  });

  it("ignores an in-flight preview response that resolves after the form changed", async () => {
    // Hold the preview invoke open so we can change the form while it is in
    // flight and only then let it resolve.
    const deferred: { resolve: (p: DbExportPreview) => void } = { resolve: () => {} };
    vi.mocked(api.dbExportPreview).mockImplementationOnce(
      () =>
        new Promise<DbExportPreview>((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    const pending = useStore.getState().previewDbExport();
    expect(api.dbExportPreview).toHaveBeenCalledTimes(1);

    // The form changes while that first invoke is still pending.
    useStore.getState().patchDbExportForm({ table: "renamed" });

    // The stale invoke now resolves with a preview computed for the OLD form.
    deferred.resolve(preview({ revision: 99 }));
    await pending;

    // It must NOT be applied: the token bumped when the form changed, so the
    // preview stays cleared and Export stays disabled until the fresh preview
    // for the new form lands.
    const st = useStore.getState().dbExport;
    expect(st?.preview).toBeNull();
    expect(st?.form.table).toBe("renamed");
  });
});

describe("project open queue + dirtiness (F37)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.setState({
      tabs: [],
      activeId: null,
      uiStates: {},
      settings: { version: 1, profiles: [] },
      openDecision: null,
      indexing: null,
      archivePick: null,
      jsonImport: null,
      busy: false,
      error: null,
      diagnosticsOpen: false,
      changesOpen: false,
      project: null,
      projectBaseline: null,
      projectOpen: null,
      projectOpenChoices: {},
      projectOpenPending: null,
      projectWarnings: [],
    });
  });

  const flush = () => new Promise((r) => setTimeout(r, 0));

  const estimate = (needsDecision: boolean) => ({
    fileSize: 2_000_000_000,
    estimatedRows: 20_000_000,
    estimatedMemory: 6_000_000_000,
    needsDecision,
    encoding: "UTF-8",
  });

  const pmeta = (dirty: boolean): ProjectMeta => ({
    path: "C:/proj.ceesveeproj",
    name: "proj",
    dirty,
    revision: dirty ? 1 : 0,
    formatVersion: "1",
    appVersion: "0.4.0",
  });

  const planEntry = (sourceId: string, path: string): PlanEntry => ({
    sourceId,
    path,
    displayName: null,
    open: {},
    status: "ok",
    reapplyViews: false,
    viewWarnings: [],
    views: [],
    activeViewId: null,
  });

  const previewEntry = (sourceId: string, resolvedPath: string): SourcePreviewEntry => ({
    sourceId,
    displayName: null,
    resolvedPath,
    status: "ok",
    storedFingerprint: null,
    diskFingerprint: null,
    movedCandidate: null,
    reapplyViews: true,
    warnings: [],
  });

  const preview = (sources: SourcePreviewEntry[]): ProjectOpenPreview => ({
    path: "C:/proj.ceesveeproj",
    formatVersion: "1",
    appVersion: "0.4.0",
    sources,
    tabOrder: sources.map((e) => e.sourceId),
    activeTab: sources[0]?.sourceId ?? null,
  });

  const plan = (dirty: boolean, entries: PlanEntry[]): ProjectOpenPlan => ({
    meta: pmeta(dirty),
    entries,
    tabOrder: entries.map((e) => e.sourceId),
    activeTab: entries[0]?.sourceId ?? null,
    removedSourceIds: [],
    skippedSourceIds: [],
  });

  it("queues a large-file source and finalizes only after the decision resolves", async () => {
    const small = "C:/data/doc-1.csv";
    const large = "C:/data/doc-2.csv";
    vi.mocked(api.projectOpenApply).mockResolvedValue(
      plan(false, [planEntry("s1", small), planEntry("s2", large)]),
    );
    vi.mocked(api.probeOpen).mockImplementation(async (p: string) => estimate(p.includes("doc-2")));
    vi.mocked(api.openFile).mockImplementation(async (p: string) =>
      p.includes("doc-2") ? meta(2) : meta(1),
    );
    vi.mocked(api.projectGet).mockResolvedValue({ meta: pmeta(false), sections: { layout: null } });

    useStore.setState({
      projectOpen: preview([previewEntry("s1", small), previewEntry("s2", large)]),
    });
    await useStore.getState().applyProjectOpen();

    // Paused on the large-file decision: only the small tab is open, and the
    // project is NOT yet finalized (no baseline captured that omits the big tab).
    let s = useStore.getState();
    expect(s.openDecision?.path).toBe(large);
    expect(s.projectOpenPending).not.toBeNull();
    expect(s.project).toBeNull();
    expect(s.tabs.map((t) => t.id)).toEqual([1]);

    // Confirming the decision opens the second tab, then the queue drains and
    // finalizes — leaving the just-opened project clean (not immediately dirty).
    await useStore.getState().confirmOpenEditable();
    await flush();

    s = useStore.getState();
    expect(s.openDecision).toBeNull();
    expect(s.projectOpenPending).toBeNull();
    expect(s.tabs.map((t) => t.id)).toEqual([1, 2]);
    expect(s.project?.name).toBe("proj");
    expect(s.isProjectDirty()).toBe(false);
  });

  it("honors the backend dirty flag from a relink/removal applied during open", async () => {
    const only = "C:/data/doc-1.csv";
    vi.mocked(api.projectOpenApply).mockResolvedValue(plan(true, [planEntry("s1", only)]));
    vi.mocked(api.probeOpen).mockResolvedValue(estimate(false));
    vi.mocked(api.openFile).mockResolvedValue(meta(1));
    vi.mocked(api.projectGet).mockResolvedValue({ meta: pmeta(true), sections: { layout: null } });

    useStore.setState({ projectOpen: preview([previewEntry("s1", only)]) });
    await useStore.getState().applyProjectOpen();

    const s = useStore.getState();
    // No deferral → finalized immediately, snapshot equals its fresh baseline.
    expect(s.projectOpenPending).toBeNull();
    expect(s.project?.dirty).toBe(true);
    // ...yet the project reports dirty because the backend holds the unsaved
    // relink/removal (which the snapshot comparison alone cannot see).
    expect(s.isProjectDirty()).toBe(true);
  });
});
