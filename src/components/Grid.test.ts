// @vitest-environment jsdom
import { CompactSelection, type GridSelection } from "@glideapps/glide-data-grid";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as api from "../lib/tauri";
import { useStore } from "../store/useStore";
import type { CellRect, DocumentMeta, HighlightRule } from "../types";
import { Grid } from "./Grid";
import { PasteSpecialDialog } from "./PasteSpecialDialog";

type GridProps = {
  columns: { icon?: string }[];
  headerIcons: Record<string, (p: { fgColor: string }) => string>;
  gridSelection: GridSelection;
  highlightRegions?: readonly { range: CellRect }[];
  onGridSelectionChange: (selection: GridSelection) => void;
  onVisibleRegionChanged: (r: CellRect) => void;
  onCellEdited: (cell: [number, number], edit: { kind: string; data: string }) => void;
  onPaste: (cell: [number, number], values: string[][]) => boolean;
  onCellsEdited: (
    items: { location: [number, number]; value: { kind: string; data: string } }[],
  ) => boolean;
  getCellContent: (cell: [number, number]) => {
    kind: string;
    data?: string;
    contentAlign?: string;
    allowOverlay: boolean;
    themeOverride?: unknown;
  };
  getRowThemeOverride: (row: number) => unknown;
  getCellsForSelection: (r: CellRect) => () => Promise<{ data: string }[][]>;
  fillHandle: boolean;
  onFillPattern?: (event: {
    patternSource: CellRect;
    fillDestination: CellRect;
    preventDefault: () => void;
  }) => void;
};

const editor = vi.hoisted(() => ({
  props: {} as GridProps,
  scrollTo: vi.fn(),
  updateCells: vi.fn(),
}));

vi.mock("@glideapps/glide-data-grid", async (importOriginal) => {
  const { forwardRef, useImperativeHandle, createElement } = await import("react");
  const { CompactSelection } = await importOriginal<typeof import("@glideapps/glide-data-grid")>();
  return {
    DataEditor: forwardRef((props: GridProps, ref) => {
      editor.props = props;
      useImperativeHandle(ref, () => editor);
      return createElement("canvas", { tabIndex: 0, role: "grid" });
    }),
    CompactSelection,
    GridCellKind: { Text: "text", Loading: "loading" },
  };
});
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: vi.fn(), writeText: vi.fn() }));
vi.mock("../lib/tauri", () => ({
  find: vi.fn(),
  columnKinds: vi.fn(),
  columnSummaries: vi.fn(),
  getRows: vi.fn(),
  displayRecords: vi.fn(),
  highlightWindow: vi.fn(),
  paste: vi.fn(),
  fillPattern: vi.fn(),
  setCell: vi.fn(),
  setCells: vi.fn(),
  copyAs: vi.fn(),
  previewPasteSpecial: vi.fn(),
  applyPasteSpecial: vi.fn(),
}));

const meta: DocumentMeta = {
  id: 1,
  fileName: "sheet.csv",
  path: "/sheet.csv",
  dirty: false,
  canRedo: false,
  canUndo: false,
  revision: 2,
  backing: "editable",
  archive: null,
  filtered: false,
  totalRowCount: 10000,
  rowCount: 10000,
  headers: ["a", "secret", "c"],
  columnIds: ["c0", "c1", "c2"],
  colCount: 3,
  hasHeaderRow: true,
  delimiter: ",",
  encoding: "UTF-8",
  hadBom: false,
  lineEnding: "lf",
};
const rect = { x: 0, y: 0, width: 2, height: 1 };
const layout = { pinnedColumnIds: ["c2"], hiddenColumnIds: ["c1"], columnOrder: [] };
const rule: HighlightRule = {
  id: "1",
  name: "Blank",
  priority: 1,
  enabled: true,
  condition: { type: "blank" },
  target: { type: "cell" },
  decoration: { tone: "info", emphasis: "normal", textStyle: "normal" },
};

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

