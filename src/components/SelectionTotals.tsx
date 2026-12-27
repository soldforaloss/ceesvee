import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useEffect, useMemo, useRef, useState } from "react";

import { formatNumber } from "../lib/format";
import { selectionStats } from "../lib/tauri";
import { layoutIsTrivial, projectColumns } from "../lib/viewProjection";
import { useActiveMeta, useStore } from "../store/useStore";
import type { SelectionStats } from "../types";

// Keep selection drags local to this part of the status bar. Column projection
// can itself be large, so defer it until the selection has settled.
export function SelectionTotals() {
  const meta = useActiveMeta();
  const rect = useStore((s) => s.selectionRect);
  const layout = useStore((s) => s.columnLayout);
  const id = meta?.id;
  const revision = meta?.revision;
  const columnIds = meta?.columnIds;
  const request = useMemo(
    () => ({ id, revision, rect, layout, columnIds }),
    [id, revision, rect, layout, columnIds],
  );
  const [reply, setReply] = useState<{
    request: typeof request;
    value: SelectionStats | string;
  } | null>(null);
  const running = useRef(new Map<number, { next?: () => void }>());
  useEffect(() => {
    const { id, revision, rect, layout, columnIds } = request;
    if (id == null || revision == null || !columnIds || !rect || rect.width * rect.height <= 1)
      return;
    let active = true;
    // Allow one scan per document. A slow disk read can outlast many drags.
    // Replace the queued request and let another tab run independently.
    const scan = async () => {
      if (!active) return;
      const prior = running.current.get(id);
      if (prior) {
        prior.next = scan;
        return;
      }
      const task: { next?: () => void } = {};
      running.current.set(id, task);
      try {
        const columns = layoutIsTrivial(layout)
          ? undefined
          : projectColumns(columnIds, layout)
              .physical.slice(rect.x, rect.x + rect.width)
              .sort((a, b) => a - b);
        const range = columns ? { ...rect, width: columns.length } : rect;
        const value = await selectionStats(id, range, revision, columns);
        if (active) setReply({ request, value });
      } catch (error) {
        if (active) setReply({ request, value: String(error) });
      } finally {
        running.current.delete(id);
        task.next?.();
      }
    };
    const timer = setTimeout(scan, 120);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [request]);

  const result = reply?.request === request ? reply.value : null;
  if (typeof result === "string") return <span title={result}>Statistics unavailable</span>;
  if (!result || result.count <= 1) return null;
  return <Values stats={result} />;
}

function Values({ stats }: { stats: SelectionStats }) {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  function value(name: string, label: string, n: number | null) {
    if (n == null || !Number.isFinite(n)) return <span className="px-1">{label} —</span>;
    const formatted = Math.abs(n) >= 1e12 ? n.toExponential(5) : formatNumber(n);
    return (
      <button
        type="button"
        aria-label={`Copy ${name}: ${n}`}
        title={`Copy ${name}: ${n}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          void writeText(String(n))
            .then(() => setCopied(name))
            .catch((error) => useStore.getState().setError(String(error)));
        }}
        className={`rounded px-1.5 py-0.5 hover:bg-violet-100 hover:text-violet-700 focus-visible:outline-violet-500 dark:hover:bg-violet-500/15 dark:hover:text-violet-300 ${copied === name ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200" : ""}`}
      >
        {copied === name
          ? "✓ Copied"
          : name === "selected count"
            ? `${formatted} selected`
            : `${label} ${formatted}`}
      </button>
    );
  }

  return (
    <div className="flex min-w-0 shrink items-center gap-0.5 overflow-x-auto whitespace-nowrap tabular-nums [scrollbar-width:none]">
      {value("selected count", "selected", stats.count)}
      {stats.numericCount > 0 && (
        <>
          {value("sum", "sum", stats.sum)}
          {value("average", "avg", stats.avg)}
          {value("minimum", "min", stats.min)}
          {value("maximum", "max", stats.max)}
        </>
      )}
      <span role="status" className="sr-only">
        {copied && `${copied} copied`}
      </span>
    </div>
  );
}
