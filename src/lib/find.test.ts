import { describe, expect, it } from "vitest";

import { checkedMatches, matchIndexFrom, matchAt, matchCount } from "./find";
import type { FindMatches } from "../types";

const hits = [
  { row: 0, col: 1 },
  { row: 3, col: 2 },
  { row: 3, col: 4 },
  { row: 9, col: 0 },
];
const compact = { stride: 5, cells: [1, 17, 19, 45] };

describe("row-major search results", () => {
  it.each([{ matches: hits }, { matches: compact }])(
    "navigates, skips replaced cells and wraps",
    ({ matches }) => {
      expect(checkedMatches(matches)).toBe(matches);
      expect(matchCount(matches)).toBe(4);
      expect(hits.map((_, i) => matchAt(matches, i))).toEqual(hits);
      expect(matchAt(matches, 4)).toBeUndefined();
      expect(matchIndexFrom(matches, hits[1])).toBe(2);
      expect(matchIndexFrom(matches, hits[1], "atOrAfter")).toBe(1);
      expect(matchIndexFrom(matches, hits[3], "atOrAfter")).toBe(3);
      expect(matchIndexFrom(matches, { row: 3, col: 3 })).toBe(2);
      expect(matchIndexFrom(matches, { row: 0, col: 0 })).toBe(0);
      expect(matchIndexFrom(matches, hits[3])).toBe(0);
      expect(matchIndexFrom([], hits[1])).toBe(0);
    },
  );

  it("handles offsets above 32 bits without truncation", () => {
    const cell = 2 ** 36 + 32;
    expect(matchAt(checkedMatches({ stride: 1024, cells: [cell] }), 0)).toEqual({
      row: 2 ** 26,
      col: 32,
    });
  });

  it("rejects invalid, unsorted or repeated hits at the native boundary", () => {
    for (const bad of [
      null,
      {},
      { stride: 1, cells: null },
      { stride: 0, cells: [1] },
      { stride: 1, cells: [2, -1] },
      { stride: 3, cells: [1, 1] },
      { stride: 2, cells: [1.5] },
      { stride: 2, cells: [2 ** 53] },
      [{ row: 0, col: -1 }],
      [
        { row: 0, col: 1 },
        { row: 0, col: 0 },
      ],
      [null],
    ]) {
      expect(() => checkedMatches(bad as FindMatches)).toThrow(/invalid search/i);
    }
  });
});
