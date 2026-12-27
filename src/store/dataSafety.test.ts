import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as api from "../lib/tauri";
import { buildImportOptions, defaultImportUi } from "../lib/excel";
import { defaultImportOptions } from "../lib/jsonImport";
import type {
  ClusterSpec,
  CrossRule,
  DictionaryView,
  DocumentMeta,
  JobProgress,
  ProjectMeta,
} from "../types";
import { useStore } from "./useStore";

vi.mock("../lib/tauri", () => ({
  applyDictionaryImport: vi.fn(),
  cancelJob: vi.fn(),
  dbExportReport: vi.fn(),
  excelImportPreview: vi.fn(),
  excelInspect: vi.fn(),
  getBatchReport: vi.fn(),
  getClusterReport: vi.fn(),
  getCrossvalReport: vi.fn(),
  getExcelImportPreview: vi.fn(),
  getExcelInspect: vi.fn(),
  getJsonImportPreview: vi.fn(),
  getSemanticReport: vi.fn(),
  jsonImportPreview: vi.fn(),
  projectGet: vi.fn(),
  projectSetSection: vi.fn(),
  removeDictionaryField: vi.fn(),
  setDictionaryField: vi.fn(),
  setSettings: vi.fn(),
  sqlHistory: vi.fn(),
  sqlListFiles: vi.fn(),
  sqlResultRows: vi.fn(),
  sqlRun: vi.fn(),
  sqlSchema: vi.fn(),
  startClusterScan: vi.fn(),
  startCrossvalScan: vi.fn(),
  startDbExport: vi.fn(),
  startSemanticScan: vi.fn(),
}));

const doc: DocumentMeta = {
  id: 1,
  path: "/data.csv",
  fileName: "data.csv",
  rowCount: 1,
  totalRowCount: 2,
  filtered: true,
  colCount: 1,
  headers: ["name"],
  columnIds: ["c0"],
  hasHeaderRow: true,
  delimiter: ",",
  encoding: "UTF-8",
  hadBom: false,
  lineEnding: "lf",
  dirty: false,
  canUndo: false,
  canRedo: false,
  revision: 1,
  backing: "editable",
  archive: null,
};

const state = useStore.getState;

beforeEach(() => {
  vi.mocked(api.cancelJob).mockResolvedValue(true);
  useStore.setState({ tabs: [doc, { ...doc, id: 2 }], activeId: 1 });
});

