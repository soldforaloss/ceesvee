// @vitest-environment jsdom
import { open, save } from "@tauri-apps/plugin-dialog";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FormView } from "../components/FormView";
import { defaultColumnarOpenOptions } from "../lib/columnar";
import { buildImportOptions, defaultImportUi } from "../lib/excel";
import { defaultImportOptions } from "../lib/jsonImport";
import { profileFromDocument } from "../lib/profiles";
import { setCaseSensitivePaths } from "../lib/project";
import * as api from "../lib/tauri";
import { snapshotView } from "../lib/views";
import type { DocumentMeta, ExportOptions, ProjectOpenPlan, ReparsePreview } from "../types";
import { useStore } from "./useStore";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn(), ask: vi.fn() }));
vi.mock("../lib/tauri", () => ({
  annotationsView: vi.fn(),
  applyReparse: vi.fn(),
  cancelJob: vi.fn(),
  closeDocument: vi.fn(),
  columnarInspect: vi.fn(),
  columnarOpenIndexed: vi.fn(),
  columnarOpenEditable: vi.fn(),
  dbClose: vi.fn(),
  dbOpen: vi.fn(),
  excelInspect: vi.fn(),
  excelImportApply: vi.fn(),
  fetchRecord: vi.fn(),
  find: vi.fn().mockResolvedValue([]),
  getMeta: vi.fn(),
  highlightSetRules: vi.fn(),
  jsonImportPreview: vi.fn(),
  jsonImportApply: vi.fn(),
  openFile: vi.fn(),
  pendingArchiveEstimate: vi.fn(),
  previewReparse: vi.fn(),
  probeOpen: vi.fn(),
  projectGet: vi.fn(),
  replaceAll: vi.fn(),
  saveRecordDraft: vi.fn(),
  startArchiveExtract: vi.fn(),
  startDbImportTable: vi.fn(),
  startDbOpenTable: vi.fn(),
  startExport: vi.fn(),
  startOpenIndexed: vi.fn(),
  startSave: vi.fn(),
  validateRecordDraft: vi.fn(),
}));

const doc: DocumentMeta = {
  id: 1,
  path: "/a.csv",
  fileName: "a.csv",
  rowCount: 2,
  totalRowCount: 2,
  filtered: false,
  colCount: 1,
  headers: ["Name"],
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
const other = { ...doc, id: 2, path: "/b.csv", fileName: "b.csv" };
const state = useStore.getState;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const estimate = {
  fileSize: 100,
  estimatedRows: 2,
  estimatedMemory: 100,
  needsDecision: true,
  encoding: "UTF-8",
};

beforeEach(() => {
  setCaseSensitivePaths(true);
  useStore.setState({
    tabs: [doc, other],
    activeId: 1,
    hydrateAnnotationsFromSidecar: vi.fn(),
    loadAnnotations: vi.fn(),
  });
  vi.mocked(api.probeOpen).mockResolvedValue(estimate);
  vi.mocked(api.openFile).mockImplementation(async (path) => ({ ...doc, id: 3, path }));
});

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
  vi.resetAllMocks();
  setCaseSensitivePaths(false);
});

