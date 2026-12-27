import { describe, expect, it } from "vitest";

import { describeRecipeStep, parseRecipeJson, RECIPE_VERSION } from "./recipes";

describe("parseRecipeJson", () => {
  it("round-trips a valid recipe", () => {
    const json = JSON.stringify({
      version: RECIPE_VERSION,
      name: "clean",
      steps: [{ type: "sort", keys: [{ column: "id" }] }],
    });
    const recipe = parseRecipeJson(json);
    expect(recipe.name).toBe("clean");
    expect(recipe.steps).toHaveLength(1);
  });

  it("rejects bad JSON, bad shapes, and future versions", () => {
    expect(() => parseRecipeJson("{nope")).toThrow(/JSON/);
    expect(() => parseRecipeJson("{}")).toThrow(/valid recipe/);
    expect(() => parseRecipeJson("null")).toThrow(/valid recipe/);
    expect(() => parseRecipeJson(JSON.stringify({ version: 99, name: "x", steps: [] }))).toThrow(
      /version 99/,
    );
  });

  it.each([
    null,
    { type: "unknown" },
    { type: "reparse", delimiter: {} },
    { type: "validateProfile" },
    { type: "filter" },
    { type: "transform" },
    { type: "transform", spec: { type: "trim" }, columns: "amount" },
    { type: "sort", keys: [null] },
    { type: "selectColumns", columns: [{}] },
    { type: "deduplicate", keep: "first", spec: { keyColumns: [-1] } },
    { type: "export" },
  ])("rejects malformed steps before rendering %j", (step) => {
    expect(() => parseRecipeJson(JSON.stringify({ version: 1, steps: [step] }))).toThrow(/step 1/);
  });

  it("accepts supported steps with backend defaults", () => {
    const steps = [
      { type: "reparse" },
      { type: "validateProfile", profileId: "p" },
      { type: "filter", spec: { conjunction: "and", nodes: [] } },
      { type: "transform", spec: { type: "trim" } },
      { type: "deduplicate", keep: "first", spec: { keyColumns: [1] } },
      { type: "selectColumns", columns: ["id"] },
      { type: "sort", keys: [{ column: "id" }] },
      {
        type: "export",
        options: {
          delimiter: ",",
          encoding: "UTF-8",
          quoteStyle: "minimal",
          lineEnding: "lf",
          bom: false,
        },
      },
    ];
    const recipe = parseRecipeJson(JSON.stringify({ version: 1, steps }));
    expect(recipe.steps).toEqual(steps);
    expect(recipe.steps.map(describeRecipeStep).every(Boolean)).toBe(true);
  });
});

describe("describeRecipeStep", () => {
  it("covers every step type", () => {
    expect(describeRecipeStep({ type: "selectColumns", columns: ["a", "b"] })).toContain("a, b");
    expect(
      describeRecipeStep({ type: "sort", keys: [{ column: "n", descending: true }] }),
    ).toContain("n desc");
    expect(
      describeRecipeStep({ type: "transform", spec: { type: "trim" }, columns: [] }),
    ).toContain("all columns");
    expect(
      describeRecipeStep({
        type: "deduplicate",
        spec: {
          keyColumns: [],
          trim: false,
          caseInsensitive: false,
          collapseWhitespace: false,
          blankKeysEqual: false,
          excludeBlankKeys: false,
        },
        keep: "first",
      }),
    ).toContain("first");
  });
});
