import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Node 26 exposes localStorage without a backing file, masking jsdom's storage.
    execArgv: "localStorage" in globalThis ? ["--no-experimental-webstorage"] : [],
  },
});
