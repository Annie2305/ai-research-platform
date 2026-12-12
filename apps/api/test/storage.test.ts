import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { Files } from "../src/files/files.ts";
import { ApiProblem } from "../src/errors.ts";
import { DEFAULT_STORAGE_POLICY, standaloneThreshold, type StoragePolicy } from "../src/storage/config.ts";
import { InjectedFault, PACK_FAULT_POINTS, STANDALONE_FAULT_POINTS, sha256, Storage, type FaultPoint } from "../src/storage/storage.ts";
import { call, startServer, testObjectStore, unique, type TestServer } from "./helpers.ts";

/**
 * Unified File Storage at the storage service seam (ADR-006 seam 2): AC-06 small-file packing, AC-07 recovery with fault
 * injection at every pack step, standalone large files, staging capacity and backlog metrics. The only direct SQL is
 * read-only inspection of physical placement and the single constraint probe AC-06 permits (R-23).
 */

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s?.close(); });
const store = testObjectStore();
const MIN = DEFAULT_STORAGE_POLICY.minObjectBytes;

async function workbench() {
  const as = unique("pack");
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique("storage") } });
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
async function upload(w: { as: string; id: string }, path: string, bytes: Buffer) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([new Uint8Array(bytes)]), "f.csv");
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  return { status: res.status, json: await res.json() as any };
}
const download = async (w: { as: string }, fileId: string, versionId: string) =>
  Buffer.from(await (await fetch(`${s.base}/api/v1/files/${fileId}/versions/${versionId}/content`, { headers: { "x-dev-user": w.as } })).arrayBuffer());
const csv = (rows: number, seed: string) => Buffer.from(["id,value,label", ...Array.from({ length: rows }, (_, i) => `${i},${(i * 7919) % 1000},${seed}-${i}`)].join("\n"));
/** A synthetic CSV of exactly `size` bytes. */
const csvOf = (size: number, seed: string) => { const b = Buffer.alloc(size, 0x20); csv(Math.ceil(size / 12), seed).copy(b, 0, 0, size); return b; };

// ── Read-only inspector (R-23) ──────────────────────────────────────────────────────────────────────────────
const states = async (wb: string) => (await s.pool.query<{ id: string; storage_state: string }>("SELECT id, storage_state FROM file_versions WHERE workbench_id=$1", [wb])).rows;
const stagedBlobCount = async (wb: string) => Number((await s.pool.query("SELECT count(*) AS n FROM staged_blobs WHERE workbench_id=$1", [wb])).rows[0].n);
const objects = async (wb: string) => (await s.pool.query<{ id: string; kind: string; status: string; size: string; object_key: string }>("SELECT id, kind, status, size, object_key FROM storage_objects WHERE workbench_id=$1 ORDER BY created_at", [wb])).rows;
const packEntryCounts = async (wb: string) => (await s.pool.query<{ file_version_id: string; n: string }>("SELECT file_version_id, count(*) AS n FROM pack_entries WHERE workbench_id=$1 GROUP BY 1", [wb])).rows;
/** Every key under the workbench's prefix belongs to a verified object: nothing stray, nothing missing. */
async function expectStoreMatchesVerifiedObjects(wb: string) {
  const verified = (await objects(wb)).filter(o => o.status === "verified").map(o => o.object_key).sort();
  expect(await store.list(`workbenches/${wb}/`)).toEqual(verified);
}

