import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { createPool } from "../src/db/pool.ts";
import { Chat } from "../src/chat/chat.ts";
import { Idempotency, IDEMPOTENCY_LEASE_SECONDS, purgeExpiredIdempotencyKeys } from "../src/idempotency/idempotency.ts";
import { call, startServer, unique, waitFor, type TestServer } from "./helpers.ts";

/**
 * Idempotency-Key on the real API (ticket 38, AR-11.4): replay of the original response, 422 `idempotency_key_reused`
 * naming what differed, 409 `idempotency_request_in_progress` while the first request runs, per-user scope, expiry,
 * and two simultaneous requests with one key never both running.
 */

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s?.close(); });

const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);
const newKey = () => `test-${randomUUID()}`;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** A raw request, so a replay's exact body text can be compared with the original's. */
async function raw(method: string, path: string, as: string, init: { key?: string; json?: unknown; headers?: Record<string, string>; body?: RequestInit["body"] } = {}) {
  const headers: Record<string, string> = { "x-dev-user": as, ...init.headers };
  if (init.key) headers["idempotency-key"] = init.key;
  if (init.json !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(s.base + path, { method, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  const text = await res.text();
  return { status: res.status, text, json: text ? (JSON.parse(text) as any) : undefined };
}

const form = (path: string, bytes: string, expected?: number) => {
  const f = new FormData();
  f.set("path", path);
  if (expected !== undefined) f.set("expected_version", String(expected));
  f.set("file", new Blob([bytes]), "upload.txt");
  return f;
};

async function workbench(as = unique("idem")) {
  const res = await req("POST", "/api/v1/workbenches", { as, body: { name: unique("WB") } });
  expect(res.status).toBe(201);
  return { as, id: res.json.id as string };
}
const count = async (sql: string, params: unknown[]) => Number((await s.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]!.n);
const userId = async (as: string) => (await req("GET", "/api/v1/me", { as })).json.id as string;

describe("createWorkbench", () => {
  it("a retried request with the same key and body returns the original response and creates nothing new", async () => {
    const as = unique("idem"), name = unique("Retried"), key = newKey();
    const first = await raw("POST", "/api/v1/workbenches", as, { key, json: { name } });
    expect(first.status).toBe(201);
    const again = await raw("POST", "/api/v1/workbenches", as, { key, json: { name } });
    expect(again.status).toBe(201);
    expect(again.text).toBe(first.text); // the exact body first sent
    expect(await count("workbenches WHERE name = $1", [name])).toBe(1);
    // Without a key a second request is a second workbench, as before.
    expect((await raw("POST", "/api/v1/workbenches", as, { json: { name } })).status).toBe(201);
    expect(await count("workbenches WHERE name = $1", [name])).toBe(2);
  });

  it("the same key with a different body is 422 idempotency_key_reused, naming what differed", async () => {
    const as = unique("idem"), key = newKey(), name = unique("Original");
    expect((await raw("POST", "/api/v1/workbenches", as, { key, json: { name } })).status).toBe(201);
    const other = unique("Other");
    const reused = await raw("POST", "/api/v1/workbenches", as, { key, json: { name: other } });
    expect(reused.status).toBe(422);
    expect(reused.json).toMatchObject({
      code: "idempotency_key_reused",
      message: "This Idempotency-Key was already used for a different createWorkbench request (name differs). Use a new key for a new request.",
      details: { fields: ["name"] },
    });
    expect(await count("workbenches WHERE name = $1", [other])).toBe(0);
  });

  it("keys are scoped per user: another user's request with the same key runs on its own", async () => {
    const key = newKey(), name = unique("Shared key");
    const a = await raw("POST", "/api/v1/workbenches", unique("alice"), { key, json: { name } });
    const b = await raw("POST", "/api/v1/workbenches", unique("bob"), { key, json: { name } });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.json.id).not.toBe(a.json.id);
    expect(await count("workbenches WHERE name = $1", [name])).toBe(2);
  });

  it("keys are scoped per operation: one key on two operations is two requests", async () => {
    const { as, id } = await workbench();
    const key = newKey();
    expect((await raw("POST", "/api/v1/workbenches", as, { key, json: { name: unique("Op") } })).status).toBe(201);
    expect((await raw("POST", "/api/v1/sessions", as, { key, json: { workbench_id: id } })).status).toBe(201);
  });

  it("a key expires after 24 hours: the result is kept until then, then the key runs again and is purged", async () => {
    const as = unique("idem"), key = newKey(), name = unique("Expiring");
    expect((await raw("POST", "/api/v1/workbenches", as, { key, json: { name } })).status).toBe(201);
    const row = (await s.pool.query<{ ttl: number; request_sha256: string; request_fields: Record<string, string> }>(
      "SELECT extract(epoch FROM expires_at - now())::int AS ttl, request_sha256, request_fields FROM idempotency_keys WHERE key = $1", [key])).rows[0]!;
    expect(row.ttl).toBeGreaterThan(24 * 3600 - 60);
    expect(row.ttl).toBeLessThanOrEqual(24 * 3600);
    // Digests only: the request's values are never stored.
    expect(row.request_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(row.request_fields)).toEqual(["name"]);
    expect(JSON.stringify(row.request_fields)).not.toContain(name);

    await s.pool.query("UPDATE idempotency_keys SET expires_at = now() - interval '1 second' WHERE key = $1", [key]);
    expect((await raw("POST", "/api/v1/workbenches", as, { key, json: { name } })).status).toBe(201);
    expect(await count("workbenches WHERE name = $1", [name])).toBe(2);

    await s.pool.query("UPDATE idempotency_keys SET expires_at = now() - interval '1 second' WHERE key = $1", [key]);
    expect(await purgeExpiredIdempotencyKeys(s.pool)).toBeGreaterThanOrEqual(1);
    expect(await count("idempotency_keys WHERE key = $1", [key])).toBe(0);
  });

  it("a request still in progress is 409 idempotency_request_in_progress; a crashed request's claim lapses", async () => {
    const as = unique("idem"), key = newKey(), name = unique("Claimed");
    const user = await userId(as);
    // A claim held by a request that is still running (its lease is renewed while it runs).
    await s.pool.query(
      "INSERT INTO idempotency_keys(actor_user_id, endpoint, key, owner_token, locked_until, expires_at) VALUES ($1, 'createWorkbench', $2, $3, now() + interval '30 seconds', now() + interval '1 day')",
      [user, key, randomUUID()],
    );
    const busy = await raw("POST", "/api/v1/workbenches", as, { key, json: { name } });
    expect(busy.status).toBe(409);
    expect(busy.json).toMatchObject({
      code: "idempotency_request_in_progress",
      message: "The first request with this Idempotency-Key is still running. Retry later to get its result.",
      retryable: true,
    });
    expect(await count("workbenches WHERE name = $1", [name])).toBe(0);
    // The holder crashed: once its lease lapses, the key is taken over and the request runs.
    await s.pool.query("UPDATE idempotency_keys SET locked_until = now() - interval '1 second' WHERE key = $1", [key]);
    expect((await raw("POST", "/api/v1/workbenches", as, { key, json: { name } })).status).toBe(201);
    expect(await count("workbenches WHERE name = $1", [name])).toBe(1);
  });

  it("two simultaneous requests with one key never both run", async () => {
    const as = unique("idem"), key = newKey(), name = unique("Raced");
    await userId(as); // provision the user first, so the race is only about the key
    const results = await Promise.all(Array.from({ length: 8 }, () => raw("POST", "/api/v1/workbenches", as, { key, json: { name } })));
    expect(await count("workbenches WHERE name = $1", [name])).toBe(1);
    const created = results.filter((r) => r.status === 201);
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(new Set(created.map((r) => r.text)).size).toBe(1); // every 201 is the one original response
    for (const r of results.filter((r) => r.status !== 201)) expect(r.json.code).toBe("idempotency_request_in_progress");
  });

  it("a header outside 8..128 characters is refused", async () => {
    expect((await raw("POST", "/api/v1/workbenches", unique("idem"), { key: "short", json: { name: unique("X") } })).status).toBe(422);
  });
});

describe("sessions, messages and runs", () => {
  it("createSession replays the original session; another title is 422", async () => {
    const { as, id } = await workbench();
    const key = newKey();
    const first = await raw("POST", "/api/v1/sessions", as, { key, json: { workbench_id: id, title: "Plan" } });
    expect(first.status).toBe(201);
    const again = await raw("POST", "/api/v1/sessions", as, { key, json: { workbench_id: id, title: "Plan" } });
    expect([again.status, again.text]).toEqual([201, first.text]);
    expect(await count("chat_sessions WHERE workbench_id = $1", [id])).toBe(1);
    const reused = await raw("POST", "/api/v1/sessions", as, { key, json: { workbench_id: id, title: "Other" } });
    expect(reused.status).toBe(422);
    expect(reused.json.message).toBe("This Idempotency-Key was already used for a different createSession request (title differs). Use a new key for a new request.");
  });

  it("sendMessage replays the run it started instead of admitting a second one", async () => {
    const { as, id } = await workbench();
    await ensureDevelopmentConfig(s.pool, id, null);
    const session = (await req("POST", "/api/v1/sessions", { as, body: { workbench_id: id } })).json.id as string;
    const key = newKey(), path = `/api/v1/sessions/${session}/messages`;
    const first = await raw("POST", path, as, { key, json: { text: "Hello" } });
    expect(first.status).toBe(202);
    const again = await raw("POST", path, as, { key, json: { text: "Hello" } });
    expect([again.status, again.text]).toEqual([202, first.text]);
    expect(await count("agent_runs WHERE session_id = $1", [session])).toBe(1);
    expect(await count("session_transcript_entries WHERE session_id = $1 AND entry_kind = 'user'", [session])).toBe(1);
    // A new request while that run is active is refused by admission; the replay above never reached it.
    const fresh = await raw("POST", path, as, { key: newKey(), json: { text: "Hello" } });
    if (fresh.status === 409) expect(fresh.json.code).toBe("run_active");

    const reused = await raw("POST", path, as, { key, json: { text: "Hello", file_refs: [{ version_id: randomUUID() }] } });
    expect(reused.status).toBe(422);
    expect(reused.json).toMatchObject({ code: "idempotency_key_reused", details: { fields: ["file_refs"] } });
    const other = await raw("POST", path, as, { key, json: { text: "Bye" } });
    expect(other.json.message).toContain("(text differs)");
  });

  it("a failed request keeps no result, so the same key retries it", async () => {
    const { as, id } = await workbench();
    const viewer = unique("viewer");
    await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $2)", [id, await userId(viewer)]);
    const key = newKey();
    expect((await raw("POST", "/api/v1/sessions", viewer, { key, json: { workbench_id: id } })).status).toBe(403);
    expect(await count("idempotency_keys WHERE key = $1", [key])).toBe(0);
    await s.pool.query("UPDATE workbench_members SET role = 'editor' WHERE workbench_id = $1 AND user_id = $2", [id, await userId(viewer)]);
    expect((await raw("POST", "/api/v1/sessions", viewer, { key, json: { workbench_id: id } })).status).toBe(201);
  });
});

describe("files", () => {
  const filesPath = (wb: string) => `/api/v1/workbenches/${wb}/files`;

  it("uploadFile: a retried upload returns the version first committed; other bytes or another path are 422", async () => {
    const w = await workbench();
    const key = newKey();
    const first = await raw("POST", filesPath(w.id), w.as, { key, body: form("/data/a.txt", "alpha") });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ version: 1, sha256: sha("alpha") });
    const again = await raw("POST", filesPath(w.id), w.as, { key, body: form("/data/a.txt", "alpha") });
    expect([again.status, again.text]).toEqual([201, first.text]);
    expect(await count("file_versions WHERE file_id = $1", [first.json.file_id])).toBe(1);

    const bytes = await raw("POST", filesPath(w.id), w.as, { key, body: form("/data/a.txt", "beta") });
    expect(bytes.status).toBe(422);
    expect(bytes.json).toMatchObject({
      code: "idempotency_key_reused",
      message: "This Idempotency-Key was already used for a different uploadFile request (file differs). Use a new key for a new request.",
      details: { fields: ["file"] },
    });
    const elsewhere = await raw("POST", filesPath(w.id), w.as, { key, body: form("/moved/a.txt", "alpha", 0) });
    expect(elsewhere.json.details.fields).toEqual(["expected_version", "path"]);
    expect(elsewhere.json.message).toContain("(expected_version and path differ)");
    expect(await count("file_versions WHERE file_id = $1", [first.json.file_id])).toBe(1);
    expect(await count("files WHERE workbench_id = $1", [w.id])).toBe(1);
  });

  it("uploadFile: a create-only upload retried after a lost response gets its own version back, not a conflict", async () => {
    const w = await workbench();
    const key = newKey();
    const first = await raw("POST", filesPath(w.id), w.as, { key, body: form("/uploads/x.csv", "a,b\n", 0) });
    expect(first.status).toBe(201);
    const again = await raw("POST", filesPath(w.id), w.as, { key, body: form("/uploads/x.csv", "a,b\n", 0) });
    expect([again.status, again.text]).toEqual([201, first.text]);
    // A new request (new key) is the real clash.
    expect((await raw("POST", filesPath(w.id), w.as, { key: newKey(), body: form("/uploads/x.csv", "a,b\n", 0) })).json.code).toBe("version_conflict");
  });

  it("saveContent: replays the saved version; a different body is 422; while the first save streams, the key is 409", async () => {
    const w = await workbench();
    const v1 = (await raw("POST", filesPath(w.id), w.as, { body: form("/notes.txt", "v1") })).json;
    const put = (key: string, body: RequestInit["body"], ifMatch = "1") =>
      fetch(`${s.base}/api/v1/files/${v1.file_id}/content`, {
        method: "PUT",
        headers: { "x-dev-user": w.as, "content-type": "application/octet-stream", "if-match": ifMatch, "idempotency-key": key },
        body,
        duplex: "half",
      } as RequestInit).then(async (r) => ({ status: r.status, text: await r.text() }));

    // The first save's body arrives slowly: its key is claimed before the bytes are read.
    const key = newKey();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const slow = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(Buffer.from("second "));
        await held;
        c.enqueue(Buffer.from("version"));
        c.close();
      },
    });
    const firstSave = put(key, slow);
    await waitFor(async () => (await count("idempotency_keys WHERE key = $1 AND owner_token IS NOT NULL", [key])) === 1);
    const during = await put(key, "second version");
    expect(during.status).toBe(409);
    expect(JSON.parse(during.text)).toMatchObject({ code: "idempotency_request_in_progress", retryable: true });
    finish();
    const saved = await firstSave;
    expect(saved.status).toBe(201);
    expect(JSON.parse(saved.text)).toMatchObject({ version: 2, sha256: sha("second version") });

    const retried = await put(key, "second version");
    expect(retried).toEqual(saved);
    expect(await count("file_versions WHERE file_id = $1", [v1.file_id])).toBe(2);
    const other = await put(key, "something else");
    expect(other.status).toBe(422);
    expect(JSON.parse(other.text).message).toContain("(body differs)");
    expect(JSON.parse((await put(key, "second version", "2")).text).details.fields).toEqual(["If-Match"]);
  });

  it("copyFile and restoreVersion replay their first result", async () => {
    const w = await workbench();
    const v1 = (await raw("POST", filesPath(w.id), w.as, { body: form("/src.txt", "one") })).json;
    const v2 = (await raw("POST", filesPath(w.id), w.as, { body: form("/src.txt", "two") })).json;

    const copyKey = newKey(), copyBody = { destination_workbench_id: w.id, path: "/copy.txt" };
    const copy = await raw("POST", `/api/v1/files/${v1.file_id}/copy`, w.as, { key: copyKey, json: copyBody });
    expect(copy.status).toBe(201);
    const copyAgain = await raw("POST", `/api/v1/files/${v1.file_id}/copy`, w.as, { key: copyKey, json: copyBody });
    expect([copyAgain.status, copyAgain.text]).toEqual([201, copy.text]);
    expect(await count("files WHERE workbench_id = $1 AND name = 'copy.txt'", [w.id])).toBe(1);
    const copyOther = await raw("POST", `/api/v1/files/${v1.file_id}/copy`, w.as, { key: copyKey, json: { ...copyBody, version: 1 } });
    expect(copyOther.json.details.fields).toEqual(["version"]);

    const restoreKey = newKey(), restorePath = `/api/v1/files/${v1.file_id}/versions/${v1.id}/restore`;
    const restore = await raw("POST", restorePath, w.as, { key: restoreKey });
    expect(restore.status).toBe(201);
    expect(restore.json.version).toBe(3);
    const restoreAgain = await raw("POST", restorePath, w.as, { key: restoreKey });
    expect([restoreAgain.status, restoreAgain.text]).toEqual([201, restore.text]);
    expect(await count("file_versions WHERE file_id = $1", [v1.file_id])).toBe(3);
    const restoreOther = await raw("POST", `/api/v1/files/${v1.file_id}/versions/${v2.id}/restore`, w.as, { key: restoreKey });
    expect(restoreOther.json.details.fields).toEqual(["versionId"]);
  });

  it("a failed upload keeps no result: after its conflict is cleared, the same key uploads", async () => {
    const w = await workbench();
    const folder = await req("POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, name: "b.txt" } });
    expect(folder.status).toBe(201);
    const key = newKey();
    const blocked = await raw("POST", filesPath(w.id), w.as, { key, body: form("/b.txt", "bee") });
    expect([blocked.status, blocked.json.code]).toEqual([409, "conflict"]);
    expect(await count("idempotency_keys WHERE key = $1", [key])).toBe(0);
    expect((await req("DELETE", `/api/v1/folders/${folder.json.id}`, { as: w.as })).status).toBe(204);
    const retried = await raw("POST", filesPath(w.id), w.as, { key, body: form("/b.txt", "bee") });
    expect(retried.status).toBe(201);
  });
});

