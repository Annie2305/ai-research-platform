import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { Files, SEARCH_LIMIT } from "../src/files/files.ts";
import { resolveTool } from "../src/catalog/tool-registry.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s?.close(); });
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);
async function workbench() {
  const as = unique("files");
  const wb = await req("POST", "/api/v1/workbenches", { as, body: { name: unique("storage") } });
  const me = await req("GET", "/api/v1/me", { as });
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
async function upload(w: { as: string; id: string }, path: string, bytes: Buffer | string, expected?: number) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([new Uint8Array(Buffer.from(bytes))], { type: "text/html" }), "untrusted.html");
  if (expected !== undefined) form.set("expected_version", String(expected));
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  return { status: res.status, json: await res.json() as any };
}
const content = (w: { as: string }, file: string, version?: string) => fetch(`${s.base}/api/v1/files/${file}/${version ? `versions/${version}/` : ""}content`, { headers: { "x-dev-user": w.as } });

it("durably stores original bytes, checks integrity and serves safe attachments without physical metadata", async () => {
  const w = await workbench();
  const bytes = Buffer.from([0, 255, 128, 13, 10, 34, 0]);
  const v = await upload(w, "/raw.bin", bytes);
  expect(v.status).toBe(201);
  expect(v.json).toMatchObject({ size: bytes.length, version: 1, media_type: "application/octet-stream", sha256: createHash("sha256").update(bytes).digest("hex") });
  expect(Object.keys(v.json).sort()).toEqual(["id", "file_id", "version", "size", "media_type", "sha256", "created_at", "provenance"].sort());
  // Independent service instance reads durable PostgreSQL state.
  expect((await new Files(s.pool).read(w.userId, v.json.file_id)).bytes).toEqual(bytes);
  const res = await content(w, v.json.file_id, v.json.id);
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
  const html = await upload(w, "/evil.html", "<script>alert(1)</script>");
  expect((await content(w, html.json.file_id)).headers.get("content-type")).toBe("application/octet-stream");
  await s.pool.query("UPDATE staged_blobs SET bytes=$2 WHERE file_version_id=$1", [v.json.id, Buffer.alloc(bytes.length)]);
  const corrupt = await content(w, v.json.file_id);
  expect(corrupt.status).toBe(500);
  expect(await corrupt.json()).toMatchObject({ code: "internal", message: "File integrity verification failed" });
});

it("allocates consecutive immutable versions under concurrency and rejects a stale UI save", async () => {
  const w = await workbench();
  const versions = await Promise.all(Array.from({ length: 8 }, (_, n) => upload(w, "/same/path.txt", `content ${n}`)));
  expect(versions.map(v => v.status)).toEqual(Array(8).fill(201));
  expect(versions.map(v => v.json.version).sort((a, b) => a - b)).toEqual([1,2,3,4,5,6,7,8]);
  expect(new Set(versions.map(v => v.json.file_id)).size).toBe(1);
  const id = versions[0]!.json.file_id;
  const save = (expected: number) => req("PUT", `/api/v1/files/${id}/content`, { as: w.as, rawBody: "saved", headers: { "content-type": "application/octet-stream", "if-match": String(expected) } });
  const saves = await Promise.all([save(8), save(8)]);
  expect(saves.map(v => v.status).sort()).toEqual([201,409]);
  expect(saves.find(v => v.status === 409)!.json.code).toBe("version_conflict");
  for (const v of versions) expect(await (await content(w, id, v.json.id)).text()).toMatch(/^content [0-7]$/);
  expect((await req("GET", `/api/v1/files/${id}/versions`, { as: w.as })).json).toHaveLength(9);
});

