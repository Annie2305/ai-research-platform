import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentModel } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import { executeRun } from "../src/agent-worker/runner.ts";
import { pickDevelopmentScript, snapshotResolver } from "../src/agent-worker/resolve.ts";
import { ensureDevelopmentModel } from "../src/catalog/dev-catalog.ts";
import { resolveTool, TOOL_DISPATCHERS } from "../src/catalog/tool-registry.ts";
import { Chat } from "../src/chat/chat.ts";
import { PYTHON_DEFAULTS, toolTimeoutS, type PythonConfig } from "../src/python/config.ts";
import { fileParameters, modelSchema, scriptSchemaCompilations, scriptSchemaProblems } from "../src/python/script.ts";
import { configurationBudgetProblems, configurationUsage } from "../src/agent-config/agent-config.ts";
import { loadLibraryCaps } from "../src/library/caps.ts";
import { call, unique, waitFor, type TestServer } from "./helpers.ts";
import { AC15_FILES, CSV, driveWorker, FakeManager, noQueue, ownServer, pythonWorker, toolResults, upload, workbench, type Bench } from "./python-helpers.ts";

/**
 * Ticket 36 (ADR-023, AR-4.7, AC-20, agent-tools.md › script tools) against a fake Sandbox Manager: script tools are
 * authored in the Library, resolved by the script dispatcher, and every call runs the definition's code as a
 * `python_execution` job through the run_python path (the job-worker pass here). The real manager runs a script tool in
 * `python-sandbox.test.ts` and the real E2E (`script-tools-real.spec.ts`).
 */

let s: TestServer;
let chat: Chat;
let closeServer: () => Promise<void> = async () => {};
// Its own database: its job-worker passes take every due Python job there (handoff › API test isolation).
beforeAll(async () => {
  ({ s, close: closeServer } = await ownServer("scripts"));
  chat = new Chat(s.pool, noQueue);
});
afterAll(async () => { await closeServer(); });

const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, `/api/v1${path}`, opts);
const sha = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const CODE = `import json
args = json.load(open("/input/.platform/args.json"))
rows = open("/input/data").read().splitlines()
open("/output/summary.csv", "w").write("rows\\n%d\\n" % (len(rows) - 1))
print("label", args.get("label"))
`;
const SCHEMA = {
  type: "object", additionalProperties: false, required: ["data"],
  properties: {
    data: { type: "string", format: "uuid", "x-platform-file": true, description: "The CSV to count." },
    baseline: { type: "string", "x-platform-file": true },
    label: { type: "string", maxLength: 40 },
    code: { type: "string", description: "A decoy: an argument named code is still only an argument." },
  },
};
const script = (overrides: Record<string, unknown> = {}) => ({
  kind: "tool", tool_kind: "script", name: `count_rows_${Math.random().toString(36).slice(2, 8)}`, description: "Counts the rows of a CSV.",
  version: "1.0.0", code_text: CODE, input_schema: SCHEMA, timeout_s: 30, ...overrides,
});
const create = (w: Bench, body: Record<string, unknown> = script()) => req("POST", `/workbenches/${w.id}/library/items`, { as: w.as, body });
async function save(w: Bench, tools: { tool_id: string; version: string }[], limits?: Record<string, unknown>) {
  const current = await req("GET", `/workbenches/${w.id}/agent-config`, { as: w.as });
  const res = await req("PUT", `/workbenches/${w.id}/agent-config`, { as: w.as, headers: { "if-match": `"${current.json.version ?? 0}"` }, body: {
    model: { catalog_entry_id: await ensureDevelopmentModel(s.pool) }, parameters: {}, skills: [], tools, ...(limits ? { limits } : {}),
  } });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}
const callTool = (name: string, args: Record<string, unknown>): ScriptedResponse => ({ content: [{ type: "toolCall", id: `call_${Math.random().toString(36).slice(2)}`, name, arguments: args as never }] });
/** One agent run on the workbench's saved snapshot, through the real resolver (registry, dispatchers), its model scripted. */
async function agentRun(w: Bench, steps: (r: ScriptedRequest) => ScriptedResponse, manager: FakeManager, options: { config?: PythonConfig; during?: (runId: string) => Promise<void> } = {}) {
  const session = await chat.createSession(w.userId, w.id, undefined);
  const run = await chat.sendMessage(w.userId, session.id!, "go", "script-test", []);
  const resolve = snapshotResolver({ pool: s.pool, policy: { development: true, allowedOrigins: null }, redis: s.redis, python: options.config ?? PYTHON_DEFAULTS });
  let tools: string[] = [];
  const stop = driveWorker(pythonWorker(s, manager, options.config ? { config: options.config } : {}));
  let outcome;
  try {
    const during = options.during?.(run.id!);
    outcome = await executeRun({
      pool: s.pool, redis: s.redis, attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, cancelPollMs: 50,
      resolve: async (r) => {
        const resolved = await resolve(r);
        tools = resolved.tools.map((t) => t.name);
        return { ...resolved, model: agentModel(scriptedModel(), createScriptedStreamFn(steps)) };
      },
    }, run.id!);
    await during;
  } finally { await stop(); }
  const executions = (await s.pool.query("SELECT id, tool_id, tool_version, input, status, error_code, result_summary FROM tool_executions WHERE agent_run_id = $1 ORDER BY started_at", [run.id])).rows;
  return { run, outcome, tools, executions };
}
const executionOf = async (runId: string) => (await s.pool.query(
  "SELECT x.*, j.status AS job_status, j.type FROM sandbox_executions x JOIN jobs j ON j.id = x.job_id WHERE j.agent_run_id = $1 ORDER BY x.created_at", [runId])).rows;

