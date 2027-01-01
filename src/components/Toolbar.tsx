import { useEffect, useRef, useState } from "react";

import { registry } from "../lib/commands";
import { bindingLabel } from "../lib/shortcuts";
import { checkForUpdates } from "../lib/updater";
import { hasUnsavedChanges, useActiveMeta, useStore } from "../store/useStore";
import {
  BarChart,
  Bookmark,
  ChevronDown,
  ColumnPlus,
  Diff,
  Dots,
  Download,
  FilePlus,
  Filter,
  FolderOpen,
  Layers,
  Close,
  Save as SaveIcon,
  Moon,
  Pulse,
  Redo,
  Refresh,
  RowPlus,
  Save,
  Search,
  SortIcon,
  Stats,
  Sun,
  Trash,
  Undo,
  Wand,
} from "./Icons";
import { Logo } from "./Logo";

interface ToolItem {
  label: string;
  title?: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
}

export function Toolbar() {
  const meta = useActiveMeta();
  const setModal = useStore((s) => s.setModal);
  const theme = useStore((s) => s.theme);
  const recent = useStore((s) => s.recent);
  const canReopen = useStore((s) => s.closedPaths.length > 0);
  const saving = useStore((s) => s.saving);
  const hasChanges = useStore((s) => s.tabs.some((tab) => hasUnsavedChanges(s, tab)));
  const [moreOpen, setMoreOpen] = useState(false);

  const [projectOpen, setProjectOpen] = useState(false);
  const project = useStore((s) => s.project);
  const projectNew = useStore((s) => s.projectNew);
  const projectNewFromTemplate = useStore((s) => s.projectNewFromTemplate);
  const projectPickAndOpen = useStore((s) => s.projectPickAndOpen);
  const projectSave = useStore((s) => s.projectSave);
  const projectSaveTemplate = useStore((s) => s.projectSaveTemplate);
  const requestCloseProject = useStore((s) => s.requestCloseProject);

  const newDoc = useStore((s) => s.newDoc);
  const openDialog = useStore((s) => s.openDialog);
  const openPath = useStore((s) => s.openPath);
  const saveActive = useStore((s) => s.saveActive);
  const undo = useStore((s) => s.undo);
  const redo = useStore((s) => s.redo);
  const insertRows = useStore((s) => s.insertRows);
  const deleteRows = useStore((s) => s.deleteRows);
  const insertColumn = useStore((s) => s.insertColumn);
  const setFindOpen = useStore((s) => s.setFindOpen);
  const findIsOpen = useStore((s) => s.find.open);
  const setTheme = useStore((s) => s.setTheme);
  const diagnosticsOpen = useStore((s) => s.diagnosticsOpen);
  const setDiagnosticsOpen = useStore((s) => s.setDiagnosticsOpen);
  const explorerOpen = useStore((s) => s.explorer.open);
  const setExplorerOpen = useStore((s) => s.setExplorerOpen);
  const facetsOpen = useStore((s) => s.facets.open);
  const setFacetsOpen = useStore((s) => s.setFacetsOpen);
  const annotationsPanelOpen = useStore((s) => s.annotationsPanelOpen);
  const setAnnotationsPanelOpen = useStore((s) => s.setAnnotationsPanelOpen);

  const hasDoc = meta !== null;
  // Indexed read-only documents (F10): every mutating tool is disabled; the
  // analysis tools (find, filter, diagnostics, explorer, export, …) stay live.
  const readOnly = meta?.backing === "indexedReadOnly" || !!meta?.follow;

  const addRow = () => {
    const { selectedRows } = useStore.getState();
    const at = selectedRows.length
      ? selectedRows.reduce((a, b) => Math.max(a, b)) + 1
      : (meta?.rowCount ?? 0);
    void insertRows(at, 1);
  };

  const removeRows = () => {
    const { selectedRows } = useStore.getState();
    if (selectedRows.length) void deleteRows(selectedRows);
  };

  const addColumn = () => {
    if (!meta) return;
    void insertColumn(meta.colCount, `Column ${meta.colCount + 1}`);
  };

  const cycleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
  };

  // These two groups render inline on wide windows and collapse into the
  // "More tools" menu on narrow ones, so nothing gets clipped.
  const rowColumnTools: ToolItem[] = [
    { label: "Insert row", icon: <RowPlus />, onClick: addRow, disabled: !hasDoc || readOnly },
    {
      label: "Delete selected rows",
      icon: <Trash />,
      onClick: removeRows,
      disabled: !hasDoc || readOnly,
    },
    {
      label: "Add column",
      icon: <ColumnPlus />,
      onClick: addColumn,
      disabled: !hasDoc || readOnly,
    },
  ];

  const dataTools: ToolItem[] = [
    {
      label: "Find & replace",
      title: "Find & replace (Ctrl+F)",
      icon: <Search />,
      onClick: () => setFindOpen(!findIsOpen),
      active: findIsOpen,
      disabled: !hasDoc,
    },
    {
      label: "Filter rows…",
      icon: <Filter />,
      onClick: () => setModal("filter"),
      active: !!meta?.filtered,
      disabled: !hasDoc,
    },
    {
      label: "Sort…",
      icon: <SortIcon />,
      onClick: () => setModal("sort"),
      disabled: !hasDoc || readOnly,
    },
    {
      label: "Clean data…",
      title: "Previewable cleanup transformations",
      icon: <Wand />,
      onClick: () => setModal("transform"),
      disabled: !hasDoc || readOnly,
    },
    {
      label: "Find duplicates…",
      title: "Find and remove duplicate rows",
      icon: <Layers />,
      onClick: () => setModal("dedup"),
      disabled: !hasDoc,
    },
    {
      label: "Compare…",
      title: "Compare with another open document",
      icon: <Diff />,
      onClick: () => setModal("compare"),
      disabled: !hasDoc,
    },
    {
      label: "Column summaries",
      icon: <Stats />,
      onClick: () => setModal("summaries"),
      disabled: !hasDoc,
    },
    {
      label: "Column explorer",
      title: "Interactive column profiling and filtering",
      icon: <BarChart />,
      onClick: () => setExplorerOpen(!explorerOpen),
      active: explorerOpen,
      disabled: !hasDoc,
    },
    {
      label: "Facets",
      title: "Multi-facet exploration (cross-filtered)",
      icon: <Layers />,
      onClick: () => setFacetsOpen(!facetsOpen),
      active: facetsOpen,
      disabled: !hasDoc,
    },
    {
      label: "Diagnostics",
      title: "Data-fidelity diagnostics",
      icon: <Pulse />,
      onClick: () => setDiagnosticsOpen(!diagnosticsOpen),
      active: diagnosticsOpen,
      disabled: !hasDoc,
    },
    {
      label: "Annotations",
      title: "Row bookmarks, tags & notes",
      icon: <Bookmark />,
      onClick: () => setAnnotationsPanelOpen(!annotationsPanelOpen),
      active: annotationsPanelOpen,
      disabled: !hasDoc,
    },
    { label: "Export…", icon: <Download />, onClick: () => setModal("export"), disabled: !hasDoc },
    { label: "File profiles…", icon: <Bookmark />, onClick: () => setModal("profiles") },
  ];

  return (
    <div className="z-30 flex h-11 shrink-0 items-center gap-1 border-b border-zinc-200 bg-zinc-50/80 px-2 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/80">
      <span className="mr-1 flex select-none items-center gap-1.5 px-1 font-semibold tracking-tight text-violet-600 dark:text-violet-400">
        <Logo className="h-5 w-5" />
        CEESVEE
      </span>

      <Tool title="New (Ctrl+N)" onClick={() => void newDoc()}>
        <FilePlus />
      </Tool>

      <div className="relative flex">
        <Tool title="Open one or more files (Ctrl+O)" onClick={() => void openDialog()}>
          <FolderOpen />
        </Tool>
        <FileMenu title="Recent files" disabled={!canReopen && !recent.length}>
          <FileCommand id="file.reopenClosed" disabled={!canReopen} />
          <div className="border-y border-zinc-200 dark:border-zinc-700">
            {recent.map((path) => (
              <button
                key={path}
                onClick={() => void openPath(path)}
                className="block w-full truncate px-3 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-700"
                dir="rtl"
                title={path}
              >
                <bdi dir="ltr">{path}</bdi>
              </button>
            ))}
          </div>
          <FileCommand id="file.clearRecent" />
        </FileMenu>
      </div>

      <div className="relative flex">
        <Tool
          title={readOnly ? "Read-only — use Export instead" : "Save (Ctrl+S)"}
          onClick={() => void saveActive(false)}
          disabled={!hasDoc || readOnly || !!saving}
        >
          <Save />
        </Tool>
        <FileMenu title="Save options" disabled={!hasDoc || !!saving}>
          <FileCommand id="file.saveAs" disabled={readOnly} />
          <FileCommand id="file.saveAll" disabled={!hasChanges} />
        </FileMenu>
      </div>

      <Divider />

      <div className="relative flex">
        <Tool
          title="Project workspace"
          onClick={() => setProjectOpen((o) => !o)}
          active={projectOpen || !!project}
        >
          <Layers />
        </Tool>
        {projectOpen && (
          <div
            className="absolute left-0 top-10 z-40 w-60 overflow-hidden rounded-lg border border-zinc-200 bg-white py-1 text-sm shadow-xl dark:border-zinc-700 dark:bg-zinc-800"
            onMouseLeave={() => setProjectOpen(false)}
          >
            <MenuItem
              label="New project"
              icon={<FilePlus />}
              onClick={() => {
                setProjectOpen(false);
                void projectNew();
              }}
            />
            <MenuItem
              label="New from template…"
              icon={<Bookmark />}
              onClick={() => {
                setProjectOpen(false);
                void projectNewFromTemplate();
              }}
            />
            <MenuItem
              label="Open project…"
              icon={<FolderOpen />}
              onClick={() => {
                setProjectOpen(false);
                void projectPickAndOpen();
              }}
            />
            {project && (
              <>
                <div className="my-1 border-t border-zinc-200 dark:border-zinc-700" />
                <MenuItem
                  label="Save project"
                  icon={<SaveIcon />}
                  onClick={() => {
                    setProjectOpen(false);
                    void projectSave(false);
                  }}
                />
                <MenuItem
                  label="Save project as…"
                  icon={<SaveIcon />}
                  onClick={() => {
                    setProjectOpen(false);
                    void projectSave(true);
                  }}
                />
                <MenuItem
                  label="Save as template…"
                  icon={<Bookmark />}
                  onClick={() => {
                    setProjectOpen(false);
                    void projectSaveTemplate();
                  }}
                />
                <MenuItem
                  label="Close project"
                  icon={<Close />}
                  onClick={() => {
                    setProjectOpen(false);
                    requestCloseProject();
                  }}
                />
              </>
            )}
          </div>
        )}
      </div>

      <Divider />

      <Tool title="Undo (Ctrl+Z)" onClick={() => void undo()} disabled={!meta?.canUndo}>
        <Undo />
      </Tool>
      <Tool title="Redo (Ctrl+Y)" onClick={() => void redo()} disabled={!meta?.canRedo}>
        <Redo />
      </Tool>

      <div className="hidden items-center gap-1 min-[1080px]:flex">
        <Divider />
        {rowColumnTools.map((t) => (
          <Tool
            key={t.label}
            title={t.title ?? t.label}
            onClick={t.onClick}
            disabled={t.disabled}
            active={t.active}
          >
            {t.icon}
          </Tool>
        ))}
        <Divider />
        {dataTools.map((t) => (
          <Tool
            key={t.label}
            title={t.title ?? t.label}
            onClick={t.onClick}
            disabled={t.disabled}
            active={t.active}
          >
            {t.icon}
          </Tool>
        ))}
      </div>

      <div className="flex items-center gap-1 min-[1080px]:hidden">
        <Divider />
        <div className="relative flex">
          <Tool title="More tools" onClick={() => setMoreOpen((o) => !o)} active={moreOpen}>
            <Dots />
          </Tool>
          {moreOpen && (
            <div
              className="absolute left-0 top-10 z-40 max-h-[calc(100vh-4rem)] w-60 overflow-auto rounded-lg border border-zinc-200 bg-white py-1 text-sm shadow-xl dark:border-zinc-700 dark:bg-zinc-800"
              onMouseLeave={() => setMoreOpen(false)}
            >
              <MenuGroup
                label="Rows & columns"
                items={rowColumnTools}
                onPick={() => setMoreOpen(false)}
              />
              <MenuGroup label="Data" items={dataTools} onPick={() => setMoreOpen(false)} />
            </div>
          )}
        </div>
      </div>

      <div className="flex-1" />

      <Tool title="Check for updates" onClick={() => void checkForUpdates({ silent: false })}>
        <Refresh />
      </Tool>
      <Tool title="Toggle theme" onClick={cycleTheme}>
        {theme === "dark" ? <Sun /> : <Moon />}
      </Tool>
    </div>
  );
}

