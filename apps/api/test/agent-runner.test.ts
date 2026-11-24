import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { agentModel, createRunAgent, type AgentModel, type PlatformTool } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import { createRedis, type AgentRunJob } from "../src/agent/redis.ts";
import { loadWorkerConfig } from "../src/agent-worker/config.ts";
import { mockLookupTool } from "../src/agent-worker/mock-tool.ts";
import { executeRun, sweepStaleRuns, type RunnerDeps } from "../src/agent-worker/runner.ts";
import { PLATFORM_BASE_PROMPT as DEVELOPMENT_SYSTEM_PROMPT } from "../src/agent-worker/worker.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { Chat } from "../src/chat/chat.ts";
import { loadMessages, repairInterruptedTurns } from "../src/chat/transcript-store.ts";
import { ConfigError } from "../src/config.ts";
import { jsonbSafe, REPLACEMENT } from "../src/db/jsonb.ts";
import { createPool } from "../src/db/pool.ts";
import { uuidv7 } from "../src/ids.ts";

/**
 * The agent-worker's run executor against real PostgreSQL and Redis, without the queue: transcript persistence
 * (jsonb hazards, append-only rows), resume producing a provider-valid history, and the worker's startup checks.
 */

let pool: pg.Pool;
let redis: Redis;
let chat: Chat;
/** Runs are created through the API code path but never queued, so only these tests execute them. */
const noQueue = { add: async () => undefined } as unknown as Queue<AgentRunJob>;

beforeAll(async () => {
  pool = createPool(inject("databaseUrl"));
  redis = createRedis(inject("redisUrl"), "test-runner");
  chat = new Chat(pool, noQueue);
});
afterAll(async () => {
  redis.disconnect();
  await pool.end();
});

async function sessionFor(): Promise<{ userId: string; sessionId: string }> {
  const userId = uuidv7();
  const workbenchId = uuidv7();
  await pool.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, 'Runner test')", [userId, `test:${userId}`]);
  await pool.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, 'Runner WB', $2)", [workbenchId, userId]);
  await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [workbenchId, userId]);
  await ensureDevelopmentConfig(pool, workbenchId, userId);
  const session = await chat.createSession(userId, workbenchId, undefined);
  return { userId, sessionId: session.id! };
}

/** Runner deps with a fixed model and tools, bypassing snapshot resolution (covered in agent-config.test.ts). */
function deps(model: AgentModel, tools: PlatformTool[] = [mockLookupTool()]): RunnerDeps {
  return {
    pool, redis, attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30,
    resolve: async () => ({ model, tools, systemPrompt: DEVELOPMENT_SYSTEM_PROMPT, secrets: [] }),
  };
}

async function runMessage(userId: string, sessionId: string, text: string, model: AgentModel) {
  const run = await chat.sendMessage(userId, sessionId, text, "test-request");
  const outcome = await executeRun(deps(model), run.id!);
  return { runId: run.id!, outcome };
}

