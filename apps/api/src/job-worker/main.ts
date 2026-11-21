import { ConfigError } from "../config.ts";
import { createPool } from "../db/pool.ts";
import { faultFromEnv, storageSetupFromEnv } from "../storage/default.ts";
import { Storage } from "../storage/storage.ts";
import { runStorageCycle, type Log } from "./cycle.ts";
import { purgeExpiredTokens } from "../files/content.ts";
import { purgeExpiredIdempotencyKeys } from "../idempotency/idempotency.ts";

/**
 * job-worker entry point (component-architecture §1): storage packing, cleanup, orphan detection and GC, plus purging
 * expired access tokens and idempotency keys.
 * Same image as the API: `tsx src/job-worker/main.ts`. Simulation and Python jobs join it in Phases 4 and 5.
 */
const log: Log = (level, msg, fields = {}) => console.log(JSON.stringify({ level, msg, ...fields }));

let config;
try {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is required.");
  const intervalMs = Number(process.env.STORAGE_PACK_INTERVAL_MS ?? 10_000);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new ConfigError("STORAGE_PACK_INTERVAL_MS must be an integer ≥ 100.");
  config = { databaseUrl, intervalMs, storage: storageSetupFromEnv(), faults: faultFromEnv(process.env, (msg, fields) => log("warn", msg, fields)) };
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
await pool.end();
process.exit(0);