function FileCommand({ id, disabled }: { id: string; disabled?: boolean }) {
  const shortcut = useStore((s) => registry.bindings(s.settings?.shortcutOverrides).byId.get(id));
  const command = registry.byId(id);
  if (!command) return null;
  return (
    <button
      disabled={disabled}
      onClick={() => command.run()}
      className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-zinc-100 disabled:opacity-40 dark:hover:bg-zinc-700"
    >
      {command.title}
      {shortcut && (
        <kbd className="text-xs text-zinc-500 dark:text-zinc-400">{bindingLabel(shortcut)}</kbd>
      )}
    </button>
  );
}

function FileMenu({
  title,
  disabled,
  children,
}: {
  title: string;
  disabled: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    if (disabled) {
      setOpen(false);
      return;
    }
    const outside = (event: Event) => {
      if (!menu.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, disabled]);
  return (
    <div ref={menu} className="flex">
      <button
        ref={trigger}
        title={title}
        aria-expanded={open && !disabled}
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        className="flex items-center rounded px-0.5 text-zinc-500 hover:bg-zinc-200 disabled:opacity-30 dark:hover:bg-zinc-700"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      {open && !disabled && (
        <div
          onClick={(event) => {
            if ((event.target as Element).closest("button")) setOpen(false);
          }}
          className="absolute left-0 top-10 z-40 max-h-[calc(100vh-4rem)] w-80 overflow-auto rounded-lg border border-zinc-200 bg-white py-1 text-sm text-zinc-700 shadow-xl dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
        >
          {children}
        </div>
      )}
    </div>
  );
}

function Tool({
  children,
  title,
  onClick,
  disabled,
  active,
}: {
  children: React.ReactNode;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  return (
    <button
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={`flex h-8 w-8 items-center justify-center rounded text-zinc-600 transition-colors hover:bg-zinc-200 disabled:cursor-default disabled:opacity-30 dark:text-zinc-300 dark:hover:bg-zinc-700 ${
        active ? "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300" : ""
      }`}
    >
      {children}
    </button>
  );
}

function MenuGroup({
  label,
  items,
  onPick,
}: {
  label: string;
  items: ToolItem[];
  onPick: () => void;
}) {
  return (
    <>
      <div className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
        {label}
      </div>
      {items.map((t) => (
        <button
          key={t.label}
          title={t.title ?? t.label}
          disabled={t.disabled}
          onClick={() => {
            onPick();
            t.onClick();
          }}
          className={`flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-zinc-100 disabled:cursor-default disabled:opacity-30 dark:hover:bg-zinc-700 ${
            t.active ? "text-violet-700 dark:text-violet-300" : "text-zinc-700 dark:text-zinc-200"
          }`}
        >
          {t.icon}
          {t.label}
        </button>
      ))}
    </>
  );
}

function MenuItem({
  label,
  icon,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-700"
    >
      <span className="text-zinc-500 dark:text-zinc-400">{icon}</span>
      {label}
    </button>
  );
}

function Divider() {
  return <div className="mx-1 h-5 w-px bg-zinc-300 dark:bg-zinc-700" />;
}
