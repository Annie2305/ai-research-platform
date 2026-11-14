import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureDevelopmentModel } from "../src/catalog/dev-catalog.ts";
import { loadRunConfiguration } from "../src/agent-config/agent-config.ts";
import { loadLibraryCaps } from "../src/library/caps.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s?.close(); });
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, `/api/v1${path}`, opts);
const manifest = (patch = {}) => ({ skills: [], tools: [], prompts: [], ...patch });
const bundle = (contents = manifest(), patch = {}) => ({ kind: "bundle", name: unique("bundle"), description: "Test domain conventions", domain: "fixture", version: "1.0.0", manifest: contents, ...patch });
async function workbench() {
  const as = unique("bundle-owner");
  const response = await req("POST", "/workbenches", { as, body: { name: unique("bundle-wb") } });
  expect(response.status).toBe(201);
  const id = response.json.id as string;
  return { as, id, path: `/workbenches/${id}/agent-config`, input: { model: { catalog_entry_id: await ensureDevelopmentModel(s.pool) }, parameters: {}, tools: [], skills: [], prompts: [] } };
}
type Wb = Awaited<ReturnType<typeof workbench>>;
async function author(w: Wb, body = bundle()) {
  const response = await req("POST", `/workbenches/${w.id}/library/items`, { as: w.as, body });
  expect(response.status, JSON.stringify(response.json)).toBe(201);
  return response.json;
}
async function prompt(w: Wb) {
  const response = await req("POST", `/workbenches/${w.id}/library/items`, { as: w.as, body: { kind: "prompt", name: unique("bundle-prompt"), description: "Fixture instructions", version: "1.0.0", prompt_kind: "system", body: "BUNDLE_RULES" } });
  expect(response.status).toBe(201);
  return { prompt_id: response.json.item_id as string, version: "1.0.0" };
}
const apply = (w: Wb, id: string, draft?: unknown, as = w.as, version = "1.0.0") => req("POST", `/workbenches/${w.id}/library/items/${id}/apply`, { as, body: { version, ...(draft ? { draft } : {}) } });
const save = (w: Wb, body: unknown, etag = '\"0\"') => req("PUT", w.path, { as: w.as, headers: { "if-match": etag }, body });

async function member(w: Wb, role: "editor" | "viewer") {
  const as = unique(`bundle-${role}`);
  const me = await req("GET", "/me", { as });
  await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,$3,$2)", [w.id, me.json.id, role]);
  return as;
}

