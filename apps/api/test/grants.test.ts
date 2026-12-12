import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildContentApp } from "../src/app.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { DEV_LINEAGE_REDACTION_KEY } from "../src/config.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { WorkbenchEvents } from "../src/events/workbench-events.ts";
import { Files } from "../src/files/files.ts";
import { fileTool, type FileToolId } from "../src/files/tools.ts";
import { ApiProblem } from "../src/errors.ts";
import { uuidv7 } from "../src/ids.ts";
import { Lineage } from "../src/lineage/lineage.ts";
import { loadCapabilities, storeCapabilities } from "../src/simulation/simulations.ts";
import type { Simulator } from "../src/simulation/simulator.ts";
import { simulationTool } from "../src/simulation/tools.ts";
import { Simulations } from "../src/simulation/simulations.ts";
import { SimulationWorker } from "../src/simulation/worker.ts";
import { createDatabase, dropDatabase } from "../scripts/local-postgres.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * Ticket 25 (ADR-009, ADR-020, PR-9, AC-11, AC-17): read-only grants of files and folders, revocation at the next
 * access check on every path, `not_found` without a grant, and redacted lineage across the workbench boundary.
 *
 * Runs on its own database: it records simulator capabilities and runs a simulation job-worker pass, which claims
 * every due job in its database.
 */

let s: TestServer;
let pool: pg.Pool;
let content: FastifyInstance;
let contentBase: string;
let serverUrl: string;
const dbName = `arp_test_grants_${process.pid}_${Date.now().toString(36)}`;

