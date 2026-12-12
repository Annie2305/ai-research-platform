import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["test/global-setup.ts"],
    testTimeout: 30_000,
    // The AC-13 suite builds the sandbox and manager images on its first run.
    hookTimeout: 900_000,
    // Sandbox suites share one container engine; run files one at a time.
    fileParallelism: false,
  },
});
