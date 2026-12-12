import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { createPool } from "../src/db/pool.ts";
import { MIGRATIONS_DIR, migrateUp } from "../src/db/migrate.ts";
import { Files, suggestedName } from "../src/files/files.ts";
import { DEFAULT_STORAGE_POLICY, loadStoragePolicy } from "../src/storage/config.ts";
import { Storage, type FaultHook } from "../src/storage/storage.ts";
import { ConfigError } from "../src/config.ts";
import { uuidv7 } from "../src/ids.ts";
import { createDatabase, dropDatabase } from "../scripts/local-postgres.ts";
import { call, isolatedObjectStore, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * HC-06: the Trash, restore until each entry's `purge_after`, and the job-worker's permanent purge after it.
 *
 * The purge and pack compaction act on every workbench, so this file uses its own database and object store
 * (convention › Unified File Storage): no other test file's entries or packs are touched, and none of theirs get in the way.
 */
const POLICY = { ...DEFAULT_STORAGE_POLICY, orphanGraceSeconds: 0 };
let s: TestServer;
let serverUrl: string;
let isolated: Awaited<ReturnType<typeof isolatedObjectStore>>;
let storage: Storage;
let storagePool: pg.Pool;
const dbName = `arp_test_trash_${process.pid}_${Date.now().toString(36)}`;
const legacyDbName = `${dbName}_legacy`;

beforeAll(async () => {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  serverUrl = url.toString().replace(/\/+$/, "");
  const databaseUrl = await createDatabase(serverUrl, dbName);
  const pool = createPool(databaseUrl);
  await migrateUp(pool);
  await pool.end();
  isolated = await isolatedObjectStore();
  storagePool = createPool(databaseUrl);
  s = await startServer({ databaseUrl, storage: storage = new Storage(storagePool, isolated.store, POLICY) });
}, 60_000);
afterAll(async () => {
  await s?.close();
  await storagePool?.end();
  await isolated?.cleanup();
  await dropDatabase(serverUrl, dbName).catch(e => console.error("drop trash test database:", e));
  await dropDatabase(serverUrl, legacyDbName).catch(() => {});
});

type Bench = { as: string; id: string; userId: string };
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);
async function user(prefix: string) {
  const as = unique(prefix);
  return { as, userId: (await req("GET", "/api/v1/me", { as })).json.id as string };
}
async function bench(prefix = "trash"): Promise<Bench> {
  const u = await user(prefix);
  const id = (await req("POST", "/api/v1/workbenches", { as: u.as, body: { name: unique(prefix) } })).json.id as string;
  return { ...u, id };
}
async function member(w: Bench, role: "editor" | "viewer") {
  const u = await user(`trash-${role}`);
  await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, $3, $4)", [w.id, u.userId, role, w.userId]);
  return u;
}
async function upload(w: Bench, path: string, bytes: Buffer | string) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([new Uint8Array(Buffer.from(bytes))]), "x");
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  expect(res.status).toBe(201);
  return await res.json() as { id: string; file_id: string; version: number; sha256: string };
}
const file = (w: { as: string }, id: string) => req("GET", `/api/v1/files/${id}`, { as: w.as });
const folderOf = async (w: Bench, fileId: string) => (await file(w, fileId)).json.folder_id as string;
const trash = (w: { as: string }, wb: string, query = "") => req("GET", `/api/v1/workbenches/${wb}/trash${query}`, { as: w.as });
const restoreFile = (w: { as: string }, id: string, body: unknown = {}) => req("POST", `/api/v1/files/${id}/restore`, { as: w.as, body });
const restoreFolder = (w: { as: string }, id: string, body: unknown = {}) => req("POST", `/api/v1/folders/${id}/restore`, { as: w.as, body });
const del = async (w: { as: string }, kind: "files" | "folders", id: string) => expect((await req("DELETE", `/api/v1/${kind}/${id}`, { as: w.as })).status).toBe(204);
const list = async (w: Bench, folderId?: string) => (await req("GET", `/api/v1/workbenches/${w.id}/files${folderId ? `?folder_id=${folderId}` : ""}`, { as: w.as })).json;
/** Sets an entry's deadline (and that of everything deleted with it) to `offset` from the database's now. */
async function due(id: string, offset: string) {
  for (const table of ["files", "folders"]) {
    await s.pool.query(`UPDATE ${table} SET purge_after = clock_timestamp() + $2::interval, trashed_at = clock_timestamp() + $2::interval - interval '30 days' WHERE trash_root = $1`, [id, offset]);
  }
}
const row = async (table: "files" | "folders", id: string) =>
  (await s.pool.query<{ deleted_at: Date; trashed_at: Date; purge_after: Date; trash_root: string; purge_retry_at: Date | null }>(
    `SELECT deleted_at, trashed_at, purge_after, trash_root, purge_retry_at FROM ${table} WHERE id = $1`, [id])).rows[0];
