import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/**
 * E2E against the real API (ticket 09): identity and workbenches come from apps/api on PostgreSQL; files and chat
 * still come from the mock (see apps/web/next.config.ts). Runs the switcher tests (tests/e2e/shell.spec.ts) by
 * default; pass other spec files on the command line to try them.
 *
 * Needs a running PostgreSQL. Set E2E_DATABASE_URL to a database this run may WIPE: the API resets, migrates and
 * seeds it on start (allowed only because DEPLOYMENT_ENV=ci). Without Docker:
 *   npm run db:local -w @arp/api -- start    # prints DATABASE_URL
 *   E2E_DATABASE_URL=<that URL> npm run test:e2e:real
 *   npm run db:local -w @arp/api -- stop
 */
const DATABASE_URL = process.env.E2E_DATABASE_URL;
if (!DATABASE_URL) throw new Error("E2E_DATABASE_URL is required (a PostgreSQL database this run may wipe). See playwright.real-backend.config.ts.");

const REAL_API_PORT = 18090;

type WebServer = Exclude<NonNullable<typeof base.webServer>, unknown[]>;
const [mock, web] = base.webServer as WebServer[];

export default defineConfig({
  ...base,
  testMatch: process.argv.some((a) => a.endsWith(".spec.ts")) ? undefined : ["shell.spec.ts"],
  webServer: [
    {
      command: "npm run e2e:serve -w @arp/api",
      url: `http://127.0.0.1:${REAL_API_PORT}/healthz`,
      env: {
        DATABASE_URL,
        AUTH_MODE: "dev",
        DEPLOYMENT_ENV: "ci",
        DEV_AUTH_DEFAULT_USER: "researcher",
        API_HOST: "127.0.0.1",
        API_PORT: String(REAL_API_PORT),
        LOG_LEVEL: "warn",
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    mock!,
    { ...web!, env: { ...web!.env, PLATFORM_API_URL: `http://127.0.0.1:${REAL_API_PORT}` } },
  ],
});
