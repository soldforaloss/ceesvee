// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FollowBar } from "../components/FollowBar";
import * as api from "../lib/tauri";
import type { DocumentMeta } from "../types";
import { useStore } from "./useStore";

vi.mock("../lib/tauri", () => ({
  closeDocument: vi.fn(),
  getMeta: vi.fn(),
  resetRowView: vi.fn(),
  setFollowPaused: vi.fn(),
  setRowRangeFilter: vi.fn(),
  startFollow: vi.fn(),
  stopFollow: vi.fn(),
}));

const state = useStore.getState;
const tab: DocumentMeta = {
  id: 1,
  path: "/a.csv",
  fileName: "a.csv",
  rowCount: 12,
  totalRowCount: 12,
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
  revision: 2,
  backing: "editable",
  archive: null,
  follow: true,
};
const other = { ...tab, id: 2, path: "/b.csv", fileName: "b.csv", follow: false };
const stopped = { ...tab, path: null, follow: false, revision: 3, fileName: "Snapshot - a.csv" };
const appended = { ...tab, rowCount: 15, totalRowCount: 15, revision: 3 };
const update = { docId: 1, newRows: 3, totalRows: 15, revision: 3 };
const watching = { paused: false, baselineRows: 10, newRows: 2, alert: null };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  useStore.setState({ tabs: [tab, other], activeId: 1, followState: { 1: watching } });
  vi.mocked(api.closeDocument).mockResolvedValue(undefined);
  vi.mocked(api.setFollowPaused).mockResolvedValue(undefined);
  vi.mocked(api.stopFollow).mockResolvedValue(undefined);
  vi.mocked(api.getMeta).mockImplementation(async (id) => (id === 1 ? stopped : other));
});

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
  vi.resetAllMocks();
});

describe("follow events", () => {
  it("loads the stopped snapshot into its own tab while another tab is active", async () => {
    const pending = state().stopFollowing(1);
    state().setActive(2);
    await pending;
    expect(api.getMeta).toHaveBeenCalledWith(1);
    expect(state().tabs).toEqual([stopped, other]);
    expect(state().dataVersion).toBe(0);
    expect(state().followState).toEqual({});
  });

  it("merges a pause reply with rows and alerts received during the request", async () => {
    vi.mocked(api.getMeta).mockResolvedValue(appended);
    const pause = state().toggleFollowPause(1);
    state().handleFollowUpdate(update);
    state().handleFollowAlert({ docId: 1, kind: "missing" });
    await pause;
    expect(state().followState[1]).toEqual({
      ...watching,
      paused: true,
      newRows: 5,
      alert: "missing",
    });
  });

  it.each(["stop", "close"])(
    "ignores delayed events and pause replies after %s",
    async (action) => {
      let resume!: () => void;
      vi.mocked(api.setFollowPaused).mockImplementation(
        () =>
          new Promise((resolve) => {
            resume = resolve;
          }),
      );
      const pause = state().toggleFollowPause(1);
      if (action === "stop") await state().stopFollowing(1);
      else await state().closeTab(1);
      const tabs = state().tabs;
      resume();
      await pause;
      expect(state().followState).toEqual({});
      state().handleFollowAlert({ docId: 1, kind: "missing" });
      state().handleFollowUpdate(update);
      await tick();
      expect(state().followState).toEqual({});
      expect(state().tabs).toBe(tabs);
    },
  );

  it.each(["stop", "close"])(
    "ignores an in-flight metadata read and a late append after %s",
    async (action) => {
      let finish!: (meta: DocumentMeta) => void;
      vi.mocked(api.getMeta).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      state().handleFollowUpdate(update);
      if (action === "stop") await state().stopFollowing(1);
      else await state().closeTab(1);
      const current = state();
      finish(appended);
      await tick();
      expect(state().tabs).toBe(current.tabs);
      expect(state().dataVersion).toBe(current.dataVersion);
      state().handleFollowUpdate(update);
      expect(state().followState).toEqual({});
    },
  );

  it("avoids double counting duplicate or reordered events in a background tab", async () => {
    state().setActive(2);
    state().handleFollowUpdate(update);
    state().handleFollowUpdate(update);
    state().handleFollowUpdate({ docId: 1, newRows: 2, totalRows: 12, revision: 2 });
    await tick();
    expect(state().followState[1].newRows).toBe(5);
    expect(state().tabs).toEqual([appended, other]);
    expect(state().dataVersion).toBe(0);
  });

  it("does not regress an active tab when two metadata reads resolve in reverse order", async () => {
    const latest = { ...appended, rowCount: 17, totalRowCount: 17, revision: 4 };
    let finish!: (meta: DocumentMeta) => void;
    vi.mocked(api.getMeta)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(latest);
    state().handleFollowUpdate(update);
    state().handleFollowUpdate({ ...update, revision: 4, totalRows: 17, newRows: 2 });
    await tick();
    finish(appended);
    await tick();
    expect(state().tabs[0]).toBe(latest);
    expect(state().followState[1].newRows).toBe(7);
    expect(state().dataVersion).toBe(1);
  });

  it("refreshes the live filtered row count on a background tab", async () => {
    useStore.setState({ tabs: [{ ...tab, filtered: true, rowCount: 2 }, other] });
    state().setActive(2);
    const latest = { ...appended, rowCount: 5, filtered: true };
    vi.mocked(api.getMeta).mockResolvedValue(latest);
    state().handleFollowUpdate(update);
    await tick();
    expect(state().tabs[0]).toEqual(latest);
    expect(state().dataVersion).toBe(0);
  });

  it("allows retrying Stop when the snapshot cannot be loaded", async () => {
    vi.mocked(api.getMeta).mockRejectedValueOnce("snapshot not available");
    await state().stopFollowing(1);
    expect(state().error).toBe("snapshot not available");
    expect(state().followState[1]).toBeTruthy();
    await state().stopFollowing(1);
    expect(state().tabs[0]).toEqual(stopped);
    expect(state().followState).toEqual({});
  });
});

