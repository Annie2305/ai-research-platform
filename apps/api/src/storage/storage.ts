import { createHash } from "node:crypto";
import type pg from "pg";
import { inTransaction } from "../db/pool.ts";
import { ApiProblem } from "../errors.ts";
import { uuidv7 } from "../ids.ts";
import { standaloneThreshold, type StoragePolicy } from "./config.ts";
import type { ObjectStore } from "./object-store.ts";

/**
 * Unified File Storage placement (ADR-003, ADR-004, AR-8). The only module that touches `staged_blobs`, storage
 * objects or the object store.
 *
 * - Small versions commit with their staged bytes in the caller's version transaction.
 * - Large versions are uploaded and read back *before* the version transaction, which then links them.
 * - A pack job, one workbench at a time: select → build → record intent → upload → read back and verify →
 *   one transaction flipping the versions to `packed` with their entries → separate idempotent cleanup.
 *   A crash before the transaction leaves staged bytes authoritative and an `uploading` object for orphan
 *   detection; a crash after it leaves packed metadata authoritative and staged bytes for cleanup.
 */

type Db = Pick<pg.Pool, "query"> | pg.PoolClient;
export type StorageState = "staged" | "packed" | "standalone";

/** Named fault points (R-24 test hook). The hook runs *after* the named step; throwing simulates a crash there. */
export const PACK_FAULT_POINTS = ["pack.after_select", "pack.after_build", "pack.after_record", "pack.after_upload", "pack.after_verify", "pack.in_commit", "pack.after_commit"] as const;
export const STANDALONE_FAULT_POINTS = ["standalone.after_record", "standalone.after_upload", "standalone.after_verify", "standalone.in_commit"] as const;
export const FAULT_POINTS = [...PACK_FAULT_POINTS, ...STANDALONE_FAULT_POINTS] as const;
export type FaultPoint = typeof FAULT_POINTS[number];
export type FaultHook = (point: FaultPoint, context: { workbenchId: string; objectId?: string }) => void | Promise<void>;

/** Thrown by fault hooks. Like a real crash, it skips the best-effort cleanup that ordinary failures get. */
export class InjectedFault extends Error {
  override name = "InjectedFault";
  constructor(readonly point: FaultPoint) { super(`injected fault at ${point}`); }
}

export type Placement = { kind: "staged" } | { kind: "standalone"; objectId: string; workbenchId: string };

export interface VersionLocation { id: string; workbench_id: string; size: number; sha256: string; storage_state: StorageState }

export type PackResult =
  | { status: "packed"; packId: string; versions: number; bytes: number }
  | { status: "below_minimum"; backlogBytes: number }
  | { status: "busy" };

export interface StorageMetrics {
  staged_versions: number;
  staged_bytes: number;
  /** Includes bytes of already-packed versions awaiting cleanup. */
  staging_bytes_total: number;
  staging_max_bytes: number;
  staging_utilisation: number;
  largest_workbench_staging_bytes: number;
  staging_workbench_max_bytes: number;
  oldest_staged_age_seconds: number;
  retention_sla_seconds: number;
  workbenches_over_retention_sla: number;
  uploading_objects: number;
  orphaned_objects: number;
  /** Still-staged versions whose staged bytes this process found damaged while packing; they are never packed. */
  damaged_staged_versions: number;
  alerts: ("staging_capacity_high" | "retention_sla_breached" | "orphaned_objects" | "staged_bytes_damaged")[];
}

export interface StorageOptions {
  faults?: FaultHook;
  now?: () => Date;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

const PACK_LOCK_CLASS = 16016;
/** Staged versions `scrubStaged` re-verifies per pass (each < the standalone threshold, so ≤ ~9 MiB hashed). */
const SCRUB_PAGE = 32;
const STAGING_CAPACITY_LOCK = [16017, 0] as const;
const CANDIDATE_PAGE = 5000;
const MAX_PACK_ENTRIES = 100_000;
const CAPACITY_ALERT_RATIO = 0.8;
export const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const integrityFailure = () => new ApiProblem(500, "internal", "File integrity verification failed");
export const stagingFull = () => new ApiProblem(503, "staging_capacity_exceeded", "Storage is busy. Try again shortly.", undefined, true);

export class Storage {
  constructor(
    private readonly pool: pg.Pool,
    readonly store: ObjectStore,
    readonly policy: StoragePolicy,
    private readonly options: StorageOptions = {},
  ) {}

