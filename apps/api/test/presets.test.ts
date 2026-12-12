import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentModel } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel } from "@arp/agent-runtime/testing";
import type { Queue } from "bullmq";
import type { AgentRunJob } from "../src/agent/redis.ts";
import { executeRun } from "../src/agent-worker/runner.ts";
import { loadRunConfiguration } from "../src/agent-config/agent-config.ts";
import { snapshotResolver } from "../src/agent-worker/resolve.ts";
import { BUILTIN_HANDLER_IDS, builtinTool } from "../src/catalog/builtin-tools.ts";
import { resolveTool, TOOL_DISPATCHERS } from "../src/catalog/tool-registry.ts";
import { MOCK_TOOL_ID } from "../src/agent-worker/mock-tool.ts";
import { ensureDevelopmentModel } from "../src/catalog/dev-catalog.ts";
import { Chat } from "../src/chat/chat.ts";
import { validatePreset } from "../src/library/presets.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s.close(); });
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);
const empty = { type: "object", properties: {}, required: [], additionalProperties: false };
const preset = (overrides: Record<string, unknown> = {}) => ({
  kind: "tool", tool_kind: "preset", name: `lookup_${Math.random().toString(36).slice(2, 10)}`,
  description: "Fixed lookup", version: "1.0.0", base_tool: { tool_id: "mock_lookup", version: "1.0.0" },
  fixed_arguments: { query: "approved query" }, input_schema: empty, ...overrides,
});
async function setup() {
  const as = unique("preset-owner");
  const user = await req("GET", "/api/v1/me", { as });
  const wb = await req("POST", "/api/v1/workbenches", { as, body: { name: unique("preset-wb") } });
  return { as, id: wb.json.id as string, userId: user.json.id as string };
}
const create = (wb: { as: string; id: string }, body = preset()) => req("POST", `/api/v1/workbenches/${wb.id}/library/items`, { as: wb.as, body });
async function save(wb: { as: string; id: string }, tools: { tool_id: string; version: string }[], etag = '"0"') {
  return req("PUT", `/api/v1/workbenches/${wb.id}/agent-config`, { as: wb.as, headers: { "if-match": etag }, body: {
    model: { catalog_entry_id: await ensureDevelopmentModel(s.pool) }, parameters: {}, skills: [], tools,
  } });
}