describe("review round 1", () => {
  const filesPath = (wb: string) => `/api/v1/workbenches/${wb}/files`;
  const lease = async (key: string) => (await s.pool.query<{ lease: number; ahead: boolean }>(
    "SELECT extract(epoch FROM locked_until - now())::int AS lease, expires_at > locked_until AS ahead FROM idempotency_keys WHERE key = $1", [key])).rows[0];

  it("a claim lasts 5 minutes, renewal keeps the expiry past the lease, and a lost claim can't commit its effect", async () => {
    expect(IDEMPOTENCY_LEASE_SECONDS).toBe(300);
    const w = await workbench();
    const v1 = (await raw("POST", filesPath(w.id), w.as, { body: form("/lease.txt", "v1") })).json;
    const key = newKey();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const slow = new ReadableStream<Uint8Array>({ async start(c) { c.enqueue(Buffer.from("v2 ")); await held; c.enqueue(Buffer.from("bytes")); c.close(); } });
    const saving = fetch(`${s.base}/api/v1/files/${v1.file_id}/content`, {
      method: "PUT", headers: { "x-dev-user": w.as, "content-type": "application/octet-stream", "if-match": "1", "idempotency-key": key }, body: slow, duplex: "half",
    } as RequestInit).then(async (r) => ({ status: r.status, json: await r.json() as any }));
    await waitFor(async () => (await count("idempotency_keys WHERE key = $1 AND owner_token IS NOT NULL", [key])) === 1);
    const claimed = (await lease(key))!;
    expect(claimed.lease).toBeGreaterThan(290);
    expect(claimed.ahead).toBe(true);

    // Renewal moves an expiry that's about to pass beyond the new lease.
    const token = (await s.pool.query<{ owner_token: string }>("SELECT owner_token FROM idempotency_keys WHERE key = $1", [key])).rows[0]!.owner_token;
    await s.pool.query("UPDATE idempotency_keys SET expires_at = now() + interval '1 second' WHERE key = $1", [key]);
    expect(await new Idempotency(s.pool).renew(s.pool, token)).toBe(true);
    expect((await lease(key))!.ahead).toBe(true);

    // The request pauses past its lease and another request takes the key over: its transaction refuses to commit.
    await s.pool.query("UPDATE idempotency_keys SET owner_token = $2 WHERE key = $1", [key, randomUUID()]);
    finish();
    const lost = await saving;
    expect([lost.status, lost.json.code]).toEqual([409, "idempotency_request_in_progress"]);
    expect(await count("file_versions WHERE file_id = $1", [v1.file_id])).toBe(1);
  });

  it("a result that can't be stored keeps the key held, so a retry is 409 and never runs again", async () => {
    const pool = createPool(inject("databaseUrl"));
    class Failing extends Idempotency {
      override async complete(): Promise<boolean> { throw new Error("database unavailable"); }
    }
    const failing = new Failing(pool, { completeRetryDelays: [1, 1] });
    const complete = vi.spyOn(failing, "complete");
    const server = await startServer({ idempotency: failing });
    try {
      const as = unique("idem"), key = newKey(), name = unique("Unstored");
      const post = () => call(server.base, "POST", "/api/v1/workbenches", { as, body: { name }, headers: { "idempotency-key": key } });
      expect((await post()).status).toBe(201); // the effect happened, so the caller is told
      expect(complete).toHaveBeenCalledTimes(3);
      const row = (await s.pool.query<{ held: boolean }>("SELECT locked_until = expires_at AS held FROM idempotency_keys WHERE key = $1", [key])).rows[0]!;
      expect(row.held).toBe(true);
      const retry = await post();
      expect([retry.status, retry.json.code]).toEqual([409, "idempotency_request_in_progress"]);
      expect(await count("workbenches WHERE name = $1", [name])).toBe(1);
    } finally {
      await server.close();
      await pool.end();
    }
  });

  it("a replay re-checks access: a session after losing membership is 404; a workbench removed since is 404; an upload after demotion is 403", async () => {
    const { as, id } = await workbench();
    const member = unique("member");
    await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $2)", [id, await userId(member)]);
    const sessionKey = newKey();
    expect((await raw("POST", "/api/v1/sessions", member, { key: sessionKey, json: { workbench_id: id } })).status).toBe(201);
    const uploadKey = newKey();
    expect((await raw("POST", filesPath(id), member, { key: uploadKey, body: form("/m.txt", "m") })).status).toBe(201);

    await s.pool.query("UPDATE workbench_members SET role = 'viewer' WHERE workbench_id = $1 AND user_id = $2", [id, await userId(member)]);
    expect((await raw("POST", filesPath(id), member, { key: uploadKey, body: form("/m.txt", "m") })).json.code).toBe("forbidden");
    await s.pool.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [id, await userId(member)]);
    const gone = await raw("POST", "/api/v1/sessions", member, { key: sessionKey, json: { workbench_id: id } });
    expect([gone.status, gone.json.code]).toEqual([404, "not_found"]);

    const wbKey = newKey(), name = unique("Removed");
    const created = await raw("POST", "/api/v1/workbenches", as, { key: wbKey, json: { name } });
    expect((await req("DELETE", `/api/v1/workbenches/${created.json.id}`, { as })).status).toBe(204);
    expect((await raw("POST", "/api/v1/workbenches", as, { key: wbKey, json: { name } })).status).toBe(404);
  });

  it("sendMessage: an enqueue failure after the run committed is the stored result; a retry replays it, adding no message or run", async () => {
    const { as, id } = await workbench();
    await ensureDevelopmentConfig(s.pool, id, null);
    const session = (await req("POST", "/api/v1/sessions", { as, body: { workbench_id: id } })).json.id as string;
    const add = vi.spyOn(s.agentQueue, "add").mockRejectedValueOnce(new Error("redis down"));
    try {
      const key = newKey(), path = `/api/v1/sessions/${session}/messages`;
      const first = await raw("POST", path, as, { key, json: { text: "Queue me" } });
      expect([first.status, first.json.code, first.json.retryable]).toEqual([503, "internal", true]);
      const again = await raw("POST", path, as, { key, json: { text: "Queue me" } });
      expect([again.status, again.text]).toEqual([503, first.text]);
      expect(await count("agent_runs WHERE session_id = $1", [session])).toBe(1);
      expect(await count("session_transcript_entries WHERE session_id = $1 AND entry_kind = 'user'", [session])).toBe(1);
      expect(add).toHaveBeenCalledTimes(1);
    } finally {
      add.mockRestore();
    }
  });

  it("a repeat upload's expected_version is validated like the first request's: out of range is 422, never 'absent'", async () => {
    const w = await workbench();
    const key = newKey();
    expect((await raw("POST", filesPath(w.id), w.as, { key, body: form("/e.txt", "e") })).status).toBe(201);
    for (const bad of ["1" + "0".repeat(400), "9007199254740993"]) {
      const f = new FormData();
      f.set("path", "/e.txt");
      f.set("expected_version", bad);
      f.set("file", new Blob(["e"]), "e.txt");
      const res = await raw("POST", filesPath(w.id), w.as, { key, body: f });
      expect([res.status, res.json.code]).toEqual([422, "validation_failed"]);
    }
    const badPath = await raw("POST", filesPath(w.id), w.as, { key, body: form("relative.txt", "e") });
    expect([badPath.status, badPath.json.code]).toEqual([422, "validation_failed"]);
  });

  it("field digests are keyed: the same request from two users stores different digests", async () => {
    const key = newKey(), name = unique("Same input");
    await raw("POST", "/api/v1/workbenches", unique("u1"), { key, json: { name } });
    await raw("POST", "/api/v1/workbenches", unique("u2"), { key, json: { name } });
    const rows = (await s.pool.query<{ d: string }>("SELECT request_fields->>'name' AS d FROM idempotency_keys WHERE key = $1", [key])).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]!.d).not.toBe(rows[1]!.d);
    expect(rows[0]!.d).not.toBe(sha(JSON.stringify(name)));
  });
});

