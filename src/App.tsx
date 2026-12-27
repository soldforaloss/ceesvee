import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { lazy, memo, useCallback, useEffect, useState } from "react";

import { ArchiveEntryDialog } from "./components/ArchiveEntryDialog";
import { CellEditorDialog } from "./components/CellEditorDialog";
import { ColumnExplorerPanel } from "./components/ColumnExplorerPanel";
import { CommandPalette } from "./components/CommandPalette";
import { EmptyState } from "./components/EmptyState";
import { EncodingIssuesDialog } from "./components/EncodingIssuesDialog";
import { ExternalChangeDialog } from "./components/ExternalChangeDialog";
import { FacetsPanel } from "./components/FacetsPanel";
import { FindBar } from "./components/FindBar";
import { FollowBar } from "./components/FollowBar";
import { FormView } from "./components/FormView";
import { ViewWarningBar } from "./components/ViewWarningBar";
import { NoteEditorDialog } from "./components/NoteEditorDialog";
import { TagPickerDialog } from "./components/TagPickerDialog";
import { Close } from "./components/Icons";
import { ProfileSuggestionBar } from "./components/ProfileSuggestionBar";
import { OpenModeDialog } from "./components/OpenModeDialog";
import { ProjectBar } from "./components/ProjectBar";
import { ProjectCloseDialog } from "./components/ProjectCloseDialog";
import { ProjectOpenDialog } from "./components/ProjectOpenDialog";
import { QuitDialog } from "./components/QuitDialog";
import { ReopenDialog } from "./components/ReopenDialog";
import { SourceBar } from "./components/SourceBar";
import { StatusBar } from "./components/StatusBar";
import { Tabs } from "./components/Tabs";
import { ToolDialog } from "./components/ToolDialog";
import { LoadBoundary } from "./components/LoadBoundary";
import { Toolbar } from "./components/Toolbar";
import { registerAppCommands, shortcutCommand } from "./lib/commandDefs";
import { onFollowEvents } from "./lib/follow";
import { onJobFinished, onJobProgress } from "./lib/jobs";
import * as api from "./lib/tauri";
import { checkForUpdates } from "./lib/updater";
import { hasOpenEditor, hasUnsavedChanges, useActiveMeta, useStore } from "./store/useStore";

const Grid = memo(lazy(async () => ({ default: (await import("./components/Grid")).Grid })));

const JsonImportDialog = lazy(async () => ({
  default: (await import("./components/JsonImportDialog")).JsonImportDialog,
}));
const ParquetInspectDialog = lazy(async () => ({
  default: (await import("./components/ParquetInspectDialog")).ParquetInspectDialog,
}));
const ExcelOpenDialog = lazy(async () => ({
  default: (await import("./components/ExcelOpenDialog")).ExcelOpenDialog,
}));
const DatabaseDialog = lazy(async () => ({
  default: (await import("./components/DatabaseDialog")).DatabaseDialog,
}));
const SqlWorkspaceDialog = lazy(async () => ({
  default: (await import("./components/SqlWorkspaceDialog")).SqlWorkspaceDialog,
}));
const DbExportDialog = lazy(async () => ({
  default: (await import("./components/DbExportDialog")).DbExportDialog,
}));
const DiagnosticsPanel = lazy(async () => ({
  default: (await import("./components/DiagnosticsPanel")).DiagnosticsPanel,
}));
const ChangesPanel = lazy(async () => ({
  default: (await import("./components/ChangesPanel")).ChangesPanel,
}));
const AnnotationsPanel = lazy(async () => ({
  default: (await import("./components/AnnotationsPanel")).AnnotationsPanel,
}));

registerAppCommands();