  /**
   * Staged versions whose bytes failed verification (in `pack` or `scrubStaged`). In memory, so a restarted process
   * finds them again through the rolling scrub. Each is logged once per process; `metrics` counts it and raises
   * `staged_bytes_damaged` while it stays staged.
   */
  private readonly damagedStaged = new Set<string>();
  private scrubAfter: string | undefined;
  private noteDamaged(versionId: string) {
    if (!this.damagedStaged.has(versionId)) this.log("storage: staged bytes failed verification; they will not be packed", { file_version_id: versionId });
    this.damagedStaged.add(versionId);
  }

  private now() { return this.options.now?.() ?? new Date(); }
  private log(msg: string, fields: Record<string, unknown> = {}) { this.options.log?.(msg, fields); }
  private async fault(point: FaultPoint, workbenchId: string, objectId?: string) {
    await this.options.faults?.(point, { workbenchId, objectId });
  }

  // ── Writes ────────────────────────────────────────────────────────────────────────────────────────────────

  /** Call before the version transaction (never while holding its locks). Large bytes are uploaded and verified here. */
  async prepare(workbenchId: string, bytes: Buffer): Promise<Placement> {
    if (bytes.length < standaloneThreshold(this.policy)) return { kind: "staged" };
    const objectId = uuidv7();
    const key = `workbenches/${workbenchId}/objects/${objectId}`;
    const digest = sha256(bytes);
    await this.pool.query("INSERT INTO storage_objects(id,workbench_id,kind,object_key,size,sha256) VALUES($1,$2,'standalone',$3,$4,$5)", [objectId, workbenchId, key, bytes.length, digest]);
    try {
      await this.fault("standalone.after_record", workbenchId, objectId);
      await this.store.put(key, bytes);
      await this.fault("standalone.after_upload", workbenchId, objectId);
      const back = await this.store.get(key);
      if (back.length !== bytes.length || sha256(back) !== digest) throw new Error("standalone read-back verification failed");
      await this.fault("standalone.after_verify", workbenchId, objectId);
    } catch (e) {
      if (!(e instanceof InjectedFault)) await this.abandon({ kind: "standalone", objectId, workbenchId });
      throw e;
    }
    return { kind: "standalone", objectId, workbenchId };
  }

  /** Inside the version transaction, after the `file_versions` row (inserted with `placement.kind`) exists. */
  async commit(tx: pg.PoolClient, version: { id: string; workbench_id: string }, bytes: Buffer, placement: Placement): Promise<void> {
    if (placement.kind === "staged") {
      // Serialise admission so concurrent writers in different workbenches can't both pass the global check.
      await tx.query("SELECT pg_advisory_xact_lock($1, $2)", [...STAGING_CAPACITY_LOCK]);
      const used = (await tx.query<{ wb: string; total: string }>(
        "SELECT COALESCE(sum(size) FILTER (WHERE workbench_id=$1),0) AS wb, COALESCE(sum(size),0) AS total FROM staged_blobs", [version.workbench_id])).rows[0]!;
      if (Number(used.wb) + bytes.length > this.policy.stagingWorkbenchMaxBytes || Number(used.total) + bytes.length > this.policy.stagingMaxBytes) throw stagingFull();
      await tx.query("INSERT INTO staged_blobs(file_version_id,workbench_id,bytes,size) VALUES($1,$2,$3,$4)", [version.id, version.workbench_id, bytes, bytes.length]);
      return;
    }
    // ADR-004: a cross-workbench write re-uploads into the destination workbench; the FK also enforces it.
    if (placement.workbenchId !== version.workbench_id) throw new Error("standalone object belongs to another workbench");
    const o = (await tx.query<{ status: string; size: string; sha256: string }>("SELECT status, size, sha256 FROM storage_objects WHERE id=$1 FOR UPDATE", [placement.objectId])).rows[0];
    if (!o || o.status !== "uploading" || Number(o.size) !== bytes.length || o.sha256 !== sha256(bytes)) throw new Error("standalone object is not committable");
    await tx.query("INSERT INTO standalone_entries(file_version_id,object_id,workbench_id) VALUES($1,$2,$3)", [version.id, placement.objectId, version.workbench_id]);
    await tx.query("UPDATE storage_objects SET status='verified', status_changed_at=now() WHERE id=$1", [placement.objectId]);
    await this.fault("standalone.in_commit", version.workbench_id, placement.objectId);
  }

