import { createRedis } from "../agent/redis.ts";
import { ConfigError } from "../config.ts";
import { createPool } from "../db/pool.ts";
import { loadWorkerConfig } from "./config.ts";
import { configureStorage, storageSetupFromEnv } from "../storage/default.ts";
import { runnerDeps, startAgentWorker } from "./worker.ts";

/**
 * agent-worker entry point (component-architecture §1; ADR-001). Same codebase and image as the API, separate
 * process: `tsx src/agent-worker/main.ts`. Configuration is checked before anything connects; a missing
 * `AGENT_PROVIDER_ATTRIBUTION` stops it with exit 78.
 */
let config;
try {
  config = loadWorkerConfig();
  configureStorage(storageSetupFromEnv()); // file tools read and write through Unified File Storage
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`agent-worker: ${e.message}`);
    process.exit(78); // EX_CONFIG
  }
  throw e;
}

const pool = createPool(config.databaseUrl);
const publisher = createRedis(config.redisUrl, "agent-worker-events");
const deps = runnerDeps(config, pool, publisher);
const log = (message: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ level: "info", msg: message, ...fields }));
deps.log = log;
const worker = startAgentWorker(deps, createRedis(config.redisUrl, "agent-worker-queue", { forBullmqWorker: true }), config.concurrency);
worker.on("failed", (job, err) => log("agent-run job failed", { run_id: job?.data.runId, error: err.message }));
worker.on("error", (err) => log("worker error", { error: err.message }));

const shutdown = async (signal: string) => {
  log(`${signal}: shutting down; active runs finish first`);
  await worker.close();
  publisher.disconnect();
  await pool.end();
  process.exit(0);
};
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

log("agent-worker started", { deployment_env: config.deploymentEnv, attribution: config.attribution, concurrency: config.concurrency, endpoint_allowlist: config.modelPolicy.allowedOrigins ?? "unrestricted (development)" });
