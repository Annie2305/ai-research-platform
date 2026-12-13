import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The web app's `@/` paths, for test/proxy-upload-refusal.test.ts, which runs the web proxy route against this API.
  resolve: { alias: [{ find: /^@\/(.*)$/, replacement: `${fileURLToPath(new URL("../web/", import.meta.url))}$1` }] },
  test: {
    globalSetup: ["test/global-setup.ts"],
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