  /** Best effort after a failed version transaction; orphan detection catches whatever this misses. */
  async abandon(placement: Placement): Promise<void> {
    if (placement.kind === "standalone") await this.markOrphaned(placement.objectId);
  }
  private async markOrphaned(objectId: string) {
    await this.pool.query("UPDATE storage_objects SET status='orphaned', status_changed_at=now() WHERE id=$1 AND status='uploading'", [objectId])
      .catch((e: Error) => this.log("storage: could not mark an abandoned object orphaned", { object_id: objectId, error: e.message }));
  }

  // ── Reads ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Staged row, ranged GET or standalone GET, then length and SHA-256 verification; a mismatch is a hard error. */
  async read(db: Db, v: VersionLocation): Promise<Buffer> {
    let state = v.storage_state;
    for (let attempt = 0; attempt < 2; attempt++) {
      let bytes: Buffer | undefined;
      if (state === "staged") {
        bytes = (await db.query<{ bytes: Buffer }>("SELECT bytes FROM staged_blobs WHERE file_version_id=$1 AND workbench_id=$2", [v.id, v.workbench_id])).rows[0]?.bytes;
      } else {
        const loc: { object_key: string; byte_offset?: string; length?: number } | undefined = state === "packed"
          ? (await db.query<{ object_key: string; byte_offset: string; length: number }>(
            "SELECT o.object_key, e.byte_offset, e.length FROM pack_entries e JOIN storage_objects o ON o.id=e.pack_id AND o.workbench_id=e.workbench_id WHERE e.file_version_id=$1 AND e.workbench_id=$2 AND o.status='verified'", [v.id, v.workbench_id])).rows[0]
          : (await db.query<{ object_key: string }>(
            "SELECT o.object_key FROM standalone_entries e JOIN storage_objects o ON o.id=e.object_id AND o.workbench_id=e.workbench_id WHERE e.file_version_id=$1 AND e.workbench_id=$2 AND o.status='verified'", [v.id, v.workbench_id])).rows[0];
        if (!loc) throw integrityFailure();
        try {
          bytes = loc.byte_offset !== undefined ? await this.store.get(loc.object_key, { offset: Number(loc.byte_offset), length: loc.length! }) : await this.store.get(loc.object_key);
        } catch (e) {
          this.log("storage: object read failed", { file_version_id: v.id, error: (e as Error).message });
          throw integrityFailure();
        }
      }
      if (!bytes) {
        // Packed (and cleaned up) since the caller read the version row: read its current state once more.
        const next = (await db.query<{ storage_state: StorageState }>("SELECT storage_state FROM file_versions WHERE id=$1", [v.id])).rows[0]?.storage_state;
        if (!next || next === "staged") throw integrityFailure();
        state = next;
        continue;
      }
      if (bytes.length !== v.size || sha256(bytes) !== v.sha256) {
        this.log("storage: integrity verification failed", { file_version_id: v.id, storage_state: state });
        throw integrityFailure();
      }
      return bytes;
    }
    throw integrityFailure();
  }

