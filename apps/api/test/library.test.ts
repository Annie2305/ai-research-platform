import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderSkill, renderedBytes, skillContentSha256 } from "@arp/agent-runtime";
import { loadLibraryCaps } from "../src/library/caps.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s.close(); });
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);
const prompt = (overrides: Record<string, unknown> = {}) => ({ kind: "prompt", name: unique("prompt"), description: "Evidence and report conventions", version: "1.0.0", prompt_kind: "system", body: "Keep observed facts separate from explanations.", ...overrides });
const skill = (overrides: Record<string, unknown> = {}) => ({ kind: "skill", name: unique("skill"), description: "Analysis workflow", version: "1.0.0", body_md: "Review the evidence before ranking possible causes.", text_resources: { "notes.txt": "Text resources only." }, allowed_tools: [], ...overrides });
async function workbench(as = unique("library-owner")) {
  const res = await req("POST", "/api/v1/workbenches", { as, body: { name: unique("library-wb") } });
  expect(res.status).toBe(201);
  return { as, id: res.json.id as string };
}
async function member(workbenchId: string, role: "editor" | "viewer") {
  const as = unique(`library-${role}`);
  const user = await req("GET", "/api/v1/me", { as });
  await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,$3,$2)", [workbenchId,user.json.id,role]);
  return as;
}
async function admin() {
  const as = unique("library-admin");
  await req("GET", "/api/v1/me", { as });
  await s.pool.query("UPDATE users SET is_platform_admin=true WHERE identity_provider_id=$1", [`dev:${as}`]);
  return as;
}
async function create(wb: { as: string; id: string }, body: Record<string, unknown> = prompt()) {
  const res = await req("POST", `/api/v1/workbenches/${wb.id}/library/items`, { as: wb.as, body });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}

