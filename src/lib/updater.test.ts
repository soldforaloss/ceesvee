// @vitest-environment jsdom
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useStore } from "../store/useStore";
import type { DocumentMeta } from "../types";
import { checkForUpdates } from "./updater";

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
  dirty: false,
  canUndo: false,
  canRedo: false,
  revision: 1,
  backing: "editable",
  archive: null,
};

const project = {
  name: "Example",
  path: "/data/example.ceesveeproj",
  revision: 1,
  dirty: false,
  formatVersion: "1",
  appVersion: "0.5.0",
};

// Exercise the installed JS plugins, intercepting every native command. The
// bytes resource (12) is consumed by a successful install, or closed on abort.
function mockUpdater(
  options: {
    unavailable?: boolean;
    decline?: boolean;
    during?: (step: string) => void;
    backendDirty?: boolean | null;
  } = {},
) {
  const steps: string[] = [];
  const notices: string[] = [];
  const closed: number[] = [];
  mockIPC((cmd, args) => {
    const step = cmd.split("|").pop()!;
    steps.push(step);
    options.during?.(step);
    switch (cmd) {
      case "plugin:updater|check":
        return options.unavailable
          ? null
          : { rid: 11, version: "0.6.0", currentVersion: "0.5.0", rawJson: {} };
      case "plugin:app|version":
        return "0.5.0";
      case "plugin:dialog|message": {
        const { title } = args as { title: string };
        notices.push(title);
        return options.decline ? "Later" : "Update now";
      }
      case "plugin:updater|download":
        return 12;
      case "get_meta":
        return {
          ...tab,
          id: (args as { docId: number }).docId,
          dirty: options.backendDirty === undefined ? false : options.backendDirty,
        };
      case "plugin:updater|install":
      case "plugin:updater|download_and_install":
      case "plugin:process|restart":
        return;
      case "plugin:resources|close":
        closed.push((args as { rid: number }).rid);
        return;
      default:
        throw new Error("Unexpected command " + cmd);
    }
  });
  return { steps, notices, closed };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  useStore.setState({ tabs: [tab], activeId: 1 });
});

afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
  useStore.setState(useStore.getInitialState(), true);
  document.body.replaceChildren();
});