describe("working with multiple files", () => {
  const pick = vi.mocked(open<{ multiple: true }>);

  it("finishes restoring a file's saved view before moving on to the next file", async () => {
    const profile = profileFromDocument("saved", doc);
    const view = snapshotView({
      name: "Wrapped",
      meta: doc,
      filter: null,
      viewSortKeys: [],
      layout: null,
      columnWidths: { 0: 270 },
      wrapText: true,
    });
    useStore.setState({
      tabs: [],
      activeId: null,
      settings: { version: 1, profiles: [{ ...profile, lastViewId: view.id, namedViews: [view] }] },
      loadHighlightCounts: vi.fn(),
    });
    vi.mocked(api.probeOpen).mockResolvedValue({ ...estimate, needsDecision: false });
    vi.mocked(api.openFile).mockResolvedValueOnce(doc).mockResolvedValueOnce(other);
    vi.mocked(api.highlightSetRules).mockImplementationOnce(async () => {
      await flush();
    });
    pick.mockResolvedValue([doc.path!, other.path!]);
    await state().openDialog();
    await flush();
    expect(state().activeId).toBe(2);
    expect(state().wrapText).toBe(false);
    state().setActive(1);
    expect(state().activeViewId).toBe(view.id);
    expect(state().wrapText).toBe(true);
    expect(state().columnWidths).toEqual({ 0: 270 });
  });

  it.each(["replaceCurrent", "replaceAllMatches"] as const)(
    "includes a pending %s in Save All",
    async (action) => {
      useStore.setState({
        find: {
          ...state().find,
          open: true,
          query: "x",
          replacement: "y",
          matches: [{ row: 0, col: 0 }],
          resultFor: { revision: 1, layout: null, rect: null },
        },
      });
      const jobId = action === "replaceCurrent" ? 9931 : 9932;
      vi.mocked(api.replaceAll).mockImplementationOnce(async () => {
        await flush();
        return { replaced: 1, meta: { ...doc, dirty: true, revision: 2 } };
      });
      vi.mocked(api.startSave).mockResolvedValueOnce(jobId);
      vi.mocked(api.getMeta).mockResolvedValueOnce({ ...doc, revision: 2 });
      const replacing = state()[action]();
      const saving = state().saveAllTabs();
      await replacing;
      await state().handleJobFinished({
        jobId,
        docId: 1,
        kind: "save",
        status: "done",
        error: null,
      });
      expect(await saving).toBe(true);
      expect(api.startSave).toHaveBeenCalledWith(1, "/a.csv", expect.anything(), 2);
      expect(state().tabs[0].dirty).toBe(false);
    },
  );

  it("stops a batch before writing any other tab when a pending replacement is rejected", async () => {
    useStore.setState({
      tabs: [doc, { ...other, dirty: true }],
      find: { ...state().find, open: true, query: "x", replacement: "y" },
    });
    vi.mocked(api.replaceAll).mockRejectedValueOnce("schema rejected edit");
    vi.mocked(api.startSave).mockRejectedValueOnce("unexpected write");
    const replacing = state().replaceAllMatches();
    const saving = state().saveAllTabs();
    await replacing;
    expect(await saving).toBe(false);
    expect(state().error).toContain("schema rejected edit");
    expect(api.startSave).not.toHaveBeenCalled();
  });

  it("keeps picker order across decisions and skips repeated paths without folding Linux case", async () => {
    pick.mockResolvedValue(["/first.csv", "/first.csv", "/First.csv", "/last.tsv"]);
    await state().openDialog();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
    for (const path of ["/first.csv", "/First.csv", "/last.tsv"]) {
      expect(state().openDecision?.path).toBe(path);
      state().dismissOpenDecision();
      await flush();
    }
    expect(state().openDecision).toBeNull();
    expect(api.openFile).not.toHaveBeenCalled();
  });

  it("deduplicates Windows paths and continues after a failed open without losing the error", async () => {
    setCaseSensitivePaths(false);
    pick.mockResolvedValue(["C:/Bad.csv", "C:/bad.csv", "C:/works.csv"]);
    vi.mocked(api.probeOpen)
      .mockRejectedValueOnce("access denied")
      .mockResolvedValue({ ...estimate, needsDecision: false });
    await state().openDialog();
    expect(vi.mocked(api.probeOpen).mock.calls.map(([path]) => path)).toEqual([
      "C:/Bad.csv",
      "C:/works.csv",
    ]);
    expect(state().activeId).toBe(3);
    expect(state().error).toBe("access denied");
  });

  it("treats cancellation as a no-op and reports picker failures", async () => {
    pick.mockResolvedValueOnce(null).mockRejectedValueOnce("dialog unavailable");
    await state().openDialog();
    expect(state().error).toBeNull();
    await state().openDialog();
    expect(state().error).toBe("dialog unavailable");
    expect(api.probeOpen).not.toHaveBeenCalled();
  });

  it("reopens real files in reverse close order and skips files opened another way", async () => {
    vi.mocked(api.probeOpen).mockResolvedValue({ ...estimate, needsDecision: false });
    await state().closeTab(1);
    await state().closeTab(2);
    expect(state().closedPaths).toEqual(["/b.csv", "/a.csv"]);
    await state().openPath("/a.csv");
    expect(state().closedPaths).toEqual(["/b.csv"]);
    await state().reopenClosed();
    expect(api.openFile).toHaveBeenLastCalledWith("/b.csv");
    expect(state().closedPaths).toEqual([]);
    expect(state().recent).toEqual(["/b.csv", "/a.csv"]);
  });

  it("retains a closed path through a failed probe, a repeated shortcut and a cancelled chooser", async () => {
    await state().closeTab(1);
    vi.mocked(api.probeOpen).mockRejectedValueOnce("file unavailable");
    await Promise.all([state().reopenClosed(), state().reopenClosed()]);
    expect(api.probeOpen).toHaveBeenCalledOnce();
    expect(state().closedPaths).toEqual(["/a.csv"]);
    await state().reopenClosed();
    expect(state().openDecision?.path).toBe("/a.csv");
    state().dismissOpenDecision();
    await flush();
    expect(state().closedPaths).toEqual(["/a.csv"]);
    vi.mocked(api.probeOpen).mockResolvedValueOnce({ ...estimate, needsDecision: false });
    await state().reopenClosed();
    expect(state().closedPaths).toEqual([]);
  });

  it("keeps failed closes and untitled tabs out of history and can clear it without touching files", async () => {
    useStore.setState({ tabs: [doc, { ...other, path: null }], recent: [doc.path!] });
    vi.mocked(api.closeDocument).mockRejectedValueOnce("busy");
    await state().closeTab(1);
    await state().closeTab(2);
    expect(state().closedPaths).toEqual([]);
    await state().closeTab(1);
    localStorage.setItem("ceesvee-recent", JSON.stringify([doc.path]));
    state().clearRecent();
    expect(state().recent).toEqual([]);
    expect(state().closedPaths).toEqual([]);
    expect(localStorage.getItem("ceesvee-recent")).toBeNull();
    expect(api.openFile).not.toHaveBeenCalled();
  });

  it("saves only dirty tabs, in sequence, without changing the active tab or saving the project", async () => {
    const projectSave = vi.fn();
    useStore.setState({
      tabs: [{ ...doc, dirty: true }, other, { ...doc, id: 3, path: null, dirty: true }],
      activeId: 2,
      projectSave,
    });
    vi.mocked(save).mockResolvedValueOnce("/chosen.csv");
    vi.mocked(api.startSave).mockResolvedValueOnce(9911).mockResolvedValueOnce(9912);
    vi.mocked(api.getMeta)
      .mockResolvedValueOnce(doc)
      .mockResolvedValueOnce({ ...doc, id: 3, path: "/chosen.csv" });
    const saving = state().saveAllTabs();
    await flush();
    expect(state().saving).toBe("all");
    expect(await state().saveAllTabs()).toBe(false);
    await state().saveActive(false);
    expect(api.startSave).toHaveBeenCalledOnce();
    await state().handleJobFinished({
      jobId: 9911,
      docId: 1,
      kind: "save",
      status: "done",
      error: null,
    });
    await flush();
    expect(vi.mocked(api.startSave).mock.calls.map(([id, path]) => [id, path])).toEqual([
      [1, "/a.csv"],
      [3, "/chosen.csv"],
    ]);
    await state().handleJobFinished({
      jobId: 9912,
      docId: 3,
      kind: "save",
      status: "done",
      error: null,
    });
    expect(await saving).toBe(true);
    expect(state().saving).toBeNull();
    expect(state().tabs.every((t) => !t.dirty)).toBe(true);
    expect(state().activeId).toBe(2);
    expect(projectSave).not.toHaveBeenCalled();
  });

  it("leaves a later tab unsaved when it changes during the first save", async () => {
    const newer = { ...other, dirty: true, revision: 2 };
    useStore.setState({
      tabs: [
        { ...doc, dirty: true },
        { ...other, dirty: true },
      ],
    });
    vi.mocked(api.startSave).mockResolvedValueOnce(9913);
    vi.mocked(api.getMeta).mockResolvedValueOnce(doc);
    const saving = state().saveAllTabs();
    await flush();
    useStore.setState({ tabs: [state().tabs[0], newer] });
    await state().handleJobFinished({
      jobId: 9913,
      docId: 1,
      kind: "save",
      status: "done",
      error: null,
    });
    expect(await saving).toBe(false);
    expect(api.startSave).toHaveBeenCalledOnce();
    expect(state().error).toContain("b.csv");
    expect(state().tabs).toEqual([doc, newer]);
    expect(state().saving).toBeNull();
  });

  it("stops on a cancelled Save As and leaves later documents untouched", async () => {
    useStore.setState({
      tabs: [
        { ...doc, path: null, dirty: true },
        { ...other, dirty: true },
      ],
    });
    vi.mocked(save).mockResolvedValueOnce(null);
    expect(await state().saveAllTabs()).toBe(false);
    expect(state().saving).toBeNull();
    expect(state().error).toContain("a.csv");
    expect(state().tabs.every((t) => t.dirty)).toBe(true);
    expect(api.startSave).not.toHaveBeenCalled();
  });

  it("waits for pending edits, preserves validation failures and never saves stale contents", async () => {
    vi.mocked(api.saveRecordDraft).mockRejectedValueOnce("invalid amount");
    state().setRecordDraftField(0, "invalid");
    expect(await state().saveAllTabs()).toBe(false);
    expect(state().error).toContain("invalid amount");
    expect(state().record.draft).toEqual({ 0: "invalid" });
    const pending = state().trackEdit(1, Promise.reject(new Error("rejected")));
    const saving = state().saveAllTabs();
    await expect(pending).rejects.toThrow("rejected");
    expect(await saving).toBe(false);
    expect(api.saveRecordDraft).toHaveBeenCalledOnce();
    expect(api.startSave).not.toHaveBeenCalled();
  });
});

