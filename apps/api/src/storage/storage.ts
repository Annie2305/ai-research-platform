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
/** Small writes: after the global capacity reservation (before the version transaction), and inside it. */
export const STAGED_FAULT_POINTS = ["staged.after_reserve", "staged.in_commit"] as const;
/** Pack compaction (HC-06): after the replacement pack is uploaded and verified, before the commit that moves entries. */
export const COMPACT_FAULT_POINTS = ["compact.after_verify"] as const;
/** Reads (HC-06): after a version's state said its bytes are in an object, before that object's entry is looked up. */
export const READ_FAULT_POINTS = ["read.before_locate", "read.after_miss"] as const;
export const FAULT_POINTS = [...PACK_FAULT_POINTS, ...STANDALONE_FAULT_POINTS, ...STAGED_FAULT_POINTS, ...COMPACT_FAULT_POINTS, ...READ_FAULT_POINTS] as const;
export type FaultPoint = typeof FAULT_POINTS[number];
export type FaultHook = (point: FaultPoint, context: { workbenchId: string; objectId?: string }) => void | Promise<void>;

/** Thrown by fault hooks. Like a real crash, it skips the best-effort cleanup that ordinary failures get. */
export class InjectedFault extends Error {
  override name = "InjectedFault";
  constructor(readonly point: FaultPoint) { super(`injected fault at ${point}`); }
}

/** Where `prepare` put a version's bytes, with their size, SHA-256 and first bytes (for media-type sniffing). A staged
 * placement holds a global staging reservation until `commit` turns it into staged bytes or `abandon` releases it. */
export type Placement = ({ kind: "staged"; bytes: Buffer; reservation: string } | { kind: "standalone"; objectId: string; workbenchId: string }) & { size: number; sha256: string; head: Buffer };
/** Leading bytes `prepare` keeps for media-type sniffing (the longest magic-byte signature is 8). */
const HEAD_BYTES = 16;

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
  /** Bytes held by small writes between `prepare` and their version commit (or a crash, until released). */
  staging_reserved_bytes: number;
  /** Staging counters (per workbench, and the global total) that differ from the rows they count (ticket 48). */
  staging_counter_mismatches: number;
  alerts: ("staging_capacity_high" | "retention_sla_breached" | "orphaned_objects" | "staged_bytes_damaged" | "staging_counters_mismatch")[];
}

export interface StorageOptions {
  faults?: FaultHook;
  now?: () => Date;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

const PACK_LOCK_CLASS = 16016;
/** How long compaction leaves a pack it couldn't compact (staging full, a failure) before trying it again (HC-06). */
export const COMPACT_RETRY_MINUTES = 15;
/** Location lookups a read makes while compaction or the packer moves its version (each move, and each confirming
 * re-read, is one more). */
const LOCATE_ATTEMPTS = 6;
/** Staged versions `scrubStaged` re-verifies per pass (each < the standalone threshold, so ≤ ~9 MiB hashed). */
const SCRUB_PAGE = 32;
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

  /**
   * Call before the version transaction (never while holding its locks). Consumes `source` once, hashing as it goes.
   * Bytes below the standalone threshold stay in memory for staging. From the threshold on, the buffered prefix and
   * the rest of the stream go straight to a standalone object (no full copy is ever held, audit #2), which is then
   * verified by a streamed read before the version can commit (ADR-003). A failing source abandons the object.
   */
  async prepare(workbenchId: string, source: Buffer | AsyncIterable<Uint8Array>): Promise<Placement> {
    const threshold = standaloneThreshold(this.policy);
    const hash = createHash("sha256");
    let size = 0;
    let head = Buffer.alloc(0);
    const counted = (chunk: Uint8Array) => {
      hash.update(chunk);
      size += chunk.length;
      if (head.length < HEAD_BYTES) head = Buffer.concat([head, chunk.subarray(0, HEAD_BYTES - head.length)]);
      return chunk;
    };
    const iterator = (Buffer.isBuffer(source) ? (async function* () { yield source; })() : source)[Symbol.asyncIterator]();
    // A source left unfinished (a failed put, a fault, a 413) is closed, so a stream behind it (a request, an object
    // read from `stream`) is released instead of left open.
    let exhausted = false;
    const next = async () => {
      try {
        const r = await iterator.next();
        if (r.done) exhausted = true;
        return r;
      } catch (e) { exhausted = true; throw e; } // a failed iterator is finished
    };
    try {
      const placed = await this.place(workbenchId, threshold, next, counted, () => ({ size, sha256: hash.digest("hex"), head }));
      return placed.kind === "staged" ? { ...placed, reservation: await this.reserve(workbenchId, placed.size) } : placed;
    } finally {
      if (!exhausted) await iterator.return?.(undefined).catch(() => {});
    }
  }

