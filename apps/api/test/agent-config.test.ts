import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import type { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentRunJob } from "../src/agent/redis.ts";
import { executeRun, redactor } from "../src/agent-worker/runner.ts";
import { PLATFORM_BASE_PROMPT, runnerDeps } from "../src/agent-worker/worker.ts";
import { Catalog } from "../src/catalog/catalog.ts";
import { ensureDevelopmentModel } from "../src/catalog/dev-catalog.ts";
import type { ModelPolicy } from "../src/catalog/model-policy.ts";
import { Chat } from "../src/chat/chat.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * Ticket 13 (ADR-014, ADR-021, AC-02, PR-2.1 to PR-2.4): the model catalogue, skill bundles, immutable snapshots, and
 * runs built from their own snapshot. A fake OpenAI-compatible gateway on localhost stands in for a company-internal
 * endpoint; it records every request so the tests can check credentials and the rendered system prompt.
 */

const GATEWAY_KEY = "sk-test-gateway-0123456789abcdef";
const DEV_POLICY: ModelPolicy = { development: true, allowedOrigins: null };
const noQueue = { add: async () => undefined } as unknown as Queue<AgentRunJob>;

let s: TestServer;
let gateway: Server;
let gatewayUrl: string;
const gatewayRequests: { headers: IncomingHttpHeaders; body: any }[] = [];
/** Scripted gateway replies, consumed in order: plain text, or a tool call. */
const gatewayScript: ({ text: string } | { tool: string; args: Record<string, unknown> })[] = [];

const ADMIN = "platform-admin-t13";

function sse(reply: (typeof gatewayScript)[number]): string {
  const base = { id: "chatcmpl-t13", object: "chat.completion.chunk", created: 1_794_600_000, model: "internal-model" };
  const chunks: unknown[] = [{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }];
  if ("text" in reply) {
    chunks.push({ ...base, choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] });
    chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  } else {
    chunks.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }, finish_reason: null }] });
    chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  }
  chunks.push({ ...base, choices: [], usage: { prompt_tokens: 1200, completion_tokens: 12, total_tokens: 1212 } });
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}

beforeAll(async () => {
  s = await startServer();
  gateway = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      gatewayRequests.push({ headers: req.headers, body: JSON.parse(raw || "{}") });
      const reply = gatewayScript.shift() ?? { text: "default reply" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(reply));
    });
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
  gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  await req("GET", "/api/v1/me", { as: ADMIN }); // provisions the user
  await s.pool.query("UPDATE users SET is_platform_admin = true WHERE identity_provider_id = $1", [`dev:${ADMIN}`]);
});
afterAll(async () => {
  await new Promise((r) => gateway.close(r));
  await s.close();
});

const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);

function gatewayModel(id = unique("internal-model").toLowerCase().replace(/[^a-z0-9-]/g, "-")) {
  return {
    provider_id: "company-gateway",
    model_id: id,
    secret_ref: "env:MODEL_SECRET_TEST_GATEWAY",
    pi_model: {
      id, name: "Internal gateway model", api: "openai-completions", provider: "company-gateway", baseUrl: `${gatewayUrl}/v1`,
      reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4_096,
    },
  };
}

async function registerGatewayModel() {
  const res = await req("POST", "/api/v1/catalog/models", { as: ADMIN, body: gatewayModel() });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json as { id: string };
}

async function workbench(owner = unique("owner")) {
  const res = await req("POST", "/api/v1/workbenches", { as: owner, body: { name: unique("WB") } });
  expect(res.status).toBe(201);
  const me = await req("GET", "/api/v1/me", { as: owner });
  return { owner, ownerId: me.json.id as string, workbenchId: res.json.id as string };
}

async function save(as: string, workbenchId: string, etag: string, body: Record<string, unknown>) {
  return req("PUT", `/api/v1/workbenches/${workbenchId}/agent-config`, { as, body: { parameters: {}, tools: [], skills: [], ...body }, headers: { "if-match": etag } });
}