beforeEach(() => {
  vi.mocked(api.columnKinds).mockResolvedValue(["text", "bool", "number"]);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("X11; Linux x86_64");
  vi.mocked(api.getRows).mockImplementation(async (_id, start) => ({
    start,
    rows: [["A", "hidden", "C"]],
    dirty: [[false, false, false]],
  }));
  vi.mocked(api.displayRecords).mockResolvedValue([0]);
  vi.mocked(api.highlightWindow).mockImplementation(async (_id, start) => ({
    start,
    revision: 2,
    cells: [],
  }));
  vi.mocked(api.paste).mockResolvedValue(meta);
  vi.mocked(api.applyPasteSpecial).mockResolvedValue({ ...meta, revision: 3, dirty: true });
  vi.mocked(api.copyAs).mockResolvedValue("C\tA\n");
  vi.mocked(writeText).mockResolvedValue(undefined);
  useStore.setState({
    activeId: 1,
    tabs: [meta],
    columnLayout: layout,
    selectionRect: rect,
    setScrollPosition: vi.fn(),
    loadSchema: vi.fn(),
    loadDictionary: vi.fn(),
    loadAnnotations: vi.fn(),
    loadHighlightRules: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  useStore.setState(useStore.getInitialState(), true);
});

async function mount(tab = meta) {
  await act(async () => {
    render(createElement(Grid, { meta: tab, dataVersion: 1, dark: false }));
  });
  const grid = screen.getByRole("grid");
  grid.focus();
  return grid;
}

it("marks the active hit inside the search range without changing the selection", async () => {
  await mount();
  const find = {
    ...useStore.getState().find,
    open: true,
    query: "match",
    inSelection: true,
    matches: { stride: 3, cells: [0, 2] },
    resultFor: { revision: 2, rect, layout },
  };
  act(() => useStore.setState({ find }));
  expect(editor.props.highlightRegions?.[0].range).toEqual({ x: 1, y: 0, width: 1, height: 1 });
  act(() => useStore.getState().gotoMatch(1));
  expect(editor.props.highlightRegions?.[0].range).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  expect(useStore.getState().selectionRect).toBe(rect);
  act(() => useStore.getState().setSelection({ ...rect, y: 1 }, [1], [0, 2]));
  expect(editor.props.highlightRegions).toBeUndefined();
  act(() => useStore.getState().setFindOpen(false));
  expect(editor.props.highlightRegions).toBeUndefined();
});

it("preserves a scoped search rectangle and targets the displayed column on an ordinary hit", async () => {
  await mount();
  const find = { ...useStore.getState().find, matches: [{ row: 0, col: 2 }] };
  act(() =>
    useStore.setState({
      find: {
        ...find,
        reveal: find.matches[0],
        inSelection: true,
        resultFor: { revision: 2, rect, layout },
      },
    }),
  );
  expect(useStore.getState().selectionRect).toBe(rect);
  act(() =>
    useStore.setState({
      find: {
        ...find,
        matches: [...find.matches],
        reveal: { ...find.matches[0] },
        inSelection: false,
        resultFor: { revision: 2, rect: null, layout: null },
      },
    }),
  );
  expect(useStore.getState().selectionRect).toEqual({ ...rect, width: 1 });
  expect(useStore.getState().displayColToPhysical(0)).toBe(2);
});

it("refreshes search hits in place after edits and only scrolls on explicit navigation", async () => {
  await mount();
  const s = useStore.getState();
  vi.mocked(api.find)
    .mockResolvedValueOnce({ stride: 3, cells: [2, 8] })
    .mockResolvedValueOnce({ stride: 3, cells: [2, 5, 8] })
    .mockResolvedValueOnce([{ row: 3, col: 2 }]);
  await act(async () => {
    s.updateFind({ open: true, query: "match" });
    await s.runFind();
  });
  expect(useStore.getState().selectionRect).toEqual({ ...rect, width: 1 });
  act(() => s.gotoMatch(1));
  expect(useStore.getState().selectionRect?.y).toBe(2);
  const away = { x: 1, y: 500, width: 1, height: 1 };
  act(() => {
    s.setSelection(away, [], []);
    useStore.setState({ tabs: [{ ...meta, revision: 3 }] });
  });
  editor.scrollTo.mockClear();
  await act(async () => s.runFind());
  expect(editor.scrollTo).not.toHaveBeenCalled();
  expect(useStore.getState().selectionRect).toEqual(away);
  expect(useStore.getState().find.index).toBe(2);
  expect(editor.props.highlightRegions?.[0].range.y).toBe(2);
  act(() => s.gotoMatch(-1));
  expect(editor.scrollTo).toHaveBeenCalledOnce();
  expect(useStore.getState().selectionRect?.y).toBe(1);
  await act(async () => {
    s.updateFind({ query: "unique" });
    await s.runFind();
  });
  editor.scrollTo.mockClear();
  act(() => s.gotoMatch(1));
  expect(editor.scrollTo).toHaveBeenCalledOnce();
  expect(useStore.getState().selectionRect?.y).toBe(3);
});

it("loads only badge types and ignores a slower response for a previous revision", async () => {
  vi.useFakeTimers();
  try {
    const wait = gate();
    vi.mocked(api.columnKinds).mockImplementationOnce(async () => {
      await wait.wait;
      return ["bool", "text", "date"];
    });
    const { rerender } = render(createElement(Grid, { meta, dataVersion: 1, dark: false }));
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(api.columnKinds).toHaveBeenCalledWith(meta.id, 2);
    rerender(createElement(Grid, { meta: { ...meta, revision: 3 }, dataVersion: 1, dark: false }));
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(api.columnKinds).toHaveBeenLastCalledWith(meta.id, 3);
    expect(editor.props.columns[0].icon).toBe("ceesveeNumber");
    await act(async () => wait.release());
    expect(editor.props.columns[0].icon).toBe("ceesveeNumber");
    expect(api.columnSummaries).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("drops a resolved badge and alignment immediately on a same-width revision", async () => {
  vi.useFakeTimers();
  try {
    const { rerender } = render(createElement(Grid, { meta, dataVersion: 1, dark: false }));
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(editor.props.columns[0].icon).toBe("ceesveeNumber");
    expect(editor.props.getCellContent([0, 0]).contentAlign).toBe("right");
    vi.mocked(api.columnKinds).mockResolvedValueOnce(["text", "bool", "date"]);
    rerender(createElement(Grid, { meta: { ...meta, revision: 3 }, dataVersion: 1, dark: false }));
    expect(editor.props.columns[0].icon).toBeUndefined();
    expect(editor.props.getCellContent([0, 0]).contentAlign).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(editor.props.columns[0].icon).toBe("ceesveeDate");
  } finally {
    vi.useRealTimers();
  }
});

function select(
  range?: CellRect,
  rows = CompactSelection.empty(),
  columns = CompactSelection.empty(),
) {
  act(() =>
    editor.props.onGridSelectionChange({
      rows,
      columns,
      current: range ? { cell: [range.x, range.y], range, rangeStack: [] } : undefined,
    }),
  );
}

it("expands a million rows once for ranges, markers, and overlapping selections", async () => {
  await mount({ ...meta, rowCount: 1_000_000, totalRowCount: 1_000_000 });
  const expand = vi.spyOn(CompactSelection.prototype, "toArray");
  const expectAllRows = () => {
    const { selectedRows } = useStore.getState();
    expect(selectedRows).toHaveLength(1_000_000);
    expect(selectedRows.every((row, index) => row === index)).toBe(true);
  };
  select({ ...rect, height: 1_000_000 });
  expectAllRows();
  select(undefined, CompactSelection.empty().add([0, 1_000_000]));
  expectAllRows();
  expect(useStore.getState().selectedCols).toEqual([]);
  select({ ...rect, y: 500_000, height: 500_000 }, CompactSelection.empty().add([0, 600_000]));
  expectAllRows();
  expect(useStore.getState().selectedCols).toEqual([0, 2]);
  expect(expand).not.toHaveBeenCalled();
});

it("preserves disjoint markers and active ranges in display order with physical columns", async () => {
  await mount();
  const rows = CompactSelection.empty().add(11).add([1, 4]).add(7);
  const columns = CompactSelection.empty().add(0);
  const range = { x: 1, y: 2, width: 1, height: 4 };
  select(range, rows, columns);
  expect(useStore.getState().selectedRows).toEqual([1, 2, 3, 4, 5, 7, 11]);
  expect(useStore.getState().selectedCols).toEqual([0, 2]);
  expect(useStore.getState().selectionRect).toEqual(range);
  expect(editor.props.gridSelection.rows).toBe(rows);
  expect(editor.props.gridSelection.columns).toBe(columns);
  select(undefined, rows, columns);
  expect(useStore.getState().selectedRows).toEqual([1, 2, 3, 7, 11]);
  expect(useStore.getState().selectedCols).toEqual([2]);
  expect(useStore.getState().selectionRect).toBeNull();
  select();
  expect(useStore.getState().selectedRows).toEqual([]);
  expect(useStore.getState().selectedCols).toEqual([]);
});

it("skips repeated single-cell publications but respects new layouts and modifier selections", async () => {
  await mount();
  const cell = { ...rect, width: 1 };
  select(cell);
  const first = useStore.getState();
  expect(first.selectedRows).toEqual([0]);
  expect(first.selectedCols).toEqual([2]);
  select({ ...cell });
  expect(useStore.getState()).toBe(first);
  const rangeStack = [{ ...cell, y: 7 }];
  act(() =>
    editor.props.onGridSelectionChange({
      ...editor.props.gridSelection,
      current: { cell: [0, 0], range: cell, rangeStack },
    }),
  );
  expect(editor.props.gridSelection.current?.rangeStack).toBe(rangeStack);
  act(() => useStore.setState({ columnLayout: null }));
  select(cell);
  expect(useStore.getState().selectedCols).toEqual([0]);
  select(cell, CompactSelection.empty().add(2), CompactSelection.empty().add(1));
  expect(useStore.getState().selectedRows).toEqual([0, 2]);
  expect(useStore.getState().selectedCols).toEqual([0, 1]);
  select(cell);
  expect(useStore.getState().selectedRows).toEqual([0]);
  expect(useStore.getState().selectedCols).toEqual([0]);
});

it("supplies standalone SVG images for every detected and declared column type", async () => {
  await mount();
  const parser = new DOMParser();
  for (const icon of Object.values(editor.props.headerIcons)) {
    const svg = parser.parseFromString(icon({ fgColor: "#333" }), "image/svg+xml").documentElement;
    expect(svg.localName).toBe("svg");
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
  }
});

it("keeps copy and paste mapped to the layout in which they started", async () => {
  await mount();
  const read = editor.props.getCellsForSelection(rect);
  editor.props.onPaste([0, 0], [["foo", "bar"]]);
  expect(api.paste).toHaveBeenCalledWith(1, 0, 0, [["foo", "bar"]], [2, 0], 2);
  await act(async () => useStore.setState({ columnLayout: null }));
  expect((await read())[0].map((cell) => cell.data)).toEqual(["C", "A"]);
});

it("keeps a followed file read-only for paste, fill and overlay editing", async () => {
  const grid = await mount({ ...meta, follow: true });
  expect(editor.props.getCellContent([0, 0]).allowOverlay).toBe(false);
  expect(editor.props.fillHandle).toBe(false);
  editor.props.onPaste([0, 0], [["forbidden"]]);
  fireEvent.keyDown(grid, { key: "v", ctrlKey: true });
  expect(readText).not.toHaveBeenCalled();
  expect(api.paste).not.toHaveBeenCalled();
});

it("guards even a one-cell drag fill before an intervening sort can redirect it", async () => {
  await mount();
  const original = editor.props;
  const source = { ...rect, width: 1 };
  const destination = { ...source, height: 2 };
  vi.mocked(api.getRows).mockClear();
  const save = gate();
  vi.mocked(api.fillPattern).mockImplementationOnce(async () => {
    await save.wait;
    throw new Error("stale revision");
  });
  const preventDefault = vi.fn();
  original.onFillPattern?.({ patternSource: source, fillDestination: destination, preventDefault });
  const pending = useStore.getState().pendingCellEdits();
  await act(async () => {
    useStore.setState({ tabs: [{ ...meta, revision: 3, viewSorted: true }] });
    save.release();
    await pending;
  });
  expect(api.setCell).not.toHaveBeenCalled();
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(api.getRows).not.toHaveBeenCalled();
  expect(api.fillPattern).toHaveBeenCalledExactlyOnceWith(1, source, destination, [2], 2);
  expect(await pending).toBe(false);
  expect(useStore.getState().error).toContain("stale revision");
  expect(useStore.getState().tabs[0].revision).toBe(3);
});

it("fills a large projected range without bringing the pattern through the grid", async () => {
  await mount();
  vi.mocked(api.fillPattern).mockResolvedValue({ ...meta, revision: 3, dirty: true });
  const destination = { ...rect, height: 10000 };
  const preventDefault = vi.fn();
  await act(async () => {
    editor.props.onFillPattern?.({
      patternSource: rect,
      fillDestination: destination,
      preventDefault,
    });
    expect(await useStore.getState().pendingCellEdits()).toBe(true);
  });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(api.fillPattern).toHaveBeenCalledExactlyOnceWith(1, rect, destination, [2, 0], 2);
  expect(api.setCells).not.toHaveBeenCalled();
  expect(useStore.getState().tabs[0].dirty).toBe(true);
});

it("sends a multi-cell fill or delete as one validated edit in physical column order", async () => {
  await mount();
  vi.mocked(api.setCells).mockResolvedValue({ ...meta, revision: 3, dirty: true });
  const first = { location: [0, 1] as [number, number], value: { kind: "text", data: "abc" } };
  expect(editor.props.onCellsEdited([first])).toBe(false);
  await act(async () => {
    expect(
      editor.props.onCellsEdited([first, { location: [1, 1], value: { kind: "text", data: "" } }]),
    ).toBe(true);
  });
  expect(api.setCells).toHaveBeenCalledExactlyOnceWith(
    1,
    [
      [1, 2, "abc"],
      [1, 0, ""],
    ],
    2,
  );
  expect(useStore.getState().tabs[0].revision).toBe(3);
});

it("never shows a partially accepted fill after a schema error", async () => {
  await mount();
  vi.mocked(api.setCells).mockRejectedValue("Invalid column value");
  const value = { kind: "text", data: "invalid" };
  await act(async () => {
    expect(
      editor.props.onCellsEdited([
        { location: [0, 0], value },
        { location: [1, 0], value },
      ]),
    ).toBe(true);
  });
  expect(useStore.getState().error).toBe("Invalid column value");
  expect(editor.props.getCellContent([0, 0]).data).toBe("C");
  expect(useStore.getState().tabs[0].dirty).toBe(false);
});

it("uses the Linux clipboard once and clears a cut only when the copy succeeds", async () => {
  const grid = await mount();
  vi.mocked(writeText).mockRejectedValueOnce("Clipboard error");
  await act(async () => {
    fireEvent.keyDown(grid, { key: "x", ctrlKey: true });
  });
  expect(useStore.getState().error).toBe("Clipboard error");
  expect(api.paste).not.toHaveBeenCalled();
  expect(api.applyPasteSpecial).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.keyDown(grid, { key: "x", ctrlKey: true });
  });
  expect(api.copyAs).toHaveBeenLastCalledWith(1, [0], [2, 0], false, { type: "tsv" });
  expect(writeText).toHaveBeenLastCalledWith("C\tA");
  expect(api.applyPasteSpecial).toHaveBeenCalledExactlyOnceWith(
    1,
    '""',
    { mode: "overwrite", repeatToFill: true, columns: [2, 0] },
    0,
    0,
    1,
    2,
    2,
  );
  expect(useStore.getState().tabs[0].dirty).toBe(true);
});

it.each(["fill", "cut", "paste"])(
  "tracks an in-flight %s until the grid has the result",
  async (kind) => {
    const grid = await mount();
    let resolve!: (tab: DocumentMeta) => void;
    const request = new Promise<DocumentMeta>((done) => {
      resolve = done;
    });
    vi.mocked(api.setCells).mockReturnValue(request);
    vi.mocked(api.applyPasteSpecial).mockReturnValue(request);
    vi.mocked(api.paste).mockReturnValue(request);
    vi.mocked(readText).mockResolvedValue("one\ttwo");
    const value = { kind: "text", data: "new" };
    if (kind === "fill")
      editor.props.onCellsEdited([
        { location: [0, 0], value },
        { location: [1, 0], value },
      ]);
    else fireEvent.keyDown(grid, { key: kind === "cut" ? "x" : "v", ctrlKey: true });
    const pending = useStore.getState().pendingCellEdits();
    expect(pending).toBeDefined();
    expect(useStore.getState().pendingCellEdits(2)).toBeUndefined();
    await act(async () => {
      resolve({ ...meta, revision: 3, dirty: true });
      expect(await pending).toBe(true);
    });
    expect(useStore.getState().tabs[0].dirty).toBe(true);
    expect(useStore.getState().pendingCellEdits()).toBeUndefined();
  },
);

it("blocks an immediate save when the Linux clipboard paste fails validation", async () => {
  const grid = await mount();
  vi.mocked(readText).mockResolvedValue("bad");
  vi.mocked(api.paste).mockRejectedValue("Invalid value");
  await act(async () => {
    fireEvent.keyDown(grid, { key: "v", ctrlKey: true });
    expect(await useStore.getState().pendingCellEdits()).toBe(false);
  });
  expect(useStore.getState().error).toBe("Invalid value");
  expect(useStore.getState().tabs[0].dirty).toBe(false);
});

it("prevents a delayed copy from cutting or overwriting the clipboard in another tab", async () => {
  const grid = await mount();
  await act(async () => {
    fireEvent.keyDown(grid, { key: "x", ctrlKey: true });
    useStore.setState({ activeId: 2 });
  });
  expect(api.applyPasteSpecial).not.toHaveBeenCalled();
  expect(writeText).not.toHaveBeenCalled();
});

it("discards delayed clipboard reads on a tab switch", async () => {
  const grid = await mount();
  vi.mocked(readText).mockResolvedValue("a,b\tc");
  await act(async () => {
    fireEvent.keyDown(grid, { key: "v", ctrlKey: true });
  });
  expect(api.paste).toHaveBeenCalledExactlyOnceWith(1, 0, 0, "a,b\tc", [2, 0], 2);
  await act(async () => {
    fireEvent.keyDown(grid, { key: "v", ctrlKey: true });
    useStore.setState({ activeId: 2 });
  });
  expect(api.paste).toHaveBeenCalledTimes(1);
});

it("discards delayed Linux pastes after changing the selected row marker", async () => {
  const grid = await mount();
  vi.mocked(readText).mockResolvedValue("a,b\tc");
  act(() => useStore.setState({ selectionRect: null, selectedRows: [1] }));
  await act(async () => {
    fireEvent.keyDown(grid, { key: "v", ctrlKey: true });
    useStore.setState({ selectedRows: [2] });
  });
  expect(readText).toHaveBeenCalledOnce();
  expect(api.paste).not.toHaveBeenCalled();
});

it.each([
  { filtered: false, viewSorted: false, record: 0 },
  { filtered: true, viewSorted: false, record: 83 },
  { filtered: false, viewSorted: true, record: 42 },
])(
  "keeps annotations mapped to the source with $filtered filter and $viewSorted sort",
  async ({ filtered, viewSorted, record }) => {
    vi.mocked(api.getRows).mockResolvedValue({
      start: 0,
      rows: [["A", "hidden", "C"]],
      dirty: [],
      records: filtered || viewSorted ? [record] : undefined,
    });
    useStore.setState({
      annotationsView: {
        annotationsRevision: 1,
        revision: 2,
        tags: [],
        matched: 1,
        ambiguous: 0,
        orphaned: 0,
        entries: [
          {
            handle: 1,
            status: "matched",
            record,
            anchorKind: "record",
            star: true,
            flag: false,
            createdMs: 0,
            updatedMs: 0,
          },
        ],
      },
    });
    await mount({ ...meta, filtered, viewSorted });
    expect(editor.props.getRowThemeOverride(0)).toBeDefined();
    expect(api.displayRecords).not.toHaveBeenCalled();
  },
);

it("bounds calls during 12 viewport jumps behind a slow backend and serves the latest view first", async () => {
  const backend = gate();
  useStore.setState({ highlight: { ...useStore.getState().highlight, rules: [rule] } });
  vi.mocked(api.getRows).mockImplementation(async (_id, start) => {
    await backend.wait;
    return { start, rows: [["A", "hidden", "C"]], dirty: [[false, false, false]] };
  });
  vi.mocked(api.highlightWindow).mockImplementation(async (_id, start) => {
    await backend.wait;
    return { start, revision: 2, cells: [] };
  });
  await mount();
  for (let y = 800; y <= 9600; y += 800) {
    editor.props.onVisibleRegionChanged({ x: 0, y, width: 2, height: 12 });
  }
  const calls = () => ({
    rows: vi.mocked(api.getRows).mock.calls.length,
    records: vi.mocked(api.displayRecords).mock.calls.length,
    highlights: vi.mocked(api.highlightWindow).mock.calls.length,
  });
  const pending = calls();
  await act(async () => backend.release());
  expect({ pending, total: calls() }).toEqual({
    pending: { rows: 2, records: 0, highlights: 2 },
    total: { rows: 5, records: 0, highlights: 5 },
  });
  for (const fn of [api.getRows, api.highlightWindow]) {
    expect(
      vi
        .mocked(fn)
        .mock.calls.map(([, start]) => start)
        .slice(0, 3),
    ).toEqual([0, 800, 9600]);
  }
  expect(editor.props.getCellContent([0, 800]).kind).toBe("loading");
  expect(editor.props.getCellContent([0, 9600]).data).toBe("C");
  expect(editor.updateCells).toHaveBeenCalledOnce();
});

it("limits fetched cells for very wide sheets and repaints the visible and frozen columns", async () => {
  const columnIds = Array.from({ length: 2048 }, (_, index) => "c" + index);
  vi.mocked(api.getRows).mockImplementation(async (_id, start, count) => ({
    start,
    rows: Array.from({ length: count }, () => columnIds),
    dirty: Array.from({ length: count }, () => []),
  }));
  await mount({ ...meta, colCount: columnIds.length, columnIds, headers: columnIds });
  editor.updateCells.mockClear();
  await act(async () => {
    editor.props.onVisibleRegionChanged({ x: 1000, y: 0, width: 6, height: 20 });
  });
  const cells = vi
    .mocked(api.getRows)
    .mock.calls.reduce((n, [, , count]) => n + count * columnIds.length, 0);
  expect(cells).toBeLessThanOrEqual(98304);
  expect(editor.updateCells).toHaveBeenCalledOnce();
  const [updates] = editor.updateCells.mock.calls[0];
  expect(updates).toHaveLength(4 * 7);
  expect(updates).toContainEqual({ cell: [0, 16] });
  expect(updates).toContainEqual({ cell: [1005, 19] });
});

it("ignores a pending page after invalidation and reloads the same rows", async () => {
  const backend = gate();
  vi.mocked(api.getRows).mockImplementationOnce(async () => {
    await backend.wait;
    return { start: 0, rows: [["old"]], dirty: [[true]] };
  });
  const view = render(createElement(Grid, { meta, dataVersion: 1, dark: false }));
  await act(async () => view.rerender(createElement(Grid, { meta, dataVersion: 2, dark: false })));
  expect(editor.props.getCellContent([0, 0]).data).toBe("C");
  await act(async () => backend.release());
  expect(editor.props.getCellContent([0, 0]).data).toBe("C");
});

it("paints the first optimistic edit after a compact clean page and clears it on undo", async () => {
  vi.mocked(api.getRows).mockImplementation(async () => ({
    start: 0,
    rows: [["A", "hidden", "C"]],
    dirty: [],
  }));
  vi.mocked(api.setCell).mockResolvedValue({ ...meta, revision: 3, dirty: true });
  const view = render(createElement(Grid, { meta, dataVersion: 1, dark: false }));
  await act(async () => {});
  expect(editor.props.getCellContent([0, 0]).themeOverride).toBeUndefined();
  await act(async () => editor.props.onCellEdited([0, 0], { kind: "text", data: "edited" }));
  expect(api.setCell).toHaveBeenCalledExactlyOnceWith(1, 0, 2, "edited");
  expect(editor.props.getCellContent([0, 0]).themeOverride).toBeDefined();
  expect(editor.props.getCellContent([1, 0]).themeOverride).toBeUndefined();
  await act(async () => view.rerender(createElement(Grid, { meta, dataVersion: 2, dark: false })));
  expect(editor.props.getCellContent([0, 0]).themeOverride).toBeUndefined();
  expect(editor.props.getCellContent([0, 0]).data).toBe("C");
});

it("allows a failed page to be requested again without repeating the same scroll update", async () => {
  vi.mocked(api.getRows).mockRejectedValueOnce("Read failed");
  await mount();
  expect(useStore.getState().error).toBe("Read failed");
  await act(async () => editor.props.onVisibleRegionChanged(rect));
  await act(async () => editor.props.onVisibleRegionChanged(rect));
  expect(editor.props.getCellContent([0, 0]).data).toBe("C");
  expect(vi.mocked(api.getRows).mock.calls.filter(([, start]) => start === 0)).toHaveLength(2);
  expect(useStore.getState().setScrollPosition).toHaveBeenCalledOnce();
});

it("ignores decorations from an old ruleset while the same rows stay visible", async () => {
  const backend = gate();
  useStore.setState({ highlight: { ...useStore.getState().highlight, rules: [rule] } });
  vi.mocked(api.highlightWindow).mockImplementationOnce(async () => {
    await backend.wait;
    return {
      start: 0,
      revision: 2,
      cells: [{ row: 0, col: 2, ruleId: rule.id, decoration: rule.decoration }],
    };
  });
  await mount();
  await act(async () => useStore.setState({ highlightVersion: 1 }));
  await act(async () => backend.release());
  expect(editor.props.getCellContent([0, 0]).themeOverride).toBeUndefined();
  expect(api.getRows).toHaveBeenCalledOnce();
  expect(api.highlightWindow).toHaveBeenCalledTimes(2);
});

it("does not surface errors or start queued requests after unmount", async () => {
  const backend = gate();
  vi.mocked(api.getRows).mockImplementation(async () => {
    await backend.wait;
    throw new Error("Closed document");
  });
  const view = render(createElement(Grid, { meta, dataVersion: 1, dark: false }));
  editor.props.onVisibleRegionChanged({ ...rect, y: 800 });
  view.unmount();
  await act(async () => backend.release());
  expect(useStore.getState().error).toBeNull();
  expect(api.getRows).toHaveBeenCalledTimes(2);
});

it("clears disabled highlights immediately without fetching row data or empty highlight pages", async () => {
  const highlight = useStore.getState().highlight;
  useStore.setState({ highlight: { ...highlight, rules: [rule] } });
  vi.mocked(api.highlightWindow).mockResolvedValue({
    start: 0,
    revision: 2,
    cells: [{ row: 0, col: 2, ruleId: rule.id, decoration: rule.decoration }],
  });
  await mount();
  expect(editor.props.getCellContent([0, 0]).themeOverride).toBeDefined();
  editor.updateCells.mockClear();
  await act(async () =>
    useStore.setState({
      highlight: { ...highlight, rules: [{ ...rule, enabled: false }] },
      highlightVersion: 1,
    }),
  );
  expect(api.getRows).toHaveBeenCalledOnce();
  expect(api.highlightWindow).toHaveBeenCalledOnce();
  expect(editor.props.getCellContent([0, 0]).themeOverride).toBeUndefined();
  expect(editor.updateCells).toHaveBeenCalledOnce();
});

it("evicts distant data and decoration pages, and repaints only visible cells", async () => {
  useStore.setState({ highlight: { ...useStore.getState().highlight, rules: [rule] } });
  await mount();
  editor.updateCells.mockClear();
  const show = (y: number) =>
    act(async () => {
      editor.props.onVisibleRegionChanged({ x: 0, y, width: 2, height: 12 });
    });
  await show(6000);
  expect(editor.props.getCellContent([0, 0]).kind).toBe("loading");
  expect(editor.props.getCellContent([0, 6000]).data).toBe("C");
  expect(editor.updateCells.mock.calls.every(([updates]) => updates.length <= 24)).toBe(true);
  await show(0);
  for (const fn of [api.getRows, api.highlightWindow]) {
    expect(vi.mocked(fn).mock.calls.filter(([, start]) => start === 0)).toHaveLength(2);
  }
});

it("waits for Paste Special to preview the exact tab, layout, revision and anchor", async () => {
  vi.mocked(readText).mockResolvedValue("A\tC");
  vi.mocked(api.applyPasteSpecial).mockResolvedValue({ ...meta, revision: 4 });
  vi.mocked(api.previewPasteSpecial).mockResolvedValue({
    rows: 1,
    cols: 2,
    targetRow: 0,
    targetCol: 0,
    addedRows: 0,
    addedCols: 0,
    sample: [["first"]],
    headerChanges: [],
    warnings: [],
  });
  render(createElement(PasteSpecialDialog, { onClose: vi.fn() }));
  await screen.findByText("first");
  expect(api.previewPasteSpecial).toHaveBeenCalledWith(
    1,
    "A\tC",
    expect.objectContaining({ columns: [2, 0] }),
    0,
    0,
    1,
    2,
  );
  const apply = screen.getByText("Apply");
  act(() =>
    useStore.setState({
      tabs: [{ ...meta, revision: 3 }],
      columnLayout: null,
      selectionRect: { ...rect, y: 4 },
    }),
  );
  expect(apply.hasAttribute("disabled")).toBe(true);
  expect(screen.queryByText("first")).toBeNull();
  await waitFor(() => expect(apply.hasAttribute("disabled")).toBe(false));
  await act(async () => {
    fireEvent.click(apply);
  });
  expect(api.applyPasteSpecial).toHaveBeenCalledWith(
    1,
    "A\tC",
    expect.objectContaining({ columns: undefined }),
    4,
    0,
    1,
    2,
    3,
  );
});
