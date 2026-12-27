// @vitest-environment jsdom
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { open, save } from "@tauri-apps/plugin-dialog";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildImportOptions, defaultImportUi } from "../lib/excel";
import { registerAppCommands } from "../lib/commandDefs";
import { registry } from "../lib/commands";
import { createFacetSpec } from "../lib/facets";
import { JOIN_CONFIRM_THRESHOLD } from "../lib/joins";
import * as api from "../lib/tauri";
import { useStore } from "../store/useStore";
import type {
  ColumnSchema,
  DocumentMeta,
  OutlierReport,
  OutlierSpec,
  PiiReport,
  PiiSpec,
} from "../types";
import { CellEditorDialog } from "./CellEditorDialog";
import { ChangesPanel } from "./ChangesPanel";
import { ColumnExplorerPanel } from "./ColumnExplorerPanel";
import { DedupDialog } from "./DedupDialog";
import { DialectDialog } from "./DialectDialog";
import { ExcelOpenDialog } from "./ExcelOpenDialog";
import { ExportDialog } from "./ExportDialog";
import { FacetsPanel } from "./FacetsPanel";
import { FindBar } from "./FindBar";
import { JoinDialog } from "./JoinDialog";
import { OutlierDialog } from "./OutlierDialog";
import { PasteSpecialDialog } from "./PasteSpecialDialog";
import { PiiDialog } from "./PiiDialog";
import { RecipeDialog } from "./RecipeDialog";
import { ReopenDialog } from "./ReopenDialog";
import { RepairDialog } from "./RepairDialog";
import { SchemaDialog } from "./SchemaDialog";
import { SourceBar } from "./SourceBar";
import { StatusBar } from "./StatusBar";
import { TransformDialog } from "./TransformDialog";
import { Toolbar } from "./Toolbar";

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: vi.fn(), writeText: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../lib/tauri", () => ({
  applyDialect: vi.fn(),
  applyDuplicateFilter: vi.fn(),
  applyOutlierAction: vi.fn(),
  applyOutlierFilter: vi.fn(),
  applyPasteSpecial: vi.fn(),
  applyRedaction: vi.fn(),
  applyRepair: vi.fn(),
  exportScopeCounts: vi.fn(),
  find: vi.fn(),
  replaceAll: vi.fn(),
  getMeta: vi.fn(),
  getDuplicateReport: vi.fn(),
  getOutlierReport: vi.fn(),
  getPiiReport: vi.fn(),
  previewDialect: vi.fn(),
  previewJoin: vi.fn(),
  previewOutlierAction: vi.fn(),
  previewPasteSpecial: vi.fn(),
  previewRedaction: vi.fn(),
  previewRepair: vi.fn(),
  previewTransform: vi.fn(),
  startJoin: vi.fn(),
  startOutlierScan: vi.fn(),
  startPiiScan: vi.fn(),
  startRecipeBatch: vi.fn(),
  validateRecipeBatch: vi.fn(),
  startDuplicateScan: vi.fn(),
  getCell: vi.fn(),
  getChanges: vi.fn(),
  revertChange: vi.fn(),
  setCell: vi.fn(),
  startConvertToEditable: vi.fn(),
  validateCellEdit: vi.fn(),
}));

const tab: DocumentMeta = {
  id: 1,
  path: "/data/a.csv",
  fileName: "a.csv",
  rowCount: 1,
  totalRowCount: 1,
  filtered: false,
  colCount: 1,
  headers: ["Amount"],
  columnIds: ["c0"],
  hasHeaderRow: true,
  delimiter: ",",
  encoding: "UTF-8",
  hadBom: false,
  lineEnding: "lf",
  dirty: true,
  canUndo: true,
  canRedo: false,
  revision: 2,
  backing: "editable",
  archive: null,
};

beforeEach(() => {
  registerAppCommands();
  useStore.setState({ tabs: [tab, { ...tab, id: 2 }], activeId: 1 });
});

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
  vi.resetAllMocks();
});

async function finishWhileApplying(button: HTMLElement, action = "switch", unmount?: () => void) {
  const before = useStore.getState();
  const updated = { ...before.tabs[0], revision: 3 };
  vi.mocked(api.getMeta).mockResolvedValue(before.tabs[1]);
  await act(async () => {
    fireEvent.click(button);
    if (action === "dismiss") unmount?.();
    if (action === "switch") before.setActive(2);
  });
  const after = useStore.getState();
  expect(after.activeId).toBe(action === "switch" ? 2 : 1);
  expect(after.tabs).toEqual([updated, before.tabs[1]]);
  expect(after.dataVersion).toBe(before.dataVersion + (action === "switch" ? 0 : 1));
  expect(api.getMeta).not.toHaveBeenCalled();
}

