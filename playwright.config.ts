import { defineConfig, devices } from "@playwright/test";

/**
 * E2E seam (ADR-006 seam 3). Phase 1 runs the web app against the mock API + mock content origin.
 * Dedicated ports so a running dev stack is never reused; every run starts from fresh synthetic seed data.
 */
const WEB_PORT = 13000;
const API_PORT = 18080;
const CONTENT_PORT = 18081;
const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;
const CONTENT_ORIGIN = `http://localhost:${CONTENT_PORT}`;

export default defineConfig({
  testDir: "tests/e2e",
  // Real-backend-only specs run under playwright.real-backend.config.ts.
  testIgnore: ["**/*-real.spec.ts"],
  fullyParallel: false, // tests share one in-memory mock store
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  use: {
    baseURL: WEB_ORIGIN,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
  webServer: [
    {
      command: "npm run start -w @arp/mock-api",
      url: `http://localhost:${API_PORT}/healthz`,
      env: {
        MOCK_API_PORT: String(API_PORT),
        MOCK_CONTENT_PORT: String(CONTENT_PORT),
        APP_ORIGIN: WEB_ORIGIN,
        CONTENT_ORIGIN,
        MOCK_RUN_STEP_MS: "60",
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `npx next dev --port ${WEB_PORT}`,
      cwd: "apps/web",
      url: WEB_ORIGIN,
      env: {
        MOCK_API_URL: `http://localhost:${API_PORT}`,
        NEXT_PUBLIC_CONTENT_ORIGIN: CONTENT_ORIGIN,
      },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
