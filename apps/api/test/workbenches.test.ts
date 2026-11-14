import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEV_SEED } from "@arp/shared-types";
import { seedDev } from "../src/db/dev-seed.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

/** HTTP seam (ADR-006 seam 1): identity, workbenches and membership authorisation against real PostgreSQL. */

let s: TestServer;
beforeAll(async () => {
  s = await startServer();
});
afterAll(async () => {
  await s.close();
});

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);

async function createWorkbench(as: string, name = unique("WB")) {
  const res = await req("POST", "/api/v1/workbenches", { as, body: { name } });
  expect(res.status).toBe(201);
  return res.json as { id: string; name: string; my_role: string };
}

async function addMember(workbenchId: string, subject: string, role: "owner" | "editor" | "viewer") {
  const me = await req("GET", "/api/v1/me", { as: subject });
  await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, $3, $2)", [workbenchId, me.json.id, role]);
}

describe("identity (dev auth)", () => {
  it("returns the caller, provisioning a new dev identity on first use", async () => {
    const subject = unique("alice");
    const res = await req("GET", "/api/v1/me", { as: subject, headers: { "x-dev-user-name": "Alice Example" } });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ id: expect.stringMatching(UUID_V7), display_name: "Alice Example", is_platform_admin: false });
    const again = await req("GET", "/api/v1/me", { as: subject });
    expect(again.json.id).toBe(res.json.id);
  });

  it("rejects a request without an identity with 401 unauthenticated", async () => {
    const res = await req("GET", "/api/v1/workbenches");
    expect(res.status).toBe(401);
    expect(res.json.code).toBe("unauthenticated");
  });

  it("rejects a disabled account", async () => {
    const subject = unique("disabled");
    await req("GET", "/api/v1/me", { as: subject });
    await s.pool.query("UPDATE users SET status = 'disabled' WHERE identity_provider_id = $1", [`dev:${subject}`]);
    expect((await req("GET", "/api/v1/me", { as: subject })).status).toBe(401);
  });
});

