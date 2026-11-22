import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool } from "../src/db/pool.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { Files } from "../src/files/files.ts";
import { uuidv7 } from "../src/ids.ts";
import { DEFAULT_STORAGE_POLICY, type StoragePolicy } from "../src/storage/config.ts";
import { InjectedFault, STAGED_FAULT_POINTS, Storage, type FaultHook } from "../src/storage/storage.ts";
import { createDatabase, dropDatabase } from "../scripts/local-postgres.ts";
import { testObjectStore } from "./helpers.ts";

/**
 * Staging counters (ticket 48, audit #4): admission reads counters instead of summing staged rows, and never holds a
 * lock shared between workbenches for a version transaction. These tests sweep reservations with a future clock and
 * corrupt the global counter on purpose, so they use their own database: other test files' writes stay untouched.
 */

let pool: pg.Pool;
let serverUrl: string;
const dbName = `arp_test_staging_${process.pid}_${Date.now().toString(36)}`;
const store = testObjectStore();

beforeAll(async () => {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  serverUrl = url.toString().replace(/\/+$/, "");
  pool = createPool(await createDatabase(serverUrl, dbName));
  await migrateUp(pool);
}, 60_000);
afterAll(async () => {
  await pool?.end();
  await dropDatabase(serverUrl, dbName).catch(e => console.error("drop staging test database:", e));
});

async function workbench() {
  const userId = uuidv7(), id = uuidv7();
  await pool.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, 'Staging test')", [userId, `test:${userId}`]);
  await pool.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, 'Staging WB', $2)", [id, userId]);
  await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [id, userId]);
  return { id, userId };
}
const csvOf = (size: number, seed: string) => { const b = Buffer.alloc(size, 0x20); Buffer.from(`id,seed\n1,${seed}\n`).copy(b); return b; };
const storage = (policy: StoragePolicy = DEFAULT_STORAGE_POLICY, faults?: FaultHook, now?: () => Date) => new Storage(pool, store, policy, { faults, now });
const files = (s: Storage = storage()) => new Files(pool, s);
const crashAt = (point: string, wb: string): FaultHook => (p, ctx) => { if (p === point && ctx.workbenchId === wb) throw new InjectedFault(p); };
const later = () => new Date(Date.now() + 2 * DEFAULT_STORAGE_POLICY.orphanGraceSeconds * 1000);
const sweep = () => storage(DEFAULT_STORAGE_POLICY, undefined, later).releaseStaleReservations();
const within = <T>(p: Promise<T>, ms = 5000) => Promise.race([p.then(() => "done"), new Promise<string>(r => setTimeout(() => r("blocked"), ms))]);

/** This workbench's counter against its staged rows, and its outstanding reservations (read-only inspection). */
async function counters(wb: string) {
  const r = (await pool.query<{ counted: string | null; actual: string; reservations: string }>(
    `SELECT (SELECT bytes FROM staging_usage WHERE workbench_id=$1) AS counted, (SELECT COALESCE(sum(size),0) FROM staged_blobs WHERE workbench_id=$1) AS actual,
            (SELECT count(*) FROM staging_reservations WHERE workbench_id=$1) AS reservations`, [wb])).rows[0]!;
  return { counted: Number(r.counted ?? 0), actual: Number(r.actual), reservations: Number(r.reservations) };
}
/** The workbench's counter equals its rows, and every counter in this database matches. */
async function expectExact(wb: string, reservations = 0) {
  const c = await counters(wb);
  expect(c.counted).toBe(c.actual);
  expect(c.reservations).toBe(reservations);
  expect((await storage().metrics()).staging_counter_mismatches).toBe(0);
  return c;
}
/** Holds a workbench's small write open inside its version transaction (after its staged insert) until released. */
function holdOpen(wb: string) {
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(r => { entered = r; });
  const gate = new Promise<void>(r => { release = r; });
  const hook: FaultHook = async (point, ctx) => { if (point === "staged.in_commit" && ctx.workbenchId === wb) { entered(); await gate; } };
  return { inside, release, storage: storage(DEFAULT_STORAGE_POLICY, hook) };
}

