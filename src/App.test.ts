// @vitest-environment jsdom
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "./App";
import { LoadBoundary } from "./components/LoadBoundary";
import { registerAppCommands, shortcutCommand } from "./lib/commandDefs";
import { registry } from "./lib/commands";
import { useStore } from "./store/useStore";
import type { DocumentMeta } from "./types";

// jsdom has no canvas. Keep all of the always-mounted dialogs and the real store.
vi.mock("./components/Grid", () => ({ Grid: () => null }));
const loadProfiles = vi.hoisted(() => vi.fn());
vi.mock("./components/ProfilesDialog", () => {
  loadProfiles();
  return {
    ProfilesDialog() {
      throw new Error("The profile editor could not be loaded.");
    },
  };
});

const pending: string[] = [];
const destroy = vi.fn();

beforeEach(() => {
  pending.length = 0;
  destroy.mockClear();
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  mockWindows("main");
  mockIPC(
    (cmd) => {
      if (cmd === "get_settings") return { version: 1, profiles: [] };
      if (cmd === "take_pending_files") return pending.splice(0);
      if (cmd === "list_recovery_sessions") return [];
      if (cmd === "plugin:updater|check") return null;
      if (cmd === "plugin:window|destroy") return destroy();
      throw new Error(`Unexpected command: ${cmd}`);
    },
    { shouldMockEvents: true },
  );
});

afterEach(() => {
  cleanup();
  clearMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  useStore.setState(useStore.getInitialState(), true);
});

it("keeps the start screen mounted through initialization and dialog updates", async () => {
  await act(async () => {
    render(createElement(App));
  });
  expect(screen.getByRole("heading", { name: "CEESVEE" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open file" })).toBeTruthy();
  act(() => useStore.getState().setQuitPromptOpen(true));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "New file" })).toBeTruthy();
});

it("clears a document-specific rendering failure when switching tabs", () => {
  const error = (event: ErrorEvent) => {
    if (event.message.includes("bad document")) event.preventDefault();
  };
  window.addEventListener("error", error);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  function Broken(): never {
    throw new Error("bad document");
  }
  try {
    const view = render(
      createElement(LoadBoundary, { documentId: 1, children: createElement(Broken) }),
    );
    expect(screen.getByRole("alert").textContent).toContain("bad document");
    view.rerender(createElement(LoadBoundary, { documentId: 2, children: "working document" }));
    expect(screen.getByText("working document")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    window.removeEventListener("error", error);
    log.mockRestore();
  }
});

it("still launches if webview storage is unavailable", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("Storage unavailable", "SecurityError");
  });
  await act(async () => {
    render(createElement(App));
  });
  expect(screen.getByText("Open file")).toBeTruthy();
});

it("defers tools until requested and keeps the app usable after a tool fails", async () => {
  await act(async () => {
    render(createElement(App));
  });
  expect(loadProfiles).not.toHaveBeenCalled();
  const expectedFailure = (event: ErrorEvent) => {
    if (event.message.includes("profile editor")) event.preventDefault();
  };
  window.addEventListener("error", expectedFailure);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await act(async () => {
      useStore.getState().setModal("profiles");
    });
    expect((await screen.findByRole("alert")).textContent).toContain("profile editor");
    expect(loadProfiles).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByLabelText("Close dialog"));
    expect(useStore.getState().activeModal).toBeNull();
    expect(screen.getByText("Open file")).toBeTruthy();
  } finally {
    window.removeEventListener("error", expectedFailure);
    errors.mockRestore();
  }
  act(() => useStore.getState().setModal("shortcuts"));
  await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
  fireEvent.click(screen.getByLabelText("Close dialog"));
  expect(useStore.getState().activeModal).toBeNull();
});

it("does not display an out-of-date tool after the user dismisses it", async () => {
  useStore.setState({ tabs: [tab], activeId: tab.id });
  await act(async () => {
    render(createElement(App));
  });
  act(() => useStore.getState().setModal("sort"));
  fireEvent.keyDown(document, { key: "Escape" });
  await vi.dynamicImportSettled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useStore.getState().activeModal).toBeNull();
});

