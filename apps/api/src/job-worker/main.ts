import { ConfigError } from "../config.ts";
import { createPool } from "../db/pool.ts";
import { faultFromEnv, storageSetupFromEnv } from "../storage/default.ts";
import { Storage } from "../storage/storage.ts";
import { runStorageCycle, type Log } from "./cycle.ts";
import { purgeExpiredTokens } from "../files/content.ts";
import { purgeExpiredIdempotencyKeys } from "../idempotency/idempotency.ts";
import { createRedis } from "../agent/redis.ts";
import { WorkbenchEvents } from "../events/workbench-events.ts";
import { Files } from "../files/files.ts";
import { HttpSimulatorClient } from "../simulation/simulator.ts";
import { SimulationWorker } from "../simulation/worker.ts";
import { DomainBundleSeeder } from "../library/seed.ts";

/**
 * job-worker entry point (component-architecture §1): storage packing, cleanup, orphan detection and GC, plus purging
 * expired access tokens and idempotency keys.
 * Same image as the API: `tsx src/job-worker/main.ts`. Since ticket 22 it also runs simulation jobs: it is the only
 * Simulator Service client (`SIMULATOR_URL`, `SIMULATOR_TOKEN`; ADR-024) and publishes job status and simulation
 * outputs on the workbench event stream (`REDIS_URL`). Python jobs join it in Phase 5.
 * Since ticket 34 it also seeds the built-in Domain Bundles (`apps/api/domain-bundles`) once the simulator has reported
 * its parameter schema, which their presets are validated against.
 */
const log: Log = (level, msg, fields = {}) => console.log(JSON.stringify({ level, msg, ...fields }));

let config;
try {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is required.");
  const intervalMs = Number(process.env.STORAGE_PACK_INTERVAL_MS ?? 10_000);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new ConfigError("STORAGE_PACK_INTERVAL_MS must be an integer ≥ 100.");
  const simulatorUrl = process.env.SIMULATOR_URL?.trim();
  const simulatorToken = process.env.SIMULATOR_TOKEN?.trim();
  if (simulatorUrl && !simulatorToken) throw new ConfigError("SIMULATOR_TOKEN is required with SIMULATOR_URL.");
  if (simulatorUrl && !/^https?:\/\/[^/]+/.test(simulatorUrl)) throw new ConfigError("SIMULATOR_URL must be an http(s) URL.");
  const positive = (name: string, fallback: number, min = 1) => {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min) throw new ConfigError(`${name} must be an integer ≥ ${min}.`);
    return value;
  };
  const simulation = simulatorUrl ? {
    url: simulatorUrl, token: simulatorToken!,
    pollMs: positive("SIMULATION_POLL_INTERVAL_MS", 1000, 100),
    timeoutSeconds: positive("SIMULATION_TIMEOUT_S", 3600),
  } : undefined;
  config = { databaseUrl, intervalMs, storage: storageSetupFromEnv(), faults: faultFromEnv(process.env, (msg, fields) => log("warn", msg, fields)), simulation, redisUrl: process.env.REDIS_URL?.trim() || undefined };
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`job-worker: ${e.message}`);
    process.exit(78); // EX_CONFIG
  }
  throw e;
}

const pool = createPool(config.databaseUrl);
const storage = new Storage(pool, config.storage.store, config.storage.policy, {
  faults: config.faults,
  log: (msg, fields) => log("info", msg, fields),
});

let stopping = false;
let wake: (() => void) | undefined;
let wakeSimulations: (() => void) | undefined;
const shutdown = (signal: string) => {
  log("info", `${signal}: finishing the current storage pass`);
  stopping = true;
  wake?.();
  wakeSimulations?.();
};

// Simulation jobs poll faster than storage passes, so they run in their own loop. Without SIMULATOR_URL they wait.
const redis = config.redisUrl ? createRedis(config.redisUrl, "job-worker-events") : undefined;

// Built-in Domain Bundles (ticket 34): seeded once per process, after a simulation pass in which this process read the
// configured simulator's capabilities (never on a row an earlier deployment left behind).
const seeder = new DomainBundleSeeder(pool, log);
const simulations = config.simulation ? (async (sim) => {
  const worker = new SimulationWorker({
    pool, files: new Files(pool, storage), simulator: new HttpSimulatorClient({ baseUrl: sim.url, token: sim.token }),
    ...(redis ? { events: new WorkbenchEvents(redis) } : {}), log, timeoutSeconds: sim.timeoutSeconds,
  });
  while (!stopping) {
    try {
      await worker.runCycle(() => stopping);
    } catch (e) {
      log("error", "simulation pass failed", { error: (e as Error).message });
    }
    await seeder.afterPass(worker.capabilitiesReported);
    if (stopping) break;
    await new Promise<void>(resolve => { wakeSimulations = resolve; setTimeout(resolve, sim.pollMs); });
  }
})(config.simulation) : Promise.resolve();
if (!config.simulation) log("warn", "SIMULATOR_URL is not set: simulation jobs stay queued and built-in Domain Bundles aren't seeded");
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

log("info", "job-worker started", { deployment_env: process.env.DEPLOYMENT_ENV, interval_ms: config.intervalMs, policy: config.storage.policy, test_fault: process.env.STORAGE_TEST_FAULT || undefined, simulator_url: config.simulation?.url });
while (!stopping) {
  try {
    await runStorageCycle(storage, log, () => stopping);
    const purged = await purgeExpiredTokens(pool);
    if (purged) log("info", "expired access tokens purged", { count: purged });
    const keys = await purgeExpiredIdempotencyKeys(pool);
    if (keys) log("info", "expired idempotency keys purged", { count: keys });
  } catch (e) {
    log("error", "storage pass failed", { error: (e as Error).message });
  }
  if (stopping) break;
  await new Promise<void>(resolve => {
    wake = resolve;
    setTimeout(resolve, config.intervalMs);
  });
}
await simulations;
redis?.disconnect();
await pool.end();
process.exit(0);
