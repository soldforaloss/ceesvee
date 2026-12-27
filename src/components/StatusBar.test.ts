// @vitest-environment jsdom
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as api from "../lib/tauri";
import { useStore } from "../store/useStore";
import type { DocumentMeta, SelectionStats } from "../types";
import { StatusBar } from "./StatusBar";
import { SummaryPanel } from "./SummaryPanel";

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: vi.fn() }));
vi.mock("../lib/tauri", () => ({ selectionStats: vi.fn(), columnSummaries: vi.fn() }));

const tab: DocumentMeta = {
  id: 1,
  path: "/data.csv",
  fileName: "data.csv",
  rowCount: 50,
  totalRowCount: 100,
  filtered: true,
  colCount: 4,
  columnIds: ["c0", "c1", "c2", "c3"],
  headers: ["A", "B", "C", "D"],
  hasHeaderRow: true,
  delimiter: ",",
  encoding: "UTF-8",
  hadBom: false,
  lineEnding: "lf",
  dirty: false,
  canUndo: false,
  canRedo: false,
  revision: 4,
  backing: "editable",
  archive: null,
};
const rect = { x: 0, y: 5, width: 2, height: 3 };
const totals: SelectionStats = {
  count: 6,
  numericCount: 6,
  sum: 12345.123456789,
  avg: 2057.5205761315,
  min: 1,
  max: 7000,
};
const advance = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(150);
  });

beforeEach(() => {
  vi.useFakeTimers();
  useStore.setState({ tabs: [tab], activeId: tab.id });
  vi.mocked(api.selectionStats).mockResolvedValue(totals);
  vi.mocked(writeText).mockResolvedValue();
});

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("requests one scan for disjoint columns and copies the unrounded, ungrouped value", async () => {
  useStore.setState({
    columnLayout: { hiddenColumnIds: ["c1"], pinnedColumnIds: ["c2"], columnOrder: [] },
  });
  render(createElement(StatusBar));
  act(() => useStore.getState().setSelection(rect, [], []));
  await advance();
  expect(api.selectionStats).toHaveBeenCalledExactlyOnceWith(1, rect, 4, [0, 2]);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /copy sum/i })));
  expect(writeText).toHaveBeenCalledWith("12345.123456789");
  expect(screen.getByRole("status").textContent).toMatch(/copied/i);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /copy selected/i })));
  expect(writeText).toHaveBeenLastCalledWith("6");
});

it("coalesces rapid drags and refreshes after an edit or layout change", async () => {
  render(createElement(StatusBar));
  for (let i = 0; i < 8; i++)
    act(() => useStore.getState().setSelection({ ...rect, y: i }, [], []));
  await advance();
  expect(api.selectionStats).toHaveBeenCalledExactlyOnceWith(1, { ...rect, y: 7 }, 4, undefined);
  act(() => useStore.setState({ tabs: [{ ...tab, revision: 5 }] }));
  expect(screen.queryByRole("button", { name: /copy sum/i })).toBeNull();
  await advance();
  expect(api.selectionStats).toHaveBeenLastCalledWith(1, { ...rect, y: 7 }, 5, undefined);
  act(() =>
    useStore.setState({
      columnLayout: { hiddenColumnIds: ["c0"], pinnedColumnIds: [], columnOrder: [] },
    }),
  );
  await advance();
  expect(api.selectionStats).toHaveBeenLastCalledWith(1, { ...rect, y: 7 }, 5, [1, 2]);
  act(() => useStore.getState().setSelection({ ...rect, width: 1, height: 1 }, [], []));
  await advance();
  expect(api.selectionStats).toHaveBeenCalledTimes(3);
  expect(screen.queryByText(/selected/)).toBeNull();
});