it("releases all theme listeners and leaves document shortcuts inactive in a dialog", async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  const add = vi.spyOn(media, "addEventListener");
  const remove = vi.spyOn(media, "removeEventListener");
  vi.stubGlobal("matchMedia", () => media);
  const newDoc = vi.fn();
  useStore.setState({ newDoc });
  await act(async () => {
    render(createElement(StrictMode, null, createElement(App)));
  });
  fireEvent.keyDown(window, { key: "n", ctrlKey: true });
  expect(newDoc).toHaveBeenCalledTimes(1);
  act(() => useStore.getState().setQuitPromptOpen(true));
  fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "n", ctrlKey: true });
  expect(newDoc).toHaveBeenCalledTimes(1);
  cleanup();
  for (const [event, listener] of add.mock.calls) {
    expect(remove).toHaveBeenCalledWith(event, listener);
  }
});

it("opens queued and forwarded paths once each, including after a StrictMode remount", async () => {
  const openPath = vi.fn().mockResolvedValue(undefined);
  const handleJobProgress = vi.fn();
  useStore.setState({ openPath, handleJobProgress });
  pending.push("/tmp/one.tsv");
  await act(async () => {
    render(createElement(StrictMode, null, createElement(App)));
  });
  pending.push("/tmp/two.csv");
  await act(async () => {
    await emit("open-files");
    await emit("job-progress", { jobId: 1 });
  });
  expect(handleJobProgress).toHaveBeenCalledTimes(1);
  expect(openPath.mock.calls).toEqual([["/tmp/one.tsv"], ["/tmp/two.csv"]]);
});

const tab: DocumentMeta = {
  id: 1,
  fileName: "untitled",
  path: null,
  dirty: false,
  canRedo: false,
  canUndo: false,
  revision: 1,
  backing: "editable",
  archive: null,
  filtered: true,
  totalRowCount: 5,
  rowCount: 2,
  headers: ["a", "b"],
  columnIds: ["c0", "c1"],
  colCount: 2,
  hasHeaderRow: true,
  delimiter: ",",
  encoding: "UTF-8",
  hadBom: false,
  lineEnding: "lf",
};

it("offers to save a record draft on another tab before a window close", async () => {
  useStore.setState({
    activeId: 1,
    tabs: [tab, { ...tab, id: 2, fileName: "other" }],
  });
  useStore.getState().setRecordDraftField(0, "pending");
  useStore.getState().setActive(2);
  await act(async () => {
    render(createElement(App));
  });
  await act(async () => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
  expect(destroy).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Save all and quit" })).toBeTruthy();
  expect(screen.getByText(/● untitled/)).toBeTruthy();
  fireEvent.click(screen.getByText("Cancel"));
  expect(useStore.getState().uiStates[1].record.draft).toEqual({ 0: "pending" });
});

it("allows a clean window to close", async () => {
  await act(async () => {
    render(createElement(App));
  });
  await act(async () => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
  expect(destroy).toHaveBeenCalledOnce();
});

it.each(["cell", "note", "inline"])("keeps an open %s editor on window close", async (editor) => {
  await act(async () => {
    render(createElement(App));
  });
  const portal = document.createElement("div");
  portal.id = "portal";
  document.body.appendChild(portal);
  try {
    act(() => {
      if (editor === "cell") useStore.getState().openCellEditor(0, 0);
      if (editor === "note") useStore.getState().openRowNoteEditor(0, "Row 1", "");
      if (editor === "inline") portal.appendChild(document.createElement("textarea"));
    });
    await act(async () => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
    expect(destroy).not.toHaveBeenCalled();
    expect(useStore.getState().error).toContain("Finish");
  } finally {
    portal.remove();
  }
});

it("respects saved shortcuts even if a new command now has that default", () => {
  useStore.setState({
    settings: {
      version: 1,
      profiles: [],
      shortcutOverrides: {
        "edit.find": "mod+alt+s",
        "nav.goToRow": "mod+shift+t",
        obsolete: "mod+s",
      },
    },
  });
  expect(
    shortcutCommand(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, altKey: true }))?.id,
  ).toBe("edit.find");
  expect(
    shortcutCommand(new KeyboardEvent("keydown", { key: "t", ctrlKey: true, shiftKey: true }))?.id,
  ).toBe("nav.goToRow");
  expect(shortcutCommand(new KeyboardEvent("keydown", { key: "s", ctrlKey: true }))?.id).toBe(
    "file.save",
  );
});

it("reuses shortcut lookups, then applies overrides ahead of aliases without intercepting IME", () => {
  const defaults = vi.spyOn(registry, "defaultBindings");
  useStore.setState({ settings: { version: 1, profiles: [], shortcutOverrides: {} } });
  const save = new KeyboardEvent("keydown", { key: "s", ctrlKey: true });
  const alias = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true });
  for (let i = 0; i < 500; i++) expect(shortcutCommand(save)?.id).toBe("file.save");
  expect(shortcutCommand(alias)?.id).toBe("edit.editCell");
  expect(defaults).toHaveBeenCalledOnce();
  useStore.setState({
    settings: {
      version: 1,
      profiles: [],
      shortcutOverrides: { "file.save": null, "file.saveAll": "mod+enter" },
    },
  });
  expect(shortcutCommand(save)).toBeUndefined();
  expect(shortcutCommand(alias)?.id).toBe("file.saveAll");
  expect(
    shortcutCommand(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true }),
    ),
  ).toBeUndefined();
  expect(defaults).toHaveBeenCalledTimes(2);
});