it("create-only uploads (expected_version=0) commit exactly one file per path, also concurrently (ticket 43)", async () => {
  const w = await workbench();
  const racers = await Promise.all(Array.from({ length: 6 }, (_, n) => upload(w, "/uploads/race.txt", `racer ${n}`, 0)));
  expect(racers.map(r => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409]);
  const won = racers.find(r => r.status === 201)!;
  expect(won.json.version).toBe(1);
  for (const lost of racers.filter(r => r.status === 409)) expect(lost.json.code).toBe("version_conflict");
  expect((await req("GET", `/api/v1/files/${won.json.file_id}/versions`, { as: w.as })).json).toHaveLength(1);
  // Create-only on an existing file never adds a version; a deleted file's name is free again.
  expect((await upload(w, "/uploads/race.txt", "again", 0)).json.code).toBe("version_conflict");
  expect((await req("DELETE", `/api/v1/files/${won.json.file_id}`, { as: w.as })).status).toBe(204);
  const fresh = await upload(w, "/uploads/race.txt", "fresh", 0);
  expect(fresh.status).toBe(201);
  expect(fresh.json.file_id).not.toBe(won.json.file_id);
  // A folder at the path is a namespace conflict, not a version conflict; the conditional new version still works.
  await upload(w, "/uploads/dir/inner.txt", "x", 0);
  // …for any expected_version, and before any version check (contract 0.4.12).
  for (const expected of [undefined, 0, 1, 7]) expect((await upload(w, "/uploads/dir", "x", expected)).json.code, String(expected)).toBe("conflict");
  expect((await upload(w, "/uploads/race.txt", "v2", 1)).json.version).toBe(2);
  expect((await upload(w, "/uploads/race.txt", "stale", 1)).json.code).toBe("version_conflict");
  // Negative and non-integer values are still refused.
  expect((await upload(w, "/uploads/neg.txt", "x", -1)).status).toBe(422);
});

it("rolls back folders, files, versions and blobs on failed writes and copies", async () => {
  const w = await workbench();
  const counts = async () => (await s.pool.query(`SELECT (SELECT count(*) FROM folders WHERE workbench_id=$1) AS folders,
    (SELECT count(*) FROM files WHERE workbench_id=$1) AS files,
    (SELECT count(*) FROM file_versions WHERE workbench_id=$1) AS versions,
    (SELECT count(*) FROM staged_blobs WHERE workbench_id=$1) AS blobs`, [w.id])).rows[0];
  const empty = await counts();
  expect((await upload(w, "/ghost/deep/x.txt", "bad", 3)).status).toBe(409);
  expect(await counts()).toEqual(empty);
  expect((await upload(w, "/ghost/../x.txt", "bad")).status).toBe(422);
  expect(await counts()).toEqual(empty);
  // Force a failure after folders, file and version have been inserted, at the durable byte staging step.
  await s.pool.query(`CREATE FUNCTION reject_test_blob() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.workbench_id='${w.id}' THEN RAISE EXCEPTION 'injected storage failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_test_blob BEFORE INSERT ON staged_blobs FOR EACH ROW EXECUTE FUNCTION reject_test_blob()`);
  try {
    expect((await upload(w, "/ghost/deep/x.txt", "bad")).status).toBe(500);
    expect(await counts()).toEqual(empty);
    const source = await workbench();
    const v = await upload(source, "/source.txt", "source");
    expect((await req("POST", `/api/v1/files/${v.json.file_id}/copy`, { as: source.as, body: { destination_workbench_id: w.id, path: "/copy/deep/x.txt" } })).status).toBe(404);
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'editor',$2)", [w.id, source.userId]);
    expect((await req("POST", `/api/v1/files/${v.json.file_id}/copy`, { as: source.as, body: { destination_workbench_id: w.id, path: "/copy/deep/x.txt" } })).status).toBe(500);
    expect(await counts()).toEqual(empty);
  } finally { await s.pool.query("DROP TRIGGER reject_test_blob ON staged_blobs; DROP FUNCTION reject_test_blob()"); }
});