  private async place(workbenchId: string, threshold: number, next: () => Promise<IteratorResult<Uint8Array>>, counted: (chunk: Uint8Array) => Uint8Array,
    digest: () => { size: number; sha256: string; head: Buffer }): Promise<Exclude<Placement, { kind: "staged" }> | { kind: "staged"; bytes: Buffer; size: number; sha256: string; head: Buffer }> {
    // Bytes up to the threshold are copied into one owned buffer, and only owned copies are hashed: a source that
    // reuses or mutates the chunks it yields, or yields many tiny ones, can't make the kept bytes differ from their
    // digest or pin thousands of views. Past the threshold, chunks go straight to the store (which copies or writes
    // each one before asking for the next).
    const prefix = Buffer.allocUnsafe(threshold);
    let filled = 0;
    let overflow: Buffer | undefined;
    while (filled < threshold) {
      const r = await next();
      if (r.done) {
        const d = digest();
        return { kind: "staged", bytes: Buffer.from(prefix.subarray(0, filled)), ...d };
      }
      const n = Math.min(r.value.length, threshold - filled);
      prefix.set(r.value.subarray(0, n), filled);
      counted(prefix.subarray(filled, filled + n));
      filled += n;
      if (n < r.value.length) counted(overflow = Buffer.from(r.value.subarray(n)));
    }

    const objectId = uuidv7();
    const key = `workbenches/${workbenchId}/objects/${objectId}`;
    // Size and digest are unknown until the stream ends; they're recorded before verification (migration 0012).
    await this.pool.query("INSERT INTO storage_objects(id,workbench_id,kind,object_key) VALUES($1,$2,'standalone',$3)", [objectId, workbenchId, key]);
    const placement = { kind: "standalone" as const, objectId, workbenchId };
    try {
      await this.fault("standalone.after_record", workbenchId, objectId);
      await this.store.putStream(key, (async function* () {
        yield prefix;
        if (overflow) yield overflow;
        for (let r = await next(); !r.done; r = await next()) yield counted(r.value);
      })());
      const d = digest();
      await this.pool.query("UPDATE storage_objects SET size=$2, sha256=$3 WHERE id=$1 AND status='uploading'", [objectId, d.size, d.sha256]);
      await this.fault("standalone.after_upload", workbenchId, objectId);
      const back = await this.digestObject(key);
      if (back.size !== d.size || back.sha256 !== d.sha256) throw new Error("standalone read-back verification failed");
      await this.fault("standalone.after_verify", workbenchId, objectId);
      return { ...placement, ...d };
    } catch (e) {
      if (!(e instanceof InjectedFault)) await this.abandon(placement);
      throw e;
    }
  }

  /**
   * Takes `size` bytes of global staging capacity in its own short transaction (audit #4): the version transaction
   * that follows never locks anything shared between workbenches. The `staging_total` row is locked only for this
   * statement, and a concurrent reserver re-checks the limit against the committed total after waiting for it. It
   * never waits for a workbench lock meanwhile (the counter tables have no FK to `workbenches`, migration 0013).
   * A workbench already at its own limit (staged plus in-flight reservations; approximate, `commit` checks exactly)
   * is refused here, so its pending writes can't take global capacity from other workbenches.
   */
  private async reserve(workbenchId: string, size: number): Promise<string> {
    const id = uuidv7();
    const got = await this.pool.query(
      `WITH wb AS (SELECT COALESCE((SELECT bytes FROM staging_usage WHERE workbench_id=$2), 0)
                          + COALESCE((SELECT sum(size) FROM staging_reservations WHERE workbench_id=$2), 0) AS used),
            t AS (UPDATE staging_total SET bytes = bytes + $3 WHERE bytes + $3 <= $4 AND (SELECT used FROM wb) + $3 <= $5 RETURNING 1)
       INSERT INTO staging_reservations(id, workbench_id, size) SELECT $1, $2, $3 FROM t`,
      [id, workbenchId, size, this.policy.stagingMaxBytes, this.policy.stagingWorkbenchMaxBytes]);
    if (!got.rowCount) throw stagingFull();
    await this.fault("staged.after_reserve", workbenchId);
    return id;
  }

  /** Gives a reservation's bytes back to the global total. Idempotent: a reservation already committed or released is
   * gone, so nothing is subtracted twice. */
  private async release(reservation: string) {
    await this.pool.query(
      `WITH r AS (DELETE FROM staging_reservations WHERE id=$1 RETURNING size)
       UPDATE staging_total SET bytes = bytes - r.size FROM r`, [reservation])
      .catch((e: Error) => this.log("storage: could not release a staging reservation", { reservation, error: e.message }));
  }

