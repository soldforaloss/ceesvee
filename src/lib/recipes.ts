// Pure helpers for batch recipes (F25).

import type { Recipe, RecipeStep } from "../types";
import { TRANSFORMS } from "./transforms";

export const RECIPE_VERSION = 1;

/** One-line description of a step for the builder list. */
export function describeRecipeStep(step: RecipeStep): string {
  switch (step.type) {
    case "reparse":
      return `Parse settings (${step.delimiter ?? "auto"} delimiter, ${step.encoding ?? "auto"} encoding)`;
    case "validateProfile":
      return `Validate against profile ${step.profileId}${step.failOnIssues ? " (fail on issues)" : ""}`;
    case "filter":
      return "Keep rows matching the captured filter";
    case "transform":
      return `Transform: ${step.spec.type}${
        step.columns && step.columns.length > 0
          ? ` on ${step.columns.join(", ")}`
          : " on all columns"
      }`;
    case "deduplicate":
      return `Deduplicate (keep ${step.keep})`;
    case "selectColumns":
      return `Keep columns: ${step.columns.join(", ")}`;
    case "sort":
      return `Sort by ${step.keys.map((k) => `${k.column}${k.descending ? " desc" : ""}`).join(", ")}`;
    case "export":
      return `Export (${step.options.delimiter === "," ? "CSV" : "delimited"}, ${step.options.encoding})`;
  }
}

/** Check the fields the builder reads before rendering an imported step.
 * The native batch validator also checks engine-specific arguments before running. */
function validStep(step: RecipeStep): boolean {
  if (!step || typeof step !== "object") return false;
  const columnList = (value: unknown) =>
    Array.isArray(value) && value.every((column) => typeof column === "string");
  switch (step.type) {
    case "reparse":
      return (
        (step.delimiter == null || typeof step.delimiter === "string") &&
        (step.encoding == null || typeof step.encoding === "string") &&
        (step.hasHeaderRow == null || typeof step.hasHeaderRow === "boolean")
      );
    case "validateProfile":
      return typeof step.profileId === "string";
    case "filter":
      return Array.isArray(step.spec?.nodes) && ["and", "or"].includes(step.spec.conjunction);
    case "transform":
      return (
        TRANSFORMS.some((t) => t.type === step.spec?.type) &&
        (step.columns === undefined || columnList(step.columns))
      );
    case "deduplicate":
      return (
        ["first", "last", "mostComplete"].includes(step.keep) &&
        Array.isArray(step.spec?.keyColumns) &&
        step.spec.keyColumns.length > 0 &&
        step.spec.keyColumns.every((n) => Number.isSafeInteger(n) && n >= 0)
      );
    case "selectColumns":
      return columnList(step.columns);
    case "sort":
      return (
        Array.isArray(step.keys) &&
        step.keys.every(
          (key) =>
            typeof key?.column === "string" &&
            (key.descending === undefined || typeof key.descending === "boolean"),
        )
      );
    case "export":
      return (
        typeof step.options?.delimiter === "string" && typeof step.options.encoding === "string"
      );
    default:
      return false;
  }
}

/**
 * Parse a saved recipe file: JSON with the current version and a step list.
 * Unknown versions fail with a migration message instead of guessing.
 */
export function parseRecipeJson(text: string): Recipe {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("this is not a valid recipe file (bad JSON)");
  }
  const recipe = raw as Partial<Recipe>;
  if (!recipe || typeof recipe.version !== "number" || !Array.isArray(recipe.steps)) {
    throw new Error("this is not a valid recipe file");
  }
  if (recipe.version !== RECIPE_VERSION) {
    throw new Error(
      `this recipe is version ${recipe.version}, but this CEESVEE understands version ${RECIPE_VERSION} — re-create it`,
    );
  }
  const invalid = recipe.steps.findIndex((step) => !validStep(step));
  if (invalid !== -1) throw new Error(`Invalid or unsupported recipe step ${invalid + 1}`);
  return {
    version: recipe.version,
    name: typeof recipe.name === "string" ? recipe.name : "recipe",
    steps: recipe.steps,
  };
}