describe("jsonb hazards (pi-integration §9.1 finding 7)", () => {
  it("replaces NUL and unpaired surrogates, keeps everything else", () => {
    const input = { a: "x\u0000y", b: ["\ud800", "ok 😀 測試", "\udc00z"], ["k\u0000"]: 1, n: 3, t: true, z: null };
    const { value, replaced } = jsonbSafe(input);
    expect(value).toEqual({ a: `x${REPLACEMENT}y`, b: [REPLACEMENT, "ok 😀 測試", `${REPLACEMENT}z`], [`k${REPLACEMENT}`]: 1, n: 3, t: true, z: null });
    expect(replaced).toBe(4);
    expect(jsonbSafe({ plain: "Ünïcødé ✓ 🙂" }).replaced).toBe(0);
  });

  it("a run whose model and tool output contain them succeeds; the stored copy has U+FFFD and the session continues", async () => {
    const { userId, sessionId } = await sessionFor();
    const hostile = "nul:\u0000 lone:\ud800 pair:🙂";
    const stream = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse => {
      const last = context.messages.at(-1)!;
      if (last.role === "toolResult") return { content: [{ type: "text", text: `done ${hostile}` }] };
      return { content: [{ type: "text", text: hostile }, { type: "toolCall", id: `call_${uuidv7()}`, name: "mock_lookup", arguments: { query: hostile } }] };
    });
    const { runId, outcome } = await runMessage(userId, sessionId, `user says ${hostile}`, agentModel(scriptedModel(), stream));
    expect(outcome).toMatchObject({ status: "succeeded" });

    const stored = JSON.stringify(await loadMessages(pool, sessionId));
    expect(stored).not.toContain("\\u0000");
    expect(stored).not.toMatch(/\\ud800/i);
    expect(stored).toContain(`nul:${REPLACEMENT} lone:${REPLACEMENT} pair:🙂`);
    const tool = await pool.query("SELECT input, status FROM tool_executions WHERE agent_run_id = $1", [runId]);
    expect(tool.rows[0]).toEqual({ input: { query: `nul:${REPLACEMENT} lone:${REPLACEMENT} pair:🙂` }, status: "succeeded" });

    // The session continues from the stored transcript.
    const next = await runMessage(userId, sessionId, "next", agentModel(scriptedModel(), stream));
    expect(next.outcome).toMatchObject({ status: "succeeded" });
  });
});

describe("transcript rows", () => {
  it("are append-only: only provisional → committed | repaired may change", async () => {
    const { userId, sessionId } = await sessionFor();
    await runMessage(userId, sessionId, "hello", agentModel(scriptedModel(), createScriptedStreamFn([{ content: [{ type: "text", text: "hi" }] }])));
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM session_transcript_entries WHERE session_id = $1 ORDER BY seq", [sessionId]);
    expect(rows).toHaveLength(2);
    const id = rows[1]!.id;
    await expect(pool.query("UPDATE session_transcript_entries SET message = '{}'::jsonb WHERE id = $1", [id])).rejects.toThrow(/append-only/);
    await expect(pool.query("UPDATE session_transcript_entries SET status = 'provisional' WHERE id = $1", [id])).rejects.toThrow(/cannot become/);
    await expect(pool.query("DELETE FROM session_transcript_entries WHERE id = $1", [id])).rejects.toThrow(/append-only/);
  });

  it("a provider error fails the run with provider_error and keeps the committed transcript", async () => {
    const { userId, sessionId } = await sessionFor();
    const { runId, outcome } = await runMessage(userId, sessionId, "hello", agentModel(scriptedModel(), createScriptedStreamFn([{ content: [], errorMessage: "upstream 500" }])));
    expect(outcome).toMatchObject({ status: "failed", failureCode: "provider_error" });
    const run = await pool.query("SELECT status, failure_code, ended_at FROM agent_runs WHERE id = $1", [runId]);
    expect(run.rows[0]).toMatchObject({ status: "failed", failure_code: "provider_error" });
    const events = await redis.xrange(`run-events:${runId}`, "-", "+");
    expect(JSON.parse(events.at(-1)![1][1]!)).toMatchObject({ type: "run_failed", data: { code: "provider_error" } });
  });
});