describe("follow controls", () => {
  it("keeps a delayed row-range filter on its originating tab", async () => {
    const filtered = { ...tab, revision: 3, rowCount: 2, filtered: true };
    vi.mocked(api.setRowRangeFilter).mockResolvedValue(filtered);
    render(createElement(FollowBar));
    await act(async () => {
      fireEvent.click(screen.getByText("Only new rows"));
      state().setActive(2);
    });
    expect(api.setRowRangeFilter).toHaveBeenCalledWith(1, 10);
    expect(state().tabs).toEqual([filtered, other]);
    expect(state().dataVersion).toBe(0);
    expect(api.getMeta).not.toHaveBeenCalled();
  });

  it("does not jump on another tab while resetting a filtered row view", async () => {
    useStore.setState({
      tabs: [{ ...tab, filtered: true, viewSorted: true }, other],
      viewSortKeys: [{ column: 0, descending: true }],
    });
    vi.mocked(api.resetRowView).mockResolvedValue({ ...tab, revision: 3 });
    const jump = state().jumpToCell(11, 0);
    state().setActive(2);
    await jump;
    expect(state().jumpTarget).toBeNull();
    expect(state().uiStates[1].viewSortKeys).toEqual([]);
    expect(state().dataVersion).toBe(0);
  });

  it("does not start a second watcher if closing the original tab fails", async () => {
    useStore.setState({ followState: { 1: { ...watching, alert: "missing" } } });
    vi.mocked(api.closeDocument).mockRejectedValue("close failed");
    vi.mocked(api.startFollow).mockResolvedValue({ ...tab, id: 3 });
    render(createElement(FollowBar));
    await act(async () => {
      fireEvent.click(screen.getByText("Restart from the new file"));
    });
    expect(api.startFollow).not.toHaveBeenCalled();
    expect(state().error).toBe("close failed");
  });
});

describe("cell jumps", () => {
  const sheet = { ...other, colCount: 3, columnIds: ["a", "b", "c"], headers: ["A", "B", "C"] };
  const layout = {
    hiddenColumnIds: ["b", "c"],
    pinnedColumnIds: ["a"],
    columnOrder: ["c", "b", "a"],
  };

  it.each([false, true])(
    "reveals just the requested physical column (filtered=%s)",
    async (filtered) => {
      useStore.setState({
        tabs: [{ ...sheet, filtered }],
        activeId: sheet.id,
        columnLayout: layout,
      });
      vi.mocked(api.resetRowView).mockResolvedValue({ ...sheet, revision: 3 });
      await state().jumpToCell(6, 2);
      expect(state().columnLayout).toEqual({ ...layout, hiddenColumnIds: ["b"] });
      expect(state().displayColToPhysical(1)).toBe(2);
      expect(state().jumpTarget).toMatchObject({ row: 6, col: 2 });
    },
  );

  it("leaves hidden columns alone after a superseded row reset", async () => {
    useStore.setState({
      tabs: [{ ...sheet, filtered: true }],
      activeId: sheet.id,
      columnLayout: layout,
    });
    vi.mocked(api.resetRowView).mockResolvedValue({ ...sheet, revision: 3 });
    const pending = state().jumpToCell(6, 2);
    useStore.setState({ tabs: [{ ...sheet, revision: 4 }] });
    await pending;
    expect(state().columnLayout).toBe(layout);
    expect(state().jumpTarget).toBeNull();
  });
});
