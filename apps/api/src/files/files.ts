import type pg from "pg";
import type { File, FileVersion, Folder, FolderListing } from "@arp/shared-types";
import { sniffMediaType } from "@arp/shared-types/file-serving";
import { inTransaction } from "../db/pool.ts";
import { AccessDenied, ApiProblem, notFound, validationFailed } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "../workbench/authorization.ts";
import { grantReachesFile, grantReachesFolder, grantReachesWorkbench, readableVersions, refuseSharedWrite, sharedFolderGrants, sharedWith } from "../workbench/grants.ts";
import { defaultStorage } from "../storage/default.ts";
import { recordEdges, versionsUsedByRun, type Edge } from "../lineage/lineage.ts";
import { InjectedFault, type Placement, type Storage, type StorageState } from "../storage/storage.ts";

type Db = Pick<pg.Pool, "query"> | pg.PoolClient;
/** `shared`: readable by the caller only through a grant (read-only; ticket 25). */
interface FileRow { id: string; workbench_id: string; folder_id: string; name: string; latest_version: number; deleted_at: Date | null; path: string; media_type: string; shared?: boolean }
interface FolderRow { id: string; workbench_id: string; parent_id: string | null; name: string; path: string; deleted_at: Date | null }
interface VersionRow { id: string; file_id: string; workbench_id: string; version: number; size: number; media_type: string; sha256: string; created_at: Date; created_by_user: string; created_by_kind: "user" | "agent_run" | "simulation_run" | "sandbox_execution" | "restore" | "copy"; created_by_ref: string | null; storage_state: StorageState }
export interface Provenance { kind: VersionRow["created_by_kind"]; ref: string | null }
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Most rows one file search returns (contract `searchFiles`; audit #12). */
export const SEARCH_LIMIT = 200;
/** Bytes to store: in memory (tool writes, small saves) or streamed (uploads, copies, restores; audit #2). */
export type FileBody = Buffer | AsyncIterable<Uint8Array>;
/** Runs inside a write's transaction before it commits (an Idempotency-Key claim check, ticket 38). */
export type Guard = (tx: pg.PoolClient) => Promise<void>;
const tooLarge = () => new ApiProblem(413, "payload_too_large", "File is too large");
/** Passes `source` through, failing with 413 as soon as it exceeds MAX_FILE_BYTES (before the excess is stored). */
async function* capped(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) throw tooLarge();
    yield chunk;
  }
}
const conflict = () => new ApiProblem(409, "conflict", "An item with that name already exists");
const versionConflict = () => new ApiProblem(409, "version_conflict", "This file changed. Reload the latest version before saving.");

export function validateName(name: string): string {
  if (typeof name !== "string" || !name.length || [...name].length > 255 || /[/\\\x00]/.test(name) || name === "." || name === "..") throw validationFailed("Name must be 1–255 characters, without slash, backslash, NUL, . or ..");
  return name;
}
export function pathSegments(path: string): string[] {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096) throw validationFailed("Path must start with / and be at most 4096 characters");
  const parts = path.split("/").filter(Boolean);
  parts.forEach(validateName);
  return parts;
}
const toFolder = (f: FolderRow): Folder => ({ id: f.id, workbench_id: f.workbench_id, parent_id: f.parent_id, name: f.name, path: f.path });
const toFile = (f: FileRow): File => ({ id: f.id, workbench_id: f.workbench_id, folder_id: f.folder_id, name: f.name, path: f.path, latest_version: f.latest_version, media_type: f.media_type, deleted: !!f.deleted_at, shared: !!f.shared });
const toVersion = (v: VersionRow): FileVersion => ({ id: v.id, file_id: v.file_id, version: v.version, size: v.size, media_type: v.media_type, sha256: v.sha256, created_at: v.created_at.toISOString(), provenance: { kind: v.created_by_kind, ref: v.created_by_ref, user_id: v.created_by_user } });
/**
 * Files with their path and latest media type. Paths resolve upward from the file's own folder (`folder_path`,
 * migration 0013), never from a tree of every workbench (audit #3); a listing passes its folder's path once instead.
 */
const fileSelect = (folderPath = "folder_path(f.folder_id)") => `SELECT f.*, rtrim(${folderPath},'/') || '/' || f.name AS path, COALESCE(v.media_type,'application/octet-stream') AS media_type FROM files f LEFT JOIN file_versions v ON v.file_id=f.id AND v.version=f.latest_version`;
const FILE_SELECT = fileSelect();
/** A workbench's live folders with their paths, top-down from its root: search needs every path, but only its own. */
const WORKBENCH_TREE = `WITH RECURSIVE tree AS (
  SELECT id, '/'::text AS path FROM folders WHERE workbench_id=$1 AND parent_id IS NULL
  UNION ALL
  SELECT c.id, rtrim(t.path,'/') || '/' || c.name FROM folders c JOIN tree t ON c.parent_id=t.id WHERE c.deleted_at IS NULL
)`;

