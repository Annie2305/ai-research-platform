import type { Worker } from "bullmq";
import { DEVELOPMENT_MODEL_LIMITS } from "@arp/agent-runtime";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { createRedis, runEventsKey, type AgentRunJob } from "../src/agent/redis.ts";
import { developmentRunnerDeps, startAgentWorker } from "../src/agent-worker/worker.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { call, readSse, startServer, unique, waitFor, type SseEvent, type TestServer } from "./helpers.ts";

/**
 * Agent chat tracer (ticket 10, AC-03) over the HTTP seam with a real agent-worker in process: PostgreSQL, Redis
 * (BullMQ queue and run event streams), pi-agent-core with the scripted development model and the mock tool.
 */

const RETENTION_SECONDS = 120;
let s: TestServer;
let worker: Worker<AgentRunJob>;
let publisher: Redis;
let workerConnection: Redis;

beforeAll(async () => {
  s = await startServer();
  publisher = createRedis(inject("redisUrl"), "test-worker-events");
  workerConnection = createRedis(inject("redisUrl"), "test-worker-queue", { forBullmqWorker: true });
  const deps = developmentRunnerDeps({ attribution: "none", eventsRetentionSeconds: RETENTION_SECONDS, leaseSeconds: 30, devStreamDelayMs: 3, devToolDelayMs: 0 }, s.pool, publisher);
  worker = startAgentWorker(deps, workerConnection, 4);
  await worker.waitUntilReady();
});
afterAll(async () => {
  await worker.close();
  workerConnection.disconnect();
  publisher.disconnect();
  await s.close();
});

const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);
const eventsUrl = (runId: string) => `${s.base}/api/v1/agent-runs/${runId}/events`;

async function workbenchWithOwner() {
  const owner = unique("owner");
  const res = await req("POST", "/api/v1/workbenches", { as: owner, body: { name: unique("WB") } });
  expect(res.status).toBe(201);
  await ensureDevelopmentConfig(s.pool, res.json.id as string, null);
  return { owner, workbenchId: res.json.id as string };
}

async function addMember(workbenchId: string, subject: string, role: "owner" | "editor" | "viewer") {
  const me = await req("GET", "/api/v1/me", { as: subject });
  await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, $3, $2)", [workbenchId, me.json.id, role]);
}

async function newSession(as: string, workbenchId: string) {
  const res = await req("POST", "/api/v1/sessions", { as, body: { workbench_id: workbenchId } });
  expect(res.status).toBe(201);
  return res.json.id as string;
}

async function send(as: string, sessionId: string, text: string) {
  const res = await req("POST", `/api/v1/sessions/${sessionId}/messages`, { as, body: { text } });
  expect(res.status, JSON.stringify(res.json)).toBe(202);
  return res.json as { id: string; status: string };
}

const terminal = (events: SseEvent[]) => events.some((e) => ["run_finished", "run_failed", "run_cancelled", "cursor_expired"].includes(e.event.type));
const finished = (as: string, runId: string) =>
  waitFor(async () => {
    const r = await req("GET", `/api/v1/agent-runs/${runId}`, { as });
    return r.json.status !== "queued" && r.json.status !== "running" ? r.json : null;
  });

/** Stream IDs `<ms>-<seq>` compared numerically. */
const after = (a: string, b: string) => {
  const [am, as] = a.split("-").map(BigInt);
  const [bm, bs] = b.split("-").map(BigInt);
  return am! > bm! || (am === bm && as! > bs!);
};