beforeAll(async () => {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  serverUrl = url.toString().replace(/\/+$/, "");
  const databaseUrl = await createDatabase(serverUrl, dbName);
  const setupPool = createPool(databaseUrl);
  await migrateUp(setupPool);
  await setupPool.end();
  s = await startServer({ databaseUrl });
  pool = s.pool;
  content = buildContentApp({ pool, content: { contentOrigin: "http://localhost:8081", appOrigin: "http://localhost:3000" } });
  await content.listen({ host: "127.0.0.1", port: 0 });
  contentBase = `http://127.0.0.1:${(content.server.address() as AddressInfo).port}`;
  await storeCapabilities(pool, {
    simulator: "grants-test", simulator_version: "1.0.0", contract_version: "1.0.2", supports_cancel: true,
    parameters_schema: { type: "object" }, accepted_inputs: [{ name: "layout", media_types: [], required: true }],
  });
}, 60_000);
afterAll(async () => {
  await content?.close();
  await s?.close();
  await dropDatabase(serverUrl, dbName).catch((e) => console.error("drop grants test database:", e));
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

interface Bench { as: string; userId: string; id: string }
async function bench(prefix: string): Promise<Bench> {
  const as = unique(prefix);
  const userId = (await call(s.base, "GET", "/api/v1/me", { as })).json.id as string;
  const id = (await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique(prefix) } })).json.id as string;
  return { as, userId, id };
}
async function upload(w: Bench, path: string, bytes: Buffer | string) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([typeof bytes === "string" ? bytes : new Uint8Array(bytes)]), "x");
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  expect(res.status).toBe(201);
  return (await res.json()) as { file_id: string; id: string; version: number };
}
const folderOf = async (w: Bench, fileId: string) => (await call(s.base, "GET", `/api/v1/files/${fileId}`, { as: w.as })).json.folder_id as string;
async function grant(owner: Bench, resource: { type: "file" | "folder"; id: string }, grantee: { type: "user" | "workbench"; id: string }) {
  const r = await call(s.base, "POST", "/api/v1/resource-grants", { as: owner.as, body: { resource_type: resource.type, resource_id: resource.id, grantee_type: grantee.type, grantee_id: grantee.id, permission: "read" } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json as { id: string };
}
const revoke = async (owner: Bench, grantId: string) => expect((await call(s.base, "DELETE", `/api/v1/resource-grants/${grantId}`, { as: owner.as })).status).toBe(204);
async function tool(w: Bench, name: FileToolId, args: Record<string, unknown>) {
  const r = await fileTool(name, { files: new Files(pool), userId: w.userId, workbenchId: w.id }).execute(args, { toolCallId: unique("call"), signal: undefined });
  return r as { isError?: boolean; details: Record<string, any> };
}
const auditEvents = async (action: string, resourceId: string) =>
  (await pool.query("SELECT outcome, actor_user_id, workbench_id, resource_type, details FROM audit_events WHERE action = $1 AND resource_id = $2", [action, resourceId])).rows;

describe("read-only grants (ADR-009, PR-9)", () => {
  it("a folder grant covers files added later; only read on files or folders can be granted, by owners", async () => {
    const a = await bench("g-owner"), b = await bench("g-grantee"), c = await bench("g-outsider");
    const first = await upload(a, "/shared/one.csv", "x,y\n1,2\n");
    const folder = await folderOf(a, first.file_id);
    const g = await grant(a, { type: "folder", id: folder }, { type: "workbench", id: b.id });
    expect(g).toMatchObject({ owner_workbench_id: a.id, resource_type: "folder", resource_id: folder, grantee_type: "workbench", grantee_id: b.id, permission: "read", revoked_at: null });
    expect(await auditEvents("grant.create", g.id)).toMatchObject([{ outcome: "success", actor_user_id: a.userId, workbench_id: a.id, resource_type: "grant", details: expect.objectContaining({ resource_type: "folder", resource_id: folder, grantee_id: b.id }) }]);

    // Added after the grant, in a new subfolder: covered.
    const later = await upload(a, "/shared/deeper/later.csv", "late\n");
    const got = await call(s.base, "GET", `/api/v1/files/${later.file_id}`, { as: b.as });
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ id: later.file_id, workbench_id: a.id, path: "/shared/deeper/later.csv", shared: true });
    expect((await fetch(`${s.base}/api/v1/files/${later.file_id}/content`, { headers: { "x-dev-user": b.as } }).then((r) => r.text()))).toBe("late\n");
    // Listed in B's shared section and in the granted folder; not outside it.
    const shared = (await call(s.base, "GET", `/api/v1/workbenches/${b.id}/shared`, { as: b.as })).json;
    expect(shared.folders.map((f: { id: string }) => f.id)).toEqual([folder]);
    const listing = (await call(s.base, "GET", `/api/v1/workbenches/${a.id}/files?folder_id=${folder}`, { as: b.as })).json;
    expect(listing.files.map((f: { name: string; shared: boolean }) => [f.name, f.shared])).toEqual([["one.csv", true]]);
    expect(listing.folders.map((f: { name: string }) => f.name)).toEqual(["deeper"]);
    const outside = await upload(a, "/private.csv", "p\n");
    expect((await call(s.base, "GET", `/api/v1/files/${outside.file_id}`, { as: b.as })).status).toBe(404);
    expect((await call(s.base, "GET", `/api/v1/workbenches/${a.id}/files`, { as: b.as })).status).toBe(404); // the root isn't granted
    // Search: only with include_shared, and only shared matches from A.
    expect((await call(s.base, "GET", `/api/v1/workbenches/${b.id}/search?q=.csv`, { as: b.as })).json).toEqual([]);
    const found = (await call(s.base, "GET", `/api/v1/workbenches/${b.id}/search?q=.csv&include_shared=true`, { as: b.as })).json;
    expect(found.map((f: { path: string; shared: boolean }) => [f.path, f.shared])).toEqual([["/shared/deeper/later.csv", true], ["/shared/one.csv", true]]);

    // Only read, only files or folders, only real grantees, only once.
    const body = (over: Record<string, unknown>) => ({ resource_type: "file", resource_id: first.file_id, grantee_type: "user", grantee_id: c.userId, permission: "read", ...over });
    for (const over of [{ permission: "write" }, { permission: "edit" }, { resource_type: "workbench", resource_id: a.id }, { grantee_type: "workbench", grantee_id: a.id }, { grantee_id: uuidv7() }, { grantee_type: "group" }]) {
      const r = await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: body(over) });
      expect(r.status, JSON.stringify(over)).toBe(422);
      expect(r.json.code).toBe("validation_failed");
    }
    expect((await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: body({ resource_id: uuidv7() }) })).status).toBe(404);
    expect((await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: body({ grantee_type: "workbench", grantee_id: b.id, resource_type: "folder", resource_id: folder }) })).json).toMatchObject({ code: "conflict", details: { grant_id: g.id } });
    // Owners only: an editor of A is refused (403), the grantee too (it can read the resource), an outsider gets 404.
    await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $3)", [a.id, c.userId, a.userId]);
    expect((await call(s.base, "POST", "/api/v1/resource-grants", { as: c.as, body: body({ grantee_id: b.userId }) })).status).toBe(403);
    await pool.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [a.id, c.userId]);
    expect((await call(s.base, "POST", "/api/v1/resource-grants", { as: b.as, body: body({ grantee_id: c.userId }) })).status).toBe(403);
    expect((await call(s.base, "POST", "/api/v1/resource-grants", { as: c.as, body: body({ grantee_id: c.userId }) })).status).toBe(404);
    expect((await call(s.base, "DELETE", `/api/v1/resource-grants/${g.id}`, { as: b.as })).status).toBe(403);
    expect((await call(s.base, "DELETE", `/api/v1/resource-grants/${g.id}`, { as: c.as })).status).toBe(404);

    // Idempotency-Key (ticket 38): the same request replays the grant; a different one is 422.
    const key = { "idempotency-key": unique("grant-key") };
    const once = await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: body({}), headers: key });
    const again = await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: body({}), headers: key });
    expect([once.status, again.status]).toEqual([201, 201]);
    expect(again.json.id).toBe(once.json.id);
    expect((await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: body({ grantee_id: b.userId }), headers: key })).json).toMatchObject({ code: "idempotency_key_reused", details: { fields: ["grantee_id"] } });

    // listGrants: the owner side and the grantee side both see it; an outsider's filter is 404.
    expect((await call(s.base, "GET", `/api/v1/resource-grants?owner_workbench_id=${a.id}`, { as: a.as })).json.map((x: { id: string }) => x.id)).toEqual([g.id, once.json.id]);
    expect((await call(s.base, "GET", `/api/v1/resource-grants?grantee_workbench_id=${b.id}`, { as: b.as })).json.map((x: { id: string }) => x.id)).toEqual([g.id]);
    expect((await call(s.base, "GET", `/api/v1/resource-grants?owner_workbench_id=${a.id}`, { as: b.as })).status).toBe(404);
  });

  it("rejects every write to a shared resource with forbidden, and lets the grantee copy it into its own workbench", async () => {
    const a = await bench("w-owner"), b = await bench("w-grantee");
    const file = await upload(a, "/data/model.csv", "k,v\n1,1\n");
    const folder = await folderOf(a, file.file_id);
    await grant(a, { type: "folder", id: folder }, { type: "user", id: b.userId });
    const req = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => call(s.base, method, path, { as: b.as, body, headers });
    const writes: [string, Promise<{ status: number; json: any }>][] = [
      ["rename", req("PATCH", `/api/v1/files/${file.file_id}`, { name: "x.csv" })],
      ["move", req("PATCH", `/api/v1/files/${file.file_id}`, { folder_id: a.id })],
      ["delete file", req("DELETE", `/api/v1/files/${file.file_id}`)],
      ["save", call(s.base, "PUT", `/api/v1/files/${file.file_id}/content`, { as: b.as, rawBody: "z", headers: { "content-type": "application/octet-stream", "if-match": "1" } })],
      ["restore", req("POST", `/api/v1/files/${file.file_id}/versions/${file.id}/restore`)],
      ["copy into A", req("POST", `/api/v1/files/${file.file_id}/copy`, { destination_workbench_id: a.id, path: "/data/copy.csv" })],
      ["create folder in A", req("POST", "/api/v1/folders", { workbench_id: a.id, parent_id: folder, name: "new" })],
      ["rename folder", req("PATCH", `/api/v1/folders/${folder}`, { name: "renamed" })],
      ["delete folder", req("DELETE", `/api/v1/folders/${folder}`)],
      ["share it on", req("POST", "/api/v1/resource-grants", { resource_type: "file", resource_id: file.file_id, grantee_type: "workbench", grantee_id: b.id, permission: "read" })],
    ];
    for (const [what, p] of writes) {
      const r = await p;
      expect(r.status, what).toBe(403);
      expect(r.json.code, what).toBe("forbidden");
    }
    const form = new FormData();
    form.set("path", "/data/model.csv");
    form.set("file", new Blob(["overwrite"]), "x");
    expect((await fetch(`${s.base}/api/v1/workbenches/${a.id}/files`, { method: "POST", headers: { "x-dev-user": b.as }, body: form })).status).toBe(403);
    // Nothing changed in A.
    expect((await call(s.base, "GET", `/api/v1/files/${file.file_id}`, { as: a.as })).json).toMatchObject({ name: "model.csv", latest_version: 1, deleted: false });
    // A denial is audited as one.
    expect((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE actor_user_id = $1 AND outcome = 'denied' AND details->>'code' = 'forbidden'", [b.userId])).rows[0].n).toBeGreaterThanOrEqual(writes.length);
    // Reading and copying into one's own workbench is allowed; the copy belongs to B (PR-9.6).
    const copy = await req("POST", `/api/v1/files/${file.file_id}/copy`, { destination_workbench_id: b.id, path: "/from-a.csv" });
    expect(copy.status).toBe(201);
    expect((await call(s.base, "GET", `/api/v1/files/${copy.json.file_id}`, { as: b.as })).json).toMatchObject({ workbench_id: b.id, shared: false });
  });

  it("revocation applies at the next access on API, tools, search, previews, download links and queued jobs; nothing is deleted", async () => {
    const a = await bench("r-owner"), b = await bench("r-grantee");
    const png = await upload(a, "/figures/plot.png", PNG);
    const csv = await upload(a, "/figures/table.csv", "a,b\n1,2\n");
    const g = await grant(a, { type: "folder", id: await folderOf(a, png.file_id) }, { type: "workbench", id: b.id });
    const as = { as: b.as };

    // While granted: every read path works.
    expect((await call(s.base, "GET", `/api/v1/files/${csv.file_id}/versions`, as)).status).toBe(200);
    const preview = await call(s.base, "POST", `/api/v1/files/${png.file_id}/versions/${png.id}/preview-token`, as);
    expect(preview.status).toBe(201);
    const previewPath = new URL(preview.json.url).pathname;
    expect((await fetch(contentBase + previewPath)).status).toBe(200);
    const link = (await call(s.base, "POST", `/api/v1/files/${csv.file_id}/versions/${csv.id}/download-link`, as)).json;
    const unusedLink = (await call(s.base, "POST", `/api/v1/files/${csv.file_id}/versions/${csv.id}/download-link`, as)).json;
    expect((await fetch(s.base + link.url)).status).toBe(200);
    const read = await tool(b, "read_file", { file_id: csv.file_id });
    expect(read.isError).toBeFalsy();
    expect(read.details).toMatchObject({ file_id: csv.file_id, content: "a,b\n1,2\n" });
    expect((await tool(b, "search_files", { query: "table", include_shared: true })).details.matches).toEqual([{ path: "/figures/table.csv", file_id: csv.file_id, latest_version: 1, media_type: "text/csv", shared_from: "redacted" }]);
    expect((await tool(b, "search_files", { query: "table" })).details.matches).toEqual([]);
    expect((await tool(b, "list_files", { include_shared: true })).details.entries).toContainEqual(expect.objectContaining({ kind: "folder", path: "/figures", shared_from: "redacted" }));
    expect((await call(s.base, "GET", `/api/v1/workbenches/${b.id}/search?q=table&include_shared=true`, as)).json).toHaveLength(1);
    // A simulation in B on the shared input version (PR-9.4), queued; the job-worker runs it only after the revocation.
    const sim = await call(s.base, "POST", "/api/v1/simulations", { as: b.as, body: { workbench_id: b.id, inputs: [{ version_id: csv.id, name: "layout" }], parameters: {} } });
    expect(sim.status, JSON.stringify(sim.json)).toBe(202);
    const simulations = new Simulations(pool, { events: new WorkbenchEvents(s.redis) });
    const viaTool = await simulationTool("run_simulation", { simulations, pool, userId: b.userId, workbenchId: b.id }).execute({ inputs: [{ version_id: csv.id, name: "layout" }], parameters: {} }, { toolCallId: unique("call"), signal: undefined });
    expect((viaTool as { isError?: boolean }).isError, JSON.stringify(viaTool)).toBeFalsy();

    await revoke(a, g.id);
    expect(await auditEvents("grant.revoke", g.id)).toMatchObject([{ outcome: "success", actor_user_id: a.userId, workbench_id: a.id }]);

    // The next access fails on every path, as if the grant never existed (404 not_found).
    for (const path of [`/api/v1/files/${csv.file_id}`, `/api/v1/files/${csv.file_id}/versions`, `/api/v1/files/${csv.file_id}/content`, `/api/v1/files/${csv.file_id}/versions/${csv.id}/content`, `/api/v1/workbenches/${a.id}/files?folder_id=${await folderOf(a, png.file_id)}`]) {
      expect((await call(s.base, "GET", path, as)).status, path).toBe(404);
    }
    expect((await call(s.base, "POST", `/api/v1/files/${png.file_id}/versions/${png.id}/preview-token`, as)).status).toBe(404);
    expect((await fetch(contentBase + previewPath)).status).toBe(404); // an issued preview token re-authorises
    expect((await fetch(s.base + unusedLink.url)).status).toBe(404); // so does an unused download link
    expect((await call(s.base, "GET", `/api/v1/workbenches/${b.id}/shared`, as)).json).toEqual({ folders: [], files: [], next_cursor: null });
    expect((await call(s.base, "GET", `/api/v1/workbenches/${b.id}/search?q=table&include_shared=true`, as)).json).toEqual([]);
    expect((await tool(b, "read_file", { file_id: csv.file_id })).details).toEqual({ code: "not_found" });
    expect((await tool(b, "search_files", { query: "table", include_shared: true })).details.matches).toEqual([]);
    expect((await call(s.base, "POST", "/api/v1/simulations", { as: b.as, body: { workbench_id: b.id, inputs: [{ version_id: csv.id, name: "layout" }], parameters: {} } })).status).toBe(404);

    // Queued jobs re-check their inputs when they start (PR-9.7): failed with access_revoked, nothing sent.
    const never = () => { throw new Error("the simulator must not be contacted"); };
    const simulator = { capabilities: async () => (await loadCapabilities(pool))!, submit: never, status: never, cancel: never, results: never, artifact: never, release: never } as unknown as Simulator;
    const worker = new SimulationWorker({ pool, simulator, files: new Files(pool), events: new WorkbenchEvents(s.redis), leaseSeconds: 30 });
    await worker.runCycle();
    for (const id of [sim.json.id, String(viaTool.details?.simulation_id)]) {
      expect((await call(s.base, "GET", `/api/v1/simulations/${id}`, as)).json).toMatchObject({ status: "failed", error: { category: "access_revoked", code: "input_unavailable" } });
    }

    // Nothing is deleted: the grant row stays (revoked), A's files are untouched, and revoking again changes nothing.
    expect((await pool.query("SELECT revoked_at IS NOT NULL AS revoked, revoked_by FROM resource_grants WHERE id = $1", [g.id])).rows).toEqual([{ revoked: true, revoked_by: a.userId }]);
    await expect(pool.query("DELETE FROM resource_grants WHERE id = $1", [g.id])).rejects.toThrow(/only ever revoked/);
    await expect(pool.query("UPDATE resource_grants SET grantee_id = $2 WHERE id = $1", [g.id, uuidv7()])).rejects.toThrow(/only ever revoked/);
    expect((await call(s.base, "GET", `/api/v1/files/${csv.file_id}`, { as: a.as })).json).toMatchObject({ deleted: false, latest_version: 1 });
    await revoke(a, g.id);
    expect((await call(s.base, "GET", `/api/v1/resource-grants?owner_workbench_id=${a.id}&include_revoked=true`, { as: a.as })).json).toMatchObject([{ id: g.id, revoked_at: expect.any(String) }]);
    expect((await call(s.base, "GET", `/api/v1/resource-grants?owner_workbench_id=${a.id}`, { as: a.as })).json).toEqual([]);
  });

  it("without a grant, every path returns not_found (AC-17)", async () => {
    const a = await bench("n-owner"), c = await bench("n-outsider");
    const file = await upload(a, "/secret/data.csv", "s\n");
    const folder = await folderOf(a, file.file_id);
    // A grant to someone else, and a revoked one to C, give C nothing.
    await grant(a, { type: "folder", id: folder }, { type: "user", id: (await bench("n-other")).userId });
    await revoke(a, (await grant(a, { type: "file", id: file.file_id }, { type: "workbench", id: c.id })).id);
    const req = (method: string, path: string, body?: unknown) => call(s.base, method, path, { as: c.as, body });
    const paths: [string, Promise<{ status: number }>][] = [
      ["file", req("GET", `/api/v1/files/${file.file_id}`)],
      ["versions", req("GET", `/api/v1/files/${file.file_id}/versions`)],
      ["content", req("GET", `/api/v1/files/${file.file_id}/content`)],
      ["version content", req("GET", `/api/v1/files/${file.file_id}/versions/${file.id}/content`)],
      ["preview token", req("POST", `/api/v1/files/${file.file_id}/versions/${file.id}/preview-token`)],
      ["download link", req("POST", `/api/v1/files/${file.file_id}/versions/${file.id}/download-link`)],
      ["list root", req("GET", `/api/v1/workbenches/${a.id}/files`)],
      ["list folder", req("GET", `/api/v1/workbenches/${a.id}/files?folder_id=${folder}`)],
      ["search", req("GET", `/api/v1/workbenches/${a.id}/search?q=data`)],
      ["lineage", req("GET", `/api/v1/lineage/files/${file.id}`)],
      ["grants", req("GET", `/api/v1/resource-grants?owner_workbench_id=${a.id}`)],
      ["rename", req("PATCH", `/api/v1/files/${file.file_id}`, { name: "x.csv" })],
      ["delete", req("DELETE", `/api/v1/files/${file.file_id}`)],
      ["copy out", req("POST", `/api/v1/files/${file.file_id}/copy`, { destination_workbench_id: c.id, path: "/stolen.csv" })],
      ["copy into A", req("POST", `/api/v1/files/${file.file_id}/copy`, { destination_workbench_id: a.id, path: "/x.csv" })],
      ["folder into A", req("POST", "/api/v1/folders", { workbench_id: a.id, name: "x" })],
      ["simulation input", req("POST", "/api/v1/simulations", { workbench_id: c.id, inputs: [{ version_id: file.id, name: "layout" }], parameters: {} })],
      ["grant", req("POST", "/api/v1/resource-grants", { resource_type: "file", resource_id: file.file_id, grantee_type: "user", grantee_id: c.userId, permission: "read" })],
    ];
    for (const [what, p] of paths) expect((await p).status, what).toBe(404);
    expect((await call(s.base, "GET", `/api/v1/workbenches/${c.id}/shared`, { as: c.as })).json).toEqual({ folders: [], files: [], next_cursor: null });
    expect((await call(s.base, "GET", `/api/v1/workbenches/${c.id}/search?q=data&include_shared=true`, { as: c.as })).json).toEqual([]);
    expect((await tool(c, "read_file", { file_id: file.file_id })).details).toEqual({ code: "not_found" });
    expect((await tool(c, "read_file", { path: "/secret/data.csv" })).details).toEqual({ code: "not_found" });
    expect((await tool(c, "search_files", { query: "data", include_shared: true })).details.matches).toEqual([]);
    expect((await tool(c, "list_files", { include_shared: true })).details.entries).toEqual([]);
    // A user grant reaches its grantee in every workbench, but a workbench grant only through that workbench.
    const d = await bench("n-member");
    await grant(a, { type: "file", id: file.file_id }, { type: "workbench", id: d.id });
    await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $2)", [d.id, c.userId]);
    expect((await call(s.base, "GET", `/api/v1/files/${file.file_id}`, { as: c.as })).status).toBe(200);
    expect((await tool(c, "read_file", { file_id: file.file_id })).details).toEqual({ code: "not_found" }); // C's own workbench has no grant
    expect((await call(s.base, "GET", `/api/v1/workbenches/${c.id}/shared`, { as: c.as })).json.files).toEqual([]);
    expect((await call(s.base, "GET", `/api/v1/workbenches/${d.id}/shared`, { as: c.as })).json.files.map((f: { id: string }) => f.id)).toEqual([file.file_id]);
  });
});