it("offers Save All from the toolbar and keyboard and reopens files from recent history", async () => {
  const saveAllTabs = vi.fn();
  const reopenClosed = vi.fn();
  useStore.setState({
    activeId: 1,
    tabs: [{ ...tab, dirty: true }],
    saveAllTabs,
    reopenClosed,
    closedPaths: ["/last.csv"],
    recent: ["/last.csv"],
  });
  await act(async () => {
    render(createElement(App));
  });
  fireEvent.click(screen.getByTitle("Save options"));
  fireEvent.click(screen.getByText("Save all changed tabs"));
  fireEvent.click(screen.getByTitle("Save options"));
  fireEvent.keyDown(window, { key: "s", ctrlKey: true, altKey: true });
  expect(saveAllTabs).toHaveBeenCalledTimes(2);
  act(() => useStore.setState({ saving: "all" }));
  act(() => useStore.setState({ saving: null }));
  expect(screen.queryByText("Save all changed tabs")).toBeNull();
  fireEvent.click(screen.getByTitle("Recent files"));
  fireEvent.click(screen.getByText("Reopen last closed file"));
  fireEvent.keyDown(window, { key: "T", ctrlKey: true, shiftKey: true });
  expect(reopenClosed).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByTitle("Recent files"));
  fireEvent.keyDown(screen.getByText("Clear recent files"), { key: "Escape" });
  expect(screen.queryByText("Clear recent files")).toBeNull();
  expect(screen.getByTitle("Recent files")).toBe(document.activeElement);
});

it("prevents closing the window during a batch save even between native jobs", async () => {
  useStore.setState({ saving: "all" });
  await act(async () => {
    render(createElement(App));
  });
  await act(async () => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
  expect(destroy).not.toHaveBeenCalled();
  expect(useStore.getState().error).toContain("save");
});

it("leaves a grid editor in control of its own save shortcut", async () => {
  const saveActive = vi.fn();
  useStore.setState({ activeId: 1, tabs: [tab], saveActive });
  await act(async () => {
    render(createElement(App));
  });
  const portal = document.createElement("div");
  portal.id = "portal";
  const input = document.createElement("textarea");
  portal.appendChild(input);
  document.body.appendChild(portal);
  try {
    fireEvent.keyDown(input, { key: "s", ctrlKey: true });
    expect(saveActive).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(saveActive).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    portal.remove();
  }
});

it("keeps a filtered view intact for invalid navigation and requires a file for reimport", () => {
  registerAppCommands();
  const jumpToCell = vi.fn();
  useStore.setState({
    activeId: 1,
    tabs: [tab],
    jumpToCell,
  });
  const row = registry.byId("nav.goToRow")!.runWith!;
  const cell = registry.byId("nav.goToCell")!.runWith!;
  expect(row("6")).toBeTruthy();
  expect(cell("C1")).toBeTruthy();
  expect(cell("B6")).toBeTruthy();
  expect(jumpToCell).not.toHaveBeenCalled();
  expect(cell("B5")).toBeNull();
  expect(jumpToCell).toHaveBeenCalledExactlyOnceWith(4, 1);
  expect(registry.byId("file.dialect")!.unavailableReason!()).toBeTruthy();
});

it("reports a failed Follow file picker", async () => {
  registerAppCommands();
  await act(async () => {
    registry.byId("file.follow")!.run();
  });
  expect(useStore.getState().error).toContain("plugin:dialog|open");
});

it("ignores malformed recent paths without losing valid ones", async () => {
  localStorage.setItem("ceesvee-recent", JSON.stringify([null, {}, "/tmp/test.csv", 42]));
  await act(async () => {
    render(createElement(App));
  });
  expect(screen.getByText("/tmp/test.csv")).toBeTruthy();
  expect(useStore.getState().recent).toEqual(["/tmp/test.csv"]);
});