describe("Domain Bundles (ticket 31)", () => {
  it("applies a bundle as an unsaved draft, merges defaults, preserves the model, and saves normally", async () => {
    const w = await workbench();
    const p = await prompt(w);
    const b = await author(w, bundle(manifest({ prompts: [p], parameters: { workbench_prompt: "default" }, limits: { python: { job_timeout_s: 30 } } })));
    expect(b.item_id).toMatch(/^wb_[a-f0-9]{32}$/);
    expect(b.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await apply(w, b.item_id)).json.code).toBe("config_invalid");
    const draft = await apply(w, b.item_id, { ...w.input, parameters: { max_output_tokens: 123 } });
    expect(draft.status, JSON.stringify(draft.json)).toBe(200);
    expect(draft.json).toMatchObject({ base_etag: '\"0\"', draft: { model: w.input.model, prompts: [p], bundles: [{ bundle_id: b.item_id, version: "1.0.0" }], parameters: { max_output_tokens: 123, workbench_prompt: "default" }, limits: { python: { job_timeout_s: 30 } } } });
    expect((await req("GET", w.path, { as: w.as })).status).toBe(404);
    expect((await s.pool.query("SELECT id FROM agent_config_versions WHERE workbench_id=$1", [w.id])).rowCount).toBe(0);
    const saved = await save(w, draft.json.draft, draft.json.base_etag);
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    expect(saved.json.snapshot.bundles).toEqual([{ bundle_id: b.item_id, version: "1.0.0", customised: false }]);
    expect((await loadRunConfiguration(s.pool, { development: true, allowedOrigins: null }, saved.json.id)).systemPrompt).toContain("BUNDLE_RULES");
    const again = await apply(w, b.item_id);
    expect(again.json.base_etag).toBe('\"1\"');
    expect(again.json.draft.prompts).toEqual([p]); // no snapshot hashes/kinds leak into save input
    expect((await save(w, again.json.draft, '\"0\"')).json.code).toBe("version_conflict");
    expect((await save(w, again.json.draft, again.json.base_etag)).status).toBe(201);
  });

  it("computes customisation for removal and re-versioning, while additions and parameter edits preserve membership", async () => {
    const w = await workbench();
    const p = await prompt(w);
    const b = await author(w, bundle(manifest({ prompts: [p] })));
    const draft = (await apply(w, b.item_id, w.input)).json.draft;
    const newer = await req("POST", `/library/items/${p.prompt_id}/versions`, { as: w.as, body: { kind: "prompt", name: "Revised", description: "Fixture", version: "2.0.0", prompt_kind: "system", body: "NEW_RULES" } });
    expect(newer.status).toBe(201);
    for (const [i, patch] of [{ prompts: [] }, { prompts: [{ ...p, version: "2.0.0" }] }, { prompts: [p, await prompt(w)], parameters: { workbench_prompt: "edited" } }].entries()) {
      const saved = await save(w, { ...draft, ...patch }, `"${i}"`);
      expect(saved.status, JSON.stringify(saved.json)).toBe(201);
      expect(saved.json.snapshot.bundles[0].customised).toBe(i !== 2);
    }
    expect((await save(w, { ...draft, bundles: [{ bundle_id: b.item_id, version: "1.0.0", customised: false }] }, '\"3\"')).status).toBe(422);
    expect((await save(w, { ...draft, bundles: [draft.bundles[0], draft.bundles[0]] }, '\"3\"')).json.code).toBe("config_invalid");
  });

  it("registers only approved, visible references and forbids models and nested bundles", async () => {
    const w = await workbench();
    const other = await workbench();
    const p = await prompt(w);
    const cross = await req("POST", `/workbenches/${other.id}/library/items`, { as: other.as, body: bundle(manifest({ prompts: [p] })) });
    expect(cross.json.code).toBe("config_invalid");
    await req("POST", `/library/items/${p.prompt_id}/versions/1.0.0/withdraw`, { as: w.as });
    for (const contents of [manifest({ prompts: [p] }), manifest({ skills: [{ skill_id: "missing", version: "1.0.0" }] }), manifest({ tools: [{ tool_id: "missing", version: "1.0.0" }] })]) {
      expect((await req("POST", `/workbenches/${w.id}/library/items`, { as: w.as, body: bundle(contents) })).json.code).toBe("config_invalid");
    }
    for (const contents of [manifest({ model: w.input.model }), manifest({ bundles: [] })]) {
      expect((await req("POST", `/workbenches/${w.id}/library/items`, { as: w.as, body: bundle(contents) })).json.code).toBe("validation_failed");
    }
    expect((await s.pool.query("SELECT item_id FROM library_items WHERE owner_workbench_id=$1 AND kind='bundle'", [w.id])).rowCount).toBe(0);
  });

  it("enforces platform and workbench authorisation, including editor creation but owner-only apply", async () => {
    const w = await workbench();
    const editor = await member(w, "editor");
    const viewer = await member(w, "viewer");
    expect((await req("POST", "/library/items", { as: editor, body: bundle() })).status).toBe(403);
    const b = await author({ ...w, as: editor });
    expect((await apply(w, b.item_id, w.input, editor)).status).toBe(403);
    expect((await apply(w, b.item_id, w.input, viewer)).status).toBe(403);
    expect((await req("POST", `/workbenches/${w.id}/library/items`, { as: viewer, body: bundle() })).status).toBe(403);
    const other = await workbench();
    expect((await req("GET", `/library/items/${b.item_id}/versions/1.0.0`, { as: other.as })).status).toBe(404);
    expect((await apply(other, b.item_id, other.input)).json.code).toBe("config_invalid");
    expect((await save(other, { ...other.input, bundles: [{ bundle_id: b.item_id, version: "1.0.0" }] })).json.code).toBe("config_invalid");
    const me = await req("GET", "/me", { as: w.as });
    await s.pool.query("UPDATE users SET is_platform_admin=true WHERE id=$1", [me.json.id]);
    const local = await prompt(w);
    expect((await req("POST", "/library/items", { as: w.as, body: bundle(manifest({ prompts: [local] })) })).json.code).toBe("config_invalid");
    const platform = await req("POST", "/library/items", { as: w.as, body: bundle(manifest({ tools: [{ tool_id: "mock_lookup", version: "1.0.0" }] })) });
    expect(platform.status, JSON.stringify(platform.json)).toBe(201);
    expect(platform.json.scope).toBe("platform");
    expect((await apply(other, platform.json.item_id, other.input)).status).toBe(200);
  });

  it("publishes immutable updates without changing any saved configuration or run", async () => {
    const w = await workbench();
    const p = await prompt(w);
    const b = await author(w, bundle(manifest({ prompts: [p] })));
    const draft = (await apply(w, b.item_id, w.input)).json.draft;
    const saved = await save(w, draft);
    const session = await req("POST", "/sessions", { as: w.as, body: { workbench_id: w.id } });
    const run = await req("POST", `/sessions/${session.json.id}/messages`, { as: w.as, body: { text: "Use the bundle" } });
    expect(run.status).toBe(202);
    // Only the run's configuration reference: a worker from another test file shares the queue and may move its status.
    const runConfig = "SELECT id, session_id, agent_config_version_id, created_at FROM agent_runs WHERE id=$1";
    const runBefore = (await s.pool.query(runConfig, [run.json.id])).rows[0];
    for (const version of ["1.10.0", "1.9.0", "0.9.0"]) {
      expect((await req("POST", `/library/items/${b.item_id}/versions`, { as: w.as, body: bundle(manifest(), { version }) })).status).toBe(201);
    }
    expect((await req("GET", `${w.path}/bundle-updates`, { as: w.as })).json.items).toEqual([{ bundle_id: b.item_id, version: "1.0.0", latest_version: "1.10.0", update_available: true }]);
    expect((await req("GET", w.path, { as: w.as })).json).toEqual(saved.json);
    expect((await req("GET", `/agent-config-versions/${saved.json.id}`, { as: w.as })).json).toEqual(saved.json);
    expect((await s.pool.query(runConfig, [run.json.id])).rows[0]).toEqual(runBefore);
    expect(runBefore.agent_config_version_id).toBe(saved.json.id);
    expect((await req("POST", `/library/items/${b.item_id}/versions`, { as: w.as, body: bundle() })).status).toBe(409);
    await expect(s.pool.query("UPDATE domain_bundles SET manifest='{}' WHERE bundle_id=$1", [b.item_id])).rejects.toThrow(/only status/);
    expect((await req("GET", `/library/items/${b.item_id}/versions/1.0.0`, { as: w.as })).json).toEqual(b);
    await req("POST", `/library/items/${b.item_id}/versions/1.10.0/withdraw`, { as: w.as });
    expect((await req("GET", `${w.path}/bundle-updates`, { as: w.as })).json.items[0].latest_version).toBe("1.9.0");
    const updated = await apply(w, b.item_id, undefined, w.as, "1.9.0");
    expect(updated.json.draft.bundles).toEqual([{ bundle_id: b.item_id, version: "1.9.0" }]);
    expect((await save(w, updated.json.draft, '\"1\"')).status).toBe(201);
    expect((await req("GET", `${w.path}/bundle-updates`, { as: w.as })).json.items[0].update_available).toBe(false);
  });

  it("keeps both applied bundles, rejects tool-name collisions, and never persists failed drafts", async () => {
    const w = await workbench();
    const first = await author(w, bundle(manifest({ tools: [{ tool_id: "mock_lookup", version: "1.0.0" }] })));
    const second = await author(w, bundle(manifest({ prompts: [await prompt(w)] })));
    const d1 = (await apply(w, first.item_id, w.input)).json.draft;
    const d2 = await apply(w, second.item_id, d1);
    expect(d2.status).toBe(200);
    expect(d2.json.draft.bundles).toHaveLength(2);
    const saved = await save(w, d2.json.draft);
    expect(saved.json.snapshot.bundles.map((b: { customised: boolean }) => b.customised)).toEqual([false, false]);
    // Two individually valid builtin identities can have the same exposed name.
    const alias = `alias_${Math.random().toString(36).slice(2, 12)}`;
    await s.pool.query(`INSERT INTO tool_definitions(tool_id,version,kind,name,description,input_schema,required_permission,replay,timeout_ms,status)
      SELECT $1,version,kind,name,description,input_schema,required_permission,replay,timeout_ms,status FROM tool_definitions WHERE tool_id='mock_lookup' AND version='1.0.0'`, [alias]);
    const colliding = await author(w, bundle(manifest({ tools: [{ tool_id: alias, version: "1.0.0" }] })));
    const denied = await apply(w, colliding.item_id);
    expect(denied.status).toBe(422);
    expect(denied.json.code).toBe("config_invalid");
    expect(denied.json.details.problems.join(" ")).toMatch(/duplicate name/);
    expect((await req("GET", w.path, { as: w.as })).json).toEqual(saved.json);
    await req("POST", `/library/items/${second.item_id}/versions/1.0.0/withdraw`, { as: w.as });
    expect((await apply(w, second.item_id)).json.code).toBe("config_invalid");
    expect((await save(w, d2.json.draft, '\"1\"')).json.code).toBe("config_invalid");
    expect((await loadRunConfiguration(s.pool, { development: true, allowedOrigins: null }, saved.json.id)).snapshot).toEqual(saved.json.snapshot);
  });

  it("validates skill dependencies and scope independently of the registering admin", async () => {
    const w = await workbench();
    const me = await req("GET", "/me", { as: w.as });
    await s.pool.query("UPDATE users SET is_platform_admin=true WHERE id=$1", [me.json.id]);
    const skill = await req("POST", "/library/items", { as: w.as, body: {
      kind: "skill", name: unique("bundle-skill"), description: "Tool dependency", version: "1.0.0", body_md: "Use lookup for evidence.", allowed_tools: ["mock_lookup"],
    } });
    expect(skill.status).toBe(201);
    const ref = { skill_id: skill.json.item_id, version: "1.0.0" };
    expect((await req("POST", "/library/items", { as: w.as, body: bundle(manifest({ skills: [ref] })) })).json.code).toBe("config_invalid");
    const contents = manifest({ skills: [ref], tools: [{ tool_id: "mock_lookup", version: "1.0.0" }] });
    const registered = await req("POST", "/library/items", { as: w.as, body: bundle(contents) });
    expect(registered.status, JSON.stringify(registered.json)).toBe(201);
    const applied = await apply(w, registered.json.item_id, w.input);
    expect(applied.status).toBe(200);
    const saved = await save(w, applied.json.draft);
    expect(saved.json.snapshot.skills[0]).toMatchObject(ref);
    expect(saved.json.snapshot.bundles[0].customised).toBe(false);
    const removed = await save(w, { ...applied.json.draft, skills: [] }, '"1"');
    expect(removed.json.snapshot.bundles[0].customised).toBe(true);
    // Legacy restricted platform skills cannot be laundered through an all-workbench bundle.
    const restricted = unique("restricted");
    await s.pool.query(`INSERT INTO skills(skill_id,version,name,description,body_md,allowed_tools,content_sha256,rendered_bytes,status,visibility)
      SELECT $1,version,name,description,body_md,allowed_tools,content_sha256,rendered_bytes,status,'listed' FROM skills WHERE skill_id=$2`, [restricted, ref.skill_id]);
    await s.pool.query("INSERT INTO skill_visibility(skill_id,workbench_id) VALUES($1,$2)", [restricted, w.id]);
    const denied = await req("POST", "/library/items", { as: w.as, body: bundle(manifest({ skills: [{ skill_id: restricted, version: "1.0.0" }], tools: contents.tools })) });
    expect(denied.json.code).toBe("config_invalid");
    expect((await req("GET", `/workbenches/${w.id}/library/items`, { as: w.as })).json.items.some((i: { item_id: string }) => i.item_id === registered.json.item_id)).toBe(true);
  });

  it("counts bundle identities toward the existing quota but not new versions or apply", async () => {
    const w = await workbench();
    const limited = await startServer({ libraryCaps: loadLibraryCaps({ LIBRARY_MAX_WORKBENCH_ITEMS: "1" }) });
    try {
      const post = (path: string, body: unknown) => call(limited.base, "POST", `/api/v1${path}`, { as: w.as, body });
      const first = await post(`/workbenches/${w.id}/library/items`, bundle());
      expect(first.status).toBe(201);
      expect((await post(`/workbenches/${w.id}/library/items`, bundle())).json.code).toBe("config_invalid");
      expect((await post(`/library/items/${first.json.item_id}/versions`, bundle(manifest(), { version: "2.0.0" }))).status).toBe(201);
      expect((await post(`/workbenches/${w.id}/library/items/${first.json.item_id}/apply`, { version: "1.0.0", draft: w.input })).status).toBe(200);
    } finally { await limited.close(); }
  });
});