describe("sessions", () => {
  it("are private to their creator, creatable by owners and editors only", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const editor = unique("editor");
    const viewer = unique("viewer");
    const outsider = unique("outsider");
    await addMember(workbenchId, editor, "editor");
    await addMember(workbenchId, viewer, "viewer");

    const id = await newSession(owner, workbenchId);
    const got = await req("GET", `/api/v1/sessions/${id}`, { as: owner });
    expect(got.json).toMatchObject({ id, workbench_id: workbenchId, title: "New chat", active_run_id: null });
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/sessions`, { as: owner })).json.map((x: { id: string }) => x.id)).toEqual([id]);

    // Other members and outsiders can't see it (PR-3.2), and the list is per user.
    for (const other of [editor, viewer, outsider]) {
      expect((await req("GET", `/api/v1/sessions/${id}`, { as: other })).status).toBe(404);
      expect((await req("GET", `/api/v1/sessions/${id}/transcript`, { as: other })).status).toBe(404);
      expect((await req("POST", `/api/v1/sessions/${id}/messages`, { as: other, body: { text: "hi" } })).status).toBe(404);
    }
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/sessions`, { as: editor })).json).toEqual([]);
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/sessions`, { as: outsider })).status).toBe(404);

    expect((await req("POST", "/api/v1/sessions", { as: editor, body: { workbench_id: workbenchId } })).status).toBe(201);
    const denied = await req("POST", "/api/v1/sessions", { as: viewer, body: { workbench_id: workbenchId } });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("forbidden");
    expect((await req("POST", "/api/v1/sessions", { as: outsider, body: { workbench_id: workbenchId } })).status).toBe(404);
  });

  it("rename and soft delete; a deleted session can't be read or continued", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const id = await newSession(owner, workbenchId);
    const renamed = await req("PATCH", `/api/v1/sessions/${id}`, { as: owner, body: { title: "  Viscosity  " } });
    expect(renamed.json.title).toBe("Viscosity");
    expect((await req("PATCH", `/api/v1/sessions/${id}`, { as: owner, body: { title: "x".repeat(201) } })).status).toBe(422);
    expect((await req("DELETE", `/api/v1/sessions/${id}`, { as: owner })).status).toBe(204);
    expect((await req("GET", `/api/v1/sessions/${id}`, { as: owner })).status).toBe(404);
    expect((await req("POST", `/api/v1/sessions/${id}/messages`, { as: owner, body: { text: "hi" } })).status).toBe(404);
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/sessions`, { as: owner })).json).toEqual([]);
  });

  it("refuses a second run while one is active (run_active, enforced by the partial unique index) and deleting during a run", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const id = await newSession(owner, workbenchId);
    // A queued run that no worker will pick up (not on the queue), so the session stays busy for the test.
    const { rows } = await s.pool.query(
      "SELECT c.workbench_id, c.user_id, w.current_agent_config_version_id FROM chat_sessions c JOIN workbenches w ON w.id = c.workbench_id WHERE c.id = $1",
      [id],
    );
    await s.pool.query(
      "INSERT INTO agent_runs (id, session_id, workbench_id, user_id, agent_config_version_id, status) VALUES ($1, $2, $3, $4, $5, 'queued')",
      ["01890000-0000-7000-8000-" + Date.now().toString(16).padStart(12, "0").slice(-12), id, rows[0].workbench_id, rows[0].user_id, rows[0].current_agent_config_version_id],
    );
    const second = await req("POST", `/api/v1/sessions/${id}/messages`, { as: owner, body: { text: "again" } });
    expect(second.status).toBe(409);
    expect(second.json.code).toBe("run_active");
    expect((await req("DELETE", `/api/v1/sessions/${id}`, { as: owner })).json.code).toBe("run_active");
    // Nothing was written for the refused message.
    expect((await req("GET", `/api/v1/sessions/${id}/transcript`, { as: owner })).json.items).toEqual([]);
  });

  it("validates message bodies", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const id = await newSession(owner, workbenchId);
    for (const body of [{}, { text: "" }, { text: "   " }, { text: "x".repeat(100_001) }, { text: "hi", extra: 1 }, { text: "hi", file_refs: [{ version_id: "x" }] }]) {
      const res = await req("POST", `/api/v1/sessions/${id}/messages`, { as: owner, body });
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(422);
      expect(res.json.code).toBe("validation_failed");
    }
  });

  it("rejects context overflow at admission without creating a run or transcript entry", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const sessionId = await newSession(owner, workbenchId);
    const completed = await send(owner, sessionId, "Seed context usage");
    await finished(owner, completed.id);
    const used = DEVELOPMENT_MODEL_LIMITS.contextWindow - DEVELOPMENT_MODEL_LIMITS.maxOutputTokens - 1;
    await s.pool.query("UPDATE agent_runs SET usage = usage || jsonb_build_object('last_input_tokens', $2::int) WHERE id = $1", [completed.id, used]);
    const before = (await req("GET", `/api/v1/sessions/${sessionId}/transcript`, { as: owner })).json.items.length;

    const rejected = await req("POST", `/api/v1/sessions/${sessionId}/messages`, { as: owner, body: { text: "🙂" } });
    expect(rejected.status).toBe(409);
    expect(rejected.json.code).toBe("context_exceeded");
    expect(rejected.json.details).toMatchObject({
      last_input_tokens: used,
      estimated_message_tokens: 2,
      max_output_tokens: DEVELOPMENT_MODEL_LIMITS.maxOutputTokens,
      context_window: DEVELOPMENT_MODEL_LIMITS.contextWindow,
    });
    expect((await req("GET", `/api/v1/sessions/${sessionId}/transcript`, { as: owner })).json.items).toHaveLength(before);
    expect((await req("GET", `/api/v1/sessions/${sessionId}`, { as: owner })).json.active_run_id).toBeNull();
  });
});