describe("lineage across the workbench boundary (ADR-020, AC-11, AC-17)", () => {
  const lineage = (as: string, path: string) => call(s.base, "GET", `/api/v1/lineage/${path}`, { as });

  it("shows a shared source while granted and a redacted reference after revocation, with keys per viewer workbench", async () => {
    const a = await bench("l-owner"), b = await bench("l-grantee"), c = await bench("l-other");
    const origin = await upload(a, "/raw/origin.csv", "o\n");
    // A's shared version is itself a copy, so a redacted reference to it must not expand to its source.
    const src = (await call(s.base, "POST", `/api/v1/files/${origin.file_id}/copy`, { as: a.as, body: { destination_workbench_id: a.id, path: "/out/model.csv" } })).json;
    const gb = await grant(a, { type: "file", id: src.file_id }, { type: "workbench", id: b.id });
    const gc = await grant(a, { type: "file", id: src.file_id }, { type: "workbench", id: c.id });
    const inB = (await call(s.base, "POST", `/api/v1/files/${src.file_id}/copy`, { as: b.as, body: { destination_workbench_id: b.id, path: "/copied.csv" } })).json;
    const inC = (await call(s.base, "POST", `/api/v1/files/${src.file_id}/copy`, { as: c.as, body: { destination_workbench_id: c.id, path: "/copied.csv" } })).json;

    // Granted: the source is visible to B, but not its own (unshared) source in A.
    const granted = (await lineage(b.as, `files/${inB.id}`)).json;
    expect(granted.nodes).toContainEqual(expect.objectContaining({ node: "visible", key: `file_version:${src.id}`, attributes: expect.objectContaining({ path: "/out/model.csv" }) }));
    const originRef = granted.nodes.find((n: { node: string }) => n.node === "redacted");
    expect(granted.edges).toContainEqual({ source: `file_version:${src.id}`, relation: "copied_from", target: originRef.key });
    // The grantee can also root a graph at the shared version, naming the workbench it views from.
    expect((await lineage(b.as, `files/${src.id}?workbench_id=${b.id}`)).status).toBe(200);

    await revoke(a, gb.id);
    await revoke(a, gc.id);
    const fromB = (await lineage(b.as, `files/${inB.id}`)).json, fromC = (await lineage(c.as, `files/${inC.id}`)).json;
    for (const [g, copy] of [[fromB, inB], [fromC, inC]] as const) {
      expect(g.nodes).toHaveLength(2); // the copy and one redacted reference, never expanded
      const hidden = g.nodes.find((n: { node: string }) => n.node === "redacted");
      expect(hidden).toEqual({ node: "redacted", entity_type: "file_version", key: expect.stringMatching(/^rdx_[a-z2-7]{26}$/) });
      expect(g.edges).toEqual([{ source: `file_version:${copy.id}`, relation: "copied_from", target: hidden.key }]);
      const text = JSON.stringify(g);
      // No ID, name, path, timestamp or owner of the revoked side (the redacted node above carries no attributes at all,
      // so no checksum either; the copy's own checksum is visible because its bytes are B's).
      for (const leak of [src.id, src.file_id, origin.id, origin.file_id, "model.csv", "/out", "origin", src.created_at, a.id]) expect(text).not.toContain(leak);
    }
    const keyB = fromB.nodes.find((n: { node: string }) => n.node === "redacted").key, keyC = fromC.nodes.find((n: { node: string }) => n.node === "redacted").key;
    expect(keyB).not.toBe(keyC); // keys differ per viewer workbench
    expect((await lineage(b.as, `files/${inB.id}`)).json.nodes.find((n: { node: string }) => n.node === "redacted").key).toBe(keyB); // and are stable
    // The same root viewed from another workbench the caller reads gets that workbench's keys.
    await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $2)", [c.id, b.userId]);
    const asC = (await lineage(b.as, `files/${inB.id}?workbench_id=${c.id}`)).json;
    expect(asC.nodes.find((n: { node: string }) => n.node === "redacted").key).toBe(keyC);
    expect((await lineage(b.as, `files/${inB.id}?workbench_id=${a.id}`)).status).toBe(404); // not a workbench B's user reads
    expect((await lineage(b.as, `files/${src.id}`)).status).toBe(404); // the revoked root
  });

  it("loads each level in bulk: a large graph takes a bounded number of queries (audit #10)", async () => {
    const w = await bench("l-bulk");
    const base = await upload(w, "/base.csv", "b\n");
    // A run that used 300 versions (each a copy of one base version): about 600 queries node by node before.
    const copies: string[] = [];
    for (let i = 0; i < 12; i++) copies.push((await call(s.base, "POST", `/api/v1/files/${base.file_id}/copy`, { as: w.as, body: { destination_workbench_id: w.id, path: `/c/${i}.csv` } })).json.id);
    const runId = uuidv7(), sessionId = uuidv7();
    await ensureDevelopmentConfig(pool, w.id, w.userId);
    await pool.query("INSERT INTO chat_sessions (id, workbench_id, user_id, title) VALUES ($1, $2, $3, 'bulk')", [sessionId, w.id, w.userId]);
    await pool.query(
      `INSERT INTO agent_runs (id, session_id, workbench_id, user_id, status, ended_at, agent_config_version_id)
       SELECT $1, $2, $3, $4, 'succeeded', now(), current_agent_config_version_id FROM workbenches WHERE id = $3`, [runId, sessionId, w.id, w.userId]);
    await pool.query(
      `INSERT INTO lineage_edges (id, source_type, source_id, relation, target_type, target_id, workbench_id)
       SELECT gen_random_uuid(), 'agent_run', $1::uuid, 'used', 'file_version', t, $2::uuid FROM unnest($3::uuid[]) t
       UNION ALL SELECT gen_random_uuid(), 'agent_run', $1::uuid, 'used', 'file_version', gen_random_uuid(), $2::uuid FROM generate_series(1, 288)`,
      [runId, w.id, copies]);
    let queries = 0;
    const counting = { query: (...args: unknown[]) => { queries++; return (pool.query as (...a: unknown[]) => unknown)(...args); } } as unknown as pg.Pool;
    const graph = await new Lineage(counting, DEV_LINEAGE_REDACTION_KEY).agentRun(w.userId, runId);
    expect(graph.nodes).toHaveLength(1 + 300 + 1); // the run, what it used, and the base the 12 copies came from
    expect(graph.edges).toHaveLength(300 + 12);
    expect(graph.nodes.filter((n) => n.node === "redacted")).toHaveLength(288); // versions that don't exist are never shown
    expect(queries).toBeLessThanOrEqual(20);
  });
});