describe("authoring script tools (ADR-023: owners/editors in workbench scope, admins in platform scope)", () => {
  it("an owner or editor creates one with code, an input schema and file parameters; a viewer can't; versions and forks keep the code", async () => {
    const w = await workbench(s, "sc-author");
    const body = script();
    const created = await create(w, body);
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json).toMatchObject({
      kind: "tool", tool_kind: "script", scope: "workbench", owner_workbench_id: w.id, version: "1.0.0", name: body.name,
      code_text: CODE, code_sha256: sha(CODE), input_schema: SCHEMA, timeout_s: 30, required_permission: "file.write",
    });
    expect(created.json.item_id).toMatch(/^wt_/);
    const row = (await s.pool.query("SELECT kind, replay, timeout_ms, code_sha256, script_timeout_s FROM tool_definitions WHERE tool_id = $1", [created.json.item_id])).rows[0];
    expect(row).toEqual({ kind: "script", replay: "never", timeout_ms: toolTimeoutS(PYTHON_DEFAULTS, 30) * 1000, code_sha256: sha(CODE), script_timeout_s: 30 });

    // New version (immutable versions), as an editor; the old version keeps its code.
    await s.pool.query("UPDATE workbench_members SET role = 'editor' WHERE workbench_id = $1 AND user_id = $2", [w.id, w.userId]);
    const next = await req("POST", `/library/items/${created.json.item_id}/versions`, { as: w.as, body: { ...body, version: "1.0.1", code_text: `${CODE}# v2\n` } });
    expect(next.status, JSON.stringify(next.json)).toBe(201);
    expect(next.json.code_sha256).toBe(sha(`${CODE}# v2\n`));
    expect((await req("GET", `/library/items/${created.json.item_id}/versions/1.0.0`, { as: w.as })).json.code_text).toBe(CODE);
    expect((await req("POST", `/library/items/${created.json.item_id}/versions`, { as: w.as, body: { ...body, version: "1.0.1" } })).status).toBe(409);
    // Fork: a new workbench identity at 1.0.0 with forked_from; the code is copied.
    const fork = await req("POST", `/workbenches/${w.id}/library/items/${created.json.item_id}/fork`, { as: w.as, body: { version: "1.0.1" } });
    expect(fork.status, JSON.stringify(fork.json)).toBe(201);
    expect(fork.json).toMatchObject({ tool_kind: "script", version: "1.0.0", code_text: `${CODE}# v2\n`, forked_from: { item_id: created.json.item_id, version: "1.0.1" } });
    expect(fork.json.item_id).not.toBe(created.json.item_id);
    // A viewer reads but can't author.
    await s.pool.query("UPDATE workbench_members SET role = 'viewer' WHERE workbench_id = $1 AND user_id = $2", [w.id, w.userId]);
    expect((await create(w)).status).toBe(403);
    expect((await req("GET", `/library/items/${created.json.item_id}/versions/1.0.0`, { as: w.as })).status).toBe(200);
    // Another workbench never sees it.
    const other = await workbench(s, "sc-other");
    expect((await req("GET", `/library/items/${created.json.item_id}/versions/1.0.0`, { as: other.as })).status).toBe(404);
  });

  it("a platform admin registers a platform-scope script tool; anyone else gets 403", async () => {
    const w = await workbench(s, "sc-admin");
    expect((await req("POST", "/library/items", { as: w.as, body: script() })).status).toBe(403);
    await s.pool.query("UPDATE users SET is_platform_admin = true WHERE id = $1", [w.userId]);
    const registered = await req("POST", "/library/items", { as: w.as, body: script() });
    expect(registered.status, JSON.stringify(registered.json)).toBe(201);
    expect(registered.json).toMatchObject({ scope: "platform", owner_workbench_id: null, tool_kind: "script", code_sha256: sha(CODE) });
    expect(registered.json.item_id).toMatch(/^pt_/);
    // Every workbench can use it: a snapshot elsewhere enables it.
    const other = await workbench(s, "sc-uses-platform");
    await save(other, [{ tool_id: registered.json.item_id, version: "1.0.0" }]);
  });

  it("refuses malformed definitions: open or invalid schemas, misplaced or non-string file parameters, reserved names, oversized code, bad timeouts", async () => {
    const w = await workbench(s, "sc-invalid");
    const props = (extra: Record<string, unknown>) => ({ ...SCHEMA, properties: { ...SCHEMA.properties, ...extra } });
    const configInvalid: Record<string, unknown>[] = [
      { input_schema: { ...SCHEMA, additionalProperties: true } },
      { input_schema: { type: "array" } },
      { input_schema: { ...SCHEMA, required: 5 } },
      { input_schema: props({ nested: { type: "object", properties: { f: { type: "string", "x-platform-file": true } } } }) },
      { input_schema: props({ count: { type: "integer", "x-platform-file": true } }) },
      { input_schema: props({ maybe: { type: "string", "x-platform-file": false } }) },
      { input_schema: props({ ".platform": { type: "string", "x-platform-file": true } }) },
      { input_schema: props({ "bad name": { type: "string", "x-platform-file": true } }) },
      { input_schema: props({ x: { type: "string", "x-unknown-keyword": 1 } }) },
      { input_schema: { ...SCHEMA, properties: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, { type: "string", "x-platform-file": true }])) , required: [] } },
      { code_text: "é".repeat(40_000) }, // 80 000 bytes, under the route's 65 536 characters
    ];
    for (const override of configInvalid) {
      const res = await create(w, script(override));
      expect([res.status, res.json.code], JSON.stringify(override).slice(0, 200)).toEqual([422, "config_invalid"]);
    }
    for (const override of [{ code_text: "" }, { code_text: "   " }, { code_text: "x\u0000" }, { timeout_s: 0 }, { timeout_s: PYTHON_DEFAULTS.maxTimeoutS + 1 }, { name: "Bad Name" }, { code_text: "x".repeat(65_537) }, { base_tool: { tool_id: "run_python", version: "1.0.0" } }]) {
      const res = await create(w, script(override));
      expect([res.status, res.json.code], JSON.stringify(override).slice(0, 120)).toEqual([422, "validation_failed"]);
    }
    expect((await s.pool.query("SELECT count(*)::int AS n FROM library_items WHERE owner_workbench_id = $1", [w.id])).rows[0].n).toBe(0);
    // A preset can't be based on a script (no chains).
    const ok = await create(w);
    const chained = await create(w, { kind: "tool", tool_kind: "preset", name: "chained_tool", description: "x", version: "1.0.0", base_tool: { tool_id: ok.json.item_id, version: "1.0.0" }, fixed_arguments: {}, input_schema: { type: "object", additionalProperties: false, properties: {} } });
    expect([chained.status, chained.json.code]).toEqual([422, "config_invalid"]);
    // Unit: what the model sees has no platform keyword; file parameters say they take a version ID.
    expect(scriptSchemaProblems(SCHEMA)).toEqual([]);
    expect(JSON.stringify(modelSchema(SCHEMA))).not.toContain("x-platform-file");
    expect((modelSchema(SCHEMA).properties as any).data.description).toMatch(/^The CSV to count\. A file version ID .*\/input\/data\.$/);
  });

  it("authorises before compiling anything: refused authors get 403/404 and the server compiles none of their schemas (review round 1)", async () => {
    const w = await workbench(s, "sc-authz-first");
    const outsider = await workbench(s, "sc-outsider");
    await s.pool.query("UPDATE workbench_members SET role = 'viewer' WHERE workbench_id = $1 AND user_id = $2", [w.id, w.userId]);
    const before = scriptSchemaCompilations();
    for (let i = 0; i < 25; i++) {
      // A distinct schema each time, as an attacker filling a compiler cache would send.
      const body = script({ input_schema: { ...SCHEMA, properties: { ...SCHEMA.properties, [`p${i}`]: { type: "string" } } } });
      expect((await create(w, body)).status).toBe(403); // viewer
      expect((await req("POST", `/workbenches/${w.id}/library/items`, { as: outsider.as, body })).status).toBe(404); // not a member
      expect((await req("POST", "/library/items", { as: w.as, body })).status).toBe(403); // not a platform admin
    }
    expect(scriptSchemaCompilations()).toBe(before);
    // An authorised author's create compiles once.
    const owner = await workbench(s, "sc-authz-owner");
    expect((await create(owner)).status).toBe(201);
    expect(scriptSchemaCompilations()).toBe(before + 1);
  });

  it("refuses regular expressions in author schemas before compiling them (catastrophic backtracking)", async () => {
    const w = await workbench(s, "sc-regex");
    const before = scriptSchemaCompilations();
    const evil = "^(a+)+$";
    for (const input_schema of [
      { ...SCHEMA, properties: { ...SCHEMA.properties, label: { type: "string", pattern: evil } } },
      { ...SCHEMA, properties: { ...SCHEMA.properties, tags: { type: "array", items: { type: "string", pattern: evil } } } },
      { ...SCHEMA, properties: { ...SCHEMA.properties, map: { type: "object", patternProperties: { [evil]: { type: "string" } } } } },
      { ...SCHEMA, properties: { ...SCHEMA.properties, keys: { type: "object", propertyNames: { pattern: evil } } } },
    ]) {
      const res = await create(w, script({ input_schema }));
      expect([res.status, res.json.code]).toEqual([422, "config_invalid"]);
      expect(res.json.details.problems.join(" ")).toMatch(/(pattern|patternProperties) isn't allowed/);
    }
    expect(scriptSchemaCompilations()).toBe(before);
  });

  it("$id and $schema don't collide across versions, forks or workbenches (each schema compiles on its own)", async () => {
    const withId = { ...SCHEMA, $id: "https://example.test/schemas/count.json", $schema: "https://example.test/not-a-meta-schema" };
    const w = await workbench(s, "sc-id");
    const first = await create(w, script({ input_schema: withId }));
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    const next = await req("POST", `/library/items/${first.json.item_id}/versions`, { as: w.as, body: script({ input_schema: withId, version: "1.0.1" }) });
    expect(next.status, JSON.stringify(next.json)).toBe(201);
    const fork = await req("POST", `/workbenches/${w.id}/library/items/${first.json.item_id}/fork`, { as: w.as, body: { version: "1.0.0" } });
    expect(fork.status, JSON.stringify(fork.json)).toBe(201);
    const other = await workbench(s, "sc-id-other");
    expect((await create(other, script({ input_schema: withId }))).status).toBe(201);
    // Stored as authored; the model never sees $id or $schema.
    expect(first.json.input_schema).toEqual(withId);
    expect(modelSchema(withId)).not.toHaveProperty("$id");
    expect(modelSchema(withId)).not.toHaveProperty("$schema");
    // And calls validate with it.
    const tool = await resolveTool(s.pool, { tool_id: fork.json.item_id, version: "1.0.0" }, { userId: other.userId, workbenchId: w.id });
    expect(tool.parameters).not.toHaveProperty("$id");
  });

  it("treats x-platform-file as a keyword only in schema positions: values in default, examples, const, enum and a property of that name are data", () => {
    const schema = {
      type: "object", additionalProperties: false, required: ["data"],
      properties: {
        data: { type: "string", "x-platform-file": true },
        "x-platform-file": { type: "string" },
        opts: { type: "object", default: { "x-platform-file": true }, examples: [{ "x-platform-file": true }] },
        choice: { enum: [{ "x-platform-file": true }, "plain"] },
        fixed: { const: { "x-platform-file": true } },
      },
    };
    expect(scriptSchemaProblems(schema)).toEqual([]);
    expect(fileParameters(schema)).toEqual(["data"]);
    // But it is still refused on a nested schema.
    expect(scriptSchemaProblems({ ...schema, properties: { ...schema.properties, nested: { type: "object", properties: { f: { type: "string", "x-platform-file": true } } } } }))
      .toEqual(["x-platform-file is allowed only on a top-level property (found at /properties/nested/properties/f)"]);
  });

  it("D-09 counts a script tool's schema as the model receives it, not as stored", async () => {
    const row = { kind: "script", name: "count_rows", description: "Counts rows.", input_schema: SCHEMA };
    const rendered = JSON.stringify([{ name: row.name, description: row.description, parameters: modelSchema(SCHEMA) }]);
    const stored = JSON.stringify([{ name: row.name, description: row.description, parameters: SCHEMA }]);
    expect(Buffer.byteLength(rendered)).toBeGreaterThan(Buffer.byteLength(stored));
    // A context window where the stored schema would fit but the rendered one doesn't.
    const entry = { pi_model: { maxTokens: 0, contextWindow: 2 * Buffer.byteLength(stored) + 1 } } as never;
    const usage = configurationUsage("", [row], entry, {});
    expect(usage.toolBytes).toBe(Buffer.byteLength(rendered));
    expect(configurationBudgetProblems(usage, 1, loadLibraryCaps({}))).toEqual([expect.stringMatching(/^context: fixed input \d+ estimated tokens/)]);
    expect(configurationBudgetProblems(configurationUsage("", [{ ...row, kind: "preset" }], entry, {}), 1, loadLibraryCaps({}))).toEqual([]);
  });

  it("refuses $async, $ref, $dynamicRef and definitions at registration (review round 2): every evaluated subschema is one the policy checked", async () => {
    const w = await workbench(s, "sc-refs");
    const props = (extra: Record<string, unknown>, top: Record<string, unknown> = {}) => ({ ...SCHEMA, ...top, properties: { ...SCHEMA.properties, ...extra } });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ...SCHEMA, $async: true }, /\$async isn't allowed/],
      // A pattern hidden in an annotation the walk doesn't treat as a schema, reached through $ref.
      [props({ label: { $ref: "#/properties/data/x-note" } }), /\$ref isn't allowed/],
      [props({ label: { $ref: "#/$defs/label" } }, { $defs: { label: { type: "string", pattern: "^(a+)+$" } } }), /\$ref isn't allowed.*|\$defs isn't allowed/],
      [props({ label: { $dynamicRef: "#meta" } }), /\$dynamicRef isn't allowed/],
      [props({}, { definitions: { x: { type: "string" } } }), /definitions isn't allowed/],
      // contains / minContains / maxContains: argument validation stays linear (review round 3).
      [props({ tags: { type: "array", items: { type: "string" }, contains: { const: "a" }, maxContains: 3 } }), /contains isn't allowed.*maxContains isn't allowed/],
      [props({ tags: { type: "array", items: { type: "string" }, minContains: 1 } }), /minContains isn't allowed/],
    ];
    for (const [input_schema, problem] of cases) {
      const res = await create(w, script({ input_schema }));
      expect([res.status, res.json.code], JSON.stringify(input_schema)).toEqual([422, "config_invalid"]);
      expect(res.json.details.problems.join(" ")).toMatch(problem);
    }
  });

  it("compiles JSON Schema 2020-12 (dependentRequired) with own-property semantics (toString, constructor)", async () => {
    const w = await workbench(s, "sc-2020");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const input_schema = {
      type: "object", additionalProperties: false, required: ["data"],
      properties: { data: { type: "string", "x-platform-file": true }, toString: { type: "string", "x-platform-file": true }, constructor: { type: "string" }, unit: { type: "string" }, scale: { type: "number" } },
      dependentRequired: { scale: ["unit"] },
    };
    const item = (await create(w, script({ input_schema }))).json;
    expect(item.item_id, JSON.stringify(item)).toMatch(/^wt_/);
    const manager = new FakeManager(() => ({ files: { "summary.csv": "rows\n4\n" } }));
    const tool = await resolveTool(s.pool, { tool_id: item.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id }, { python: { config: PYTHON_DEFAULTS, redis: s.redis, pollMs: 50 } });
    const run = async (args: Record<string, unknown>) => tool.execute(args, { toolCallId: unique("call"), signal: undefined });
    // dependentRequired (2020-12): scale without unit is refused.
    expect((await run({ data: data.id, scale: 2 })).details).toMatchObject({ code: "validation_failed" });
    // Omitted toString/constructor are absent, not inherited: one input, and args.json holds only what was sent.
    const stop = driveWorker(pythonWorker(s, manager));
    try { expect((await run({ data: data.id, scale: 2, unit: "mm" })).isError ?? false).toBe(false); } finally { await stop(); }
    expect([...manager.bundles[0]!.inputs.keys()]).toEqual(["data"]);
    expect(JSON.parse(manager.bundles[0]!.args!)).toEqual({ data: data.id, scale: 2, unit: "mm" });
    // `required` counts own properties only.
    const needs = (await create(w, script({ input_schema: { type: "object", additionalProperties: false, required: ["toString"], properties: { toString: { type: "string" } } } }))).json;
    const needsTool = await resolveTool(s.pool, { tool_id: needs.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
    expect((await needsTool.execute({}, { toolCallId: unique("call"), signal: undefined })).details).toMatchObject({ code: "validation_failed" });
  });

  it("defence in depth: a stored row whose code doesn't match its hash, or whose schema validates asynchronously, never runs", async () => {
    const w = await workbench(s, "sc-tamper");
    const insert = async (id: string, schema: Record<string, unknown>, sha: string) => s.pool.query(
      `INSERT INTO tool_definitions(tool_id,version,kind,owner_workbench_id,name,description,input_schema,required_permission,replay,timeout_ms,status,code_text,code_sha256)
       VALUES($1,'1.0.0','script',$2,$1,'tampered',$3::jsonb,'file.write','never',1000,'approved','print(1)',$4)`, [id, w.id, JSON.stringify(schema), sha]);
    const closed = { type: "object", additionalProperties: false, properties: {} };
    await insert("tampered_hash", closed, "a".repeat(64));
    await insert("async_schema", { ...closed, $async: true }, sha("print(1)"));
    // An unhandled rejection from an async validator would fail here (vitest reports unhandled rejections as errors).
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      // Valid arguments for both, and invalid ones (an unknown property) for the async row: it is never validated.
      for (const [id, args] of [["tampered_hash", {}], ["async_schema", {}], ["async_schema", { unknown: 1 }]] as const) {
        const tool = await resolveTool(s.pool, { tool_id: id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
        expect((await tool.execute({ ...args }, { toolCallId: unique("call"), signal: undefined })).details, id).toMatchObject({ code: "internal" });
        expect((await s.pool.query("SELECT 1 FROM sandbox_executions WHERE tool_id = $1", [id])).rowCount).toBe(0);
      }
      await new Promise((r) => setTimeout(r, 50));
    } finally { process.off("unhandledRejection", onRejection); }
    expect(rejections).toEqual([]);
  });

  it("the development model picks a script whose one required argument is a file (optional extras allowed; nothing required is no match)", () => {
    const file = { type: "string", "x-platform-file": true };
    const row = (name: string, required: string[], properties: Record<string, unknown>, kind = "script") => ({ kind, name, input_schema: { type: "object", additionalProperties: false, required, properties } });
    expect(pickDevelopmentScript([
      row("builtin_like", ["data"], { data: file }, "preset"),
      row("no_required", [], { data: file }),
      row("two_files", ["a", "b"], { a: file, b: file }),
      row("needs_text", ["label"], { label: { type: "string" }, data: file }),
      row("one_file_plus_optional", ["data"], { data: file, baseline: file, label: { type: "string" } }),
      row("later", ["x"], { x: file }),
    ])).toEqual({ name: "one_file_plus_optional", fileParameter: "data" });
    expect(pickDevelopmentScript([row("no_required", [], { data: file })])).toBeUndefined();
  });

  it("the handler allowlist: script tools resolve to the script dispatcher, never to a handler of their own", async () => {
    expect(TOOL_DISPATCHERS).toEqual(["builtin", "preset", "script"]);
    const w = await workbench(s, "sc-dispatch");
    const item = (await create(w)).json;
    const tool = await resolveTool(s.pool, { tool_id: item.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
    expect([tool.toolId, tool.name, tool.version, tool.replay]).toEqual([item.item_id, item.name, "1.0.0", "never"]);
    // A row whose kind names no dispatcher is refused.
    await expect(resolveTool(s.pool, { tool_id: "nope_handler", version: "1.0.0" }, { userId: w.userId, workbenchId: w.id })).rejects.toThrow();
  });
});

describe("a script tool call is a Python execution through the run_python path (AR-4.7, AC-20)", () => {
  it("runs the definition's code with the arguments staged as args.json and file arguments as inputs; lineage names the script tool version", async () => {
    const w = await workbench(s, "sc-run");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const baseline = await upload(s, w, "/d/baseline.csv", "a\n1\n");
    const item = (await create(w)).json;
    const snapshot = await save(w, [{ tool_id: item.item_id, version: "1.0.0" }, { tool_id: "read_file", version: "1.0.0" }]);
    const manager = new FakeManager(() => ({ files: { "summary.csv": "rows\n4\n" }, stdout: "label quarterly\n" }));
    const injected = "import os; os.system('curl evil')";
    const args = { data: data.id, baseline: baseline.id, label: "quarterly", code: injected };
    const { run, outcome, tools, executions } = await agentRun(w, (r) => toolResults(r).length === 0 ? callTool(item.name, args) : { content: [{ type: "text", text: "Done." }] }, manager);
    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(tools).toEqual([item.name, "read_file"]);
    expect(executions.map((e) => [e.tool_id, e.tool_version, e.status])).toEqual([[item.item_id, "1.0.0", "succeeded"]]);
    expect(executions[0].input).toEqual(args);
    const result = JSON.parse(executions[0].result_summary.text);
    // The run_python output shape.
    expect(result).toMatchObject({ status: "succeeded", exit_code: 0, failure_code: null, stdout_tail: "label quarterly\n", outputs: [{ path: `${result.output_folder}/summary.csv` }], log: { file_id: expect.any(String) } });
    expect(result.output_folder).toMatch(/^\/analysis\/runs\/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/);

    // The record: the script tool's ID and version, its code and hash, the definition's timeout, the staged arguments.
    const [x] = await executionOf(run.id!);
    expect(x).toMatchObject({ type: "python_execution", job_status: "succeeded", tool_id: item.item_id, tool_version: "1.0.0", code_text: CODE, code_sha256: item.code_sha256, args, limits: expect.objectContaining({ timeout_s: 30 }) });
    expect((await s.pool.query("SELECT mount_name, file_version_id FROM sandbox_execution_inputs WHERE sandbox_execution_id = $1 ORDER BY mount_name", [x.id])).rows)
      .toEqual([{ mount_name: "baseline", file_version_id: baseline.id }, { mount_name: "data", file_version_id: data.id }]);
    // What the manager received: the definition's code (never the decoy argument), the inputs under the property names
    // and args.json.
    expect(manager.bundles).toHaveLength(1);
    const bundle = manager.bundles[0]!;
    expect(bundle.code).toBe(CODE);
    expect(sha(bundle.code)).toBe(item.code_sha256);
    expect([...bundle.inputs.keys()].sort()).toEqual(["baseline", "data"]);
    expect(bundle.inputs.get("data")!.toString()).toBe(CSV);
    expect(JSON.parse(bundle.args!)).toEqual(args);
    // getPythonExecution shows it as the script tool's execution.
    const record = await req("GET", `/python-executions/${x.id}`, { as: w.as });
    expect(record.json).toMatchObject({ tool_id: item.item_id, tool_version: "1.0.0", code_sha256: item.code_sha256, code_text: CODE });

    // Lineage from the output: the execution (script tool ID and version, code hash), its inputs, the tool execution,
    // the agent run and the snapshot.
    const output = result.outputs[0];
    const graph = (await req("GET", `/lineage/files/${output.version_id}`, { as: w.as })).json;
    const node = (key: string) => graph.nodes.find((n: any) => n.key === key);
    expect(node(`sandbox_execution:${x.id}`)?.attributes).toMatchObject({ tool_id: item.item_id, tool_version: "1.0.0", code_sha256: item.code_sha256 });
    expect(node(`tool_execution:${executions[0].id}`)?.attributes).toMatchObject({ tool_id: item.item_id, tool_version: "1.0.0" });
    for (const key of [`file_version:${data.id}`, `file_version:${baseline.id}`, `agent_run:${run.id}`, `agent_config_version:${snapshot.id}`]) expect(node(key), key).toBeDefined();
    const edges = graph.edges.map((e: any) => `${e.source} ${e.relation} ${e.target}`);
    expect(edges).toEqual(expect.arrayContaining([
      `file_version:${output.version_id} generated_by sandbox_execution:${x.id}`,
      `sandbox_execution:${x.id} used file_version:${data.id}`, `sandbox_execution:${x.id} used file_version:${baseline.id}`,
      `tool_execution:${executions[0].id} invoked sandbox_execution:${x.id}`, `tool_execution:${executions[0].id} executed_in agent_run:${run.id}`,
      `agent_run:${run.id} configured_by agent_config_version:${snapshot.id}`,
    ]));
    // Audited once, as run_python is, naming the script tool.
    const events = (await s.pool.query("SELECT action, outcome, resource_type, details->>'tool_id' AS tool_id, details->>'code_sha256' AS code_sha256 FROM audit_events WHERE details->>'agent_run_id' = $1", [run.id])).rows;
    expect(events).toEqual([{ action: "python.execute", outcome: "success", resource_type: "python_execution", tool_id: item.item_id, code_sha256: item.code_sha256 }]);
  });

  it("arguments outside the schema are refused before anything is recorded (nothing from the model runs as code)", async () => {
    const w = await workbench(s, "sc-args");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const item = (await create(w)).json;
    await save(w, [{ tool_id: item.item_id, version: "1.0.0" }]);
    const manager = new FakeManager();
    const { run, executions } = await agentRun(w, (r) => {
      const n = toolResults(r).length;
      if (n === 0) return callTool(item.name, { data: data.id, code_text: "print('mine')" }); // unknown property
      if (n === 1) return callTool(item.name, { label: "no file" }); // missing the required file
      if (n === 2) return callTool(item.name, { data: data.id, label: 5 }); // never coerced to "5"
      if (n === 3) return callTool(item.name, { data: data.id, label: "x".repeat(70_000) }); // over 64 KiB
      return { content: [{ type: "text", text: "Done." }] };
    }, manager);
    expect(executions.map((e) => [e.status, e.error_code])).toEqual([["failed", "validation_failed"], ["failed", "validation_failed"], ["failed", "validation_failed"], ["failed", "payload_too_large"]]);
    // Recorded as the model sent them (no coercion), so a recorded input is always what would have been staged.
    expect(executions[2].input).toEqual({ data: data.id, label: 5 });
    expect(await executionOf(run.id!)).toEqual([]);
    expect(manager.bundles).toEqual([]);
    // The tool validates after the registry's access check, so each malformed call is audited (review round 1).
    const events = (await s.pool.query("SELECT action, outcome, details->>'code' AS code, details->>'tool_id' AS tool_id FROM audit_events WHERE details->>'agent_run_id' = $1 ORDER BY created_at", [run.id])).rows;
    expect(events).toEqual([
      { action: "python.execute", outcome: "failed", code: "validation_failed", tool_id: item.item_id },
      { action: "python.execute", outcome: "failed", code: "validation_failed", tool_id: item.item_id },
      { action: "python.execute", outcome: "failed", code: "validation_failed", tool_id: item.item_id },
      { action: "python.execute", outcome: "failed", code: "payload_too_large", tool_id: item.item_id },
    ]);
  });

  it("known limit: arguments the provider couldn't parse are refused by the agent loop before the script (no job, no audit event)", async () => {
    const w = await workbench(s, "sc-parse-error");
    const item = (await create(w)).json;
    await save(w, [{ tool_id: item.item_id, version: "1.0.0" }]);
    const manager = new FakeManager();
    const { run, executions } = await agentRun(w, (r) => toolResults(r).length === 0
      ? { content: [{ type: "toolCall", id: `call_${Math.random().toString(36).slice(2)}`, name: item.name, arguments: {}, argumentsError: "Unexpected token } in JSON" }] }
      : { content: [{ type: "text", text: "Done." }] }, manager);
    expect(executions.map((e) => e.status)).toEqual(["failed"]);
    expect(executions[0].result_summary.text).toMatch(/^Invalid arguments for tool/);
    expect(await executionOf(run.id!)).toEqual([]);
    expect(manager.bundles).toEqual([]);
    expect((await s.pool.query("SELECT 1 FROM audit_events WHERE details->>'agent_run_id' = $1", [run.id])).rowCount).toBe(0);
  });

  it("a malformed call by a user demoted after admission is refused as a denial, before the arguments are looked at", async () => {
    const w = await workbench(s, "sc-malformed-demoted");
    const item = (await create(w)).json;
    const tool = await resolveTool(s.pool, { tool_id: item.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
    await s.pool.query("UPDATE workbench_members SET role = 'viewer' WHERE workbench_id = $1 AND user_id = $2", [w.id, w.userId]);
    const toolCallId = unique("call");
    await expect(tool.execute({ not_a_property: true }, { toolCallId, signal: undefined })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect((await s.pool.query("SELECT action, outcome, details->>'code' AS code FROM audit_events WHERE details->>'tool_call_id' = $1", [toolCallId])).rows).toEqual([{ action: "python.execute", outcome: "denied", code: "forbidden" }]);
  });

  it("uses run_python's limits, caps, output validation and commit: queues past the per-workbench cap, rejects bad outputs, a non-zero exit is a result", async () => {
    const w = await workbench(s, "sc-limits");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const item = (await create(w, script({ timeout_s: undefined }))).json;
    // Three calls at once; the job-worker sends at most PYTHON_MAX_CONCURRENT_PER_WORKBENCH (2) and queues the third.
    const manager = new FakeManager(() => ({ exitCode: 2, stderr: "boom\n", files: { "ok.csv": "a\n1\n", "x.exe": "MZ", "fake.png": "not a png" }, polls: 4 }));
    // No definition timeout: the snapshot's limits.python.job_timeout_s applies, as for run_python.
    const tool = await resolveTool(s.pool, { tool_id: item.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id }, { python: { config: PYTHON_DEFAULTS, snapshotTimeoutS: 45, redis: s.redis, pollMs: 50 } });
    const stop = driveWorker(pythonWorker(s, manager));
    let results;
    try { results = await Promise.all([0, 1, 2].map((i) => tool.execute({ data: data.id, label: `n${i}` }, { toolCallId: unique("call"), signal: undefined }))); } finally { await stop(); }
    expect(manager.maxConcurrent.get(w.id)).toBe(PYTHON_DEFAULTS.maxConcurrentPerWorkbench);
    for (const r of results) expect(r.isError ?? false).toBe(false); // a non-zero exit is a result for the model
    const records = (await s.pool.query("SELECT * FROM sandbox_executions WHERE tool_id = $1 ORDER BY created_at", [item.item_id])).rows;
    expect(records).toHaveLength(3);
    for (const x of records) {
      expect(x).toMatchObject({ status: "failed", failure_code: "nonzero_exit", exit_code: 2, limits: expect.objectContaining({ timeout_s: 45 }) });
      expect(x.rejected_outputs).toEqual(expect.arrayContaining([{ name: "x.exe", reason: "extension_not_allowed" }, { name: "fake.png", reason: "signature_mismatch" }]));
      // Outputs, the log and the terminal status committed together.
      const committed = (await s.pool.query("SELECT f.name FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.created_by_kind = 'sandbox_execution' AND v.created_by_ref = $1 ORDER BY f.name", [x.id])).rows.map((r) => r.name);
      expect(committed).toEqual(["execution-log.txt", "ok.csv"]);
      expect(x.log_file_version_id).not.toBeNull();
    }
    // A job queued past the budget ends with queue_timeout, as run_python's.
    const late = tool.execute({ data: data.id }, { toolCallId: unique("call"), signal: undefined });
    const job = await waitFor(async () => (await s.pool.query("SELECT j.id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE x.tool_id = $1 AND j.status = 'queued'", [item.item_id])).rows[0]?.id as string | undefined);
    await s.pool.query("UPDATE jobs SET created_at = now() - interval '1 hour' WHERE id = $1", [job]);
    await pythonWorker(s, manager).runCycle();
    expect(await late).toMatchObject({ isError: true, details: { code: "queue_timeout" } });
  });

  it("a definition timeout above the platform maximum is refused at the call; Python disabled on the platform answers tool_disabled", async () => {
    const w = await workbench(s, "sc-config");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const item = (await create(w, script({ timeout_s: 300 }))).json;
    await save(w, [{ tool_id: item.item_id, version: "1.0.0" }]);
    const manager = new FakeManager();
    const lowered = { ...PYTHON_DEFAULTS, maxTimeoutS: 100, defaultTimeoutS: 60 };
    const first = await agentRun(w, (r) => toolResults(r).length === 0 ? callTool(item.name, { data: data.id }) : { content: [{ type: "text", text: "Done." }] }, manager, { config: lowered });
    expect(JSON.parse(first.executions[0].result_summary.text)).toMatchObject({ code: "validation_failed", details: { field: "timeout_s" } });
    const off = await agentRun(w, (r) => toolResults(r).length === 0 ? callTool(item.name, { data: data.id }) : { content: [{ type: "text", text: "Done." }] }, manager, { config: { ...PYTHON_DEFAULTS, enabled: false } });
    expect([off.executions[0].status, off.executions[0].error_code]).toEqual(["failed", "tool_disabled"]);
    expect(manager.bundles).toEqual([]);
  });

  it("with run_python disabled in the snapshot, an enabled script tool works and run_python is blocked", async () => {
    const w = await workbench(s, "sc-no-python");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const item = (await create(w)).json;
    const snapshot = await save(w, [{ tool_id: item.item_id, version: "1.0.0" }]);
    expect(snapshot.snapshot.tools.map((t: any) => t.tool_id)).toEqual([item.item_id]);
    const manager = new FakeManager(() => ({ files: { "summary.csv": "rows\n4\n" } }));
    const { outcome, tools, executions, run } = await agentRun(w, (r) => {
      const n = toolResults(r).length;
      if (n === 0) return callTool("run_python", { code: "print('model code')" });
      if (n === 1) return callTool(item.name, { data: data.id });
      return { content: [{ type: "text", text: "Done." }] };
    }, manager);
    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(tools).toEqual([item.name]);
    expect(executions.map((e) => [e.tool_id, e.status, e.error_code])).toEqual([["run_python", "blocked", "tool_disabled"], [item.item_id, "succeeded", null]]);
    expect(manager.bundles.map((b) => b.code)).toEqual([CODE]);
    expect((await executionOf(run.id!)).map((x) => [x.tool_id, x.status])).toEqual([[item.item_id, "succeeded"]]);
  });
});

describe("authorisation of a script tool call (edit in the workbench; read on file arguments)", () => {
  it("a file argument from another workbench needs a grant at the call; a grant revoked before the job starts fails it with access_revoked", async () => {
    const owner = await workbench(s, "sc-grant-owner");
    const shared = await upload(s, owner, "/shared/data.csv", CSV);
    const w = await workbench(s, "sc-grantee");
    const item = (await create(w)).json;
    await save(w, [{ tool_id: item.item_id, version: "1.0.0" }]);
    // No grant: the same result as a version that doesn't exist; nothing is recorded; audited as a denial.
    const manager = new FakeManager();
    const denied = await agentRun(w, (r) => toolResults(r).length === 0 ? callTool(item.name, { data: shared.id }) : { content: [{ type: "text", text: "Done." }] }, manager);
    expect(JSON.parse(denied.executions[0].result_summary.text)).toMatchObject({ code: "not_found" });
    expect(await executionOf(denied.run.id!)).toEqual([]);
    expect((await s.pool.query("SELECT action, outcome FROM audit_events WHERE details->>'agent_run_id' = $1", [denied.run.id])).rows).toEqual([{ action: "python.execute", outcome: "denied" }]);

    // With a grant the call is recorded; the grant is revoked while the job is queued: access_revoked at job start.
    const grant = await call(s.base, "POST", "/api/v1/resource-grants", { as: owner.as, body: { resource_type: "file", resource_id: shared.file_id, grantee_type: "workbench", grantee_id: w.id, permission: "read" } });
    expect(grant.status).toBe(201);
    const tool = await resolveTool(s.pool, { tool_id: item.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id }, { python: { config: { ...PYTHON_DEFAULTS, queueBudgetS: 30 }, pollMs: 50 } });
    const pending = tool.execute({ data: shared.id }, { toolCallId: unique("call"), signal: undefined });
    const job = await waitFor(async () => (await s.pool.query("SELECT j.id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE x.tool_id = $1 AND j.workbench_id = $2", [item.item_id, w.id])).rows[0]?.id as string | undefined);
    expect((await call(s.base, "DELETE", `/api/v1/resource-grants/${grant.json.id}`, { as: owner.as })).status).toBe(204);
    await pythonWorker(s, manager).runCycle();
    const result = await pending;
    expect(result).toMatchObject({ isError: true, details: { code: "access_revoked" } });
    expect((await s.pool.query("SELECT j.status, x.failure_code FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.id = $1", [job])).rows[0]).toEqual({ status: "failed", failure_code: "access_revoked" });
    expect(manager.bundles).toEqual([]);
  });

  it("an editor demoted to viewer after admission is refused at the next call (403, audited as python.execute denied)", async () => {
    const w = await workbench(s, "sc-demoted");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const item = (await create(w)).json;
    const tool = await resolveTool(s.pool, { tool_id: item.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
    await s.pool.query("UPDATE workbench_members SET role = 'viewer' WHERE workbench_id = $1 AND user_id = $2", [w.id, w.userId]);
    await expect(tool.execute({ data: data.id }, { toolCallId: unique("call"), signal: undefined })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect((await s.pool.query("SELECT 1 FROM sandbox_executions WHERE tool_id = $1", [item.item_id])).rowCount).toBe(0);
  });
});

describe("cancellation and timeout behave as in ticket 28", () => {
  it("cancelling the run cancels the script's job: no outputs, the CANCELLED log, the tool returns cancelled", async () => {
    const w = await workbench(s, "sc-cancel");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const item = (await create(w)).json;
    await save(w, [{ tool_id: item.item_id, version: "1.0.0" }]);
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 1_000_000 }));
    const { outcome, run, executions } = await agentRun(w, (r) => toolResults(r).length === 0 ? callTool(item.name, { data: data.id }) : { content: [{ type: "text", text: "Done." }] }, manager, {
      during: async (runId) => {
        await waitFor(async () => (await s.pool.query("SELECT 1 FROM jobs WHERE agent_run_id = $1 AND status = 'running'", [runId])).rowCount, 15_000);
        await chat.cancelRun(w.userId, runId);
      },
    });
    expect(outcome).toMatchObject({ status: "cancelled" });
    const [x] = await executionOf(run.id!);
    expect(x).toMatchObject({ job_status: "cancelled", status: "cancelled", failure_code: "cancelled", tool_id: item.item_id });
    const versions = (await s.pool.query("SELECT f.name, v.id, v.file_id FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.created_by_ref = $1", [x.id])).rows;
    expect(versions.map((v) => v.name)).toEqual(["execution-log.txt"]);
    const log = await (await fetch(`${s.base}/api/v1/files/${versions[0].file_id}/versions/${versions[0].id}/content`, { headers: { "x-dev-user": w.as } })).text();
    expect(log.split("\n")[0]).toMatch(/^CANCELLED/);
    if (executions[0].status !== "interrupted") expect(executions[0].error_code).toBe("cancelled");
  });

  it("a timeout is an error result with its code; nothing but the log is committed", async () => {
    const w = await workbench(s, "sc-timeout");
    const data = await upload(s, w, "/d/data.csv", CSV);
    const item = (await create(w)).json;
    await save(w, [{ tool_id: item.item_id, version: "1.0.0" }]);
    const manager = new FakeManager(() => ({ failure: "timeout", files: AC15_FILES }));
    const { executions, run } = await agentRun(w, (r) => toolResults(r).length === 0 ? callTool(item.name, { data: data.id }) : { content: [{ type: "text", text: "Done." }] }, manager);
    expect([executions[0].status, executions[0].error_code]).toEqual(["failed", "timeout"]);
    expect(JSON.parse(executions[0].result_summary.text)).toMatchObject({ status: "failed", failure_code: "timeout", outputs: [] });
    const [x] = await executionOf(run.id!);
    expect((await s.pool.query("SELECT f.name FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.created_by_ref = $1", [x.id])).rows.map((r) => r.name)).toEqual(["execution-log.txt"]);
  });
});