describe("admission without a global queue", () => {
  it("lets a small write in one workbench commit while another workbench's version transaction is still open", async () => {
    const a = await workbench(), b = await workbench();
    const held = holdOpen(a.id);
    const pending = files(held.storage).write(a.userId, a.id, "/held.csv", csvOf(8 * 1024, "held"));
    await held.inside; // A has staged its bytes and holds its version transaction open
    try {
      expect(await within(files().write(b.userId, b.id, "/free.csv", csvOf(8 * 1024, "free")))).toBe("done"); // the old global advisory lock made this wait
    } finally { held.release(); }
    await pending;
    await expectExact(a.id);
    await expectExact(b.id);
  });

  it("a second write's reservation in a workbench whose version transaction is open never blocks other workbenches (review round 1)", async () => {
    const a = await workbench(), b = await workbench();
    const held = holdOpen(a.id);
    const first = files(held.storage).write(a.userId, a.id, "/first.csv", csvOf(8 * 1024, "first"));
    await held.inside; // A's version transaction holds A's workbench row FOR UPDATE
    let reserved!: () => void;
    const reservedSignal = new Promise<void>(r => { reserved = r; });
    const signal: FaultHook = (point, ctx) => { if (point === "staged.after_reserve" && ctx.workbenchId === a.id) reserved(); };
    let second: Promise<unknown> | undefined;
    try {
      second = files(storage(DEFAULT_STORAGE_POLICY, signal)).write(a.userId, a.id, "/second.csv", csvOf(8 * 1024, "second"));
      // An FK from the reservation to `workbenches` would wait for A's lock here, holding `staging_total` meanwhile.
      expect(await within(reservedSignal)).toBe("done");
      expect(await within(files().write(b.userId, b.id, "/other.csv", csvOf(8 * 1024, "other")))).toBe("done");
    } finally { held.release(); }
    await first;
    await second; // it waited for A's commit in its own version transaction, as before
    await expectExact(a.id);
    await expectExact(b.id);
  });

  it("refuses a reservation for a workbench already at its limit with in-flight writes, leaving global room for others", async () => {
    const a = await workbench(), b = await workbench();
    const policy: StoragePolicy = { ...DEFAULT_STORAGE_POLICY, stagingWorkbenchMaxBytes: 20 * 1024 };
    const crashing = files(storage(policy, crashAt("staged.after_reserve", a.id)));
    // Two writes that never reach their commit hold 16 KiB of A's 20 KiB in reservations.
    for (let i = 0; i < 2; i++) await expect(crashing.write(a.userId, a.id, `/r-${i}.csv`, csvOf(8 * 1024, `r${i}`))).rejects.toBeInstanceOf(InjectedFault);
    expect((await counters(a.id)).reservations).toBe(2);
    // A third is refused at its reservation (not at commit), so it takes no global capacity.
    await expect(crashing.write(a.userId, a.id, "/r-2.csv", csvOf(8 * 1024, "r2"))).rejects.toMatchObject({ code: "staging_capacity_exceeded", retryable: true });
    expect((await counters(a.id)).reservations).toBe(2);
    await files(storage(policy)).write(b.userId, b.id, "/b.csv", csvOf(8 * 1024, "b"));
    expect(await sweep()).toBe(2);
    await expectExact(a.id);
    await files(storage(policy)).write(a.userId, a.id, "/r-2.csv", csvOf(8 * 1024, "r2"));
    await expectExact(a.id);
  });
});

describe("counters stay exact through failures and crashes", () => {
  it("keeps counters exact through failed writes and limit refusals (each releases its reservation)", async () => {
    const w = await workbench();
    const f = files(storage({ ...DEFAULT_STORAGE_POLICY, stagingWorkbenchMaxBytes: 20 * 1024 }));
    const v1 = await f.write(w.userId, w.id, "/f.csv", csvOf(8 * 1024, "f1"));
    await f.save(w.userId, v1.file_id!, 1, csvOf(8 * 1024, "f2"));
    await expect(f.save(w.userId, v1.file_id!, 1, csvOf(2 * 1024, "stale"))).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.write(w.userId, w.id, "/over.csv", csvOf(8 * 1024, "over"))).rejects.toMatchObject({ code: "staging_capacity_exceeded" });
    await expect(f.write(w.userId, w.id, "/bad\\name.csv", csvOf(1024, "bad"))).rejects.toMatchObject({ code: "validation_failed" });
    expect(await expectExact(w.id)).toMatchObject({ counted: 16 * 1024 });
  });

  it.each(STAGED_FAULT_POINTS)("a crash at %s commits nothing and leaves only a reservation, which the next stale sweep releases", async (point) => {
    const w = await workbench();
    await files().write(w.userId, w.id, "/kept.csv", csvOf(4 * 1024, "kept"));
    await expect(files(storage(DEFAULT_STORAGE_POLICY, crashAt(point, w.id))).write(w.userId, w.id, "/lost.csv", csvOf(6 * 1024, "lost"))).rejects.toBeInstanceOf(InjectedFault);
    expect((await pool.query("SELECT 1 FROM file_versions WHERE workbench_id=$1", [w.id])).rowCount).toBe(1);
    // The crashed write's capacity stays held (the total counts it) until its reservation is stale.
    expect(await expectExact(w.id, 1)).toMatchObject({ counted: 4 * 1024 });
    expect(await storage().releaseStaleReservations()).toBe(0); // not stale yet
    expect(await sweep()).toBe(1);
    await expectExact(w.id, 0);
  });

  it("counts a write whose reservation was released as stale while it waited, still under the global limit", async () => {
    const w = await workbench();
    const sweepFirst: FaultHook = async (point, ctx) => { if (point === "staged.after_reserve" && ctx.workbenchId === w.id) await sweep(); };
    await files(storage(DEFAULT_STORAGE_POLICY, sweepFirst)).write(w.userId, w.id, "/slow.csv", csvOf(5 * 1024, "slow"));
    expect(await expectExact(w.id)).toMatchObject({ counted: 5 * 1024 });
  });

  it("keeps counters exact through packing, a crash before cleanup, and cleanup", async () => {
    const w = await workbench();
    const policy: StoragePolicy = { ...DEFAULT_STORAGE_POLICY, minObjectBytes: 20 * 1024, marginBytes: 0 };
    const f = files(storage(policy));
    for (let i = 0; i < 3; i++) await f.write(w.userId, w.id, `/p-${i}.csv`, csvOf(8 * 1024, `p${i}`));
    expect(await expectExact(w.id)).toMatchObject({ counted: 24 * 1024 });
    await expect(storage(policy, crashAt("pack.after_commit", w.id)).runPackJobNow(w.id)).rejects.toBeInstanceOf(InjectedFault);
    // Packed, but the staged bytes are still there (and still counted) until cleanup.
    expect((await pool.query("SELECT 1 FROM file_versions WHERE workbench_id=$1 AND storage_state='packed'", [w.id])).rowCount).toBe(3);
    expect(await expectExact(w.id)).toMatchObject({ counted: 24 * 1024 });
    await storage(policy).cleanupStagedBytes();
    expect(await expectExact(w.id)).toMatchObject({ counted: 0 });
  });

  it("refuses to change a staged row's size, which the counters depend on", async () => {
    const w = await workbench();
    const v = await files().write(w.userId, w.id, "/s.csv", csvOf(2 * 1024, "s"));
    await expect(pool.query("UPDATE staged_blobs SET bytes='\\x00'::bytea, size=1 WHERE file_version_id=$1", [v.id])).rejects.toThrow(/immutable/);
    await expectExact(w.id);
  });
});

