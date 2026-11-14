import { createDevelopmentModel } from "@arp/agent-runtime";
import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import type pg from "pg";
import { AGENT_RUN_QUEUE, type AgentRunJob } from "../agent/redis.ts";
import type { WorkerConfig } from "./config.ts";
import { MOCK_TOOL_ID, mockLookupTool } from "./mock-tool.ts";
import { executeRun, type RunnerDeps } from "./runner.ts";

/**
 * The fixed development configuration of ticket 10: the scripted development model, the mock tool, and a base
 * prompt. **Ticket 13 plugs in here:** each run loads its configuration snapshot (`agent_runs.agent_config_version_id`)
 * and builds model, tools, prompt and rendered skills from it (ADR-014, ADR-021).
 */
export const DEVELOPMENT_SYSTEM_PROMPT =
  "You are the AI Research Platform agent (development configuration). Answer using the tools you are given. Synthetic data only.";

export function developmentRunnerDeps(config: Pick<WorkerConfig, "attribution" | "eventsRetentionSeconds" | "leaseSeconds" | "devStreamDelayMs">, pool: pg.Pool, redis: Redis): RunnerDeps {
  return {
    pool,
    redis,
    attribution: config.attribution,
    model: createDevelopmentModel({ toolName: MOCK_TOOL_ID, delayMs: config.devStreamDelayMs }),
    tools: [mockLookupTool()],
    systemPrompt: DEVELOPMENT_SYSTEM_PROMPT,
    eventsRetentionSeconds: config.eventsRetentionSeconds,
    leaseSeconds: config.leaseSeconds,
  };
}

/**
 * Consumes the agent-run queue. BullMQ jobs carry only the run ID; PostgreSQL holds the run. Jobs are added with
 * `attempts: 1` and a failed job is never retried (ADR-008, AR-6.5a). `executeRun` records every run failure in
 * PostgreSQL itself, so the job only fails on an infrastructure error.
 */
export function startAgentWorker(deps: RunnerDeps, connection: Redis, concurrency: number): Worker<AgentRunJob> {
  return new Worker<AgentRunJob>(
    AGENT_RUN_QUEUE,
    async (job) => {
      const outcome = await executeRun(deps, job.data.runId);
      return outcome === "skipped" ? "skipped" : outcome.status;
    },
    { connection, concurrency, autorun: true },
  );
}
