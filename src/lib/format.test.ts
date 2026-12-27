import { describe, expect, it } from "vitest";
import { formatNumber } from "./format";

describe("formatNumber", () => {
  it("keeps integers integral with locale grouping", () => {
    expect(formatNumber(1000)).toBe((1000).toLocaleString());
    expect(formatNumber(-5)).toBe((-5).toLocaleString());
  });

  it("bounds fractional precision", () => {
    expect(formatNumber(1 / 3)).toBe(
      (0.333333).toLocaleString(undefined, { maximumFractionDigits: 6 }),
    );
    expect(formatNumber(2.5)).toBe((2.5).toLocaleString());
  });

  it.each([null, undefined, NaN, Infinity, -Infinity])("marks unavailable summaries (%s)", (n) => {
    expect(formatNumber(n)).toBe("—");
  });
});
