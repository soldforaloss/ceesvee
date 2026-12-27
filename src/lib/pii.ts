// Pure helpers for PII detection (F28).

/**
 * Exclude both detector hits and dictionary flags from a non-PII export.
 * Returns null when every column is flagged.
 */
export function nonPiiColumns(
  findings: { column: number }[],
  columnCount: number,
): number[] | null {
  const flagged = new Set(findings.map((f) => f.column));
  const safe = Array.from({ length: columnCount }, (_, i) => i).filter((i) => !flagged.has(i));
  return safe.length > 0 ? safe : null;
}

/** Whether a redaction action needs its secret filled in before previewing. */
export function redactionNeedsSecret(kind: string, secret: string): boolean {
  return kind === "pseudonymize" && secret.trim() === "";
}