describe("cancellation and interrupted turn repair (ADR-013, ADR-022)", () => {
  it("cancels a blocking tool through database polling when pub/sub is missed, repairs once, then resumes", async () => {
    const { userId, sessionId } = await sessionFor();
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => { started = resolve; });
    const blocking = {
      ...mockLookupTool(),
      execute: async (_args: Record<string, unknown>, { signal }: { signal: AbortSignal | undefined }) => {
        started();
        return await new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) reject(new Error("cancelled"));
          else signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      },
    };
    const script = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse => {
      if (context.messages.at(-1)?.role === "toolResult") return { content: [{ type: "text", text: "finished" }] };
      return { content: [{ type: "toolCall", id: "cancel_call", name: "mock_lookup", arguments: { query: "wait" } }] };
    });
    const run = await chat.sendMessage(userId, sessionId, "cancel during tool", "cancel-test");
    const running = executeRun({ ...deps(agentModel(scriptedModel(), script), [blocking]), cancelPollMs: 10 }, run.id!);
    await toolStarted;
    await pool.query("UPDATE agent_runs SET cancel_requested_at = now() WHERE id = $1", [run.id]);
    expect(await running).toMatchObject({ status: "cancelled" });
    const rows = await pool.query("SELECT entry_kind FROM session_transcript_entries WHERE run_id = $1 ORDER BY seq", [run.id]);
    expect(rows.rows.map((r) => r.entry_kind)).toContain("platform_interruption");
    expect(rows.rows.filter((r) => r.entry_kind === "tool_result")).toHaveLength(1);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await repairInterruptedTurns(client, sessionId);
      await client.query("COMMIT");
    } finally { client.release(); }
    const afterRepair = await pool.query("SELECT entry_kind FROM session_transcript_entries WHERE run_id = $1", [run.id]);
    expect(afterRepair.rows.filter((r) => r.entry_kind === "platform_interruption")).toHaveLength(1);
    expect(afterRepair.rows.filter((r) => r.entry_kind === "tool_result")).toHaveLength(1);

    const resumed = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse => {
      expect(context.messages.some((m) => (m.role as string) === "custom" || (m.role as string) === "platform_interruption")).toBe(false);
      expect(context.messages.filter((m) => m.role === "user").length).toBeGreaterThan(1);
      expect(JSON.stringify(context.messages)).toContain("previous turn was interrupted");
      return { content: [{ type: "text", text: "resumed" }] };
    });
    expect((await runMessage(userId, sessionId, "continue", agentModel(scriptedModel(), resumed))).outcome).toMatchObject({ status: "succeeded" });
  });

  it("cancels promptly through pub/sub from the API cancel call, well before the poll interval", async () => {
    const { userId, sessionId } = await sessionFor();
    const chatWithRedis = new Chat(pool, noQueue, redis);
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => { started = resolve; });
    const blocking = {
      ...mockLookupTool(),
      execute: async (_args: Record<string, unknown>, { signal }: { signal: AbortSignal | undefined }) => {
        started();
        return await new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) reject(new Error("cancelled"));
          else signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      },
    };
    const script = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse =>
      context.messages.at(-1)?.role === "toolResult"
        ? { content: [{ type: "text", text: "finished" }] }
        : { content: [{ type: "toolCall", id: "pubsub_call", name: "mock_lookup", arguments: { query: "wait" } }] });
    const run = await chatWithRedis.sendMessage(userId, sessionId, "cancel me", "pubsub-cancel");
    // Polling is pushed far out, so only pub/sub can stop the run inside the timeout below.
    const running = executeRun({ ...deps(agentModel(scriptedModel(), script), [blocking]), cancelPollMs: 60_000 }, run.id!);
    await toolStarted;
    await new Promise((r) => setTimeout(r, 50)); // let the control connection finish subscribing
    const t0 = Date.now();
    expect(await chatWithRedis.cancelRun(userId, run.id!)).toMatchObject({ id: run.id });
    expect(await running).toMatchObject({ status: "cancelled" });
    expect(Date.now() - t0).toBeLessThan(2_000);
    // A second cancel on a finished run is refused, and other users can't cancel.
    await expect(chatWithRedis.cancelRun(userId, run.id!)).rejects.toMatchObject({ code: "run_terminal" });
    const other = await sessionFor();
    await expect(chatWithRedis.cancelRun(other.userId, run.id!)).rejects.toMatchObject({ code: "not_found" });
  });

  // Audit 2026-11-14 #4, checked on the real backend (ticket 14): cancelling after the tool call has finished never
  // leaves a toolCall without its tool_result, and the intro text before the tool call survives.
  it.each([
    ["while the follow-up text is streaming", "streaming"],
    ["as the tool returns, before the follow-up request", "tool_return"],
  ] as const)("cancelling after tool completion (%s) keeps the tool call, its real result and the intro text", async (_label, when) => {
    const { userId, sessionId } = await sessionFor();
    let slow = false;
    let followUpStarted!: () => void;
    const followUp = new Promise<void>((resolve) => { followUpStarted = resolve; });
    const base = mockLookupTool();
    const tool = {
      ...base,
      execute: async (args: Record<string, unknown>, ctx: { signal: AbortSignal | undefined }) => {
        const result = await base.execute(args as never, ctx as never);
        if (when === "tool_return") await pool.query("UPDATE agent_runs SET cancel_requested_at = now() WHERE id = $1", [runId]);
        slow = true; // the follow-up response streams slowly enough to cancel mid-text
        return result;
      },
    } as PlatformTool;
    const script = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse => {
      if (context.messages.at(-1)?.role === "toolResult") {
        followUpStarted();
        return { content: [{ type: "text", text: "Here is what the workbench contains, described at some length so it is still streaming." }] };
      }
      return { content: [{ type: "text", text: "I'll check first." }, { type: "toolCall", id: "done_call", name: "mock_lookup", arguments: { query: "files" } }] };
    }, { delayMs: () => (slow ? 40 : 0), chunkSize: 4 });
    const run = await chat.sendMessage(userId, sessionId, "cancel after the tool", `cancel-after-tool-${when}`);
    const runId = run.id!;
    const running = executeRun({ ...deps(agentModel(scriptedModel(), script), [tool]), cancelPollMs: 10 }, runId);
    if (when === "streaming") {
      await followUp;
      await new Promise((r) => setTimeout(r, 150)); // a few text deltas of the follow-up have been streamed
      await pool.query("UPDATE agent_runs SET cancel_requested_at = now() WHERE id = $1", [runId]);
    }
    expect(await running).toMatchObject({ status: "cancelled" });

    // The tool finished, so its execution and result are real, not synthetic.
    expect((await pool.query("SELECT status FROM tool_executions WHERE agent_run_id = $1", [runId])).rows).toEqual([{ status: "succeeded" }]);
    const entries = await pool.query<{ entry_kind: string; message: { content?: { type: string; text?: string; id?: string }[]; toolCallId?: string; isError?: boolean } }>(
      "SELECT entry_kind, message FROM session_transcript_entries WHERE run_id = $1 AND status <> 'provisional' ORDER BY seq", [runId]);
    const kinds = entries.rows.map((r) => r.entry_kind);
    expect(kinds.slice(0, 3)).toEqual(["user", "assistant", "tool_result"]);
    expect(kinds.at(-1)).toBe("platform_interruption");
    expect(entries.rows[1]!.message.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "text", text: "I'll check first." }),
      expect.objectContaining({ type: "toolCall", id: "done_call" }),
    ]));
    expect(entries.rows[2]!.message).toMatchObject({ toolCallId: "done_call", isError: false });
    expect(entries.rows.filter((r) => r.entry_kind === "tool_result")).toHaveLength(1);

    // Every tool call in the stored history has exactly one result, and the next run gets a provider-valid history.
    const next = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse => {
      const calls = context.messages.flatMap((m) => (m.role === "assistant" ? m.content.filter((c) => c.type === "toolCall").map((c) => c.id) : []));
      const results = context.messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : []));
      expect(results.sort()).toEqual([...calls].sort());
      return { content: [{ type: "text", text: "continuing" }] };
    });
    expect((await runMessage(userId, sessionId, "go on", agentModel(scriptedModel(), next))).outcome).toMatchObject({ status: "succeeded" });
    expect(next.requests).toHaveLength(1);
  });

  it("a worker lost mid-tool fails the run as worker_lost, keeps the tool call with a synthetic result, and fences the old worker", async () => {
    const { userId, sessionId } = await sessionFor();
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => { started = resolve; });
    // A worker that stops renewing its lease: the tool never returns on its own.
    const hung = {
      ...mockLookupTool(),
      execute: async (_args: Record<string, unknown>, { signal }: { signal: AbortSignal | undefined }) => {
        started();
        return await new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      },
    };
    const script = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse =>
      context.messages.at(-1)?.role === "toolResult"
        ? { content: [{ type: "text", text: "late" }] }
        : { content: [{ type: "text", text: "looking" }, { type: "toolCall", id: "lost_call", name: "mock_lookup", arguments: { query: "x" } }] });
    const run = await chat.sendMessage(userId, sessionId, "worker dies here", "worker-lost");
    const stale = executeRun({ ...deps(agentModel(scriptedModel(), script), [hung]), cancelPollMs: 20 }, run.id!);
    await toolStarted;

    // Simulate the worker dying: its lease lapses and the sweeper (another worker) takes over.
    await pool.query("UPDATE agent_runs SET lease_until = now() - interval '1 second' WHERE id = $1", [run.id]);
    // The sweep is global and API test files share one database (handoff › Gotchas): other files' abandoned runs may be
    // swept too, so check this run, not the count.
    expect(await sweepStaleRuns(deps(agentModel(scriptedModel(), createScriptedStreamFn([]))), { jobState: async () => "active" })).toBeGreaterThanOrEqual(1);
    expect((await pool.query("SELECT status, failure_code FROM agent_runs WHERE id = $1", [run.id])).rows[0]).toEqual({ status: "failed", failure_code: "worker_lost" });

    // The stale executor notices through polling and is fenced: no writes, no second terminal event.
    await stale;
    const entries = await pool.query<{ entry_kind: string; status: string; message: { toolCallId?: string; isError?: boolean } }>(
      "SELECT entry_kind, status, message FROM session_transcript_entries WHERE run_id = $1 ORDER BY seq", [run.id]);
    expect(entries.rows.map((r) => r.entry_kind)).toEqual(["user", "assistant", "tool_result", "platform_interruption"]);
    expect(entries.rows[2]!.message).toMatchObject({ toolCallId: "lost_call", isError: true });
    expect(entries.rows.slice(1).every((r) => r.status === "repaired")).toBe(true);
    const events = await redis.xrange(`run-events:${run.id}`, "-", "+");
    expect(events.map(([, f]) => JSON.parse(f[1]!).type).filter((t: string) => t.startsWith("run_") && t !== "run_started")).toEqual(["run_failed"]);
    expect(JSON.stringify(entries.rows[2]!.message)).toContain("outcome is unknown");
    // The execution the dead worker started is closed, so the run view doesn't show a tool still running.
    expect((await pool.query("SELECT status FROM tool_executions WHERE agent_run_id = $1", [run.id])).rows).toEqual([{ status: "interrupted" }]);

    // The session continues.
    const resumed = createScriptedStreamFn([{ content: [{ type: "text", text: "back" }] }]);
    expect((await runMessage(userId, sessionId, "still there?", agentModel(scriptedModel(), resumed))).outcome).toMatchObject({ status: "succeeded" });
  });

  it("leaves an old queued run alone while its job is still waiting behind busy workers", async () => {
    const { userId, sessionId } = await sessionFor();
    const waiting = await chat.sendMessage(userId, sessionId, "in the backlog", "sweep-backlog");
    await pool.query("UPDATE agent_runs SET created_at = now() - interval '10 minutes' WHERE id = $1", [waiting.id]);
    const sweepDeps = deps(agentModel(scriptedModel(), createScriptedStreamFn([])));
    for (const state of ["waiting", "prioritized", "delayed", "active"]) {
      await sweepStaleRuns(sweepDeps, { jobState: async (id) => (id === waiting.id ? state : "active"), queuedGraceSeconds: 1 });
      expect((await pool.query("SELECT status FROM agent_runs WHERE id = $1", [waiting.id])).rows[0]).toEqual({ status: "queued" });
    }
    // Redis unavailable: no guess, the run stays queued.
    await sweepStaleRuns(sweepDeps, { jobState: async () => { throw new Error("redis down"); }, queuedGraceSeconds: 1 });
    expect((await pool.query("SELECT status FROM agent_runs WHERE id = $1", [waiting.id])).rows[0]).toEqual({ status: "queued" });
    await pool.query("UPDATE agent_runs SET status = 'cancelled', ended_at = now() WHERE id = $1", [waiting.id]);
  });

  it("sweeps stale queued runs whose job is gone, repairs them, and never retries the job", async () => {
    const { userId, sessionId } = await sessionFor();
    const queued = await chat.sendMessage(userId, sessionId, "never queued", "sweep-queued");
    await pool.query("UPDATE agent_runs SET created_at = now() - interval '1 minute' WHERE id = $1", [queued.id]);
    expect(await sweepStaleRuns(deps(agentModel(scriptedModel(), createScriptedStreamFn([]))), { jobState: async (id) => (id === queued.id ? "unknown" : "active"), queuedGraceSeconds: 1 })).toBeGreaterThanOrEqual(1); // global sweep: this run's row is what's checked
    expect((await pool.query("SELECT status, failure_code FROM agent_runs WHERE id = $1", [queued.id])).rows[0]).toEqual({ status: "failed", failure_code: "worker_lost" });
    expect((await loadMessages(pool, sessionId)).some((message) => message.role === "custom")).toBe(true);
    expect(await executeRun(deps(agentModel(scriptedModel(), createScriptedStreamFn([]))), queued.id!)).toBe("skipped");
    const events = await redis.xrange(`run-events:${queued.id}`, "-", "+");
    expect(events.map(([, fields]) => JSON.parse(fields[1]!).type)).toEqual(["run_failed"]);
  });
});