describe("review round 2", () => {
  const filesPath = (wb: string) => `/api/v1/workbenches/${wb}/files`;
  const lockedAhead = async (key: string) =>
    (await s.pool.query<{ ahead: boolean }>("SELECT locked_until > clock_timestamp() AS ahead FROM idempotency_keys WHERE key = $1", [key])).rows[0]!.ahead;

  it("guard renews from the current time, not the transaction's start, and never moves the lease backwards", async () => {
    const idem = new Idempotency(s.pool, { leaseSeconds: 1 });
    const user = await userId(unique("idem")), key = newKey();
    const claim = await idem.claim(user, "createWorkbench", key);
    expect(claim.kind).toBe("new");
    const token = (claim as { token: string }).token;
    const tx = await s.pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("SELECT pg_sleep(1.3)"); // longer than the lease: now() is now stale
      await idem.guard(tx, token);
      await tx.query("COMMIT");
    } finally {
      tx.release();
    }
    expect(await lockedAhead(key)).toBe(true);
    await s.pool.query("UPDATE idempotency_keys SET locked_until = now() + interval '1 hour' WHERE key = $1", [key]);
    expect(await idem.renew(s.pool, token)).toBe(true);
    expect((await s.pool.query<{ far: boolean }>("SELECT locked_until > now() + interval '50 minutes' AS far FROM idempotency_keys WHERE key = $1", [key])).rows[0]!.far).toBe(true);
  });

  it("a transaction that outlives its lease commits only if it still owns the claim", async () => {
    const idem = new Idempotency(s.pool, { leaseSeconds: 1 });
    const user = await userId(unique("idem")), key = newKey();
    const first = (await idem.claim(user, "createWorkbench", key)) as { token: string };
    const tx = await s.pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("SELECT pg_sleep(1.3)");
      expect((await idem.claim(user, "createWorkbench", key)).kind).toBe("new"); // the lapsed claim is taken over
      await expect(idem.guard(tx, first.token)).rejects.toMatchObject({ status: 409, code: "idempotency_request_in_progress" });
      await tx.query("ROLLBACK");
    } finally {
      tx.release();
    }
  });

  it("a duplicate gets 409 at once while the first request holds its claim inside its transaction", async () => {
    const idem = new Idempotency(s.pool);
    const as = unique("idem"), key = newKey();
    const claim = (await idem.claim(await userId(as), "createWorkbench", key)) as { token: string };
    const tx = await s.pool.connect();
    try {
      await tx.query("BEGIN");
      await idem.guard(tx, claim.token); // the row is locked until this transaction ends
      const started = Date.now();
      const dup = await raw("POST", "/api/v1/workbenches", as, { key, json: { name: unique("Locked") } });
      expect([dup.status, dup.json.code]).toEqual([409, "idempotency_request_in_progress"]);
      expect(Date.now() - started).toBeLessThan(2000);
      await tx.query("ROLLBACK");
    } finally {
      tx.release();
    }
  });

  it("createSession: a failing read after the committed insert is stored, so a retry doesn't create a second session", async () => {
    const { as, id } = await workbench();
    const read = vi.spyOn(Chat.prototype, "getSession").mockRejectedValueOnce(new Error("read failed"));
    try {
      const key = newKey();
      const first = await raw("POST", "/api/v1/sessions", as, { key, json: { workbench_id: id } });
      expect([first.status, first.json.code]).toEqual([500, "internal"]);
      const again = await raw("POST", "/api/v1/sessions", as, { key, json: { workbench_id: id } });
      expect([again.status, again.text]).toEqual([500, first.text]);
      expect(await count("chat_sessions WHERE workbench_id = $1", [id])).toBe(1);
    } finally {
      read.mockRestore();
    }
  });

  it("after losing access to the stored target, a repeat is 404 before any comparison (no details.fields)", async () => {
    const member = unique("member");
    const a = await workbench(), b = await workbench(member);
    await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $2)", [a.id, await userId(member)]);
    const sk = newKey(), uk = newKey();
    expect((await raw("POST", "/api/v1/sessions", member, { key: sk, json: { workbench_id: a.id } })).status).toBe(201);
    expect((await raw("POST", filesPath(a.id), member, { key: uk, body: form("/t.txt", "t") })).status).toBe(201);
    await s.pool.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [a.id, await userId(member)]);
    // The repeats name a workbench the caller can use: the stored target decides, and nothing about the first leaks.
    const session = await raw("POST", "/api/v1/sessions", member, { key: sk, json: { workbench_id: b.id } });
    expect([session.status, session.json.code, session.json.details]).toEqual([404, "not_found", undefined]);
    const upload = await raw("POST", filesPath(b.id), member, { key: uk, body: form("/other.txt", "x") });
    expect([upload.status, upload.json.code, upload.json.details]).toEqual([404, "not_found", undefined]);
  });
});