export default function App() {
  const meta = useActiveMeta();
  const dataVersion = useStore((s) => s.dataVersion);
  const theme = useStore((s) => s.theme);
  const error = useStore((s) => s.error);
  const setError = useStore((s) => s.setError);

  const jsonImportPath = useStore((s) => s.jsonImport?.path ?? null);
  const columnarOpenPath = useStore((s) => s.columnarOpen?.path ?? null);
  const excelImportPath = useStore((s) => s.excelImport?.path ?? null);
  const dbBrowserOpen = useStore((s) => s.dbBrowser != null);
  const sqlWorkspaceOpen = useStore((s) => s.sqlWorkspace.open);
  const dbExportOpen = useStore((s) => s.dbExport != null);
  const diagnosticsOpen = useStore((s) => s.diagnosticsOpen);
  const changesOpen = useStore((s) => s.changesOpen);
  const annotationsPanelOpen = useStore((s) => s.annotationsPanelOpen);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const [dragOver, setDragOver] = useState(false);

  // Open a list of file paths sequentially through the store's open flow.
  const openPaths = useCallback(async (paths: string[]) => {
    for (const path of paths) await useStore.getState().openPath(path);
  }, []);

  // Initialise persisted state (recent files, theme) once.
  useEffect(() => useStore.getState().init(), []);

  // Check for a newer release once at launch (no-op in dev).
  useEffect(() => {
    void checkForUpdates();
  }, []);

  // Tauri registers listeners asynchronously. StrictMode can unmount the app
  // before those promises resolve, so release late registrations too.
  useEffect(() => {
    let disposed = false;
    const cleanups: UnlistenFn[] = [];
    const report = (error: unknown) => useStore.getState().setError(String(error));
    const track = (registration: Promise<UnlistenFn | UnlistenFn[]>) =>
      registration
        .then((result) => {
          const fns = Array.isArray(result) ? result : [result];
          if (disposed) fns.forEach((fn) => fn());
          else cleanups.push(...fns);
        })
        .catch(report);

    void track(onJobProgress((p) => useStore.getState().handleJobProgress(p)));
    const jobsReady = track(
      onJobFinished(
        (f) =>
          void useStore
            .getState()
            .handleJobFinished(f)
            .finally(() => useStore.getState().advanceProjectOpen()),
      ),
    );
    void track(
      onFollowEvents(
        (update) => useStore.getState().handleFollowUpdate(update),
        (alert) => useStore.getState().handleFollowAlert(alert),
      ),
    );

    void track(
      getCurrentWindow().onCloseRequested(async (event) => {
        // These editors keep drafts outside the document until committed.
        const pending = useStore.getState().pendingCellEdits();
        if (pending && !(await pending)) {
          event.preventDefault();
          return;
        }
        const s = useStore.getState();
        if (s.saving) {
          event.preventDefault();
          s.setError("Wait for the save to finish before closing the window.");
          return;
        }
        if (hasOpenEditor(s) || s.pendingCellEdits()) {
          event.preventDefault();
          s.setError("Finish the open edit or cancel it before closing the window.");
          return;
        }
        if (s.tabs.some((tab) => hasUnsavedChanges(s, tab)) || s.isProjectDirty()) {
          event.preventDefault();
          s.setQuitPromptOpen(true);
        }
      }),
    );

    // Subscribe before draining. Cold starts and subsequent launches both
    // enqueue in Rust, so files cannot fall into the gap or be opened twice.
    let opening = Promise.resolve();
    const drain = () => {
      opening = opening
        .then(async () => {
          if (!disposed) await openPaths(await api.takePendingFiles());
        })
        .catch(report);
    };
    const filesReady = track(listen("open-files", drain));
    void Promise.all([jobsReady, filesReady]).then(drain);

    // The Windows webview intercepts HTML5 drops before we get file paths.
    void track(
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (payload.type === "enter" || payload.type === "over") {
          setDragOver(true);
        } else {
          setDragOver(false);
          if (payload.type === "drop") void openPaths(payload.paths);
        }
      }),
    );

    return () => {
      disposed = true;
      cleanups.forEach((fn) => fn());
    };
  }, [openPaths]);

  // Detect files modified outside CEESVEE whenever the window regains focus.
  useEffect(() => {
    const onFocus = () => void useStore.getState().checkExternalChanges();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Track effective dark mode for the grid theme.
  useEffect(() => {
    const update = () => setDark(document.documentElement.classList.contains("dark"));
    update();
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [theme]);

  // Auto-dismiss errors.
  useEffect(() => {
    if (!error) return;
    const handle = setTimeout(() => setError(null), 6000);
    return () => clearTimeout(handle);
  }, [error, setError]);

  // Global keyboard shortcuts, resolved through the command registry (F11).
  // Bindings are recomputed per keypress from live settings, so shortcut
  // edits take effect immediately without a restart. Capture phase so chords
  // the grid would otherwise swallow (F2) reach the registry first; the
  // editable-target guard keeps typing in inputs unaffected.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Dialogs and Glide's inline editor handle their own shortcuts.
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (target instanceof Element && target.closest("#portal")) return;
      const command = shortcutCommand(e);
      if (!command || command.unavailableReason?.()) return;
      if (
        !command.allowInEditable &&
        (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable)
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      command.run();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div className="flex h-full flex-col bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <Toolbar />
      <ProjectBar />
      <Tabs />
      <SourceBar />
      <FollowBar />
      <ViewWarningBar />
      <ProfileSuggestionBar />
      <FindBar />

      <main className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          {meta ? (
            <LoadBoundary documentId={meta.id}>
              <Grid meta={meta} dataVersion={dataVersion} dark={dark} />
            </LoadBoundary>
          ) : (
            <EmptyState />
          )}
          {dragOver && (
            <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-violet-500/10 backdrop-blur-[1px]">
              <div className="rounded-xl border-2 border-dashed border-violet-400 bg-white/85 px-6 py-4 text-sm font-medium text-violet-700 shadow-lg dark:bg-zinc-900/85 dark:text-violet-300">
                Drop to open
              </div>
            </div>
          )}
        </div>
        {diagnosticsOpen && meta && (
          <LoadBoundary documentId={meta.id}>
            <DiagnosticsPanel />
          </LoadBoundary>
        )}
        {changesOpen && meta && (
          <LoadBoundary documentId={meta.id}>
            <ChangesPanel />
          </LoadBoundary>
        )}
        {annotationsPanelOpen && meta && (
          <LoadBoundary documentId={meta.id}>
            <AnnotationsPanel />
          </LoadBoundary>
        )}
        {meta && <ColumnExplorerPanel />}
        {meta && <FacetsPanel />}
        {meta && <FormView />}
      </main>

      <StatusBar />

      <ToolDialog />
      {jsonImportPath && (
        <LoadBoundary onClose={() => void useStore.getState().dismissJsonImport()}>
          <JsonImportDialog key={jsonImportPath} />
        </LoadBoundary>
      )}
      {columnarOpenPath && (
        <LoadBoundary onClose={() => void useStore.getState().dismissColumnarInspect()}>
          <ParquetInspectDialog key={columnarOpenPath} />
        </LoadBoundary>
      )}
      {excelImportPath && (
        <LoadBoundary onClose={() => void useStore.getState().dismissExcelImport()}>
          <ExcelOpenDialog key={excelImportPath} />
        </LoadBoundary>
      )}
      {dbBrowserOpen && (
        <LoadBoundary onClose={() => void useStore.getState().closeDatabaseDialog()}>
          <DatabaseDialog />
        </LoadBoundary>
      )}
      {sqlWorkspaceOpen && (
        <LoadBoundary onClose={() => void useStore.getState().closeSqlWorkspace()}>
          <SqlWorkspaceDialog />
        </LoadBoundary>
      )}
      {dbExportOpen && (
        <LoadBoundary onClose={() => void useStore.getState().closeDbExport()}>
          <DbExportDialog />
        </LoadBoundary>
      )}
      <CommandPalette />
      <CellEditorDialog />
      <NoteEditorDialog />
      <TagPickerDialog />
      <ReopenDialog />
      <ExternalChangeDialog />
      <OpenModeDialog />
      <ArchiveEntryDialog />
      <QuitDialog />
      <ProjectOpenDialog />
      <ProjectCloseDialog />
      <EncodingIssuesDialog />

      {error && (
        <div className="fixed bottom-10 right-4 z-50 flex max-w-md items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 shadow-lg dark:border-red-900/60 dark:bg-red-950/80 dark:text-red-300">
          <span className="flex-1">{error}</span>
          <button
            onClick={() => setError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-red-100 dark:hover:bg-red-900/60"
          >
            <Close className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}