describe("Library scope, immutable content and authorisation (ticket 30)", () => {
  it("editors author skills and system prompts; viewers read content but cannot mutate", async () => {
    const wb = await workbench();
    const editor = await member(wb.id, "editor");
    const viewer = await member(wb.id, "viewer");
    const authored = [];
    for (const body of [skill(), prompt()]) authored.push(await create({ ...wb, as: editor }, body));
    expect(authored[0].item_id).toMatch(/^ws_[a-f0-9]{32}$/);
    expect(authored[1].item_id).toMatch(/^wp_[a-f0-9]{32}$/);
    const list = await req("GET", `/api/v1/workbenches/${wb.id}/library/items`, { as: viewer });
    expect(list.status).toBe(200);
    expect(list.json.items).toEqual(expect.arrayContaining(authored));
    const item = authored[0];
    for (const [path, body] of [
      [`/workbenches/${wb.id}/library/items`, skill()],
      [`/library/items/${item.item_id}/versions`, skill({ version: "2.0.0" })],
      [`/workbenches/${wb.id}/library/items/${item.item_id}/fork`, { version: "1.0.0" }],
      [`/library/items/${item.item_id}/versions/1.0.0/withdraw`, undefined],
    ] as const) {
      const result = await req("POST", `/api/v1${path}`, { as: viewer, ...(body ? { body } : {}) });
      expect(result.status).toBe(403);
    }
  });

  it("conceals another workbench's versions and rejects cross-workbench forks even for a member of both", async () => {
    const a = await workbench();
    const b = await workbench();
    const item = await create(a);
    expect((await req("GET", `/api/v1/library/items/${item.item_id}/versions`, { as: b.as })).status).toBe(404);
    expect((await req("GET", `/api/v1/library/items/${item.item_id}/versions/1.0.0`, { as: b.as })).status).toBe(404);
    expect((await req("POST", `/api/v1/library/items/${item.item_id}/versions`, { as: b.as, body: prompt({ version: "2.0.0" }) })).status).toBe(404);
    expect((await req("POST", `/api/v1/library/items/${item.item_id}/versions/1.0.0/withdraw`, { as: b.as })).status).toBe(404);
    const me = await req("GET", "/api/v1/me", { as: a.as });
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'editor',$2)", [b.id,me.json.id]);
    expect((await req("POST", `/api/v1/workbenches/${b.id}/library/items/${item.item_id}/fork`, { as: a.as, body: { version: "1.0.0" } })).status).toBe(404);
    const list = await req("GET", `/api/v1/workbenches/${b.id}/library/items`, { as: a.as });
    expect(list.json.items.some((i: { item_id: string }) => i.item_id === item.item_id)).toBe(false);
  });

  it("only admins register platform content; forks copy exact versions and preserve their source", async () => {
    const wb = await workbench();
    expect((await req("POST", "/api/v1/library/items", { as: wb.as, body: prompt() })).status).toBe(403);
    const platform = await req("POST", "/api/v1/library/items", { as: await admin(), body: prompt({ version: "3.0.0", body: "Platform rules" }) });
    expect(platform.status).toBe(201);
    expect(platform.json.scope).toBe("platform");
    const fork = await req("POST", `/api/v1/workbenches/${wb.id}/library/items/${platform.json.item_id}/fork`, { as: wb.as, body: { version: "3.0.0" } });
    expect(fork.status, JSON.stringify(fork.json)).toBe(201);
    expect(fork.json).toMatchObject({ version: "1.0.0", body: "Platform rules", scope: "workbench", forked_from: { item_id: platform.json.item_id, version: "3.0.0" } });
    expect(fork.json.item_id).not.toBe(platform.json.item_id);
    expect((await req("POST", `/api/v1/library/items/${fork.json.item_id}/versions`, { as: wb.as, body: prompt({ version: "2.0.0", body: "Local rules" }) })).status).toBe(201);
    expect((await req("GET", `/api/v1/library/items/${platform.json.item_id}/versions/3.0.0`, { as: wb.as })).json.body).toBe("Platform rules");
    expect((await req("GET", `/api/v1/library/items/${fork.json.item_id}/versions/1.0.0`, { as: wb.as })).json.body).toBe("Platform rules");
  });

  it("new versions are immutable, keep the identity and do not silently update old content", async () => {
    const wb = await workbench();
    const item = await create(wb, skill());
    const newer = await req("POST", `/api/v1/library/items/${item.item_id}/versions`, { as: wb.as, body: skill({ version: "2.0.0", body_md: "A changed workflow" }) });
    expect(newer.status).toBe(201);
    expect(newer.json.item_id).toBe(item.item_id);
    const duplicate = await req("POST", `/api/v1/library/items/${item.item_id}/versions`, { as: wb.as, body: skill() });
    expect(duplicate.status).toBe(409);
    expect((await req("GET", `/api/v1/library/items/${item.item_id}/versions/1.0.0`, { as: wb.as })).json).toEqual(item);
    expect((await req("GET", `/api/v1/library/items/${item.item_id}/versions`, { as: wb.as })).json.items).toHaveLength(2);
    await expect(s.pool.query("UPDATE skills SET body_md='mutated' WHERE skill_id=$1", [item.item_id])).rejects.toThrow(/only status/);
  });

  it("message prompts round-trip declared variables; malformed text and invalid placeholders are rejected", async () => {
    const wb = await workbench();
    const message = await create(wb, prompt({ prompt_kind: "message", body: "Compare {{baseline}} with {{candidate}}.", variables: ["baseline","candidate"] }));
    expect(message.variables).toEqual(["baseline","candidate"]);
    expect(message.body).toBe("Compare {{baseline}} with {{candidate}}.");
    const read = await req("GET", `/api/v1/library/items/${message.item_id}/versions/1.0.0`, { as: wb.as });
    expect(read.json).toEqual(message);
    for (const body of [prompt({ body: "NUL\u0000" }), prompt({ body: "bad\ud800" }), prompt({ prompt_kind: "message", body: "{{missing}}", variables: [] }), prompt({ variables: ["not_used"] }), skill({ text_resources: { "../outside": "no" } })]) {
      const result = await req("POST", `/api/v1/workbenches/${wb.id}/library/items`, { as: wb.as, body });
      expect(result.status).toBe(422);
    }
    await expect(s.pool.query("UPDATE prompts SET body='mutated' WHERE prompt_id=$1", [message.item_id])).rejects.toThrow(/only status/);
  });

  it("uses UTF-8 bytes for prompt and skill caps and never leaves a failed identity behind", async () => {
    const wb = await workbench();
    const route = `/api/v1/workbenches/${wb.id}/library/items`;
    expect((await req("POST", route, { as: wb.as, body: prompt({ body: "x".repeat(8192) }) })).status).toBe(201);
    const rejected = await req("POST", route, { as: wb.as, body: prompt({ body: "中".repeat(2731) }) });
    expect(rejected.status).toBe(422);
    expect(rejected.json).toMatchObject({ code: "config_invalid", details: { used_bytes: 8193, max_bytes: 8192 } });
    expect((await req("POST", route, { as: wb.as, body: skill({ body_md: "x".repeat(32768) }) })).status).toBe(422);
    const identities = await s.pool.query("SELECT count(*)::int AS n FROM library_items WHERE owner_workbench_id=$1", [wb.id]);
    expect(identities.rows[0].n).toBe(1);
  });

  it("withdrawn versions stay readable and cannot be forked or modified in place", async () => {
    const wb = await workbench();
    const item = await create(wb);
    const withdrawn = await req("POST", `/api/v1/library/items/${item.item_id}/versions/1.0.0/withdraw`, { as: wb.as });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.json.status).toBe("withdrawn");
    expect((await req("GET", `/api/v1/library/items/${item.item_id}/versions/1.0.0`, { as: wb.as })).json.status).toBe("withdrawn");
    expect((await req("POST", `/api/v1/workbenches/${wb.id}/library/items/${item.item_id}/fork`, { as: wb.as, body: { version: "1.0.0" } })).status).toBe(422);
  });

  it("legacy platform skill registration participates in identities and preserves listed-workbench visibility", async () => {
    const wb = await workbench();
    const other = await workbench();
    const id = unique("listed-skill");
    const data = { skillId: id, version: "1.0.0", body: "Only for the selected workbench.", resources: {} };
    await s.pool.query("INSERT INTO skills(skill_id,version,name,description,body_md,allowed_tools,content_sha256,rendered_bytes,status,visibility) VALUES($1,'1.0.0',$1,'listed',$2,'{}',$3,$4,'approved','listed')", [id,data.body,skillContentSha256(data),renderedBytes(renderSkill(data))]);
    await s.pool.query("INSERT INTO skill_visibility(skill_id,workbench_id) VALUES($1,$2)", [id,wb.id]);
    expect((await req("GET", `/api/v1/workbenches/${wb.id}/library/items`, { as: wb.as })).json.items.some((i: { item_id: string }) => i.item_id === id)).toBe(true);
    expect((await req("GET", `/api/v1/workbenches/${other.id}/library/items`, { as: other.as })).json.items.some((i: { item_id: string }) => i.item_id === id)).toBe(false);
    expect((await req("GET", `/api/v1/library/items/${id}/versions`, { as: other.as })).status).toBe(404);
    expect((await req("GET", `/api/v1/workbenches/${wb.id}/library/items`, { as: wb.as })).json.items.some((i: { item_id: string }) => i.item_id === "mock_lookup")).toBe(true);
  });

  it("serializes concurrent identity creation; versions and withdrawal never reset the quota", async () => {
    const limited = await startServer({ libraryCaps: loadLibraryCaps({ LIBRARY_MAX_WORKBENCH_ITEMS: "2" }) });
    try {
      const wb = await workbench();
      const request = (method: string, path: string, body?: unknown) => call(limited.base, method, path, { as: wb.as, ...(body ? { body } : {}) });
      const route = `/api/v1/workbenches/${wb.id}/library/items`;
      const first = await request("POST", route, prompt());
      expect(first.status).toBe(201);
      const concurrent = await Promise.all([request("POST", route, prompt()), request("POST", route, prompt())]);
      expect(concurrent.map((r) => r.status).sort()).toEqual([201,422]);
      expect((await request("POST", `/api/v1/library/items/${first.json.item_id}/versions/1.0.0/withdraw`)).status).toBe(200);
      expect((await request("POST", route, prompt())).status).toBe(422);
      expect((await request("POST", `/api/v1/library/items/${first.json.item_id}/versions`, prompt({ version: "2.0.0" }))).status).toBe(201);
      const raised = await req("POST", route, { as: wb.as, body: prompt() });
      expect(raised.status).toBe(201); // default higher setting; no code change or data rewrite
      expect((await request("GET", `/api/v1/library/items/${first.json.item_id}/versions/1.0.0`)).json.status).toBe("withdrawn");
    } finally { await limited.close(); }
  });
});
