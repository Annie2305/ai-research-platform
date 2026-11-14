import type { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentRunJob } from "../src/agent/redis.ts";
import { executeRun } from "../src/agent-worker/runner.ts";
import { runnerDeps } from "../src/agent-worker/worker.ts";
import { Chat } from "../src/chat/chat.ts";
import type { ModelPolicy } from "../src/catalog/model-policy.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * Opt-in live check (ticket 13): a real Google model through the whole platform path — catalogue entry with a
 * server-side secret reference, immutable snapshot, admission, agent-worker resolution, the pinned Pi Google adapter,
 * the mock tool, transcript persistence and resume. Synthetic prompts only; at most a few small requests.
 *
 *   ARP_LIVE_GOOGLE=1 GOOGLE_API_KEY=… npm test -w @arp/api -- live-google
 *
 * Model: `ARP_LIVE_GOOGLE_MODEL`, default `gemma-4-26b-a4b-it`. Development authorisation only, not a production
 * approval: company deployments use internal endpoints (MODEL_ENDPOINT_ALLOWLIST).
 */
const enabled = process.env.ARP_LIVE_GOOGLE === "1" && !!process.env.GOOGLE_API_KEY;
const MODEL = process.env.ARP_LIVE_GOOGLE_MODEL ?? "gemma-4-26b-a4b-it";
const DEV_POLICY: ModelPolicy = { development: true, allowedOrigins: null };
const noQueue = { add: async () => undefined } as unknown as Queue<AgentRunJob>;
const ADMIN = "platform-admin-live";

describe.skipIf(!enabled)(`live Google model through the platform (${MODEL})`, () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer();
    await call(s.base, "GET", "/api/v1/me", { as: ADMIN });
    await s.pool.query("UPDATE users SET is_platform_admin = true WHERE identity_provider_id = $1", [`dev:${ADMIN}`]);
  });
  afterAll(async () => s?.close());

  it("streams, calls the snapshot's tool, persists, and continues from the stored transcript", { timeout: 180_000 }, async () => {
    const key = process.env.GOOGLE_API_KEY!;
    process.env.MODEL_SECRET_GOOGLE = key; // the worker reads model secrets only from MODEL_SECRET_* variables
    const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);
    const entry = await req("POST", "/api/v1/catalog/models", {
      as: ADMIN,
      body: {
        provider_id: "google",
        model_id: MODEL,
        secret_ref: "env:MODEL_SECRET_GOOGLE",
        pi_model: {
          id: MODEL, name: `Google ${MODEL}`, api: "google-generative-ai", provider: "google",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta", reasoning: false, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 262_144, maxTokens: 8_192,
        },
      },
    });
    expect(entry.status, JSON.stringify(entry.json)).toBe(201);

    const owner = unique("live-owner");
    const wb = await req("POST", "/api/v1/workbenches", { as: owner, body: { name: unique("Live WB") } });
    const ownerId = (await req("GET", "/api/v1/me", { as: owner })).json.id as string;
    const saved = await req("PUT", `/api/v1/workbenches/${wb.json.id}/agent-config`, {
      as: owner,
      headers: { "if-match": '"0"' },
      body: {
        model: { catalog_entry_id: entry.json.id },
        parameters: { max_output_tokens: 512, workbench_prompt: "This is a synthetic integration test. Answer in one short sentence." },
        tools: [{ tool_id: "mock_lookup", version: "1.0.0" }],
        skills: [],
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);

    const chat = new Chat(s.pool, noQueue, undefined, DEV_POLICY);
    const deps = runnerDeps({ attribution: "none", eventsRetentionSeconds: 300, leaseSeconds: 30, devStreamDelayMs: 0, devToolDelayMs: 0, modelPolicy: DEV_POLICY }, s.pool, s.redis);
    const logs: string[] = [];
    deps.log = (m, f) => logs.push(`${m} ${JSON.stringify(f ?? {})}`);
    const session = await chat.createSession(ownerId, wb.json.id, undefined);

    const first = await chat.sendMessage(ownerId, session.id!, "Call mock_lookup once with the query \"underfill\" and tell me how many notes it found.", "live");
    const firstOutcome = await executeRun(deps, first.id!);
    expect(firstOutcome, JSON.stringify(firstOutcome)).toMatchObject({ status: "succeeded" });
    const tools = await s.pool.query("SELECT tool_id, status FROM tool_executions WHERE agent_run_id = $1", [first.id]);
    expect(tools.rows).toContainEqual({ tool_id: "mock_lookup", status: "succeeded" });
    const events = (await s.redis.xrange(`run-events:${first.id}`, "-", "+")).map(([, f]) => JSON.parse(f[1]!).type);
    expect(events).toContain("text_delta");

    const second = await chat.sendMessage(ownerId, session.id!, "Without calling any tool: what number did the tool report? Reply with just the number.", "live");
    const secondOutcome = await executeRun(deps, second.id!);
    expect(secondOutcome, JSON.stringify(secondOutcome)).toMatchObject({ status: "succeeded" });
    const transcript = await req("GET", `/api/v1/sessions/${session.id}/transcript`, { as: owner });
    const answer = JSON.stringify(transcript.json.items.at(-1));
    expect(answer).toMatch(/3|three/i);

    const run = await req("GET", `/api/v1/agent-runs/${second.id}`, { as: owner });
    expect(run.json.agent_config_version_id).toBe(saved.json.id);
    const stored = await s.pool.query("SELECT json_agg(e) AS e FROM session_transcript_entries e WHERE e.session_id = $1", [session.id]);
    for (const blob of [JSON.stringify(transcript.json), JSON.stringify(run.json), JSON.stringify(stored.rows), logs.join("\n")]) expect(blob).not.toContain(key);
    console.log(`live ${MODEL}: run 1 ${JSON.stringify(firstOutcome)}, run 2 answer ${answer.slice(0, 200)}`);
  });
});