/** A gzip-compressed ustar archive. */
function tarGz(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write("0", 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function skillMd(name: string, version: string, tools: string[], body: string) {
  return `---\nname: ${name}\ndescription: Test skill ${name}\nallowed-tools: ${tools.join(" ")}\nmetadata:\n  version: ${version}\n---\n${body}\n`;
}

async function uploadSkill(as: string, archive: Buffer) {
  const boundary = "----t13boundary";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="bundle"; filename="skill.tar.gz"\r\nContent-Type: application/gzip\r\n\r\n`),
    archive,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await fetch(`${s.base}/api/v1/catalog/skills`, {
    method: "POST",
    headers: { "x-dev-user": as, "content-type": `multipart/form-data; boundary=${boundary}` },
    body,
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function registerSkill(name: string, tools: string[], body: string, resources: Record<string, string> = {}) {
  const files: Record<string, string> = { [`${name}/SKILL.md`]: skillMd(name, "1.0.0", tools, body) };
  for (const [p, c] of Object.entries(resources)) files[`${name}/${p}`] = c;
  const res = await uploadSkill(ADMIN, tarGz(files));
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json as { skill_id: string; version: string; rendered_bytes: number };
}

describe("model catalogue (PR-2.1)", () => {
  it("only Platform Admins register models; secret_ref is never returned; entries are immutable revisions", async () => {
    const body = gatewayModel();
    expect((await req("POST", "/api/v1/catalog/models", { as: unique("user"), body })).status).toBe(403);

    const first = await req("POST", "/api/v1/catalog/models", { as: ADMIN, body });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ provider_id: "company-gateway", model_id: body.model_id, revision: 1, status: "approved", context_window: 128_000 });
    expect(JSON.stringify(first.json)).not.toContain("secret");
    expect(JSON.stringify(first.json)).not.toContain("MODEL_SECRET");
    const second = await req("POST", "/api/v1/catalog/models", { as: ADMIN, body });
    expect(second.json.revision).toBe(2);

    const listed = await req("GET", "/api/v1/catalog/models", { as: unique("user") });
    expect(listed.json.some((m: { id: string }) => m.id === first.json.id)).toBe(true);
    expect(JSON.stringify(listed.json)).not.toMatch(/secret|MODEL_SECRET/);

    // Only status may change, and only by an admin.
    await expect(s.pool.query("UPDATE model_catalog_entries SET pi_model = '{}'::jsonb WHERE id = $1", [first.json.id])).rejects.toThrow(/only status may change/);
    expect((await req("PATCH", `/api/v1/catalog/models/${first.json.id}`, { as: unique("user"), body: { status: "revoked" } })).status).toBe(403);
    const revoked = await req("PATCH", `/api/v1/catalog/models/${first.json.id}`, { as: ADMIN, body: { status: "revoked" } });
    expect(revoked.json.status).toBe("revoked");
    expect((await req("PATCH", `/api/v1/catalog/models/${first.json.id}`, { as: ADMIN, body: { status: "approved" } })).status).toBe(422);
    const afterRevoke = await req("GET", "/api/v1/catalog/models", { as: unique("user") });
    expect(afterRevoke.json.some((m: { id: string }) => m.id === first.json.id)).toBe(false);
  });

  it("rejects incomplete models, unsupported APIs, keys in the URL, and secret values instead of references", async () => {
    const bad = (patch: Record<string, unknown>, top: Record<string, unknown> = {}) => {
      const b = gatewayModel();
      return req("POST", "/api/v1/catalog/models", { as: ADMIN, body: { ...b, ...top, pi_model: { ...b.pi_model, ...patch } } });
    };
    expect((await bad({ contextWindow: undefined })).json.code).toBe("config_invalid");
    expect((await bad({ api: "made-up-api" })).json.code).toBe("config_invalid");
    expect((await bad({ baseUrl: `${gatewayUrl}/v1?key=abc` })).json.code).toBe("config_invalid");
    expect((await bad({ headers: { authorization: "Bearer x" } })).json.code).toBe("config_invalid");
    const literal = await bad({}, { secret_ref: GATEWAY_KEY });
    expect(literal.status).toBe(422);
    expect(JSON.stringify(literal.json)).not.toContain(GATEWAY_KEY);
  });

  it("an internal-only deployment rejects public endpoints and the development model", async () => {
    const internal: ModelPolicy = { development: false, allowedOrigins: ["https://llm-gateway.internal.example"] };
    const catalog = new Catalog(s.pool, internal);
    const admin = { id: (await req("GET", "/api/v1/me", { as: ADMIN })).json.id, display_name: "a", is_platform_admin: true };
    const google = {
      provider_id: "google", model_id: "gemma-4-26b-a4b-it", secret_ref: "env:MODEL_SECRET_GOOGLE",
      pi_model: { id: "gemma-4-26b-a4b-it", name: "Gemma 4", api: "google-generative-ai", provider: "google", baseUrl: "https://generativelanguage.googleapis.com/v1beta", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 262_144, maxTokens: 8_192 },
    };
    await expect(catalog.registerModel(admin, google)).rejects.toMatchObject({ code: "config_invalid" });
    const dev = { provider_id: "scripted", model_id: "scripted-dev", secret_ref: "none", pi_model: { id: "scripted-dev", name: "x", api: "scripted", provider: "scripted", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_192 } };
    await expect(catalog.registerModel(admin, dev)).rejects.toMatchObject({ code: "config_invalid" });
    const internalModel = { ...google, provider_id: "company", model_id: "internal-chat", pi_model: { ...google.pi_model, id: "internal-chat", provider: "company", api: "openai-completions", baseUrl: "https://llm-gateway.internal.example/v1" } };
    await expect(catalog.registerModel(admin, internalModel)).resolves.toMatchObject({ status: "approved" });
  });
});

describe("skill bundles (ADR-021, D-07)", () => {
  it("registers a text-only bundle; rejects binary resources, bad frontmatter and duplicates; admins only", async () => {
    const name = unique("skill").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 60);
    const archive = tarGz({ [`${name}/SKILL.md`]: skillMd(name, "1.0.0", ["mock_lookup"], "# How to look things up\nUse mock_lookup."), [`${name}/notes/glossary.md`]: "Underfill: the epoxy under a die." });
    expect((await uploadSkill(unique("user"), archive)).status).toBe(403);
    const ok = await uploadSkill(ADMIN, archive);
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    expect(ok.json).toMatchObject({ skill_id: name, version: "1.0.0", allowed_tools: ["mock_lookup"], status: "approved" });
    expect(ok.json.rendered_bytes).toBeGreaterThan(50);
    expect((await uploadSkill(ADMIN, archive)).json.code).toBe("conflict");

    const binary = await uploadSkill(ADMIN, tarGz({ "x/SKILL.md": skillMd("x-binary", "1.0.0", [], "body"), "x/logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) }));
    expect(binary.status).toBe(422);
    expect(binary.json.message).toMatch(/binary/);
    expect((await uploadSkill(ADMIN, tarGz({ "SKILL.md": "no frontmatter" }))).status).toBe(422);
    expect((await uploadSkill(ADMIN, gzipSync(Buffer.from("not a tar")))).status).toBe(422);
    const listed = await req("GET", "/api/v1/catalog/skills", { as: unique("user") });
    expect(listed.json.some((sk: { skill_id: string }) => sk.skill_id === name)).toBe(true);
  });
});

describe("agent configuration snapshots (ADR-014, PR-2.3, PR-2.4)", () => {
  it("saves immutable versions with If-Match; a stale ETag gets version_conflict; owners only", async () => {
    const { owner, workbenchId } = await workbench();
    const entry = await registerGatewayModel();
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/agent-config`, { as: owner })).status).toBe(404);

    const v1 = await save(owner, workbenchId, '"0"', { model: { catalog_entry_id: entry.id }, tools: [{ tool_id: "mock_lookup", version: "1.0.0" }] });
    expect(v1.status, JSON.stringify(v1.json)).toBe(201);
    expect(v1.headers.get("etag")).toBe('"1"');
    expect(v1.json.snapshot).toMatchObject({ schema: "agent-config-snapshot/2", prompts: [], bundles: [], model: { catalog_entry_id: entry.id, provider_id: "company-gateway", revision: 1 } });
    expect(v1.json.snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);

    const stale = await save(owner, workbenchId, '"0"', { model: { catalog_entry_id: entry.id } });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe("version_conflict");

    const v2 = await save(owner, workbenchId, '"1"', { model: { catalog_entry_id: entry.id }, parameters: { workbench_prompt: "Be brief." } });
    expect(v2.json.version).toBe(2);
    const current = await req("GET", `/api/v1/workbenches/${workbenchId}/agent-config`, { as: owner });
    expect(current.headers.get("etag")).toBe('"2"');
    expect(current.json.id).toBe(v2.json.id);
    const history = await req("GET", `/api/v1/workbenches/${workbenchId}/agent-config/versions`, { as: owner });
    expect(history.json.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect((await req("GET", `/api/v1/agent-config-versions/${v1.json.id}`, { as: owner })).json.snapshot.tools).toEqual([{ tool_id: "mock_lookup", version: "1.0.0" }]);

    // Never updated in place.
    await expect(s.pool.query("UPDATE agent_config_versions SET snapshot = '{}'::jsonb WHERE id = $1", [v1.json.id])).rejects.toThrow(/immutable/);
    await expect(s.pool.query("DELETE FROM agent_config_versions WHERE id = $1", [v1.json.id])).rejects.toThrow(/immutable/);

    // An editor can read but not save; a non-member gets not_found.
    const editor = unique("editor");
    const editorId = (await req("GET", "/api/v1/me", { as: editor })).json.id;
    await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $2)", [workbenchId, editorId]);
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/agent-config`, { as: editor })).status).toBe(200);
    expect((await save(editor, workbenchId, '"2"', { model: { catalog_entry_id: entry.id } })).status).toBe(403);
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/agent-config`, { as: unique("stranger") })).status).toBe(404);
    expect((await req("GET", `/api/v1/agent-config-versions/${v1.json.id}`, { as: unique("stranger") })).status).toBe(404);
  });

  it("rejects unapproved models, unknown tool versions, skills whose tools aren't enabled, and oversized skills (config_invalid)", async () => {
    const { owner, workbenchId } = await workbench();
    const entry = await registerGatewayModel();
    const reasons = async (body: Record<string, unknown>) => {
      const res = await save(owner, workbenchId, '"0"', body);
      expect(res.status, JSON.stringify(res.json)).toBe(422);
      expect(res.json.code).toBe("config_invalid");
      return (res.json.details.problems as string[]).join("\n");
    };
    const deprecated = await registerGatewayModel();
    await req("PATCH", `/api/v1/catalog/models/${deprecated.id}`, { as: ADMIN, body: { status: "deprecated" } });
    expect(await reasons({ model: { catalog_entry_id: deprecated.id } })).toMatch(/not approved/);
    expect(await reasons({ model: { catalog_entry_id: "01890000-0000-7000-8000-000000000000" } })).toMatch(/no such catalogue entry/);
    expect(await reasons({ model: { catalog_entry_id: entry.id }, tools: [{ tool_id: "mock_lookup", version: "9.9.9" }] })).toMatch(/unknown tool version/);
    expect(await reasons({ model: { catalog_entry_id: entry.id }, parameters: { max_output_tokens: 1_000_000 } })).toMatch(/max_output_tokens/);

    const needsTool = await registerSkill(unique("needs-tool").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 60), ["mock_lookup"], "Use mock_lookup.");
    expect(await reasons({ model: { catalog_entry_id: entry.id }, skills: [{ skill_id: needsTool.skill_id, version: "1.0.0" }] })).toMatch(/requires tools that aren't enabled: mock_lookup/);

    const big = await registerSkill(unique("big").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 60), [], "x".repeat(33 * 1024));
    expect(await reasons({ model: { catalog_entry_id: entry.id }, skills: [{ skill_id: big.skill_id, version: "1.0.0" }] })).toMatch(/32768-byte cap per skill/);

    const parts = await Promise.all([0, 1, 2, 3].map((i) => registerSkill(unique(`part${i}`).toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 60), [], "y".repeat(30 * 1024))));
    expect(await reasons({ model: { catalog_entry_id: entry.id }, skills: parts.map((p) => ({ skill_id: p.skill_id, version: "1.0.0" })) })).toMatch(/98304-byte total cap/);

    // Nothing was saved by any of these.
    expect((await req("GET", `/api/v1/workbenches/${workbenchId}/agent-config/versions`, { as: owner })).json).toEqual([]);
  });
});