// ---------------------------------------------------------------- review round 1 regressions

/** A simulator that must never be reached (a job whose input lost its grant fails before submitting). */
const unreachable = () => {
  const never = () => { throw new Error("the simulator must not be contacted"); };
  return { capabilities: async () => (await loadCapabilities(pool))!, submit: never, status: never, cancel: never, results: never, artifact: never, release: never } as unknown as Simulator;
};
const member = (wb: string, userId: string, role = "editor") =>
  pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, $3, $2)", [wb, userId, role]);
const submit = (w: Bench, versionId: string, headers?: Record<string, string>) =>
  call(s.base, "POST", "/api/v1/simulations", { as: w.as, body: { workbench_id: w.id, inputs: [{ version_id: versionId, name: "layout" }], parameters: {} }, headers });

describe("review round 1 (ticket 25)", () => {
  it("#1 a queued job re-checks its input from its own workbench: another grant to the user doesn't keep it running", async () => {
    const a = await bench("q-owner"), b = await bench("q-b"), c = await bench("q-c");
    await member(c.id, b.userId); // B's user is also in C
    const input = await upload(a, "/in/layout.csv", "l\n");
    const toB = await grant(a, { type: "file", id: input.file_id }, { type: "workbench", id: b.id });
    await grant(a, { type: "file", id: input.file_id }, { type: "workbench", id: c.id });
    const sim = await submit(b, input.id);
    expect(sim.status, JSON.stringify(sim.json)).toBe(202);
    await revoke(a, toB.id);
    expect((await call(s.base, "GET", `/api/v1/files/${input.file_id}`, { as: b.as })).status).toBe(200); // still readable through C
    await new SimulationWorker({ pool, simulator: unreachable(), files: new Files(pool), events: new WorkbenchEvents(s.redis), leaseSeconds: 30 }).runCycle();
    expect((await call(s.base, "GET", `/api/v1/simulations/${sim.json.id}`, { as: b.as })).json).toMatchObject({ status: "failed", error: { category: "access_revoked", code: "input_unavailable" } });
  });

  it("#2 a simulation's inputs from another workbench show only their name to whoever can't read them now", async () => {
    const a = await bench("i-owner"), b = await bench("i-submitter"), other = await bench("i-member");
    await member(b.id, other.userId, "viewer");
    const input = await upload(a, "/in/layout.csv", "l\n");
    const g = await grant(a, { type: "file", id: input.file_id }, { type: "user", id: b.userId }); // B's user only
    const sim = (await submit(b, input.id)).json;
    const pinned = { name: "layout", version_id: input.id, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) };
    const hidden = { name: "layout", version_id: null, sha256: null };
    expect((await call(s.base, "GET", `/api/v1/simulations/${sim.id}`, { as: b.as })).json.inputs).toEqual([pinned]);
    expect((await call(s.base, "GET", `/api/v1/simulations/${sim.id}`, { as: other.as })).json.inputs).toEqual([hidden]); // never held the grant
    const asOther = (await call(s.base, "GET", `/api/v1/lineage/simulations/${sim.id}`, { as: other.as })).json;
    const runNode = asOther.nodes.find((n: { entity_type: string }) => n.entity_type === "simulation_run");
    expect(runNode.attributes.inputs).toEqual([{ name: "layout", version_id: expect.stringMatching(/^rdx_/), sha256: null }]);
    expect(JSON.stringify(asOther)).not.toContain(input.id);
    await revoke(a, g.id);
    expect((await call(s.base, "GET", `/api/v1/simulations/${sim.id}`, { as: b.as })).json.inputs).toEqual([hidden]);
    expect((await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: b.as })).json.inputs).toEqual([hidden]);
    const asSubmitter = JSON.stringify((await call(s.base, "GET", `/api/v1/lineage/simulations/${sim.id}`, { as: b.as })).json);
    expect(asSubmitter).not.toContain(input.id);
  });

  it("#3 grantee workbenches viewing the same shared root must name their workbench, and get different keys", async () => {
    const a = await bench("v-owner"), b = await bench("v-b"), c = await bench("v-c");
    const origin = await upload(a, "/private/origin.csv", "o\n");
    const src = (await call(s.base, "POST", `/api/v1/files/${origin.file_id}/copy`, { as: a.as, body: { destination_workbench_id: a.id, path: "/out/shared.csv" } })).json;
    await grant(a, { type: "file", id: src.file_id }, { type: "workbench", id: b.id });
    await grant(a, { type: "file", id: src.file_id }, { type: "workbench", id: c.id });
    for (const w of [b, c]) expect((await call(s.base, "GET", `/api/v1/lineage/files/${src.id}`, { as: w.as })).json).toMatchObject({ code: "validation_failed", details: { field: "workbench_id" } });
    const key = async (w: Bench) => (await call(s.base, "GET", `/api/v1/lineage/files/${src.id}?workbench_id=${w.id}`, { as: w.as })).json.nodes.find((n: { node: string }) => n.node === "redacted").key;
    const [kb, kc] = [await key(b), await key(c)];
    expect(kb).toMatch(/^rdx_/);
    expect(kb).not.toBe(kc);
    expect((await call(s.base, "GET", `/api/v1/lineage/files/${src.id}`, { as: a.as })).status).toBe(200); // members keep the default
  });

  it("#4 provenance refs name only versions the viewer can read now", async () => {
    const a = await bench("p-owner"), b = await bench("p-grantee");
    const origin = await upload(a, "/private/origin.csv", "o\n");
    const src = (await call(s.base, "POST", `/api/v1/files/${origin.file_id}/copy`, { as: a.as, body: { destination_workbench_id: a.id, path: "/out/shared.csv" } })).json;
    const g = await grant(a, { type: "file", id: src.file_id }, { type: "workbench", id: b.id });
    expect((await call(s.base, "GET", `/api/v1/files/${src.file_id}/versions`, { as: a.as })).json[0].provenance).toMatchObject({ kind: "copy", ref: origin.id });
    expect((await call(s.base, "GET", `/api/v1/files/${src.file_id}/versions`, { as: b.as })).json[0].provenance).toMatchObject({ kind: "copy", ref: null });
    const mine = (await call(s.base, "POST", `/api/v1/files/${src.file_id}/copy`, { as: b.as, body: { destination_workbench_id: b.id, path: "/mine.csv" } })).json;
    expect((await call(s.base, "GET", `/api/v1/files/${mine.file_id}/versions`, { as: b.as })).json[0].provenance).toMatchObject({ kind: "copy", ref: src.id });
    await revoke(a, g.id);
    const after = await call(s.base, "GET", `/api/v1/files/${mine.file_id}/versions`, { as: b.as });
    expect(after.json[0].provenance).toMatchObject({ kind: "copy", ref: null });
    expect(JSON.stringify(after.json)).not.toContain(src.id);
  });

  it("#5 a root that becomes unreadable between the two checks is 404, never a redacted root", async () => {
    const a = await bench("race-owner"), b = await bench("race-grantee");
    const file = await upload(a, "/x.csv", "x\n");
    const g = await grant(a, { type: "file", id: file.file_id }, { type: "workbench", id: b.id });
    let grantQueries = 0;
    const racing = {
      query: async (...args: unknown[]) => {
        const result = await (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
        // Revoked right after the first grant check answered (the root's readability), before the root is visited.
        if (typeof args[0] === "string" && args[0].includes("FROM resource_grants g") && ++grantQueries === 1) await revoke(a, g.id);
        return result;
      },
    } as unknown as pg.Pool;
    const refused = await new Lineage(racing, DEV_LINEAGE_REDACTION_KEY).fileVersion(b.userId, file.id, 3, b.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiProblem);
    expect((refused as ApiProblem).status).toBe(404);
  });

  it("#6 many edges into a few nodes fit the node budget: no truncation", async () => {
    const w = await bench("l-fanin");
    const base = await upload(w, "/base.csv", "b\n");
    const copies: string[] = [];
    for (let i = 0; i < 260; i++) copies.push((await call(s.base, "POST", `/api/v1/files/${base.file_id}/copy`, { as: w.as, body: { destination_workbench_id: w.id, path: `/c/${i}.csv` } })).json.id);
    const runId = uuidv7(), sessionId = uuidv7();
    await ensureDevelopmentConfig(pool, w.id, w.userId);
    await pool.query("INSERT INTO chat_sessions (id, workbench_id, user_id, title) VALUES ($1, $2, $3, 'fan-in')", [sessionId, w.id, w.userId]);
    await pool.query(
      `INSERT INTO agent_runs (id, session_id, workbench_id, user_id, status, ended_at, agent_config_version_id)
       SELECT $1, $2, $3, $4, 'succeeded', now(), current_agent_config_version_id FROM workbenches WHERE id = $3`, [runId, sessionId, w.id, w.userId]);
    await pool.query(`INSERT INTO lineage_edges (id, source_type, source_id, relation, target_type, target_id, workbench_id)
       SELECT gen_random_uuid(), 'agent_run', $1::uuid, 'used', 'file_version', t, $2::uuid FROM unnest($3::uuid[]) t`, [runId, w.id, copies]);
    let queries = 0;
    const counting = { query: (...args: unknown[]) => { queries++; return (pool.query as (...a: unknown[]) => unknown)(...args); } } as unknown as pg.Pool;
    const graph = await new Lineage(counting, DEV_LINEAGE_REDACTION_KEY).agentRun(w.userId, runId);
    // 261 nodes after the first level leave 239 for the second, whose 260 edges all lead to one node.
    expect(graph.nodes).toHaveLength(1 + 260 + 1);
    expect(graph.edges).toHaveLength(260 + 260);
    expect(graph.truncated).toBe(false);
    expect(queries).toBeLessThanOrEqual(20);
  });

  it("#7 IDs in uppercase compare like the database's: 200, 404 or 422, never 500", async () => {
    const a = await bench("u-owner"), b = await bench("u-other");
    const own = await upload(a, "/x.csv", "x\n"), foreign = await upload(b, "/y.csv", "y\n");
    const up = (id: string) => id.toUpperCase();
    const mine = await call(s.base, "GET", `/api/v1/lineage/files/${up(own.id)}?workbench_id=${up(a.id)}`, { as: a.as });
    expect(mine.status).toBe(200);
    expect(mine.json.root).toBe(`file_version:${own.id}`);
    expect((await call(s.base, "GET", `/api/v1/lineage/files/${up(foreign.id)}`, { as: a.as })).status).toBe(404); // inaccessible
    expect((await call(s.base, "GET", `/api/v1/lineage/files/${up(uuidv7())}`, { as: a.as })).status).toBe(404); // nonexistent
    const self = await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: { resource_type: "file", resource_id: up(own.file_id), grantee_type: "workbench", grantee_id: up(a.id), permission: "read" } });
    expect(self.status).toBe(422);
    const ok = await call(s.base, "POST", "/api/v1/resource-grants", { as: a.as, body: { resource_type: "file", resource_id: up(own.file_id), grantee_type: "workbench", grantee_id: up(b.id), permission: "read" } });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ resource_id: own.file_id, grantee_id: b.id });
    const queued = await submit({ ...b, id: up(b.id) }, up(own.id)); // a shared input, workbench in uppercase
    expect(queued.status).toBe(202);
    // Not left queued: a later job-worker pass in this file must only meet its own jobs.
    expect((await call(s.base, "POST", `/api/v1/simulations/${queued.json.id}/cancel`, { as: b.as })).json.status).toBe("cancelled");
  });

  it("#8 the agent browses a shared folder by its path, without the local folder of the same name", async () => {
    const a = await bench("t-owner"), b = await bench("t-grantee");
    await upload(a, "/figures/plot.csv", "p\n");
    const deep = await upload(a, "/figures/sub/deep.csv", "d\n");
    await upload(b, "/figures/local.txt", "mine\n");
    await grant(a, { type: "folder", id: await folderOf(a, (await upload(a, "/figures/readme.txt", "r\n")).file_id) }, { type: "workbench", id: b.id });
    const list = async (args: Record<string, unknown>) => (await tool(b, "list_files", args)).details;
    const shared = await list({ path: "/figures", include_shared: true });
    expect(shared.entries.map((e: { path: string; shared_from: string }) => [e.path, e.shared_from])).toEqual([["/figures/sub", "redacted"], ["/figures/plot.csv", "redacted"], ["/figures/readme.txt", "redacted"]]);
    expect((await list({ path: "/figures/sub", include_shared: true })).entries).toEqual([expect.objectContaining({ kind: "file", path: "/figures/sub/deep.csv", file_id: deep.file_id, shared_from: "redacted" })]);
    expect((await list({ path: "/figures" })).entries.map((e: { path: string }) => e.path)).toEqual(["/figures/local.txt"]);
    expect((await tool(b, "list_files", { path: "/figures/nothing", include_shared: true })).details).toEqual({ code: "not_found" });
    expect((await list({ include_shared: true })).entries.map((e: { path: string }) => e.path)).toEqual(["/figures", "/figures"]); // B's own, then the shared one
  });

  it("#9 200+ local matches never crowd out a shared match", async () => {
    const a = await bench("s-owner"), b = await bench("s-grantee");
    const shared = await upload(a, "/ref/match-shared.csv", "s\n");
    await grant(a, { type: "file", id: shared.file_id }, { type: "workbench", id: b.id });
    await pool.query("INSERT INTO files (id, workbench_id, folder_id, name) SELECT gen_random_uuid(), $1, $1, 'match-' || lpad(i::text, 3, '0') || '.csv' FROM generate_series(1, 210) i", [b.id]);
    const found = (await call(s.base, "GET", `/api/v1/workbenches/${b.id}/search?q=match&include_shared=true`, { as: b.as })).json as { id: string; shared: boolean }[];
    expect(found.filter((f) => !f.shared)).toHaveLength(200);
    expect(found.filter((f) => f.shared).map((f) => f.id)).toEqual([shared.file_id]);
    expect((await tool(b, "search_files", { query: "match", include_shared: true, limit: 5 })).details.matches.filter((m: { shared_from?: string }) => m.shared_from)).toHaveLength(1);
  });

  it("#10 a simulation input no grant reaches is audited as a denial", async () => {
    const a = await bench("d-owner"), c = await bench("d-outsider");
    const input = await upload(a, "/in.csv", "i\n");
    const requestId = unique("deny-input");
    const r = await submit(c, input.id, { "x-request-id": requestId });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe("not_found");
    expect((await pool.query("SELECT action, outcome, details FROM audit_events WHERE request_id = $1", [requestId])).rows)
      .toMatchObject([{ action: "simulation.submit", outcome: "denied", details: expect.objectContaining({ code: "not_found", denied_action: "workbench.read" }) }]);
    // A version that doesn't exist at all is no denial.
    const missing = unique("missing-input");
    expect((await submit(c, uuidv7(), { "x-request-id": missing })).status).toBe(404);
    expect((await pool.query("SELECT outcome FROM audit_events WHERE request_id = $1", [missing])).rows).toEqual([{ outcome: "failed" }]);
  });
});