describe("drift detection and repair", () => {
  it("reports a drifted counter in the metrics and repairs it without touching correct ones", async () => {
    const w = await workbench();
    const s = storage();
    await files(s).write(w.userId, w.id, "/d.csv", csvOf(3 * 1024, "d"));
    await pool.query("UPDATE staging_usage SET bytes = bytes + 7 WHERE workbench_id=$1", [w.id]); // simulated drift
    await pool.query("UPDATE staging_total SET bytes = bytes + 5");
    const m = await s.metrics();
    expect(m.staging_counter_mismatches).toBe(2);
    expect(m.alerts).toContain("staging_counters_mismatch");
    expect(await s.repairStagingCounters()).toBe(2);
    expect(await expectExact(w.id)).toMatchObject({ counted: 3 * 1024 });
    expect((await s.metrics()).alerts).not.toContain("staging_counters_mismatch");
    expect(await s.repairStagingCounters()).toBe(0);
  });

  it("counts a missing global counter row as a mismatch, refuses small writes until repaired, then recreates it (review round 1)", async () => {
    const w = await workbench();
    const s = storage();
    await files(s).write(w.userId, w.id, "/before.csv", csvOf(2 * 1024, "before"));
    await pool.query("DELETE FROM staging_total");
    const m = await s.metrics();
    expect(m.staging_counter_mismatches).toBe(1);
    expect(m.alerts).toContain("staging_counters_mismatch");
    await expect(files(s).write(w.userId, w.id, "/during.csv", csvOf(2 * 1024, "during"))).rejects.toMatchObject({ code: "staging_capacity_exceeded" });
    expect(await s.repairStagingCounters()).toBe(1);
    await files(s).write(w.userId, w.id, "/after.csv", csvOf(2 * 1024, "after"));
    await expectExact(w.id);
  });

  it("counts reserved bytes in staging utilisation and the capacity alert, as admission does (review round 1)", async () => {
    const w = await workbench();
    await files().write(w.userId, w.id, "/u.csv", csvOf(2 * 1024, "u"));
    await expect(files(storage(DEFAULT_STORAGE_POLICY, crashAt("staged.after_reserve", w.id))).write(w.userId, w.id, "/held.csv", csvOf(16 * 1024, "held"))).rejects.toBeInstanceOf(InjectedFault);
    const before = await storage().metrics();
    expect(before.staging_reserved_bytes).toBe(16 * 1024);
    // Staged bytes alone are under 80 % of this limit; with the reservation they are over it.
    const max = Math.floor((before.staging_bytes_total + before.staging_reserved_bytes) / 0.8);
    expect(before.staging_bytes_total / max).toBeLessThan(0.8);
    const m = await storage({ ...DEFAULT_STORAGE_POLICY, stagingMaxBytes: max }).metrics();
    expect(m.staging_utilisation).toBeCloseTo((m.staging_bytes_total + m.staging_reserved_bytes) / max, 10);
    expect(m.alerts).toContain("staging_capacity_high");
    await sweep();
  });
});