afterEach(() => {
  useStore.setState(useStore.getInitialState(), true);
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("per-document scans", () => {
  const spec: ClusterSpec = {
    column: 0,
    method: { type: "fingerprint" },
    scope: { type: "all" },
  };
  const clusters = {
    revision: 1,
    column: 0,
    scannedRows: 1,
    distinctValues: 1,
    totalClusters: 0,
    clusters: [],
  };
  const rules: CrossRule[] = [{ type: "atLeastOne", columns: ["name"] }];

  it("never pairs a previous report with an expanded scope or a replacement rule list", async () => {
    useStore.setState({
      cluster: { ...state().cluster, report: clusters, scanScope: { type: "visibleRows" } },
      crossval: {
        ...state().crossval,
        report: { revision: 1, scannedRows: 2, totalViolations: 0, violatingRows: 0, rules: [] },
        rules: [],
      },
    });
    vi.mocked(api.startClusterScan).mockResolvedValue(10);
    vi.mocked(api.startCrossvalScan).mockResolvedValue(11);
    await state().startClusterScan(spec);
    await state().startCrossvalScan(rules);
    expect(state().cluster.report).toBeNull();
    expect(state().crossval.report).toBeNull();
    await state().handleJobFinished({
      kind: "cluster",
      jobId: 10,
      docId: 1,
      status: "cancelled",
      error: null,
    });
    await state().handleJobFinished({
      kind: "crossval",
      jobId: 11,
      docId: 1,
      status: "failed",
      error: "failed",
    });
    expect(state().cluster.report).toBeNull();
    expect(await state().applyCrossvalFilter(0)).toBe(false);
  });

  it("does not adopt a previous tab's delayed job ids", async () => {
    vi.mocked(api.startClusterScan).mockResolvedValue(12);
    vi.mocked(api.startSemanticScan).mockResolvedValue(13);
    vi.mocked(api.startCrossvalScan).mockResolvedValue(14);
    const pending = [
      state().startClusterScan(spec),
      state().startSemanticScan(),
      state().startCrossvalScan(rules),
    ];
    state().setActive(2);
    await Promise.all(pending);
    expect(state().cluster.scanJobId).toBeNull();
    expect(state().semantic.scanJobId).toBeNull();
    expect(state().crossval.scanJobId).toBeNull();
  });

  it("drops cached reports and completed jobs fetched for a different tab", async () => {
    vi.mocked(api.getClusterReport).mockResolvedValue(clusters);
    vi.mocked(api.getSemanticReport).mockResolvedValue({
      revision: 1,
      sampled: false,
      scannedRows: 2,
      threshold: 0.5,
      columns: [],
    });
    vi.mocked(api.getCrossvalReport).mockResolvedValue([
      rules,
      {
        revision: 1,
        scannedRows: 2,
        totalViolations: 0,
        violatingRows: 0,
        rules: [],
      },
    ]);
    const cached = [state().loadCachedSemanticReport(), state().loadCachedCrossvalReport()];
    state().setActive(2);
    await Promise.all(cached);
    expect(state().semantic.report).toBeNull();
    expect(state().crossval.report).toBeNull();
    useStore.setState({
      cluster: { ...state().cluster, scanJobId: 15 },
      semantic: { ...state().semantic, scanJobId: 16 },
      crossval: { ...state().crossval, scanJobId: 17 },
    });
    const pending = ["cluster", "semantic", "crossval"].map((kind, index) =>
      state().handleJobFinished({ kind, jobId: 15 + index, docId: 2, status: "done", error: null }),
    );
    state().setActive(1);
    await Promise.all(pending);
    expect(state().cluster.report).toBeNull();
    expect(state().semantic.report).toBeNull();
    expect(state().crossval.report).toBeNull();
  });

  it("restores same-document scans and surfaces missing reports instead of old results", async () => {
    const semantic = { revision: 1, sampled: false, scannedRows: 2, threshold: 0.5, columns: [] };
    const crossval = {
      revision: 1,
      scannedRows: 2,
      totalViolations: 0,
      violatingRows: 0,
      rules: [],
    };
    vi.mocked(api.getSemanticReport).mockResolvedValueOnce(semantic).mockResolvedValue(null);
    vi.mocked(api.getCrossvalReport)
      .mockResolvedValueOnce([rules, crossval])
      .mockResolvedValue(null);
    vi.mocked(api.getClusterReport).mockResolvedValue(null);
    await state().loadCachedSemanticReport();
    await state().loadCachedCrossvalReport();
    expect(state().semantic.report).toEqual(semantic);
    expect(state().crossval.report).toEqual(crossval);
    vi.mocked(api.startClusterScan).mockResolvedValue(25);
    vi.mocked(api.startSemanticScan).mockResolvedValue(26);
    vi.mocked(api.startCrossvalScan).mockResolvedValue(27);
    await state().startClusterScan(spec);
    await state().startSemanticScan();
    await state().startCrossvalScan(rules);
    for (const [index, kind] of (["cluster", "semantic", "crossval"] as const).entries()) {
      await state().handleJobFinished({
        kind,
        jobId: 25 + index,
        docId: 1,
        status: "done",
        error: null,
      });
      expect(state()[kind].error).toMatch(/report/i);
      expect(state()[kind].report).toBeNull();
    }
  });

  it.each(["set", "remove", "import"])(
    "invalidates PII after a dictionary %s without a data edit",
    async (action) => {
      const view: DictionaryView = { revision: 1, dictionaryRevision: 1, entries: [], orphans: [] };
      useStore.setState({
        dictionaryView: { ...view, dictionaryRevision: 0 },
        pii: {
          ...state().pii,
          report: {
            revision: 1,
            scannedRows: 2,
            totalMatches: 0,
            findings: [],
            sensitivityFlags: [],
          },
        },
      });
      if (action === "set") {
        vi.mocked(api.setDictionaryField).mockResolvedValue(view);
        await state().setDictionaryField({ columnId: "c0", sensitivity: "restricted" });
      } else if (action === "remove") {
        vi.mocked(api.removeDictionaryField).mockResolvedValue(view);
        await state().removeDictionaryField("c0");
      } else {
        vi.mocked(api.applyDictionaryImport).mockResolvedValue({
          matchedColumns: 1,
          newEntries: 1,
          updatedEntries: 0,
          fieldsAdded: 1,
          conflictsResolved: 0,
          unmatched: [],
          view,
        });
        await state().applyDictionaryImport("/fields.json", "auto", { type: "takeAllIncoming" }, 0);
      }
      expect(state().dictionaryView).toEqual(view);
      expect(state().pii.report).toBeNull();
    },
  );
});

describe("background jobs", () => {
  it("ends the running state when a completed recipe report is unavailable", async () => {
    for (const unavailable of [false, true]) {
      const jobId = unavailable ? 602 : 601;
      state().trackBatch(jobId);
      if (unavailable)
        vi.mocked(api.getBatchReport).mockRejectedValueOnce(new Error("read failed"));
      else vi.mocked(api.getBatchReport).mockResolvedValueOnce(null);
      await state().handleJobFinished({
        jobId,
        kind: "batch",
        docId: null,
        status: "done",
        error: null,
      });
      expect(state().batch?.error).toBeTruthy();
    }
  });

  it("does not restore a dismissed recipe while its report is loading", async () => {
    state().trackBatch(603);
    vi.mocked(api.getBatchReport).mockResolvedValueOnce(null);
    const old = state().handleJobFinished({
      jobId: 603,
      kind: "batch",
      docId: null,
      status: "done",
      error: null,
    });
    state().clearBatch();
    await old;
    expect(state().batch).toBeNull();
  });

  function progress(kind: string, jobId: number): JobProgress {
    return {
      kind,
      jobId,
      docId: null,
      processed: 10,
      total: 100,
      message: null,
      bytesWritten: null,
      part: null,
    };
  }

  it("routes SQL cancellation, batch progress and direct sample exports without a document id", async () => {
    useStore.setState({
      sqlWorkspace: { ...state().sqlWorkspace, running: true, exporting: true },
    });
    state().trackBatch(18);
    state().trackSample(19, [], "export");
    state().handleJobProgress(progress("batch", 18));
    state().handleJobProgress(progress("sample", 19));
    state().handleJobProgress(progress("sqlQuery", 20));
    state().handleJobProgress(progress("sqlExport", 21));
    expect(state().batch?.processed).toBe(10);
    expect(state().sample?.processed).toBe(10);
    expect(state().sqlWorkspace.runProcessed).toBe(10);
    await state().sqlCancelRun();
    expect(api.cancelJob).toHaveBeenCalledWith(20);
    state().closeSqlWorkspace();
    expect(api.cancelJob).toHaveBeenCalledWith(21);
  });

  it("routes import scans by job id while the document is still being created", () => {
    useStore.setState({
      jsonImport: {
        path: "/f.json",
        fileName: "f.json",
        options: defaultImportOptions(),
        scanJobId: 22,
        scanProcessed: 0,
        scanTotal: null,
        preview: null,
        scanError: null,
      },
      excelImport: {
        path: "/f.xlsx",
        fileName: "f.xlsx",
        workbook: null,
        inspectJobId: null,
        inspectError: null,
        options: null,
        preview: null,
        previewJobId: 23,
        previewProcessed: 0,
        previewTotal: null,
        previewError: null,
      },
    });
    state().handleJobProgress(progress("scan", 22));
    expect(state().jsonImport?.scanProcessed).toBe(10);
    expect(state().excelImport?.previewProcessed).toBe(0);
    state().handleJobProgress(progress("scan", 23));
    expect(state().excelImport?.previewProcessed).toBe(10);
  });
});

describe("import scans", () => {
  const options = buildImportOptions({ kind: "sheet", name: "Data" }, defaultImportUi());
  const workbook = { has1904Epoch: false, sheets: [], tables: [], namedRanges: [], warnings: [] };
  const finished = (jobId: number) =>
    state().handleJobFinished({
      kind: "scan",
      jobId,
      docId: null,
      status: "done",
      error: null,
    });

  it("cancels superseded JSON scans even when the path did not change", async () => {
    vi.mocked(api.jsonImportPreview).mockResolvedValue(41);
    const pending = state().openJsonImport("/a.json");
    useStore.setState({ jsonImport: { ...state().jsonImport!, scanJobId: 42 } });
    await finished(41);
    await pending;
    expect(api.cancelJob).toHaveBeenCalledWith(41);
    expect(state().jsonImport?.scanJobId).toBe(42);
  });

  it("does not install the first scan's result in a later JSON preview", async () => {
    vi.mocked(api.jsonImportPreview).mockResolvedValue(43);
    vi.mocked(api.getJsonImportPreview).mockImplementation(async () => {
      useStore.setState({ jsonImport: { ...state().jsonImport!, path: "/b.json", scanJobId: 44 } });
      return null;
    });
    const pending = state().openJsonImport("/a.json");
    await finished(43);
    await pending;
    expect(state().jsonImport?.scanJobId).toBe(44);
    expect(state().jsonImport?.scanError).toBeNull();
  });

  it("never shows a different workbook's sheets after a late inspection", async () => {
    vi.mocked(api.excelInspect).mockResolvedValue(45);
    vi.mocked(api.getExcelInspect).mockImplementation(async () => {
      useStore.setState({
        excelImport: { ...state().excelImport!, path: "/b.xlsx", inspectJobId: 46 },
      });
      return workbook;
    });
    const pending = state().openExcelImport("/a.xlsx");
    await finished(45);
    await pending;
    expect(state().excelImport?.workbook).toBeNull();
    expect(state().excelImport?.inspectJobId).toBe(46);
  });

  it.each(["resolve", "reject"])(
    "preserves newer Excel preview jobs when stale results %s",
    async (action) => {
      vi.mocked(api.excelInspect).mockResolvedValue(47);
      vi.mocked(api.getExcelInspect).mockResolvedValue(workbook);
      vi.mocked(api.excelImportPreview).mockResolvedValue(48);
      vi.mocked(api.getExcelImportPreview).mockImplementation(async () => {
        useStore.setState({ excelImport: { ...state().excelImport!, previewJobId: 49 } });
        if (action === "reject") throw new Error("old result");
        return null;
      });
      const opening = state().openExcelImport("/a.xlsx");
      await finished(47);
      await opening;
      expect(state().excelImport?.workbook).toEqual(workbook);
      const preview = state().runExcelPreview(options);
      await finished(48);
      await preview;
      expect(state().excelImport?.previewJobId).toBe(49);
      expect(state().excelImport?.previewError).toBeNull();
    },
  );

  it("reports missing results rather than silently showing no data", async () => {
    vi.mocked(api.jsonImportPreview).mockResolvedValue(50);
    vi.mocked(api.getJsonImportPreview).mockResolvedValue(null);
    vi.mocked(api.excelInspect).mockResolvedValue(51);
    vi.mocked(api.getExcelInspect).mockResolvedValue(null);
    const json = state().openJsonImport("/a.json");
    const excel = state().openExcelImport("/a.xlsx");
    await finished(50);
    await finished(51);
    await Promise.all([json, excel]);
    expect(state().jsonImport?.scanError).toMatch(/preview/i);
    expect(state().excelImport?.inspectError).toMatch(/workbook/i);
  });

  it("keeps completed previews and their options when jobs finish before startup returns", async () => {
    vi.mocked(api.jsonImportPreview).mockResolvedValue(52);
    vi.mocked(api.getJsonImportPreview).mockResolvedValue({
      shape: "objectArray",
      needsPointer: false,
      candidates: [],
      columns: [],
      nestedObjectPaths: [],
      arrayFields: [],
      recordCount: 3,
      projectedRows: 3,
      projectedColumns: 0,
      maxRecordDims: 0,
      sampleRows: [],
      exploded: false,
      warnings: [],
    });
    vi.mocked(api.excelInspect).mockResolvedValue(53);
    vi.mocked(api.getExcelInspect).mockResolvedValue(workbook);
    vi.mocked(api.excelImportPreview).mockResolvedValue(54);
    vi.mocked(api.getExcelImportPreview).mockResolvedValue({
      has1904Epoch: false,
      source: "Data",
      hasHeaderRow: true,
      columns: [],
      rowCount: 2,
      columnCount: 0,
      sampleRows: [],
      formulasWithoutCachedResults: 0,
      warnings: [],
    });
    await Promise.all([finished(52), finished(53), finished(54)]);
    await state().openJsonImport("/a.json");
    await state().openExcelImport("/a.xlsx");
    await state().runExcelPreview(options);
    expect(state().jsonImport).toMatchObject({
      scanJobId: null,
      options: defaultImportOptions(),
      preview: { recordCount: 3 },
    });
    expect(state().excelImport).toMatchObject({
      previewJobId: null,
      options,
      preview: { source: "Data" },
    });
  });
});

describe("database writes", () => {
  beforeEach(() => {
    useStore.setState({
      dbExport: {
        docId: 1,
        docName: doc.fileName,
        form: {
          path: "/f.sqlite",
          table: "customers",
          mode: "append",
          conflictPolicy: "abort",
          confirmReplace: false,
          overrides: {},
        },
        preview: {
          revision: 1,
          tableExists: true,
          targetRows: 10,
          columns: [],
          blocking: [],
          failures: [],
          failureCount: 0,
          rowsScanned: 2,
          scanComplete: true,
        },
        previewLoading: false,
        previewError: null,
        jobId: null,
        processed: 0,
        total: null,
        result: null,
        error: null,
      },
    });
    vi.mocked(api.startDbExport).mockResolvedValue(24);
  });

  it("starts only one append while the native job id is pending", async () => {
    const first = state().runDbExport();
    const second = state().runDbExport();
    await Promise.all([first, second]);
    expect(api.startDbExport).toHaveBeenCalledOnce();
    expect(state().dbExport?.jobId).toBe(24);
  });

  it("cancels a delayed start after the database dialog closes", async () => {
    const pending = state().runDbExport();
    state().closeDbExport();
    await pending;
    expect(api.cancelJob).toHaveBeenCalledWith(24);
    expect(state().dbExport).toBeNull();
  });

  it("allows retry after a start failure without losing the preview", async () => {
    vi.mocked(api.startDbExport).mockRejectedValueOnce("access denied");
    await state().runDbExport();
    expect(state().dbExport?.error).toMatch(/access denied/);
    await state().runDbExport();
    expect(api.startDbExport).toHaveBeenCalledTimes(2);
    expect(state().dbExport?.jobId).toBe(24);
  });

  it("requires explicit replacement approval even for direct calls", async () => {
    const st = state().dbExport!;
    useStore.setState({ dbExport: { ...st, form: { ...st.form, mode: "replace" } } });
    await state().runDbExport();
    expect(api.startDbExport).not.toHaveBeenCalled();
  });

  it("locks the form during writes and discards late reports after reopening", async () => {
    const st = state().dbExport!;
    vi.mocked(api.dbExportReport).mockResolvedValue({
      table: "customers",
      mode: "append",
      rowsWritten: 2,
      rowsSkipped: 0,
    });
    const pending = state().runDbExport();
    state().patchDbExportForm({ table: "another" });
    await pending;
    expect(state().dbExport?.form.table).toBe("customers");
    const report = state().handleJobFinished({
      kind: "dbExport",
      jobId: 24,
      docId: 1,
      status: "done",
      error: null,
    });
    state().closeDbExport();
    useStore.setState({ dbExport: { ...st, jobId: 25 } });
    await report;
    expect(state().dbExport?.result).toBeNull();
    expect(state().dbExport?.jobId).toBe(25);
  });

  it("warns after a successful write without a report and prevents silent retries", async () => {
    vi.mocked(api.dbExportReport).mockRejectedValue("report unavailable");
    await state().runDbExport();
    await state().handleJobFinished({
      kind: "dbExport",
      jobId: 24,
      docId: 1,
      status: "done",
      error: null,
    });
    expect(state().dbExport?.error).toMatch(/completed/i);
    await state().runDbExport();
    expect(api.startDbExport).toHaveBeenCalledOnce();
  });
});

describe("SQL result pagination", () => {
  it.each(["success", "failure"])("ignores a superseded page %s", async (outcome) => {
    const result = {
      resultId: 1,
      columns: ["n"],
      rows: [["1"]],
      rowCount: 2,
      byteCount: 2,
      elapsedMs: 1,
      truncated: false,
    };
    useStore.setState({ sqlWorkspace: { ...state().sqlWorkspace, result } });
    const page = { start: 1, rows: [["2"]], total: 2, truncated: false };
    const rows = vi.mocked(api.sqlResultRows);
    if (outcome === "success") rows.mockResolvedValueOnce(page);
    else rows.mockRejectedValueOnce("result expired");
    rows.mockResolvedValueOnce({ ...page, rows: [["new"]] });
    vi.mocked(api.sqlRun).mockResolvedValue({ ...result, resultId: 2 });
    vi.mocked(api.sqlHistory).mockResolvedValue([]);

    const pending = state().sqlLoadMore();
    expect(state().sqlWorkspace.loadingMore).toBe(true);
    await Promise.all([pending, state().sqlRun()]);
    expect(state().sqlWorkspace).toMatchObject({ loadingMore: false, extraRows: [], error: null });
    await state().sqlLoadMore();
    expect(state().sqlWorkspace.extraRows).toEqual([["new"]]);
  });
});

describe("saved SQL queries", () => {
  const project: ProjectMeta = {
    path: "/project.ceesveeproj",
    name: "project",
    dirty: false,
    revision: 1,
    formatVersion: "1",
    appVersion: "0.5.0",
  };

  beforeEach(() => {
    useStore.setState({ project });
    vi.mocked(api.projectGet).mockResolvedValue({ meta: project, sections: {} });
    vi.mocked(api.projectSetSection).mockResolvedValue({ ...project, dirty: true, revision: 2 });
  });

  it("marks a saved query dirty on WebKit without randomUUID", async () => {
    vi.stubGlobal("crypto", {});
    state().sqlSetText("SELECT 1");
    await state().sqlSaveCurrent("One");
    expect(state().isProjectDirty()).toBe(true);
    expect(state().sqlWorkspace.saved[0]).toMatchObject({
      name: "One",
      sql: "SELECT 1",
      id: expect.any(String),
    });
  });

  it("loads project queries after Rust omits empty parameters, sources and SQL", async () => {
    vi.mocked(api.sqlListFiles).mockResolvedValue([]);
    vi.mocked(api.sqlHistory).mockResolvedValue([]);
    vi.mocked(api.sqlSchema).mockResolvedValue({
      documents: [],
      files: [],
      database: [],
      databaseTruncated: false,
    });
    vi.mocked(api.projectGet).mockResolvedValue({
      meta: project,
      sections: {
        queries: [
          { id: "q", name: "One", sql: "SELECT 1" },
          { id: "draft", name: "Draft" },
        ],
      },
    });
    await state().openSqlWorkspace();
    const [one, draft] = state().sqlWorkspace.saved;
    state().sqlLoadSavedQuery(one);
    expect(state().sqlWorkspace).toMatchObject({ sql: "SELECT 1", params: [] });
    state().sqlLoadSavedQuery(draft);
    expect(state().sqlWorkspace).toMatchObject({ sql: "", params: [] });
    expect(api.projectSetSection).not.toHaveBeenCalled();
  });

  it.each(["", "shared"])("refuses an ambiguous saved query ID (%s)", async (id) => {
    const queries = ["One", "Two"].map((name) => ({ id, name, sql: "SELECT 1" }));
    vi.mocked(api.projectGet).mockResolvedValue({ meta: project, sections: { queries } });
    await state().sqlDeleteSaved(id);
    expect(api.projectSetSection).not.toHaveBeenCalled();
    expect(state().sqlWorkspace.error).toMatch(/unique/i);
  });

  it("prompts before discarding a query deletion", async () => {
    const saved = [{ id: "q", name: "One", sql: "SELECT 1", params: [], sources: [] }];
    useStore.setState({ sqlWorkspace: { ...state().sqlWorkspace, saved } });
    vi.mocked(api.projectGet).mockResolvedValue({ meta: project, sections: { queries: saved } });
    await state().sqlDeleteSaved("q");
    expect(api.projectSetSection).toHaveBeenCalledWith("queries", []);
    expect(state().isProjectDirty()).toBe(true);
  });

  it("retains existing saved definitions when the editor list is empty", async () => {
    const saved = { id: "q", name: "One", sql: "SELECT 1", futureOption: "keep" };
    vi.mocked(api.projectGet).mockResolvedValue({ meta: project, sections: { queries: [saved] } });
    state().sqlSetText("SELECT 2");
    await state().sqlSaveCurrent("Two");
    expect(api.projectSetSection).toHaveBeenCalledWith("queries", [
      expect.objectContaining(saved),
      expect.objectContaining({ name: "Two" }),
    ]);
    state().sqlLoadSavedQuery(state().sqlWorkspace.saved[0]);
    expect(state().sqlWorkspace).toMatchObject({ sql: "SELECT 1", params: [] });
  });

  it("refuses to replace the queries section after a failed project read", async () => {
    vi.mocked(api.projectGet).mockRejectedValue("read failed");
    await state().sqlSaveCurrent("Two");
    await state().sqlDeleteSaved("q");
    expect(state().sqlWorkspace.error).toMatch(/read failed/);
    expect(api.projectSetSection).not.toHaveBeenCalled();
  });
});

describe("privacy and record settings", () => {
  it.each(["setRecoveryEnabled", "setAutoSaveRecordOnNavigate"] as const)(
    "only reflects a persisted %s change",
    async (method) => {
      const original = {
        version: 1,
        profiles: [],
        recoveryEnabled: true,
        autoSaveRecordOnNavigate: true,
      };
      useStore.setState({ settings: original });
      vi.mocked(api.setSettings)
        .mockRejectedValueOnce("permission denied")
        .mockResolvedValue(undefined);
      await state()[method](false);
      expect(state().settings).toEqual(original);
      expect(state().error).toMatch(/permission denied/);
      await state()[method](false);
      expect(state().settings).toMatchObject(
        method === "setRecoveryEnabled"
          ? { recoveryEnabled: false }
          : { autoSaveRecordOnNavigate: false },
      );
    },
  );
});