  // ── Packing ───────────────────────────────────────────────────────────────────────────────────────────────

  /** Workbenches whose staged backlog can fill a pack (≥ the standalone threshold), oldest backlog first. */
  async workbenchesWithBacklog(): Promise<string[]> {
    return (await this.pool.query<{ workbench_id: string }>(
      "SELECT workbench_id FROM file_versions WHERE storage_state='staged' GROUP BY workbench_id HAVING sum(size) >= $1 ORDER BY min(created_at)",
      [standaloneThreshold(this.policy)])).rows.map(r => r.workbench_id);
  }

  /**
   * Re-verifies the next page of staged bytes (size and SHA-256, in PostgreSQL), wrapping around at the end, so damage
   * is found even in a backlog too small to pack and after a restart. Returns how many versions it checked.
   */
  async scrubStaged(pageSize = SCRUB_PAGE): Promise<number> {
    const rows = (await this.pool.query<{ id: string; ok: boolean }>(
      `SELECT b.file_version_id AS id, (b.size = v.size AND encode(sha256(b.bytes),'hex') = v.sha256) AS ok
       FROM staged_blobs b JOIN file_versions v ON v.id=b.file_version_id AND v.workbench_id=b.workbench_id
       WHERE v.storage_state='staged' AND ($1::uuid IS NULL OR b.file_version_id > $1) ORDER BY b.file_version_id LIMIT $2`,
      [this.scrubAfter ?? null, pageSize])).rows;
    for (const r of rows) if (!r.ok) this.noteDamaged(r.id);
    this.scrubAfter = rows.length < pageSize ? undefined : rows[rows.length - 1]!.id;
    return rows.length;
  }

