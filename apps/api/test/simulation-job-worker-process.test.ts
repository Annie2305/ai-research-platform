import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { createRedis } from "../src/agent/redis.ts";
import { createPool } from "../src/db/pool.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { syncBuiltinTools } from "../src/catalog/builtin-tools.ts";
import { loadDomainBundles } from "../src/library/seed.ts";
import { workbenchEventsKey } from "../src/events/workbench-events.ts";
import { Files } from "../src/files/files.ts";
import { uuidv7 } from "../src/ids.ts";
import { Simulations } from "../src/simulation/simulations.ts";
import { DEFAULT_STORAGE_POLICY } from "../src/storage/config.ts";
import { Storage } from "../src/storage/storage.ts";
import { createDatabase, dropDatabase, freePort } from "../scripts/local-postgres.ts";
import { isolatedObjectStore, waitFor } from "./helpers.ts";
import { SIMULATOR_DIR, startMockSimulator, type MockSimulatorProcess } from "./mock-simulator.ts";

/**
 * Ticket 22 with real processes: the job-worker entry point (`src/job-worker/main.ts`) configured only through
 * `SIMULATOR_URL`, `SIMULATOR_TOKEN` and `REDIS_URL` reports the Mock Simulator's capabilities, runs a submitted
 * simulation and commits its outputs, publishing on the workbench event stream, and (ticket 34) seeds the built-in Domain
 * Bundles once the simulator has reported its parameter schema. Its own database and object store,
 * because a job-worker works on every job (and reconciles every object) it sees.
 */

const TOKEN = "arp-test-simulator-token-22-process";
let pool: pg.Pool;
let databaseUrl: string;
let serverUrl: string;
let mock: MockSimulatorProcess;
const dbName = `arp_test_simworker_${process.pid}_${Date.now().toString(36)}`;
const children: ChildProcess[] = [];
let isolated: Awaited<ReturnType<typeof isolatedObjectStore>>;

beforeAll(async () => {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  serverUrl = url.toString().replace(/\/+$/, "");
  databaseUrl = await createDatabase(serverUrl, dbName);
  pool = createPool(databaseUrl);
  isolated = await isolatedObjectStore();
  await migrateUp(pool);
  await syncBuiltinTools(pool); // what the migrate step does on deploy
  mock = await startMockSimulator(await freePort(), TOKEN);
}, 60_000);
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await mock?.stop();
  await pool?.end();
  await isolated?.cleanup();
  await dropDatabase(serverUrl, dbName).catch(e => console.error("drop simulation job-worker test database:", e));
});

it("runs a simulation through the job-worker process and the Mock Simulator, end to end", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/job-worker/main.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      PATH: process.env.PATH ?? "", DEPLOYMENT_ENV: "ci", DATABASE_URL: databaseUrl, STORAGE_PACK_INTERVAL_MS: "1000",
      SIMULATOR_URL: mock.base, SIMULATOR_TOKEN: TOKEN, SIMULATION_POLL_INTERVAL_MS: "100", REDIS_URL: inject("redisUrl"),
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? "", AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? "",
      ...isolated.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", d => { output += d; });
  child.stderr!.on("data", d => { output += d; });

  // The worker reports the simulator's capabilities; until then the API answers simulator_unavailable.
  const caps = await waitFor(async () => (await pool.query("SELECT capabilities FROM simulator_capabilities")).rows[0]?.capabilities, 20_000);
  expect(caps).toMatchObject({ simulator: "mock", supports_cancel: true });
  expect(output).not.toContain(TOKEN);
  // Ticket 34: then it seeds the built-in Domain Bundles, presets validated against that parameter schema.
  const seeded = loadDomainBundles();
  await waitFor(async () => output.includes('"msg":"domain bundles seeded"'), 20_000);
  expect((await pool.query("SELECT bundle_id, version FROM domain_bundles")).rows).toEqual(seeded.filter(i => i.input.kind === "bundle").map(i => ({ bundle_id: i.item_id, version: i.input.version })));
  expect((await pool.query("SELECT count(*)::int AS n FROM library_items WHERE owner_workbench_id IS NULL AND item_id = ANY($1)", [seeded.map(i => i.item_id)])).rows[0].n).toBe(seeded.length);

  const userId = uuidv7(), workbenchId = uuidv7();
  await pool.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, 'Simulation process test')", [userId, `test:${userId}`]);
  await pool.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, 'Simulation WB', $2)", [workbenchId, userId]);
  await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [workbenchId, userId]);
  const files = new Files(pool, new Storage(pool, isolated.store, DEFAULT_STORAGE_POLICY));
  const inputs = [];
  for (const [name, file] of [["layout", "layout-L1-v2.json"], ["recipe", "recipe-A-v3.json"], ["material", "material-M1-v1.json"]] as const) {
    const v = await files.write(userId, workbenchId, `/inputs/${file}`, readFileSync(join(SIMULATOR_DIR, "fixtures/inputs", file)));
    inputs.push({ name, version_id: v.id! });
  }
  const redis = createRedis(inject("redisUrl"), "test-sim-process");
  try {
    const sim = await new Simulations(pool).submit(userId, { workbenchId, inputs, parameters: { detail: "detailed", mock_duration_s: 0.2 } });
    const done = await waitFor(async () => {
      const r = (await pool.query("SELECT j.status, j.error, s.simulator_version FROM jobs j JOIN simulation_runs s ON s.job_id = j.id WHERE s.id = $1", [sim.id])).rows[0];
      return ["succeeded", "failed", "cancelled"].includes(r.status) ? r : undefined;
    }, 30_000);
    expect(done, output).toMatchObject({ status: "succeeded", error: null, simulator_version: "mock-1.0.0" });
    const outputs = (await pool.query("SELECT f.name FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.created_by_kind = 'simulation_run' AND v.created_by_ref = $1 ORDER BY f.name", [sim.id])).rows;
    expect(outputs.map(o => o.name)).toEqual(["result.json", "timeseries.csv"]);
    // The terminal event is published just after the terminal status is written, so wait for it.
    const events = await waitFor(async () => {
      const all = (await redis.xrange(workbenchEventsKey(workbenchId), "-", "+")).map(([, fields]) => JSON.parse(fields[1]!));
      return all.some(e => e.type === "job_status_changed" && e.data.status === "succeeded") ? all : undefined;
    }, 10_000);
    expect(events.filter(e => e.type === "file_version_created")).toHaveLength(2);
    expect(events.some(e => e.type === "job_status_changed" && e.data.status === "succeeded" && e.data.simulation_id === sim.id)).toBe(true);
  } finally {
    redis.disconnect();
  }

  child.kill("SIGTERM");
  expect(await new Promise(resolve => child.once("exit", code => resolve(code)))).toBe(0);
}, 60_000);
