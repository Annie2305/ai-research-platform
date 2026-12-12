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
import { loadPythonConfig } from "../python/config.ts";
import { HttpSandboxClient } from "../python/sandbox-client.ts";
import { expireUnstartablePython, PYTHON_JOB_LEASE_SECONDS, pythonLeaseProblem, PythonWorker } from "../python/worker.ts";
import { JOB_CONTROL_PATTERN } from "../python/executions.ts";

/**
 * job-worker entry point (component-architecture §1): storage packing, cleanup, orphan detection and GC, plus purging
 * expired access tokens and idempotency keys, and the Trash past `TRASH_RETENTION_DAYS` (HC-06).
 * Same image as the API: `tsx src/job-worker/main.ts`. Since ticket 22 it also runs simulation jobs: it is the only
 * Simulator Service client (`SIMULATOR_URL`, `SIMULATOR_TOKEN`; ADR-024) and publishes job status and simulation
 * outputs on the workbench event stream (`REDIS_URL`). Since ticket 27 it runs `python_execution` jobs too, as the
 * Sandbox Manager's only client (`SANDBOX_MANAGER_URL`, `SANDBOX_MANAGER_TOKEN`; ADR-016).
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
  const sandboxUrl = process.env.SANDBOX_MANAGER_URL?.trim();
  const sandboxToken = process.env.SANDBOX_MANAGER_TOKEN?.trim();
  if (sandboxUrl && !sandboxToken) throw new ConfigError("SANDBOX_MANAGER_TOKEN is required with SANDBOX_MANAGER_URL.");
  if (sandboxUrl && !/^https?:\/\/[^/]+/.test(sandboxUrl)) throw new ConfigError("SANDBOX_MANAGER_URL must be an http(s) URL.");
  const pythonConfig = loadPythonConfig();
  const python = sandboxUrl ? { url: sandboxUrl, token: sandboxToken!, pollMs: positive("PYTHON_POLL_INTERVAL_MS", 500, 100), leaseSeconds: positive("PYTHON_JOB_LEASE_SECONDS", PYTHON_JOB_LEASE_SECONDS, 3), config: pythonConfig } : undefined;
  const leaseProblem = python && pythonLeaseProblem(python.leaseSeconds, python.pollMs, pythonConfig.collectionMarginS);
  if (leaseProblem) throw new ConfigError(leaseProblem);
  config = { python, pythonConfig, databaseUrl, intervalMs, storage: storageSetupFromEnv(), faults: faultFromEnv(process.env, (msg, fields) => log("warn", msg, fields)), simulation, redisUrl: process.env.REDIS_URL?.trim() || undefined };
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

const files = new Files(pool, storage);
let stopping = false;
let wake: (() => void) | undefined;
let wakeSimulations: (() => void) | undefined;
let wakePython: (() => void) | undefined;
const shutdown = (signal: string) => {
  log("info", `${signal}: finishing the current storage pass`);
  stopping = true;
  wake?.();
  wakeSimulations?.();
  wakePython?.();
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
// Python jobs (ticket 27): their own loop; a cancel request on `job-control:*` wakes it at once.
const control = config.python && config.redisUrl ? createRedis(config.redisUrl, "job-worker-control") : undefined;
if (control) {
  control.on("pmessage", () => wakePython?.());
  void control.psubscribe(JOB_CONTROL_PATTERN).catch(() => undefined);
}
const pythonJobs = config.python ? (async (py) => {
  const worker = new PythonWorker({
    pool, files: new Files(pool, storage), manager: new HttpSandboxClient({ baseUrl: py.url, token: py.token, uploadTimeoutMs: py.config.collectionMarginS * 500 }), config: py.config,
    ...(redis ? { events: new WorkbenchEvents(redis), redis } : {}), log, leaseSeconds: py.leaseSeconds,
  });
  while (!stopping) {
    try {
      // Each job is stepped independently: a slow collection keeps going while the next pass claims other jobs.
      await worker.runCycle(() => stopping, { wait: false });
    } catch (e) {
      log("error", "python pass failed", { error: (e as Error).message });
    }
    if (stopping) break;
    await new Promise<void>(resolve => { wakePython = resolve; setTimeout(resolve, py.pollMs); });
  }
  // Steps in flight finish, then this worker's sent jobs are released and another job-worker continues them. A worker
  // killed instead leaves its leases to expire: those jobs end worker_lost (ticket 28, AC-16c).
  await worker.drain();
})(config.python) : Promise.resolve();
// Without a manager nothing can start, but a cancelled job, and one past the queue budget, still end (queue_timeout).
const pythonExpiry = config.python ? Promise.resolve() : (async () => {
  const pythonConfig = config.pythonConfig;
  const events = redis ? new WorkbenchEvents(redis) : undefined;
  while (!stopping) {
    await expireUnstartablePython({ pool, config: pythonConfig, ...(events ? { events, redis } : {}), log }).catch((e: Error) => log("error", "python expiry pass failed", { error: e.message }));
    await new Promise<void>(resolve => { wakePython = resolve; setTimeout(resolve, 1000); });
  }
})();
if (!config.python) log("warn", "SANDBOX_MANAGER_URL is not set: Python jobs can't start; they end with queue_timeout after PYTHON_QUEUE_WAIT_BUDGET_S");
if (!config.simulation) log("warn", "SIMULATOR_URL is not set: simulation jobs stay queued and built-in Domain Bundles aren't seeded");
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

log("info", "job-worker started", { deployment_env: process.env.DEPLOYMENT_ENV, interval_ms: config.intervalMs, policy: config.storage.policy, test_fault: process.env.STORAGE_TEST_FAULT || undefined, simulator_url: config.simulation?.url, sandbox_manager_url: config.python?.url });
while (!stopping) {
  try {
    // Before the storage pass, so packs left with purged bytes are compacted in the same pass.
    const trash = await files.purgeExpiredTrash(100, (msg, fields) => log(msg.endsWith("failed") ? "error" : "info", msg, fields));
    if (trash) log("info", "trash entries purged", { count: trash });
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
await pythonJobs;
await pythonExpiry;
control?.disconnect();
redis?.disconnect();
await pool.end();
process.exit(0);