const exists = async (table: "files" | "folders", id: string) => (await s.pool.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rowCount === 1;
const auditEvents = async (action: string, resourceId: string) =>
  (await s.pool.query("SELECT actor_kind, actor_user_id, outcome, workbench_id, details FROM audit_events WHERE action = $1 AND resource_id = $2", [action, resourceId])).rows;
const files = () => new Files(s.pool, storage);
/** Holds the workbench lock in its own transaction until `release` (as a concurrent namespace change would). */
async function holdWorkbench(wb: string) {
  const c = await s.pool.connect();
  await c.query("BEGIN");
  await c.query("SELECT id FROM workbenches WHERE id = $1 FOR UPDATE", [wb]);
  return {
    client: c,
    release: async () => {
      const at = (await c.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
      await c.query("COMMIT");
      c.release();
      return at;
    },
  };
}
const waitingForLock = async () => {
  for (let i = 0; i < 100; i++) {
    if ((await s.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rowCount) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error("nothing waited for the workbench lock");
};

describe("Trash (HC-06)", () => {
  it("a deleted file is a Trash entry with its fixed purge date; restoring keeps its ID, versions, provenance and bytes", async () => {
    const w = await bench();
    const v1 = await upload(w, "/data/report.csv", "a,b\n1,2\n");
    const v2 = await upload(w, "/data/report.csv", "a,b\n3,4\n");
    const historyBefore = (await req("GET", `/api/v1/files/${v1.file_id}/versions`, { as: w.as })).json;
    await del(w, "files", v1.file_id);
    expect((await file(w, v1.file_id)).status).toBe(404);

    const t = await trash(w, w.id);
    expect(t.status).toBe(200);
    expect(t.json.retention_days).toBe(30);
    expect(t.json.next_cursor).toBeNull();
    const [item] = t.json.items;
    expect(item).toMatchObject({ id: v1.file_id, kind: "file", name: "report.csv", original_path: "/data/report.csv", restore_path: "/data", original_folder_in_trash: false, latest_version: 2, size: 8, file_count: null, deleted_by: { id: w.userId } });
    // purge_at is the stored purge_after: trashed_at + 30 × 24 h, both from the database.
    const r = (await row("files", v1.file_id))!;
    expect(item.purge_at).toBe(r.purge_after.toISOString());
    expect(r.purge_after.getTime() - r.trashed_at.getTime()).toBe(30 * 24 * 3600 * 1000);
    expect(item.deleted_at).toBe(r.deleted_at.toISOString());

    const restored = await restoreFile(w, v1.file_id);
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(restored.json).toMatchObject({ id: v1.file_id, path: "/data/report.csv", latest_version: 2, deleted: false });
    expect((await req("GET", `/api/v1/files/${v1.file_id}/versions`, { as: w.as })).json).toEqual(historyBefore);
    const bytes = await fetch(`${s.base}/api/v1/files/${v1.file_id}/versions/${v2.id}/content`, { headers: { "x-dev-user": w.as } });
    expect(Buffer.from(await bytes.arrayBuffer()).toString()).toBe("a,b\n3,4\n");
    expect((await trash(w, w.id)).json.items).toEqual([]);
    expect(await row("files", v1.file_id)).toMatchObject({ trashed_at: null, purge_after: null, trash_root: null, purge_retry_at: null });
    // Restoring again: no longer in the Trash.
    expect((await restoreFile(w, v1.file_id)).status).toBe(404);
    expect((await auditEvents("file.undelete", v1.file_id)).map(e => e.outcome)).toEqual(["success", "failed"]);
    expect((await auditEvents("file.undelete", v1.file_id))[0]).toMatchObject({ actor_kind: "user", actor_user_id: w.userId, workbench_id: w.id });
  });

  it("starts the period after the workbench lock, so a delete that waited for it loses none of it", async () => {
    const w = await bench();
    const f = await upload(w, "/wait.txt", "w");
    const held = await holdWorkbench(w.id);
    const deleting = req("DELETE", `/api/v1/files/${f.file_id}`, { as: w.as });
    await waitingForLock();
    await new Promise(r => setTimeout(r, 300));
    const released = await held.release();
    expect((await deleting).status).toBe(204);
    const r = (await row("files", f.file_id))!;
    expect(r.deleted_at.getTime()).toBeLessThan(released.getTime()); // the transaction's start, kept for history
    expect(r.trashed_at.getTime()).toBeGreaterThanOrEqual(released.getTime());
    expect(r.purge_after.getTime() - r.trashed_at.getTime()).toBe(30 * 24 * 3600 * 1000);
  });

  it("a folder whose delete waited while a child was deleted first never purges that child before the child's own deadline", async () => {
    const w = await bench();
    const child = await upload(w, "/race/child.txt", "c");
    const other = await upload(w, "/race/other.txt", "o");
    const race = await folderOf(w, child.file_id);
    // The folder delete starts first and waits for the lock; the child delete holds the lock and commits first.
    const held = await holdWorkbench(w.id);
    const deleting = req("DELETE", `/api/v1/folders/${race}`, { as: w.as });
    await waitingForLock();
    // (The child's own transaction starts after the folder's: its `deleted_at` is later.)
    await held.client.query(
      `WITH c AS (SELECT clock_timestamp() AS t)
       UPDATE files SET deleted_at = c.t, deleted_by = $2, trash_root = id, trashed_at = c.t, purge_after = c.t + interval '30 days' FROM c WHERE id = $1`,
      [child.file_id, w.userId]);
    await held.release();
    expect((await deleting).status).toBe(204);
    const c = (await row("files", child.file_id))!, d = (await row("folders", race))!;
    expect(c.trash_root).toBe(child.file_id); // still its own entry
    expect((await row("files", other.file_id))!.trash_root).toBe(race);
    expect(d.deleted_at.getTime()).toBeLessThan(c.deleted_at.getTime()); // the old clock would have said the folder went first
    expect(d.trashed_at.getTime()).toBeGreaterThan(c.trashed_at.getTime()); // the Trash clock says it went second

    // Even if the folder came due first (as the old clock would have made it), it waits for the child's deadline.
    await s.pool.query("UPDATE folders SET purge_after = clock_timestamp() - interval '1 second' WHERE trash_root = $1", [race]);
    await s.pool.query("UPDATE files SET purge_after = clock_timestamp() - interval '1 second' WHERE trash_root = $1", [race]);
    expect(await files().purgeExpiredTrash()).toBe(0);
    expect(await exists("folders", race)).toBe(true);
    expect((await row("folders", race))!.purge_retry_at).not.toBeNull();
    expect(await auditEvents("folder.purge", race)).toEqual([]);
    expect((await trash(w, w.id)).json.items.map((i: any) => i.id)).toEqual([child.file_id]); // the folder is past its date
    // Once the child is due too (and the retry time has passed), both go.
    await due(child.file_id, "-1 second");
    await s.pool.query("UPDATE folders SET purge_retry_at = NULL WHERE id = $1", [race]);
    expect(await files().purgeExpiredTrash()).toBeGreaterThanOrEqual(1);
    expect(await exists("folders", race)).toBe(false);
    expect(await exists("files", child.file_id)).toBe(false);
    expect(await exists("files", other.file_id)).toBe(false);
  });

  it("a folder is one entry with its contents; an item deleted earlier inside it stays its own entry", async () => {
    const w = await bench();
    const a = await upload(w, "/proj/a.txt", "a");
    const b = await upload(w, "/proj/sub/b.txt", "b");
    const early = await upload(w, "/proj/early.txt", "e");
    const proj = await folderOf(w, a.file_id), sub = await folderOf(w, b.file_id);
    await del(w, "files", early.file_id);
    const earlyRow = await row("files", early.file_id);
    await del(w, "folders", proj);
    // The earlier entry keeps its own times (and purge date).
    expect(await row("files", early.file_id)).toEqual(earlyRow);
    expect(earlyRow!.trash_root).toBe(early.file_id);

    const items = (await trash(w, w.id)).json.items;
    expect(items.map((i: any) => [i.kind, i.name])).toEqual([["folder", "proj"], ["file", "early.txt"]]);
    expect(items[0]).toMatchObject({ id: proj, original_path: "/proj", restore_path: "/", file_count: 2, latest_version: null });
    expect(items[1]).toMatchObject({ original_path: "/proj/early.txt", restore_path: "/", original_folder_in_trash: true });
    // Something deleted with a folder is restored with it, not on its own.
    expect((await restoreFile(w, a.file_id)).status).toBe(404);

    const r = await restoreFolder(w, proj);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ id: proj, path: "/proj" });
    expect((await list(w, proj)).files.map((f: any) => f.name)).toEqual(["a.txt"]);
    expect((await list(w, sub)).files.map((f: any) => f.id)).toEqual([b.file_id]);
    // early.txt is still in the Trash, and now goes back into its (live again) folder.
    expect((await trash(w, w.id)).json.items).toMatchObject([{ id: early.file_id, restore_path: "/proj", original_folder_in_trash: false }]);
    expect((await restoreFile(w, early.file_id)).json).toMatchObject({ id: early.file_id, path: "/proj/early.txt" });
  });

  it("a file whose folder is in the Trash is restored to the root; a taken name is 409 with a free, valid suggestion and never overwritten", async () => {
    const w = await bench();
    const x = await upload(w, "/d/x.txt", "x");
    const d = await folderOf(w, x.file_id);
    await del(w, "files", x.file_id);
    await del(w, "folders", d);
    // No body at all is fine (the body is optional).
    const r = await req("POST", `/api/v1/files/${x.file_id}/restore`, { as: w.as });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ id: x.file_id, path: "/x.txt", folder_id: w.id });

    // Collision: a live a.txt took the name while the old one was in the Trash.
    const old = await upload(w, "/a.txt", "old");
    await del(w, "files", old.file_id);
    const live = await upload(w, "/a.txt", "new");
    await upload(w, "/a (2).txt", "taken too");
    const clash = await restoreFile(w, old.file_id);
    expect(clash.status).toBe(409);
    expect(clash.json).toMatchObject({ code: "conflict", details: { suggested_name: "a (3).txt", destination_path: "/" } });
    expect((await file(w, live.file_id)).json).toMatchObject({ path: "/a.txt", latest_version: 1 });
    expect((await trash(w, w.id)).json.items.map((i: any) => i.id)).toContain(old.file_id); // still recoverable
    expect((await restoreFile(w, old.file_id, { name: "a.txt" })).status).toBe(409);
    expect((await restoreFile(w, old.file_id, { name: "bad/name" })).status).toBe(422);
    expect((await restoreFile(w, old.file_id, { other: 1 })).status).toBe(422);
    // An explicit JSON null (or any non-object) is not a TrashRestoreInput: 422, nothing restored.
    expect((await restoreFile(w, old.file_id, null)).status).toBe(422);
    expect((await restoreFile(w, old.file_id, "a.txt")).status).toBe(422);
    expect((await restoreFile(w, old.file_id, [])).status).toBe(422);
    expect((await trash(w, w.id)).json.items.map((i: any) => i.id)).toContain(old.file_id);
    const renamed = await restoreFile(w, old.file_id, { name: "a (3).txt" });
    expect(renamed.json).toMatchObject({ id: old.file_id, path: "/a (3).txt" });
    expect((await file(w, live.file_id)).json.path).toBe("/a.txt");

    // A folder collides the same way (a folder suggestion has no extension split).
    const f1 = (await req("POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, name: "v1.0" } })).json.id as string;
    await del(w, "folders", f1);
    await req("POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, name: "v1.0" } });
    expect((await restoreFolder(w, f1)).json).toMatchObject({ code: "conflict", details: { suggested_name: "v1.0 (2)" } });

    // A 255-character name whose extension takes almost all of it: the suggestion still fits, and restores.
    const long = `a.${"x".repeat(253)}`;
    const lo = await upload(w, `/${long}`, "1");
    await del(w, "files", lo.file_id);
    await upload(w, `/${long}`, "2");
    const longClash = await restoreFile(w, lo.file_id);
    expect(longClash.status).toBe(409);
    const suggested = longClash.json.details.suggested_name as string;
    expect([...suggested].length).toBeLessThanOrEqual(255);
    expect(suggested.endsWith(" (2)")).toBe(true);
    expect((await restoreFile(w, lo.file_id, { name: suggested })).json).toMatchObject({ id: lo.file_id, name: suggested });
  });

  it("suggestedName always returns a valid name", () => {
    expect(suggestedName("report.csv", 2, "file")).toBe("report (2).csv");
    expect(suggestedName("v1.0", 2, "folder")).toBe("v1.0 (2)");
    expect(suggestedName(".env", 2, "file")).toBe(".env (2)");
    for (const name of [`${"b".repeat(251)}.csv`, `a.${"x".repeat(253)}`, `${"é".repeat(255)}`, `${"😀".repeat(200)}.${"y".repeat(54)}`]) {
      for (const n of [2, 10, 1000]) {
        const s = suggestedName(name, n, "file");
        expect([...s].length, s).toBeLessThanOrEqual(255);
        expect(s).toContain(` (${n})`);
      }
    }
    expect(suggestedName(`${"b".repeat(251)}.csv`, 2, "file")).toBe(`${"b".repeat(247)} (2).csv`);
  });

  it("members list the Trash; only owners and editors restore; others get 404", async () => {
    const w = await bench();
    const viewer = await member(w, "viewer"), editor = await member(w, "editor"), outsider = await user("trash-out");
    const f = await upload(w, "/v.txt", "v");
    await del(w, "files", f.file_id);
    expect((await trash(viewer, w.id)).json.items.map((i: any) => i.id)).toEqual([f.file_id]);
    expect((await restoreFile(viewer, f.file_id)).status).toBe(403);
    expect((await trash(outsider, w.id)).status).toBe(404);
    expect((await restoreFile(outsider, f.file_id)).status).toBe(404);
    expect((await restoreFile(editor, f.file_id)).status).toBe(200);
    const events = await auditEvents("file.undelete", f.file_id);
    expect(events.filter(e => e.outcome === "success").map(e => e.actor_user_id)).toEqual([editor.userId]);
    expect(events.filter(e => e.actor_user_id === viewer.userId).map(e => e.outcome)).toEqual(["denied"]);
    expect((await trash(w, w.id, "?limit=0")).status).toBe(422);
  });

  it("pages the Trash newest first with a cursor", async () => {
    const w = await bench();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const f = await upload(w, `/p${i}.txt`, String(i));
      await del(w, "files", f.file_id);
      ids.push(f.file_id);
    }
    const first = await trash(w, w.id, "?limit=2");
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.items.map((i: any) => i.id)).toEqual([ids[4], ids[3]]);
    const second = await trash(w, w.id, `?limit=2&cursor=${first.json.next_cursor}`);
    expect(second.json.items.map((i: any) => i.id)).toEqual([ids[2], ids[1]]);
    const third = await trash(w, w.id, `?limit=2&cursor=${second.json.next_cursor}`);
    expect(third.json).toMatchObject({ items: [{ id: ids[0] }], next_cursor: null });
    expect((await trash(w, w.id, "?cursor=bogus")).status).toBe(422);
    // A well-formed cursor with an impossible date (Date.parse would normalise it; PostgreSQL refuses it): 422, not 500.
    const cursorOf = (text: string) => Buffer.from(text, "utf8").toString("base64url");
    expect((await trash(w, w.id, `?cursor=${cursorOf(`2026-02-30 10:00:00+00|${ids[0]}`)}`)).status).toBe(422);
    expect((await trash(w, w.id, `?cursor=${cursorOf(`2026-02-30|${ids[0]}`)}`)).status).toBe(422);
    expect((await trash(w, w.id, `?cursor=${cursorOf(`2026-12-12 25:00:00+00|${ids[0]}`)}`)).status).toBe(422);
  });

  it("deleting revokes the item's grants (and those below a folder); a restore doesn't bring them back", async () => {
    const owner = await bench("trash-share"), other = await bench("trash-grantee");
    const f = await upload(owner, "/shared/s.txt", "s");
    const folder = await folderOf(owner, f.file_id);
    const g1 = await req("POST", "/api/v1/resource-grants", { as: owner.as, body: { resource_type: "file", resource_id: f.file_id, grantee_type: "user", grantee_id: other.userId, permission: "read" } });
    const g2 = await req("POST", "/api/v1/resource-grants", { as: owner.as, body: { resource_type: "folder", resource_id: folder, grantee_type: "workbench", grantee_id: other.id, permission: "read" } });
    expect([g1.status, g2.status]).toEqual([201, 201]);
    expect((await file(other, f.file_id)).json.shared).toBe(true);

    await del(owner, "folders", folder);
    const revoked = (await s.pool.query("SELECT id, revoked_by FROM resource_grants WHERE id = ANY($1::uuid[]) AND revoked_at IS NOT NULL ORDER BY id", [[g1.json.id, g2.json.id]])).rows;
    expect(revoked.map(r => r.revoked_by)).toEqual([owner.userId, owner.userId]);
    expect((await auditEvents("folder.delete", folder))[0].details).toMatchObject({ grants_revoked: 2 });
    expect((await file(other, f.file_id)).status).toBe(404);
    expect((await trash(other, owner.id)).status).toBe(404);
    expect((await restoreFolder(other, folder)).status).toBe(404);

    expect((await restoreFolder(owner, folder)).status).toBe(200);
    expect((await file(other, f.file_id)).status).toBe(404);
    expect((await req("GET", `/api/v1/workbenches/${other.id}/shared`, { as: other.as })).json).toMatchObject({ folders: [], files: [] });
  });

  it("restores and lists up to just before the deadline on the database clock, and purges just after it", async () => {
    const w = await bench();
    const keep = await upload(w, "/keep.txt", "keep");
    const gone = await upload(w, "/gone.txt", "gone");
    await del(w, "files", keep.file_id);
    await del(w, "files", gone.file_id);
    await due(keep.file_id, "1 minute"); // one minute left
    await due(gone.file_id, "-1 second"); // one second past

    expect((await trash(w, w.id)).json.items.map((i: any) => i.id)).toEqual([keep.file_id]);
    expect((await restoreFile(w, gone.file_id)).status).toBe(404);
    expect(await files().purgeExpiredTrash()).toBe(1);
    // Its staged bytes went last in the purge, through the counter trigger: the counters still match.
    expect((await storage.metrics()).staging_counter_mismatches).toBe(0);
    for (const table of ["files", "file_versions", "staged_blobs"]) {
      const col = table === "files" ? "id" : table === "file_versions" ? "file_id" : "file_version_id";
      expect((await s.pool.query(`SELECT 1 FROM ${table} WHERE ${col} = $1`, [table === "staged_blobs" ? gone.id : gone.file_id])).rowCount, table).toBe(0);
    }
    expect((await file(w, gone.file_id)).status).toBe(404);
    expect((await fetch(`${s.base}/api/v1/files/${gone.file_id}/versions/${gone.id}/content`, { headers: { "x-dev-user": w.as } })).status).toBe(404);
    expect(await auditEvents("file.purge", gone.file_id)).toMatchObject([{ actor_kind: "system", actor_user_id: null, outcome: "success", workbench_id: w.id, details: { versions: 1, files: 1, grants_revoked: 0 } }]);

    // The one still inside the period survived the purge and restores.
    expect(await exists("files", keep.file_id)).toBe(true);
    expect((await restoreFile(w, keep.file_id)).status).toBe(200);
  });

  it("purges a folder entry with everything below it, including items deleted earlier inside it", async () => {
    const w = await bench();
    const a = await upload(w, "/old/a.txt", "a");
    const b = await upload(w, "/old/deep/b.txt", "b");
    const early = await upload(w, "/old/early.txt", "e");
    const old = await folderOf(w, a.file_id), deep = await folderOf(w, b.file_id);
    await del(w, "files", early.file_id);
    await del(w, "folders", old);
    await due(early.file_id, "-1 day");
    await due(old, "-1 second");
    // The earlier entry is purged first (earliest deadline first), then the folder with the rest.
    expect(await files().purgeExpiredTrash()).toBe(2);
    expect((await s.pool.query("SELECT id FROM folders WHERE id = ANY($1::uuid[])", [[old, deep]])).rowCount).toBe(0);
    expect((await s.pool.query("SELECT id FROM files WHERE id = ANY($1::uuid[])", [[a.file_id, b.file_id, early.file_id]])).rowCount).toBe(0);
    expect(await auditEvents("folder.purge", old)).toMatchObject([{ details: { files: 2, folders: 2, versions: 2 } }]);
    expect((await list(w)).folders).toEqual([]);
  });

  it("waits while a queued job pins a version; afterwards the run keeps the input's name with no version", async () => {
    const w = await bench();
    const f = await upload(w, "/in.csv", "x,y\n");
    await del(w, "files", f.file_id);
    await due(f.file_id, "-1 day");
    const job = uuidv7(), run = uuidv7();
    await s.pool.query("INSERT INTO jobs (id, workbench_id, type, status, created_by_user) VALUES ($1, $2, 'simulation', 'queued', $3)", [job, w.id, w.userId]);
    await s.pool.query("INSERT INTO simulation_runs (id, job_id, workbench_id, initiated_by_user, parameters, output_folder, status) VALUES ($1, $2, $3, $4, '{}', '/out', 'queued')", [run, job, w.id, w.userId]);
    await s.pool.query("INSERT INTO simulation_run_inputs (simulation_run_id, file_version_id, input_name, sha256) VALUES ($1, $2, 'layout', $3)", [run, f.id, f.sha256]);
    expect(await files().purgeExpiredTrash()).toBe(0);
    expect(await exists("files", f.file_id)).toBe(true);
    expect((await row("files", f.file_id))!.purge_retry_at).not.toBeNull();

    await s.pool.query("UPDATE jobs SET status = 'cancelled', ended_at = now() WHERE id = $1", [job]);
    // Not before its retry time …
    expect(await files().purgeExpiredTrash()).toBe(0);
    // … then it goes.
    await s.pool.query("UPDATE files SET purge_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1", [f.file_id]);
    expect(await files().purgeExpiredTrash()).toBe(1);
    expect(await exists("files", f.file_id)).toBe(false);
    expect((await s.pool.query("SELECT input_name, file_version_id, sha256 FROM simulation_run_inputs WHERE simulation_run_id = $1", [run])).rows).toEqual([{ input_name: "layout", file_version_id: null, sha256: f.sha256 }]);
  });

  it("more pinned entries than one pass takes never hold up a free one", async () => {
    const w = await bench();
    const job = uuidv7(), run = uuidv7();
    await s.pool.query("INSERT INTO jobs (id, workbench_id, type, status, created_by_user) VALUES ($1, $2, 'simulation', 'queued', $3)", [job, w.id, w.userId]);
    await s.pool.query("INSERT INTO simulation_runs (id, job_id, workbench_id, initiated_by_user, parameters, output_folder, status) VALUES ($1, $2, $3, $4, '{}', '/out', 'queued')", [run, job, w.id, w.userId]);
    const pinned: string[] = [];
    for (let i = 0; i < 3; i++) {
      const f = await upload(w, `/pinned${i}.csv`, `p${i}`);
      await s.pool.query("INSERT INTO simulation_run_inputs (simulation_run_id, file_version_id, input_name, sha256) VALUES ($1, $2, $3, $4)", [run, f.id, `in${i}`, f.sha256]);
      await del(w, "files", f.file_id);
      await due(f.file_id, `-${10 - i} days`); // due before the free one
      pinned.push(f.file_id);
    }
    const free = await upload(w, "/free.csv", "free");
    await del(w, "files", free.file_id);
    await due(free.file_id, "-1 day");
    // Two per pass (fewer than the pinned entries): the first pass takes two pinned ones and postpones them …
    expect(await files().purgeExpiredTrash(2)).toBe(0);
    expect(await exists("files", free.file_id)).toBe(true);
    // … so the next takes the third pinned one and the free one.
    expect(await files().purgeExpiredTrash(2)).toBe(1);
    expect(await exists("files", free.file_id)).toBe(false);
    for (const id of pinned) expect(await exists("files", id)).toBe(true);
    expect(await files().purgeExpiredTrash(2)).toBe(0); // all postponed until their retry time

    // Passes far apart (a slow cycle, or STORAGE_PACK_INTERVAL_MS past the retry delay): the blocked entries are all
    // eligible again at the next pass, yet one never tried (due later than they were) still goes first.
    const late = await upload(w, "/late.csv", "late");
    await del(w, "files", late.file_id);
    await due(late.file_id, "-1 hour");
    await s.pool.query("UPDATE files SET purge_retry_at = clock_timestamp() - interval '1 minute' WHERE id = ANY($1::uuid[])", [pinned]);
    expect(await files().purgeExpiredTrash(3)).toBe(1); // a pass of 3 with 3 blocked entries eligible
    expect(await exists("files", late.file_id)).toBe(false);
    for (const id of pinned) expect(await exists("files", id)).toBe(true);
    await s.pool.query("UPDATE jobs SET status = 'cancelled', ended_at = now() WHERE id = $1", [job]);
    await s.pool.query("UPDATE files SET purge_retry_at = NULL WHERE id = ANY($1::uuid[])", [pinned]);
    expect(await files().purgeExpiredTrash(2)).toBe(2);
    expect(await files().purgeExpiredTrash(2)).toBe(1);
  });

  it("refuses a retention period below the Product Owner's 30 days", () => {
    expect(loadStoragePolicy({}).trashRetentionDays).toBe(30);
    expect(loadStoragePolicy({ TRASH_RETENTION_DAYS: "45" }).trashRetentionDays).toBe(45);
    expect(() => loadStoragePolicy({ TRASH_RETENTION_DAYS: "29" })).toThrow(ConfigError);
    expect(() => loadStoragePolicy({ TRASH_RETENTION_DAYS: "1" })).toThrow(/≥ 30/);
  });

  it("a longer setting applies to new deletes only: an entry's deadline never moves", async () => {
    const w = await bench();
    const before = await upload(w, "/before.txt", "b");
    await del(w, "files", before.file_id);
    const fixed = (await row("files", before.file_id))!.purge_after;
    const longer = new Storage(s.pool, isolated.store, { ...POLICY, trashRetentionDays: 60 });
    const after = await upload(w, "/after.txt", "a");
    await new Files(s.pool, longer).deleteFile(w.userId, after.file_id);
    const listing = await new Files(s.pool, longer).trash(w.userId, w.id);
    expect(listing.retention_days).toBe(60);
    expect(listing.items.find(i => i.id === before.file_id)!.purge_at).toBe(fixed.toISOString());
    const a = (await row("files", after.file_id))!;
    expect(a.purge_after.getTime() - a.trashed_at.getTime()).toBe(60 * 24 * 3600 * 1000);
    expect((await row("files", before.file_id))!.purge_after).toEqual(fixed);
  });
});

describe("Trash storage (HC-06)", () => {
  const objectOf = async (versionId: string) => (await s.pool.query<{ id: string; object_key: string; status: string; size: number }>(
    `SELECT o.id, o.object_key, o.status, o.size::int AS size FROM storage_objects o
      WHERE o.id IN (SELECT object_id FROM standalone_entries WHERE file_version_id = $1 UNION ALL SELECT pack_id FROM pack_entries WHERE file_version_id = $1)`, [versionId])).rows[0];
  const status = async (id: string) => (await s.pool.query("SELECT status FROM storage_objects WHERE id = $1", [id])).rows[0].status as string;
  const readBack = async (w: Bench, v: { file_id: string; sha256: string }) =>
    createHash("sha256").update((await files().read(w.userId, v.file_id)).bytes).digest("hex");
  /** Three staged versions (100, 150 and 150 KiB) the packer puts in one 400 KiB pack (it stops once past its target). */
  async function packOfThree(w: Bench) {
    const kib = (n: number, fill: number) => Buffer.alloc(n * 1024, fill);
    const p1 = await upload(w, "/p1.bin", kib(100, 1)), p2 = await upload(w, "/p2.bin", kib(150, 2)), p3 = await upload(w, "/p3.bin", kib(150, 3));
    expect(await storage.runPackJobNow(w.id)).toMatchObject({ status: "packed", versions: 3 });
    return { p1, p2, p3, pack: (await objectOf(p1.id))! };
  }
  async function purge(w: Bench, ...vs: { file_id: string }[]) {
    for (const v of vs) {
      await del(w, "files", v.file_id);
      await due(v.file_id, "-1 second");
    }
    expect(await files().purgeExpiredTrash()).toBeGreaterThanOrEqual(vs.length);
  }

  it("a standalone object is orphaned and collected; a pack keeping enough is rewritten without the purged bytes", async () => {
    const w = await bench();
    const large = await upload(w, "/large.bin", Buffer.alloc(400 * 1024, 7));
    const { p1, p2, p3, pack } = await packOfThree(w);
    const standalone = (await objectOf(large.id))!;
    expect(standalone.status).toBe("verified");

    await purge(w, large, p1);
    expect(await status(standalone.id)).toBe("orphaned");
    expect((await s.pool.query("SELECT dead_bytes::int AS d, status FROM storage_objects WHERE id = $1", [pack.id])).rows[0]).toEqual({ d: 100 * 1024, status: "verified" });

    expect(await storage.compactPacks()).toBe(1);
    const rewritten = (await objectOf(p2.id))!;
    expect(rewritten.id).not.toBe(pack.id);
    expect((await objectOf(p3.id))!.id).toBe(rewritten.id);
    // 300 KiB survive: at least the store's minimum object size plus margin, like any pack.
    expect(rewritten).toMatchObject({ status: "verified", size: 300 * 1024 });
    expect(rewritten.size).toBeGreaterThanOrEqual(POLICY.minObjectBytes + POLICY.marginBytes);
    expect(await status(pack.id)).toBe("orphaned");
    expect(await readBack(w, p2)).toBe(p2.sha256);
    expect(await readBack(w, p3)).toBe(p3.sha256);

    // Orphan GC then deletes the objects themselves.
    await storage.collectGarbage({ workbenchId: w.id });
    const keys = await isolated.store.list(`workbenches/${w.id}/`);
    expect(keys).not.toContain(standalone.object_key);
    expect(keys).not.toContain(pack.object_key);
    expect(keys).toContain(rewritten.object_key);
  });

  it("never writes an undersized pack: survivors below the minimum go back to staging, and the packer packs them again", async () => {
    const w = await bench();
    const { p1, p2, p3, pack } = await packOfThree(w);
    await purge(w, p2, p3); // 100 KiB survive
    const objectsBefore = (await s.pool.query("SELECT count(*)::int AS n FROM storage_objects WHERE workbench_id = $1", [w.id])).rows[0].n;
    expect(await storage.compactPacks()).toBe(1);
    expect((await s.pool.query("SELECT count(*)::int AS n FROM storage_objects WHERE workbench_id = $1", [w.id])).rows[0].n).toBe(objectsBefore); // nothing uploaded
    expect(await status(pack.id)).toBe("orphaned");
    expect((await s.pool.query("SELECT storage_state FROM file_versions WHERE id = $1", [p1.id])).rows[0].storage_state).toBe("staged");
    expect(await readBack(w, p1)).toBe(p1.sha256);
    expect((await storage.metrics()).staging_counter_mismatches).toBe(0);
    // With more staged bytes the ordinary packer takes it again, into a full-size pack.
    expect(await storage.runPackJobNow(w.id)).toMatchObject({ status: "below_minimum" });
    await upload(w, "/more.bin", Buffer.alloc(200 * 1024, 9));
    expect(await storage.runPackJobNow(w.id)).toMatchObject({ status: "packed", versions: 2 });
    const repacked = (await objectOf(p1.id))!;
    expect(repacked.size).toBeGreaterThanOrEqual(POLICY.minObjectBytes + POLICY.marginBytes);
    expect(await readBack(w, p1)).toBe(p1.sha256);
  });

  it("a read that found a version packed follows it when compaction moves it back to staging before the entry lookup", async () => {
    const w = await bench();
    const { p1, p2, p3 } = await packOfThree(w);
    await purge(w, p2, p3); // 100 KiB survive: compaction will re-stage p1
    let moved = 0;
    const faults: FaultHook = async (point, ctx) => {
      if (point !== "read.before_locate" || ctx.workbenchId !== w.id || moved) return;
      moved = await storage.compactPacks(); // commits the re-stage between the reader's state read and its lookup
    };
    const reader = new Files(s.pool, new Storage(s.pool, isolated.store, POLICY, { faults }));
    const read = await reader.read(w.userId, p1.file_id);
    expect(moved).toBe(1);
    expect((await s.pool.query("SELECT storage_state FROM file_versions WHERE id = $1", [p1.id])).rows[0].storage_state).toBe("staged");
    expect(createHash("sha256").update(read.bytes).digest("hex")).toBe(p1.sha256);
  });

  it("a read follows a version that moves twice between its looks (re-staged, then packed again)", async () => {
    const w = await bench();
    const { p1, p2, p3, pack } = await packOfThree(w);
    await purge(w, p2, p3); // compaction will re-stage p1
    const steps: string[] = [];
    const faults: FaultHook = async (point, ctx) => {
      if (ctx.workbenchId !== w.id) return;
      if (point === "read.before_locate" && !steps.includes("restaged")) {
        expect(await storage.compactPacks()).toBe(1); // packed → staged, before the reader's pack lookup
        steps.push("restaged");
      } else if (point === "read.after_miss" && !steps.includes("repacked")) {
        await upload(w, "/fill.bin", Buffer.alloc(200 * 1024, 5)); // staged → packed again, before it re-reads the state
        expect(await storage.runPackJobNow(w.id)).toMatchObject({ status: "packed" });
        steps.push("repacked");
      }
    };
    const read = await new Files(s.pool, new Storage(s.pool, isolated.store, POLICY, { faults })).read(w.userId, p1.file_id);
    expect(steps).toEqual(["restaged", "repacked"]);
    expect(createHash("sha256").update(read.bytes).digest("hex")).toBe(p1.sha256);
    const now = (await objectOf(p1.id))!;
    expect(now.id).not.toBe(pack.id);
    expect((await s.pool.query("SELECT storage_state FROM file_versions WHERE id = $1", [p1.id])).rows[0].storage_state).toBe("packed");
  });

  it("a workbench whose packer lock is busy doesn't hold up other workbenches' compaction in the same pass", async () => {
    const busyWb = await bench("trash-busy"), other = await bench("trash-free");
    // Eleven older packs with purged bytes in the busy workbench (only their rows matter: they are never touched).
    const fakes: string[] = [];
    for (let i = 0; i < 11; i++) {
      const id = uuidv7();
      fakes.push(id);
      await s.pool.query(
        `INSERT INTO storage_objects (id, workbench_id, kind, object_key, size, sha256, status, status_changed_at, dead_bytes)
         VALUES ($1, $2, 'pack', $3, 1, repeat('0', 64), 'verified', clock_timestamp() - interval '1 day', 1)`, [id, busyWb.id, `workbenches/${busyWb.id}/packs/${id}`]);
    }
    const { p1, p2, pack } = await packOfThree(other);
    await purge(other, p1);
    const holder = await s.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(16016, hashtext($1))", [busyWb.id]); // another worker packing it
      expect(await storage.compactPacks()).toBe(1); // ten per pass, yet the other workbench's pack is reached
      expect((await objectOf(p2.id))!.id).not.toBe(pack.id);
      // The busy workbench's packs were skipped, not postponed: they are tried as soon as the lock is free.
      expect((await s.pool.query("SELECT count(*)::int AS n FROM storage_objects WHERE id = ANY($1::uuid[]) AND compact_retry_at IS NULL AND status = 'verified'", [fakes])).rows[0].n).toBe(11);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(16016, hashtext($1))", [busyWb.id]);
      holder.release();
      await s.pool.query("UPDATE storage_objects SET status = 'deleted', dead_bytes = 0 WHERE id = ANY($1::uuid[])", [fakes]);
    }
  });

  it("stamps a purged object orphaned after the purge's other waits, so they can't use up the GC grace", async () => {
    const w = await bench();
    const big = await upload(w, "/big.bin", Buffer.alloc(400 * 1024, 4));
    const object = (await objectOf(big.id))!;
    // A finished run that used the version: the purge sets its input to NULL, waiting on that row while it is locked.
    const job = uuidv7(), run = uuidv7();
    await s.pool.query("INSERT INTO jobs (id, workbench_id, type, status, created_by_user, ended_at) VALUES ($1, $2, 'simulation', 'cancelled', $3, now())", [job, w.id, w.userId]);
    await s.pool.query("INSERT INTO simulation_runs (id, job_id, workbench_id, initiated_by_user, parameters, output_folder, status) VALUES ($1, $2, $3, $4, '{}', '/out', 'queued')", [run, job, w.id, w.userId]);
    await s.pool.query("INSERT INTO simulation_run_inputs (simulation_run_id, file_version_id, input_name, sha256) VALUES ($1, $2, 'layout', $3)", [run, big.id, big.sha256]);
    await del(w, "files", big.file_id);
    await due(big.file_id, "-1 second");
    const holder = await s.pool.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM simulation_run_inputs WHERE simulation_run_id = $1 FOR UPDATE", [run]);
    const purging = files().purgeExpiredTrash();
    await waitingForLock();
    await new Promise(r => setTimeout(r, 300));
    const released = (await holder.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
    await holder.query("COMMIT");
    holder.release();
    expect(await purging).toBeGreaterThanOrEqual(1);
    const o = (await s.pool.query<{ status: string; status_changed_at: Date }>("SELECT status, status_changed_at FROM storage_objects WHERE id = $1", [object.id])).rows[0]!;
    expect(o.status).toBe("orphaned");
    expect(o.status_changed_at.getTime()).toBeGreaterThanOrEqual(released.getTime());
  });

  it("packs that can't be compacted now wait and never hold up a compactable one", async () => {
    const blocked = await bench("trash-blocked"), other = await bench("trash-other");
    // Eleven packs (more than one pass takes) whose survivors must go back to staging, which is full.
    const halves: { file_id: string; id: string }[] = [];
    for (let i = 0; i < 11; i++) {
      halves.push(await upload(blocked, `/b${i}a.bin`, Buffer.alloc(150 * 1024, i)));
      await upload(blocked, `/b${i}b.bin`, Buffer.alloc(150 * 1024, 100 + i));
    }
    for (let i = 0; i < 11; i++) expect(await storage.runPackJobNow(blocked.id)).toMatchObject({ status: "packed", versions: 2 });
    await purge(blocked, ...halves);
    // Then one in another workbench whose survivors are big enough to go straight to a new pack.
    const { p1, p2, pack } = await packOfThree(other);
    await purge(other, p1);
    const full = new Storage(s.pool, isolated.store, { ...POLICY, stagingMaxBytes: 1 });
    expect(await full.compactPacks()).toBe(0); // the ten oldest: all postponed
    expect((await s.pool.query("SELECT count(*)::int AS n FROM storage_objects WHERE workbench_id = $1 AND compact_retry_at > clock_timestamp()", [blocked.id])).rows[0].n).toBe(10);
    expect(await full.compactPacks()).toBe(1); // the eleventh (postponed too) and the other workbench's pack
    expect((await objectOf(p2.id))!.id).not.toBe(pack.id);
    expect(await full.compactPacks()).toBe(0); // nothing eligible until the retry time
    // Once retried with room in staging, the blocked ones go too.
    await s.pool.query("UPDATE storage_objects SET compact_retry_at = clock_timestamp() - interval '1 second' WHERE workbench_id = $1 AND compact_retry_at IS NOT NULL", [blocked.id]);
    expect(await storage.compactPacks(20)).toBe(11);
    expect((await storage.metrics()).staging_counter_mismatches).toBe(0);
  });

  it("aborts, leaving the old pack in place, when orphan GC takes the replacement between its verification and the commit", async () => {
    const w = await bench();
    const { p1, p2, p3, pack } = await packOfThree(w);
    await purge(w, p1);
    let replacement: string | undefined;
    const faults: FaultHook = async (point, ctx) => {
      if (point !== "compact.after_verify" || ctx.workbenchId !== w.id) return;
      replacement = ctx.objectId;
      // Another worker's sweep, with a zero grace period: the replacement has no entries yet, so it looks orphaned.
      expect(await storage.detectOrphans({ workbenchId: w.id })).toContain(ctx.objectId);
      expect(await storage.collectGarbage({ workbenchId: w.id })).toBeGreaterThanOrEqual(1);
    };
    const racing = new Storage(s.pool, isolated.store, POLICY, { faults });
    expect(await racing.compactPacks()).toBe(0);
    expect(replacement).toBeDefined();
    expect(await status(replacement!)).toBe("deleted");
    expect(await status(pack.id)).toBe("verified");
    expect((await objectOf(p2.id))!.id).toBe(pack.id);
    expect(await readBack(w, p2)).toBe(p2.sha256);
    expect(await readBack(w, p3)).toBe(p3.sha256);
    // It waits for its retry time; then the next pass, unraced, compacts it.
    expect((await s.pool.query("SELECT compact_retry_at > clock_timestamp() AS later FROM storage_objects WHERE id = $1", [pack.id])).rows[0].later).toBe(true);
    await s.pool.query("UPDATE storage_objects SET compact_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1", [pack.id]);
    expect(await storage.compactPacks()).toBe(1);
    expect((await objectOf(p2.id))!.id).not.toBe(pack.id);
    expect(await readBack(w, p3)).toBe(p3.sha256);
  });
});

describe("Trash migration (HC-06, items deleted before 0021)", () => {
  it("makes every deleted row its own entry with 30 days from the upgrade, revokes their grants, and restores them without resurrection or collisions", async () => {
    // A database at 0020 with data the previous delete left behind.
    const legacyUrl = await createDatabase(serverUrl, legacyDbName);
    const pool: pg.Pool = createPool(legacyUrl);
    const dir = mkdtempSync(join(tmpdir(), "arp-migrations-0020-"));
    try {
      for (const f of readdirSync(MIGRATIONS_DIR)) if (/^\d{4}_/.test(f) && f < "0021") copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrateUp(pool, `${dir}/`); // loadMigrations expects a trailing slash
      const owner = uuidv7(), grantee = uuidv7(), wb = uuidv7(), as = unique("legacy-owner"), granteeAs = unique("legacy-grantee");
      await pool.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, 'Legacy Owner'), ($3, $4, 'Legacy Grantee')", [owner, `dev:${as}`, grantee, `dev:${granteeAs}`]);
      await pool.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, 'Legacy', $2)", [wb, owner]);
      await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [wb, owner]);
      const d = uuidv7(), privateOld = uuidv7(), privateNew = uuidv7(), sibling = uuidv7();
      await pool.query("INSERT INTO folders (id, workbench_id, parent_id, name) VALUES ($1, $2, $2, 'D')", [d, wb]);
      // /D/private.txt is deleted on its own (and shared), then a new /D/private.txt is created; then /D is deleted.
      await pool.query("INSERT INTO files (id, workbench_id, folder_id, name, deleted_at, deleted_by) VALUES ($1, $2, $3, 'private.txt', now() - interval '2 days', $4)", [privateOld, wb, d, owner]);
      await pool.query("INSERT INTO files (id, workbench_id, folder_id, name) VALUES ($1, $2, $3, 'private.txt'), ($4, $2, $3, 'sibling.txt')", [privateNew, wb, d, sibling]);
      // A file deleted with no deleter recorded (the old schema allowed it), shared too.
      const anonymous = uuidv7(), anonymousGrant = uuidv7();
      await pool.query("INSERT INTO files (id, workbench_id, folder_id, name, deleted_at) VALUES ($1, $2, $2, 'anonymous.txt', now() - interval '3 days')", [anonymous, wb]);
      await pool.query("INSERT INTO resource_grants (id, owner_workbench_id, resource_type, resource_id, grantee_type, grantee_id, granted_by) VALUES ($1, $2, 'file', $3, 'user', $4, $5)", [anonymousGrant, wb, anonymous, grantee, owner]);
      const grant = uuidv7();
      await pool.query("INSERT INTO resource_grants (id, owner_workbench_id, resource_type, resource_id, grantee_type, grantee_id, granted_by) VALUES ($1, $2, 'file', $3, 'user', $4, $5)", [grant, wb, privateOld, grantee, owner]);
      // The previous folder delete stamped one time on everything below it, including what was already deleted.
      await pool.query("UPDATE folders SET deleted_at = now() - interval '1 day', deleted_by = $2 WHERE id = $1", [d, owner]);
      await pool.query("UPDATE files SET deleted_at = now() - interval '1 day', deleted_by = $2 WHERE folder_id = $1", [d, owner]);

      const migrated = await migrateUp(pool);
      expect(migrated).toHaveLength(1);
      expect(migrated[0]).toMatch(/0021/);
      const at = (await pool.query<{ t: Date }>("SELECT max(applied_at) AS t FROM schema_migrations")).rows[0]!.t;
      const after = (await pool.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
      const rows = (await pool.query("SELECT id, trash_root, trashed_at, purge_after FROM folders WHERE id = $1 UNION ALL SELECT id, trash_root, trashed_at, purge_after FROM files WHERE folder_id = $1", [d])).rows;
      expect(rows).toHaveLength(4);
      for (const r of rows) {
        expect(r.trash_root).toBe(r.id);
        // The database's clock when the backfill ran (after the migration's locks), not the transaction's start.
        expect(r.trashed_at.getTime()).toBeGreaterThanOrEqual(at.getTime());
        expect(r.trashed_at.getTime()).toBeLessThanOrEqual(after.getTime());
        expect(r.purge_after.getTime() - r.trashed_at.getTime()).toBe(30 * 24 * 3600 * 1000);
      }
      expect((await pool.query("SELECT revoked_by FROM resource_grants WHERE id = $1 AND revoked_at IS NOT NULL", [grant])).rows).toEqual([{ revoked_by: owner }]);
      // No deleter recorded: revoked by the workbench's creator.
      expect((await pool.query("SELECT revoked_by FROM resource_grants WHERE id = $1 AND revoked_at IS NOT NULL", [anonymousGrant])).rows).toEqual([{ revoked_by: owner }]);
      await pool.end();

      const legacyStoragePool = createPool(legacyUrl);
      const legacy = await startServer({ databaseUrl: legacyUrl, storage: new Storage(legacyStoragePool, isolated.store, POLICY) });
      try {
        const lreq = (method: string, path: string, who = as, body?: unknown) => call(legacy.base, method, path, { as: who, body });
        const before = (await lreq("GET", `/api/v1/workbenches/${wb}/trash`)).json.items;
        expect(before.map((i: any) => i.id).sort()).toEqual([d, privateOld, privateNew, sibling, anonymous].sort());
        // While D is in the Trash, what was in it would go to the root.
        expect(before.filter((i: any) => i.kind === "file").map((i: any) => i.restore_path)).toEqual(["/", "/", "/", "/"]);
        // Who deleted anonymous.txt wasn't recorded: `deleted_by` is null (contract 0.4.22), the rest as usual.
        expect(before.find((i: any) => i.id === anonymous)).toMatchObject({ name: "anonymous.txt", deleted_by: null, original_path: "/anonymous.txt" });
        expect(before.find((i: any) => i.id === d).deleted_by).toMatchObject({ id: owner, display_name: "Legacy Owner" });
        // Restoring D brings back D only: nothing deleted earlier is resurrected, and nothing inside collides.
        const rd = await lreq("POST", `/api/v1/folders/${d}/restore`, as, {});
        expect(rd.status, JSON.stringify(rd.json)).toBe(200);
        expect((await lreq("GET", `/api/v1/workbenches/${wb}/files?folder_id=${d}`)).json.files).toEqual([]);
        const items = (await lreq("GET", `/api/v1/workbenches/${wb}/trash`)).json.items;
        expect(items.map((i: any) => [i.name, i.restore_path]).sort()).toEqual([["anonymous.txt", "/"], ["private.txt", "/D"], ["private.txt", "/D"], ["sibling.txt", "/D"]]);
        // Each restores on its own, into D now that it is live; the second private.txt collides and gets a free name.
        expect((await lreq("POST", `/api/v1/files/${privateNew}/restore`, as, {})).json).toMatchObject({ id: privateNew, path: "/D/private.txt" });
        const clash = await lreq("POST", `/api/v1/files/${privateOld}/restore`, as, {});
        expect(clash.json).toMatchObject({ code: "conflict", details: { suggested_name: "private (2).txt", destination_path: "/D" } });
        expect((await lreq("POST", `/api/v1/files/${privateOld}/restore`, as, { name: "private (2).txt" })).status).toBe(200);
        // The grant revoked by the migration stays revoked.
        expect((await lreq("GET", `/api/v1/files/${privateOld}`, granteeAs)).status).toBe(404);
        expect((await lreq("POST", `/api/v1/files/${sibling}/restore`, as, {})).json).toMatchObject({ id: sibling, path: "/D/sibling.txt" });
      } finally {
        await legacy.close();
        await legacyStoragePool.end();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await pool.end().catch(() => {});
    }
  });
});
