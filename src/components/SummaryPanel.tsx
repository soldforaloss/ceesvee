import { useEffect, useState } from "react";

import { formatNumber } from "../lib/format";
import { columnSummaries } from "../lib/tauri";
import { useActiveMeta, useStore } from "../store/useStore";
import type { ColumnKind, ColumnSummary } from "../types";
import { Modal } from "./Modal";

const KIND_STYLES: Record<ColumnKind, string> = {
  number: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  date: "bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
  bool: "bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  text: "bg-zinc-100 text-zinc-600 dark:bg-zinc-700/40 dark:text-zinc-300",
};

export function SummaryPanel({ onClose }: { onClose: () => void }) {
  const meta = useActiveMeta();
  const schemaRevision = useStore((s) => s.schemaInfo?.schemaRevision ?? 0);
  const [rows, setRows] = useState<ColumnSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = meta?.id;
  const revision = meta?.revision;

  useEffect(() => {
    if (id == null || revision == null) return;
    let active = true;
    setRows(null);
    setError(null);
    void columnSummaries(id, revision).then(
      (result) => {
        if (active) setRows(result);
      },
      (failure) => {
        if (active) setError(String(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [id, revision, schemaRevision]);

  if (!meta) return null;

  return (
    <Modal title="Column summaries" onClose={onClose} size="xl">
      {meta.filtered && (
        <p className="mb-3 rounded bg-violet-50 px-2 py-1.5 text-xs text-violet-700 dark:bg-violet-500/10 dark:text-violet-300">
          Summaries ignore the active row filter.
        </p>
      )}
      {rows?.some((cs) => cs.sampled) && (
        <p className="mb-3 rounded bg-amber-50 px-2 py-1.5 text-xs text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
          These statistics cover the first {(rows[0]?.count ?? 0).toLocaleString()} rows of{" "}
          {meta.totalRowCount.toLocaleString()}. Use the column explorer to profile the entire file.
        </p>
      )}
      {error ? (
        <p className="p-3 text-sm text-red-600 dark:text-red-300" role="alert">
          {error}
        </p>
      ) : !rows ? (
        <p className="py-8 text-center text-sm text-zinc-400">Analysing columns…</p>
      ) : (
        <div className="max-h-[60vh] overflow-auto">
          <table className="w-full border-collapse text-sm">
            <thead className="sticky top-0 bg-white dark:bg-zinc-900">
              <tr className="text-left text-xs uppercase tracking-wide text-zinc-400">
                <th className="py-1.5 pr-3 font-medium">Column</th>
                <th className="py-1.5 pr-3 font-medium">Type</th>
                <th className="py-1.5 pr-3 text-right font-medium">Filled</th>
                <th className="py-1.5 pr-3 text-right font-medium">Empty</th>
                <th className="py-1.5 pr-3 text-right font-medium">Unique</th>
                <th className="py-1.5 pr-3 text-right font-medium">Min</th>
                <th className="py-1.5 pr-3 text-right font-medium">Max</th>
                <th className="py-1.5 text-right font-medium">Mean</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((cs) => {
                const name = meta.headers[cs.column] || `Column ${cs.column + 1}`;
                const filled = cs.count - cs.nulls;
                return (
                  <tr key={cs.column} className="border-t border-zinc-100 dark:border-zinc-800">
                    <td
                      className="max-w-[14rem] truncate py-1.5 pr-3 font-medium text-zinc-700 dark:text-zinc-200"
                      title={name}
                    >
                      {name}
                    </td>
                    <td className="py-1.5 pr-3">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${KIND_STYLES[cs.kind]}`}
                      >
                        {cs.kind}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 text-right tabular-nums text-zinc-600 dark:text-zinc-300">
                      {formatNumber(filled)}
                    </td>
                    <td className="py-1.5 pr-3 text-right tabular-nums text-zinc-500">
                      {formatNumber(cs.nulls)}
                    </td>
                    <td className="py-1.5 pr-3 text-right tabular-nums text-zinc-600 dark:text-zinc-300">
                      {formatNumber(cs.unique)}
                    </td>
                    <td className="py-1.5 pr-3 text-right tabular-nums text-zinc-600 dark:text-zinc-300">
                      {cs.numeric ? formatNumber(cs.numeric.min) : "—"}
                    </td>
                    <td className="py-1.5 pr-3 text-right tabular-nums text-zinc-600 dark:text-zinc-300">
                      {cs.numeric ? formatNumber(cs.numeric.max) : "—"}
                    </td>
                    <td className="py-1.5 text-right tabular-nums text-zinc-600 dark:text-zinc-300">
                      {cs.numeric ? formatNumber(cs.numeric.mean) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
