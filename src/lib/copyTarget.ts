// Resolve what Copy As / Paste Special operate on from the grid selection
// state (F14). Pure and unit-tested; the dialogs stay thin.

/** The active selection rectangle, pre-translated by the caller: display
 * rows plus PHYSICAL columns in display order (F12 layouts can hide and
 * reorder columns, so the rect's x/width cannot be used directly). */
export interface RectSelection {
  y: number;
  height: number;
  cols: number[];
}

export interface CopyTarget {
  /** Display row indices; `null` means every visible row (kept off the IPC
   * wire so a million-row copy doesn't ship a million-entry array). */
  rows: number[] | null;
  cols: number[];
}

/**
 * The rows/columns a copy should cover. "visible" copies the whole filtered
 * view; "selection" prefers the active rectangle, then row markers, then
 * column markers. All columns are PHYSICAL indices.
 */
export function resolveCopyTarget(
  scope: "selection" | "visible",
  rect: RectSelection | null,
  selectedRows: number[],
  selectedCols: number[],
  visibleCols: number[],
): CopyTarget | null {
  if (scope === "visible") return { rows: null, cols: visibleCols };
  if (rect) {
    return {
      rows: Array.from({ length: rect.height }, (_, i) => rect.y + i),
      cols: [...rect.cols],
    };
  }
  if (selectedRows.length) return { rows: [...selectedRows], cols: visibleCols };
  if (selectedCols.length) {
    const selected = new Set(selectedCols);
    return { rows: null, cols: visibleCols.filter((col) => selected.has(col)) };
  }
  return null;
}

/** Clipboard payloads past this many characters ask for confirmation. */
export const CLIPBOARD_WARN_CHARS = 8_000_000;