describe("workbenches (AC-01, PR-1.1, PR-1.2)", () => {
  it("only owners can remove a workbench; deletion preserves records and conceals subsequent access", async () => {
    const owner = unique("delete-owner");
    const wb = await createWorkbench(owner);
    for (const role of ["editor", "viewer"] as const) {
      const member = unique(role);
      await addMember(wb.id, member, role);
      expect((await req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: member })).status).toBe(403);
    }
    expect((await req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: unique("stranger") })).status).toBe(404);
    expect((await req("DELETE", "/api/v1/workbenches/not-a-uuid", { as: owner })).status).toBe(404);
    expect((await req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: owner })).status).toBe(204);
    expect((await req("GET", `/api/v1/workbenches/${wb.id}`, { as: owner })).status).toBe(404);
    expect((await req("PATCH", `/api/v1/workbenches/${wb.id}`, { as: owner, body: { name: "Cannot resurrect" } })).status).toBe(404);
    expect((await req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: owner })).status).toBe(404);
    expect((await req("GET", "/api/v1/workbenches", { as: owner })).json.items).toEqual([]);
    expect((await req("POST", "/api/v1/sessions", { as: owner, body: { workbench_id: wb.id } })).status).toBe(404);
    expect((await s.pool.query("SELECT deleted_at FROM workbenches WHERE id=$1", [wb.id])).rows[0].deleted_at).toBeInstanceOf(Date);
    expect((await s.pool.query("SELECT 1 FROM workbench_members WHERE workbench_id=$1", [wb.id])).rowCount).toBe(3);
  });

  it("refuses deletion during a queued run, then hides retained chat/configuration history after removal", async () => {
    const owner = unique("busy-owner");
    const wb = await createWorkbench(owner);
    const user = await req("GET", "/api/v1/me", { as: owner });
    await ensureDevelopmentConfig(s.pool, wb.id, user.json.id);
    const session = await req("POST", "/api/v1/sessions", { as: owner, body: { workbench_id: wb.id } });
    const run = await req("POST", `/api/v1/sessions/${session.json.id}/messages`, { as: owner, body: { text: "Synthetic queued run" } });
    expect(run.status).toBe(202);
    const deletion = await req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: owner });
    expect(deletion.status).toBe(409);
    expect(deletion.json.code).toBe("run_active");
    await s.pool.query("UPDATE agent_runs SET status='running', started_at=now() WHERE id=$1", [run.json.id]);
    expect((await req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: owner })).status).toBe(409);
    await s.pool.query("UPDATE agent_runs SET status='cancelled', ended_at=now() WHERE id=$1", [run.json.id]);
    expect((await req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: owner })).status).toBe(204);
    expect((await req("GET", `/api/v1/sessions/${session.json.id}`, { as: owner })).status).toBe(404);
    expect((await req("GET", `/api/v1/workbenches/${wb.id}/agent-config`, { as: owner })).status).toBe(404);
    expect((await req("POST", `/api/v1/sessions/${session.json.id}/messages`, { as: owner, body: { text: "After deletion" } })).status).toBe(404);
    expect((await s.pool.query("SELECT 1 FROM agent_runs WHERE id=$1", [run.json.id])).rowCount).toBe(1);
  });

  it("serializes deletion against message admission so a deleted workbench cannot acquire a new run", async () => {
    const owner = unique("delete-race");
    const wb = await createWorkbench(owner);
    const user = await req("GET", "/api/v1/me", { as: owner });
    await ensureDevelopmentConfig(s.pool, wb.id, user.json.id);
    const session = await req("POST", "/api/v1/sessions", { as: owner, body: { workbench_id: wb.id } });
    const [deletion, admission] = await Promise.all([
      req("DELETE", `/api/v1/workbenches/${wb.id}`, { as: owner }),
      req("POST", `/api/v1/sessions/${session.json.id}/messages`, { as: owner, body: { text: "Concurrent admission" } }),
    ]);
    expect([[204, 404], [409, 202]]).toContainEqual([deletion.status, admission.status]);
  });
  it("creates a workbench with the caller as owner", async () => {
    const owner = unique("owner");
    const res = await req("POST", "/api/v1/workbenches", { as: owner, body: { name: "  Underfill study  " } });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ id: expect.stringMatching(UUID_V7), name: "Underfill study", my_role: "owner", current_agent_config_version_id: null, settings: {} });
    expect(new Date(res.json.created_at).toISOString()).toBe(res.json.created_at);
  });

  it("gets a workbench by ID", async () => {
    const owner = unique("owner");
    const wb = await createWorkbench(owner);
    const res = await req("GET", `/api/v1/workbenches/${wb.id}`, { as: owner });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id: wb.id, name: wb.name, my_role: "owner" });
  });

  it("lists only the caller's workbenches, each with the caller's role", async () => {
    const a = unique("a");
    const b = unique("b");
    const mine = await createWorkbench(a);
    const theirs = await createWorkbench(b);
    const shared = await createWorkbench(b);
    await addMember(shared.id, a, "viewer");

    const res = await req("GET", "/api/v1/workbenches", { as: a });
    expect(res.status).toBe(200);
    expect(res.json.next_cursor).toBeNull();
    const items = res.json.items as { id: string; my_role: string }[];
    expect(items.map((w) => [w.id, w.my_role])).toEqual([
      [mine.id, "owner"],
      [shared.id, "viewer"],
    ]);
    expect(items.some((w) => w.id === theirs.id)).toBe(false);
  });

  it("renames without changing the ID, and replaces settings", async () => {
    const owner = unique("owner");
    const wb = await createWorkbench(owner, "Before");
    const renamed = await req("PATCH", `/api/v1/workbenches/${wb.id}`, { as: owner, body: { name: "After" } });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toMatchObject({ id: wb.id, name: "After", my_role: "owner" });

    const settings = await req("PATCH", `/api/v1/workbenches/${wb.id}`, { as: owner, body: { settings: { colour: "teal" } } });
    expect(settings.json).toMatchObject({ id: wb.id, name: "After", settings: { colour: "teal" } });
    expect((await req("GET", `/api/v1/workbenches/${wb.id}`, { as: owner })).json.name).toBe("After");
  });

  it("paginates the listing with a cursor", async () => {
    const owner = unique("pager");
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await createWorkbench(owner)).id);
    const first = await req("GET", "/api/v1/workbenches?limit=2", { as: owner });
    expect(first.json.items.map((w: { id: string }) => w.id)).toEqual(ids.slice(0, 2));
    expect(typeof first.json.next_cursor).toBe("string");
    const second = await req("GET", `/api/v1/workbenches?limit=2&cursor=${first.json.next_cursor}`, { as: owner });
    expect(second.json.items.map((w: { id: string }) => w.id)).toEqual(ids.slice(2));
    expect(second.json.next_cursor).toBeNull();
  });
});

describe("membership authorisation (AR-11.3, ADR-007)", () => {
  it("returns not_found, never forbidden, to a non-member on get and rename", async () => {
    const owner = unique("owner");
    const stranger = unique("stranger");
    const wb = await createWorkbench(owner, "Private");
    for (const [method, body] of [["GET", undefined], ["PATCH", { name: "Hijacked" }]] as const) {
      const res = await req(method, `/api/v1/workbenches/${wb.id}`, { as: stranger, body });
      expect(res.status).toBe(404);
      expect(res.json).toMatchObject({ code: "not_found", request_id: res.headers.get("x-request-id") });
    }
    expect((await req("GET", `/api/v1/workbenches/${wb.id}`, { as: owner })).json.name).toBe("Private");
  });

  it("answers a non-existent or malformed ID exactly like an inaccessible one", async () => {
    const who = unique("who");
    for (const id of ["00000000-0000-0000-0000-000000000000", "not-a-uuid"]) {
      const res = await req("GET", `/api/v1/workbenches/${id}`, { as: who });
      expect(res.status).toBe(404);
      expect(res.json.code).toBe("not_found");
    }
  });

  it("lets a viewer or editor read but not rename (403 forbidden: the workbench is readable)", async () => {
    const owner = unique("owner");
    const wb = await createWorkbench(owner, "Team");
    for (const role of ["viewer", "editor"] as const) {
      const member = unique(role);
      await addMember(wb.id, member, role);
      expect((await req("GET", `/api/v1/workbenches/${wb.id}`, { as: member })).json.my_role).toBe(role);
      const res = await req("PATCH", `/api/v1/workbenches/${wb.id}`, { as: member, body: { name: "Renamed" } });
      expect(res.status).toBe(403);
      expect(res.json.code).toBe("forbidden");
    }
  });

  it("dev seed: the researcher owns CoWoS-AP6, views Shared Methods and can't see CoWoS-AP3", async () => {
    await seedDev(s.pool);
    await seedDev(s.pool); // idempotent
    const { users: U, workbenches: W } = DEV_SEED;
    const list = await req("GET", "/api/v1/workbenches", { as: U.researcher.subject });
    expect(list.json.items.map((w: { name: string; my_role: string }) => [w.name, w.my_role])).toEqual([
      [W.ap6.name, "owner"],
      [W.methods.name, "viewer"],
    ]);
    expect((await req("GET", `/api/v1/workbenches/${W.ap3.id}`, { as: U.researcher.subject })).status).toBe(404);
    expect((await req("GET", "/api/v1/me", { as: U.researcher.subject })).json.id).toBe(U.researcher.id);
  });
});