describe("repair of errored and aborted assistant messages", () => {
  it("adds no synthetic result for a tool call in an errored message, so the next request has no orphan tool result", async () => {
    const { userId, sessionId } = await sessionFor();
    const failed = await runMessage(userId, sessionId, "start", agentModel(scriptedModel(), createScriptedStreamFn([
      { content: [{ type: "toolCall", id: "half_call", name: "mock_lookup", arguments: { query: "cut off" } }], errorMessage: "stream reset by peer" },
    ])));
    expect(failed.outcome).toMatchObject({ status: "failed" });
    const rows = await pool.query("SELECT entry_kind FROM session_transcript_entries WHERE run_id = $1 ORDER BY seq", [failed.runId]);
    expect(rows.rows.map((r) => r.entry_kind)).toEqual(["user", "assistant", "platform_interruption"]);

    const next = createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse => {
      const callIds = new Set(context.messages.flatMap((m) => (m.role === "assistant" ? m.content.filter((c) => c.type === "toolCall").map((c) => c.id) : [])));
      const orphans = context.messages.filter((m) => m.role === "toolResult" && !callIds.has(m.toolCallId));
      expect(orphans).toEqual([]);
      return { content: [{ type: "text", text: "recovered" }] };
    });
    expect((await runMessage(userId, sessionId, "again", agentModel(scriptedModel(), next))).outcome).toMatchObject({ status: "succeeded" });
  });
});