it("ignores stale results, even if another tab has the same selection", async () => {
  let done!: (result: SelectionStats) => void;
  vi.mocked(api.selectionStats).mockReturnValueOnce(
    new Promise((resolve) => {
      done = resolve;
    }),
  );
  useStore.setState({ selectionRect: rect });
  render(createElement(StatusBar));
  await advance();
  act(() => useStore.setState({ tabs: [{ ...tab, id: 2 }], activeId: 2 }));
  await advance();
  await act(async () => done({ ...totals, sum: 0 }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /copy sum/i })));
  expect(writeText).toHaveBeenCalledWith("12345.123456789");
});

it("runs only the most recent waiting selection after a long scan, even after a failed scan", async () => {
  let reject!: (e: Error) => void;
  vi.mocked(api.selectionStats).mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  useStore.setState({ selectionRect: rect });
  render(createElement(StatusBar));
  await advance();
  for (let y = 10; y <= 15; y++) {
    act(() => useStore.getState().setSelection({ ...rect, y }, [], []));
    await advance();
  }
  expect(api.selectionStats).toHaveBeenCalledOnce();
  await act(async () => reject(new Error("stale source")));
  expect(api.selectionStats).toHaveBeenCalledTimes(2);
  expect(api.selectionStats).toHaveBeenLastCalledWith(1, { ...rect, y: 15 }, 4, undefined);
  expect(screen.queryByText(/statistics unavailable/i)).toBeNull();
  expect(screen.getByRole("button", { name: /copy sum/i })).toBeTruthy();
});

it("keeps an overflowing sum unavailable and the average usable", async () => {
  vi.mocked(api.selectionStats).mockResolvedValueOnce({
    count: 2,
    numericCount: 2,
    sum: null,
    avg: 1e308,
    min: 1e308,
    max: 1e308,
  });
  useStore.setState({ selectionRect: { x: 0, y: 0, width: 1, height: 2 } });
  render(createElement(StatusBar));
  await advance();
  expect(screen.queryByRole("button", { name: /copy sum/i })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /copy average/i })));
  expect(writeText).toHaveBeenCalledWith("1e+308");
});

it("reports clipboard and scan failures without offering an old value", async () => {
  vi.mocked(writeText).mockRejectedValueOnce("Clipboard unavailable");
  useStore.setState({ selectionRect: rect });
  render(createElement(StatusBar));
  await advance();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /copy maximum/i })));
  expect(useStore.getState().error).toContain("Clipboard unavailable");
  vi.mocked(api.selectionStats).mockRejectedValueOnce("File changed");
  act(() => useStore.getState().setSelection({ ...rect, y: 4 }, [], []));
  await advance();
  expect(screen.queryByRole("button", { name: /copy maximum/i })).toBeNull();
  expect(screen.getByText(/statistics unavailable/i)).toBeTruthy();
});

it("computes exact column summaries on request and replaces them on revision changes", async () => {
  vi.mocked(api.columnSummaries).mockResolvedValueOnce([
    { column: 0, kind: "text", sampled: false, count: 100, nulls: 0, unique: 57, numeric: null },
  ]);
  await act(async () => {
    render(createElement(SummaryPanel, { onClose: vi.fn() }));
  });
  expect(api.columnSummaries).toHaveBeenCalledExactlyOnceWith(1, 4);
  expect(screen.getByText("57")).toBeTruthy();
  vi.mocked(api.columnSummaries).mockRejectedValueOnce("Source changed");
  await act(async () => useStore.setState({ tabs: [{ ...tab, revision: 5 }] }));
  expect(screen.queryByText("57")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("Source changed");
});

it("makes the scan limit clear when an indexed file also has a filter", async () => {
  useStore.setState({ tabs: [{ ...tab, backing: "indexedReadOnly" }] });
  vi.mocked(api.columnSummaries).mockResolvedValueOnce([
    { column: 0, kind: "text", sampled: true, count: 25, nulls: 0, unique: 5, numeric: null },
  ]);
  await act(async () => {
    render(createElement(SummaryPanel, { onClose: vi.fn() }));
  });
  expect(screen.getByText(/first 25 rows/i)).toBeTruthy();
  expect(screen.queryByText(/computed over all/i)).toBeNull();
  expect(screen.getByText(/ignore.*filter/i)).toBeTruthy();
});