describe("document controls", () => {
  it("does not let a late single-cell reply erase a newer structural update", async () => {
    vi.mocked(api.setCell).mockResolvedValue({ ...tab, revision: 3 });
    const request = useStore.getState().setCell(0, 0, "10");
    const latest = { ...tab, revision: 4, rowCount: 2, totalRowCount: 2 };
    useStore.setState({ tabs: [latest] });
    await request;
    expect(useStore.getState().tabs[0]).toBe(latest);
  });
  it("never authorizes force-conversion on the strength of a different tab's warning", async () => {
    useStore.setState({
      tabs: useStore.getState().tabs.map((t) => ({ ...t, backing: "indexedReadOnly" })),
    });
    vi.mocked(api.startConvertToEditable).mockRejectedValue("may exhaust memory — convert anyway");
    render(createElement(SourceBar));
    fireEvent.click(screen.getByText("Convert to editable"));
    await screen.findByText("Convert anyway");
    act(() => useStore.getState().setActive(2));
    fireEvent.click(screen.getByText("Convert to editable"));
    await screen.findByText("Convert anyway");
    expect(api.startConvertToEditable).toHaveBeenLastCalledWith(2, false);
    fireEvent.click(screen.getByText("Convert anyway"));
    await screen.findByText("Convert to editable");
    expect(api.startConvertToEditable).toHaveBeenLastCalledWith(2, true);
  });

  it("never offers an earlier successful preview after a failed reparse", () => {
    useStore.setState({
      reopen: {
        open: true,
        options: { delimiter: "|" },
        loading: false,
        preview: {
          ...tab,
          records: [["earlier result"]],
          hadDecodeErrors: false,
          raggedTotal: 0,
          raggedSamples: [],
          modalFieldCount: 1,
          differences: [],
          expectedRevision: tab.revision,
        },
        error: "File moved",
      },
    });
    render(createElement(ReopenDialog));
    expect(screen.getByText("Discard changes and reopen").hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Save and reopen").hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("earlier result")).toBeNull();
  });

  it("waits for the latest search and refreshes stale hits after edits without resetting replacement navigation", async () => {
    vi.useFakeTimers();
    try {
      const many = { ...tab, rowCount: 4, totalRowCount: 4 };
      useStore.setState({ tabs: [many] });
      useStore.getState().setFindOpen(true);
      let finish!: () => void;
      vi.mocked(api.find)
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = () => resolve({ stride: 1, cells: [0] });
          }),
        )
        .mockResolvedValue({ stride: 1, cells: [1, 2, 3] });
      const tick = () =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
      render(createElement(FindBar));
      const input = screen.getByPlaceholderText("Find");
      for (const query of ["a", "ab", "abc"]) {
        fireEvent.change(input, { target: { value: query } });
        await tick();
      }
      expect(screen.getByText("Searching…")).toBeTruthy();
      expect(api.find).toHaveBeenCalledOnce();
      await act(async () => finish());
      expect(api.find).toHaveBeenCalledTimes(2);
      expect(api.find).toHaveBeenLastCalledWith(
        1,
        expect.objectContaining({ query: "abc", expectedRevision: 2 }),
      );
      expect(screen.getByText("1 / 3")).toBeTruthy();
      vi.mocked(api.replaceAll).mockResolvedValueOnce({
        replaced: 1,
        meta: { ...many, revision: 3 },
      });
      await act(async () => {
        fireEvent.click(screen.getByText("Replace"));
      });
      await tick();
      expect(screen.getByText("2 / 3")).toBeTruthy();
      expect(api.find).toHaveBeenCalledTimes(3);
      act(() => useStore.setState({ tabs: [{ ...many, revision: 4 }] }));
      expect(screen.getByText("Replace").hasAttribute("disabled")).toBe(true);
      await tick();
      expect(screen.getByText("2 / 3")).toBeTruthy();
      expect(api.find).toHaveBeenLastCalledWith(
        1,
        expect.objectContaining({ expectedRevision: 4 }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("refocuses a repeated Find command and handles Escape from the replacement field", () => {
    const s = useStore.getState();
    s.updateFind({ open: true, query: "needle" });
    render(createElement(FindBar));
    const query = screen.getByPlaceholderText("Find") as HTMLInputElement;
    const replacement = screen.getByPlaceholderText("Replace with");
    replacement.focus();
    act(() => s.setFindOpen(true));
    expect(document.activeElement).toBe(query);
    expect([query.selectionStart, query.selectionEnd]).toEqual([0, 6]);
    replacement.focus();
    fireEvent.keyDown(replacement, { key: "Escape", isComposing: true });
    expect(useStore.getState().find.open).toBe(true);
    fireEvent.keyDown(replacement, { key: "Escape" });
    expect(useStore.getState().find.open).toBe(false);
    expect(screen.queryByPlaceholderText("Find")).toBeNull();
  });

  it("identifies a hidden search hit and distinguishes full-file replacement from selection scope", () => {
    const layout = { hiddenColumnIds: ["c0"], pinnedColumnIds: [], columnOrder: [] };
    useStore.setState({
      tabs: [{ ...tab, headers: ["Amount", "Memo"], columnIds: ["c0", "c1"], colCount: 2 }],
      columnLayout: layout,
      find: {
        ...useStore.getState().find,
        open: true,
        query: "10",
        matches: { stride: 2, cells: [0] },
        resultFor: { revision: 2, rect: null, layout: null },
      },
    });
    render(createElement(FindBar));
    expect(screen.getByText(/hidden.*Amount.*row 1/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Replace all" }).title).toMatch(/hidden columns/);
    fireEvent.click(screen.getByRole("button", { name: "In selection" }));
    expect(screen.queryByText(/hidden.*Amount.*row 1/i)).toBeNull();
    expect(screen.getByRole("button", { name: "In selection" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("keeps follow mode read-only in the editor, search bar and source controls", async () => {
    useStore.setState({
      tabs: [{ ...tab, follow: true }],
      cellEditor: { row: 0, col: 0 },
      find: { ...useStore.getState().find, open: true },
    });
    vi.mocked(api.getCell).mockResolvedValue("10");
    render(createElement(SourceBar));
    render(createElement(FindBar));
    render(createElement(CellEditorDialog));
    render(createElement(Toolbar));
    expect(screen.getByTitle("Insert row").hasAttribute("disabled")).toBe(true);
    expect(registry.byId("edit.pasteSpecial")?.unavailableReason?.()).toContain("follow");
    await screen.findByText("10");
    expect(screen.getByRole("checkbox").hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("Replace all")).toBeNull();
    expect(screen.queryByText("Save")).toBeNull();
    expect(screen.queryByText("Convert to editable")).toBeNull();
  });
});

describe("cell editor", () => {
  beforeEach(() => {
    useStore.getState().openCellEditor(0, 0);
    vi.mocked(api.getCell).mockResolvedValue("10");
    vi.mocked(api.validateCellEdit).mockResolvedValue({ valid: true });
  });

  it("focuses the full value on mount and commits with Ctrl+Enter without saving the file", async () => {
    const saveActive = vi.fn();
    useStore.setState({ saveActive });
    vi.mocked(api.setCell).mockResolvedValue(tab);
    render(createElement(CellEditorDialog));
    const input = await screen.findByRole("textbox");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "42" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(useStore.getState().cellEditor).toBeNull());
    expect(api.setCell).toHaveBeenCalledWith(1, 0, 0, "42");
    expect(saveActive).not.toHaveBeenCalled();
  });

  it("commits the draft before a file save shortcut, and cancels the save on rejection", async () => {
    const saveActive = vi.fn();
    useStore.setState({ saveActive });
    vi.mocked(api.setCell).mockRejectedValueOnce("Rejected").mockResolvedValue(tab);
    render(createElement(CellEditorDialog));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "42" } });
    fireEvent.keyDown(input, { key: "s", ctrlKey: true });
    await waitFor(() => expect(useStore.getState().error).toBe("Rejected"));
    expect(saveActive).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "s", ctrlKey: true });
    await waitFor(() => expect(saveActive).toHaveBeenCalledWith(false));
    expect(useStore.getState().cellEditor).toBeNull();
  });

  it("honors a Save All rebind over the multiline editor's commit-only alias", async () => {
    const saveAllTabs = vi.fn();
    useStore.setState({
      saveAllTabs,
      settings: { version: 1, profiles: [], shortcutOverrides: { "file.saveAll": "mod+enter" } },
    });
    render(createElement(CellEditorDialog));
    const input = await screen.findByRole("textbox");
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(saveAllTabs).toHaveBeenCalledOnce());
  });

  it("commits a multiline edit before saving all changed tabs", async () => {
    const saveAllTabs = vi.fn();
    useStore.setState({ saveAllTabs });
    vi.mocked(api.setCell).mockResolvedValue(tab);
    render(createElement(CellEditorDialog));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "line one\nline two" } });
    fireEvent.keyDown(input, { key: "s", ctrlKey: true, altKey: true });
    await waitFor(() => expect(saveAllTabs).toHaveBeenCalledOnce());
    expect(api.setCell).toHaveBeenCalled();
    expect(useStore.getState().cellEditor).toBeNull();
  });

  it("preserves the draft after a failed save, then closes on success", async () => {
    vi.mocked(api.setCell).mockRejectedValueOnce("Edit rejected").mockResolvedValue(tab);
    render(createElement(CellEditorDialog));
    await screen.findByText("10");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "20" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(useStore.getState().error).toBe("Edit rejected"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("20");
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(useStore.getState().cellEditor).toBeNull());
    expect(api.setCell).toHaveBeenLastCalledWith(1, 0, 0, "20");
  });

  it("never writes an edit to a tab activated while validation was pending", async () => {
    render(createElement(CellEditorDialog));
    await screen.findByText("10");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "20" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Save"));
      useStore.getState().setActive(2);
    });
    expect(api.validateCellEdit).toHaveBeenCalledWith(1, 0, "20");
    expect(api.setCell).not.toHaveBeenCalled();
  });

  it("copies escaped cell contents through the native clipboard", async () => {
    vi.mocked(api.getCell).mockResolvedValue("a\nb");
    vi.mocked(writeText).mockResolvedValue(undefined);
    render(createElement(CellEditorDialog));
    await waitFor(() => expect(screen.getByRole("textbox")).toBeTruthy());
    fireEvent.click(screen.getByText("escaped"));
    fireEvent.click(screen.getByText("Copy escaped"));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith("a\\n\nb");
  });
});