describe("agent runs (AC-03)", () => {
  it("streams tokens and tool events, persists one entry per message, and records the run", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const sessionId = await newSession(owner, workbenchId);
    const run = await send(owner, sessionId, "What is in the data folder?");
    expect(run.status).toBe("queued");
    // Every run records the exact snapshot it used (ADR-014, ticket 13).
    const current = await s.pool.query("SELECT current_agent_config_version_id AS id FROM workbenches WHERE id = $1", [workbenchId]);
    expect((run as { agent_config_version_id?: string }).agent_config_version_id).toBe(current.rows[0].id);

    const stream = await readSse(eventsUrl(run.id), { as: owner, stop: terminal });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const types = stream.events.map((e) => e.event.type);
    expect(types[0]).toBe("run_started");
    expect(types.at(-1)).toBe("run_finished");
    expect(types.filter((t) => t === "text_delta").length).toBeGreaterThan(5);
    expect(types.indexOf("tool_call_started")).toBeLessThan(types.indexOf("tool_call_finished"));
    const toolStarted = stream.events.find((e) => e.event.type === "tool_call_started")!.event.data!;
    expect(toolStarted).toMatchObject({ tool_id: "mock_lookup", arguments: { query: "What is in the data folder?" } });
    const toolFinished = stream.events.find((e) => e.event.type === "tool_call_finished")!.event.data!;
    expect(toolFinished).toMatchObject({ tool_id: "mock_lookup", status: "succeeded", summary: expect.stringContaining("3 mock notes") });
    // Every event has a unique, increasing cursor.
    const ids = stream.events.map((e) => e.id!);
    for (let i = 1; i < ids.length; i++) expect(after(ids[i]!, ids[i - 1]!)).toBe(true);

    // The transcript: user, assistant with its tool call, tool result, final assistant; all committed.
    const transcript = (await req("GET", `/api/v1/sessions/${sessionId}/transcript`, { as: owner })).json;
    expect(transcript.items.map((e: { entry_kind: string; status: string }) => `${e.entry_kind}:${e.status}`)).toEqual([
      "user:committed",
      "assistant:committed",
      "tool_result:committed",
      "assistant:committed",
    ]);
    const [user, withCall, result, final] = transcript.items;
    expect(user.message).toMatchObject({ role: "user", content: [{ type: "text", text: "What is in the data folder?" }] });
    const call = withCall.message.content.find((b: { type: string }) => b.type === "toolCall");
    expect(call).toMatchObject({ name: "mock_lookup", arguments: { query: "What is in the data folder?" } });
    expect(result.message).toMatchObject({ role: "toolResult", toolCallId: call.id, isError: false });
    expect(final.message.stopReason).toBe("stop");
    expect(new Set(transcript.items.map((e: { run_id: string }) => e.run_id))).toEqual(new Set([run.id]));

    // The streamed text equals the persisted assistant text; no per-token rows exist.
    const persistedText = [withCall, final]
      .flatMap((e) => e.message.content.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text))
      .join("");
    const streamedText = stream.events.filter((e) => e.event.type === "text_delta").map((e) => e.event.data!.text).join("");
    expect(streamedText).toBe(persistedText);
    const rows = await s.pool.query("SELECT entry_kind FROM session_transcript_entries WHERE session_id = $1", [sessionId]);
    expect(rows.rowCount).toBe(4);

    // The run record, its tool execution and the session's context usage.
    const detail = await finished(owner, run.id);
    expect(detail).toMatchObject({ status: "succeeded", failure_code: null, cancel_requested: false, last_event_cursor: ids.at(-1) });
    expect(detail.usage).toMatchObject({ context_window: 200_000, model: "scripted/scripted-dev" });
    expect(detail.usage.output_tokens).toBeGreaterThan(0);
    expect(detail.tool_executions).toEqual([
      { id: expect.any(String), tool_call_id: call.id, tool_id: "mock_lookup", tool_version: "1.0.0", status: "succeeded", error_code: null },
    ]);
    const session = (await req("GET", `/api/v1/sessions/${sessionId}`, { as: owner })).json;
    expect(session).toMatchObject({ title: "What is in the data folder?", active_run_id: null });
    expect(session.context).toEqual({ last_input_tokens: detail.usage.last_input_tokens, context_window: 200_000 });

    // The read-model view (ADR-013).
    const view = await s.pool.query("SELECT role, text FROM messages WHERE session_id = $1 ORDER BY seq", [sessionId]);
    expect(view.rows.map((r) => r.role)).toEqual(["user", "assistant", "assistant"]);
    expect(view.rows[0].text).toBe("What is in the data folder?");
  });

  it("closing the stream doesn't cancel the run", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const sessionId = await newSession(owner, workbenchId);
    const run = await send(owner, sessionId, "Keep going after I leave");
    const partial = await readSse(eventsUrl(run.id), { as: owner, stop: (events) => events.some((e) => e.event.type === "text_delta") });
    expect(partial.serverClosed).toBe(false);
    expect((await finished(owner, run.id)).status).toBe("succeeded");
    const items = (await req("GET", `/api/v1/sessions/${sessionId}/transcript`, { as: owner })).json.items;
    expect(items).toHaveLength(4);
  });

  it("replays from Last-Event-ID without gaps or duplicates, mid-run and after the run", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const sessionId = await newSession(owner, workbenchId);
    const run = await send(owner, sessionId, "Replay me");

    // Mid-run: disconnect after a few events, reconnect from the last cursor seen, repeatedly.
    const collected: SseEvent[] = [];
    let cursor: string | undefined;
    for (let attempt = 0; attempt < 50 && !terminal(collected); attempt++) {
      const before = collected.length;
      const part = await readSse(eventsUrl(run.id), { as: owner, lastEventId: cursor, stop: (events) => events.length >= 4 || terminal(events) });
      collected.push(...part.events);
      cursor = collected.at(-1)?.id ?? cursor;
      expect(collected.length).toBeGreaterThan(before);
    }
    expect(terminal(collected)).toBe(true);
    const all = await readSse(eventsUrl(run.id), { as: owner, stop: terminal });
    expect(collected.map((e) => e.id)).toEqual(all.events.map((e) => e.id));
    expect(collected.map((e) => e.event)).toEqual(all.events.map((e) => e.event));
    // ... and that is the whole Redis Stream.
    const entries = await s.redis.xrange(runEventsKey(run.id), "-", "+");
    expect(all.events.map((e) => e.id)).toEqual(entries.map(([id]) => id));

    // After the run: resuming from any cursor gives exactly the events after it.
    for (const k of [0, 5, all.events.length - 2]) {
      const resumed = await readSse(eventsUrl(run.id), { as: owner, lastEventId: all.events[k]!.id! });
      expect(resumed.events.map((e) => e.id)).toEqual(all.events.slice(k + 1).map((e) => e.id));
      expect(resumed.serverClosed).toBe(true);
    }
    // From the terminal event's own cursor there is nothing more; the server ends the stream.
    const tail = await readSse(eventsUrl(run.id), { as: owner, lastEventId: all.events.at(-1)!.id!, timeoutMs: 15_000 });
    expect(tail.events).toEqual([]);
    expect(tail.serverClosed).toBe(true);
  }, 30_000);

  it("keeps a finished run's stream for the retention window, then serves cursor_expired with the persisted state", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const sessionId = await newSession(owner, workbenchId);
    const run = await send(owner, sessionId, "Expire me");
    const all = await readSse(eventsUrl(run.id), { as: owner, stop: terminal });
    const ttl = await s.redis.ttl(runEventsKey(run.id));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(RETENTION_SECONDS);

    // Unknown or malformed cursors, even while the stream exists.
    for (const cursor of ["1-0", "garbage", "99999999999999-0"]) {
      const res = await readSse(eventsUrl(run.id), { as: owner, lastEventId: cursor });
      expect(res.events.map((e) => e.event.type)).toEqual(["cursor_expired"]);
      expect(res.events[0]!.id).toBeNull();
      expect(res.serverClosed).toBe(true);
    }

    // The retention window passes (the key expires): an old cursor, or none, gets cursor_expired plus the run state.
    await s.redis.del(runEventsKey(run.id));
    for (const lastEventId of [all.events[3]!.id!, undefined]) {
      const res = await readSse(eventsUrl(run.id), { as: owner, lastEventId });
      expect(res.events).toHaveLength(1);
      expect(res.events[0]!.event).toMatchObject({ type: "cursor_expired", run_id: run.id, data: { run: { id: run.id, status: "succeeded" } } });
      expect(res.events[0]!.event.data!.run.tool_executions).toHaveLength(1);
    }
    // The persisted state is complete without the stream.
    expect((await req("GET", `/api/v1/sessions/${sessionId}/transcript`, { as: owner })).json.items).toHaveLength(4);
  });

  it("a reopened session continues from its persisted transcript", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const sessionId = await newSession(owner, workbenchId);
    const first = await send(owner, sessionId, "First question about viscosity");
    await finished(owner, first.id);
    const second = await send(owner, sessionId, "And the second one?");
    const stream = await readSse(eventsUrl(second.id), { as: owner, stop: terminal });
    expect(stream.events.at(-1)!.event.type).toBe("run_finished");

    const items = (await req("GET", `/api/v1/sessions/${sessionId}/transcript`, { as: owner })).json.items;
    expect(items.map((e: { entry_kind: string }) => e.entry_kind)).toEqual(["user", "assistant", "tool_result", "assistant", "user", "assistant", "tool_result", "assistant"]);
    // The model saw the whole history: the scripted model quotes the first message and counts the user messages.
    const finalText = items.at(-1).message.content[0].text as string;
    expect(finalText).toContain('This is message 2 in this chat; your first message was "First question about viscosity"');
    expect(items.map((e: { turn_index: number }) => e.turn_index)).toEqual([0, 0, 0, 1, 2, 2, 2, 3]);
    // Tool call IDs stay unique across the session (providers require it).
    const callIds = items.filter((e: { entry_kind: string }) => e.entry_kind === "tool_result").map((e: { message: { toolCallId: string } }) => e.message.toolCallId);
    expect(new Set(callIds).size).toBe(2);
  });

  it("other users can't read a run or its events", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const editor = unique("editor");
    await addMember(workbenchId, editor, "editor");
    const sessionId = await newSession(owner, workbenchId);
    const run = await send(owner, sessionId, "Private");
    for (const as of [editor, unique("outsider")]) {
      expect((await req("GET", `/api/v1/agent-runs/${run.id}`, { as })).status).toBe(404);
      const res = await readSse(eventsUrl(run.id), { as });
      expect(res.status).toBe(404);
    }
    expect((await req("GET", "/api/v1/agent-runs/not-a-uuid", { as: owner })).status).toBe(404);
    await finished(owner, run.id);
  });

  it("pages the transcript with a cursor", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const sessionId = await newSession(owner, workbenchId);
    await finished(owner, (await send(owner, sessionId, "Page me")).id);
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page: { json: { items: { seq: number }[]; next_cursor: string | null } } = await req(
        "GET",
        `/api/v1/sessions/${sessionId}/transcript?limit=3${cursor ? `&cursor=${cursor}` : ""}`,
        { as: owner },
      );
      seen.push(...page.json.items.map((e) => e.seq));
      cursor = page.json.next_cursor;
    } while (cursor);
    expect(seen).toEqual([1, 2, 3, 4]);
    expect((await req("GET", `/api/v1/sessions/${sessionId}/transcript?limit=0`, { as: owner })).status).toBe(422);
  });
});