describe("record draft saves", () => {
  const edits = [{ col: 0, value: "source" }];

  it.each(["saved", "stale"])(
    "clears only the originating draft after a %s result in another tab",
    async (result) => {
      if (result === "stale") vi.mocked(api.saveRecordDraft).mockRejectedValue("stale revision");
      else vi.mocked(api.saveRecordDraft).mockResolvedValue({ ...doc, revision: 2 });
      state().setRecordDraftField(0, "source");
      const pending = state().saveRecordDraft(0, edits, 1);
      state().setActive(2);
      state().setRecordDraftField(0, "destination");
      expect(await pending).toBe(result);
      expect(state().record.draft).toEqual({ 0: "destination" });
      state().setActive(1);
      expect(state().record.draft).toEqual({});
      expect(state().record.draftRevision).toBeNull();
    },
  );

  it("leaves a newer draft intact when the previous write completes", async () => {
    vi.mocked(api.saveRecordDraft).mockResolvedValue({ ...doc, revision: 2 });
    state().setRecordDraftField(0, "source");
    const pending = state().saveRecordDraft(0, edits, 1);
    state().setRecordRow(1);
    state().setRecordDraftField(0, "new");
    await pending;
    expect(state().record.draft).toEqual({ 0: "new" });
  });

  const renderForm = async (mode: string) => {
    vi.mocked(api.fetchRecord).mockImplementation(async (id, row) => {
      const revision = state().tabs.find((tab) => tab.id === id)!.revision;
      const raw = revision === 1 ? String(id) : "source";
      return {
        displayRow: row,
        absRow: row,
        visibleLen: 2,
        readOnly: false,
        revision,
        schemaRevision: 0,
        dictionaryRevision: 0,
        fields: [
          {
            col: 0,
            columnId: "c0",
            header: "Name",
            raw,
            display: raw,
            class: "valid",
            valid: true,
          },
        ],
      };
    });
    vi.mocked(api.validateRecordDraft).mockResolvedValue({
      fields: [],
      strictBlocks: false,
      advisoryWarnings: 0,
      revision: 1,
    });
    useStore.setState({
      settings: { version: 1, profiles: [], autoSaveRecordOnNavigate: mode === "auto" },
      recordFormOpen: true,
    });
    state().setRecordDraftField(0, "source");
    render(createElement(FormView));
    await screen.findByDisplayValue("source");
  };

  it("clears the draft marker as soon as the last edit is typed back to its original value", async () => {
    await renderForm("manual");
    fireEvent.change(screen.getByDisplayValue("source"), { target: { value: "1" } });
    expect(state().record.draftRevision).toBeNull();
    expect(state().record.draft).toEqual({});
  });

  it("keeps a return to the previous value while a draft save is in flight", async () => {
    vi.mocked(api.saveRecordDraft).mockResolvedValue({ ...doc, revision: 2 });
    await renderForm("manual");
    fireEvent.click(screen.getByText("Save draft"));
    fireEvent.change(screen.getByDisplayValue("source"), { target: { value: "1" } });
    await act(async () => {});
    expect(state().record.draft).toEqual({ 0: "1" });
    expect(state().record.draftRevision).toBe(2);
  });

  it.each(["auto", "prompt", "discard"])(
    "does not navigate another tab after a pending %s decision",
    async (mode) => {
      vi.mocked(api.saveRecordDraft).mockResolvedValue({ ...doc, revision: 2 });
      await renderForm(mode);
      fireEvent.click(screen.getByTitle("Next record"));
      if (mode === "prompt") fireEvent.click(screen.getByText("Save & continue"));
      await act(async () => {
        state().setActive(2);
        state().setRecordDraftField(0, "destination");
      });
      expect(state().record.row).toBe(0);
      expect(state().record.draft).toEqual({ 0: "destination" });
      expect(screen.queryByText("Discard & continue")).toBeNull();
    },
  );

  it.each(["manual", "auto", "prompt", "tab switch"])(
    "keeps edits typed during a pending save (%s) on the same record",
    async (mode) => {
      let finish!: (meta: DocumentMeta) => void;
      vi.mocked(api.saveRecordDraft)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValue({ ...doc, revision: 3 });
      await renderForm(mode);
      if (mode === "manual" || mode === "tab switch")
        fireEvent.click(screen.getByText("Save draft"));
      else fireEvent.click(screen.getByTitle("Next record"));
      if (mode === "prompt") fireEvent.click(screen.getByText("Save & continue"));
      expect(api.saveRecordDraft).toHaveBeenCalledWith(1, 0, edits, 1);
      fireEvent.change(screen.getByDisplayValue("source"), { target: { value: "edited again" } });
      if (mode === "tab switch") await act(async () => state().setActive(2));
      await act(async () => finish({ ...doc, revision: 2 }));
      if (mode === "tab switch") await act(async () => state().setActive(1));
      expect(state().record.row).toBe(0);
      expect(state().record.draft).toEqual({ 0: "edited again" });
      expect(state().record.draftRevision).toBe(2);
      expect(screen.getByDisplayValue("edited again")).toBeTruthy();
      expect(screen.queryByText(/draft was discarded/)).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByText("Save draft"));
      });
      expect(api.saveRecordDraft).toHaveBeenLastCalledWith(
        1,
        0,
        [{ col: 0, value: "edited again" }],
        2,
      );
      expect(state().record.draft).toEqual({});
    },
  );

  it.each(["auto", "prompt"])(
    "still moves to the next record after %s when the draft did not change",
    async (mode) => {
      vi.mocked(api.saveRecordDraft).mockResolvedValue({ ...doc, revision: 2 });
      await renderForm(mode);
      await act(async () => {
        fireEvent.click(screen.getByTitle("Next record"));
      });
      if (mode === "prompt") {
        await act(async () => {
          fireEvent.click(screen.getByText("Save & continue"));
        });
      }
      expect(api.saveRecordDraft).toHaveBeenCalledOnce();
      expect(state().record.row).toBe(1);
      expect(state().record.draft).toEqual({});
    },
  );

  it("still rejects a draft after an unrelated revision change", async () => {
    await renderForm("manual");
    fireEvent.change(screen.getByDisplayValue("source"), { target: { value: "edited again" } });
    await act(async () => useStore.setState({ tabs: [{ ...doc, revision: 3 }, other] }));
    expect(state().record.draft).toEqual({});
    expect(screen.getByText(/draft was discarded/)).toBeTruthy();
  });

  it("hides old fields while a sort remaps the current display row", async () => {
    await renderForm("manual");
    vi.mocked(api.fetchRecord).mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      state().clearRecordDraft();
      useStore.setState({ tabs: [{ ...doc, revision: 2, viewSorted: true }, other] });
    });
    expect(screen.queryByDisplayValue("1")).toBeNull();
    expect(screen.getByText("Loading record…")).toBeTruthy();
    expect(screen.getByTitle("Next record").hasAttribute("disabled")).toBe(true);
  });

  it("cannot leave a draft behind while switching back to a tab still loading its fields", async () => {
    await renderForm("manual");
    await act(async () => {
      state().clearRecordDraft();
      state().setRecordDraftField(1, "unsaved");
      state().setActive(2);
    });
    vi.mocked(api.fetchRecord).mockImplementationOnce(() => new Promise(() => {}));
    act(() => state().setActive(1));
    fireEvent.click(screen.getByTitle("Next record"));
    expect(state().record.draft).toEqual({ 1: "unsaved" });
    expect(state().record.row).toBe(0);
  });

  it("does not submit newer edits against the previous save's revision while the refresh is pending", async () => {
    vi.mocked(api.saveRecordDraft)
      .mockResolvedValueOnce({ ...doc, revision: 2 })
      .mockRejectedValueOnce("stale revision");
    await renderForm("manual");
    const fetch = vi.mocked(api.fetchRecord).getMockImplementation()!;
    let resume!: () => void;
    vi.mocked(api.fetchRecord).mockImplementationOnce(async (id, row) => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return fetch(id, row);
    });
    const save = screen.getByText("Save draft");
    fireEvent.click(save);
    fireEvent.change(screen.getByDisplayValue("source"), { target: { value: "edited again" } });
    await act(async () => {});
    await act(async () => {
      fireEvent.click(save);
    });
    await act(async () => resume());
    expect(api.saveRecordDraft).toHaveBeenCalledOnce();
    expect(state().record.draft).toEqual({ 0: "edited again" });
  });

  it("does not send a second save or navigate while the first write is pending", async () => {
    let finish!: (meta: DocumentMeta) => void;
    vi.mocked(api.saveRecordDraft)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockRejectedValue("stale revision");
    await renderForm("auto");
    const save = screen.getByText("Save draft");
    fireEvent.click(save);
    fireEvent.change(screen.getByDisplayValue("source"), { target: { value: "edited again" } });
    fireEvent.click(save);
    fireEvent.click(screen.getByTitle("Next record"));
    await act(async () => finish({ ...doc, revision: 2 }));
    expect(api.saveRecordDraft).toHaveBeenCalledOnce();
    expect(state().record.draft).toEqual({ 0: "edited again" });
  });
});