describe("context window fail-fast (ADR-019)", () => {
  it("repairs runtime provider overflow before the session continues", async () => {
    const { userId, sessionId } = await sessionFor();
    const failed = await runMessage(userId, sessionId, "too much history", agentModel(scriptedModel(), createScriptedStreamFn([
      { content: [], errorMessage: "prompt is too long: 250000 tokens > 200000 maximum" },
    ])));
    expect(failed.outcome).toMatchObject({ status: "failed", failureCode: "context_exceeded" });
    // AC-18: clients see the code on the run's event stream (relayed as SSE), not only in the stored run.
    const streamed = (await redis.xrange(`run-events:${failed.runId}`, "-", "+")).map(([, f]) => JSON.parse(f[1]!));
    expect(streamed.at(-1)).toMatchObject({ type: "run_failed", data: { code: "context_exceeded" } });
    const interrupted = await pool.query("SELECT entry_kind, status FROM session_transcript_entries WHERE run_id = $1 ORDER BY seq", [failed.runId]);
    expect(interrupted.rows.map((r) => r.entry_kind)).toEqual(["user", "assistant", "platform_interruption"]);
    expect(interrupted.rows[1].status).toBe("repaired");

    expect(JSON.stringify(await loadMessages(pool, sessionId))).toContain("previous turn was interrupted (context_exceeded)");

    // The session is full: the next message is refused at admission (ADR-019: start a new session), with no run.
    await expect(chat.sendMessage(userId, sessionId, "continue", "after-overflow")).rejects.toMatchObject({ code: "context_exceeded" });
    expect((await pool.query("SELECT count(*)::int AS n FROM agent_runs WHERE session_id = $1", [sessionId])).rows[0].n).toBe(1);
  });

  it("a failed or cancelled run's zero usage doesn't hide the last measured context size", async () => {
    const { userId, sessionId } = await sessionFor();
    const big = await runMessage(userId, sessionId, "first", agentModel(scriptedModel(), createScriptedStreamFn([
      { content: [{ type: "text", text: "ok" }], usage: { input: 150_000, cacheRead: 40_000, output: 10 } },
    ])));
    expect(big.outcome).toMatchObject({ status: "succeeded" });
    expect((await pool.query("SELECT usage->>'last_input_tokens' AS t FROM agent_runs WHERE id = $1", [big.runId])).rows[0].t).toBe("190000");
    // A provider error reports 0 input tokens.
    await runMessage(userId, sessionId, "second", agentModel(scriptedModel(), createScriptedStreamFn([{ content: [], errorMessage: "upstream 500" }])));
    // 190,000 measured + this message + max output still exceeds the window, so admission refuses.
    await expect(chat.sendMessage(userId, sessionId, "x".repeat(30_000), "third")).rejects.toMatchObject({ code: "context_exceeded" });
    const session = await chat.getSession(userId, sessionId);
    expect(session.context).toMatchObject({ last_input_tokens: 190_000 });
  });
});

