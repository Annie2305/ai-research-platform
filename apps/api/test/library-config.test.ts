import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLATFORM_BASE_PROMPT } from "@arp/agent-runtime";
import { AgentConfigs, buildSnapshot, configurationBudgetProblems, configurationUsage, loadRunConfiguration, type SnapshotInput } from "../src/agent-config/agent-config.ts";
import { ensureDevelopmentModel } from "../src/catalog/dev-catalog.ts";
import type { CatalogModelRow } from "../src/catalog/catalog.ts";
import { loadLibraryCaps } from "../src/library/caps.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

const policy = { development: true, allowedOrigins: null };
let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s.close(); });
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);

async function workbench() {
  const owner = unique("library-owner");
  const res = await req("POST", "/api/v1/workbenches", { as: owner, body: { name: unique("library-config") } });
  expect(res.status).toBe(201);
  const ownerId = (await req("GET", "/api/v1/me", { as: owner })).json.id as string;
  return { id: res.json.id as string, owner, ownerId, modelId: await ensureDevelopmentModel(s.pool) };
}
async function item(workbenchId: string, as: string, body: Record<string, unknown>) {
  const res = await req("POST", `/api/v1/workbenches/${workbenchId}/library/items`, { as, body: { name: unique("item"), description: "Library config test", version: "1.0.0", ...body } });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}
function input(modelId: string, patch: Partial<SnapshotInput> = {}): SnapshotInput {
  return { model: { catalog_entry_id: modelId }, parameters: { workbench_prompt: "WORKBENCH_LAST" }, tools: [], skills: [], ...patch };
}
async function save(w: Awaited<ReturnType<typeof workbench>>, body: SnapshotInput, etag = '"0"') {
  return req("PUT", `/api/v1/workbenches/${w.id}/agent-config`, { as: w.owner, headers: { "if-match": etag }, body });
}