  /** Inside the version transaction, after the `file_versions` row (inserted with `placement.kind`) exists. */
  async commit(tx: pg.PoolClient, version: { id: string; workbench_id: string }, placement: Placement): Promise<void> {
    if (placement.kind === "staged") {
      // The workbench limit, from its counter row, locked until commit: only this workbench's writers wait for it.
      const used = (await tx.query<{ bytes: string }>(
        `INSERT INTO staging_usage(workbench_id) VALUES($1)
         ON CONFLICT (workbench_id) DO UPDATE SET bytes = staging_usage.bytes RETURNING bytes`, [version.workbench_id])).rows[0]!;
      if (Number(used.bytes) + placement.size > this.policy.stagingWorkbenchMaxBytes) throw stagingFull();
      // The global limit was checked by `reserve`; the reservation becomes these staged bytes (the total is unchanged).
      // If it is gone (released as stale after a very long wait), the bytes are counted here instead, under the limit.
      const claimed = await tx.query("DELETE FROM staging_reservations WHERE id=$1", [placement.reservation]);
      if (!claimed.rowCount) {
        const counted = await tx.query("UPDATE staging_total SET bytes = bytes + $1 WHERE bytes + $1 <= $2", [placement.size, this.policy.stagingMaxBytes]);
        if (!counted.rowCount) throw stagingFull();
      }
      await tx.query("INSERT INTO staged_blobs(file_version_id,workbench_id,bytes,size) VALUES($1,$2,$3,$4)", [version.id, version.workbench_id, placement.bytes, placement.size]);
      await this.fault("staged.in_commit", version.workbench_id);
      return;
    }
    // ADR-004: a cross-workbench write re-uploads into the destination workbench; the FK also enforces it.
    if (placement.workbenchId !== version.workbench_id) throw new Error("standalone object belongs to another workbench");
    const o = (await tx.query<{ status: string; size: string | null; sha256: string | null }>("SELECT status, size, sha256 FROM storage_objects WHERE id=$1 FOR UPDATE", [placement.objectId])).rows[0];
    if (!o || o.status !== "uploading" || Number(o.size) !== placement.size || o.sha256 !== placement.sha256) throw new Error("standalone object is not committable");
    await tx.query("INSERT INTO standalone_entries(file_version_id,object_id,workbench_id) VALUES($1,$2,$3)", [version.id, placement.objectId, version.workbench_id]);
    await tx.query("UPDATE storage_objects SET status='verified', status_changed_at=now() WHERE id=$1", [placement.objectId]);
    await this.fault("standalone.in_commit", version.workbench_id, placement.objectId);
  }

  /** Best effort after a failed version transaction; orphan detection (objects) and `releaseStaleReservations`
   * (staging reservations) catch whatever this misses. */
  async abandon(placement: Placement | { kind: "standalone"; objectId: string }): Promise<void> {
    if (placement.kind === "standalone") await this.markOrphaned(placement.objectId);
    else await this.release(placement.reservation);
  }
  private async markOrphaned(objectId: string) {
    await this.pool.query("UPDATE storage_objects SET status='orphaned', status_changed_at=now() WHERE id=$1 AND status='uploading'", [objectId])
      .catch((e: Error) => this.log("storage: could not mark an abandoned object orphaned", { object_id: objectId, error: e.message }));
  }