describe("resume (AC-03: continuing sends a provider-valid history)", () => {
  it("a run built from the PostgreSQL transcript sends the same request as one Agent that never stopped", async () => {
    const respond = ({ context }: ScriptedRequest): ScriptedResponse => {
      const n = context.messages.filter((m) => m.role === "user").length;
      if (context.messages.at(-1)!.role === "toolResult") return { content: [{ type: "text", text: `answer ${n}` }], usage: { input: 40, output: 4 } };
      return {
        content: [
          { type: "thinking", thinking: `plan ${n}`, signature: `sig-${n}` },
          { type: "text", text: `turn ${n}` },
          // Keys deliberately out of jsonb's order: jsonb reorders object keys, which providers don't care about.
          { type: "toolCall", id: `call-${n}`, name: "mock_lookup", arguments: { query: `q${n}` } },
        ],
        usage: { input: 30, output: 6 },
      };
    };
    const { userId, sessionId } = await sessionFor();
    const platform = createScriptedStreamFn(respond);
    for (const text of ["first", "second", "third"]) {
      expect((await runMessage(userId, sessionId, text, agentModel(scriptedModel(), platform))).outcome).toMatchObject({ status: "succeeded" });
    }

    const referenceStream = createScriptedStreamFn(respond);
    const tool = mockLookupTool();
    const reference = createRunAgent({
      model: scriptedModel(),
      systemPrompt: DEVELOPMENT_SYSTEM_PROMPT,
      tools: [
        {
          name: tool.name,
          label: tool.label,
          description: tool.description,
          parameters: tool.parameters as never,
          execute: async (id: string, args: Record<string, unknown>) => {
            const r = await tool.execute(args, { toolCallId: id, signal: undefined });
            return { content: [{ type: "text" as const, text: r.text }], details: r.details ?? {} };
          },
        },
      ],
      streamFn: referenceStream,
      attribution: "none",
      sessionId,
    });
    for (const text of ["first", "second", "third"]) await reference.prompt(text);

    const strip = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(strip)
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== "timestamp" && k !== "durationMs").map(([k, v]) => [k, strip(v)]))
          : value;
    expect(platform.requests).toHaveLength(6);
    expect(platform.requests.map((r) => strip(r.context.messages))).toEqual(referenceStream.requests.map((r) => strip(r.context.messages)));
    expect(platform.requests.map((r) => r.options?.sessionId)).toEqual(Array(6).fill(sessionId));
  });
});