  /** `runPackJobNow(workbenchId)` (R-24): one pack for one workbench, if its backlog reaches the minimum. */
  async runPackJobNow(workbenchId: string): Promise<PackResult> {
    // A session advisory lock: one packer per workbench. A killed process drops its connection and the lock.
    const lock = await this.pool.connect();
    try {
      const got = (await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok", [PACK_LOCK_CLASS, workbenchId])).rows[0]!.ok;
      if (!got) return { status: "busy" };
      return await this.pack(workbenchId);
    } finally {
      lock.release(true); // destroy the connection, which always releases the session lock
    }
  }

  private async pack(workbenchId: string): Promise<PackResult> {
    const target = standaloneThreshold(this.policy);
    // 1. Select staged versions, oldest first, up to the target size.
    // Keyset pages, so no backlog shape (many tiny or empty versions) can stall selection.
    // created_at travels as text: a JS Date would truncate microseconds and repeat rows across pages.
    type Candidate = { id: string; size: number; sha256: string; created_at: string };
    const chosen: Candidate[] = [];
    let total = 0;
    let after: { created_at: string; id: string } | undefined;
    pages: for (;;) {
      const page = (await this.pool.query<Candidate>(
        `SELECT v.id, v.size, v.sha256, v.created_at::text AS created_at FROM file_versions v JOIN staged_blobs b ON b.file_version_id=v.id AND b.workbench_id=v.workbench_id
         WHERE v.workbench_id=$1 AND v.storage_state='staged' AND ($2::timestamptz IS NULL OR (v.created_at, v.id) > ($2, $3::uuid))
         ORDER BY v.created_at, v.id LIMIT $4`, [workbenchId, after?.created_at ?? null, after?.id ?? null, CANDIDATE_PAGE])).rows;
      for (const c of page) {
        if (total >= target || chosen.length >= MAX_PACK_ENTRIES) break pages;
        // An oversize candidate (only legacy staged files can be) waits until it is the oldest and packs alone.
        if (chosen.length && total + c.size > this.policy.packMaxBytes) continue;
        chosen.push(c);
        total += c.size;
        if (chosen.length === 1 && c.size >= target) break pages;
      }
      if (page.length < CANDIDATE_PAGE) break;
      after = page[page.length - 1]!;
    }
    if (total < target) return { status: "below_minimum", backlogBytes: total };
    await this.fault("pack.after_select", workbenchId);

    // 2. Build the pack from verified staged bytes and check its final size.
    const blobs = new Map((await this.pool.query<{ file_version_id: string; bytes: Buffer }>(
      "SELECT file_version_id, bytes FROM staged_blobs WHERE file_version_id = ANY($1::uuid[]) AND workbench_id=$2", [chosen.map(c => c.id), workbenchId])).rows.map(r => [r.file_version_id, r.bytes]));
    const entries: { id: string; offset: number; length: number; sha256: string }[] = [];
    const parts: Buffer[] = [];
    let offset = 0;
    for (const c of chosen) {
      const bytes = blobs.get(c.id);
      if (!bytes || bytes.length !== c.size || sha256(bytes) !== c.sha256) {
        // Never propagate bad bytes into S3; the read path reports this version as corrupt.
        this.noteDamaged(c.id);
        continue;
      }
      entries.push({ id: c.id, offset, length: bytes.length, sha256: c.sha256 });
      parts.push(bytes);
      offset += bytes.length;
    }
    const pack = Buffer.concat(parts, offset);
    if (pack.length < target) return { status: "below_minimum", backlogBytes: pack.length };
    await this.fault("pack.after_build", workbenchId);

    // 3. Record the intent, so the object is known even if this process dies mid-upload.
    const packId = uuidv7();
    const key = `workbenches/${workbenchId}/packs/${packId}`;
    const digest = sha256(pack);
    await this.pool.query("INSERT INTO storage_objects(id,workbench_id,kind,object_key,size,sha256) VALUES($1,$2,'pack',$3,$4,$5)", [packId, workbenchId, key, pack.length, digest]);
    try {
      await this.fault("pack.after_record", workbenchId, packId);
      // 4. Upload, read back and verify.
      await this.store.put(key, pack);
      await this.fault("pack.after_upload", workbenchId, packId);
      const back = await this.store.get(key);
      if (back.length !== pack.length || sha256(back) !== digest) throw new Error("pack read-back verification failed");
      await this.fault("pack.after_verify", workbenchId, packId);

      // 5. One transaction: versions become packed, with their entries.
      await inTransaction(this.pool, async tx => {
        const o = (await tx.query<{ status: string }>("SELECT status FROM storage_objects WHERE id=$1 FOR UPDATE", [packId])).rows[0];
        if (o?.status !== "uploading") throw new Error("pack object is no longer committable");
        const ids = entries.map(e => e.id);
        const locked = await tx.query("SELECT id FROM file_versions WHERE id = ANY($1::uuid[]) AND workbench_id=$2 AND storage_state='staged' FOR UPDATE", [ids, workbenchId]);
        if (locked.rowCount !== ids.length) throw new Error("pack candidates changed; another packer committed them");
        await tx.query(
          `INSERT INTO pack_entries(pack_id,file_version_id,workbench_id,byte_offset,length,sha256)
           SELECT $1, e.id, $2, e.off, e.len, e.sha FROM unnest($3::uuid[], $4::bigint[], $5::int[], $6::text[]) AS e(id, off, len, sha)`,
          [packId, workbenchId, ids, entries.map(e => e.offset), entries.map(e => e.length), entries.map(e => e.sha256)]);
        await tx.query("UPDATE file_versions SET storage_state='packed' WHERE id = ANY($1::uuid[])", [ids]);
        await tx.query("UPDATE storage_objects SET status='verified', status_changed_at=now() WHERE id=$1", [packId]);
        await this.fault("pack.in_commit", workbenchId, packId);
      });
    } catch (e) {
      if (!(e instanceof InjectedFault)) await this.markOrphaned(packId);
      throw e;
    }
    await this.fault("pack.after_commit", workbenchId, packId);

    // 6. Separate, idempotent cleanup (R-11).
    await this.cleanupStagedBytes(entries.map(e => e.id));
    this.log("storage: pack committed", { workbench_id: workbenchId, pack_id: packId, versions: entries.length, bytes: pack.length });
    return { status: "packed", packId, versions: entries.length, bytes: pack.length };
  }

  /** Deletes staged bytes whose version is no longer staged. Idempotent; without IDs it sweeps everything. */
  async cleanupStagedBytes(versionIds?: string[]): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM staged_blobs b USING file_versions v
       WHERE v.id=b.file_version_id AND v.storage_state <> 'staged'${versionIds ? " AND b.file_version_id = ANY($1::uuid[])" : ""}`,
      versionIds ? [versionIds] : []);
    return res.rowCount ?? 0;
  }

  // ── Recovery ──────────────────────────────────────────────────────────────────────────────────────────────

  /** `uploading` objects past the grace period with nothing committed against them become `orphaned`.
   * `scope` limits the sweep to one workbench (per-workbench purge; tests). */
  async detectOrphans(scope: { workbenchId?: string } = {}): Promise<string[]> {
    const rows = (await this.pool.query<{ id: string }>(
      `UPDATE storage_objects o SET status='orphaned', status_changed_at=now()
       WHERE o.status='uploading' AND o.created_at <= COALESCE($1::timestamptz, now()) - make_interval(secs => $3) AND ($2::uuid IS NULL OR o.workbench_id=$2)
         AND NOT EXISTS (SELECT 1 FROM pack_entries e WHERE e.pack_id=o.id)
         AND NOT EXISTS (SELECT 1 FROM standalone_entries e WHERE e.object_id=o.id)
       RETURNING o.id`, [this.options.now?.() ?? null, scope.workbenchId ?? null, this.policy.orphanGraceSeconds])).rows;
    if (rows.length) this.log("storage: orphaned objects detected", { count: rows.length, object_ids: rows.map(r => r.id) });
    return rows.map(r => r.id);
  }

  /** Safe GC: deletes only orphaned objects (never referenced by a committed version), then marks them deleted.
   * An object marked orphaned on an upload error may still be landing (a timed-out PUT the server completes), so it
   * waits another grace period; `reconcile` re-deletes anything that lands even later. */
  async collectGarbage(scope: { workbenchId?: string; limit?: number } = {}): Promise<number> {
    const rows = (await this.pool.query<{ id: string; object_key: string }>(
      `SELECT o.id, o.object_key FROM storage_objects o WHERE o.status='orphaned' AND ($2::uuid IS NULL OR o.workbench_id=$2)
         AND o.status_changed_at <= COALESCE($3::timestamptz, now()) - make_interval(secs => $4)
         AND NOT EXISTS (SELECT 1 FROM pack_entries e WHERE e.pack_id=o.id)
         AND NOT EXISTS (SELECT 1 FROM standalone_entries e WHERE e.object_id=o.id)
       ORDER BY o.status_changed_at LIMIT $1`, [scope.limit ?? 100, scope.workbenchId ?? null, this.options.now?.() ?? null, this.policy.orphanGraceSeconds])).rows;
    let deleted = 0;
    for (const r of rows) {
      await this.store.delete(r.object_key);
      const res = await this.pool.query("UPDATE storage_objects SET status='deleted', status_changed_at=now() WHERE id=$1 AND status='orphaned'", [r.id]);
      deleted += res.rowCount ?? 0;
    }
    return deleted;
  }

  /** Inventory reconciliation: deletes stored keys whose object row is `deleted` (a PUT that landed after GC).
   * Keys with no row at all are only reported, never deleted: this code writes a row before every upload, so a rowless
   * key means a bucket shared with another database or environment, which an operator must look at.
   * Lists the whole prefix, so the job-worker runs it rarely. */
  async reconcile(prefix = "workbenches/"): Promise<{ removed: string[]; unknown: number }> {
    const keys = await this.store.list(prefix);
    if (!keys.length) return { removed: [], unknown: 0 };
    const rows = (await this.pool.query<{ object_key: string; status: string }>(
      "SELECT object_key, status FROM storage_objects WHERE object_key = ANY($1::text[])", [keys])).rows;
    const status = new Map(rows.map(r => [r.object_key, r.status]));
    const removed = keys.filter(k => status.get(k) === "deleted");
    for (const k of removed) await this.store.delete(k);
    const unknown = keys.filter(k => !status.has(k)).length;
    if (removed.length) this.log("storage: reconcile removed objects that landed after GC", { count: removed.length });
    if (unknown) this.log("storage: reconcile found keys with no storage record (shared bucket?)", { count: unknown });
    return { removed, unknown };
  }

  // ── Monitoring (AR-8.7–8.9) ───────────────────────────────────────────────────────────────────────────────

  async metrics(): Promise<StorageMetrics> {
    const now = this.now();
    const p = this.policy;
    const backlog = (await this.pool.query<{ n: string; bytes: string; oldest: Date | null; over_sla: string }>(
      `SELECT count(*) AS n, COALESCE(sum(b.size),0) AS bytes, min(b.staged_at) AS oldest,
              count(DISTINCT b.workbench_id) FILTER (WHERE b.staged_at <= $1) AS over_sla
       FROM staged_blobs b JOIN file_versions v ON v.id=b.file_version_id WHERE v.storage_state='staged'`,
      [new Date(now.getTime() - p.retentionSlaSeconds * 1000)])).rows[0]!;
    const staging = (await this.pool.query<{ total: string; largest: string }>(
      "SELECT COALESCE(sum(s),0) AS total, COALESCE(max(s),0) AS largest FROM (SELECT sum(size) AS s FROM staged_blobs GROUP BY workbench_id) t")).rows[0]!;
    const objects = (await this.pool.query<{ uploading: string; orphaned: string }>(
      "SELECT count(*) FILTER (WHERE status='uploading') AS uploading, count(*) FILTER (WHERE status='orphaned') AS orphaned FROM storage_objects WHERE status IN ('uploading','orphaned')")).rows[0]!;
    if (this.damagedStaged.size) {
      const still = new Set((await this.pool.query<{ id: string }>(
        "SELECT id FROM file_versions WHERE id = ANY($1::uuid[]) AND storage_state='staged'", [[...this.damagedStaged]])).rows.map(r => r.id));
      for (const id of this.damagedStaged) if (!still.has(id)) this.damagedStaged.delete(id);
    }
    const total = Number(staging.total), largest = Number(staging.largest);
    const oldestAge = backlog.oldest ? Math.max(0, Math.floor((now.getTime() - backlog.oldest.getTime()) / 1000)) : 0;
    const m: StorageMetrics = {
      staged_versions: Number(backlog.n),
      staged_bytes: Number(backlog.bytes),
      staging_bytes_total: total,
      staging_max_bytes: p.stagingMaxBytes,
      staging_utilisation: total / p.stagingMaxBytes,
      largest_workbench_staging_bytes: largest,
      staging_workbench_max_bytes: p.stagingWorkbenchMaxBytes,
      oldest_staged_age_seconds: oldestAge,
      retention_sla_seconds: p.retentionSlaSeconds,
      workbenches_over_retention_sla: Number(backlog.over_sla),
      uploading_objects: Number(objects.uploading),
      orphaned_objects: Number(objects.orphaned),
      damaged_staged_versions: this.damagedStaged.size,
      alerts: [],
    };
    if (m.staging_utilisation >= CAPACITY_ALERT_RATIO || largest / p.stagingWorkbenchMaxBytes >= CAPACITY_ALERT_RATIO) m.alerts.push("staging_capacity_high");
    if (m.workbenches_over_retention_sla > 0) m.alerts.push("retention_sla_breached");
    if (m.orphaned_objects > 0) m.alerts.push("orphaned_objects");
    if (m.damaged_staged_versions > 0) m.alerts.push("staged_bytes_damaged");
    return m;
  }
}