describe("signed application updates", () => {
  it("runs a single check and locks editing only while installing and restarting", async () => {
    const locked: string[] = [];
    const { steps, closed } = mockUpdater({
      during: (step) => {
        if (document.querySelector('[aria-modal="true"]')) locked.push(step);
      },
    });
    await Promise.all([checkForUpdates(), checkForUpdates()]);
    expect(steps).toEqual([
      "check",
      "message",
      "download",
      "get_meta",
      "install",
      "restart",
      "close",
    ]);
    expect(locked).toContain("install");
    expect(locked).toContain("restart");
    expect(locked).not.toContain("download");
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(closed).toEqual([11]);
  });

  it("reports an up-to-date app only on an explicit check", async () => {
    const { notices } = mockUpdater({ unavailable: true });
    await checkForUpdates();
    expect(notices).toEqual([]);
    await checkForUpdates({ silent: false });
    expect(notices).toEqual(["No updates available"]);
  });

  it("releases the update when the user chooses Later", async () => {
    const { steps, closed } = mockUpdater({ decline: true });
    await checkForUpdates();
    expect(steps).toEqual(["check", "message", "close"]);
    expect(closed).toEqual([11]);
  });

  it("keeps startup check errors quiet and explains explicit checks", async () => {
    const { notices } = mockUpdater({
      during: (step) => {
        if (step === "check") throw new Error("offline");
      },
    });
    await checkForUpdates();
    expect(notices).toEqual([]);
    await checkForUpdates({ silent: false });
    expect(notices).toEqual(["Update check failed"]);
  });

  it("recovers from failed native dialogs and cleanup without installing", async () => {
    const { steps } = mockUpdater({
      during: (step) => {
        if (step === "message" || step === "close") throw new Error("unavailable");
      },
    });
    await checkForUpdates({ silent: false });
    expect(steps).toEqual(["check", "message", "message", "close"]);
    expect(useStore.getState().error).toBe("Update check failed");
    const retry = mockUpdater({ decline: true });
    await checkForUpdates();
    expect(retry.notices).toEqual(["Update available"]);
  });

  it.each(["root", "portal"])("protects text in the %s during download", async (id) => {
    const { steps, closed } = mockUpdater({
      during: (step) => {
        if (step !== "download") return;
        const container = document.createElement("div");
        container.id = id;
        const editor = document.createElement(id === "portal" ? "textarea" : "div");
        if (id === "root") editor.setAttribute("aria-modal", "true");
        container.appendChild(editor);
        document.body.appendChild(container);
      },
    });
    await checkForUpdates();
    expect(steps).not.toContain("install");
    expect(closed).toEqual([12, 11]);
  });

  it.each(["dirty tab", "project", "annotations", "draft", "inactive draft", "cell editor"])(
    "leaves pending work (%s) untouched and explains a manual deferral",
    async (work) => {
      if (work === "dirty tab") useStore.setState({ tabs: [{ ...tab, dirty: true }] });
      if (work === "project") useStore.setState({ project: { ...project, dirty: true } });
      if (work === "annotations") useStore.setState({ project, projectAnnotationsDirty: true });
      if (work === "draft" || work === "inactive draft") {
        useStore.getState().setRecordDraftField(0, "new");
        if (work === "inactive draft") {
          useStore.setState({ tabs: [tab, { ...tab, id: 2 }] });
          useStore.getState().setActive(2);
        }
      }
      if (work === "cell editor") useStore.getState().openCellEditor(0, 0);
      const { steps, notices } = mockUpdater();
      await checkForUpdates();
      expect(notices).toEqual([]);
      await checkForUpdates({ silent: false });
      expect(notices).toEqual(["Update postponed"]);
      expect(steps).not.toContain("download");
      expect(steps).not.toContain("restart");
    },
  );

  it.each(["message", "download", "get_meta", "install"])(
    "protects a newly edited tab during %s",
    async (stage) => {
      const { steps, notices, closed } = mockUpdater({
        during: (step) => {
          if (step === stage) useStore.setState({ tabs: [tab, { ...tab, id: 2, dirty: true }] });
        },
      });
      await checkForUpdates();
      expect(steps).not.toContain("restart");
      if (stage !== "install") expect(steps).not.toContain("install");
      if (stage === "message") expect(steps).not.toContain("download");
      expect(notices[notices.length - 1]).toBe(
        stage === "install" ? "Restart postponed" : "Update postponed",
      );
      expect(closed).toEqual(stage === "message" || stage === "install" ? [11] : [12, 11]);
      expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    },
  );

  it("checks the backend for a grid edit whose response is still in flight", async () => {
    const { steps, closed } = mockUpdater({ backendDirty: true });
    await checkForUpdates();
    expect(steps).not.toContain("install");
    expect(steps).not.toContain("restart");
    expect(closed).toEqual([12, 11]);
  });

  it("requires a confirmed clean document before handing off to the installer", async () => {
    const { steps } = mockUpdater({ backendDirty: null });
    await checkForUpdates();
    expect(steps).not.toContain("install");
    expect(steps).not.toContain("restart");
  });

  it("defers restart if the project changed during installation", async () => {
    useStore.setState({ project });
    const { steps, notices } = mockUpdater({
      during: (step) => {
        if (step === "install") useStore.setState({ projectAnnotationsDirty: true });
      },
    });
    await checkForUpdates();
    expect(steps).not.toContain("restart");
    expect(notices).toEqual(["Update available", "Restart postponed"]);
  });

  it.each(["download", "get_meta", "install", "restart"])(
    "reports accepted update failures at %s and allows a retry",
    async (stage) => {
      const { steps, notices, closed } = mockUpdater({
        during: (step) => {
          if (step === stage) throw new Error("failed");
        },
      });
      await checkForUpdates();
      if (stage !== "restart") expect(steps).not.toContain("restart");
      expect(notices[notices.length - 1]).toMatch(/failed/i);
      expect(closed).toEqual(stage === "install" || stage === "get_meta" ? [12, 11] : [11]);
      expect(document.querySelector('[aria-modal="true"]')).toBeNull();
      const retry = mockUpdater({ decline: true });
      await checkForUpdates();
      expect(retry.notices).toEqual(["Update available"]);
    },
  );
});
