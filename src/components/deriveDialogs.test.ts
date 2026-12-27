// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as api from "../lib/tauri";
import { useStore } from "../store/useStore";
import type { DocumentMeta, SemanticReport } from "../types";
import { AppendDialog } from "./AppendDialog";
import { ColumnMenu } from "./ColumnMenu";
import { DbExportDialog } from "./DbExportDialog";
import { GroupByDialog } from "./GroupByDialog";
import { ReshapeDialog } from "./ReshapeDialog";
import { SamplingDialog } from "./SamplingDialog";
import { SemanticDialog } from "./SemanticDialog";

vi.mock("../lib/tauri", () => ({
  dbExportPreview: vi.fn(),
  getSemanticReport: vi.fn(),
  previewAppend: vi.fn(),
  previewGroupBy: vi.fn(),
  previewReshape: vi.fn(),
  previewSample: vi.fn(),
  previewSemanticAction: vi.fn(),
  startGroupBy: vi.fn(),
  startSample: vi.fn(),
}));

const doc: DocumentMeta = {
  id: 1,
  path: "/a.csv",
  fileName: "a.csv",
  rowCount: 10,
  totalRowCount: 10,
  filtered: false,
  colCount: 3,
  headers: ["Email", "Name", "Price"],
  columnIds: ["a", "b", "c"],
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
const click = (text: string) => fireEvent.click(screen.getByText(text));
const disabled = (text: string) => screen.getByText(text).hasAttribute("disabled");
const onClose = vi.fn();

beforeEach(() => {
  useStore.setState({ tabs: [doc, { ...doc, id: 2, fileName: "b.csv" }], activeId: 1 });
});

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
  vi.resetAllMocks();
});

describe("derived documents", () => {
  beforeEach(() => {
    vi.mocked(api.previewAppend).mockResolvedValue({
      outputColumns: ["a"],
      projectedRows: 10,
      rowsEstimated: false,
      projectedIndexed: false,
      perInput: [],
    });
    vi.mocked(api.previewGroupBy).mockResolvedValue({
      outputColumns: ["a"],
      groupCount: 1,
      scannedRows: 10,
      invalidNumeric: 0,
      blankKeyRows: 0,
      sample: [],
    });
    vi.mocked(api.previewReshape).mockResolvedValue({
      outputColumns: 2000,
      projectedRows: 10,
      columnSample: [],
      duplicateCoordinates: 0,
      blanksOmitted: 0,
      overColumnLimit: true,
    });
    vi.mocked(api.previewSample).mockImplementation(async (_id, request) => ({
      seed: request.seed ?? 1,
      sourceFingerprint: "a",
      scope: "all",
      order: "sourceOrder",
      totalRows: 10,
      outputs: [],
      warnings: [],
      expectedRevision: 1,
    }));
  });

  it("requires a new append preview after changing an option or a selected document", async () => {
    render(createElement(AppendDialog, { onClose }));
    click("a.csv");
    click("Preview");
    click("Add source row column");
    await act(async () => {});
    expect(api.previewAppend).toHaveBeenCalledOnce();
    expect(disabled("Append into a new document")).toBe(true);
    await act(async () => {
      click("Preview");
    });
    expect(disabled("Append into a new document")).toBe(false);
    act(() => useStore.setState({ tabs: [{ ...doc, revision: 2 }] }));
    expect(disabled("Append into a new document")).toBe(true);
  });

  it("does not use outdated group counts or launch duplicate requests", async () => {
    vi.mocked(api.startGroupBy).mockResolvedValue({ jobId: 30, docId: 3 });
    render(createElement(GroupByDialog, { onClose }));
    click("Preview");
    click("Case-insensitive grouping");
    await act(async () => {});
    expect(disabled("Group into a new document")).toBe(true);
    await act(async () => {
      click("Preview");
    });
    click("Group into a new document");
    expect(screen.getByText(/Group into a new document|Grouping…/).hasAttribute("disabled")).toBe(
      true,
    );
    await act(async () => {});
    expect(api.startGroupBy).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ normalizedGrouping: true }),
      1,
    );
    expect(state().derive?.jobId).toBe(30);
  });

  it("drops a late reshape warning and clears large-output consent on a tab switch", async () => {
    render(createElement(ReshapeDialog, { onClose }));
    click("transpose");
    click("Preview");
    click("pivot");
    await act(async () => {});
    expect(screen.queryByText(/columns — confirm/)).toBeNull();
    click("transpose");
    await act(async () => {
      click("Preview");
    });
    fireEvent.click(screen.getByText(/columns — confirm/));
    expect(disabled("Reshape into a new document")).toBe(false);
    act(() => state().setActive(2));
    expect(disabled("Reshape into a new document")).toBe(true);
  });

  it.each([
    ["append", AppendDialog],
    ["group by", GroupByDialog],
    ["reshape", ReshapeDialog],
  ] as const)("protects the active join from a second job in %s", (_name, Dialog) => {
    state().trackDerive(33, 3, "join");
    render(createElement(Dialog, { onClose }));
    if (Dialog === AppendDialog) click("a.csv");
    if (Dialog === ReshapeDialog) click("transpose");
    expect(disabled("Preview")).toBe(true);
    expect(screen.queryByText("Cancel")).toBeNull();
  });

  it("does not let delayed counts revert the seed or enable an unpreviewed export", async () => {
    render(createElement(SamplingDialog, { onClose }));
    const seed = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(seed, { target: { value: "123" } });
    click("Preview counts");
    fireEvent.change(seed, { target: { value: "456" } });
    await act(async () => {});
    expect(seed.value).toBe("456");
    expect(disabled("Sample into a new document")).toBe(true);
    await act(async () => {
      click("Preview counts");
    });
    expect(disabled("Sample into a new document")).toBe(false);
    act(() => state().setActive(2));
    expect(disabled("Sample into a new document")).toBe(true);
  });

  it("disables sample submission while waiting for the native job id", async () => {
    vi.mocked(api.startSample).mockResolvedValue({ jobId: 34, docIds: [4] });
    render(createElement(SamplingDialog, { onClose }));
    await act(async () => {
      click("Preview counts");
    });
    click("Sample into a new document");
    expect(screen.getByText(/Sample into a new document|Running…/).hasAttribute("disabled")).toBe(
      true,
    );
    await act(async () => {});
    expect(state().sample?.jobId).toBe(34);
  });
});