describe("AC-06 small file storage", () => {
  it("serves a 10 KB CSV immediately, packs it with same-workbench filler into an object of at least the minimum, and reads are unchanged", async () => {
    const w = await workbench(), other = await workbench();
    const storage = new Storage(s.pool, store, DEFAULT_STORAGE_POLICY);
    const small = csvOf(10 * 1024, "ac06");
    const v = await upload(w, "/data/ac06.csv", small);
    expect(v.status).toBe(201);
    expect(await download(w, v.json.file_id, v.json.id)).toEqual(small); // readable immediately, from staging
    expect(await states(w.id)).toEqual([{ id: v.json.id, storage_state: "staged" }]);
    expect(await storage.runPackJobNow(w.id)).toEqual({ status: "below_minimum", backlogBytes: small.length });

    // Another workbench's staged bytes must never help this workbench reach the minimum (ADR-004).
    for (let i = 0; i < 30; i++) expect((await upload(other, `/other-${i}.csv`, csvOf(10 * 1024, `o${i}`))).status).toBe(201);
    expect((await storage.runPackJobNow(w.id)).status).toBe("below_minimum");

    const filler: { file_id: string; id: string; bytes: Buffer }[] = [];
    for (let i = 0; i < 30; i++) {
      const bytes = csvOf(10 * 1024, `fill${i}`);
      filler.push({ ...(await upload(w, `/filler/f-${i}.csv`, bytes)).json, bytes });
    }
    const packed = await storage.runPackJobNow(w.id);
    expect(packed).toMatchObject({ status: "packed" });
    if (packed.status !== "packed") return;
    expect(packed.bytes).toBeGreaterThanOrEqual(MIN);
    expect(packed.bytes).toBeGreaterThanOrEqual(standaloneThreshold(DEFAULT_STORAGE_POLICY)); // with the safety margin

    const [pack] = (await objects(w.id)).filter(o => o.kind === "pack");
    expect(pack).toMatchObject({ status: "verified", id: packed.packId });
    expect(Number(pack!.size)).toBe(packed.bytes);
    expect((await store.get(pack!.object_key)).length).toBe(packed.bytes); // size checked on the final bytes
    const after = await states(w.id);
    expect(after.find(r => r.id === v.json.id)?.storage_state).toBe("packed"); // oldest first: the CSV is in the pack
    expect(after.filter(r => r.storage_state === "packed")).toHaveLength(packed.versions);
    expect(await stagedBlobCount(w.id)).toBe(after.filter(r => r.storage_state === "staged").length); // cleaned up
    expect((await states(other.id)).every(r => r.storage_state === "staged")).toBe(true);

    expect(await download(w, v.json.file_id, v.json.id)).toEqual(small); // ranged GET, verified
    for (const f of filler) expect(await download(w, f.file_id, f.id)).toEqual(f.bytes);
    await expectStoreMatchesVerifiedObjects(w.id);
  });

  it("rejects a cross-workbench pack entry in the database (ADR-004 constraint probe)", async () => {
    const a = await workbench(), b = await workbench();
    const vb = await upload(b, "/b.csv", csv(10, "b"));
    const packId = (await s.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
    await s.pool.query("INSERT INTO storage_objects(id,workbench_id,kind,object_key,size,sha256,status) VALUES($1,$2,'pack',$3,0,$4,'orphaned')", [packId, a.id, `probe/${packId}`, sha256(Buffer.alloc(0))]);
    const insert = (entryWorkbench: string) => s.pool.query("INSERT INTO pack_entries(pack_id,file_version_id,workbench_id,byte_offset,length,sha256) VALUES($1,$2,$3,0,1,$4)", [packId, vb.json.id, entryWorkbench, sha256(Buffer.alloc(0))]);
    await expect(insert(a.id)).rejects.toMatchObject({ code: "23503" }); // the version isn't workbench A's
    await expect(insert(b.id)).rejects.toMatchObject({ code: "23503" }); // the pack isn't workbench B's
    await expect(s.pool.query("INSERT INTO standalone_entries(file_version_id,object_id,workbench_id) VALUES($1,$2,$3)", [vb.json.id, packId, b.id])).rejects.toMatchObject({ code: "23503" });
  });
});

describe("standalone large files", () => {
  it("uploads and verifies large files as standalone objects before commit, and a cross-workbench copy writes them again", async () => {
    const w = await workbench(), dest = await workbench();
    const big = randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY));
    const v = await upload(w, "/big.bin", big);
    expect(v.status).toBe(201);
    expect(Object.keys(v.json)).not.toContain("storage_state"); // physical placement stays internal
    expect(await states(w.id)).toEqual([{ id: v.json.id, storage_state: "standalone" }]);
    expect(await stagedBlobCount(w.id)).toBe(0);
    const [object] = await objects(w.id);
    expect(object).toMatchObject({ kind: "standalone", status: "verified" });
    expect(Number(object!.size)).toBe(big.length);
    expect(await download(w, v.json.file_id, v.json.id)).toEqual(big);

    // Membership routes don't exist yet; seed the destination owner as a source viewer, as files.test.ts does.
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'viewer',$2)", [w.id, dest.userId]);
    const copy = await call(s.base, "POST", `/api/v1/files/${v.json.file_id}/copy`, { as: dest.as, body: { destination_workbench_id: dest.id, path: "/copied.bin" } });
    expect(copy.status).toBe(201);
    const [destObject] = await objects(dest.id);
    expect(destObject).toMatchObject({ kind: "standalone", status: "verified" });
    expect(destObject!.id).not.toBe(object!.id);
    expect(await download(dest, copy.json.file_id, copy.json.id)).toEqual(big);
    await expectStoreMatchesVerifiedObjects(w.id);
    await expectStoreMatchesVerifiedObjects(dest.id);
  });

  it("detects a corrupted standalone object on read instead of serving it", async () => {
    const w = await workbench();
    const big = randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY) + 1);
    const v = await upload(w, "/corrupt.bin", big);
    const [object] = await objects(w.id);
    const tampered = Buffer.from(big);
    tampered[100]! ^= 0xff;
    await store.put(object!.object_key, tampered);
    const res = await fetch(`${s.base}/api/v1/files/${v.json.file_id}/content`, { headers: { "x-dev-user": w.as } });
    expect(res.status).toBe(500);
    expect((await res.json() as any).code).toBe("internal");
  });
});

