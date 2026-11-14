import { ConfigError, DEV_AUTH_ENVIRONMENTS } from "../config.ts";
import { createPool } from "../db/pool.ts";
import { storageSetupFromEnv } from "../storage/default.ts";
import { FAULT_POINTS, InjectedFault, Storage, type FaultHook, type FaultPoint } from "../storage/storage.ts";
import { runStorageCycle, type Log } from "./cycle.ts";
import { purgeExpiredTokens } from "../files/content.ts";

/**
 * job-worker entry point (component-architecture §1): storage packing, cleanup, orphan detection and GC.
 * Same image as the API: `tsx src/job-worker/main.ts`. Simulation and Python jobs join it in Phases 4 and 5.
 */
const log: Log = (level, msg, fields = {}) => console.log(JSON.stringify({ level, msg, ...fields }));

/** `STORAGE_TEST_FAULT=<point>:<hang|crash>` (R-24 storage fault point). Refused outside local and ci. */
function faultFromEnv(env: NodeJS.ProcessEnv): FaultHook | undefined {
  const raw = env.STORAGE_TEST_FAULT?.trim();
  if (!raw) return undefined;
  if (!(DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(env.DEPLOYMENT_ENV?.trim() ?? "")) throw new ConfigError("STORAGE_TEST_FAULT is a test hook and is allowed only when DEPLOYMENT_ENV is local or ci.");
  const [point, mode] = raw.split(":");
  if (!(FAULT_POINTS as readonly string[]).includes(point!) || !["hang", "crash"].includes(mode!)) throw new ConfigError(`STORAGE_TEST_FAULT must be <fault point>:<hang|crash> (got ${JSON.stringify(raw)}).`);
  return async (p) => {
    if (p !== point) return;
    log("warn", "storage test fault reached", { point: p, mode });
    if (mode === "crash") throw new InjectedFault(p as FaultPoint);
    await new Promise(() => {}); // hang until killed
  };
}

let config;
try {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is required.");
  const intervalMs = Number(process.env.STORAGE_PACK_INTERVAL_MS ?? 10_000);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new ConfigError("STORAGE_PACK_INTERVAL_MS must be an integer ≥ 100.");
  config = { databaseUrl, intervalMs, storage: storageSetupFromEnv(), faults: faultFromEnv(process.env) };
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
const shutdown = (signal: string) => {
  log("info", `${signal}: finishing the current storage pass`);
  stopping = true;
  wake?.();
};
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

log("info", "job-worker started", { deployment_env: process.env.DEPLOYMENT_ENV, interval_ms: config.intervalMs, policy: config.storage.policy, test_fault: process.env.STORAGE_TEST_FAULT || undefined });
while (!stopping) {
  try {
    await runStorageCycle(storage, log, () => stopping);
    const purged = await purgeExpiredTokens(pool);
    if (purged) log("info", "expired access tokens purged", { count: purged });
  } catch (e) {
    log("error", "storage pass failed", { error: (e as Error).message });
  }
  if (stopping) break;
  await new Promise<void>(resolve => {
    wake = resolve;
    setTimeout(resolve, config.intervalMs);
  });
}
await pool.end();
process.exit(0);