describe("Library-enabled schema-2 configurations (ticket 30)", () => {
  it("only an owner's snapshot save enables editor-authored skills/system prompts, in order; message templates stay out", async () => {
    const w = await workbench();
    const editor = unique("library-editor");
    const editorId = (await req("GET", "/api/v1/me", { as: editor })).json.id;
    await s.pool.query("INSERT INTO workbench_members (workbench_id,user_id,role,added_by) VALUES ($1,$2,'editor',$3)", [w.id, editorId, w.ownerId]);
    const original = await save(w, input(w.modelId));
    expect(original.status).toBe(201);
    const skill = await item(w.id, editor, { kind: "skill", body_md: "EDITOR_METHOD", allowed_tools: [] });
    const system = await item(w.id, editor, { kind: "prompt", prompt_kind: "system", body: "EDITOR_SYSTEM", variables: [] });
    const message = await item(w.id, editor, { kind: "prompt", prompt_kind: "message", body: "MESSAGE_TEMPLATE {{question}}", variables: ["question"] });
    expect((await loadRunConfiguration(s.pool, policy, original.json.id)).systemPrompt).not.toContain("EDITOR_");
    const body = input(w.modelId, { skills: [{ skill_id: skill.item_id, version: "1.0.0" }], prompts: [system, message].map((p) => ({ prompt_id: p.item_id, version: "1.0.0" })) });
    const forbidden = await req("PUT", `/api/v1/workbenches/${w.id}/agent-config`, { as: editor, headers: { "if-match": '"1"' }, body });
    expect(forbidden.status).toBe(403);
    const saved = await save(w, body, '"1"');
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    expect(saved.json.snapshot).toMatchObject({ schema: "agent-config-snapshot/2", bundles: [], prompts: [
      { prompt_id: system.item_id, kind: "system", content_sha256: system.content_sha256 },
      { prompt_id: message.item_id, kind: "message", content_sha256: message.content_sha256 },
    ] });
    const config = await loadRunConfiguration(s.pool, policy, saved.json.id);
    expect(config.systemPrompt.startsWith(PLATFORM_BASE_PROMPT)).toBe(true);
    expect(config.systemPrompt.indexOf("EDITOR_METHOD")).toBeLessThan(config.systemPrompt.indexOf("EDITOR_SYSTEM"));
    expect(config.systemPrompt.indexOf("EDITOR_SYSTEM")).toBeLessThan(config.systemPrompt.indexOf("WORKBENCH_LAST"));
    expect(config.systemPrompt).not.toContain("MESSAGE_TEMPLATE");
    expect(config.usage.systemBytes).toBe(Buffer.byteLength(config.systemPrompt, "utf8"));

    // A new prompt version changes neither the old snapshot reference nor its rendered bytes.
    const next = await req("POST", `/api/v1/library/items/${system.item_id}/versions`, { as: editor, body: { kind: "prompt", name: system.name, description: system.description, version: "2.0.0", prompt_kind: "system", body: "NEW_SYSTEM", variables: [] } });
    expect(next.status).toBe(201);
    expect((await loadRunConfiguration(s.pool, policy, saved.json.id)).systemPrompt).toBe(config.systemPrompt);
    const withdrawn = await req("POST", `/api/v1/library/items/${system.item_id}/versions/1.0.0/withdraw`, { as: editor });
    expect(withdrawn.status).toBe(200);
    await expect(loadRunConfiguration(s.pool, policy, saved.json.id)).rejects.toThrow(/withdrawn/);
    const session = await req("POST", "/api/v1/sessions", { as: w.owner, body: { workbench_id: w.id } });
    const send = await req("POST", `/api/v1/sessions/${session.json.id}/messages`, { as: w.owner, body: { text: "hello" } });
    expect(send.status).toBe(422);
    expect(send.json.code).toBe("config_invalid");
    const history = await req("GET", `/api/v1/agent-config-versions/${saved.json.id}`, { as: w.owner });
    expect(history.json.snapshot).toEqual(saved.json.snapshot);
  });

  it("rejects another workbench's skills and prompts without exposing their contents", async () => {
    const a = await workbench();
    const b = await workbench();
    const skill = await item(a.id, a.owner, { kind: "skill", body_md: "SECRET_METHOD" });
    const prompt = await item(a.id, a.owner, { kind: "prompt", prompt_kind: "system", body: "SECRET_PROMPT" });
    const denied = await save(b, input(b.modelId, { skills: [{ skill_id: skill.item_id, version: "1.0.0" }], prompts: [{ prompt_id: prompt.item_id, version: "1.0.0" }] }));
    expect(denied.status).toBe(422);
    expect(denied.json.code).toBe("config_invalid");
    expect(JSON.stringify(denied.json)).not.toMatch(/SECRET_METHOD|SECRET_PROMPT/);
    expect(denied.json.details.problems.join(" ")).toMatch(/unknown skill version/);
    expect(denied.json.details.problems.join(" ")).toMatch(/unknown prompt version/);
  });

  it("reads and resolves schema-1 history unchanged, and saves subsequent versions as schema 2", async () => {
    const w = await workbench();
    const skill = await item(w.id, w.owner, { kind: "skill", body_md: "LEGACY_SKILL_CONTENT" });
    const legacy = { ...await buildSnapshot(s.pool, policy, w.id, input(w.modelId, { skills: [{ skill_id: skill.item_id, version: "1.0.0" }] })), schema: "agent-config-snapshot/1" };
    delete legacy.prompts;
    delete legacy.bundles;
    const id = crypto.randomUUID();
    await s.pool.query("INSERT INTO agent_config_versions (id,workbench_id,version,snapshot,snapshot_sha256,created_by) VALUES ($1,$2,1,$3::jsonb,$4,$5)", [id, w.id, JSON.stringify(legacy), "0".repeat(64), w.ownerId]);
    const read = await req("GET", `/api/v1/agent-config-versions/${id}`, { as: w.owner });
    expect(read.json.snapshot).toEqual(legacy);
    const loaded = await loadRunConfiguration(s.pool, policy, id);
    expect(loaded.snapshot).toEqual(legacy);
    expect(loaded.systemPrompt.startsWith(PLATFORM_BASE_PROMPT)).toBe(true);
    expect(loaded.systemPrompt).toContain("LEGACY_SKILL_CONTENT");
    expect(loaded.snapshot.skills[0]!.content_sha256).toBe(skill.content_sha256);
    const next = await save(w, input(w.modelId));
    expect(next.status).toBe(201);
    expect(next.json.version).toBe(2);
    expect(next.json.snapshot.schema).toBe("agent-config-snapshot/2");
  });

  it("checks prompt checksums and kinds at resolution, and withdrawal also blocks referenced message templates", async () => {
    const w = await workbench();
    const prompt = await item(w.id, w.owner, { kind: "prompt", prompt_kind: "message", body: "ONLY_A_TEMPLATE {{question}}", variables: ["question"] });
    const body = input(w.modelId, { prompts: [{ prompt_id: prompt.item_id, version: "1.0.0" }] });
    const valid = await buildSnapshot(s.pool, policy, w.id, body);
    for (const [index, patch] of [{ content_sha256: "0".repeat(64) }, { kind: "system" }].entries()) {
      const forged = { ...valid, prompts: [{ ...valid.prompts![0], ...patch }] };
      const id = crypto.randomUUID();
      await s.pool.query("INSERT INTO agent_config_versions (id,workbench_id,version,snapshot,snapshot_sha256,created_by) VALUES ($1,$2,$3,$4::jsonb,$5,$6)", [id, w.id, index + 1, JSON.stringify(forged), "0".repeat(64), w.ownerId]);
      await expect(loadRunConfiguration(s.pool, policy, id)).rejects.toThrow(/doesn't match the snapshot/);
    }
    const saved = await save(w, body);
    expect(saved.status).toBe(201);
    expect((await loadRunConfiguration(s.pool, policy, saved.json.id)).systemPrompt).not.toContain("ONLY_A_TEMPLATE");
    expect((await req("POST", `/api/v1/library/items/${prompt.item_id}/versions/1.0.0/withdraw`, { as: w.owner })).status).toBe(200);
    await expect(loadRunConfiguration(s.pool, policy, saved.json.id)).rejects.toThrow(/prompt.*withdrawn/);
    expect((await req("GET", `/api/v1/agent-config-versions/${saved.json.id}`, { as: w.owner })).json.snapshot).toEqual(saved.json.snapshot);
  });

  it("applies configurable UTF-8 prompt/system limits and model headroom, without mutating saved snapshots", async () => {
    const w = await workbench();
    const prompt = await item(w.id, w.owner, { kind: "prompt", prompt_kind: "system", body: "研究證據".repeat(10) });
    const body = input(w.modelId, { prompts: [{ prompt_id: prompt.item_id, version: "1.0.0" }] });
    const defaults = loadLibraryCaps();
    const bytes = Buffer.byteLength(prompt.body, "utf8");
    await expect(buildSnapshot(s.pool, policy, w.id, body, { ...defaults, promptMaxBytes: bytes - 1 })).rejects.toMatchObject({ code: "config_invalid" });
    const valid = await buildSnapshot(s.pool, policy, w.id, body, { ...defaults, promptMaxBytes: bytes });
    const configId = crypto.randomUUID();
    await s.pool.query("INSERT INTO agent_config_versions (id,workbench_id,version,snapshot,snapshot_sha256,created_by) VALUES ($1,$2,1,$3::jsonb,$4,$5)", [configId, w.id, JSON.stringify(valid), "0".repeat(64), w.ownerId]);
    const loaded = await loadRunConfiguration(s.pool, policy, configId);
    await expect(buildSnapshot(s.pool, policy, w.id, body, { ...defaults, systemMaxBytes: loaded.usage.systemBytes - 1 })).rejects.toMatchObject({ code: "config_invalid" });
    await expect(buildSnapshot(s.pool, policy, w.id, body, { ...defaults, systemMaxBytes: loaded.usage.systemBytes })).resolves.toMatchObject({ schema: "agent-config-snapshot/2" });
    expect((await loadRunConfiguration(s.pool, policy, configId)).snapshot).toEqual(valid);

    // A large output reserve consumes the model budget even with short prompt text.
    const entry = (await s.pool.query<CatalogModelRow>("SELECT * FROM model_catalog_entries WHERE id=$1", [w.modelId])).rows[0]!;
    const usage = configurationUsage(loaded.systemPrompt, [], { ...entry, pi_model: { ...entry.pi_model, contextWindow: 16_000 } }, {});
    expect(configurationBudgetProblems(usage, 0, defaults).join(" ")).toMatch(/50%/);
    expect(configurationBudgetProblems(loaded.usage, 33, defaults).join(" ")).toMatch(/32-tool cap/);
    expect(configurationBudgetProblems(loaded.usage, 33, { ...defaults, toolsMax: 33 })).toEqual([]);
  });
});