describe("semantic actions", () => {
  const report: SemanticReport = {
    revision: 1,
    scannedRows: 10,
    sampled: false,
    threshold: 0.85,
    columns: [
      {
        column: 0,
        detected: "email",
        bestCandidate: "email",
        confidence: 1,
        matching: 10,
        conflicting: 0,
        nonBlank: 10,
      },
    ],
  };
  beforeEach(() => {
    vi.mocked(api.previewSemanticAction).mockResolvedValue({
      affected: 10,
      examples: [],
      newColumn: null,
    });
    vi.mocked(api.getSemanticReport).mockResolvedValue(report);
    useStore.setState({ semantic: { ...state().semantic, report } });
  });

  it("retires pending actions when the user changes the column type", async () => {
    render(createElement(SemanticDialog, { onClose }));
    click("Normalize…");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "url" } });
    await act(async () => {});
    expect(screen.queryByText("Apply (one undo step)")).toBeNull();
  });

  it("retires a reviewed action when another document has the same revision", async () => {
    render(createElement(SemanticDialog, { onClose }));
    await act(async () => {
      click("Normalize…");
    });
    expect(disabled("Apply (one undo step)")).toBe(false);
    act(() => {
      state().setActive(2);
      useStore.setState({ semantic: { ...state().semantic, report: { ...report } } });
    });
    expect(screen.queryByText("Apply (one undo step)")).toBeNull();
  });

  it("keeps follow documents read-only", () => {
    useStore.setState({ tabs: [{ ...doc, follow: true }] });
    render(createElement(SemanticDialog, { onClose }));
    expect(disabled("Normalize…")).toBe(true);
  });
});

it("freezes through the displayed column after hiding and reordering", () => {
  useStore.setState({
    columnLayout: { hiddenColumnIds: ["b"], pinnedColumnIds: [], columnOrder: ["c", "a"] },
  });
  render(
    createElement(ColumnMenu, {
      state: { col: 2, x: 10, y: 20 },
      headers: doc.headers,
      columnIds: doc.columnIds,
      onClose,
    }),
  );
  click("Freeze up to here");
  expect(state().frozenColumnCount).toBe(1);
});

it("locks the database form while the native export is starting", async () => {
  vi.mocked(api.dbExportPreview).mockResolvedValue({
    revision: 1,
    tableExists: false,
    targetRows: null,
    columns: [],
    blocking: [],
    failures: [],
    failureCount: 0,
    rowsScanned: 10,
    scanComplete: true,
  });
  await state().openDbExport();
  const st = state().dbExport!;
  useStore.setState({
    dbExport: { ...st, form: { ...st.form, path: "/data.sqlite" }, starting: true },
  });
  render(createElement(DbExportDialog));
  expect(disabled("Starting…")).toBe(true);
  expect(screen.getByRole("textbox").matches(":disabled")).toBe(true);
});