describe("AC-07 storage recovery (fault injection at every step)", () => {
  /** A Files service whose storage crashes at `point`, plus fault-free ones for checking and recovering. */
  async function faultyWorkbench(point: FaultPoint, policy: StoragePolicy = DEFAULT_STORAGE_POLICY) {
    const w = await workbench();
    const faulty = new Storage(s.pool, store, policy, { faults: (p, ctx) => { if (p === point && ctx.workbenchId === w.id) throw new InjectedFault(p); } });
    // Orphan grace 0: anything `uploading` in *this* workbench and not committed is an orphan.
    const healthy = new Storage(s.pool, store, { ...policy, orphanGraceSeconds: 0 });
    return { w, faulty, healthy, files: new Files(s.pool, faulty), readFiles: new Files(s.pool, healthy) };
  }

  it.each(PACK_FAULT_POINTS)("a crash at %s loses no committed version, duplicates nothing, and leaves orphans for detection", async (point) => {
    const { w, faulty, healthy, files, readFiles } = await faultyWorkbench(point);
    const written: { fileId: string; versionId: string; bytes: Buffer }[] = [];
    for (let i = 0; i < 12; i++) {
      const bytes = csvOf(25 * 1024, `${point}-${i}`);
      const v = await files.write(w.userId, w.id, `/fault/${i}.csv`, bytes);
      written.push({ fileId: v.file_id!, versionId: v.id!, bytes });
    }
    await expect(faulty.runPackJobNow(w.id)).rejects.toBeInstanceOf(InjectedFault);

    const afterCrash = await states(w.id);
    const committed = point === "pack.after_commit";
    expect(afterCrash.every(r => r.storage_state === (committed ? "packed" : "staged"))).toBe(true);
    for (const f of written) expect((await readFiles.read(w.userId, f.fileId, f.versionId)).bytes).toEqual(f.bytes);
    // Staged bytes outlive the crash; after the commit they're only leftovers for cleanup.
    expect(await stagedBlobCount(w.id)).toBe(written.length);

    const orphans = await healthy.detectOrphans({ workbenchId: w.id });
    const intentRecorded = !["pack.after_select", "pack.after_build"].includes(point);
    expect(orphans).toHaveLength(intentRecorded && !committed ? 1 : 0);
    expect(await healthy.collectGarbage({ workbenchId: w.id })).toBe(orphans.length);
    expect(await healthy.cleanupStagedBytes()).toBeGreaterThanOrEqual(committed ? written.length : 0);

    // Recovery: the next pass packs whatever is still staged, exactly once.
    if (!committed) expect(await healthy.runPackJobNow(w.id)).toMatchObject({ status: "packed", versions: written.length });
    expect((await states(w.id)).every(r => r.storage_state === "packed")).toBe(true);
    expect(await stagedBlobCount(w.id)).toBe(0);
    const entries = await packEntryCounts(w.id);
    expect(entries).toHaveLength(written.length);
    expect(entries.every(e => Number(e.n) === 1)).toBe(true);
    expect((await objects(w.id)).filter(o => o.status === "verified")).toHaveLength(1);
    for (const f of written) expect((await readFiles.read(w.userId, f.fileId, f.versionId)).bytes).toEqual(f.bytes);
    expect((await readFiles.versions(w.userId, written[0]!.fileId)).map(v => v.version)).toEqual([1]); // no duplicate versions
    await expectStoreMatchesVerifiedObjects(w.id);
  });

  it.each(STANDALONE_FAULT_POINTS)("a crash at %s commits no version and leaves only a detectable orphan", async (point) => {
    const { w, files, readFiles, healthy } = await faultyWorkbench(point);
    const first = await readFiles.write(w.userId, w.id, "/large.bin", randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY)));
    // A streamed body, as uploads arrive (ticket 47): the fault points sit on the streaming path.
    const body = randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY) + 10);
    const chunks = async function* () { for (let i = 0; i < body.length; i += 64 * 1024) yield body.subarray(i, i + 64 * 1024); };
    await expect(files.save(w.userId, first.file_id!, 1, chunks())).rejects.toBeInstanceOf(InjectedFault);
    expect((await readFiles.versions(w.userId, first.file_id!)).map(v => v.version)).toEqual([1]);
    expect(await healthy.detectOrphans({ workbenchId: w.id })).toHaveLength(1);
    expect(await healthy.collectGarbage({ workbenchId: w.id })).toBe(1);
    expect((await objects(w.id)).map(o => o.status).sort()).toEqual(["deleted", "verified"]);
    await expectStoreMatchesVerifiedObjects(w.id);
    // The file keeps working.
    const retry = randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY) + 10);
    const v2 = await readFiles.save(w.userId, first.file_id!, 1, retry);
    expect((await readFiles.read(w.userId, first.file_id!, v2.id)).bytes).toEqual(retry);
  });

  it("an ordinary failed version transaction abandons its uploaded standalone object at once", async () => {
    const w = await workbench();
    const files = new Files(s.pool, new Storage(s.pool, store, DEFAULT_STORAGE_POLICY));
    const v1 = await files.write(w.userId, w.id, "/stale.bin", randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY)));
    await files.save(w.userId, v1.file_id!, 1, Buffer.from("small v2"));
    await expect(files.save(w.userId, v1.file_id!, 1, randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY)))).rejects.toMatchObject({ code: "version_conflict" });
    expect((await objects(w.id)).map(o => o.status).sort()).toEqual(["orphaned", "verified"]);
  });
});