describe("agent-worker startup", () => {
  const base = { DEPLOYMENT_ENV: "local", DATABASE_URL: "postgres://x", REDIS_URL: "redis://x" };

  it("requires AGENT_PROVIDER_ATTRIBUTION with no implicit default", () => {
    expect(() => loadWorkerConfig(base)).toThrow(ConfigError);
    expect(() => loadWorkerConfig({ ...base, AGENT_PROVIDER_ATTRIBUTION: "" })).toThrow(/required/);
    expect(() => loadWorkerConfig({ ...base, AGENT_PROVIDER_ATTRIBUTION: "pi" })).toThrow(/must be one of/);
    expect(loadWorkerConfig({ ...base, AGENT_PROVIDER_ATTRIBUTION: "none" }).attribution).toBe("none");
    expect(loadWorkerConfig({ ...base, AGENT_PROVIDER_ATTRIBUTION: "pi-default" }).attribution).toBe("pi-default");
  });

  it("outside local and ci requires an internal endpoint allowlist (ticket 13)", () => {
    expect(() => loadWorkerConfig({ ...base, AGENT_PROVIDER_ATTRIBUTION: "none", DEPLOYMENT_ENV: "production" })).toThrow(/MODEL_ENDPOINT_ALLOWLIST is required/);
    const config = loadWorkerConfig({ ...base, AGENT_PROVIDER_ATTRIBUTION: "none", DEPLOYMENT_ENV: "production", MODEL_ENDPOINT_ALLOWLIST: "https://llm-gateway.internal.example" });
    expect(config.modelPolicy).toEqual({ development: false, allowedOrigins: ["https://llm-gateway.internal.example"] });
  });

  it("the real entry point exits 78 when AGENT_PROVIDER_ATTRIBUTION is missing", async () => {
    const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("tsx/cli"), "src/agent-worker/main.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { PATH: process.env.PATH ?? "", DEPLOYMENT_ENV: "local", DATABASE_URL: inject("databaseUrl"), REDIS_URL: inject("redisUrl") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stderr.on("data", (d) => (output += d));
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    expect(code).toBe(78);
    expect(output).toContain("AGENT_PROVIDER_ATTRIBUTION is required");
  });
});