describe("previewed reopen", () => {
  const preview: ReparsePreview = {
    ...doc,
    records: [["old"]],
    expectedRevision: 1,
    hadDecodeErrors: false,
    raggedTotal: 0,
    modalFieldCount: 1,
    raggedSamples: [],
    differences: [],
  };
  beforeEach(() => {
    useStore.setState({
      reopen: { open: true, options: { delimiter: "|" }, preview, loading: false, error: null },
    });
    vi.mocked(api.applyReparse).mockResolvedValue(doc);
  });

  it("keeps the draft and cancels a reopen when strict validation fails", async () => {
    state().setRecordDraftField(0, "invalid");
    vi.mocked(api.saveRecordDraft).mockRejectedValue("rejected draft");
    await state().confirmReopen(false);
    expect(api.applyReparse).not.toHaveBeenCalled();
    expect(state().record.draft).toEqual({ 0: "invalid" });
    expect(state().error).toContain("rejected draft");
  });

  it("does not use an old preview after a failed post-save refresh", async () => {
    useStore.setState({ tabs: [{ ...doc, dirty: true }] });
    vi.mocked(api.startSave).mockResolvedValue(312);
    vi.mocked(api.getMeta).mockResolvedValue(doc);
    vi.mocked(api.previewReparse).mockRejectedValue("file unavailable");
    await state().handleJobFinished({
      jobId: 312,
      docId: 1,
      kind: "save",
      status: "done",
      error: null,
    });
    await state().confirmReopen(false);
    expect(api.applyReparse).not.toHaveBeenCalled();
    expect(state().reopen).toMatchObject({
      preview: null,
      loading: false,
      error: "file unavailable",
    });
  });

  it("prevents out-of-order responses for the same reopen options", async () => {
    const fresh = { ...preview, records: [["fresh"]] };
    vi.mocked(api.previewReparse)
      .mockImplementationOnce(async () => {
        await flush();
        return preview;
      })
      .mockResolvedValueOnce(fresh);
    const first = state().refreshReopenPreview();
    const second = state().refreshReopenPreview();
    expect(state().reopen.preview).toBeNull();
    await Promise.all([first, second]);
    expect(state().reopen.preview).toEqual(fresh);
  });

  it("keeps another tab's reopen dialog after an earlier confirm finishes", async () => {
    const applying = state().confirmReopen(true);
    state().setActive(2);
    vi.mocked(api.previewReparse).mockResolvedValue(preview);
    state().openReopenDialog({ delimiter: "\t" });
    await applying;
    expect(state().reopen).toMatchObject({ open: true, options: { delimiter: "\t" } });
    expect(state().activeId).toBe(2);
  });
});