/** Runs read-only queries in one REPEATABLE READ snapshot. */
async function snapshot<T>(pool: pg.Pool, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** Bytes placed by `Files.upload`, waiting for `writeUpload` (or `discard`). */
export interface Upload { readonly workbenchId: string; readonly placement: Placement }

/** Logical files and immutable versions. Physical placement (staging, packs, standalone objects) belongs to `Storage`. */
export class Files {
  private resolvedStorage: Storage | undefined;
  constructor(private readonly pool: pg.Pool, storage?: Storage) { this.resolvedStorage = storage; }
  /** Resolved on first use, so building the app never needs storage configuration it doesn't use. */
  private get storage(): Storage { return this.resolvedStorage ??= defaultStorage(this.pool); }

  /** Large bytes are uploaded before the version transaction; a failed transaction abandons them to orphan GC. */
  private async placed<T>(wb: string, body: FileBody, fn: (placement: Placement) => Promise<T>): Promise<T> {
    if (Buffer.isBuffer(body) && body.length > MAX_FILE_BYTES) throw tooLarge();
    return this.committing(await this.storage.prepare(wb, Buffer.isBuffer(body) ? body : capped(body)), fn);
  }
  private async committing<T>(placement: Placement, fn: (placement: Placement) => Promise<T>): Promise<T> {
    try {
      return await fn(placement);
    } catch (e) {
      if (!(e instanceof InjectedFault)) await this.storage.abandon(placement); // a simulated crash cleans nothing up
      throw e;
    }
  }

  /**
   * The file, if the caller may read it (or write it, with `write`): as a member, or, for a live file, through a
   * grant (ADR-009). Grants are read-only: a write by a grantee is 403 `forbidden`, by anyone else 404.
   * `from`: the workbench the read is made from (an agent run's, a job's). Another workbench's file is then readable
   * only through a grant reaching it from there or to the user, never through membership or another workbench's grant,
   * so every check of one operation uses the scope of its first (review round 2).
   */
  private async file(db: Db, user: string, id: string, write = false, historical = false, from?: string): Promise<FileRow> {
    if (!isUuid(id)) throw notFound();
    const f = (await db.query<FileRow>(`${FILE_SELECT} WHERE f.id=$1`, [id])).rows[0];
    if (!f || (f.deleted_at && !historical)) throw notFound();
    if (from !== undefined && f.workbench_id !== from) {
      await authorize(db, user, from, "workbench.read");
      if (f.deleted_at || !await grantReachesFile(db, user, f.id, from)) throw new AccessDenied(404, f.workbench_id, "workbench.read");
      if (write) throw new AccessDenied(403, f.workbench_id, "file.write");
      return { ...f, shared: true };
    }
    try {
      await authorize(db, user, f.workbench_id, write ? "file.write" : "workbench.read");
      return f;
    } catch (e) {
      if (!(e instanceof AccessDenied) || e.status !== 404 || f.deleted_at || !await grantReachesFile(db, user, f.id)) throw e;
      if (write) throw new AccessDenied(403, f.workbench_id, e.action);
      return { ...f, shared: true };
    }
  }
  /** `file.write` on a workbench; 403 instead of 404 when the caller can read something there through a grant. */
  private async writable(db: Db, user: string, wb: string) {
    try {
      await authorize(db, user, wb, "file.write");
    } catch (e) {
      await refuseSharedWrite(e, wb, () => grantReachesWorkbench(db, user, wb));
    }
  }
  /**
   * A move's destination folder in `wb`. A folder the caller reads only through a grant is 403 `forbidden` (a write
   * into a shared resource, audited as a denial); anything else outside `wb` stays 404.
   */
  private async destination(db: Db, user: string, wb: string, id: string): Promise<FolderRow> {
    try {
      return await this.folder(db, wb, id);
    } catch (e) {
      const owner = isUuid(id) ? (await db.query<{ workbench_id: string }>("SELECT workbench_id FROM folders WHERE id=$1 AND deleted_at IS NULL", [id])).rows[0]?.workbench_id : undefined;
      if (owner && owner !== wb && await grantReachesFolder(db, user, id)) throw new AccessDenied(403, owner, "file.write");
      throw e;
    }
  }
  private async folder(db: Db, wb: string, id: string): Promise<FolderRow> {
    if (!isUuid(id)) throw notFound();
    const f = (await db.query<FolderRow>("SELECT f.*, folder_path(f.id) AS path FROM folders f WHERE id=$1 AND workbench_id=$2 AND deleted_at IS NULL", [id, wb])).rows[0];
    if (!f) throw notFound();
    return f;
  }
  /** Serialize namespace changes (including cross-table file/folder name checks) with workbench deletion.
   * Each version is additionally allocated under its file row lock, per R-12. */
  private async mutation<T>(user: string, wb: string, fn: (tx: pg.PoolClient) => Promise<T>, guard?: Guard): Promise<T> {
    return inTransaction(this.pool, async tx => {
      await this.writable(tx, user, wb);
      await tx.query("SELECT id FROM workbenches WHERE id=$1 FOR UPDATE", [wb]);
      await this.writable(tx, user, wb);
      await guard?.(tx);
      return fn(tx);
    });
  }
  private async available(db: Db, parent: string, name: string, except?: string) {
    const found = await db.query("SELECT id FROM folders WHERE parent_id=$1 AND name=$2 AND deleted_at IS NULL UNION ALL SELECT id FROM files WHERE folder_id=$1 AND name=$2 AND deleted_at IS NULL", [parent, name]);
    if (found.rows.some(r => r.id !== except)) throw conflict();
  }
  private async resolve(db: Db, wb: string, parts: string[], create: boolean): Promise<string> {
    let parent = wb; // stable root identity
    for (const name of parts) {
      const f = (await db.query<{ id: string }>("SELECT id FROM folders WHERE parent_id=$1 AND name=$2 AND deleted_at IS NULL", [parent, name])).rows[0];
      if (f) parent = f.id;
      else if (!create) throw notFound();
      else {
        await this.available(db, parent, name);
        const id = uuidv7();
        await db.query("INSERT INTO folders(id,workbench_id,parent_id,name) VALUES($1,$2,$3,$4)", [id, wb, parent, name]);
        parent = id;
      }
    }
    return parent;
  }
  private async append(tx: pg.PoolClient, user: string, fileId: string, expected: number | undefined, provenance: Provenance, placement: Placement): Promise<FileVersion> {
    const f = (await tx.query<FileRow>("SELECT * FROM files WHERE id=$1 AND deleted_at IS NULL FOR UPDATE", [fileId])).rows[0];
    if (!f) throw notFound();
    if (expected !== undefined && expected !== f.latest_version) throw versionConflict();
    const id = uuidv7();
    const v = (await tx.query<VersionRow>(`INSERT INTO file_versions(id,file_id,workbench_id,version,size,media_type,sha256,created_by_user,created_by_kind,created_by_ref,storage_state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [id, f.id, f.workbench_id, f.latest_version + 1, placement.size, sniffMediaType(f.name, placement.head), placement.sha256, user, provenance.kind, provenance.ref, placement.kind])).rows[0]!;
    await this.storage.commit(tx, v, placement);
    await recordEdges(tx, await this.provenanceEdges(tx, v, provenance)); // same transaction as the version (data-model §9)
    await tx.query("UPDATE files SET latest_version=$2 WHERE id=$1", [f.id, v.version]);
    return toVersion(v);
  }
  /** Lineage of a new version: copies and restores point at their source; an agent write is generated by its run and
   * derived from every version that run used before it (AR-10.3). */
  private async provenanceEdges(tx: pg.PoolClient, v: VersionRow, provenance: Provenance): Promise<Edge[]> {
    const from = { sourceType: "file_version" as const, sourceId: v.id, workbenchId: v.workbench_id };
    if (!provenance.ref) return [];
    if (provenance.kind === "copy") return [{ ...from, relation: "copied_from", targetType: "file_version", targetId: provenance.ref }];
    if (provenance.kind === "restore") return [{ ...from, relation: "restored_from", targetType: "file_version", targetId: provenance.ref }];
    // A simulation output is generated by its simulation run; the run's `used` edges lead to the pinned inputs.
    if (provenance.kind === "simulation_run") return [{ ...from, relation: "generated_by", targetType: "simulation_run", targetId: provenance.ref }];
    // A Python output or log is generated by its execution, which `used` the pinned inputs (AR-10.4).
    if (provenance.kind === "sandbox_execution") return [{ ...from, relation: "generated_by", targetType: "sandbox_execution", targetId: provenance.ref }];
    if (provenance.kind === "agent_run") {
      const used = (await versionsUsedByRun(tx, provenance.ref)).filter(id => id !== v.id);
      return [
        { ...from, relation: "generated_by", targetType: "agent_run", targetId: provenance.ref },
        ...used.map(id => ({ ...from, relation: "derived_from" as const, targetType: "file_version" as const, targetId: id })),
      ];
    }
    return [];
  }

  /** An agent run read a version (AR-10.1 Agent Run → Input File Versions). Called after the read succeeded. */
  async recordAgentRead(runId: string, workbenchId: string, versionId: string): Promise<void> {
    await recordEdges(this.pool, [{ sourceType: "agent_run", sourceId: runId, relation: "used", targetType: "file_version", targetId: versionId, workbenchId }]);
  }

  private async writeAt(tx: pg.PoolClient, user: string, wb: string, path: string, placement: Placement, expected?: number, provenance: Provenance = { kind: "user", ref: null }, copy = false) {
    const parts = pathSegments(path);
    const name = parts.pop();
    if (!name) throw validationFailed("Path must name a file");
    const parent = await this.resolve(tx, wb, parts, true);
    let f = (await tx.query<{ id: string }>("SELECT id FROM files WHERE folder_id=$1 AND name=$2 AND deleted_at IS NULL", [parent, name])).rows[0];
    if (copy && f) throw conflict();
    if (!f) {
      // A folder at the path is a name clash whatever expected_version says (contract 0.4.12), so check it first.
      await this.available(tx, parent, name);
      if (expected !== undefined && expected !== 0) throw versionConflict();
      f = { id: uuidv7() };
      await tx.query("INSERT INTO files(id,workbench_id,folder_id,name) VALUES($1,$2,$3,$4)", [f.id, wb, parent, name]);
    }
    return this.append(tx, user, f.id, expected, provenance, placement);
  }
  async write(user: string, wb: string, path: string, body: FileBody, expected?: number, provenance?: Provenance) {
    pathSegments(path);
    return this.writeUpload(user, await this.upload(user, wb, body), path, expected, provenance);
  }
  /**
   * The two halves of `write`, for a multipart upload whose `path` field may arrive after the file part: `upload`
   * authorises and places the bytes (streamed and verified when large); `writeUpload` commits them as a version at
   * `path`, or abandons the placement when that fails. An upload that is never written is abandoned by `discard`.
   */
  async upload(user: string, wb: string, body: FileBody): Promise<Upload> {
    await this.writable(this.pool, user, wb); // before anything is uploaded
    return this.placed(wb, body, async placement => ({ workbenchId: wb, placement }));
  }
  async writeUpload(user: string, upload: Upload, path: string, expected?: number, provenance?: Provenance, guard?: Guard) {
    const wb = upload.workbenchId;
    return this.committing(upload.placement, placement => this.mutation(user, wb, tx => this.writeAt(tx, user, wb, path, placement, expected, provenance), guard));
  }
  async discard(upload: Upload) { await this.storage.abandon(upload.placement); }
  /**
   * Several new versions in one transaction (data-model §9: simulation and Python execution commits): every body is
   * placed first, then all versions, their lineage and whatever `finalize` records (the terminal job status) commit
   * together, or nothing does and every placement is abandoned.
   */
  async writeMany(user: string, wb: string, items: { path: string; body: Buffer }[], provenance: Provenance, finalize: (tx: pg.PoolClient, versions: (FileVersion & { path: string })[]) => Promise<void>): Promise<(FileVersion & { path: string })[]> {
    for (const item of items) pathSegments(item.path);
    await this.writable(this.pool, user, wb);
    const placements: Placement[] = [];
    try {
      for (const item of items) {
        if (item.body.length > MAX_FILE_BYTES) throw tooLarge();
        placements.push(await this.storage.prepare(wb, item.body));
      }
      return await this.mutation(user, wb, async tx => {
        const versions: (FileVersion & { path: string })[] = [];
        for (const [i, item] of items.entries()) versions.push({ ...await this.writeAt(tx, user, wb, item.path, placements[i]!, undefined, provenance), path: item.path });
        await finalize(tx, versions);
        return versions;
      });
    } catch (e) {
      if (!(e instanceof InjectedFault)) for (const p of placements) await this.storage.abandon(p).catch(() => undefined);
      throw e;
    }
  }
  async save(user: string, id: string, expected: number, body: FileBody, guard?: Guard) {
    const f = await this.file(this.pool, user, id, true);
    return this.placed(f.workbench_id, body, placement => this.mutation(user, f.workbench_id, tx => this.append(tx, user, id, expected, { kind: "user", ref: null }, placement), guard));
  }
  /** Access checks of the write routes, without the effect (an Idempotency-Key replay checks them again; ticket 38). */
  async authorizeWrite(user: string, wb: string) { await this.writable(this.pool, user, wb); }
  async authorizeFileWrite(user: string, id: string) { await this.file(this.pool, user, id, true); }
  async authorizeCopy(user: string, id: string, wb: string) {
    await this.file(this.pool, user, id);
    await this.writable(this.pool, user, wb);
  }
  async get(user: string, id: string) { return toFile(await this.file(this.pool, user, id)); }
  /** Members list any folder; a grantee lists only a folder a folder grant covers, its files marked shared. */
  async list(user: string, wb: string, folderId?: string, from?: string): Promise<FolderListing> {
    let shared = false;
    if (from !== undefined && wb !== from) {
      // From another workbench (an agent run's): only through a grant reaching the folder from there or to the user.
      await authorize(this.pool, user, from, "workbench.read");
      if (!folderId || !isUuid(folderId) || !await grantReachesFolder(this.pool, user, folderId, from)) throw new AccessDenied(404, wb, "workbench.read");
      shared = true;
    } else try {
      await authorize(this.pool, user, wb, "workbench.read");
    } catch (e) {
      if (!(e instanceof AccessDenied) || e.status !== 404 || !folderId || !isUuid(folderId) || !await grantReachesFolder(this.pool, user, folderId)) throw e;
      shared = true;
    }
    // One snapshot for the folder's path and its children, so a concurrent rename or move can't combine an old
    // parent path with a new child name (a path that never existed).
    return snapshot(this.pool, async db => {
      const parent = await this.folder(db, wb, folderId || wb);
      const folders = await db.query<FolderRow>("SELECT f.*, rtrim($2::text,'/') || '/' || f.name AS path FROM folders f WHERE parent_id=$1 AND deleted_at IS NULL ORDER BY name,id", [parent.id, parent.path]);
      const files = await db.query<FileRow>(`${fileSelect("$2::text")} WHERE f.folder_id=$1 AND f.deleted_at IS NULL ORDER BY f.name,f.id`, [parent.id, parent.path]);
      return { folders: folders.rows.map(toFolder), files: files.rows.map(f => toFile({ ...f, shared })), next_cursor: null };
    });
  }
  /**
   * PR-5.9: the live files and folders granted to this workbench or to the caller, from other workbenches, marked
   * shared (read-only). Paths and `workbench_id` are those of the owning workbench (PR-9.1: ownership is kept).
   */
  async shared(user: string, wb: string): Promise<FolderListing> {
    await authorize(this.pool, user, wb, "workbench.read");
    return snapshot(this.pool, async db => {
      const folders = await db.query<FolderRow>(`SELECT f.*, folder_path(f.id) AS path FROM folders f WHERE f.deleted_at IS NULL AND f.id IN (${sharedWith("folder", "$1", "$2")}) ORDER BY path, f.id`, [user, wb]);
      const files = await db.query<FileRow>(`${FILE_SELECT} WHERE f.deleted_at IS NULL AND f.id IN (${sharedWith("file", "$1", "$2")}) ORDER BY path, f.id`, [user, wb]);
      return { folders: folders.rows.map(toFolder), files: files.rows.map(f => toFile({ ...f, shared: true })), next_cursor: null };
    });
  }
  /**
   * Name and path matches, ordered by path; at most `limit` (≤ SEARCH_LIMIT) rows per scope. With `includeShared`,
   * also up to `limit` of the live files `shared` reaches (granted files, and every file below a granted folder),
   * marked shared, matched on their path in the owning workbench: each scope is capped on its own, so many local
   * matches never crowd out the shared ones (review round 1).
   */
  async search(user: string, wb: string, query: string, limit = SEARCH_LIMIT, includeShared = false): Promise<File[]> {
    await authorize(this.pool, user, wb, "workbench.read");
    if (!query.length || query.length > 200) throw validationFailed("Query must be 1–200 characters");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_LIMIT) throw validationFailed(`Search limit must be 1–${SEARCH_LIMIT}`);
    const rows = await this.pool.query<FileRow>(`${WORKBENCH_TREE} ${fileSelect("p.path")} JOIN tree p ON p.id=f.folder_id
      WHERE f.workbench_id=$1 AND f.deleted_at IS NULL AND strpos(lower(rtrim(p.path,'/') || '/' || f.name),lower($2)) > 0 ORDER BY path,f.id LIMIT $3`, [wb, query, limit]);
    if (!includeShared) return rows.rows.map(toFile);
    const shared = await this.pool.query<FileRow>(`WITH RECURSIVE sf(id) AS (
        SELECT x.id FROM folders x WHERE x.deleted_at IS NULL AND x.id IN (${sharedWith("folder", "$4", "$1")})
        UNION SELECT c.id FROM folders c JOIN sf ON c.parent_id=sf.id WHERE c.deleted_at IS NULL
      ), hits AS (
        ${FILE_SELECT} WHERE f.deleted_at IS NULL AND (f.id IN (${sharedWith("file", "$4", "$1")}) OR f.folder_id IN (SELECT id FROM sf))
      )
      SELECT * FROM hits WHERE strpos(lower(path),lower($2)) > 0 ORDER BY path,id LIMIT $3`, [wb, query, limit, user]);
    return [...rows.rows.map(toFile), ...shared.rows.map(f => toFile({ ...f, shared: true }))]
      .sort((a, b) => (a.path! < b.path! ? -1 : a.path! > b.path! ? 1 : a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0));
  }
  /**
   * Versions as `user` may see them. Provenance `ref` names another entity: a copy's or restore's source version is
   * shown only while the caller can read it (membership, or an active grant); the run that made a version only to
   * members of its workbench, never to a grantee, and an agent run only to its own user (ticket 25, review rounds 1–2).
   */
  private async shownVersions(db: Db, user: string, file: FileRow, rows: VersionRow[]): Promise<FileVersion[]> {
    const sourced = (v: VersionRow) => v.created_by_kind === "copy" || v.created_by_kind === "restore";
    const readable = await readableVersions(db, user, rows.filter(v => sourced(v) && v.created_by_ref).map(v => v.created_by_ref!));
    // Agent runs are private to their user (chat sessions are; lineage and simulations hide them the same way).
    const runs = [...new Set(rows.filter(v => v.created_by_kind === "agent_run" && v.created_by_ref).map(v => v.created_by_ref!))];
    const ownRuns = runs.length ? new Set((await db.query<{ id: string }>("SELECT id FROM agent_runs WHERE id = ANY($1::uuid[]) AND user_id = $2", [runs, user])).rows.map(r => r.id)) : new Set<string>();
    const visible = (v: VersionRow, ref: string) => sourced(v) ? readable.has(ref.toLowerCase()) : !file.shared && (v.created_by_kind !== "agent_run" || ownRuns.has(ref));
    return rows.map(v => {
      const shown = toVersion(v);
      const ref = v.created_by_ref;
      if (ref && !visible(v, ref)) shown.provenance = { ...shown.provenance, ref: null };
      return shown;
    });
  }
  async versions(user: string, id: string, historical = false): Promise<FileVersion[]> {
    const file = await this.file(this.pool, user, id, false, historical);
    return this.shownVersions(this.pool, user, file, (await this.pool.query<VersionRow>("SELECT * FROM file_versions WHERE file_id=$1 ORDER BY version DESC", [id])).rows);
  }
  /** Authorises a read and finds the version (by ID, by number, or the latest) from metadata alone. An explicit
   * version ID may name a version of a deleted file (pinned attachments, earlier reads); otherwise the file is live. */
  private async locate(db: Db, user: string, fileId: string, sel: { id?: string; number?: number } = {}, historical = sel.id !== undefined, from?: string) {
    const file = await this.file(db, user, fileId, false, historical, from);
    if (sel.id !== undefined && !isUuid(sel.id)) throw notFound();
    const v = (await db.query<VersionRow>(`SELECT * FROM file_versions WHERE file_id=$1 AND ${sel.id !== undefined ? "id=$2" : "version=$2"}`, [fileId, sel.id ?? sel.number ?? file.latest_version])).rows[0];
    if (!v) throw notFound();
    return { file, v };
  }
  private async readIn(db: Db, user: string, fileId: string, versionId?: string, from?: string) {
    const { file, v } = await this.locate(db, user, fileId, { id: versionId }, versionId !== undefined, from);
    return { file: toFile(file), version: (await this.shownVersions(db, user, file, [v]))[0]!, bytes: await this.storage.read(db, v) };
  }
  /** Whole version, verified (length and SHA-256) before it is returned. `from`: as `file`. */
  async read(user: string, fileId: string, versionId?: string, from?: string) { return this.readIn(this.pool, user, fileId, versionId, from); }
  /** Authorises a read and returns the file and version metadata without touching their bytes (audit #7). */
  async version(user: string, fileId: string, sel: { id?: string; number?: number } = {}, historical?: boolean, from?: string) {
    const { file, v } = await this.locate(this.pool, user, fileId, sel, historical ?? sel.id !== undefined, from);
    return { file: toFile(file), version: (await this.shownVersions(this.pool, user, file, [v]))[0]! };
  }
  /** Verifies a version's integrity from a streamed read (no full copy in memory). */
  async verify(user: string, fileId: string, versionId: string, from?: string) {
    const { v } = await this.locate(this.pool, user, fileId, { id: versionId }, true, from);
    await this.storage.verify(this.pool, v);
  }
  /**
   * `length` bytes from `offset` of a version, fetching only those bytes (audit #6, #8). With `verify`, the whole
   * version is first checked by a streamed hash; without it, the caller must already have verified this version.
   */
  async readRange(user: string, fileId: string, versionId: string, offset: number, length: number, verify: boolean, from?: string) {
    const { file, v } = await this.locate(this.pool, user, fileId, { id: versionId }, true, from);
    if (verify) await this.storage.verify(this.pool, v);
    return { file: toFile(file), version: toVersion(v), bytes: await this.storage.readRange(this.pool, v, offset, length) };
  }
  async copy(user: string, id: string, wb: string, path: string, version?: number, guard?: Guard) {
    pathSegments(path);
    // A shared source can be copied into the caller's own workbench (the copy stays with them; PR-9.6).
    const { v } = await this.locate(this.pool, user, id, version === undefined ? {} : { number: version }, false);
    await this.writable(this.pool, user, wb);
    // ADR-004: the destination gets its own copy of the bytes, placed in its own workbench's storage. They stream
    // from the source, which is verified as it is read: a mismatch fails the copy before anything commits.
    return this.placed(wb, this.storage.stream(this.pool, v), placement => this.mutation(user, wb, tx => this.writeAt(tx, user, wb, path, placement, undefined, { kind: "copy", ref: v.id }, true), guard));
  }
  async restore(user: string, id: string, versionId: string, guard?: Guard) {
    const file = await this.file(this.pool, user, id, true);
    const { v } = await this.locate(this.pool, user, id, { id: versionId });
    return this.placed(file.workbench_id, this.storage.stream(this.pool, v), placement => this.mutation(user, file.workbench_id, tx => this.append(tx, user, id, undefined, { kind: "restore", ref: v.id }, placement), guard));
  }
  async createFolder(user: string, wb: string, parent: string | undefined, name: string): Promise<Folder> {
    validateName(name);
    return this.mutation(user, wb, async tx => {
      const folder = await this.folder(tx, wb, parent || wb);
      await this.available(tx, folder.id, name);
      const id = uuidv7();
      await tx.query("INSERT INTO folders(id,workbench_id,parent_id,name) VALUES($1,$2,$3,$4)", [id, wb, folder.id, name]);
      return toFolder(await this.folder(tx, wb, id));
    });
  }
  async updateFile(user: string, id: string, patch: { name?: string; folder_id?: string }): Promise<File> {
    if (patch.name !== undefined) validateName(patch.name);
    const before = await this.file(this.pool, user, id, true);
    return this.mutation(user, before.workbench_id, async tx => {
      const f = await this.file(tx, user, id, true);
      const folder = await this.destination(tx, user, f.workbench_id, patch.folder_id || f.folder_id);
      const name = patch.name ?? f.name;
      await this.available(tx, folder.id, name, id);
      await tx.query("UPDATE files SET name=$2,folder_id=$3 WHERE id=$1", [id, name, folder.id]);
      return toFile(await this.file(tx, user, id));
    });
  }
  async deleteFile(user: string, id: string) {
    const before = await this.file(this.pool, user, id, true);
    await this.mutation(user, before.workbench_id, async tx => {
      await this.file(tx, user, id, true);
      await tx.query("UPDATE files SET deleted_at=now(),deleted_by=$2 WHERE id=$1", [id, user]);
    });
  }
  private async ownedFolder(user: string, id: string) {
    if (!isUuid(id)) throw notFound();
    const f = (await this.pool.query<FolderRow>("SELECT f.*, folder_path(f.id) AS path FROM folders f WHERE id=$1 AND deleted_at IS NULL", [id])).rows[0];
    if (!f) throw notFound();
    try {
      await authorize(this.pool, user, f.workbench_id, "file.write");
    } catch (e) {
      await refuseSharedWrite(e, f.workbench_id, () => grantReachesFolder(this.pool, user, id));
    }
    if (!f.parent_id) throw validationFailed("The root folder cannot be changed");
    return f;
  }
  async updateFolder(user: string, id: string, patch: { name?: string; parent_id?: string }): Promise<Folder> {
    if (patch.name !== undefined) validateName(patch.name);
    const before = await this.ownedFolder(user, id);
    return this.mutation(user, before.workbench_id, async tx => {
      const f = await this.folder(tx, before.workbench_id, id);
      const parent = await this.destination(tx, user, f.workbench_id, patch.parent_id || f.parent_id!);
      // Ancestry by ID, walking up from the destination (UNION stops even on a damaged, cyclic tree).
      const intoItself = await tx.query("WITH RECURSIVE up AS (SELECT id, parent_id FROM folders WHERE id=$1 UNION SELECT p.id, p.parent_id FROM folders p JOIN up u ON p.id=u.parent_id) SELECT 1 FROM up WHERE id=$2", [parent.id, id]);
      if (intoItself.rowCount) throw validationFailed("A folder cannot move into itself or a descendant");
      const name = patch.name ?? f.name;
      await this.available(tx, parent.id, name, id);
      await tx.query("UPDATE folders SET name=$2,parent_id=$3 WHERE id=$1", [id, name, parent.id]);
      return toFolder(await this.folder(tx, f.workbench_id, id));
    });
  }
  async deleteFolder(user: string, id: string) {
    const before = await this.ownedFolder(user, id);
    await this.mutation(user, before.workbench_id, async tx => {
      await this.folder(tx, before.workbench_id, id);
      const descendants = (await tx.query<{ id: string }>("WITH RECURSIVE tree AS (SELECT id FROM folders WHERE id=$1 UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parent_id=t.id) SELECT id FROM tree", [id])).rows.map(r => r.id);
      await tx.query("UPDATE folders SET deleted_at=now(),deleted_by=$2 WHERE id=ANY($1::uuid[])", [descendants, user]);
      await tx.query("UPDATE files SET deleted_at=now(),deleted_by=$2 WHERE folder_id=ANY($1::uuid[])", [descendants, user]);
    });
  }
  /**
   * Tool paths resolve only inside their bound workbench; a guessed ID is checked independently. By ID, another
   * workbench's file is found only when a grant to this workbench or to the user reaches it (read-only, `shared`).
   * `historical`: an explicit file ID may name a deleted file, whose versions members can still read (pinned
   * attachments and earlier reads stay readable by their immutable version).
   */
  async find(user: string, wb: string, input: { path?: string; file_id?: string }, historical = false) {
    await authorize(this.pool, user, wb, "workbench.read");
    if ((input.path === undefined) === (input.file_id === undefined)) throw validationFailed("Provide exactly one of path or file_id");
    if (input.file_id) {
      return toFile(await this.file(this.pool, user, input.file_id, false, historical, wb));
    }
    const parts = pathSegments(input.path!);
    const name = parts.pop();
    if (!name) throw notFound();
    const parent = await this.resolve(this.pool, wb, parts, false);
    const f = (await this.pool.query<{ id: string }>("SELECT id FROM files WHERE folder_id=$1 AND name=$2 AND deleted_at IS NULL", [parent, name])).rows[0];
    if (!f) throw notFound();
    return this.get(user, f.id);
  }
  /**
   * The folders shared with this workbench or the user, as an agent sees them (agent-tools.md): at their path in the
   * owning workbench (`owner`), except a granted workbench root, which is advertised as `/shared/<grant id>` so it
   * never collides with the run's own "/" (review round 2).
   */
  async sharedFolders(user: string, wb: string): Promise<(Folder & { owner: string })[]> {
    const { folders } = await this.shared(user, wb);
    const grants = await sharedFolderGrants(this.pool, user, wb);
    return folders!.map(f => ({ ...f, owner: f.path!, path: f.parent_id === null ? `/shared/${grants.get(f.id!)}` : f.path! }));
  }
  /**
   * `list_files` with `include_shared` (agent-tools.md): a path at or below a shared folder's advertised path lists
   * what every covering grant gives there (merged, each source checked from this workbench), plus shared folders
   * advertised directly below it, all marked shared, never the local folder of the same name. Paths are advertised
   * ones. Undefined when no shared folder covers `path`; 404 when one does but nothing is there.
   */
  async listSharedPath(user: string, wb: string, path: string): Promise<FolderListing | undefined> {
    const parts = pathSegments(path);
    if (!parts.length) return undefined;
    const roots = (await this.sharedFolders(user, wb)).map(r => ({ ...r, at: pathSegments(r.path!) }));
    const under = (at: string[]) => at.every((name, i) => parts[i] === name);
    const covering = roots.filter(r => r.at.length <= parts.length && under(r.at));
    if (!covering.length) return undefined;
    // Owner path → advertised path for an entry below a granted folder.
    const advertised = (owner: string, at: string, p: string) => { const rel = owner === "/" ? p : p.slice(owner.length); return at === "/" ? rel : at + rel; };
    const folders = new Map<string, Folder>(), files = new Map<string, File>();
    let found = false;
    for (const r of covering) {
      let id: string | undefined = r.id!;
      for (const name of parts.slice(r.at.length)) {
        id = (await this.pool.query<{ id: string }>("SELECT id FROM folders WHERE parent_id=$1 AND name=$2 AND deleted_at IS NULL", [id, name])).rows[0]?.id;
        if (!id) break;
      }
      if (!id) continue;
      // Checked from this workbench (the run's), like every other step of a tool's read.
      const listing = await this.list(user, r.workbench_id!, id, wb).catch((e: unknown) => { if (e instanceof ApiProblem && e.status === 404) return undefined; throw e; });
      if (!listing) continue;
      found = true;
      for (const f of listing.folders!) if (!folders.has(f.id!)) folders.set(f.id!, { ...f, path: advertised(r.owner, r.path!, f.path!) });
      for (const f of listing.files!) if (!files.has(f.id!)) files.set(f.id!, { ...f, shared: true, path: advertised(r.owner, r.path!, f.path!) });
    }
    // Another grant's folder advertised directly below this path is one of its children too (overlapping grants).
    for (const r of roots) if (r.at.length === parts.length + 1 && under(r.at.slice(0, parts.length)) && !folders.has(r.id!)) {
      folders.set(r.id!, { id: r.id, workbench_id: r.workbench_id, parent_id: r.parent_id, name: r.name, path: r.path });
      found = true;
    }
    if (!found) throw notFound();
    const byPath = <T extends { path?: string; id?: string }>(a: T, b: T) => (a.path! < b.path! ? -1 : a.path! > b.path! ? 1 : a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0);
    return { folders: [...folders.values()].sort(byPath), files: [...files.values()].sort(byPath), next_cursor: null };
  }
  async listPath(user: string, wb: string, path: string) {
    await authorize(this.pool, user, wb, "workbench.read");
    return this.list(user, wb, await this.resolve(this.pool, wb, pathSegments(path), false));
  }
}
