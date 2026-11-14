import { defineConfig } from "@playwright/test";
import base from "../../playwright.config";
import { resolve } from "node:path";

const root = resolve(__dirname, "../..");
type WebServer = Exclude<NonNullable<typeof base.webServer>, unknown[]>;
const servers = base.webServer as WebServer[];
export default defineConfig({
  ...base,
  testDir: resolve(__dirname, "probes"),
  testIgnore: undefined,
  outputDir: resolve(__dirname, "artifacts"),
  webServer: servers.map(server => ({ ...server, cwd: server.cwd ? resolve(root, server.cwd) : root })),
});