it("renames, moves, copies, restores and recursively soft-deletes while keeping historical bytes", async () => {
  const w = await workbench();
  const v = (await upload(w, "/a/one.txt", "original")).json;
  const folder = (await req("POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, name: "b" } })).json;
  const moved = await req("PATCH", `/api/v1/files/${v.file_id}`, { as: w.as, body: { folder_id: folder.id, name: "renamed.txt" } });
  expect(moved.json).toMatchObject({ id: v.file_id, path: "/b/renamed.txt", latest_version: 1 });
  const copied = await req("POST", `/api/v1/files/${v.file_id}/copy`, { as: w.as, body: { destination_workbench_id: w.id, path: "/copy/one.txt" } });
  expect(copied.status).toBe(201);
  expect(copied.json).toMatchObject({ version: 1, sha256: v.sha256, provenance: { kind: "copy", ref: v.id } });
  expect(copied.json.file_id).not.toBe(v.file_id);
  expect((await req("POST", `/api/v1/files/${v.file_id}/copy`, { as: w.as, body: { destination_workbench_id: w.id, path: "/copy/one.txt" } })).status).toBe(409);
  const restore = await req("POST", `/api/v1/files/${v.file_id}/versions/${v.id}/restore`, { as: w.as });
  expect(restore.json).toMatchObject({ version: 2, sha256: v.sha256, provenance: { kind: "restore", ref: v.id } });
  expect((await req("PATCH", `/api/v1/folders/${folder.id}`, { as: w.as, body: { name: "new" } })).json.path).toBe("/new");
  expect((await req("GET", `/api/v1/files/${v.file_id}`, { as: w.as })).json.path).toBe("/new/renamed.txt");
  const child = (await req("POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, parent_id: folder.id, name: "child" } })).json;
  expect((await req("PATCH", `/api/v1/folders/${folder.id}`, { as: w.as, body: { parent_id: child.id } })).status).toBe(422);
  expect((await req("DELETE", `/api/v1/folders/${folder.id}`, { as: w.as })).status).toBe(204);
  expect((await req("GET", `/api/v1/files/${v.file_id}`, { as: w.as })).status).toBe(404);
  expect(await (await content(w, v.file_id, v.id)).text()).toBe("original");
  expect((await req("POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, parent_id: child.id, name: "no" } })).status).toBe(404);
  expect((await req("GET", `/api/v1/workbenches/${w.id}/search?q=renamed`, { as: w.as })).json).toEqual([]);
});

it("resolves the same paths upward from each folder in lookups, listings, search, moves and attachments (audit #3)", async () => {
  const w = await workbench(), other = await workbench();
  await upload(other, "/deep/x/y/elsewhere.txt", "other workbench"); // another workbench's tree must not leak in
  const root = (await upload(w, "/top.txt", "root file")).json;
  const deep = (await upload(w, "/deep/x/y/z.txt", "deep file")).json;
  expect((await req("GET", `/api/v1/files/${root.file_id}`, { as: w.as })).json.path).toBe("/top.txt");
  expect((await req("GET", `/api/v1/files/${deep.file_id}`, { as: w.as })).json.path).toBe("/deep/x/y/z.txt");

  const top = (await req("GET", `/api/v1/workbenches/${w.id}/files`, { as: w.as })).json;
  expect(top.folders.map((f: { path: string }) => f.path)).toEqual(["/deep"]);
  expect(top.files.map((f: { path: string }) => f.path)).toEqual(["/top.txt"]);
  const x = (await req("GET", `/api/v1/workbenches/${w.id}/files?folder_id=${top.folders[0].id}`, { as: w.as })).json.folders[0];
  expect(x.path).toBe("/deep/x");
  const y = (await req("GET", `/api/v1/workbenches/${w.id}/files?folder_id=${x.id}`, { as: w.as })).json;
  expect(y.folders.map((f: { path: string }) => f.path)).toEqual(["/deep/x/y"]);
  const inY = (await req("GET", `/api/v1/workbenches/${w.id}/files?folder_id=${y.folders[0].id}`, { as: w.as })).json;
  expect(inY.files.map((f: { path: string }) => f.path)).toEqual(["/deep/x/y/z.txt"]);

  // Search matches folder names on the way down, only in its own workbench.
  expect((await req("GET", `/api/v1/workbenches/${w.id}/search?q=x/y`, { as: w.as })).json.map((f: { path: string }) => f.path)).toEqual(["/deep/x/y/z.txt"]);
  // The Explorer's shared scope (HC-07) asks with include_shared: nothing is shared with this workbench, so it adds nothing.
  const withShared = (await req("GET", `/api/v1/workbenches/${w.id}/search?q=x/y&include_shared=true`, { as: w.as })).json;
  expect(withShared.map((f: { path: string; shared: boolean }) => [f.path, f.shared])).toEqual([["/deep/x/y/z.txt", false]]);
  expect((await req("GET", `/api/v1/workbenches/${w.id}/search?q=x&include_shared=yes`, { as: w.as })).status).toBe(422);
  expect((await req("GET", `/api/v1/workbenches/${w.id}/search?q=x&include_shared=true&include_shared=false`, { as: w.as })).status).toBe(422);

  // Moving a middle folder changes every path below it, with no rewrite of the files themselves.
  const moved = await req("PATCH", `/api/v1/folders/${x.id}`, { as: w.as, body: { parent_id: w.id, name: "moved" } });
  expect(moved.json.path).toBe("/moved");
  expect((await req("GET", `/api/v1/files/${deep.file_id}`, { as: w.as })).json.path).toBe("/moved/y/z.txt");
  expect((await req("GET", `/api/v1/workbenches/${w.id}/search?q=moved/`, { as: w.as })).json.map((f: { path: string }) => f.path)).toEqual(["/moved/y/z.txt"]);
  expect((await req("GET", `/api/v1/workbenches/${w.id}/search?q=deep/x`, { as: w.as })).json).toEqual([]);
  expect(await new Files(s.pool).find(w.userId, w.id, { path: "/moved/y/z.txt" })).toMatchObject({ id: deep.file_id, path: "/moved/y/z.txt" });
});

it("refuses a folder move into itself or any descendant by ancestry, also below 2048 levels, and allows a name-prefix sibling (review round 1)", async () => {
  const w = await workbench();
  const mk = async (name: string, parent?: string) => (await req("POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, parent_id: parent, name } })).json;
  const a = await mk("a"), ab = await mk("ab"), child = await mk("child", a.id), grandchild = await mk("grand", child.id);
  for (const target of [a.id, child.id, grandchild.id]) expect((await req("PATCH", `/api/v1/folders/${a.id}`, { as: w.as, body: { parent_id: target } })).status).toBe(422);
  expect((await req("PATCH", `/api/v1/folders/${ab.id}`, { as: w.as, body: { parent_id: a.id } })).json.path).toBe("/a/ab");

  // A chain deeper than any path cutoff: paths stay whole, and the guard still sees the top as an ancestor.
  const depth = 2100;
  const ids = Array.from({ length: depth }, () => crypto.randomUUID());
  await s.pool.query(`INSERT INTO folders(id, workbench_id, parent_id, name) SELECT id, $1, parent, 'd' FROM unnest($2::uuid[], $3::uuid[]) AS c(id, parent)`,
    [w.id, ids, [grandchild.id, ...ids.slice(0, -1)]]);
  const deepest = ids[depth - 1]!;
  const listed = (await req("GET", `/api/v1/workbenches/${w.id}/files?folder_id=${ids[depth - 2]}`, { as: w.as })).json;
  expect(listed.folders[0].path).toBe(`/a/child/grand${"/d".repeat(depth)}`);
  expect((await req("PATCH", `/api/v1/folders/${a.id}`, { as: w.as, body: { parent_id: deepest } })).status).toBe(422);
  expect((await req("PATCH", `/api/v1/folders/${ids[0]}`, { as: w.as, body: { parent_id: deepest } })).status).toBe(422);
  expect((await s.pool.query("SELECT parent_id FROM folders WHERE id=$1", [a.id])).rows[0].parent_id).toBe(w.id);
});

it("lists a folder's path and its children from one snapshot, even with a concurrent rename (review round 1)", async () => {
  const w = await workbench();
  const v = (await upload(w, "/p/f.txt", "x")).json;
  const p = (await req("GET", `/api/v1/workbenches/${w.id}/files`, { as: w.as })).json.folders[0];
  // Between the folder's path and its children, rename both the folder and the file in another transaction.
  let renamed = false;
  const rename = async () => {
    renamed = true;
    await s.pool.query("BEGIN; UPDATE folders SET name='q' WHERE id='" + p.id + "'; UPDATE files SET name='g.txt' WHERE id='" + v.file_id + "'; COMMIT");
  };
  const intercept = <Q extends (...a: any[]) => Promise<any>>(query: Q) => (async (...args: any[]) => {
    const result = await query(...args);
    if (!renamed && typeof args[0] === "string" && args[0].includes("folder_path(f.id)")) await rename();
    return result;
  }) as Q;
  const pool = new Proxy(s.pool, {
    get(target, prop) {
      if (prop === "query") return intercept(target.query.bind(target));
      if (prop === "connect") return async () => {
        const c = await target.connect();
        const q = c.query, release = c.release;
        c.query = intercept(q.bind(c)) as typeof c.query;
        c.release = ((e?: Error | boolean) => { c.query = q; c.release = release; return release.call(c, e); }) as typeof c.release;
        return c;
      };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const listing = await new Files(pool).list(w.userId, w.id, p.id);
  expect(renamed).toBe(true);
  expect(listing.files!.map(f => f.path)).toEqual(["/p/f.txt"]); // all before the rename, never "/p/g.txt"
  expect((await new Files(s.pool).list(w.userId, w.id, p.id)).files!.map(f => f.path)).toEqual(["/q/g.txt"]);
});

it("checks permissions on every route and every model-requested file ID, including after revocation", async () => {
  const w = await workbench(), other = await workbench();
  const v = (await upload(w, "/private.txt", "private")).json;
  const mine = (await upload(other, "/other.txt", "other")).json;
  const viewer = unique("viewer");
  const user = (await req("GET", "/api/v1/me", { as: viewer })).json.id;
  await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'viewer',$2)", [w.id, user]);
  expect((await req("GET", `/api/v1/files/${v.file_id}`, { as: viewer })).status).toBe(200);
  expect((await upload({ ...w, as: viewer }, "/forbidden.txt", "x")).status).toBe(403);
  expect((await req("DELETE", `/api/v1/files/${v.file_id}`, { as: viewer })).status).toBe(403);
  expect((await content(other, v.file_id, v.id)).status).toBe(404);
  const ctx = { userId: w.userId, workbenchId: w.id };
  const invocation = { toolCallId: unique("call"), signal: undefined };
  const read = await resolveTool(s.pool, { tool_id: "read_file", version: "1.0.0" }, ctx);
  expect((await read.execute({ file_id: mine.file_id }, invocation)).isError).toBe(true);
  // Even membership in both workbenches doesn't widen an agent run's workbench boundary.
  await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'editor',$2)", [other.id, w.userId]);
  expect((await read.execute({ file_id: mine.file_id }, invocation)).text).toContain("not_found");
  expect(JSON.parse((await read.execute({ path: "/private.txt", max_bytes: 3 }, invocation)).text)).toMatchObject({ content: "pri", truncated: true, next_offset: 3 });
  expect((await read.execute({ path: "/private.txt", storage_key: "guessed" }, invocation)).text).toContain("validation_failed");
  await s.pool.query("DELETE FROM workbench_members WHERE workbench_id=$1 AND user_id=$2", [w.id, w.userId]);
  await expect(read.execute({ path: "/private.txt" }, invocation)).rejects.toMatchObject({ code: "not_found" });
});

it("runs the four bounded file tools without exposing storage details", async () => {
  const w = await workbench();
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const tool = await resolveTool(s.pool, { tool_id: name, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
    return tool.execute(args, { toolCallId: unique("call"), signal: undefined });
  };
  const write = JSON.parse((await invoke("write_file", { path: "/agent/out.txt", content: "研究 output" })).text);
  expect(write).toMatchObject({ version: 1, path: "/agent/out.txt" });
  expect((await invoke("write_file", { path: "/agent/out.txt", content: "stale", expected_version: 99 })).text).toContain("version_conflict");
  const listing = JSON.parse((await invoke("list_files", { path: "/agent" })).text);
  expect(listing.entries).toMatchObject([{ kind: "file", file_id: write.file_id }]);
  const search = JSON.parse((await invoke("search_files", { query: "AGENT/out" })).text);
  expect(search.matches).toMatchObject([{ path: "/agent/out.txt" }]);
  const read = await invoke("read_file", { path: "/agent/out.txt" });
  expect(JSON.parse(read.text).content).toBe("研究 output");
  for (const output of [write, listing, search, JSON.parse(read.text)]) expect(JSON.stringify(output)).not.toMatch(/storage_state|storage_key|staged|object_key|pack_id/);
  const aborted = new AbortController(); aborted.abort();
  const tool = await resolveTool(s.pool, { tool_id: "write_file", version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
  await expect(tool.execute({ path: "/cancelled.txt", content: "x" }, { toolCallId: "cancel", signal: aborted.signal })).rejects.toBeDefined();
});

it("bounds file search: the HTTP route returns at most 200 matches and the tool's limit reaches the query (audit #12)", async () => {
  const w = await workbench();
  const files = new Files(s.pool);
  const names = Array.from({ length: SEARCH_LIMIT + 5 }, (_, i) => `/many/hit-${String(i).padStart(3, "0")}.txt`);
  for (const path of names) await files.write(w.userId, w.id, path, Buffer.from("synthetic"));

  const http = await req("GET", `/api/v1/workbenches/${w.id}/search?q=hit-`, { as: w.as });
  expect(http.status).toBe(200);
  expect(http.json.map((f: { path: string }) => f.path)).toEqual(names.slice(0, SEARCH_LIMIT));
  expect((await files.search(w.userId, w.id, "hit-", 5)).map(f => f.path)).toEqual(names.slice(0, 5));
  await expect(files.search(w.userId, w.id, "hit-", SEARCH_LIMIT + 1)).rejects.toMatchObject({ code: "validation_failed" });

  const spy = vi.spyOn(Files.prototype, "search");
  try {
    const tool = await resolveTool(s.pool, { tool_id: "search_files", version: "1.0.0" }, { userId: w.userId, workbenchId: w.id });
    const run = async (args: Record<string, unknown>) => JSON.parse((await tool.execute(args, { toolCallId: unique("call"), signal: undefined })).text);
    expect((await run({ query: "hit-", limit: 3 })).matches.map((m: { path: string }) => m.path)).toEqual(names.slice(0, 3));
    expect((await run({ query: "hit-" })).matches).toHaveLength(20);
    expect(spy.mock.calls.map(c => c[3])).toEqual([3, 20]);
  } finally { spy.mockRestore(); }
});