describe("file references after a downgrade (ticket 43)", () => {
  it("refuses a message with file_refs from a member downgraded to viewer in an existing session, and file_refs: null", async () => {
    const { owner, workbenchId } = await workbenchWithOwner();
    const editor = unique("editor");
    await addMember(workbenchId, editor, "editor");
    const sessionId = await newSession(editor, workbenchId);
    const form = new FormData();
    form.set("path", "/uploads/ref.txt");
    form.set("expected_version", "0");
    form.set("file", new Blob(["ref"]), "ref.txt");
    const up = await fetch(`${s.base}/api/v1/workbenches/${workbenchId}/files`, { method: "POST", headers: { "x-dev-user": editor }, body: form });
    expect(up.status).toBe(201);
    const version = (await up.json()) as { id: string };
    const nullRefs = await req("POST", `/api/v1/sessions/${sessionId}/messages`, { as: editor, body: { text: "hi", file_refs: null } });
    expect(nullRefs.status).toBe(422);
    const me = await req("GET", "/api/v1/me", { as: editor });
    await s.pool.query("UPDATE workbench_members SET role='viewer' WHERE workbench_id=$1 AND user_id=$2", [workbenchId, me.json.id]);
    const res = await req("POST", `/api/v1/sessions/${sessionId}/messages`, { as: editor, body: { text: "read it", file_refs: [{ version_id: version.id }] } });
    expect(res.status).toBe(403);
    expect((await s.pool.query("SELECT count(*)::int AS n FROM agent_runs WHERE session_id=$1", [sessionId])).rows[0].n).toBe(0);
    expect(owner).toBeTruthy();
  });
});