describe("changes since save", () => {
  beforeEach(async () => {
    vi.mocked(api.getChanges).mockResolvedValueOnce({
      savedInRedo: false,
      changes: [
        {
          id: 1,
          kind: "cell",
          epochSecs: 0,
          cellsAffected: 1,
          structural: false,
          sample: [{ row: 0, col: 0, old: "10", new: "20" }],
          revertible: true,
          blockedReason: null,
        },
      ],
    });
    render(createElement(ChangesPanel));
    await screen.findByText("Revert");
  });

  it("clears changes on save even though the data revision does not change", async () => {
    vi.mocked(api.getChanges).mockResolvedValue({ changes: [], savedInRedo: false });
    await act(async () => useStore.setState({ tabs: [{ ...tab, dirty: false }] }));
    expect(screen.queryByText("Revert")).toBeNull();
    expect(screen.getByText(/No unsaved changes/)).toBeTruthy();
  });

  it("updates only the reverted tab if the user switches while reverting", async () => {
    vi.mocked(api.getChanges).mockResolvedValue({ changes: [], savedInRedo: false });
    vi.mocked(api.revertChange).mockResolvedValue({ ...tab, revision: 3 });
    await finishWhileApplying(screen.getByText("Revert"));
  });

  it("keeps the path and saved marker if a save overtakes the revert reply", async () => {
    vi.mocked(api.getChanges).mockResolvedValue({ changes: [], savedInRedo: false });
    vi.mocked(api.revertChange).mockResolvedValue({ ...tab, revision: 3 });
    const saved = { ...tab, dirty: false, revision: 3, path: "/data/new.csv" };
    await act(async () => {
      fireEvent.click(screen.getByText("Revert"));
      useStore.setState({ tabs: [saved] });
    });
    expect(useStore.getState().tabs[0]).toBe(saved);
    expect(useStore.getState().dataVersion).toBe(0);
  });

  it("ignores a revert response superseded by a later edit", async () => {
    const latest = { ...tab, revision: 4 };
    vi.mocked(api.getChanges).mockResolvedValue({ changes: [], savedInRedo: false });
    vi.mocked(api.getMeta).mockResolvedValue({ ...tab, revision: 3 });
    vi.mocked(api.revertChange).mockResolvedValue({ ...tab, revision: 3 });
    await act(async () => {
      fireEvent.click(screen.getByText("Revert"));
      useStore.setState({ tabs: [latest] });
    });
    expect(useStore.getState().tabs[0]).toBe(latest);
    expect(useStore.getState().dataVersion).toBe(0);
  });

  it("invalidates the active grid once after a successful revert", async () => {
    vi.mocked(api.getChanges).mockResolvedValue({ changes: [], savedInRedo: false });
    vi.mocked(api.revertChange).mockResolvedValue({ ...tab, revision: 3 });
    await act(async () => {
      fireEvent.click(screen.getByText("Revert"));
    });
    expect(useStore.getState().tabs[0].revision).toBe(3);
    expect(useStore.getState().dataVersion).toBe(1);
    expect(api.getMeta).not.toHaveBeenCalled();
  });

  it("does not expose previous-tab revert actions when the new report fails", async () => {
    vi.mocked(api.getChanges).mockRejectedValue("Could not read changes");
    await act(async () => useStore.getState().setActive(2));
    expect(screen.getByText("Could not read changes")).toBeTruthy();
    expect(screen.queryByText("Revert")).toBeNull();
    expect(screen.queryByText(/No unsaved changes/)).toBeNull();
  });

  it("shows native clipboard write errors", async () => {
    vi.mocked(writeText).mockRejectedValue("Clipboard unavailable");
    fireEvent.click(screen.getByRole("button", { name: "⧉" }));
    await screen.findByText("Clipboard unavailable");
    expect(writeText).toHaveBeenCalledWith("10\t20");
  });

  it("shows native save dialog errors", async () => {
    vi.mocked(save).mockRejectedValue("No file chooser");
    fireEvent.click(screen.getByText("Export…"));
    await screen.findByText("No file chooser");
  });
});

const filtered = {
  ...tab,
  colCount: 2,
  headers: ["Amount", "Name"],
  columnIds: ["c0", "c1"],
  filtered: true,
};