describe("run-start authorisation (ADR-007, I-6; ticket 24)", () => {
  for (const lost of ["removed", "disabled"] as const) {
    it(`a queued run whose user was ${lost} before it started gets no turn, fails with identity_mismatch and records the denial`, async () => {
      const { userId, sessionId } = await sessionFor();
      const requestId = `test-run-start-${uuidv7()}`;
      const run = await chat.sendMessage(userId, sessionId, "hello", requestId);
      const workbenchId = (await pool.query<{ workbench_id: string }>("SELECT workbench_id FROM agent_runs WHERE id = $1", [run.id])).rows[0]!.workbench_id;
      if (lost === "removed") await pool.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [workbenchId, userId]);
      else await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [userId]);
      let resolved = false;
      const outcome = await executeRun({ ...deps(agentModel(scriptedModel(), createScriptedStreamFn([]))), resolve: async () => { resolved = true; throw new Error("must not resolve"); } }, run.id!);
      expect(resolved).toBe(false);
      expect(outcome).toMatchObject({ status: "failed", failureCode: "identity_mismatch" });
      expect((await pool.query("SELECT status, failure_code FROM agent_runs WHERE id = $1", [run.id])).rows[0]).toEqual({ status: "failed", failure_code: "identity_mismatch" });
      const events = (await pool.query("SELECT action, outcome, actor_user_id, workbench_id, resource_id, details FROM audit_events WHERE request_id = $1", [requestId])).rows;
      expect(events).toMatchObject([{ action: "authorization.denied", outcome: "denied", actor_user_id: userId, workbench_id: workbenchId, resource_id: run.id, details: { stage: "run_start", code: lost === "removed" ? "not_found" : "forbidden" } }]);
    });
  }
});
