// Auto-update. On launch we ask GitHub — via the signed `latest.json` manifest
// referenced by `plugins.updater.endpoints` in tauri.conf.json — whether a
// newer release exists. If so we prompt the user, then download, install and
// relaunch. A failed background check never interrupts startup.
import { getVersion } from "@tauri-apps/api/app";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

import { hasUnsavedChanges, useStore } from "../store/useStore";
import { getMeta } from "./tauri";

let checking = false;

function hasPendingWork(): boolean {
  const s = useStore.getState();
  return (
    s.tabs.some((tab) => hasUnsavedChanges(s, tab)) ||
    !!s.pendingCellEdits() ||
    s.isProjectDirty() ||
    s.cellEditor != null ||
    s.projectOpenPending != null ||
    s.busy ||
    !!s.saving ||
    s.derive != null ||
    s.sample != null ||
    s.schemaConvert != null ||
    Object.keys(s.fileJobs).length > 0 ||
    // Dialogs and the grid's inline editor can hold text outside the store.
    !!document.querySelector(
      '#root [aria-modal="true"], #portal input, #portal textarea, #portal [contenteditable]',
    )
  );
}

function postponeUpdate() {
  return message("Finish editing and save your work, then check for updates again.", {
    title: "Update postponed",
    kind: "info",
  });
}

// A successful Windows install exits the process itself. Keep the app usable
// during download, then block new edits for the short install/restart step.
function blockEditing() {
  const panel = document.createElement("div");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true"); // also suspends app-wide shortcuts
  panel.setAttribute("aria-label", "Installing update");
  panel.textContent = "Installing update…";
  panel.tabIndex = -1;
  panel.className =
    "fixed inset-0 z-[10000] grid place-items-center bg-black/60 text-sm text-white";
  panel.onkeydown = (event) => event.preventDefault();
  panel.onmousedown = (event) => event.preventDefault();
  document.body.appendChild(panel);
  panel.focus();
  return panel;
}

export async function checkForUpdates({ silent = true }: { silent?: boolean } = {}): Promise<void> {
  if (checking) return;
  checking = true;
  let update: Update | null = null;
  let panel: HTMLElement | undefined;
  let stage = "Update check";
  try {
    update = await check();
    if (!update) {
      // When the user explicitly checks, confirm there's nothing to do rather
      // than appearing to do nothing.
      if (!silent) {
        const version = await getVersion();
        await message(`You're on the latest version (${version}).`, {
          title: "No updates available",
          kind: "info",
        });
      }
      return;
    }
    if (hasPendingWork()) {
      if (!silent) await postponeUpdate();
      return;
    }

    const accepted = await ask(
      `CEESVEE ${update.version} is available — you have ${update.currentVersion}.\n\n` +
        `Download and install it now? The app will restart when it's done.`,
      {
        title: "Update available",
        kind: "info",
        okLabel: "Update now",
        cancelLabel: "Later",
      },
    );
    if (!accepted) return;

    stage = "Update download";
    if (hasPendingWork()) {
      await postponeUpdate();
      return;
    }
    await update.download();
    if (hasPendingWork()) {
      await postponeUpdate();
      return;
    }
    stage = "Update installation";
    panel = blockEditing();
    // A grid edit may have committed in Rust before its reply reached the
    // store. Recheck both sources before handing control to the installer.
    const tabs = useStore.getState().tabs;
    const dirty = await Promise.all(
      tabs.map(async ({ id }) => {
        const meta = await getMeta(id);
        if (meta?.id !== id || typeof meta.dirty !== "boolean") {
          throw new Error("Could not verify that every document was saved.");
        }
        return meta.dirty;
      }),
    );
    if (dirty.includes(true) || useStore.getState().tabs !== tabs || hasPendingWork()) {
      await postponeUpdate();
      return;
    }
    await update.install();
    stage = "Restart";
    if (hasPendingWork()) {
      await message("The update is installed. Save your work and restart CEESVEE when ready.", {
        title: "Restart postponed",
        kind: "info",
      });
      return;
    }
    await relaunch();
  } catch (err) {
    const title = `${stage} failed`;
    console.error(title, err);
    if (!silent || stage !== "Update check") {
      const detail =
        stage === "Restart"
          ? "The update is installed. Please restart CEESVEE manually."
          : String(err);
      await message(detail, { title, kind: "error" }).catch(() =>
        useStore.getState().setError(title),
      );
    }
  } finally {
    panel?.remove();
    await update?.close().catch((err) => console.error("Update cleanup failed", err));
    checking = false;
  }
}
