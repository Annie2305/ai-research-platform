import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import type pg from "pg";
import { AGENT_RUN_QUEUE, createAgentRunQueue, type AgentRunJob } from "../agent/redis.ts";
import type { WorkerConfig } from "./config.ts";
import type { ModelPolicy } from "../catalog/model-policy.ts";
import { snapshotResolver } from "./resolve.ts";
import { executeRun, sweepStaleRuns, type RunnerDeps } from "./runner.ts";

export { PLATFORM_BASE_PROMPT } from "./resolve.ts";

/** Development policy: local and CI with no endpoint allowlist. */
export const DEVELOPMENT_MODEL_POLICY: ModelPolicy = { development: true, allowedOrigins: null };

/**
 * Runner dependencies: every run is built from its own configuration snapshot (ticket 13, ADR-014). `modelPolicy`
 * defaults to the development policy, for tests; the worker entry point always passes `loadModelPolicy()`.
 */
export function runnerDeps(
  config: Pick<WorkerConfig, "attribution" | "eventsRetentionSeconds" | "leaseSeconds" | "devStreamDelayMs" | "devToolDelayMs"> & { modelPolicy?: ModelPolicy; env?: NodeJS.ProcessEnv; python?: WorkerConfig["python"] },
  pool: pg.Pool,
  redis: Redis,
): RunnerDeps {
  return {
    pool,
    redis,
    attribution: config.attribution,
    resolve: snapshotResolver({
      pool,
      policy: config.modelPolicy ?? DEVELOPMENT_MODEL_POLICY,
      ...(config.env ? { env: config.env } : {}),
      devStreamDelayMs: config.devStreamDelayMs,
      devToolDelayMs: config.devToolDelayMs,
      redis,
      ...(config.python ? { python: config.python } : {}),
    }),
    eventsRetentionSeconds: config.eventsRetentionSeconds,
    leaseSeconds: config.leaseSeconds,
  };
}

/** @deprecated name kept for existing callers; same as `runnerDeps`. */
export const developmentRunnerDeps = runnerDeps;

/**
 * Consumes the agent-run queue. BullMQ jobs carry only the run ID; PostgreSQL holds the run. Jobs are added with
 * `attempts: 1` and a failed job is never retried (ADR-008, AR-6.5a). `executeRun` records every run failure in
 * PostgreSQL itself, so the job only fails on an infrastructure error.
 */
export function startAgentWorker(deps: RunnerDeps, connection: Redis, concurrency: number): Worker<AgentRunJob> {
  const worker = new Worker<AgentRunJob>(
    AGENT_RUN_QUEUE,
    async (job) => {
      const outcome = await executeRun(deps, job.data.runId);
      return outcome === "skipped" ? "skipped" : outcome.status;
    },
    { connection, concurrency, autorun: true },
  );
  // The sweeper reads job states through its own Queue handle on the worker's connection settings.
  const queue = createAgentRunQueue(connection.duplicate());
  const jobState = (runId: string) => queue.getJobState(runId);
  let sweeping = false;
  let inFlightSweep: Promise<void> | null = null;
  const sweep = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    inFlightSweep = sweepStaleRuns(deps, { jobState })
      .then(() => undefined)
      .catch((error: Error) => deps.log?.("stale run sweep failed", { error: error.message }))
      .finally(() => { sweeping = false; inFlightSweep = null; });
  }, 2_000);
  sweep.unref();
  const close = worker.close.bind(worker);
  Object.defineProperty(worker, "close", {
    configurable: true,
    value: async (...args: Parameters<typeof worker.close>) => {
      clearInterval(sweep);
      if (inFlightSweep) await inFlightSweep;
      await queue.close();
      return close(...args);
    },
  });
  return worker;
}