describe("recovery edge cases (review findings)", () => {
  it("reconcile removes an object that lands after GC already deleted its key (a late PUT)", async () => {
    const { w, healthy } = await (async () => {
      const w = await workbench();
      return { w, healthy: new Storage(s.pool, store, { ...DEFAULT_STORAGE_POLICY, orphanGraceSeconds: 0 }) };
    })();
    const files = new Files(s.pool, healthy);
    const v1 = await files.write(w.userId, w.id, "/late.bin", randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY)));
    await files.save(w.userId, v1.file_id!, 1, Buffer.from("v2"));
    await expect(files.save(w.userId, v1.file_id!, 1, randomBytes(standaloneThreshold(DEFAULT_STORAGE_POLICY)))).rejects.toMatchObject({ code: "version_conflict" });
    expect(await healthy.collectGarbage({ workbenchId: w.id })).toBe(1);
    const deleted = (await objects(w.id)).find(o => o.status === "deleted")!;
    await store.put(deleted.object_key, Buffer.from("late PUT")); // the timed-out upload completes after GC
    expect(await healthy.reconcile(`workbenches/${w.id}/`)).toEqual({ removed: [deleted.object_key], unknown: 0 });
    await expectStoreMatchesVerifiedObjects(w.id);
  });

  it("serialises staging admission across workbenches so the global limit holds under concurrency", async () => {
    const a = await workbench(), b = await workbench();
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'editor',$2)", [b.id, a.userId]);
    const used = Number((await s.pool.query("SELECT COALESCE(sum(size),0) AS n FROM staged_blobs")).rows[0].n);
    // Room for exactly one of the two 8 KiB writes, assuming no other file writes small files at this moment.
    const files = new Files(s.pool, new Storage(s.pool, store, { ...DEFAULT_STORAGE_POLICY, stagingMaxBytes: used + 10 * 1024 }));
    const results = await Promise.allSettled([a, b].map(w => files.write(a.userId, w.id, "/race.csv", csvOf(8 * 1024, w.id))));
    expect(results.filter(r => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
  });

  it("pages through a backlog of more than one page of tiny versions to reach the target", async () => {
    const w = await workbench();
    const policy: StoragePolicy = { ...DEFAULT_STORAGE_POLICY, minObjectBytes: 64 * 1024, marginBytes: 0 };
    const storage = new Storage(s.pool, store, policy);
    const files = new Files(s.pool, storage);
    for (let batch = 0; batch < 52; batch++) await Promise.all(Array.from({ length: 100 }, (_, i) => files.write(w.userId, w.id, `/tiny/${batch}-${i}.txt`, Buffer.alloc(0))));
    for (let i = 0; i < 5; i++) await files.write(w.userId, w.id, `/fill-${i}.csv`, csvOf(16 * 1024, `t${i}`));
    const result = await storage.runPackJobNow(w.id);
    expect(result).toMatchObject({ status: "packed", versions: 5204 }); // 5200 empty versions + 4 × 16 KiB reach 64 KiB
  }, 120_000);
});