describe("runs use their own snapshot (AC-02)", () => {
  const env = { MODEL_SECRET_TEST_GATEWAY: GATEWAY_KEY } as NodeJS.ProcessEnv;

  async function runOnce(chat: Chat, userId: string, workbenchId: string, policy: ModelPolicy, logs: string[] = [], text = "What is underfill?") {
    const session = await chat.createSession(userId, workbenchId, undefined);
    const run = await chat.sendMessage(userId, session.id!, text, "t13");
    const deps = runnerDeps({ attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, devStreamDelayMs: 0, devToolDelayMs: 0, modelPolicy: policy, env }, s.pool, s.redis);
    deps.log = (m, f) => logs.push(`${m} ${JSON.stringify(f ?? {})}`);
    const outcome = await executeRun(deps, run.id!);
    return { run, session, outcome };
  }

  it("two workbenches with different snapshots each run their own model, tools and skills; the credential stays server-side", async () => {
    const chat = new Chat(s.pool, noQueue, undefined, DEV_POLICY);
    const a = await workbench();
    const b = await workbench();
    const entry = await registerGatewayModel();
    const skill = await registerSkill(unique("glossary").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 60), ["mock_lookup"], "Underfill is the epoxy under a flip-chip die.", { "terms.md": "CTE: coefficient of thermal expansion" });
    const savedA = await save(a.owner, a.workbenchId, '"0"', {
      model: { catalog_entry_id: entry.id },
      tools: [{ tool_id: "mock_lookup", version: "1.0.0" }],
      skills: [{ skill_id: skill.skill_id, version: "1.0.0" }],
      parameters: { workbench_prompt: "Answer for packaging engineers." },
    });
    const devEntry = await ensureDevelopmentModel(s.pool);
    const savedB = await save(b.owner, b.workbenchId, '"0"', { model: { catalog_entry_id: devEntry }, tools: [{ tool_id: "mock_lookup", version: "1.0.0" }] });

    gatewayRequests.length = 0;
    gatewayScript.push({ text: "Underfill is an epoxy." });
    const logs: string[] = [];
    const runA = await runOnce(chat, a.ownerId, a.workbenchId, DEV_POLICY, logs);
    const runB = await runOnce(chat, b.ownerId, b.workbenchId, DEV_POLICY, logs);
    expect(runA.outcome).toMatchObject({ status: "succeeded" });
    expect(runB.outcome).toMatchObject({ status: "succeeded" });

    // Each run references its own snapshot version.
    const runs = await s.pool.query("SELECT id, agent_config_version_id FROM agent_runs WHERE id = ANY($1::uuid[])", [[runA.run.id, runB.run.id]]);
    const byId = Object.fromEntries(runs.rows.map((r) => [r.id, r.agent_config_version_id]));
    expect(byId[runA.run.id!]).toBe(savedA.json.id);
    expect(byId[runB.run.id!]).toBe(savedB.json.id);

    // Only workbench A reached the gateway, once, with the key in the Authorization header.
    expect(gatewayRequests).toHaveLength(1);
    const sent = gatewayRequests[0]!;
    expect(sent.headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    expect(sent.body.model).toBe(gatewayModel(sent.body.model).model_id);
    expect(sent.body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(["mock_lookup"]);
    // System prompt: base prompt, then the rendered skill with its resource, then the workbench prompt (AR-5.4).
    const system = sent.body.messages.find((m: { role: string }) => m.role === "system" || m.role === "developer").content as string;
    const iBase = system.indexOf(PLATFORM_BASE_PROMPT);
    const iSkill = system.indexOf(`<skill name="${skill.skill_id}" version="1.0.0">`);
    const iResource = system.indexOf('<resource path="terms.md">');
    const iWorkbench = system.indexOf("Answer for packaging engineers.");
    expect(iBase).toBe(0);
    expect(iSkill).toBeGreaterThan(iBase);
    expect(iResource).toBeGreaterThan(iSkill);
    expect(iWorkbench).toBeGreaterThan(iResource);

    // The key appears in no API response, stored row, run event or log line.
    const responses = await Promise.all([
      req("GET", `/api/v1/agent-runs/${runA.run.id}`, { as: a.owner }),
      req("GET", `/api/v1/sessions/${runA.session.id}/transcript`, { as: a.owner }),
      req("GET", `/api/v1/workbenches/${a.workbenchId}/agent-config`, { as: a.owner }),
      req("GET", "/api/v1/catalog/models", { as: ADMIN }),
    ]);
    const stored = await s.pool.query(
      `SELECT (SELECT json_agg(r) FROM agent_runs r WHERE r.id = $1) AS runs,
              (SELECT json_agg(e) FROM session_transcript_entries e WHERE e.run_id = $1) AS entries,
              (SELECT json_agg(t) FROM tool_executions t WHERE t.agent_run_id = $1) AS tools,
              (SELECT json_agg(v) FROM agent_config_versions v WHERE v.workbench_id = $2) AS versions`,
      [runA.run.id, a.workbenchId],
    );
    const events = await s.redis.xrange(`run-events:${runA.run.id}`, "-", "+");
    for (const blob of [...responses.map((r) => JSON.stringify(r.json)), JSON.stringify(stored.rows), JSON.stringify(events), logs.join("\n")]) {
      expect(blob).not.toContain(GATEWAY_KEY);
    }
  });

  it("a tool the snapshot doesn't enable is blocked before execution", async () => {
    const chat = new Chat(s.pool, noQueue, undefined, DEV_POLICY);
    const w = await workbench();
    const entry = await registerGatewayModel();
    await save(w.owner, w.workbenchId, '"0"', { model: { catalog_entry_id: entry.id } }); // no tools enabled
    gatewayRequests.length = 0;
    gatewayScript.push({ tool: "mock_lookup", args: { query: "anything" } }, { text: "I couldn't use that tool." });
    const { run, outcome } = await runOnce(chat, w.ownerId, w.workbenchId, DEV_POLICY);
    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(gatewayRequests[0]!.body.tools).toBeUndefined();
    const tools = await s.pool.query("SELECT tool_id, status, error_code FROM tool_executions WHERE agent_run_id = $1", [run.id]);
    expect(tools.rows).toEqual([{ tool_id: "mock_lookup", status: "blocked", error_code: "tool_disabled" }]);
    const second = gatewayRequests[1]!.body.messages.find((m: { role: string }) => m.role === "tool");
    expect(second.content).toMatch(/not found|not available/i);
  });

  it("never falls back: a revoked model, a disallowed endpoint or a missing secret fails the run with config_invalid", async () => {
    const chat = new Chat(s.pool, noQueue, undefined, DEV_POLICY);
    const w = await workbench();
    const entry = await registerGatewayModel();
    await save(w.owner, w.workbenchId, '"0"', { model: { catalog_entry_id: entry.id } });

    // Endpoint not on an internal-only deployment's allowlist: the worker refuses it, the gateway sees nothing.
    gatewayRequests.length = 0;
    const internal: ModelPolicy = { development: false, allowedOrigins: ["https://llm-gateway.internal.example"] };
    const blocked = await runOnce(chat, w.ownerId, w.workbenchId, internal);
    expect(blocked.outcome).toMatchObject({ status: "failed", failureCode: "config_invalid" });
    expect(blocked.outcome).toMatchObject({ errorMessage: expect.stringMatching(/not in this deployment's approved endpoints/) });
    expect(gatewayRequests).toHaveLength(0);
    const events = await s.redis.xrange(`run-events:${blocked.run.id}`, "-", "+");
    expect(JSON.parse(events.at(-1)![1][1]!)).toMatchObject({ type: "run_failed", data: { code: "config_invalid" } });

    // A missing secret in the worker environment.
    const noSecret = runnerDeps({ attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, devStreamDelayMs: 0, devToolDelayMs: 0, modelPolicy: DEV_POLICY, env: {} }, s.pool, s.redis);
    const session = await chat.createSession(w.ownerId, w.workbenchId, undefined);
    const run = await chat.sendMessage(w.ownerId, session.id!, "hello", "t13");
    expect(await executeRun(noSecret, run.id!)).toMatchObject({ status: "failed", failureCode: "config_invalid", errorMessage: expect.stringMatching(/secret is not configured/) });
    expect(gatewayRequests).toHaveLength(0);

    // Revoked after saving: new messages are refused at admission, and a run already queued fails at resolution.
    const queuedSession = await chat.createSession(w.ownerId, w.workbenchId, undefined);
    const queued = await chat.sendMessage(w.ownerId, queuedSession.id!, "queued before revoke", "t13");
    await req("PATCH", `/api/v1/catalog/models/${entry.id}`, { as: ADMIN, body: { status: "revoked" } });
    await expect(chat.sendMessage(w.ownerId, session.id!, "after revoke", "t13")).rejects.toMatchObject({ code: "config_invalid" });
    const deps = runnerDeps({ attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, devStreamDelayMs: 0, devToolDelayMs: 0, modelPolicy: DEV_POLICY, env }, s.pool, s.redis);
    expect(await executeRun(deps, queued.id!)).toMatchObject({ status: "failed", failureCode: "config_invalid" });
    expect(gatewayRequests).toHaveLength(0);
  });

  it("a workbench without a configuration can't start runs", async () => {
    const chat = new Chat(s.pool, noQueue, undefined, DEV_POLICY);
    const w = await workbench();
    const session = await chat.createSession(w.ownerId, w.workbenchId, undefined);
    await expect(chat.sendMessage(w.ownerId, session.id!, "hello", "t13")).rejects.toMatchObject({ code: "config_invalid" });
  });
});

describe("review fixes (Fable 5.2, ticket 13)", () => {
  const env = { MODEL_SECRET_TEST_GATEWAY: GATEWAY_KEY } as NodeJS.ProcessEnv;

  it("a workbench with a backfilled version (no current pointer) can still save", async () => {
    const { owner, workbenchId, ownerId } = await workbench();
    const entry = await registerGatewayModel();
    // What migration 0003 leaves for a workbench with ticket-10 runs: version 1 exists, the pointer is NULL.
    await s.pool.query(
      "INSERT INTO agent_config_versions (id, workbench_id, version, snapshot, snapshot_sha256, created_by) VALUES ($1, $2, 1, '{\"backfilled\":true}'::jsonb, $3, $4)",
      ["01890000-0000-7000-8000-" + Date.now().toString(16).padStart(12, "0").slice(-12), workbenchId, "0".repeat(64), ownerId],
    );
    const saved = await save(owner, workbenchId, '"0"', { model: { catalog_entry_id: entry.id } });
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    expect(saved.json.version).toBe(2);
  });

  it("two concurrent first saves: one wins, the other gets version_conflict", async () => {
    const { owner, workbenchId } = await workbench();
    const entry = await registerGatewayModel();
    const results = await Promise.all([0, 1].map(() => save(owner, workbenchId, '"0"', { model: { catalog_entry_id: entry.id } })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.json.code).toBe("version_conflict");
  });

  it("frontmatter can't pollute Object.prototype", async () => {
    const bundle = tarGz({ "p/SKILL.md": "---\nname: proto-skill\ndescription: x\n__proto__:\n  polluted: yes\nversion: 1.0.0\n---\nbody\n" });
    const res = await uploadSkill(ADMIN, bundle);
    expect(res.status).toBe(422);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("secret references are limited to MODEL_SECRET_* and never appear in run errors", async () => {
    for (const ref of ["env:DATABASE_URL", "env:REDIS_URL", "env:GOOGLE_API_KEY"]) {
      const res = await req("POST", "/api/v1/catalog/models", { as: ADMIN, body: { ...gatewayModel(), secret_ref: ref } });
      expect(res.status).toBe(422);
    }
    const chat = new Chat(s.pool, noQueue, undefined, DEV_POLICY);
    const w = await workbench();
    const entry = await registerGatewayModel();
    await save(w.owner, w.workbenchId, '"0"', { model: { catalog_entry_id: entry.id } });
    const session = await chat.createSession(w.ownerId, w.workbenchId, undefined);
    const run = await chat.sendMessage(w.ownerId, session.id!, "hi", "t13");
    const deps = runnerDeps({ attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, devStreamDelayMs: 0, devToolDelayMs: 0, modelPolicy: DEV_POLICY, env: {} }, s.pool, s.redis);
    const logs: string[] = [];
    deps.log = (m, f) => logs.push(`${m} ${JSON.stringify(f ?? {})}`);
    await executeRun(deps, run.id!);
    const events = await s.redis.xrange(`run-events:${run.id}`, "-", "+");
    for (const blob of [JSON.stringify(events), logs.join("\n")]) expect(blob).not.toContain("MODEL_SECRET");
  });

  it("secret_ref none sends a placeholder to a keyless gateway, and is refused for Anthropic", async () => {
    const anthropic = gatewayModel();
    const refused = await req("POST", "/api/v1/catalog/models", {
      as: ADMIN,
      body: { ...anthropic, provider_id: "anthropic", secret_ref: "none", pi_model: { ...anthropic.pi_model, provider: "anthropic", api: "anthropic-messages" } },
    });
    expect(refused.status).toBe(422);

    const keyless = await req("POST", "/api/v1/catalog/models", { as: ADMIN, body: { ...gatewayModel(), secret_ref: "none" } });
    expect(keyless.status).toBe(201);
    const chat = new Chat(s.pool, noQueue, undefined, DEV_POLICY);
    const w = await workbench();
    await save(w.owner, w.workbenchId, '"0"', { model: { catalog_entry_id: keyless.json.id } });
    gatewayRequests.length = 0;
    gatewayScript.push({ text: "hello from a keyless gateway" });
    const session = await chat.createSession(w.ownerId, w.workbenchId, undefined);
    const run = await chat.sendMessage(w.ownerId, session.id!, "hi", "t13");
    const deps = runnerDeps({ attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, devStreamDelayMs: 0, devToolDelayMs: 0, modelPolicy: DEV_POLICY, env: {} }, s.pool, s.redis);
    expect(await executeRun(deps, run.id!)).toMatchObject({ status: "succeeded" });
    expect(gatewayRequests[0]!.headers.authorization).toBe("Bearer keyless");
  });

  it("the redactor removes secrets from every string, including keys and JSON-escaped characters", () => {
    const secret = 'k"ey\\é-1234567';
    const r = redactor([secret]);
    const out = r.json({ [`x${secret}`]: [`a ${secret} b`, 42, { n: secret }] });
    expect(JSON.stringify(out)).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(out).toEqual({ "x[REDACTED]": ["a [REDACTED] b", 42, { n: "[REDACTED]" }] });
  });
});
