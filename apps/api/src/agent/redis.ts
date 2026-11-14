import { Queue } from "bullmq";
import { Redis } from "ioredis";

/**
 * Redis wiring shared by the API and the agent-worker (ADR-001, ADR-008). Redis is never the system of record:
 * runs, transcripts and tool executions live in PostgreSQL; Redis carries the job queue and the live event streams.
 */

/** The BullMQ queue the API adds agent runs to and the agent-worker consumes. */
export const AGENT_RUN_QUEUE = "agent-runs";
export interface AgentRunJob {
  runId: string;
}

/** Per-run Redis Stream of RunEvents (ADR-008). Stream entry IDs are the SSE event cursors. */
export const runEventsKey = (runId: string) => `run-events:${runId}`;
/** Field holding the JSON RunEvent in each stream entry. */
export const EVENT_FIELD = "event";
/** Redis Stream entry IDs, `<ms>-<seq>`. */
export const STREAM_ID = /^\d{1,20}-\d{1,20}$/;

export function createRedis(url: string, purpose: string, options: { forBullmqWorker?: boolean } = {}): Redis {
  const redis = new Redis(url, {
    connectionName: `arp-${purpose}`,
    // BullMQ workers need blocking commands to wait indefinitely.
    ...(options.forBullmqWorker ? { maxRetriesPerRequest: null } : {}),
  });
  // A lost connection must not crash the process; ioredis reconnects and the next command retries or fails.
  redis.on("error", (e: Error) => console.error(`redis (${purpose}) error:`, e.message));
  return redis;
}

export function createAgentRunQueue(connection: Redis): Queue<AgentRunJob> {
  return new Queue<AgentRunJob>(AGENT_RUN_QUEUE, { connection });
}

/**
 * Agent runs are never retried automatically (ADR-008, AR-6.5a): re-running would repeat side effects. The job ID is
 * the run ID, so adding the same run twice is a no-op.
 */
export async function enqueueAgentRun(queue: Queue<AgentRunJob>, runId: string): Promise<void> {
  await queue.add("agent-run", { runId }, { jobId: runId, attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 });
}