describe("staging capacity and backlog monitoring (AR-8.7–8.9)", () => {
  const smallPolicy: StoragePolicy = { ...DEFAULT_STORAGE_POLICY, minObjectBytes: 20 * 1024, marginBytes: 0, stagingWorkbenchMaxBytes: 40 * 1024 };

  it("refuses small writes beyond the staging limit as retryable, still accepts standalone files, and recovers once packed", async () => {
    const w = await workbench();
    const storage = new Storage(s.pool, store, smallPolicy);
    const files = new Files(s.pool, storage);
    for (let i = 0; i < 4; i++) await files.write(w.userId, w.id, `/cap-${i}.csv`, csvOf(10 * 1024, `cap${i}`));
    const refused = await files.write(w.userId, w.id, "/cap-4.csv", csvOf(10 * 1024, "cap4")).catch(e => e);
    expect(refused).toBeInstanceOf(ApiProblem);
    expect(refused).toMatchObject({ status: 503, code: "staging_capacity_exceeded", retryable: true });
    expect((await files.search(w.userId, w.id, "cap-4")).length).toBe(0); // nothing half-written
    await files.write(w.userId, w.id, "/big.csv", csvOf(20 * 1024, "big")); // at the threshold: standalone, no staging
    expect(await storage.runPackJobNow(w.id)).toMatchObject({ status: "packed" });
    await files.write(w.userId, w.id, "/cap-4.csv", csvOf(10 * 1024, "cap4"));

    // The global limit applies across workbenches too.
    const tiny = new Files(s.pool, new Storage(s.pool, store, { ...smallPolicy, stagingMaxBytes: 1 }));
    await expect(tiny.write(w.userId, w.id, "/global.csv", Buffer.from("x,y"))).rejects.toMatchObject({ code: "staging_capacity_exceeded" });
  });

  it("returns a retryable 503 staging_capacity_exceeded over HTTP when staging is full", async () => {
    const full = await startServer({ storage: new Storage(s.pool, store, { ...smallPolicy, stagingMaxBytes: 1 }) });
    try {
      const w = await workbench();
      const form = new FormData();
      form.set("path", "/full.csv");
      form.set("file", new Blob(["a,b"]), "full.csv");
      const res = await fetch(`${full.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "staging_capacity_exceeded", retryable: true });
    } finally { await full.close(); }
  });

  it("offers the job-worker only workbenches whose staged backlog can fill a pack (audit #5)", async () => {
    const small = await workbench(), full = await workbench();
    const storage = new Storage(s.pool, store, DEFAULT_STORAGE_POLICY);
    const files = new Files(s.pool, storage);
    await files.write(small.userId, small.id, "/tiny.csv", csvOf(10 * 1024, "tiny"));
    const target = standaloneThreshold(DEFAULT_STORAGE_POLICY);
    for (let i = 0; i * 32 * 1024 < target; i++) await files.write(full.userId, full.id, `/b-${i}.csv`, csvOf(32 * 1024, `b${i}`));
    const offered = await storage.workbenchesWithBacklog();
    expect(offered).toContain(full.id);
    expect(offered).not.toContain(small.id);
  });

  it("counts a damaged staged blob in the metrics with one alert, and logs it once instead of every pass (audit #15)", async () => {
    const w = await workbench();
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const storage = new Storage(s.pool, store, DEFAULT_STORAGE_POLICY, { log: (msg, fields) => lines.push({ msg, fields }) });
    const files = new Files(s.pool, storage);
    const target = standaloneThreshold(DEFAULT_STORAGE_POLICY);
    const ids: string[] = [];
    // Just over the target, so leaving the damaged one out drops the pack below it on every pass.
    for (let i = 0; (i - 1) * 10 * 1024 < target; i++) ids.push((await files.write(w.userId, w.id, `/d-${i}.csv`, csvOf(10 * 1024, `d${i}`))).id!);
    const damaged = ids[0]!;
    const original = (await s.pool.query<{ bytes: Buffer }>("SELECT bytes FROM staged_blobs WHERE file_version_id=$1", [damaged])).rows[0]!.bytes;
    const broken = Buffer.from(original);
    broken[0]! ^= 0xff;
    await s.pool.query("UPDATE staged_blobs SET bytes=$2 WHERE file_version_id=$1", [damaged, broken]); // simulated disk damage

    for (let pass = 0; pass < 3; pass++) expect((await storage.runPackJobNow(w.id)).status).toBe("below_minimum");
    expect(lines.filter(l => l.msg.includes("failed verification"))).toEqual([
      { msg: "storage: staged bytes failed verification; they will not be packed", fields: { file_version_id: damaged } },
    ]);
    const m = await storage.metrics();
    expect(m.damaged_staged_versions).toBe(1);
    expect(m.alerts.filter(a => a === "staged_bytes_damaged")).toHaveLength(1);

    // Once the version is no longer staged, it stops counting.
    await s.pool.query("UPDATE staged_blobs SET bytes=$2 WHERE file_version_id=$1", [damaged, original]);
    expect((await storage.runPackJobNow(w.id)).status).toBe("packed");
    const after = await storage.metrics();
    expect(after.damaged_staged_versions).toBe(0);
    expect(after.alerts).not.toContain("staged_bytes_damaged");
  });

  it("finds damaged staged bytes again after a restart, even when the backlog is too small to pack (Codex review of #15)", async () => {
    const w = await workbench();
    const v = await new Files(s.pool, new Storage(s.pool, store, DEFAULT_STORAGE_POLICY)).write(w.userId, w.id, "/lonely.csv", csvOf(4 * 1024, "lonely"));
    await s.pool.query("UPDATE staged_blobs SET bytes = overlay(bytes placing '\\x00'::bytea from 1) WHERE file_version_id=$1", [v.id]); // simulated disk damage
    const flagged: unknown[] = [];
    const restarted = new Storage(s.pool, store, DEFAULT_STORAGE_POLICY, { log: (msg, fields) => { if (msg.includes("failed verification")) flagged.push(fields?.file_version_id); } });
    expect(await restarted.workbenchesWithBacklog()).not.toContain(w.id); // no pack will ever look at it
    for (let sweep = 0; sweep < 2; sweep++) while ((await restarted.scrubStaged(500)) === 500); // two full sweeps
    expect(flagged.filter(id => id === v.id)).toHaveLength(1); // logged once per process, not once per sweep
    const m = await restarted.metrics(); // the shared test database may hold other tests' damaged blobs
    expect(m.damaged_staged_versions).toBeGreaterThanOrEqual(1);
    expect(m.alerts).toContain("staged_bytes_damaged");
  });

  it("reports backlog size and age, and raises capacity and retention SLA alerts", async () => {
    const w = await workbench();
    const files = new Files(s.pool, new Storage(s.pool, store, DEFAULT_STORAGE_POLICY));
    for (let i = 0; i < 3; i++) await files.write(w.userId, w.id, `/m-${i}.csv`, csvOf(8 * 1024, `m${i}`));
    const mine = 3 * 8 * 1024;

    const fresh = await new Storage(s.pool, store, DEFAULT_STORAGE_POLICY).metrics();
    expect(fresh.staged_versions).toBeGreaterThanOrEqual(3);
    expect(fresh.staged_bytes).toBeGreaterThanOrEqual(mine);
    expect(fresh.largest_workbench_staging_bytes).toBeGreaterThanOrEqual(mine);
    expect(fresh.alerts).not.toContain("retention_sla_breached");

    const later = new Date(Date.now() + 25 * 3600 * 1000);
    const aged = await new Storage(s.pool, store, { ...DEFAULT_STORAGE_POLICY, stagingWorkbenchMaxBytes: Math.ceil(mine / 0.85) }, { now: () => later }).metrics();
    expect(aged.oldest_staged_age_seconds).toBeGreaterThanOrEqual(25 * 3600 - 60);
    expect(aged.workbenches_over_retention_sla).toBeGreaterThanOrEqual(1);
    expect(aged.alerts).toEqual(expect.arrayContaining(["retention_sla_breached", "staging_capacity_high"]));
  });

  it("measures backlog age on the database's clock: this process's wall clock a day ahead raises no retention alert (ticket 50)", async () => {
    const w = await workbench();
    const files = new Files(s.pool, new Storage(s.pool, store, DEFAULT_STORAGE_POLICY));
    await files.write(w.userId, w.id, "/clock.csv", csvOf(8 * 1024, "clock"));
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 25 * 3600 * 1000);
    try {
      const m = await new Storage(s.pool, store, DEFAULT_STORAGE_POLICY).metrics();
      expect(m.oldest_staged_age_seconds).toBeLessThan(3600); // this run's staged files are minutes old
      expect(m.alerts).not.toContain("retention_sla_breached");
    } finally {
      vi.useRealTimers();
    }
  });
});