describe("validation and the error envelope (AR-11.3)", () => {
  const cases: [string, Parameters<typeof call>[3]][] = [
    ["an empty name", { body: { name: "" } }],
    ["a whitespace-only name", { body: { name: "   " } }],
    ["a name over 120 characters", { body: { name: "x".repeat(121) } }],
    ["a missing name", { body: {} }],
    ["an unknown property", { body: { name: "ok", colour: "red" } }],
    ["a non-string name", { body: { name: 42 } }],
    ["malformed JSON", { rawBody: "{", headers: { "content-type": "application/json" } }],
    ["a short Idempotency-Key", { body: { name: "ok" }, headers: { "idempotency-key": "short" } }],
  ];
  for (const [label, opts] of cases) {
    it(`rejects ${label} with 422 validation_failed`, async () => {
      const res = await req("POST", "/api/v1/workbenches", { as: unique("v"), ...opts });
      expect(res.status).toBe(422);
      expect(res.json).toMatchObject({ code: "validation_failed", message: expect.any(String), request_id: res.headers.get("x-request-id") });
    });
  }

  it("rejects an empty PATCH and a bad limit or cursor with 422", async () => {
    const owner = unique("owner");
    const wb = await createWorkbench(owner);
    expect((await req("PATCH", `/api/v1/workbenches/${wb.id}`, { as: owner, body: {} })).status).toBe(422);
    for (const q of ["limit=0", "limit=201", "limit=abc", "cursor=bogus"]) {
      const res = await req("GET", `/api/v1/workbenches?${q}`, { as: owner });
      expect(res.status, q).toBe(422);
      expect(res.json.code).toBe("validation_failed");
    }
  });

  it("rejects a non-JSON body with 415 unsupported_media_type", async () => {
    const res = await req("POST", "/api/v1/workbenches", { as: unique("v"), rawBody: "name=x", headers: { "content-type": "text/plain" } });
    expect(res.status).toBe(415);
    expect(res.json.code).toBe("unsupported_media_type");
  });

  it("answers an unknown route with 404 not_found in the envelope", async () => {
    const res = await req("GET", "/api/v1/no-such-route", { as: unique("v") });
    expect(res.status).toBe(404);
    expect(res.json).toMatchObject({ code: "not_found", request_id: res.headers.get("x-request-id") });
  });
});

describe("request IDs (AR-11.1)", () => {
  it("puts X-Request-Id on every response, success or error", async () => {
    const owner = unique("rid");
    const wb = await createWorkbench(owner);
    const responses = [
      await req("GET", "/healthz"),
      await req("GET", "/api/v1/me", { as: owner }),
      await req("GET", "/api/v1/workbenches", { as: owner }),
      await req("POST", "/api/v1/workbenches", { as: owner, body: { name: unique("n") } }),
      await req("PATCH", `/api/v1/workbenches/${wb.id}`, { as: owner, body: { name: "x" } }),
      await req("GET", "/api/v1/workbenches"), // 401
      await req("GET", `/api/v1/workbenches/${wb.id}`, { as: unique("stranger") }), // 404
      await req("POST", "/api/v1/workbenches", { as: owner, body: {} }), // 422
      await req("GET", "/nowhere"), // 404 route
    ];
    const ids = responses.map((r) => r.headers.get("x-request-id"));
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of responses.filter((x) => x.status >= 400)) expect(r.json.request_id).toBe(r.headers.get("x-request-id"));
  });

  it("keeps a safe inbound X-Request-Id and replaces an unsafe one", async () => {
    const kept = await req("GET", "/healthz", { headers: { "x-request-id": "trace-abc.123" } });
    expect(kept.headers.get("x-request-id")).toBe("trace-abc.123");
    const replaced = await req("GET", "/api/v1/me", { headers: { "x-request-id": "bad id with spaces" } });
    expect(replaced.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(replaced.json.request_id).toBe(replaced.headers.get("x-request-id"));
  });
});
