import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";

import {
  getBatchReport,
  getColumnarExportReport,
  getExcelImportPreview,
  getExcelInspect,
  getJsonImportPreview,
} from "./tauri";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it.each([
  ["get_batch_report", getBatchReport],
  ["get_columnar_export_report", getColumnarExportReport],
  ["get_excel_import_preview", getExcelImportPreview],
  ["get_excel_inspect", getExcelInspect],
  ["get_json_import_preview", getJsonImportPreview],
] as const)("%s transfers its finished result to the store", async (name, get) => {
  const result = { jobId: 42 };
  vi.mocked(invoke).mockResolvedValueOnce(result);
  expect(await get(42)).toBe(result);
  expect(invoke).toHaveBeenLastCalledWith(name, { jobId: 42, consume: true });
});
