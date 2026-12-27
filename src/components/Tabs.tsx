import { useLayoutEffect, useRef } from "react";

import { useStore, useUnsavedTabs } from "../store/useStore";
import { Close, Dot } from "./Icons";

export function Tabs() {
  const tabs = useStore((s) => s.tabs);
  const unsaved = useUnsavedTabs();
  const activeId = useStore((s) => s.activeId);
  const setActive = useStore((s) => s.setActive);
  const closeTab = useStore((s) => s.closeTab);
  const current = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    current.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId]);

  if (tabs.length === 0) return null;

  return (
    <div className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-zinc-200 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900">
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <div
            key={tab.id}
            ref={active ? current : null}
            className={`group flex max-w-[220px] shrink-0 items-center border-r border-zinc-200 pr-2 text-sm dark:border-zinc-800 ${
              active
                ? "bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100"
                : "text-zinc-500 hover:bg-zinc-200/60 dark:text-zinc-400 dark:hover:bg-zinc-800/60"
            }`}
          >
            <button
              onClick={() => setActive(tab.id)}
              aria-pressed={active}
              title={tab.path ?? tab.fileName}
              className="flex h-full min-w-0 items-center gap-1.5 pl-3 pr-2 focus-visible:-outline-offset-2"
            >
              {unsaved.includes(tab) && <Dot className="h-2 w-2 shrink-0 text-violet-500" />}
              <span className="truncate">{tab.fileName}</span>
            </button>
            <button
              onClick={() => void closeTab(tab.id)}
              className="shrink-0 rounded p-0.5 text-zinc-400 opacity-0 hover:bg-zinc-300 hover:text-zinc-700 group-focus-within:opacity-100 group-hover:opacity-100 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
              aria-label={`Close ${tab.fileName}`}
              title="Close"
            >
              <Close className="h-3 w-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