// ---------------------------------------------------------------- review round 2 regressions

/** The pool, revoking `grantId` right after the `n`-th grant query has answered (a revocation mid-operation). */
function revokingAfter(n: number, owner: Bench, grantId: string) {
  let seen = 0;
  return {
    connect: () => pool.connect(),
    query: async (...args: unknown[]) => {
      const result = await (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
      if (typeof args[0] === "string" && args[0].includes("FROM resource_grants g") && ++seen === n) await revoke(owner, grantId);
      return result;
    },
  } as unknown as pg.Pool;
}

describe("review round 2 (ticket 25)", () => {
  /** A file of A shared with B and with C; B's user is in both. */
  async function twoRoutes(prefix: string) {
    const a = await bench(`${prefix}-owner`), b = await bench(`${prefix}-b`), c = await bench(`${prefix}-c`);
    await member(c.id, b.userId);
    const file = await upload(a, "/in/layout.csv", "l\n");
    const toB = await grant(a, { type: "file", id: file.file_id }, { type: "workbench", id: b.id });
    await grant(a, { type: "file", id: file.file_id }, { type: "workbench", id: c.id });
    return { a, b, file, toB };
  }

  it("A: the job-worker's byte read uses the job's workbench, so a revocation after its first check still fails the job", async () => {
    const { a, b, file, toB } = await twoRoutes("ra");
    const sim = await submit(b, file.id);
    expect(sim.status).toBe(202);
    const racing = revokingAfter(1, a, toB.id); // after the input check, before the bytes are read
    await new SimulationWorker({ pool: racing, simulator: unreachable(), files: new Files(racing), events: new WorkbenchEvents(s.redis), leaseSeconds: 30 }).runCycle();
    expect((await pool.query("SELECT revoked_at IS NOT NULL AS revoked FROM resource_grants WHERE id = $1", [toB.id])).rows[0].revoked).toBe(true);
    expect((await call(s.base, "GET", `/api/v1/simulations/${sim.json.id}`, { as: b.as })).json).toMatchObject({ status: "failed", error: { category: "access_revoked", code: "input_unavailable" } });
  });

  it("A: read_file's version and byte reads use the run's workbench, so a revocation after `find` returns not_found and no content", async () => {
    const { a, b, file, toB } = await twoRoutes("rt");
    const racing = revokingAfter(1, a, toB.id); // after find's check
    const r = await fileTool("read_file", { files: new Files(racing), userId: b.userId, workbenchId: b.id }).execute({ file_id: file.file_id }, { toolCallId: unique("call"), signal: undefined });
    expect(r.details).toEqual({ code: "not_found" });
    expect(JSON.stringify(r)).not.toContain("l\\n");
  });

  it("B: an agent run's provenance ref is shown only to the run's user", async () => {
    const w = await bench("pr-owner"), other = await bench("pr-viewer");
    await member(w.id, other.userId, "viewer");
    await ensureDevelopmentConfig(pool, w.id, w.userId);
    const runId = uuidv7(), sessionId = uuidv7();
    await pool.query("INSERT INTO chat_sessions (id, workbench_id, user_id, title) VALUES ($1, $2, $3, 'prov')", [sessionId, w.id, w.userId]);
    await pool.query(
      `INSERT INTO agent_runs (id, session_id, workbench_id, user_id, status, ended_at, agent_config_version_id)
       SELECT $1, $2, $3, $4, 'succeeded', now(), current_agent_config_version_id FROM workbenches WHERE id = $3`, [runId, sessionId, w.id, w.userId]);
    const v = await new Files(pool).write(w.userId, w.id, "/agent/out.txt", Buffer.from("o"), undefined, { kind: "agent_run", ref: runId });
    expect((await call(s.base, "GET", `/api/v1/files/${v.file_id}/versions`, { as: w.as })).json[0].provenance).toMatchObject({ kind: "agent_run", ref: runId });
    const seen = await call(s.base, "GET", `/api/v1/files/${v.file_id}/versions`, { as: other.as });
    expect(seen.json[0].provenance).toMatchObject({ kind: "agent_run", ref: null });
    expect(JSON.stringify(seen.json)).not.toContain(runId);
  });

  it("C: a shared workbench root is browsable under /shared/<grant id>, and overlapping grants don't hide each other", async () => {
    const a = await bench("cr-a"), b = await bench("cr-b"), c = await bench("cr-c");
    await upload(a, "/top.csv", "t\n");
    await upload(a, "/data/a.csv", "a\n");
    await upload(a, "/data/sub/a2.csv", "a2\n");
    const cDeep = await upload(c, "/data/sub/c.csv", "c\n");
    await upload(b, "/data/local.txt", "mine\n");
    const root = await grant(a, { type: "folder", id: a.id }, { type: "workbench", id: b.id }); // A's root folder
    const list = async (args: Record<string, unknown>) => (await tool(b, "list_files", args)).details;
    const paths = (d: Record<string, any>) => (d.entries as { path: string }[]).map((e) => e.path);
    const alias = `/shared/${root.id}`;
    expect(paths(await list({ include_shared: true }))).toEqual(["/data", alias]);
    expect(paths(await list({ path: alias, include_shared: true }))).toEqual([`${alias}/data`, `${alias}/top.csv`]);
    expect(paths(await list({ path: `${alias}/data/sub`, include_shared: true }))).toEqual([`${alias}/data/sub/a2.csv`]);

    // C shares /data/sub, A also shares /data: listing either path loses nothing from the other grant.
    await grant(a, { type: "folder", id: await folderOf(a, (await upload(a, "/data/b.csv", "b\n")).file_id) }, { type: "workbench", id: b.id });
    const cSub = await folderOf(c, cDeep.file_id);
    await grant(c, { type: "folder", id: cSub }, { type: "workbench", id: b.id });
    const data = await list({ path: "/data", include_shared: true });
    expect(data.entries.filter((e: { kind: string }) => e.kind === "folder").map((e: { folder_id: string }) => e.folder_id)).toContain(cSub);
    expect(paths(data)).toEqual(expect.arrayContaining(["/data/a.csv", "/data/b.csv", "/data/sub"]));
    expect(paths(data)).not.toContain("/data/local.txt");
    expect(paths(await list({ path: "/data/sub", include_shared: true })).sort()).toEqual(["/data/sub/a2.csv", "/data/sub/c.csv"]);
  });

  it("D: moving one's own file or folder into a folder readable only through a grant is forbidden, and audited", async () => {
    const a = await bench("mv-owner"), b = await bench("mv-grantee");
    const target = await folderOf(a, (await upload(a, "/inbox/x.csv", "x\n")).file_id);
    await grant(a, { type: "folder", id: target }, { type: "workbench", id: b.id });
    const mine = await upload(b, "/mine/file.csv", "m\n");
    const myFolder = await folderOf(b, mine.file_id);
    for (const [what, path, body] of [["file", `/api/v1/files/${mine.file_id}`, { folder_id: target }], ["folder", `/api/v1/folders/${myFolder}`, { parent_id: target }]] as const) {
      const requestId = unique(`mv-${what}`);
      const r = await call(s.base, "PATCH", path, { as: b.as, body, headers: { "x-request-id": requestId } });
      expect(r.status, what).toBe(403);
      expect(r.json.code, what).toBe("forbidden");
      expect((await pool.query("SELECT action, outcome FROM audit_events WHERE request_id = $1", [requestId])).rows).toEqual([{ action: "authorization.denied", outcome: "denied" }]);
    }
    expect((await call(s.base, "GET", `/api/v1/files/${mine.file_id}`, { as: b.as })).json.path).toBe("/mine/file.csv");
    // A folder of a workbench the caller can't read at all stays 404.
    expect((await call(s.base, "PATCH", `/api/v1/files/${mine.file_id}`, { as: b.as, body: { folder_id: (await bench("mv-x")).id } })).status).toBe(404);
  });
});

describe("shared sources (ticket 49)", () => {
  it("a grantee reads each reaching grant's workbench name, granter and date, only from the workbench it reaches, until revoked", async () => {
    const a = await bench("src-owner"), b = await bench("src-grantee"), c = await bench("src-outsider");
    const aName = (await call(s.base, "GET", `/api/v1/workbenches/${a.id}`, { as: a.as })).json.name as string;
    const granter = (await call(s.base, "GET", "/api/v1/me", { as: a.as })).json.display_name as string;
    const file = await upload(a, "/src/data.csv", "d\n");
    const folder = await folderOf(a, file.file_id);
    const toWorkbench = await grant(a, { type: "folder", id: folder }, { type: "workbench", id: b.id });
    const toUser = await grant(a, { type: "file", id: file.file_id }, { type: "user", id: b.userId });
    const other = await bench("src-other");
    await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3)", [other.id, b.userId, other.userId]);
    const toOther = await grant(a, { type: "file", id: file.file_id }, { type: "workbench", id: other.id });
    const reaching = (as: string, wb: string, extra = "") => call(s.base, "GET", `/api/v1/resource-grants?reaching_workbench_id=${wb}${extra}`, { as });

    const listed = await reaching(b.as, b.id);
    expect(listed.status).toBe(200);
    const source = { workbench_name: aName, granted_by_name: granter };
    // From B: the grant to B and the one to the user; never the grant to another workbench B's user belongs to.
    expect(listed.json).toEqual([
      { id: toWorkbench.id, owner_workbench_id: a.id, resource_type: "folder", resource_id: folder, grantee_type: "workbench", grantee_id: b.id, permission: "read", created_at: expect.any(String), revoked_at: null, source },
      { id: toUser.id, owner_workbench_id: a.id, resource_type: "file", resource_id: file.file_id, grantee_type: "user", grantee_id: b.userId, permission: "read", created_at: expect.any(String), revoked_at: null, source },
    ]);
    expect((await reaching(b.as, other.id)).json.map((g: { id: string }) => g.id)).toEqual([toUser.id, toOther.id]);
    // The owner workbench itself stays 404; the owner side sees its grants without a source (they reach no one there).
    expect((await call(s.base, "GET", `/api/v1/workbenches/${a.id}`, { as: b.as })).status).toBe(404);
    expect((await call(s.base, "GET", `/api/v1/resource-grants?owner_workbench_id=${a.id}`, { as: a.as })).json.map((g: { source: unknown }) => g.source)).toEqual([null, null, null]);
    expect((await reaching(a.as, a.id)).json).toEqual([]); // its own grants never "reach" it
    // A non-member naming B is 404, and the filter takes only an ID.
    expect((await reaching(c.as, b.id)).status).toBe(404);
    expect((await reaching(b.as, "not-an-id")).status).toBe(404);

    // Revocation: gone at the next request; with include_revoked the row stays but its source is null.
    await revoke(a, toWorkbench.id);
    expect((await reaching(b.as, b.id)).json.map((g: { id: string }) => g.id)).toEqual([toUser.id]);
    const all = (await call(s.base, "GET", "/api/v1/resource-grants?include_revoked=true", { as: b.as })).json as { id: string; source: unknown }[];
    expect(all.find((g) => g.id === toWorkbench.id)?.source).toBeNull();
    expect(all.find((g) => g.id === toUser.id)?.source).toEqual(source);
    // A deleted owner workbench reaches no one: no source anywhere.
    await pool.query("UPDATE workbenches SET deleted_at = now() WHERE id = $1", [a.id]);
    expect((await reaching(b.as, b.id)).json).toEqual([]);
    expect(((await call(s.base, "GET", "/api/v1/resource-grants", { as: b.as })).json as { source: unknown }[]).every((g) => g.source === null)).toBe(true);
  });
  it("covering: one item's grants now, by its current place: overlapping grants, moves, deletions, past the list cap (review round 1)", async () => {
    const a = await bench("cov-owner"), b = await bench("cov-grantee"), other = await bench("cov-other");
    await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3)", [other.id, b.userId, other.userId]);
    const leaf = await upload(a, "/top/mid/leaf.csv", "l\n");
    const direct = await upload(a, "/top/direct.csv", "d\n");
    const away = await upload(a, "/away/x.csv", "x\n");
    const mid = await folderOf(a, leaf.file_id);
    const top = await folderOf(a, direct.file_id);
    const folderGrant = await grant(a, { type: "folder", id: top }, { type: "workbench", id: b.id });
    const directGrant = await grant(a, { type: "file", id: direct.file_id }, { type: "user", id: b.userId });
    await grant(a, { type: "folder", id: top }, { type: "workbench", id: other.id }); // reaches B's user only from `other`
    const covering = async (item: string, wb = b.id) => {
      const r = await call(s.base, "GET", `/api/v1/resource-grants?reaching_workbench_id=${wb}&covering=${item}`, { as: b.as });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      return (r.json as { id: string; source: unknown }[]);
    };
    const ids = async (item: string, wb?: string) => (await covering(item, wb)).map((g) => g.id);

    // Overlapping: a file shared directly inside a shared folder is covered by both; a nested item by the folder's.
    expect(await ids(direct.file_id)).toEqual([folderGrant.id, directGrant.id]);
    expect((await covering(direct.file_id)).every((g) => g.source !== null)).toBe(true);
    expect(await ids(leaf.file_id)).toEqual([folderGrant.id]);
    expect(await ids(mid)).toEqual([folderGrant.id]);
    expect(await ids(top)).toEqual([folderGrant.id]);
    expect(await ids(away.file_id)).toEqual([]);
    // Validation: covering needs the workbench; a value that isn't an ID covers nothing.
    expect((await call(s.base, "GET", `/api/v1/resource-grants?covering=${leaf.file_id}`, { as: b.as })).status).toBe(422);
    expect(await ids("not-an-id")).toEqual([]);
    // Every named workbench is authorised before an empty answer: an unreadable owner workbench is 404.
    expect((await call(s.base, "GET", `/api/v1/resource-grants?reaching_workbench_id=${b.id}&covering=not-an-id&owner_workbench_id=${a.id}`, { as: b.as })).status).toBe(404);

    // Moved out of the granted folder: nothing covers it at the next request.
    const awayFolder = await folderOf(a, away.file_id);
    expect((await call(s.base, "PATCH", `/api/v1/files/${leaf.file_id}`, { as: a.as, body: { folder_id: awayFolder } })).status).toBe(200);
    expect(await ids(leaf.file_id)).toEqual([]);

    // Deleted resources disclose nothing: no covering grant, not listed as reaching, and no source anywhere. Since HC-06
    // the delete revokes the grant, so the grantee's list doesn't show it at all (null either way).
    const plainSource = async (id: string) => ((await call(s.base, "GET", "/api/v1/resource-grants", { as: b.as })).json as { id: string; source: unknown }[]).find((g) => g.id === id)?.source ?? null;
    const reachingIds = async () => ((await call(s.base, "GET", `/api/v1/resource-grants?reaching_workbench_id=${b.id}`, { as: b.as })).json as { id: string }[]).map((g) => g.id);
    expect(await plainSource(directGrant.id)).not.toBeNull();
    expect((await call(s.base, "DELETE", `/api/v1/files/${direct.file_id}`, { as: a.as })).status).toBe(204);
    expect(await ids(direct.file_id)).toEqual([]);
    expect(await reachingIds()).toEqual([folderGrant.id]);
    expect(await plainSource(directGrant.id)).toBeNull();
    expect((await call(s.base, "DELETE", `/api/v1/folders/${top}`, { as: a.as })).status).toBe(204);
    expect(await ids(mid)).toEqual([]);
    expect(await reachingIds()).toEqual([]);
    expect(await plainSource(folderGrant.id)).toBeNull();

    // Past the 1,000-row cap of the plain list: 1,001 older grants that also reach B from its workbench (owned by A,
    // granted to B's user, on live folders unrelated to the item) don't hide the item's grant, nor does `covering` cap.
    const capGrant = await grant(a, { type: "folder", id: awayFolder }, { type: "workbench", id: b.id });
    const root = (await pool.query<{ id: string }>("SELECT id FROM folders WHERE workbench_id = $1 AND parent_id IS NULL", [a.id])).rows[0]!.id;
    await pool.query(
      `WITH f AS (INSERT INTO folders (id, workbench_id, parent_id, name) SELECT gen_random_uuid(), $1, $2, 'bulk-' || n FROM generate_series(1, 1001) n RETURNING id)
       INSERT INTO resource_grants (id, owner_workbench_id, resource_type, resource_id, grantee_type, grantee_id, permission, granted_by, created_at)
       SELECT gen_random_uuid(), $1, 'folder', f.id, 'user', $3, 'read', $4, now() - interval '1 day' FROM f`,
      [a.id, root, b.userId, a.userId]);
    const plain = (await call(s.base, "GET", `/api/v1/resource-grants?reaching_workbench_id=${b.id}`, { as: b.as })).json as { id: string }[];
    expect(plain).toHaveLength(1000);
    expect(plain.map((g) => g.id)).not.toContain(capGrant.id);
    expect(await ids(away.file_id)).toEqual([capGrant.id]);
    expect(await ids(leaf.file_id)).toEqual([capGrant.id]); // moved into a folder that is granted now
  });
});
