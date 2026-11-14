import { afterAll, beforeAll, expect, it } from "vitest";
import { call, startServer, unique, type TestServer } from "./helpers.ts";
import { DEVELOPMENT_PI_MODEL } from "../src/catalog/dev-catalog.ts";

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s?.close(); });

async function smallContextWorkbench() {
  const owner = unique("budget-owner");
  const me = await call(s.base, "GET", "/api/v1/me", { as: owner });
  await s.pool.query("UPDATE users SET is_platform_admin = true WHERE id = $1", [me.json.id]);
  const modelId = unique("small-context");
  const model = await call(s.base, "POST", "/api/v1/catalog/models", { as: owner, body: {
    provider_id: "scripted", model_id: modelId, secret_ref: "none",
    pi_model: { ...DEVELOPMENT_PI_MODEL, id: modelId, contextWindow: 12000, maxTokens: 1000 },
  } });
  expect(model.status).toBe(201);
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as: owner, body: { name: unique("budget-wb") } });
  expect(wb.status).toBe(201);
  const path = `/api/v1/workbenches/${wb.json.id}/agent-config`;
  const current = await call(s.base, "GET", path, { as: owner });
  const input = { model: { catalog_entry_id: model.json.id }, parameters: {}, skills: [], tools: [] };
  const config = await call(s.base, "PUT", path, { as: owner, headers: { "if-match": current.headers.get("etag") ?? '"0"' }, body: input });
  expect(config.status, JSON.stringify(config.json)).toBe(201);
  const session = await call(s.base, "POST", "/api/v1/sessions", { as: owner, body: { workbench_id: wb.json.id } });
  expect(session.status).toBe(201);
  return { owner, path, input, config, sessionId: session.json.id as string };
}

it("counts fixed snapshot input on the first message and rejects before creating a run or entry", async () => {
  const { owner, sessionId } = await smallContextWorkbench();
  // The old admission formula sees 10,999 + 1,000 < 12,000 and misses the fixed system prompt entirely.
  const response = await call(s.base, "POST", `/api/v1/sessions/${sessionId}/messages`, { as: owner, body: { text: "x".repeat(10999 * 3) } });
  expect(response.status).toBe(409);
  expect(response.json.code).toBe("context_exceeded");
  expect(response.json.details.fixed_input_tokens).toBeGreaterThan(1);
  expect((await call(s.base, "GET", `/api/v1/sessions/${sessionId}/transcript`, { as: owner })).json.items).toEqual([]);
  expect((await s.pool.query("SELECT id FROM agent_runs WHERE session_id = $1", [sessionId])).rows).toEqual([]);
});

it("does not reuse a smaller snapshot's context measurement after a configuration change", async () => {
  const { owner, path, input, config, sessionId } = await smallContextWorkbench();
  const sent = await call(s.base, "POST", `/api/v1/sessions/${sessionId}/messages`, { as: owner, body: { text: "history" } });
  expect(sent.status).toBe(202);
  await s.pool.query("UPDATE agent_runs SET status = 'succeeded', ended_at = now(), usage = $2::jsonb WHERE id = $1", [sent.json.id, JSON.stringify({ last_input_tokens: 10000, context_window: 12000 })]);
  const changed = await call(s.base, "PUT", path, { as: owner, headers: { "if-match": config.headers.get("etag")! }, body: { ...input, parameters: { workbench_prompt: "p".repeat(1900) } } });
  expect(changed.status, JSON.stringify(changed.json)).toBe(201);
  const before = await s.pool.query("SELECT count(*)::int AS count FROM session_transcript_entries WHERE session_id = $1", [sessionId]);
  const response = await call(s.base, "POST", `/api/v1/sessions/${sessionId}/messages`, { as: owner, body: { text: "continue" } });
  expect(response.status).toBe(409);
  expect(response.json.code).toBe("context_exceeded");
  expect((await s.pool.query("SELECT count(*)::int AS count FROM session_transcript_entries WHERE session_id = $1", [sessionId])).rows).toEqual(before.rows);
  expect((await s.pool.query("SELECT count(*)::int AS count FROM agent_runs WHERE session_id = $1", [sessionId])).rows[0]!.count).toBe(1);
});