describe("document side panels", () => {
  it("refreshes exactly once per explorer change and once on opening facets", () => {
    const refreshExplorerProfile = vi.fn();
    const syncFacets = vi.fn();
    useStore.setState({ tabs: [filtered], refreshExplorerProfile, syncFacets });
    render(createElement(ColumnExplorerPanel));
    render(createElement(FacetsPanel));
    act(() => useStore.getState().setExplorerOpen(true));
    expect(refreshExplorerProfile).toHaveBeenCalledTimes(1);
    act(() => useStore.getState().setExplorerColumn(1));
    expect(refreshExplorerProfile).toHaveBeenCalledTimes(2);
    act(() => useStore.getState().setExplorerScope("visibleRows"));
    expect(refreshExplorerProfile).toHaveBeenCalledTimes(3);
    act(() => useStore.setState({ tabs: [{ ...filtered, revision: 3 }] }));
    expect(refreshExplorerProfile).toHaveBeenCalledTimes(4);
    act(() => useStore.getState().setFacetsOpen(true));
    expect(syncFacets).toHaveBeenCalledTimes(1);
  });

  it("reorders a dragged facet on drop and forgets cancelled drags", () => {
    const reorderFacet = vi.fn();
    useStore.setState({
      facets: {
        ...useStore.getState().facets,
        open: true,
        config: { facets: [createFacetSpec("text", "c0"), createFacetSpec("number", "c0")] },
      },
      syncFacets: vi.fn(),
      reorderFacet,
    });
    render(createElement(FacetsPanel));
    const [first, second] = screen.getAllByRole("listitem");
    fireEvent.dragStart(first);
    fireEvent.dragEnd(first);
    fireEvent.drop(second);
    expect(reorderFacet).not.toHaveBeenCalled();
    fireEvent.dragStart(first);
    fireEvent.drop(second);
    expect(reorderFacet).toHaveBeenCalledWith(0, 1);
  });

  it("adds a facet for the displayed column after switching to a narrower document", () => {
    const addFacet = vi.fn();
    useStore.setState({
      tabs: [filtered, { ...tab, id: 2 }],
      facets: { ...useStore.getState().facets, open: true },
      syncFacets: vi.fn(),
      addFacet,
    });
    render(createElement(FacetsPanel));
    fireEvent.change(screen.getByTitle("Column"), { target: { value: "1" } });
    act(() => useStore.getState().setActive(2));
    fireEvent.click(screen.getByText("Add"));
    expect(addFacet).toHaveBeenCalledWith("text", "c0", null);
  });
});

describe("duplicate removal and scoped exports", () => {
  const onExportDuplicates = vi.fn();
  const dialog = () => createElement(DedupDialog, { onClose: vi.fn(), onExportDuplicates });
  const finished = { kind: "dedup", jobId: 100, docId: 1, status: "done" as const, error: null };
  const spec = {
    keyColumns: [0],
    trim: true,
    caseInsensitive: false,
    collapseWhitespace: false,
    blankKeysEqual: true,
    excludeBlankKeys: false,
  };

  beforeEach(() => {
    useStore.setState({
      tabs: [filtered, { ...tab, id: 2 }],
      exportScoped: vi.fn(),
      applyDedup: vi.fn(),
    });
    // Native job ids are unique. Reusing one replays a buffered finish event.
    vi.mocked(api.startDuplicateScan).mockResolvedValue(++finished.jobId);
    vi.mocked(api.exportScopeCounts).mockResolvedValue({ rows: 2, cols: 1 });
    vi.mocked(api.getDuplicateReport).mockResolvedValue({
      revision: 2,
      consideredRows: 3,
      groupCount: 1,
      duplicateRows: 1,
      remainingRows: 2,
      sampleGroups: [],
    });
  });

  async function scan() {
    await useStore.getState().startDuplicateScan(spec, { type: "visibleRows" });
    await useStore.getState().handleJobFinished(finished);
  }

  it("keeps the reviewed keys and row scope across reopening and rejects changed options", async () => {
    await scan();
    useStore.setState({ facets: useStore.getInitialState().facets });
    render(dialog());
    expect(screen.getByTitle("Position 1").textContent).toContain("Amount");
    expect((screen.getByLabelText("Visible rows only") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByText("Last row"));
    await act(async () => fireEvent.click(screen.getByText("Remove 1 rows")));
    expect(useStore.getState().applyDedup).toHaveBeenCalledWith(
      spec,
      { type: "visibleRows" },
      "last",
      2,
    );
    fireEvent.click(screen.getByText("Visible rows only"));
    expect(screen.getByText("Remove 1 rows").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByText("Visible rows only"));
    fireEvent.click(screen.getByText("Name"));
    expect(screen.getByText("Filter to duplicates").hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Export duplicates…").hasAttribute("disabled")).toBe(true);
  });

  it("never revives a previous report after a cancelled scan", async () => {
    await scan();
    vi.mocked(api.startDuplicateScan).mockResolvedValue(2);
    await useStore.getState().startDuplicateScan(spec, { type: "all" });
    await useStore.getState().handleJobFinished({ ...finished, jobId: 2, status: "cancelled" });
    expect(useStore.getState().dedup.report).toBeNull();
  });

  it("discards a late report after switching tabs", async () => {
    await useStore.getState().startDuplicateScan(spec, { type: "all" });
    const request = useStore.getState().handleJobFinished(finished);
    useStore.getState().setActive(2);
    await request;
    expect(useStore.getState().dedup.report).toBeNull();
  });

  it("ignores a scan started for another tab and keeps follow mode read-only", async () => {
    const request = useStore.getState().startDuplicateScan(spec, { type: "all" });
    useStore.getState().setActive(2);
    await request;
    expect(useStore.getState().dedup.scanJobId).toBeNull();
    useStore.setState({ tabs: [{ ...filtered, id: 2, follow: true }] });
    render(dialog());
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
  });

  it("opens export for visible rows only after the duplicate filter succeeds", async () => {
    await scan();
    vi.mocked(api.applyDuplicateFilter)
      .mockRejectedValueOnce("Filter failed")
      .mockResolvedValue(filtered);
    const { unmount } = render(dialog());
    await act(async () => fireEvent.click(screen.getByText("Export duplicates…")));
    expect(onExportDuplicates).not.toHaveBeenCalled();
    expect(useStore.getState().error).toBe("Filter failed");
    await act(async () => fireEvent.click(screen.getByText("Export duplicates…")));
    expect(onExportDuplicates).toHaveBeenCalledOnce();
    unmount();
    render(createElement(ExportDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Choose file & export"));
    expect(useStore.getState().exportScoped).toHaveBeenCalledWith(
      expect.anything(),
      { type: "visibleRows" },
      { type: "none" },
      false,
    );
  });

  it("preserves the non-PII export choice and blocks export if that selection disappears", async () => {
    useStore.setState({ selectedCols: [1], exportPreferredScope: "selectedColumns" });
    render(createElement(StrictMode, null, createElement(ExportDialog, { onClose: vi.fn() })));
    await screen.findByText(/Will write/);
    expect(useStore.getState().exportPreferredScope).toBeNull();
    expect(api.exportScopeCounts).toHaveBeenLastCalledWith(1, {
      type: "selectedColumns",
      columns: [1],
    });
    act(() => useStore.setState({ selectedCols: [] }));
    const button = screen.getByText("Choose file & export");
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(useStore.getState().exportScoped).not.toHaveBeenCalled();
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "all" } });
    fireEvent.click(button);
    expect(useStore.getState().exportScoped).toHaveBeenCalledWith(
      expect.anything(),
      { type: "all" },
      { type: "none" },
      false,
    );
  });

  it("never uses a flagged column for the filenames of a grouped non-PII export", async () => {
    useStore.setState({ selectedCols: [1], exportPreferredScope: "selectedColumns" });
    render(createElement(ExportDialog, { onClose: vi.fn() }));
    await screen.findByText(/Will write/);
    fireEvent.change(screen.getAllByRole("combobox")[1], { target: { value: "groupByColumn" } });
    const grouping = screen.getAllByRole("combobox")[2] as HTMLSelectElement;
    expect(Array.from(grouping.options, (o) => o.value)).toEqual(["1"]);
    fireEvent.click(screen.getByText("Choose file & export"));
    expect(useStore.getState().exportScoped).toHaveBeenCalledWith(
      expect.anything(),
      { type: "selectedColumns", columns: [1] },
      { type: "groupByColumn", column: 1 },
      false,
    );
  });

  it.each(["different columns", "new revision", "another tab", "changed duplicate rows"])(
    "blocks a prepared export after a change to %s",
    async (change) => {
      useStore.setState({
        selectedCols: [1],
        exportPreferredScope:
          change === "changed duplicate rows" ? "visibleRows" : "selectedColumns",
      });
      render(createElement(ExportDialog, { onClose: vi.fn() }));
      await screen.findByText(/Will write/);
      await act(async () => {
        if (change === "different columns") useStore.setState({ selectedCols: [0] });
        else if (change === "another tab") {
          useStore.setState({ activeId: 2, tabs: [{ ...filtered, id: 2 }] });
        } else useStore.setState({ tabs: [{ ...filtered, revision: filtered.revision + 1 }] });
      });
      const button = screen.getByText("Choose file & export");
      expect(button.hasAttribute("disabled")).toBe(true);
      fireEvent.click(button);
      expect(useStore.getState().exportScoped).not.toHaveBeenCalled();
    },
  );

  it("shows the visible row scope when view columns exclude filtered rows", async () => {
    useStore.setState({
      columnLayout: { hiddenColumnIds: ["c0"], pinnedColumnIds: [], columnOrder: [] },
    });
    render(createElement(ExportDialog, { onClose: vi.fn() }));
    await screen.findByText(/Will write/);
    const rows = screen.getAllByRole("combobox")[0] as HTMLSelectElement;
    await act(async () => {
      fireEvent.click(screen.getByText(/Visible columns, view order/));
    });
    expect(rows.value).toBe("visibleRows");
    expect(rows.options[0].disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByText("All columns, file order"));
    });
    await act(async () => {
      fireEvent.change(rows, { target: { value: "all" } });
    });
    expect((screen.getByLabelText("All columns, file order") as HTMLInputElement).checked).toBe(
      true,
    );
    expect(api.exportScopeCounts).toHaveBeenLastCalledWith(1, { type: "all" });
  });
});

