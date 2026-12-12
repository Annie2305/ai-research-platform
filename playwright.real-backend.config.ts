import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/**
 * E2E against the real backend (tickets 09 and 10): identity, workbenches and chat come from apps/api on PostgreSQL
 * and Redis, with the agent-worker running the scripted development model. File workflows also use the real API
 * (ticket 15); the mock remains available only for routes not implemented yet. The default suite includes storage,
 * chat, Library, settings, switcher and workbench deletion. Pass other spec files on the command line to try them.
 *
 * Needs a running PostgreSQL and Redis. E2E_DATABASE_URL is a database this run may WIPE: the API resets, migrates and
 * seeds it on start (allowed only because DEPLOYMENT_ENV=ci). E2E_REDIS_URL is a Redis it may write to. Without Docker:
 *   npm run db:local -w @arp/api -- start      # prints DATABASE_URL
 *   npm run redis:local -w @arp/api -- start   # prints REDIS_URL
 *   E2E_DATABASE_URL=<that URL> E2E_REDIS_URL=<that URL> npm run test:e2e:real
 *   npm run db:local -w @arp/api -- stop && npm run redis:local -w @arp/api -- stop
 */
const DATABASE_URL = process.env.E2E_DATABASE_URL;
if (!DATABASE_URL) throw new Error("E2E_DATABASE_URL is required (a PostgreSQL database this run may wipe). See playwright.real-backend.config.ts.");
const REDIS_URL = process.env.E2E_REDIS_URL;
if (!REDIS_URL) throw new Error("E2E_REDIS_URL is required (a Redis this run may write to). See playwright.real-backend.config.ts.");

const REAL_API_PORT = 18090;
// The real API's content-origin listener (ticket 17). The web app frames previews from it, and the AC-05 specs assert
// preview URLs against it (helpers read E2E_CONTENT_ORIGIN, inherited by the test workers).
const REAL_CONTENT_PORT = 18091;
const REAL_CONTENT_ORIGIN = `http://localhost:${REAL_CONTENT_PORT}`;
process.env.E2E_CONTENT_ORIGIN = REAL_CONTENT_ORIGIN;
// Unified File Storage (ticket 16), shared by the API, agent-worker and job-worker. A 4 KiB object minimum makes the
// job-worker pack and place standalone objects underneath the UI workflows, so reads are checked after packing too.
const STORAGE = {
  STORAGE_BACKEND: "filesystem",
  STORAGE_FS_ROOT: process.env.E2E_STORAGE_FS_ROOT ?? join(tmpdir(), "arp-e2e-objects"),
  STORAGE_MIN_OBJECT_BYTES: "4096",
  STORAGE_OBJECT_MARGIN_BYTES: "0",
};

// Ticket 27: the Python specs (and ticket 36's script tool spec) need a container engine for the sandbox; without one it skips with this reason (the same
// checks as apps/sandbox-manager/test/harness.ts, which the job-worker script uses; this config loads as CommonJS).
const engine = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 20_000 }).status === 0;
process.env.E2E_SANDBOX_SKIP_REASON ??= !engine("info", "--format", "{{.ServerVersion}}") ? "no container runtime (docker info failed)" : !engine("compose", "version") ? "docker compose v2 is not available" : "";

type WebServer = Exclude<NonNullable<typeof base.webServer>, unknown[]>;
const [mock, web] = base.webServer as WebServer[];

export default defineConfig({
  ...base,
  testIgnore: undefined,
  testMatch: process.argv.some((a) => a.endsWith(".spec.ts")) ? undefined : ["shell.spec.ts", "chat-real.spec.ts", "settings.spec.ts", "library-real.spec.ts", "library-ui-real.spec.ts", "workbench-removal.spec.ts", "typography.spec.ts", "storage-real.spec.ts", "previews.spec.ts", "upload-feedback.spec.ts", "chat-attachments.spec.ts", "file-search.spec.ts", "shared-source.spec.ts", "trash.spec.ts", "python-real.spec.ts", "script-tools-real.spec.ts"],
  webServer: [
    {
      command: "npm run e2e:serve -w @arp/api",
      url: `http://127.0.0.1:${REAL_API_PORT}/healthz`,
      env: {
        DATABASE_URL,
        REDIS_URL,
        AUTH_MODE: "dev",
        DEPLOYMENT_ENV: "ci",
        DEV_AUTH_DEFAULT_USER: "researcher",
        API_HOST: "127.0.0.1",
        API_PORT: String(REAL_API_PORT),
        LOG_LEVEL: "warn",
        CONTENT_PORT: String(REAL_CONTENT_PORT),
        CONTENT_ORIGIN: REAL_CONTENT_ORIGIN,
        APP_ORIGIN: "http://localhost:13000",
        ...STORAGE,
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // Starts after the API has reset and migrated the database; it has no HTTP port, so wait for its log line.
      command: "npm run worker -w @arp/api",
      wait: { stdout: /agent-worker started/ },
      env: { DATABASE_URL, REDIS_URL, DEPLOYMENT_ENV: "ci", AGENT_PROVIDER_ATTRIBUTION: "none", AGENT_DEV_STREAM_DELAY_MS: "25", ...STORAGE },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // With a container engine, also a Sandbox Manager for run_python (ticket 27), removed again on SIGTERM. Redis
      // carries the workbench events (outputs in the open Explorer) and the job-done notification the tool waits for.
      // Not through npx: the signal must reach the script itself, which removes the manager.
      command: "node --import tsx scripts/e2e-job-worker.ts",
      cwd: "apps/api",
      wait: { stdout: /job-worker started/ },
      env: { DATABASE_URL, REDIS_URL, DEPLOYMENT_ENV: "ci", STORAGE_PACK_INTERVAL_MS: "1000", ...STORAGE },
      reuseExistingServer: false,
      // The first run builds the sandbox and manager images (several minutes).
      timeout: 1_200_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 20_000 },
    },
    mock!,
    { ...web!, env: { ...web!.env, PLATFORM_API_URL: `http://127.0.0.1:${REAL_API_PORT}`, NEXT_PUBLIC_CONTENT_ORIGIN: REAL_CONTENT_ORIGIN } },
  ],
});