  /** Size and SHA-256 of a stored object (or a range of it) from a streamed read: never more than a chunk in memory. */
  private async digestObject(key: string, range?: { offset: number; length: number }): Promise<{ size: number; sha256: string }> {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of await this.store.getStream(key, range)) { hash.update(chunk); size += chunk.length; }
    return { size, sha256: hash.digest("hex") };
  }

  // ── Reads ─────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Resolves where a version's bytes live and runs `fromStaged` or `fromObject` there. The bytes can move after the
   * caller read the version's row: the packer packs staged bytes (and cleans them up), and compaction moves packed
   * bytes to a new pack or back to staging (HC-06), and a version can move twice (re-staged, then packed again)
   * between two looks. Whenever the location the state named is gone, the version's current state is read again and
   * the read looks there; it is an integrity failure only when the location is missing twice in a row for the same
   * state with no move in between (a stable re-read), or after `LOCATE_ATTEMPTS` looks, or when an object read fails.
   */
  private async located<T>(db: Db, v: VersionLocation, fromStaged: () => Promise<T | undefined>, fromObject: (key: string, range: { offset: number; length: number } | undefined) => Promise<T>): Promise<T> {
    let state = v.storage_state;
    let missedIn: StorageState | undefined; // the state whose location was just missing, re-read and unchanged
    for (let attempt = 0; attempt < LOCATE_ATTEMPTS; attempt++) {
      if (state === "staged") {
        const result = await fromStaged();
        if (result !== undefined) return result;
      } else {
        await this.fault("read.before_locate", v.workbench_id);
        const loc: { object_key: string; byte_offset?: string; length?: number } | undefined = state === "packed"
          ? (await db.query<{ object_key: string; byte_offset: string; length: number }>(
            "SELECT o.object_key, e.byte_offset, e.length FROM pack_entries e JOIN storage_objects o ON o.id=e.pack_id AND o.workbench_id=e.workbench_id WHERE e.file_version_id=$1 AND e.workbench_id=$2 AND o.status='verified'", [v.id, v.workbench_id])).rows[0]
          : (await db.query<{ object_key: string }>(
            "SELECT o.object_key FROM standalone_entries e JOIN storage_objects o ON o.id=e.object_id AND o.workbench_id=e.workbench_id WHERE e.file_version_id=$1 AND e.workbench_id=$2 AND o.status='verified'", [v.id, v.workbench_id])).rows[0];
        if (loc) {
          try {
            return await fromObject(loc.object_key, loc.byte_offset !== undefined ? { offset: Number(loc.byte_offset), length: loc.length! } : undefined);
          } catch (e) {
            if (e instanceof ApiProblem) throw e;
            this.log("storage: object read failed", { file_version_id: v.id, error: (e as Error).message });
            throw integrityFailure();
          }
        }
      }
      await this.fault("read.after_miss", v.workbench_id);
      const next = (await db.query<{ storage_state: StorageState }>("SELECT storage_state FROM file_versions WHERE id=$1", [v.id])).rows[0]?.storage_state;
      if (!next) throw integrityFailure();
      if (next === state) {
        // The same state as before the miss: it may have moved away and back (packed → staged → packed). Look once more;
        // missing again with the state still unchanged is a real loss.
        if (missedIn === state) throw integrityFailure();
        missedIn = state;
      } else {
        missedIn = undefined;
      }
      state = next;
    }
    throw integrityFailure();
  }

  private mismatch(v: VersionLocation, state: string): never {
    this.log("storage: integrity verification failed", { file_version_id: v.id, storage_state: state });
    throw integrityFailure();
  }

  /** Staged row, ranged GET or standalone GET, then length and SHA-256 verification; a mismatch is a hard error. */
  async read(db: Db, v: VersionLocation): Promise<Buffer> {
    const bytes = await this.located(db, v,
      async () => (await db.query<{ bytes: Buffer }>("SELECT bytes FROM staged_blobs WHERE file_version_id=$1 AND workbench_id=$2", [v.id, v.workbench_id])).rows[0]?.bytes,
      (key, range) => this.store.get(key, range));
    if (bytes.length !== v.size || sha256(bytes) !== v.sha256) this.mismatch(v, v.storage_state);
    return bytes;
  }

  /**
   * Verifies a version's length and SHA-256 without holding its bytes: staged bytes are hashed inside PostgreSQL,
   * object bytes from a streamed (ranged, for packs) GET. Throws the same integrity failure as `read`.
   */
  async verify(db: Db, v: VersionLocation): Promise<void> {
    const got = await this.located(db, v,
      async () => (await db.query<{ size: number; sha256: string }>(
        "SELECT size, encode(sha256(bytes),'hex') AS sha256 FROM staged_blobs WHERE file_version_id=$1 AND workbench_id=$2", [v.id, v.workbench_id])).rows[0],
      (key, range) => this.digestObject(key, range));
    if (Number(got.size) !== v.size || got.sha256 !== v.sha256) this.mismatch(v, v.storage_state);
  }

  /**
   * A version's bytes as a stream of chunks, verified as they pass: the stream fails (instead of ending) when the
   * length or SHA-256 doesn't match, so a consumer that commits only after the stream ends never commits bad bytes.
   */
  async *stream(db: Db, v: VersionLocation): AsyncGenerator<Uint8Array> {
    const source = await this.located<AsyncIterable<Uint8Array> | Uint8Array[]>(db, v,
      async () => { const b = (await db.query<{ bytes: Buffer }>("SELECT bytes FROM staged_blobs WHERE file_version_id=$1 AND workbench_id=$2", [v.id, v.workbench_id])).rows[0]?.bytes; return b && [b]; },
      (key, range) => this.store.getStream(key, range));
    const hash = createHash("sha256");
    let size = 0;
    try {
      for await (const chunk of source) {
        hash.update(chunk);
        size += chunk.length;
        yield chunk;
      }
    } catch (e) {
      this.log("storage: object read failed", { file_version_id: v.id, error: (e as Error).message });
      throw integrityFailure();
    }
    if (size !== v.size || hash.digest("hex") !== v.sha256) this.mismatch(v, v.storage_state);
  }

  /**
   * `length` bytes from `offset` of a version (clamped to its size), fetching only those bytes: a substring of the
   * staged row, or a ranged GET inside the pack entry or standalone object (AR-8.10). Not verified against the
   * version's SHA-256, which needs every byte; callers verify the version with `verify` (or `read`) first.
   */
  async readRange(db: Db, v: VersionLocation, offset: number, length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) throw new Error("invalid byte range");
    const start = Math.min(offset, v.size);
    const want = Math.min(length, v.size - start);
    const bytes = await this.located(db, v,
      async () => (await db.query<{ bytes: Buffer }>(
        "SELECT substring(bytes from $3 for $4) AS bytes FROM staged_blobs WHERE file_version_id=$1 AND workbench_id=$2", [v.id, v.workbench_id, start + 1, want])).rows[0]?.bytes,
      (key, entry) => this.store.get(key, { offset: (entry?.offset ?? 0) + start, length: want }));
    if (bytes.length !== want) this.mismatch(v, v.storage_state);
    return bytes;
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
      const back = await this.digestObject(key);
      if (back.size !== pack.length || back.sha256 !== digest) throw new Error("pack read-back verification failed");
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

  // ── Purge (HC-06) ─────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Inside the transaction that deletes these versions (the Trash purge), after it locked their rows: unlinks their
   * stored bytes so nothing can read them again. A pack still holding other versions counts the bytes as `dead_bytes`
   * for `compactPacks`. A standalone object, or a pack left with no entries, becomes `orphaned` in `finish` (orphan GC
   * deletes it `orphanGraceSeconds` later, so a read already under way finishes).
   *
   * Their staged bytes go last: deleting staged rows updates the global `staging_total` row (its trigger), and holding
   * that row while the purge deletes versions, files and folders and writes its audit event would make every small
   * write in every workbench wait. So this defers the staged rows' foreign key (migration 0021 makes it deferrable)
   * and returns `finish`, which the caller runs as its transaction's last statement: the global row is then held only
   * until the commit right after (which still runs the deferred key checks, one index probe per purged version).
   */
  async forget(tx: pg.PoolClient, versionIds: string[]): Promise<{ finish: () => Promise<void> }> {
    if (!versionIds.length) return { finish: async () => {} };
    await tx.query("SET CONSTRAINTS staged_blobs_file_version_id_workbench_id_fkey DEFERRED");
    const standalone = (await tx.query<{ object_id: string }>("DELETE FROM standalone_entries WHERE file_version_id = ANY($1::uuid[]) RETURNING object_id", [versionIds])).rows.map(r => r.object_id);
    const packed = (await tx.query<{ pack_id: string; length: number }>("DELETE FROM pack_entries WHERE file_version_id = ANY($1::uuid[]) RETURNING pack_id, length", [versionIds])).rows;
    const dead = new Map<string, number>();
    for (const p of packed) dead.set(p.pack_id, (dead.get(p.pack_id) ?? 0) + Number(p.length));
    if (dead.size) {
      await tx.query("UPDATE storage_objects o SET dead_bytes = o.dead_bytes + d.n FROM unnest($1::uuid[], $2::bigint[]) AS d(id, n) WHERE o.id = d.id", [[...dead.keys()], [...dead.values()]]);
    }
    const emptied = [...dead.keys()];
    return {
      finish: async () => {
        // Stamped as late as possible, with `clock_timestamp()`: the GC grace a reader of these objects relies on starts
        // here, after every wait the purge's other statements could have had (convention › Clocks).
        await tx.query(
          `UPDATE storage_objects o SET status='orphaned', status_changed_at=clock_timestamp()
           WHERE o.status='verified' AND (o.id = ANY($1::uuid[]) OR (o.id = ANY($2::uuid[]) AND NOT EXISTS (SELECT 1 FROM pack_entries e WHERE e.pack_id=o.id)))`,
          [standalone, emptied]);
        await tx.query("DELETE FROM staged_blobs WHERE file_version_id = ANY($1::uuid[])", [versionIds]);
      },
    };
  }

  /**
   * Removes purged bytes (`dead_bytes`) from packs, one workbench at a time under the packer's lock. Each live entry is
   * read back and verified first. If what survives still reaches the store's minimum object size (the packer's target,
   * AR-8.2/8.6, ADR-003), it becomes a new pack: uploaded, verified, then in one transaction the entries move to it and
   * the old pack is orphaned for GC. Below that, no undersized object is ever written: the survivors go back to staged
   * bytes (counted against the staging limits like any small write), the old pack is orphaned, and the ordinary packer
   * packs them again with other staged bytes. A pack whose entries changed meanwhile (another purge), whose
   * replacement was taken by orphan GC, or whose survivors don't fit in staging is left as it is for the next pass.
   * Returns how many packs it rewrote or emptied.
   */
  async compactPacks(limit = 10): Promise<number> {
    // A pack that couldn't be compacted waits until `compact_retry_at` and then queues behind packs not yet tried, so
    // packs that can't move now (their workbench's staging full, a failure) never hold up the others. A workbench whose
    // packer lock is busy (another worker packing or compacting it) is skipped for the rest of the pass, and the batch
    // fills from other workbenches: `limit` counts packs attempted, never packs skipped.
    const busy: string[] = [], tried: string[] = [];
    let compacted = 0;
    while (tried.length < limit) {
      const p = (await this.pool.query<{ id: string; workbench_id: string; object_key: string }>(
        `SELECT id, workbench_id, object_key FROM storage_objects
          WHERE dead_bytes > 0 AND status='verified' AND kind='pack' AND (compact_retry_at IS NULL OR compact_retry_at <= clock_timestamp())
            AND NOT (workbench_id = ANY($1::uuid[])) AND NOT (id = ANY($2::uuid[]))
          ORDER BY COALESCE(compact_retry_at, status_changed_at), id LIMIT 1`, [busy, tried])).rows[0];
      if (!p) break;
      const lock = await this.pool.connect();
      try {
        const got = (await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok", [PACK_LOCK_CLASS, p.workbench_id])).rows[0]!.ok;
        if (!got) {
          busy.push(p.workbench_id);
          continue;
        }
        tried.push(p.id);
        if (await this.compact(p)) compacted++;
      } catch (e) {
        this.log("storage: pack compaction postponed", { pack_id: p.id, workbench_id: p.workbench_id, error: (e as Error).message, retry_minutes: COMPACT_RETRY_MINUTES });
        await this.pool.query("UPDATE storage_objects SET compact_retry_at = clock_timestamp() + make_interval(mins => $2) WHERE id=$1", [p.id, COMPACT_RETRY_MINUTES])
          .catch((err: Error) => this.log("storage: could not postpone compaction", { pack_id: p.id, error: err.message }));
      } finally {
        lock.release(true);
      }
    }
    return compacted;
  }

  private async compact(old: { id: string; workbench_id: string; object_key: string }): Promise<boolean> {
    const entries = (await this.pool.query<{ file_version_id: string; byte_offset: string; length: number; sha256: string }>(
      "SELECT file_version_id, byte_offset, length, sha256 FROM pack_entries WHERE pack_id=$1 ORDER BY byte_offset", [old.id])).rows;
    if (!entries.length) {
      await this.pool.query("UPDATE storage_objects SET status='orphaned', status_changed_at=clock_timestamp() WHERE id=$1 AND status='verified' AND NOT EXISTS (SELECT 1 FROM pack_entries WHERE pack_id=$1)", [old.id]);
      return true;
    }
    const parts: Buffer[] = [];
    const moved: { id: string; offset: number; bytes: Buffer }[] = [];
    let offset = 0;
    for (const e of entries) {
      const chunks: Buffer[] = [];
      for await (const c of await this.store.getStream(old.object_key, { offset: Number(e.byte_offset), length: e.length })) chunks.push(Buffer.from(c));
      const bytes = Buffer.concat(chunks);
      // Never copy bad bytes: the old pack stays, and the read path keeps reporting that version as corrupt.
      if (bytes.length !== e.length || sha256(bytes) !== e.sha256) throw new Error(`entry ${e.file_version_id} failed verification`);
      parts.push(bytes);
      moved.push({ id: e.file_version_id, offset, bytes });
      offset += bytes.length;
    }
    if (offset < standaloneThreshold(this.policy)) return this.restage(old, moved);

    const pack = Buffer.concat(parts, offset);
    const packId = uuidv7();
    const key = `workbenches/${old.workbench_id}/packs/${packId}`;
    const digest = sha256(pack);
    await this.pool.query("INSERT INTO storage_objects(id,workbench_id,kind,object_key,size,sha256) VALUES($1,$2,'pack',$3,$4,$5)", [packId, old.workbench_id, key, pack.length, digest]);
    try {
      await this.store.put(key, pack);
      const back = await this.digestObject(key);
      if (back.size !== pack.length || back.sha256 !== digest) throw new Error("pack read-back verification failed");
      await this.fault("compact.after_verify", old.workbench_id, packId);
      return await inTransaction(this.pool, async tx => {
        await this.lockUnchanged(tx, old, moved);
        // Like the packer: the replacement must still be `uploading`. Orphan detection and GC may have taken it while
        // this process stalled (the grace period can be 0); then nothing moves and the old pack stays authoritative.
        const o = (await tx.query<{ status: string }>("SELECT status FROM storage_objects WHERE id=$1 FOR UPDATE", [packId])).rows[0];
        if (o?.status !== "uploading") throw new Error("replacement pack is no longer committable");
        await tx.query(
          "UPDATE pack_entries e SET pack_id=$1, byte_offset=m.off FROM unnest($2::uuid[], $3::bigint[]) AS m(id, off) WHERE e.file_version_id=m.id AND e.pack_id=$4",
          [packId, moved.map(m => m.id), moved.map(m => m.offset), old.id]);
        // After the locks above, so a wait for them can't use up the grace a reader of the old pack has (Clocks).
        await tx.query("UPDATE storage_objects SET status='verified', status_changed_at=clock_timestamp() WHERE id=$1", [packId]);
        await tx.query("UPDATE storage_objects SET status='orphaned', status_changed_at=clock_timestamp() WHERE id=$1", [old.id]);
        this.log("storage: pack compacted", { workbench_id: old.workbench_id, old_pack_id: old.id, pack_id: packId, versions: moved.length, bytes: pack.length });
        return true;
      });
    } catch (e) {
      if (!(e instanceof InjectedFault)) await this.markOrphaned(packId);
      throw e;
    }
  }

  /** Inside the compaction's transaction: locks the moved versions, the old pack's entries and the old pack (the
   * purge's order: versions, entries, object) and checks nothing changed since they were read. */
  private async lockUnchanged(tx: pg.PoolClient, old: { id: string }, moved: { id: string }[]) {
    const ids = moved.map(m => m.id);
    const versions = await tx.query("SELECT id FROM file_versions WHERE id = ANY($1::uuid[]) AND storage_state='packed' ORDER BY id FOR UPDATE", [ids]);
    const now = (await tx.query<{ file_version_id: string }>("SELECT file_version_id FROM pack_entries WHERE pack_id=$1 ORDER BY byte_offset FOR UPDATE", [old.id])).rows.map(r => r.file_version_id);
    const o = (await tx.query<{ status: string }>("SELECT status FROM storage_objects WHERE id=$1 FOR UPDATE", [old.id])).rows[0];
    if (o?.status !== "verified" || versions.rowCount !== ids.length || now.length !== ids.length || now.some((id, i) => id !== ids[i])) throw new Error("pack entries changed during compaction");
  }

  /**
   * Survivors below the minimum object size go back to staged bytes (verified above), within the workbench's and the
   * global staging limits, the way a small write takes them: global capacity is reserved first in its own short
   * statement (`reserve`, so no transaction holds `staging_total`), then the transaction claims the reservation and
   * checks the workbench's counter row. The old pack is orphaned. If staging has no room, the pack is left for a later
   * pass.
   */
  private async restage(old: { id: string; workbench_id: string }, moved: { id: string; bytes: Buffer }[]): Promise<boolean> {
    const size = moved.reduce((n, m) => n + m.bytes.length, 0);
    const reservation = await this.reserve(old.workbench_id, size);
    try {
      return await inTransaction(this.pool, async tx => {
        await this.lockUnchanged(tx, old, moved);
        const used = (await tx.query<{ bytes: string }>(
          `INSERT INTO staging_usage(workbench_id) VALUES($1)
           ON CONFLICT (workbench_id) DO UPDATE SET bytes = staging_usage.bytes RETURNING bytes`, [old.workbench_id])).rows[0]!;
        if (Number(used.bytes) + size > this.policy.stagingWorkbenchMaxBytes) throw stagingFull();
        // The reservation becomes these staged bytes (the total is unchanged), as in `commit`.
        const claimed = await tx.query("DELETE FROM staging_reservations WHERE id=$1", [reservation]);
        if (!claimed.rowCount) throw new Error("staging reservation was released before compaction committed");
        for (const m of moved) {
          await tx.query("INSERT INTO staged_blobs(file_version_id,workbench_id,bytes,size) VALUES($1,$2,$3,$4)", [m.id, old.workbench_id, m.bytes, m.bytes.length]);
        }
        await tx.query("UPDATE file_versions SET storage_state='staged' WHERE id = ANY($1::uuid[])", [moved.map(m => m.id)]);
        await tx.query("DELETE FROM pack_entries WHERE pack_id=$1", [old.id]);
        await tx.query("UPDATE storage_objects SET status='orphaned', status_changed_at=clock_timestamp() WHERE id=$1", [old.id]);
        this.log("storage: pack emptied into staging", { workbench_id: old.workbench_id, old_pack_id: old.id, versions: moved.length, bytes: size });
        return true;
      });
    } catch (e) {
      await this.release(reservation); // idempotent: a claimed reservation is already gone
      throw e;
    }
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

  /** Releases staging reservations older than the orphan grace period: their writer crashed (or waited that long;
   * its commit then counts the bytes itself). Returns how many it released. */
  async releaseStaleReservations(): Promise<number> {
    const r = (await this.pool.query<{ n: number }>(
      `WITH r AS (DELETE FROM staging_reservations WHERE created_at <= COALESCE($1::timestamptz, now()) - make_interval(secs => $2) RETURNING size),
            t AS (UPDATE staging_total SET bytes = bytes - (SELECT sum(size) FROM r) WHERE EXISTS (SELECT 1 FROM r))
       SELECT count(*)::int AS n FROM r`, [this.options.now?.() ?? null, this.policy.orphanGraceSeconds])).rows[0]!;
    if (r.n) this.log("storage: released stale staging reservations", { count: r.n });
    return r.n;
  }

  /**
   * Recomputes staging counters that differ from the rows they count (`staging_counter_mismatches` in `metrics`).
   * Runs in one REPEATABLE READ snapshot: a writer that changes a counter it rewrites makes it fail with a
   * serialisation error, and it tries again, so it never overwrites a concurrent change. Returns the counters fixed.
   */
  async repairStagingCounters(attempts = 5): Promise<number> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        const usage = await client.query(
          `WITH actual AS (SELECT workbench_id, sum(size) AS s FROM staged_blobs GROUP BY workbench_id)
           INSERT INTO staging_usage(workbench_id, bytes)
           SELECT COALESCE(a.workbench_id, u.workbench_id), COALESCE(a.s, 0) FROM actual a FULL JOIN staging_usage u USING (workbench_id)
           WHERE COALESCE(a.s, 0) <> COALESCE(u.bytes, 0) ORDER BY 1
           ON CONFLICT (workbench_id) DO UPDATE SET bytes = EXCLUDED.bytes`);
        const total = await client.query(
          `WITH actual AS (SELECT (SELECT COALESCE(sum(size), 0) FROM staged_blobs) + (SELECT COALESCE(sum(size), 0) FROM staging_reservations) AS bytes)
           INSERT INTO staging_total(bytes) SELECT bytes FROM actual
           ON CONFLICT (singleton) DO UPDATE SET bytes = EXCLUDED.bytes WHERE staging_total.bytes <> EXCLUDED.bytes`);
        await client.query("COMMIT");
        const fixed = (usage.rowCount ?? 0) + (total.rowCount ?? 0);
        if (fixed) this.log("storage: repaired staging counters", { counters: fixed });
        return fixed;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        if ((e as { code?: string }).code !== "40001" || attempt >= attempts) throw e;
      } finally {
        client.release();
      }
    }
  }

  // ── Monitoring (AR-8.7–8.9) ───────────────────────────────────────────────────────────────────────────────

  async metrics(): Promise<StorageMetrics> {
    const p = this.policy;
    // Ages are measured on the database's clock, like `staged_at` (ticket 50); `options.now` (tests) stands in for it.
    const backlog = (await this.pool.query<{ n: string; bytes: string; oldest_age_s: number | null; over_sla: string }>(
      `WITH t AS (SELECT COALESCE($1::timestamptz, clock_timestamp()) AS now)
       SELECT count(*) AS n, COALESCE(sum(b.size),0) AS bytes,
              EXTRACT(EPOCH FROM ((SELECT now FROM t) - min(b.staged_at)))::float8 AS oldest_age_s,
              count(DISTINCT b.workbench_id) FILTER (WHERE b.staged_at <= (SELECT now FROM t) - make_interval(secs => $2)) AS over_sla
       FROM staged_blobs b JOIN file_versions v ON v.id=b.file_version_id WHERE v.storage_state='staged'`,
      [this.options.now?.() ?? null, p.retentionSlaSeconds])).rows[0]!;
    // One statement, so the counters and the rows they count come from one snapshot (no false mismatch).
    const staging = (await this.pool.query<{ total: string; largest: string; reserved: string; mismatches: string }>(
      `WITH actual AS (SELECT workbench_id, sum(size) AS s FROM staged_blobs GROUP BY workbench_id),
            reserved AS (SELECT COALESCE(sum(size), 0) AS r FROM staging_reservations)
       SELECT COALESCE((SELECT sum(s) FROM actual), 0) AS total, COALESCE((SELECT max(s) FROM actual), 0) AS largest, (SELECT r FROM reserved) AS reserved,
              (SELECT count(*) FROM actual a FULL JOIN staging_usage u USING (workbench_id) WHERE COALESCE(a.s, 0) <> COALESCE(u.bytes, 0))
              + (SELECT count(*) FROM staging_total t WHERE t.bytes <> COALESCE((SELECT sum(s) FROM actual), 0) + (SELECT r FROM reserved))
              + CASE WHEN EXISTS (SELECT 1 FROM staging_total) THEN 0 ELSE 1 END AS mismatches`)).rows[0]!;
    const objects = (await this.pool.query<{ uploading: string; orphaned: string }>(
      "SELECT count(*) FILTER (WHERE status='uploading') AS uploading, count(*) FILTER (WHERE status='orphaned') AS orphaned FROM storage_objects WHERE status IN ('uploading','orphaned')")).rows[0]!;
    if (this.damagedStaged.size) {
      const still = new Set((await this.pool.query<{ id: string }>(
        "SELECT id FROM file_versions WHERE id = ANY($1::uuid[]) AND storage_state='staged'", [[...this.damagedStaged]])).rows.map(r => r.id));
      for (const id of this.damagedStaged) if (!still.has(id)) this.damagedStaged.delete(id);
    }
    const total = Number(staging.total), largest = Number(staging.largest), reserved = Number(staging.reserved);
    const oldestAge = backlog.oldest_age_s !== null ? Math.max(0, Math.floor(backlog.oldest_age_s)) : 0;
    const m: StorageMetrics = {
      staged_versions: Number(backlog.n),
      staged_bytes: Number(backlog.bytes),
      staging_bytes_total: total,
      staging_max_bytes: p.stagingMaxBytes,
      // Admission counts reservations too, so the capacity alert does.
      staging_utilisation: (total + reserved) / p.stagingMaxBytes,
      largest_workbench_staging_bytes: largest,
      staging_workbench_max_bytes: p.stagingWorkbenchMaxBytes,
      oldest_staged_age_seconds: oldestAge,
      retention_sla_seconds: p.retentionSlaSeconds,
      workbenches_over_retention_sla: Number(backlog.over_sla),
      uploading_objects: Number(objects.uploading),
      orphaned_objects: Number(objects.orphaned),
      damaged_staged_versions: this.damagedStaged.size,
      staging_reserved_bytes: reserved,
      staging_counter_mismatches: Number(staging.mismatches),
      alerts: [],
    };
    if (m.staging_utilisation >= CAPACITY_ALERT_RATIO || largest / p.stagingWorkbenchMaxBytes >= CAPACITY_ALERT_RATIO) m.alerts.push("staging_capacity_high");
    if (m.workbenches_over_retention_sla > 0) m.alerts.push("retention_sla_breached");
    if (m.orphaned_objects > 0) m.alerts.push("orphaned_objects");
    if (m.damaged_staged_versions > 0) m.alerts.push("staged_bytes_damaged");
    if (m.staging_counter_mismatches > 0) m.alerts.push("staging_counters_mismatch");
    return m;
  }
}