describe("personal data", () => {
  const spec: PiiSpec = { detectors: [{ type: "email" }], scope: { type: "all" } };
  const report: PiiReport = {
    revision: 2,
    scannedRows: 1,
    totalMatches: 1,
    findings: [
      {
        column: 1,
        detector: 0,
        detectorLabel: "Email",
        validation: "pattern",
        count: 1,
        samples: [],
      },
    ],
    sensitivityFlags: [
      { column: 0, columnId: "c0", sensitivity: "restricted", hasPatternHit: false },
    ],
  };

  beforeEach(() => {
    useStore.setState({
      tabs: [filtered, { ...tab, id: 2 }],
      pii: { ...useStore.getState().pii, spec, report },
    });
    vi.mocked(api.getPiiReport).mockResolvedValue([spec, report]);
    vi.mocked(api.startPiiScan).mockResolvedValue(3);
  });

  it("does not pair old findings with new detectors after cancellation", async () => {
    await useStore.getState().startPiiScan({ ...spec, detectors: [{ type: "ssn" }] });
    await useStore
      .getState()
      .handleJobFinished({ kind: "pii", jobId: 3, docId: 1, status: "cancelled", error: null });
    expect(useStore.getState().pii.report).toBeNull();
  });

  it("never attaches a previous tab's cached report or finished scan to a new tab", async () => {
    useStore.getState().clearPiiReport();
    const cached = useStore.getState().loadCachedPiiReport();
    useStore.getState().setActive(2);
    await cached;
    expect(useStore.getState().pii.report).toBeNull();
    vi.mocked(api.startPiiScan).mockResolvedValue(4);
    await useStore.getState().startPiiScan(spec);
    const finished = useStore
      .getState()
      .handleJobFinished({ kind: "pii", jobId: 4, docId: 2, status: "done", error: null });
    useStore.getState().setActive(1);
    await finished;
    expect(useStore.getState().pii.report).toBeNull();
  });

  it("excludes dictionary-flagged columns even without a detector hit", () => {
    render(createElement(PiiDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Export non-PII columns…"));
    expect(useStore.getState().activeModal).not.toBe("export");
    expect(screen.getByText(/nothing safe to export/)).toBeTruthy();
  });

  it("leaves the newly active tab's findings alone when redaction finishes", async () => {
    vi.mocked(api.previewRedaction).mockResolvedValue({
      revision: 2,
      cellsAffected: 1,
      rowsRemoved: 0,
      columnRemoved: false,
      examples: [],
      salt: null,
    });
    vi.mocked(api.applyRedaction).mockResolvedValue({ ...filtered, revision: 3 });
    vi.mocked(api.getMeta).mockResolvedValue({ ...tab, id: 2 });
    render(createElement(PiiDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Email"));
    fireEvent.click(screen.getByText("Preview…"));
    const apply = await screen.findByText("Apply (one undo step)");
    const next = { ...report };
    await act(async () => {
      fireEvent.click(apply);
      useStore.getState().setActive(2);
      useStore.setState({ pii: { ...useStore.getState().pii, report: next, spec } });
    });
    expect(useStore.getState().pii.report).toBe(next);
    expect(useStore.getState().tabs[0].revision).toBe(3);
    expect(api.getMeta).not.toHaveBeenCalled();
  });

  it("never applies a late mask preview as a row removal", async () => {
    vi.mocked(api.previewRedaction).mockResolvedValue({
      revision: 2,
      cellsAffected: 1,
      rowsRemoved: 0,
      columnRemoved: false,
      examples: [],
      salt: null,
    });
    render(createElement(PiiDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Email"));
    fireEvent.click(screen.getByText("Preview…"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "removeRows" } });
    await act(async () => {});
    expect(screen.queryByText("Apply (one undo step)")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByText("Preview…"));
    });
    expect(screen.getByText("Apply (one undo step)")).toBeTruthy();
  });
});

describe("outlier actions", () => {
  const spec: OutlierSpec = {
    column: 0,
    method: { type: "iqr", k: 1.5 },
    scope: { type: "all" },
    groupColumns: [],
  };
  const report: OutlierReport = {
    revision: 2,
    scannedRows: 1,
    considered: 1,
    flagged: 1,
    blanks: 0,
    invalidNumeric: 0,
    groups: [],
    groupsTotal: 0,
    sample: [],
  };

  beforeEach(() => {
    vi.mocked(api.getOutlierReport).mockResolvedValue([spec, report]);
    vi.mocked(api.startOutlierScan).mockResolvedValue(27);
  });

  it("keeps delayed cache, start and finish responses on their original tab", async () => {
    const cached = useStore.getState().loadCachedOutlierReport();
    useStore.getState().setActive(2);
    await cached;
    expect(useStore.getState().outlier.report).toBeNull();
    vi.mocked(api.startOutlierScan).mockResolvedValueOnce(26);
    const start = useStore.getState().startOutlierScan(spec);
    useStore.getState().setActive(1);
    await start;
    expect(useStore.getState().outlier.scanJobId).toBeNull();
    await useStore.getState().startOutlierScan(spec);
    const finish = useStore.getState().handleJobFinished({
      kind: "outlier",
      jobId: 27,
      docId: 1,
      status: "done",
      error: null,
    });
    useStore.getState().setActive(2);
    await finish;
    expect(useStore.getState().outlier.report).toBeNull();
  });

  it("discards stale outliers on rescan and reports errors loading the new result", async () => {
    vi.mocked(api.startOutlierScan).mockResolvedValueOnce(28);
    await useStore.getState().loadCachedOutlierReport();
    expect(useStore.getState().outlier.report).toEqual(report);
    const start = useStore.getState().startOutlierScan(spec);
    expect(useStore.getState().outlier.report).toBeNull();
    await start;
    vi.mocked(api.getOutlierReport).mockRejectedValueOnce("unavailable");
    await useStore.getState().handleJobFinished({
      kind: "outlier",
      jobId: 28,
      docId: 1,
      status: "done",
      error: null,
    });
    expect(useStore.getState().outlier.report).toBeNull();
    expect(useStore.getState().outlier.error).toMatch(/could not load/i);
  });

  it("shows the scanned target and blocks corrections on followed documents", () => {
    useStore.setState({
      tabs: [{ ...filtered, follow: true }],
      outlier: { ...useStore.getState().outlier, spec: { ...spec, column: 1 }, report },
    });
    render(createElement(OutlierDialog, { onClose: vi.fn() }));
    expect(screen.getByText(/Name · Interquartile/)).toBeTruthy();
    expect(screen.getByText("Remove rows…").hasAttribute("disabled")).toBe(true);
  });

  it("keeps another document's scan when the previous correction finishes", async () => {
    useStore.setState({ outlier: { ...useStore.getState().outlier, spec, report } });
    vi.mocked(api.previewOutlierAction).mockResolvedValue({
      revision: 2,
      cellsAffected: 0,
      rowsRemoved: 1,
      examples: [],
    });
    vi.mocked(api.applyOutlierAction).mockResolvedValue({ ...tab, revision: 3 });
    vi.mocked(api.getMeta).mockResolvedValue({ ...tab, id: 2 });
    render(createElement(OutlierDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Remove rows…"));
    const apply = await screen.findByText("Apply (one undo step)");
    const next = { ...report };
    await act(async () => {
      fireEvent.click(apply);
      useStore.getState().setActive(2);
      useStore.setState({ outlier: { ...useStore.getState().outlier, report: next, spec } });
    });
    expect(useStore.getState().outlier.report).toBe(next);
    expect(useStore.getState().tabs[0].revision).toBe(3);
    expect(api.getMeta).not.toHaveBeenCalled();
  });

  it.each(["switch", "dismiss", "stay"])(
    "keeps a delayed outlier filter on its original tab (%s)",
    async (action) => {
      useStore.setState({ outlier: { ...useStore.getState().outlier, spec, report } });
      vi.mocked(api.applyOutlierFilter).mockResolvedValue({ ...tab, revision: 3 });
      const onClose = vi.fn();
      const { unmount } = render(createElement(OutlierDialog, { onClose }));
      await finishWhileApplying(screen.getByText("Filter to candidates"), action, unmount);
      expect(onClose).toHaveBeenCalledTimes(action === "stay" ? 1 : 0);
    },
  );

  it("does not authorize removals using a late preview for another column", async () => {
    useStore.setState({
      tabs: [filtered],
      outlier: { ...useStore.getState().outlier, spec, report },
    });
    vi.mocked(api.previewOutlierAction).mockResolvedValue({
      revision: 2,
      cellsAffected: 0,
      rowsRemoved: 1,
      examples: [],
    });
    render(createElement(OutlierDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Remove rows…"));
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "1" } });
    act(() =>
      useStore.setState({
        outlier: {
          ...useStore.getState().outlier,
          spec: { ...spec, column: 1 },
          report: { ...report },
        },
      }),
    );
    await act(async () => {});
    expect(screen.queryByText("Apply (one undo step)")).toBeNull();
    fireEvent.click(screen.getByText("Remove rows…"));
    await screen.findByText("Apply (one undo step)");
    act(() => useStore.setState({ tabs: [{ ...filtered, revision: 3 }] }));
    expect(screen.queryByText("Apply (one undo step)")).toBeNull();
  });
});

describe("join size confirmation", () => {
  const preview = {
    outputColumns: ["Amount"],
    matchedPairs: 1,
    leftRows: 1,
    rightRows: 1,
    leftUnmatched: 0,
    rightUnmatched: 0,
    leftDuplicateKeys: 0,
    rightDuplicateKeys: 0,
    projectedRows: 1,
    expands: false,
    lookupConflict: false,
  };

  beforeEach(() => {
    vi.mocked(api.previewJoin).mockResolvedValue(preview);
    vi.mocked(api.startJoin).mockResolvedValue({ jobId: 20, docId: 3 });
  });

  it("drops outdated projections after changing options or either source", async () => {
    render(createElement(JoinDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Preview"));
    fireEvent.click(screen.getByLabelText("Trim keys"));
    await act(async () => {});
    const run = screen.getByText("Join into a new document");
    expect(run.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByText("Preview"));
    await screen.findByText(/projected rows/);
    expect(run.hasAttribute("disabled")).toBe(false);
    act(() => useStore.setState({ tabs: [tab, { ...tab, id: 2, revision: 3 }] }));
    expect(run.hasAttribute("disabled")).toBe(true);
  });

  it("sends the native size limit for an unconfirmed run", async () => {
    render(createElement(JoinDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Preview"));
    await screen.findByText(/projected rows/);
    const button = screen.getByText("Join into a new document");
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => {});
    expect(api.startJoin).toHaveBeenCalledOnce();
    expect(api.startJoin).toHaveBeenCalledWith(
      1,
      2,
      expect.objectContaining({ maxOutputRows: JOIN_CONFIRM_THRESHOLD }),
      2,
      2,
    );
  });

  it("only lifts the size limit for a confirmed large join", async () => {
    vi.mocked(api.previewJoin).mockResolvedValue({
      ...preview,
      projectedRows: JOIN_CONFIRM_THRESHOLD + 1,
    });
    render(createElement(JoinDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Preview"));
    fireEvent.click(await screen.findByText(/Large output/));
    expect(api.startJoin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Preview"));
    fireEvent.click(await screen.findByText(/Large output/));
    expect(api.startJoin).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByText("Join into a new document")));
    expect(api.startJoin).toHaveBeenCalledWith(
      1,
      2,
      expect.objectContaining({ maxOutputRows: null }),
      2,
      2,
    );
  });
});

describe("preview safety", () => {
  it.each(["switch", "dismiss", "stay"])(
    "keeps a delayed Paste Special result on its original tab (%s)",
    async (action) => {
      vi.mocked(readText).mockResolvedValue("value");
      vi.mocked(api.previewPasteSpecial).mockResolvedValue({
        rows: 1,
        cols: 1,
        targetRow: 0,
        targetCol: 0,
        addedRows: 0,
        addedCols: 0,
        sample: [["first"]],
        headerChanges: [],
        warnings: [],
      });
      vi.mocked(api.applyPasteSpecial).mockResolvedValue({ ...tab, revision: 3 });
      const onClose = vi.fn();
      const { unmount } = render(createElement(PasteSpecialDialog, { onClose }));
      await screen.findByText("first");
      await finishWhileApplying(screen.getByText("Apply"), action, unmount);
      expect(onClose).toHaveBeenCalledTimes(action === "stay" ? 1 : 0);
    },
  );

  it.each(["switch", "dismiss", "stay"])(
    "keeps a completed repair on the tab that was previewed (%s)",
    async (action) => {
      vi.mocked(api.previewRepair).mockResolvedValue({
        revision: 2,
        cellsAffected: 1,
        rowsRemoved: 0,
        columnsRemoved: 0,
        fillValues: [],
        invalidNumeric: 0,
        examples: [],
      });
      vi.mocked(api.applyRepair).mockResolvedValue({ ...tab, revision: 3 });
      const onClose = vi.fn();
      const { unmount } = render(createElement(RepairDialog, { onClose }));
      fireEvent.click(screen.getByText("Amount"));
      fireEvent.click(screen.getByText("Preview"));
      await finishWhileApplying(await screen.findByText("Apply to 1 cell"), action, unmount);
      expect(onClose).toHaveBeenCalledTimes(action === "stay" ? 1 : 0);
    },
  );

  it.each(["switch", "dismiss", "stay"])(
    "keeps the reinterpreted dialect on the tab that was confirmed (%s)",
    async (action) => {
      vi.mocked(api.previewDialect).mockResolvedValue({
        sample: [],
        originalNumbers: [],
        headers: ["Amount"],
        duplicateHeaders: [],
        totalRows: 1,
        nCols: 1,
        nullTokenCells: 0,
        encoding: "UTF-8",
        effective: { delimiter: ",", quoteCharacter: '"' },
      });
      vi.mocked(api.applyDialect).mockResolvedValue({ ...tab, revision: 3 });
      const onClose = vi.fn();
      const { unmount } = render(createElement(DialectDialog, { onClose }));
      fireEvent.click(screen.getByText(/Discard my unsaved changes/));
      await act(async () => {
        fireEvent.click(screen.getByText("Preview"));
      });
      await finishWhileApplying(screen.getByText("Reinterpret file"), action, unmount);
      expect(onClose).toHaveBeenCalledTimes(action === "stay" ? 1 : 0);
    },
  );

  it("ignores outdated repair results when switching to row removal", async () => {
    const preview = {
      revision: 2,
      cellsAffected: 1,
      rowsRemoved: 0,
      columnsRemoved: 0,
      fillValues: [],
      invalidNumeric: 0,
      examples: [],
    };
    vi.mocked(api.previewRepair).mockResolvedValue(preview);
    render(createElement(RepairDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Amount"));
    fireEvent.click(screen.getByText("Preview"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "removeRows" } });
    await act(async () => {});
    expect(screen.getByText("Apply").hasAttribute("disabled")).toBe(true);
    vi.mocked(api.previewRepair).mockResolvedValue({
      ...preview,
      cellsAffected: 0,
      rowsRemoved: 1,
    });
    fireEvent.click(screen.getByText("Preview"));
    await screen.findByText("Remove 1 row");
  });

  it.each(["success", "error", "switch", "new edit"])(
    "protects a draft-only change during advanced import (%s)",
    async (outcome) => {
      useStore.setState({
        tabs: [
          { ...tab, dirty: false },
          { ...tab, id: 2 },
        ],
      });
      useStore.getState().setRecordDraftField(0, "pending");
      vi.mocked(api.previewDialect).mockResolvedValue({
        sample: [],
        originalNumbers: [],
        headers: ["Amount"],
        duplicateHeaders: [],
        totalRows: 1,
        nCols: 1,
        nullTokenCells: 0,
        encoding: "UTF-8",
        effective: { delimiter: ",", quoteCharacter: '"' },
      });
      if (outcome === "error") vi.mocked(api.applyDialect).mockRejectedValue("Import failed");
      else vi.mocked(api.applyDialect).mockResolvedValue({ ...tab, dirty: false, revision: 3 });
      render(createElement(StatusBar));
      render(createElement(DialectDialog, { onClose: vi.fn() }));
      expect(screen.getByText(/● unsaved/)).toBeTruthy();
      await act(async () => {
        fireEvent.click(screen.getByText("Preview"));
      });
      const apply = screen.getByText("Reinterpret file");
      expect(apply.hasAttribute("disabled")).toBe(true);
      fireEvent.click(screen.getByText(/Discard my unsaved changes/));
      await act(async () => {
        fireEvent.click(apply);
        if (outcome === "switch") {
          useStore.getState().setActive(2);
          useStore.getState().setRecordDraftField(0, "other");
        } else if (outcome === "new edit") {
          useStore.getState().setRecordDraftField(0, "new");
        }
      });
      if (outcome === "switch") {
        expect(useStore.getState().record.draft).toEqual({ 0: "other" });
        act(() => useStore.getState().setActive(1));
      }
      expect(useStore.getState().record.draft).toEqual(
        outcome === "error" ? { 0: "pending" } : outcome === "new edit" ? { 0: "new" } : {},
      );
    },
  );

  it("keeps the dirty-file confirmation bound to the previewed dialect and revision", async () => {
    vi.mocked(api.previewDialect).mockResolvedValue({
      sample: [],
      originalNumbers: [],
      headers: ["Amount"],
      duplicateHeaders: [],
      totalRows: 1,
      nCols: 1,
      nullTokenCells: 0,
      encoding: "UTF-8",
      effective: { delimiter: ",", quoteCharacter: '"' },
    });
    render(createElement(DialectDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Preview"));
    fireEvent.change(screen.getByLabelText("Delimiter"), { target: { value: "|" } });
    fireEvent.click(screen.getByText(/Discard my unsaved changes/));
    await act(async () => {});
    const apply = screen.getByText("Reinterpret file");
    expect(apply.hasAttribute("disabled")).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByText("Preview"));
    });
    expect(apply.hasAttribute("disabled")).toBe(false);
    act(() => useStore.setState({ tabs: [{ ...tab, revision: 3 }] }));
    expect(apply.hasAttribute("disabled")).toBe(true);
  });

  it("starts advanced import with the actual delimiter and header choice", async () => {
    useStore.setState({ tabs: [{ ...tab, delimiter: "\t", hasHeaderRow: false }] });
    vi.mocked(api.previewDialect).mockRejectedValue("preview cancelled");
    render(createElement(DialectDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Preview"));
    await screen.findByText("preview cancelled");
    expect(api.previewDialect).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ delimiter: "\t", headerRowIndex: null }),
    );
  });

  it("never offers another column's late conversion results", async () => {
    const c0: ColumnSchema = {
      columnId: "c0",
      name: "Amount",
      logicalType: "text",
      nullable: true,
      nullTokens: [],
      validationMode: "advisory",
    };
    const c1 = { ...c0, columnId: "c1", name: "Name" };
    const runSchemaConvertPreview = vi.fn(async (columnId: string) => ({
      columnId,
      counts: { valid: 1, invalid: 0, empty: 0, nullToken: 0, missing: 0 },
      changed: 1,
      samples: [],
      invalidSamples: [],
      scannedRows: 1,
      revision: 2,
      schemaRevision: 3,
    }));
    useStore.setState({
      tabs: [filtered],
      loadSchema: vi.fn(),
      runSchemaConvertPreview,
      schemaInfo: { schema: { columns: { c0, c1 } }, revision: 2, schemaRevision: 3 },
    });
    render(createElement(SchemaDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Preview conversion…"));
    fireEvent.click(screen.getByText("Name"));
    await act(async () => {});
    expect(runSchemaConvertPreview).toHaveBeenCalledWith("c0", 20);
    expect(screen.queryByText("Convert (one undo step)")).toBeNull();
    fireEvent.click(screen.getByText("Preview conversion…"));
    await screen.findByText("Convert (one undo step)");
    fireEvent.click(screen.getByLabelText(/Nullable/));
    expect(screen.queryByText("Convert (one undo step)")).toBeNull();
  });

  it("unlocks clean-data preview after changing the operation mid-request", async () => {
    vi.mocked(api.previewTransform).mockResolvedValue({
      affectedCells: 1,
      parseFailures: 0,
      examples: [],
      failureExamples: [],
      columnsInserted: [],
      columnsRemoved: [],
      appliesToAllRows: false,
      expectedRevision: 2,
    });
    render(createElement(TransformDialog, { onClose: vi.fn() }));
    fireEvent.click(screen.getByText("Preview"));
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "uppercase" } });
    await act(async () => {});
    expect(screen.getByText("Apply").hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Preview").hasAttribute("disabled")).toBe(false);
  });

  it("requires Excel settings to match the preview even during the debounce", () => {
    useStore.setState({
      excelImport: {
        path: "/a.xlsx",
        fileName: "a.xlsx",
        inspectJobId: null,
        inspectError: null,
        previewJobId: null,
        previewError: null,
        previewProcessed: 0,
        previewTotal: null,
        workbook: {
          sheets: [],
          tables: [{ name: "Table", sheet: "Data", columns: ["Amount"], rows: 1 }],
          namedRanges: [],
          warnings: [],
          has1904Epoch: false,
        },
        options: buildImportOptions({ kind: "table", name: "Table" }, defaultImportUi()),
        preview: {
          source: "Table",
          has1904Epoch: false,
          hasHeaderRow: true,
          columns: [{ name: "Amount", inferredType: "text", empty: 0, nonEmpty: 1 }],
          rowCount: 1,
          columnCount: 1,
          sampleRows: [],
          formulasWithoutCachedResults: 0,
          warnings: [],
        },
      },
    });
    render(createElement(ExcelOpenDialog));
    const button = screen.getByText("Import into a new document");
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByText("Trim blank rows"));
    expect(button.hasAttribute("disabled")).toBe(true);
  });
});

describe("batch recipes", () => {
  it("rejects a mixed valid and invalid key list instead of silently weakening deduplication", () => {
    render(createElement(RecipeDialog, { onClose: vi.fn() }));
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "deduplicate" } });
    const keys = screen.getByPlaceholderText(/dedupe key column/);
    fireEvent.change(keys, { target: { value: "1,wrong,3" } });
    fireEvent.click(screen.getByText("+ add step"));
    expect(screen.queryByText(/Deduplicate \(keep/)).toBeNull();
    expect(screen.getByText(/list the dedupe key/)).toBeTruthy();
    fireEvent.change(keys, { target: { value: "1,3" } });
    fireEvent.click(screen.getByText("+ add step"));
    expect(screen.getByText(/Deduplicate \(keep/)).toBeTruthy();
  });

  it("starts only one batch while validation is pending", async () => {
    vi.mocked(open).mockResolvedValueOnce("/data/a.csv").mockResolvedValueOnce("/output");
    vi.mocked(api.validateRecipeBatch).mockResolvedValue(undefined);
    vi.mocked(api.startRecipeBatch).mockResolvedValue(9);
    render(createElement(RecipeDialog, { onClose: vi.fn() }));
    await act(async () => {
      fireEvent.click(screen.getByText("Add files…"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Output folder…"));
    });
    const run = screen.getByText("Run batch");
    fireEvent.click(run);
    fireEvent.click(run);
    await act(async () => {});
    expect(api.startRecipeBatch).toHaveBeenCalledOnce();
  });
});
