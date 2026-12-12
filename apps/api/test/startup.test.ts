import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, inject, it } from "vitest";
import { createAgentRunQueue, createRedis } from "../src/agent/redis.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { uuidv7 } from "../src/ids.ts";
import { freePort } from "../scripts/local-postgres.ts";

/** Startup: the dev auth kill switch (AR-13.2, security-boundaries §7), migrations and health. */

const API_DIR = fileURLToPath(new URL("..", import.meta.url));
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");

/** Runs the real entry point (`src/main.ts`) with exactly `env` plus PATH. */
function runApi(env: Record<string, string>) {
  const child = spawn(process.execPath, [TSX_CLI, "src/main.ts"], {
    cwd: API_DIR,
    env: { PATH: process.env.PATH ?? "", LOG_LEVEL: "warn", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, exited, output: () => output };
}

describe("dev auth kill switch", () => {
  for (const deploymentEnv of ["production", "staging", "pilot", "", "LOCAL"]) {
    it(`refuses to start with AUTH_MODE=dev and DEPLOYMENT_ENV=${JSON.stringify(deploymentEnv)}`, async () => {
      const env: Record<string, string> = { AUTH_MODE: "dev", DATABASE_URL: inject("databaseUrl"), REDIS_URL: inject("redisUrl"), API_PORT: String(await freePort()) };
      if (deploymentEnv) env.DEPLOYMENT_ENV = deploymentEnv;
      const api = runApi(env);
      expect(await api.exited).toBe(78);
      expect(api.output()).toContain("Refusing to start: AUTH_MODE=dev is allowed only when DEPLOYMENT_ENV is local or ci");
    });
  }

  it("refuses to start without AUTH_MODE, or with a mode that isn't implemented", () => {
    expect(() => loadConfig({ DEPLOYMENT_ENV: "local", DATABASE_URL: "postgres://x" })).toThrow(ConfigError);
    expect(() => loadConfig({ AUTH_MODE: "sso", DEPLOYMENT_ENV: "production", DATABASE_URL: "postgres://x" })).toThrow(/not supported/);
  });

  for (const deploymentEnv of ["local", "ci"]) {
    it(`starts with dev auth in ${deploymentEnv} and serves /healthz`, async () => {
      const port = await freePort();
      const api = runApi({
        AUTH_MODE: "dev",
        DEPLOYMENT_ENV: deploymentEnv,
        DATABASE_URL: inject("databaseUrl"),
        REDIS_URL: inject("redisUrl"),
        API_PORT: String(port),
        API_HOST: "127.0.0.1",
      });
      try {
        let res: Response | undefined;
        for (let i = 0; i < 100 && !res; i++) {
          res = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => undefined);
          if (!res) await new Promise((r) => setTimeout(r, 100));
        }
        expect(res?.status, api.output()).toBe(200);
        expect(res!.headers.get("x-request-id")).toBeTruthy();
      } finally {
        api.child.kill("SIGTERM");
        await api.exited;
      }
    });
  }
});

describe("content origin configuration (ADR-017)", () => {
  const base = { AUTH_MODE: "dev", DEPLOYMENT_ENV: "local", DATABASE_URL: "postgres://x", REDIS_URL: "redis://x" };
  it("defaults to a separate listener on 8081 framed only by the app origin", () => {
    expect(loadConfig(base)).toMatchObject({ contentPort: 8081, contentOrigin: "http://localhost:8081", appOrigin: "http://localhost:3000" });
  });
  it("refuses a content origin equal to the app origin, a shared port, or a non-origin URL", () => {
    expect(() => loadConfig({ ...base, CONTENT_ORIGIN: "http://localhost:3000" })).toThrow(/differ/);
    expect(() => loadConfig({ ...base, API_PORT: "9000", CONTENT_PORT: "9000" })).toThrow(/CONTENT_PORT/);
    expect(() => loadConfig({ ...base, CONTENT_ORIGIN: "http://localhost:8081/p" })).toThrow(/bare origin/);
    expect(() => loadConfig({ ...base, APP_ORIGIN: "javascript:alert(1)" })).toThrow(ConfigError);
  });
});

describe("lineage redaction key (ADR-020)", () => {
  const base = { AUTH_MODE: "dev", DATABASE_URL: "postgres://x", REDIS_URL: "redis://x" };
  it("uses the development key only in local and ci, and refuses short keys", () => {
    expect(loadConfig({ ...base, DEPLOYMENT_ENV: "ci" }).lineageRedactionKey).toBe("arp-local-only-lineage-redaction-key");
    expect(() => loadConfig({ ...base, DEPLOYMENT_ENV: "local", LINEAGE_REDACTION_KEY: "short" })).toThrow(/32 characters/);
    expect(loadConfig({ ...base, DEPLOYMENT_ENV: "local", LINEAGE_REDACTION_KEY: "k".repeat(32) }).lineageRedactionKey).toBe("k".repeat(32));
  });
});

describe("health", () => {
  it("returns 503 in the error envelope when PostgreSQL is unreachable", async () => {
    const { buildApp } = await import("../src/app.ts");
    const pool = createPool(`postgres://postgres@127.0.0.1:${await freePort()}/none`);
    const redis = createRedis(inject("redisUrl"), "test-health");
    const agentQueue = createAgentRunQueue(redis);
    const app = buildApp({ pool, redis, agentQueue, authenticate: async () => ({ id: "x", display_name: "x", is_platform_admin: false }), modelPolicy: { development: true, allowedOrigins: null } });
    try {
      const res = await app.inject({ method: "GET", url: "/healthz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: "internal", retryable: true, request_id: res.headers["x-request-id"] });
    } finally {
      await app.close();
      await agentQueue.close();
      redis.disconnect();
      await pool.end();
    }
  });
});

describe("migrations (AR-9.1)", () => {
  it("are recorded and re-running them is a no-op", async () => {
    const pool = createPool(inject("databaseUrl"));
    try {
      expect(await migrateUp(pool)).toEqual([]);
      const { rows } = await pool.query("SELECT version, name FROM schema_migrations ORDER BY version");
      expect(rows).toEqual([
        { version: "0001", name: "0001_identity_and_workbenches.sql" },
        { version: "0002", name: "0002_sessions_transcripts_runs.sql" },
        { version: "0003", name: "0003_catalog_and_agent_config.sql" },
        { version: "0004", name: "0004_library.sql" },
        { version: "0005", name: "0005_domain_bundles.sql" },
        { version: "0006", name: "0006_preset_tools.sql" },
        { version: "0007", name: "0007_workbench_soft_delete.sql" },
        { version: "0008", name: "0008_file_storage.sql" },
        { version: "0009", name: "0009_object_storage.sql" },
        { version: "0010", name: "0010_access_tokens.sql" },
        { version: "0011", name: "0011_lineage.sql" },
        { version: "0012", name: "0012_streamed_object_digest.sql" },
        { version: "0013", name: "0013_file_query_scale.sql" },
        { version: "0014", name: "0014_idempotency_keys.sql" },
        { version: "0015", name: "0015_simulation_jobs.sql" },
        { version: "0016", name: "0016_audit_events.sql" },
        { version: "0017", name: "0017_resource_grants.sql" },
        { version: "0018", name: "0018_python_executions.sql" },
        { version: "0019", name: "0019_python_interruption.sql" },
        { version: "0020", name: "0020_script_tools.sql" },
        { version: "0021", name: "0021_trash.sql" },
      ]);
    } finally {
      await pool.end();
    }
  });

  it("create the data-model §2 columns for users, workbenches and workbench_members", async () => {
    const pool = createPool(inject("databaseUrl"));
    try {
      const { rows } = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name IN ('users', 'workbenches', 'workbench_members')
         ORDER BY table_name, ordinal_position`,
      );
      const cols = (t: string) => rows.filter((r) => r.table_name === t).map((r) => r.column_name);
      expect(cols("users")).toEqual(["id", "identity_provider_id", "display_name", "status", "is_platform_admin", "created_at"]);
      expect(cols("workbenches")).toEqual(["id", "name", "created_by", "current_agent_config_version_id", "settings", "created_at", "updated_at", "deleted_at"]);
      expect(cols("workbench_members")).toEqual(["workbench_id", "user_id", "role", "added_by", "created_at"]);
      for (const r of rows.filter((x) => x.column_name.endsWith("_at"))) expect(r.data_type).toBe("timestamp with time zone");
    } finally {
      await pool.end();
    }
  });
});

describe("UUIDv7", () => {
  it("is version 7, variant 10, and sorts in creation order even within one millisecond", () => {
    const ids = Array.from({ length: 5000 }, () => uuidv7(1_700_000_000_000));
    for (const id of ids.slice(0, 50)) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
