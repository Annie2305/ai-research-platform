import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { createPool } from "../src/db/pool.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { Files } from "../src/files/files.ts";
import { uuidv7 } from "../src/ids.ts";
import { DEFAULT_STORAGE_POLICY, standaloneThreshold } from "../src/storage/config.ts";
import { Storage } from "../src/storage/storage.ts";
import { createDatabase, dropDatabase } from "../scripts/local-postgres.ts";
import { isolatedObjectStore, waitFor } from "./helpers.ts";

/**
 * AC-07 with a real process (R-24): the job-worker is SIGKILLed mid-pack, after the pack is uploaded and before its
 * metadata commits. Every committed version stays readable, a restarted worker packs each version exactly once, and
 * the dead worker's uploaded object is detected as an orphan and collected.
 *
 * The job-worker packs every workbench it sees, so this file uses its own database: other test files' staged
 * versions stay untouched.
 */

const ORPHAN_GRACE_SECONDS = 2;
let pool: pg.Pool;
let databaseUrl: string;
let serverUrl: string;
const dbName = `arp_test_jobworker_${process.pid}_${Date.now().toString(36)}`;
const children: ChildProcess[] = [];
// Its own object store too: the worker reconciles the whole bucket against *its* database.
let isolated: Awaited<ReturnType<typeof isolatedObjectStore>>;
let store: typeof isolated.store;

beforeAll(async () => {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  serverUrl = url.toString().replace(/\/+$/, "");
  databaseUrl = await createDatabase(serverUrl, dbName);
  pool = createPool(databaseUrl);
  isolated = await isolatedObjectStore();
  store = isolated.store;
  await migrateUp(pool);
}, 60_000);
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await pool?.end();
  await isolated?.cleanup();
  await dropDatabase(serverUrl, dbName).catch(e => console.error("drop job-worker test database:", e));
});

function startJobWorker(env: Record<string, string> = {}) {
  // One process (no tsx CLI wrapper), so SIGKILL reaches the worker itself.
  const child = spawn(process.execPath, ["--import", "tsx", "src/job-worker/main.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      PATH: process.env.PATH ?? "",
      DEPLOYMENT_ENV: "ci",
      DATABASE_URL: databaseUrl,
      STORAGE_PACK_INTERVAL_MS: "200",
      STORAGE_ORPHAN_GRACE_SECONDS: String(ORPHAN_GRACE_SECONDS),
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? "",
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? "",
      ...isolated.env,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", d => { output += d; });
  child.stderr!.on("data", d => { output += d; });
  return { child, output: () => output };
}

it("loses no committed version when the job-worker is SIGKILLed mid-pack, and recovers without duplicates", async () => {
  const userId = uuidv7(), workbenchId = uuidv7();
  await pool.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, 'Pack process test')", [userId, `test:${userId}`]);
  await pool.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, 'Pack WB', $2)", [workbenchId, userId]);
  await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [workbenchId, userId]);
  const files = new Files(pool, new Storage(pool, store, DEFAULT_STORAGE_POLICY));
  const written: { fileId: string; versionId: string; bytes: Buffer }[] = [];
  for (let i = 0; i < 40; i++) {
    const bytes = Buffer.from(`row,value\n${String(i).repeat(10 * 1024 / String(i).length)}\n`);
    const v = await files.write(userId, workbenchId, `/sigkill/${i}.csv`, bytes);
    written.push({ fileId: v.file_id!, versionId: v.id!, bytes });
  }

  // The doomed worker uploads a pack, then hangs before verifying and committing it.
  const doomed = startJobWorker({ STORAGE_TEST_FAULT: "pack.after_upload:hang" });
  await waitFor(async () => doomed.output().includes("storage test fault reached"), 30_000).catch(() => { throw new Error(`fault not reached:\n${doomed.output()}`); });
  const [uploading] = (await pool.query<{ id: string; object_key: string; status: string }>("SELECT id, object_key, status FROM storage_objects WHERE workbench_id=$1", [workbenchId])).rows;
  expect(uploading?.status).toBe("uploading");
  expect((await store.get(uploading!.object_key)).length).toBeGreaterThan(0); // uploaded, never committed
  doomed.child.kill("SIGKILL");
  await new Promise(resolve => doomed.child.once("exit", resolve));
  expect(doomed.child.signalCode).toBe("SIGKILL");

  // Nothing committed was lost: every version is still staged and readable.
  const staged = (await pool.query<{ storage_state: string }>("SELECT storage_state FROM file_versions WHERE workbench_id=$1", [workbenchId])).rows;
  expect(staged.every(r => r.storage_state === "staged")).toBe(true);
  for (const f of written) expect((await files.read(userId, f.fileId, f.versionId)).bytes).toEqual(f.bytes);

  // A restarted worker packs what reaches the minimum, exactly once, detects the dead worker's upload as an orphan, and collects it.
  const survivor = startJobWorker();
  await waitFor(async () => {
    const r = (await pool.query<{ packs: string; staged: string; staged_bytes: string; blobs: string; orphan: string | null }>(
      `SELECT (SELECT count(*) FROM storage_objects WHERE workbench_id=$1 AND kind='pack' AND status='verified') AS packs,
              (SELECT count(*) FROM file_versions WHERE workbench_id=$1 AND storage_state='staged') AS staged,
              (SELECT COALESCE(sum(size),0) FROM file_versions WHERE workbench_id=$1 AND storage_state='staged') AS staged_bytes,
              (SELECT count(*) FROM staged_blobs WHERE workbench_id=$1) AS blobs,
              (SELECT status FROM storage_objects WHERE id=$2) AS orphan`, [workbenchId, uploading!.id])).rows[0]!;
    // Whatever stays staged is below the minimum (it waits for more filler or the retention SLA), and has its bytes.
    return Number(r.packs) > 0 && Number(r.staged_bytes) < standaloneThreshold(DEFAULT_STORAGE_POLICY) && Number(r.blobs) === Number(r.staged) && r.orphan === "deleted";
  }, 30_000).catch(() => { throw new Error(`recovery incomplete:\n${survivor.output()}`); });
  survivor.child.kill("SIGTERM");
  await new Promise(resolve => survivor.child.once("exit", resolve));

  const entries = (await pool.query<{ n: string }>("SELECT count(*) AS n FROM pack_entries WHERE workbench_id=$1 GROUP BY file_version_id", [workbenchId])).rows;
  const stillStaged = Number((await pool.query("SELECT count(*) AS n FROM file_versions WHERE workbench_id=$1 AND storage_state='staged'", [workbenchId])).rows[0].n);
  expect(entries.length + stillStaged).toBe(written.length);
  expect(entries.length).toBeGreaterThan(0);
  expect(entries.every(e => Number(e.n) === 1)).toBe(true);
  const versions = (await pool.query<{ n: string }>("SELECT count(*) AS n FROM file_versions WHERE workbench_id=$1", [workbenchId])).rows[0]!;
  expect(Number(versions.n)).toBe(written.length); // no duplicate versions
  for (const f of written) expect((await files.read(userId, f.fileId, f.versionId)).bytes).toEqual(f.bytes);
  const verified = (await pool.query<{ object_key: string }>("SELECT object_key FROM storage_objects WHERE workbench_id=$1 AND status='verified' ORDER BY object_key", [workbenchId])).rows.map(r => r.object_key);
  expect(await store.list(`workbenches/${workbenchId}/`)).toEqual(verified);
  expect(survivor.output()).toContain('"msg":"storage metrics"');
}, 90_000);