describe("scoped exports", () => {
  const options: ExportOptions = {
    delimiter: ";",
    encoding: "UTF-8",
    quoteStyle: "minimal",
    lineEnding: "lf",
    bom: false,
    includeHeaders: true,
  };
  const run = () => state().exportScoped(options, { type: "all" }, { type: "none" }, false);

  it("uses the original revision and stores export options on the originating tab", async () => {
    vi.mocked(save).mockResolvedValue("copy.csv");
    vi.mocked(api.startExport).mockRejectedValue("stale revision");
    const operation = run();
    useStore.setState({ tabs: [{ ...doc, revision: 3 }, other] });
    state().setActive(2);
    await operation;
    expect(api.startExport).toHaveBeenCalledWith(
      1,
      "copy.csv",
      options,
      { type: "all" },
      { type: "none" },
      false,
      1,
    );
    expect(state().lastExportOptions).toBeUndefined();
    state().setActive(1);
    expect(state().lastExportOptions).toEqual(options);
  });

  it("surfaces file chooser failures without starting an export", async () => {
    vi.mocked(save).mockRejectedValue(new Error("file chooser failed"));
    await run();
    expect(state().error).toContain("file chooser failed");
    expect(api.startExport).not.toHaveBeenCalled();
  });
});

describe("queued opens", () => {
  const jobsDone = async (jobId: number, kind: string, error: string | null = null) => {
    await state().handleJobFinished({
      jobId,
      kind,
      docId: null,
      status: error ? "failed" : "done",
      error,
    });
    state().advanceProjectOpen();
    await flush();
  };

  beforeEach(() => {
    useStore.setState({ tabs: [], activeId: null });
  });

  it("serializes simultaneous opens of the same path into one tab", async () => {
    vi.mocked(api.probeOpen).mockResolvedValue({ ...estimate, needsDecision: false });
    await Promise.all([state().openPath("/a.csv"), state().openPath("/a.csv")]);
    expect(api.openFile).toHaveBeenCalledOnce();
    expect(state().tabs).toHaveLength(1);
  });

  it.each(["cell", "note", "inline"])(
    "opens a forwarded file in the background when a %s editor appeared during loading",
    async (kind) => {
      useStore.setState({ activeId: doc.id, tabs: [doc] });
      vi.mocked(api.probeOpen).mockResolvedValue({ ...estimate, needsDecision: false });
      const opening = state().openPath("/incoming.csv");
      const portal = document.createElement("div");
      portal.id = "portal";
      document.body.appendChild(portal);
      try {
        if (kind === "inline") portal.appendChild(document.createElement("textarea"));
        if (kind === "cell") state().openCellEditor(0, 0);
        if (kind === "note") state().openRowNoteEditor(0, "record", "pending");
        const { annotationNoteTarget, cellEditor } = state();
        await opening;
        expect(state().tabs.map((t) => t.path)).toEqual(["/a.csv", "/incoming.csv"]);
        expect(state().activeId).toBe(1);
        expect(state().cellEditor).toBe(cellEditor);
        expect(state().annotationNoteTarget).toBe(annotationNoteTarget);
        await state().openPath("/incoming.csv");
        expect(state().activeId).toBe(1);
        expect(api.openFile).toHaveBeenCalledOnce();
      } finally {
        portal.remove();
      }
    },
  );

  it("reuses equivalent Windows and columnar paths and preserves Linux filename distinctions", async () => {
    setCaseSensitivePaths(false);
    useStore.setState({
      tabs: [
        { ...doc, path: "C:/A.csv" },
        { ...other, path: "C:/B.parquet" },
      ],
    });
    await state().openPath("c:\\a.csv");
    expect(state().activeId).toBe(1);
    await state().openColumnarInspect("c:\\b.parquet");
    expect(state().activeId).toBe(2);
    expect(api.columnarInspect).not.toHaveBeenCalled();
    expect(api.probeOpen).not.toHaveBeenCalled();
    setCaseSensitivePaths(true);
    useStore.setState({ tabs: [{ ...doc, path: "/data/A.csv" }] });
    await state().openPath("/data/a.csv");
    expect(state().openDecision?.path).toBe("/data/a.csv");
    state().dismissOpenDecision();
    await state().openPath("/data\\A.csv");
    expect(state().openDecision?.path).toBe("/data\\A.csv");
    state().dismissOpenDecision();
  });

  it("retains each large-file decision through cancellation and native start failure", async () => {
    vi.mocked(api.startOpenIndexed).mockRejectedValue("cannot start");
    for (const path of ["/1.csv", "/2.csv", "/3.csv"]) await state().openPath(path);
    expect(state().openDecision?.path).toBe("/1.csv");
    state().dismissOpenDecision();
    await flush();
    expect(state().openDecision?.path).toBe("/2.csv");
    await state().confirmOpenIndexed();
    await flush();
    expect(state().openDecision?.path).toBe("/3.csv");
    expect(state().error).toBe("cannot start");
    state().dismissOpenDecision();
  });

  it("waits through the indexed-job start and metadata load despite unrelated job completions", async () => {
    vi.mocked(api.startOpenIndexed).mockImplementation(async () => {
      state().advanceProjectOpen();
      return { jobId: 314, docId: 1 };
    });
    let premature: string | undefined;
    vi.mocked(api.getMeta).mockImplementation(async () => {
      state().advanceProjectOpen();
      await flush();
      premature = state().openDecision?.path;
      return doc;
    });
    await state().openPath("/a.csv");
    await state().openPath("/b.csv");
    await state().confirmOpenIndexed();
    expect(state().openDecision).toBeNull();
    expect(api.probeOpen).toHaveBeenCalledTimes(1);
    await jobsDone(314, "openIndexed");
    expect(premature).toBeUndefined();
    expect(state().openDecision?.path).toBe("/b.csv");
    state().dismissOpenDecision();
  });

  it.each(["dismiss", "failed retry"])(
    "holds the next archive through a compression warning and %s",
    async (action) => {
      const jobId = action === "dismiss" ? 315 : 317;
      vi.mocked(api.startArchiveExtract).mockResolvedValueOnce({ jobId, token: 4 });
      if (action === "failed retry")
        vi.mocked(api.startArchiveExtract).mockRejectedValueOnce("retry failed");
      vi.mocked(api.startArchiveExtract).mockResolvedValueOnce({ jobId: jobId + 1, token: 5 });
      await state().openPath("/a.csv.gz");
      await state().openPath("/b.csv.gz");
      expect(api.startArchiveExtract).toHaveBeenCalledTimes(1);
      await jobsDone(jobId, "archiveExtract", "suspicious compression ratio");
      expect(state().archiveLargeConfirm?.path).toBe("/a.csv.gz");
      expect(state().indexing).toBeNull();
      if (action === "dismiss") state().dismissArchiveLarge();
      else await state().confirmArchiveLarge();
      await flush();
      expect(state().indexing?.path).toBe("/b.csv.gz");
      if (action === "failed retry") expect(state().error).toBe("retry failed");
      await jobsDone(jobId + 1, "archiveExtract", "file unavailable");
    },
  );

  it.each([
    ["/a.xlsx", 319, "derive"],
    ["/a.json", 320, "derive"],
    ["/a.parquet", 321, "openIndexed"],
    ["/a.arrow", 322, "openIndexed"],
    ["/a.db", 323, "dbOpenTable"],
    ["/a.sqlite", 324, "dbImportTable"],
  ] as const)(
    "waits for the native request after closing the %s chooser",
    async (path, jobId, kind) => {
      const started = { jobId, docId: 1 };
      vi.mocked(api.excelInspect).mockRejectedValue("test");
      vi.mocked(api.jsonImportPreview).mockRejectedValue("test");
      vi.mocked(api.columnarInspect).mockRejectedValue("test");
      vi.mocked(api.dbOpen).mockResolvedValue({
        sessionId: 7,
        path,
        schema: { objects: [], dataVersion: 1, schemaHash: "" },
      });
      vi.mocked(api.dbClose).mockResolvedValue(undefined);
      vi.mocked(api.getMeta).mockResolvedValue(doc);
      await state().openPath(path);
      await state().openPath("/b.csv");
      let pending: Promise<void>;
      if (path.endsWith(".xlsx")) {
        vi.mocked(api.excelImportApply).mockResolvedValue(started);
        pending = state().applyExcelImport(
          buildImportOptions({ kind: "sheet", name: "Sheet1" }, defaultImportUi()),
        );
        state().dismissExcelImport();
      } else if (path.endsWith(".json")) {
        vi.mocked(api.jsonImportApply).mockResolvedValue(started);
        pending = state().applyJsonImport(defaultImportOptions());
        state().dismissJsonImport();
      } else if (kind === "openIndexed") {
        vi.mocked(api.columnarOpenIndexed).mockResolvedValue(started);
        vi.mocked(api.columnarOpenEditable).mockResolvedValue(started);
        pending = path.endsWith(".parquet")
          ? state().columnarOpenIndexed(defaultColumnarOpenOptions())
          : state().columnarOpenEditable(defaultColumnarOpenOptions(), false);
        state().dismissColumnarInspect();
      } else {
        vi.mocked(api.startDbOpenTable).mockResolvedValue(started);
        vi.mocked(api.startDbImportTable).mockResolvedValue(started);
        pending =
          kind === "dbOpenTable" ? state().openDbTable("t") : state().importDbTable("t", false);
        void state().closeDatabaseDialog();
        state().advanceProjectOpen();
      }
      await pending;
      expect(api.probeOpen).not.toHaveBeenCalled();
      await jobsDone(jobId, kind);
      expect(state().openDecision?.path).toBe("/b.csv");
      state().dismissOpenDecision();
    },
  );

  it.each([
    ["/a.xlsx", 325, "start"],
    ["/a.json", 326, "start"],
    ["/a.json", 327, "job"],
    ["/a.xlsx", 328, "metadata"],
    ["/a.db", 329, "start"],
    ["/a.sqlite", 330, "start"],
  ] as const)(
    "reports %s failures after dismissing the chooser (job %i, %s)",
    async (path, jobId, stage) => {
      vi.mocked(api.excelInspect).mockRejectedValue("test");
      vi.mocked(api.jsonImportPreview).mockRejectedValue("test");
      vi.mocked(api.dbOpen).mockResolvedValue({
        sessionId: 8,
        path,
        schema: { objects: [], dataVersion: 1, schemaHash: "" },
      });
      vi.mocked(api.dbClose).mockResolvedValue(undefined);
      vi.mocked(api.getMeta).mockRejectedValue("metadata failed");
      await state().openPath(path);
      await state().openPath("/b.csv");
      let pending: Promise<void>;
      if (path.endsWith(".xlsx") || path.endsWith(".json")) {
        for (const fn of [api.excelImportApply, api.jsonImportApply]) {
          if (stage === "start") vi.mocked(fn).mockRejectedValue("start failed");
          else vi.mocked(fn).mockResolvedValue({ jobId, docId: 1 });
        }
        if (path.endsWith(".xlsx")) {
          pending = state().applyExcelImport(
            buildImportOptions({ kind: "sheet", name: "Sheet1" }, defaultImportUi()),
          );
          state().dismissExcelImport();
        } else {
          pending = state().applyJsonImport(defaultImportOptions());
          state().dismissJsonImport();
        }
      } else {
        vi.mocked(api.startDbOpenTable).mockRejectedValue("start failed");
        vi.mocked(api.startDbImportTable).mockRejectedValue("start failed");
        pending = path.endsWith(".db")
          ? state().openDbTable("t")
          : state().importDbTable("t", false);
        void state().closeDatabaseDialog();
      }
      await pending;
      if (stage !== "start") await jobsDone(jobId, "derive", stage === "job" ? "job failed" : null);
      await flush();
      expect(state().openDecision?.path).toBe("/b.csv");
      expect(state().error).toBe(stage + " failed");
      expect(state().deriveError).toBeNull();
      state().dismissOpenDecision();
    },
  );

  it.each([".json", ".xlsx"])(
    "keeps an inline %s import error on its original chooser",
    async (suffix) => {
      vi.mocked(api.excelInspect).mockRejectedValue("test");
      vi.mocked(api.jsonImportPreview).mockRejectedValue("test");
      vi.mocked(api.excelImportApply).mockRejectedValue("first import failed");
      vi.mocked(api.jsonImportApply).mockRejectedValue("first import failed");
      await state().openPath("/a" + suffix);
      await state().openPath("/b" + suffix);
      if (suffix === ".json") await state().applyJsonImport(defaultImportOptions());
      else
        await state().applyExcelImport(
          buildImportOptions({ kind: "sheet", name: "Sheet1" }, defaultImportUi()),
        );
      expect(state().deriveError).toBe("first import failed");
      const dismiss = suffix === ".json" ? state().dismissJsonImport : state().dismissExcelImport;
      dismiss();
      await flush();
      expect(state().deriveError).toBeNull();
      dismiss();
    },
  );

  it("keeps import and database choosers in order on a mixed drop", async () => {
    vi.mocked(api.jsonImportPreview).mockRejectedValue("bad JSON");
    vi.mocked(api.excelInspect).mockRejectedValue("bad workbook");
    vi.mocked(api.columnarInspect).mockRejectedValue("bad schema");
    vi.mocked(api.dbOpen).mockResolvedValue({
      sessionId: 8,
      path: "/d.db",
      schema: { objects: [], dataVersion: 1, schemaHash: "" },
    });
    vi.mocked(api.dbClose).mockResolvedValue(undefined);
    for (const path of ["/a.json", "/b.xlsx", "/c.parquet", "/d.db", "/e.csv"])
      await state().openPath(path);
    expect(state().jsonImport?.path).toBe("/a.json");
    expect(api.excelInspect).not.toHaveBeenCalled();
    state().dismissJsonImport();
    await flush();
    expect(state().excelImport?.path).toBe("/b.xlsx");
    expect(api.columnarInspect).not.toHaveBeenCalled();
    state().dismissExcelImport();
    await flush();
    expect(state().columnarOpen?.path).toBe("/c.parquet");
    expect(api.dbOpen).not.toHaveBeenCalled();
    state().dismissColumnarInspect();
    await flush();
    expect(state().dbBrowser?.path).toBe("/d.db");
    expect(api.probeOpen).not.toHaveBeenCalled();
    await state().closeDatabaseDialog();
    await flush();
    expect(state().openDecision?.path).toBe("/e.csv");
    state().dismissOpenDecision();
  });

  it("resumes an Excel project source before extra files and includes only project tabs in the baseline", async () => {
    vi.mocked(api.excelInspect).mockRejectedValue("invalid workbook");
    vi.mocked(api.probeOpen).mockResolvedValue({ ...estimate, needsDecision: false });
    vi.mocked(api.openFile).mockImplementation(async (path) => (path === "/a.csv" ? doc : other));
    const plan: ProjectOpenPlan = {
      meta: {
        path: "/p.ceesveeproj",
        name: "p",
        revision: 0,
        dirty: false,
        formatVersion: "1",
        appVersion: "0.5.0",
      },
      entries: [
        {
          sourceId: "s1",
          path: "/a.xlsx",
          displayName: null,
          open: {},
          status: "ok",
          reapplyViews: false,
          viewWarnings: [],
          views: [],
          activeViewId: null,
        },
        {
          sourceId: "s2",
          path: "/a.csv",
          displayName: null,
          open: {},
          status: "ok",
          reapplyViews: false,
          viewWarnings: [],
          views: [],
          activeViewId: null,
        },
      ],
      tabOrder: ["s1", "s2"],
      activeTab: "s2",
      removedSourceIds: [],
      skippedSourceIds: [],
    };
    vi.mocked(api.projectGet).mockResolvedValue({ meta: plan.meta, sections: {} });
    useStore.setState({ projectOpenPending: { plan, remaining: ["/a.xlsx", "/a.csv"] } });
    state().advanceProjectOpen();
    await flush();
    await state().openPath("/b.csv");
    expect(state().tabs).toEqual([]);
    expect(state().project).toBeNull();
    state().dismissExcelImport();
    await flush();
    expect(state().projectOpenPending).toBeNull();
    expect(state().projectBaseline?.order).toEqual(["/a.csv"]);
    expect(state().tabs.map((t) => t.path)).toEqual(["/a.csv", "/b.csv"]);
  });
});
