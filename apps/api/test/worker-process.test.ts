import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createAgentRunQueue, createRedis, type AgentRunJob } from "../src/agent/redis.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { Chat } from "../src/chat/chat.ts";
import { loadMessages } from "../src/chat/transcript-store.ts";
import { createPool } from "../src/db/pool.ts";
import { uuidv7 } from "../src/ids.ts";
import { testObjectStoreEnv, waitFor } from "./helpers.ts";

/**
 * AC-16(b) with real processes (ticket 14): the agent-worker entry point is SIGKILLed while the mock tool runs. A second
 * worker process sweeps the lapsed lease, the run fails with worker_lost, the transcript keeps the tool call with a
 * synthetic result and an interruption entry, and the session continues on the surviving worker.
 *
 * The workers use their own Redis database, so they never take another test file's jobs (and those never hang on a
 * killed worker).
 */

const LEASE_SECONDS = 3;
let pool: pg.Pool;
let redis: Redis;
let queueConnection: Redis;
let queue: Queue<AgentRunJob>;
let chat: Chat;
let redisUrl: string;
const children: ChildProcess[] = [];

beforeAll(() => {
  const url = new URL(inject("redisUrl"));
  url.pathname = "/9";
  redisUrl = url.toString();
  pool = createPool(inject("databaseUrl"));
  redis = createRedis(redisUrl, "test-process-events");
  queueConnection = createRedis(redisUrl, "test-process-queue");
  queue = createAgentRunQueue(queueConnection);
  chat = new Chat(pool, queue, redis);
});
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await queue.close();
  queueConnection.disconnect();
  redis.disconnect();
  await pool.end();
});

function startWorker(toolDelayMs: number): ChildProcess {
  // One process (no tsx/cli wrapper), so SIGKILL reaches the worker itself and not just a launcher.
  const child = spawn(process.execPath, ["--import", "tsx", "src/agent-worker/main.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      PATH: process.env.PATH ?? "",
      DEPLOYMENT_ENV: "ci",
      DATABASE_URL: inject("databaseUrl"),
      REDIS_URL: redisUrl,
      AGENT_PROVIDER_ATTRIBUTION: "none",
      AGENT_WORKER_CONCURRENCY: "1",
      RUN_LEASE_SECONDS: String(LEASE_SECONDS),
      AGENT_DEV_STREAM_DELAY_MS: "0",
      AGENT_DEV_TOOL_DELAY_MS: String(toolDelayMs),
      ...testObjectStoreEnv(),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  return child;
}

const started = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    let output = "";
    child.stdout!.on("data", (d) => {
      output += d;
      if (output.includes("agent-worker started")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`worker exited early (${code}): ${output}`)));
  });

async function sessionFor() {
  const userId = uuidv7();
  const workbenchId = uuidv7();
  await pool.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, 'Process test')", [userId, `test:${userId}`]);
  await pool.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, 'Process WB', $2)", [workbenchId, userId]);
  await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [workbenchId, userId]);
  await ensureDevelopmentConfig(pool, workbenchId, userId);
  const session = await chat.createSession(userId, workbenchId, undefined);
  return { userId, sessionId: session.id! };
}

const runRow = async (runId: string) =>
  (await pool.query<{ status: string; failure_code: string | null }>("SELECT status, failure_code FROM agent_runs WHERE id = $1", [runId])).rows[0]!;

describe("agent-worker process killed mid-turn (AC-16b)", () => {
  it("fails the run as worker_lost, repairs the turn, and the session continues on another worker", async () => {
    const { userId, sessionId } = await sessionFor();
    const doomed = startWorker(60_000); // the mock tool blocks for a minute
    await started(doomed);

    const run = await chat.sendMessage(userId, sessionId, "look something up", "process-kill");
    await waitFor(async () => (await pool.query("SELECT 1 FROM tool_executions WHERE agent_run_id = $1 AND status = 'started'", [run.id])).rowCount, 15_000);
    expect(await runRow(run.id!)).toEqual({ status: "running", failure_code: null });

    doomed.kill("SIGKILL");
    await new Promise((resolve) => doomed.once("exit", resolve));

    const survivor = startWorker(0);
    await started(survivor);
    // The survivor's sweeper sees the lapsed lease within the lease plus one sweep interval.
    await waitFor(async () => (await runRow(run.id!)).status === "failed", (LEASE_SECONDS + 10) * 1000);
    expect(await runRow(run.id!)).toEqual({ status: "failed", failure_code: "worker_lost" });

    const entries = await pool.query<{ entry_kind: string; message: { toolCallId?: string; isError?: boolean; content?: { type: string; id?: string }[] } }>(
      "SELECT entry_kind, message FROM session_transcript_entries WHERE run_id = $1 ORDER BY seq", [run.id]);
    expect(entries.rows.map((r) => r.entry_kind)).toEqual(["user", "assistant", "tool_result", "platform_interruption"]);
    const callId = entries.rows[1]!.message.content!.find((c) => c.type === "toolCall")!.id;
    expect(entries.rows[2]!.message).toMatchObject({ toolCallId: callId, isError: true });
    expect((await pool.query("SELECT status FROM tool_executions WHERE agent_run_id = $1", [run.id])).rows).toEqual([{ status: "interrupted" }]);
    // Exactly one terminal event. In the full suite an in-process worker from another test file shares the database and
    // may sweep first, publishing to the default Redis database; in production every component shares one Redis.
    const shared = createRedis(inject("redisUrl"), "test-process-shared");
    const streamed = [...(await redis.xrange(`run-events:${run.id}`, "-", "+")), ...(await shared.xrange(`run-events:${run.id}`, "-", "+"))];
    shared.disconnect();
    const terminal = streamed.map(([, f]) => JSON.parse(f[1]!).type).filter((t: string) => ["run_finished", "run_failed", "run_cancelled"].includes(t));
    expect(terminal).toEqual(["run_failed"]);

    // The session continues on the surviving worker, from a history where every tool call has a result.
    const next = await chat.sendMessage(userId, sessionId, "try again", "process-kill-next");
    await waitFor(async () => (await runRow(next.id!)).status === "succeeded", 15_000);
    const messages = await loadMessages(pool, sessionId);
    const calls = messages.flatMap((m) => (m.role === "assistant" ? (m.content as { type: string; id?: string }[]).filter((c) => c.type === "toolCall").map((c) => c.id) : []));
    const results = messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId as string] : []));
    expect(results.sort()).toEqual([...calls].sort());
  }, 45_000);
});