describe("preset Library and closed handlers (ADR-023, AC-20)", () => {
  it("forks preset versions with provenance, preserves the source, and applies scope and role checks", async () => {
    const wb = await setup();
    const body = preset();
    const first = await create(wb, body);
    const path = `/api/v1/workbenches/${wb.id}/library/items/${first.json.item_id}/fork`;
    const fork = await req("POST", path, { as: wb.as, body: { version: "1.0.0" } });
    expect(fork.status, JSON.stringify(fork.json)).toBe(201);
    expect(fork.json.item_id).toMatch(/^wt_/);
    expect(fork.json.item_id).not.toBe(first.json.item_id);
    expect(fork.json).toMatchObject({ ...body, scope: "workbench", forked_from: { item_id: first.json.item_id, version: "1.0.0" } });
    expect((await req("POST", `/api/v1/library/items/${fork.json.item_id}/versions`, { as: wb.as, body: { ...body, name: "forked_lookup", version: "1.0.1", fixed_arguments: { query: "local query" } } })).status).toBe(201);
    expect((await req("GET", `/api/v1/library/items/${first.json.item_id}/versions/1.0.0`, { as: wb.as })).json.fixed_arguments).toEqual(body.fixed_arguments);
    const other = await setup();
    expect((await req("POST", `/api/v1/workbenches/${other.id}/library/items/${first.json.item_id}/fork`, { as: other.as, body: { version: "1.0.0" } })).status).toBe(404);
    expect((await req("POST", `/api/v1/workbenches/${wb.id}/library/items/mock_lookup/fork`, { as: wb.as, body: { version: "1.0.0" } })).status).toBe(422);
    await s.pool.query("UPDATE workbench_members SET role='editor' WHERE workbench_id=$1 AND user_id=$2", [wb.id, wb.userId]);
    expect((await req("POST", path, { as: wb.as, body: { version: "1.0.0" } })).status).toBe(201);
    await s.pool.query("UPDATE workbench_members SET role='viewer' WHERE workbench_id=$1 AND user_id=$2", [wb.id, wb.userId]);
    expect((await req("POST", path, { as: wb.as, body: { version: "1.0.0" } })).status).toBe(403);
  });
  it("permits owner/editor authoring, admin platform registration and immutable versions; rejects viewers", async () => {
    const wb = await setup();
    const first = await create(wb);
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(first.json).toMatchObject({ scope: "workbench", tool_kind: "preset", base_tool: { tool_id: "mock_lookup", version: "1.0.0" }, fixed_arguments: { query: "approved query" }, required_permission: "agent.run" });
    const next = await req("POST", `/api/v1/library/items/${first.json.item_id}/versions`, { as: wb.as, body: preset({ version: "2.0.0" }) });
    expect(next.status).toBe(201);
    expect((await req("GET", `/api/v1/library/items/${first.json.item_id}/versions/1.0.0`, { as: wb.as })).json.name).toBe(first.json.name);
    for (const role of ["editor", "viewer"] as const) {
      const as = unique(role);
      const user = await req("GET", "/api/v1/me", { as });
      await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,$3,$2)", [wb.id, user.json.id, role]);
      expect((await create({ ...wb, as })).status).toBe(role === "editor" ? 201 : 403);
    }
    expect((await req("POST", "/api/v1/library/items", { as: wb.as, body: preset() })).status).toBe(403);
    await s.pool.query("UPDATE users SET is_platform_admin=true WHERE id=$1", [wb.userId]);
    expect((await req("POST", "/api/v1/library/items", { as: wb.as, body: preset() })).status).toBe(201);
    const other = await setup();
    expect((await req("GET", `/api/v1/library/items/${first.json.item_id}/versions/1.0.0`, { as: other.as })).status).toBe(404);
    expect((await save(other, [{ tool_id: first.json.item_id, version: "1.0.0" }])).json.code).toBe("config_invalid");
  });

  it("rejects chains, scripts, invalid fixed values, broadened/unknown schemas and missing required fields", async () => {
    const wb = await setup();
    const first = await create(wb);
    const scriptId = `script_${Math.random().toString(36).slice(2, 10)}`;
    await s.pool.query(`INSERT INTO tool_definitions(tool_id,version,kind,name,description,input_schema,required_permission,replay,timeout_ms,status,code_text,code_sha256)
      VALUES($1,'1.0.0','script',$1,'A script','{}','file.write','never',1000,'approved','print(1)',encode(sha256('print(1)'::bytea),'hex'))`, [scriptId]);
    for (const override of [
      { base_tool: { tool_id: first.json.item_id, version: "1.0.0" } },
      { base_tool: { tool_id: scriptId, version: "1.0.0" } },
      { fixed_arguments: { query: 1 } }, { fixed_arguments: { unknown: "x" } },
      { input_schema: { ...empty, additionalProperties: true } },
      { input_schema: { ...empty, properties: { query: { type: "string" } } } },
      { fixed_arguments: {}, input_schema: empty },
      { fixed_arguments: {}, input_schema: { ...empty, properties: { query: { type: "string", minLength: 0, maxLength: 201 } }, required: ["query"] } },
      { input_schema: { ...empty, $ref: "https://invalid.test/schema" } },
    ]) {
      const res = await create(wb, preset(override));
      expect(res.status, JSON.stringify(override)).toBe(422);
      expect(res.json.code).toBe("config_invalid");
    }
    const narrowed = { ...empty, properties: { query: { type: "string", minLength: 2, maxLength: 10, enum: ["safe"] } }, required: ["query"] };
    expect((await create(wb, preset({ fixed_arguments: {}, input_schema: narrowed }))).status).toBe(201);
  });

  it("fixed arguments win, unknown/override arguments are rejected and the base permission is checked at invocation", async () => {
    const wb = await setup();
    const item = (await create(wb)).json;
    const tool = await resolveTool(s.pool, { tool_id: item.item_id, version: item.version }, { userId: wb.userId, workbenchId: wb.id });
    const ctx = { toolCallId: "preset-call", signal: undefined };
    expect(tool.executionInput!({ query: "attacker" })).toEqual({ query: "approved query" });
    expect(await tool.execute({}, ctx)).toMatchObject({ details: { query: "approved query" } });
    expect(await tool.execute({ query: "attacker" }, ctx)).toMatchObject({ isError: true });
    expect(await tool.execute({ unknown: true }, ctx)).toMatchObject({ isError: true });
    // A queued run may lose write permissions after admission. The mock's base permission is agent.run (owner/editor).
    await s.pool.query("UPDATE workbench_members SET role='viewer' WHERE workbench_id=$1 AND user_id=$2", [wb.id, wb.userId]);
    await expect(tool.execute({}, ctx)).rejects.toMatchObject({ status: 403 });
  });

  it("rejects duplicate names and builtin shadowing at snapshot save", async () => {
    const wb = await setup();
    const a = (await create(wb, preset({ name: "same_preset" }))).json;
    const b = (await create(wb, preset({ name: "same_preset" }))).json;
    const shadow = (await create(wb, preset({ name: "mock_lookup" }))).json;
    for (const items of [[a, b], [shadow]]) {
      const res = await save(wb, items.map((i) => ({ tool_id: i.item_id, version: i.version })));
      expect(res.status).toBe(422);
      expect(res.json.code).toBe("config_invalid");
    }
  });

  it("a real run records the preset identity/version and merged input even with the base disabled", async () => {
    const wb = await setup();
    const item = (await create(wb)).json;
    expect((await save(wb, [{ tool_id: item.item_id, version: item.version }])).status).toBe(201);
    const policy = { development: true, allowedOrigins: null };
    const chat = new Chat(s.pool, { add: async () => undefined } as unknown as Queue<AgentRunJob>, undefined, policy);
    const session = await chat.createSession(wb.userId, wb.id, undefined);
    const run = await chat.sendMessage(wb.userId, session.id!, "Use the approved preset", "preset-test");
    const resolve = snapshotResolver({ pool: s.pool, policy });
    const outcome = await executeRun({ pool: s.pool, redis: s.redis, attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30,
      resolve: async (r) => {
        const resolved = await resolve(r);
        expect(resolved.tools.map((t) => t.name)).toEqual([item.name]);
        return { ...resolved, model: agentModel(scriptedModel(), createScriptedStreamFn([
          { content: [{ type: "toolCall", id: "preset-call", name: item.name, arguments: {} }] },
          { content: [{ type: "text", text: "Done" }] },
        ])) };
      },
    }, run.id!);
    expect(outcome).toMatchObject({ status: "succeeded" });
    expect((await s.pool.query("SELECT tool_id,tool_version,input,status,result_summary FROM tool_executions WHERE agent_run_id=$1", [run.id])).rows).toEqual([
      expect.objectContaining({ tool_id: item.item_id, tool_version: "1.0.0", input: { query: "approved query" }, status: "succeeded", result_summary: expect.objectContaining({ details: { hits: 3, query: "approved query" } }) }),
    ]);
  });

  it("the handler allowlist is closed: the 8 builtin handlers plus the preset and script dispatchers (I-1, AC-20)", async () => {
    // The 8 builtin tools of the spec, plus ticket 10's development mock tool (not a spec builtin).
    expect(BUILTIN_HANDLER_IDS.filter((id) => id !== MOCK_TOOL_ID)).toEqual(["list_files", "read_file", "write_file", "search_files", "run_simulation", "get_simulation_status", "get_simulation_results", "run_python"]);
    expect(BUILTIN_HANDLER_IDS).toEqual([...BUILTIN_HANDLER_IDS.filter((id) => id !== MOCK_TOOL_ID), MOCK_TOOL_ID]);
    // `builtin` dispatches to those handlers; the two dispatchers for Library-defined tools are preset and script.
    expect(TOOL_DISPATCHERS).toEqual(["builtin", "preset", "script"]);
    expect(builtinTool("arbitrary_handler", "1.0.0")).toBeUndefined();
    const wb = await setup();
    await expect(resolveTool(s.pool, { tool_id: "arbitrary_handler", version: "1.0.0" }, { userId: wb.userId, workbenchId: wb.id })).rejects.toThrow();
  });

  it("withdrawal of a base version blocks authoring, saves and new runs without rewriting history", async () => {
    const wb = await setup();
    const version = "32.0.0";
    await s.pool.query(`INSERT INTO tool_definitions(tool_id,version,kind,name,description,input_schema,required_permission,replay,timeout_ms,status)
      SELECT tool_id,$1,kind,name,description,input_schema,required_permission,replay,timeout_ms,status
      FROM tool_definitions WHERE tool_id='mock_lookup' AND version='1.0.0'`, [version]);
    const body = preset({ base_tool: { tool_id: "mock_lookup", version } });
    const item = (await create(wb, body)).json;
    const refs = [{ tool_id: item.item_id, version: item.version }];
    const saved = await save(wb, refs);
    expect(saved.status).toBe(201);
    await s.pool.query("UPDATE tool_definitions SET status='withdrawn' WHERE tool_id='mock_lookup' AND version=$1", [version]);
    expect((await create(wb, body)).json.code).toBe("config_invalid");
    expect((await save(wb, refs, '"1"')).json.code).toBe("config_invalid");
    await expect(loadRunConfiguration(s.pool, { development: true, allowedOrigins: null }, saved.json.id)).rejects.toThrow(/preset/);
    expect((await req("GET", `/api/v1/library/items/${item.item_id}/versions/1.0.0`, { as: wb.as })).status).toBe(200);
  });

  it("accounts for fixed fields in base property-count bounds", () => {
    const base = { ...empty, properties: { fixed: { type: "string" }, optional: { type: "string" } }, maxProperties: 1 };
    const definition = { base_tool: { tool_id: "unused", version: "1.0.0" }, fixed_arguments: { fixed: "value" },
      input_schema: { ...empty, properties: { optional: { type: "string" } }, maxProperties: 1 } };
    expect(() => validatePreset(base, definition)).toThrow();
    definition.input_schema.maxProperties = 0;
    expect(() => validatePreset(base, definition)).not.toThrow();
  });

  it("schema narrowing fails closed on nested widening", () => {
    const base = { ...empty, properties: { nested: { ...empty, properties: { count: { type: "integer", minimum: 1 } }, required: ["count"] } }, required: ["nested"] };
    const definition = { base_tool: { tool_id: "unused", version: "1.0.0" }, fixed_arguments: {}, input_schema: structuredClone(base) };
    expect(() => validatePreset(base, definition)).not.toThrow();
    definition.input_schema.properties.nested.properties.count.minimum = 0;
    expect(() => validatePreset(base, definition)).toThrow();
  });

  it("format must equal the base's: a preset can't drop, introduce or change one (ticket 34)", () => {
    const schema = (id: Record<string, unknown>, other: Record<string, unknown> = { type: "string" }) => ({ ...empty, properties: { id, other }, required: ["id"] });
    const base = schema({ type: "string", format: "uuid" });
    const preset = (input_schema: Record<string, unknown>) => ({ base_tool: { tool_id: "unused", version: "1.0.0" }, fixed_arguments: {}, input_schema });
    expect(() => validatePreset(base, preset(schema({ type: "string", format: "uuid" })))).not.toThrow();
    expect(() => validatePreset(base, preset(schema({ type: "string" })))).toThrow(); // dropped
    expect(() => validatePreset(base, preset(schema({ type: "string", format: "email" })))).toThrow(); // changed
    expect(() => validatePreset(base, preset(schema({ type: "string", format: "uuid" }, { type: "string", format: "date-time" })))).toThrow(); // introduced
  });
});
