import type { FindMatch, FindMatches } from "../types";

/** Validate the bridge response once. Navigation relies on sorted hits. */
export function checkedMatches(matches: FindMatches): FindMatches {
  if (Array.isArray(matches)) {
    let row = -1,
      col = -1;
    for (const hit of matches) {
      if (
        !Number.isSafeInteger(hit?.row) ||
        !Number.isSafeInteger(hit.col) ||
        hit.row < 0 ||
        hit.col < 0 ||
        hit.row < row ||
        (hit.row === row && hit.col <= col)
      )
        throw new Error("Invalid search coordinates.");
      row = hit.row;
      col = hit.col;
    }
  } else {
    if (
      !Number.isSafeInteger(matches?.stride) ||
      matches.stride < 1 ||
      !Array.isArray(matches.cells)
    )
      throw new Error("Invalid search results.");
    let last = -1;
    for (const cell of matches.cells) {
      if (!Number.isSafeInteger(cell) || cell <= last) throw new Error("Invalid search offset.");
      last = cell;
    }
  }
  return matches;
}

export const matchCount = (matches: FindMatches) =>
  Array.isArray(matches) ? matches.length : matches.cells.length;

/** Decode only the hit the user is navigating to. */
export function matchAt(matches: FindMatches, index: number): FindMatch | undefined {
  if (Array.isArray(matches)) return matches[index];
  const cell = matches.cells[index];
  if (cell == null) return;
  return { row: Math.floor(cell / matches.stride), col: cell % matches.stride };
}

/** Keep the current hit on refresh, or move past it after a replacement. */
export function matchIndexFrom(
  matches: FindMatches,
  current: FindMatch,
  mode: "after" | "atOrAfter" = "after",
): number {
  let lo = 0;
  let hi = matchCount(matches);
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const hit = matchAt(matches, mid)!;
    if (
      hit.row < current.row ||
      (hit.row === current.row &&
        (hit.col < current.col || (hit.col === current.col && mode === "after")))
    )
      lo = mid + 1;
    else hi = mid;
  }
  return lo === matchCount(matches) ? 0 : lo;
}
