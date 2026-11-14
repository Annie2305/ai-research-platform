import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { agentModel, createRunAgent, type AgentModel } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import { createRedis, type AgentRunJob } from "../src/agent/redis.ts";
import { loadWorkerConfig } from "../src/agent-worker/config.ts";
import { mockLookupTool } from "../src/agent-worker/mock-tool.ts";
import { executeRun, type RunnerDeps } from "../src/agent-worker/runner.ts";
import { DEVELOPMENT_SYSTEM_PROMPT } from "../src/agent-worker/worker.ts";
import { Chat } from "../src/chat/chat.ts";
import { loadMessages } from "../src/chat/transcript-store.ts";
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
  const session = await chat.createSession(userId, workbenchId, undefined);
  return { userId, sessionId: session.id! };
}

function deps(model: AgentModel): RunnerDeps {
  return { pool, redis, attribution: "none", model, tools: [mockLookupTool()], systemPrompt: DEVELOPMENT_SYSTEM_PROMPT, eventsRetentionSeconds: 60, leaseSeconds: 30 };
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

  it("refuses the development model outside local and ci", () => {
    expect(() => loadWorkerConfig({ ...base, AGENT_PROVIDER_ATTRIBUTION: "none", DEPLOYMENT_ENV: "production" })).toThrow(/local or ci/);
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
