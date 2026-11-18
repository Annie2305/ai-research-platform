import type pg from "pg";
import type { File, FileVersion, Folder, FolderListing } from "@arp/shared-types";
import { sniffMediaType } from "@arp/shared-types/file-serving";
import { inTransaction } from "../db/pool.ts";
import { ApiProblem, notFound, validationFailed } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "../workbench/authorization.ts";
import { defaultStorage } from "../storage/default.ts";
import { recordEdges, versionsUsedByRun, type Edge } from "../lineage/lineage.ts";
import { InjectedFault, sha256, type Placement, type Storage, type StorageState } from "../storage/storage.ts";

type Db = Pick<pg.Pool, "query"> | pg.PoolClient;
interface FileRow { id: string; workbench_id: string; folder_id: string; name: string; latest_version: number; deleted_at: Date | null; path: string; media_type: string }
interface FolderRow { id: string; workbench_id: string; parent_id: string | null; name: string; path: string; deleted_at: Date | null }
interface VersionRow { id: string; file_id: string; workbench_id: string; version: number; size: number; media_type: string; sha256: string; created_at: Date; created_by_user: string; created_by_kind: "user" | "agent_run" | "restore" | "copy"; created_by_ref: string | null; storage_state: StorageState }
interface Provenance { kind: VersionRow["created_by_kind"]; ref: string | null }
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Most rows one file search returns (contract `searchFiles`; audit #12). */
export const SEARCH_LIMIT = 200;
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
const toFile = (f: FileRow): File => ({ id: f.id, workbench_id: f.workbench_id, folder_id: f.folder_id, name: f.name, path: f.path, latest_version: f.latest_version, media_type: f.media_type, deleted: !!f.deleted_at, shared: false });
const toVersion = (v: VersionRow): FileVersion => ({ id: v.id, file_id: v.file_id, version: v.version, size: v.size, media_type: v.media_type, sha256: v.sha256, created_at: v.created_at.toISOString(), provenance: { kind: v.created_by_kind, ref: v.created_by_ref, user_id: v.created_by_user } });
const FILE_SELECT = `SELECT f.*, rtrim(p.path,'/') || '/' || f.name AS path, COALESCE(v.media_type,'application/octet-stream') AS media_type FROM files f JOIN folder_paths p ON p.id=f.folder_id LEFT JOIN file_versions v ON v.file_id=f.id AND v.version=f.latest_version`;

/** Logical files and immutable versions. Physical placement (staging, packs, standalone objects) belongs to `Storage`. */
export class Files {
  private resolvedStorage: Storage | undefined;
  constructor(private readonly pool: pg.Pool, storage?: Storage) { this.resolvedStorage = storage; }
  /** Resolved on first use, so building the app never needs storage configuration it doesn't use. */
  private get storage(): Storage { return this.resolvedStorage ??= defaultStorage(this.pool); }

  /** Large bytes are uploaded before the version transaction; a failed transaction abandons them to orphan GC. */
  private async placed<T>(wb: string, bytes: Buffer, fn: (placement: Placement) => Promise<T>): Promise<T> {
    const placement = await this.storage.prepare(wb, bytes);
    try {
      return await fn(placement);
    } catch (e) {
      if (!(e instanceof InjectedFault)) await this.storage.abandon(placement); // a simulated crash cleans nothing up
      throw e;
    }
  }

  private async file(db: Db, user: string, id: string, write = false, historical = false): Promise<FileRow> {
    if (!isUuid(id)) throw notFound();
    const f = (await db.query<FileRow>(`${FILE_SELECT} WHERE f.id=$1`, [id])).rows[0];
    if (!f || (f.deleted_at && !historical)) throw notFound();
    await authorize(db, user, f.workbench_id, write ? "file.write" : "workbench.read");
    return f;
  }
  private async folder(db: Db, wb: string, id: string): Promise<FolderRow> {
    if (!isUuid(id)) throw notFound();
    const f = (await db.query<FolderRow>("SELECT * FROM folder_paths WHERE id=$1 AND workbench_id=$2 AND deleted_at IS NULL", [id, wb])).rows[0];
    if (!f) throw notFound();
    return f;
  }
  /** Serialize namespace changes (including cross-table file/folder name checks) with workbench deletion.
   * Each version is additionally allocated under its file row lock, per R-12. */
  private async mutation<T>(user: string, wb: string, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
    return inTransaction(this.pool, async tx => {
      await authorize(tx, user, wb, "file.write");
      await tx.query("SELECT id FROM workbenches WHERE id=$1 FOR UPDATE", [wb]);
      await authorize(tx, user, wb, "file.write");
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
  private async append(tx: pg.PoolClient, user: string, fileId: string, bytes: Buffer, expected: number | undefined, provenance: Provenance, placement: Placement): Promise<FileVersion> {
    const f = (await tx.query<FileRow>("SELECT * FROM files WHERE id=$1 AND deleted_at IS NULL FOR UPDATE", [fileId])).rows[0];
    if (!f) throw notFound();
    if (expected !== undefined && expected !== f.latest_version) throw versionConflict();
    const id = uuidv7();
    const v = (await tx.query<VersionRow>(`INSERT INTO file_versions(id,file_id,workbench_id,version,size,media_type,sha256,created_by_user,created_by_kind,created_by_ref,storage_state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [id, f.id, f.workbench_id, f.latest_version + 1, bytes.length, sniffMediaType(f.name, bytes), sha256(bytes), user, provenance.kind, provenance.ref, placement.kind])).rows[0]!;
    await this.storage.commit(tx, v, bytes, placement);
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

  private checkBytes(bytes: Buffer) {
    if (bytes.length > MAX_FILE_BYTES) throw new ApiProblem(413, "payload_too_large", "File is too large");
  }
  private async writeAt(tx: pg.PoolClient, user: string, wb: string, path: string, bytes: Buffer, placement: Placement, expected?: number, provenance: Provenance = { kind: "user", ref: null }, copy = false) {
    const parts = pathSegments(path);
    const name = parts.pop();
    if (!name) throw validationFailed("Path must name a file");
    const parent = await this.resolve(tx, wb, parts, true);
    let f = (await tx.query<{ id: string }>("SELECT id FROM files WHERE folder_id=$1 AND name=$2 AND deleted_at IS NULL", [parent, name])).rows[0];
    if (copy && f) throw conflict();
    if (!f) {
      if (expected !== undefined && expected !== 0) throw versionConflict();
      await this.available(tx, parent, name);
      f = { id: uuidv7() };
      await tx.query("INSERT INTO files(id,workbench_id,folder_id,name) VALUES($1,$2,$3,$4)", [f.id, wb, parent, name]);
    }
    return this.append(tx, user, f.id, bytes, expected, provenance, placement);
  }
  async write(user: string, wb: string, path: string, bytes: Buffer, expected?: number, provenance?: Provenance) {
    this.checkBytes(bytes);
    pathSegments(path);
    await authorize(this.pool, user, wb, "file.write"); // before anything is uploaded
    return this.placed(wb, bytes, placement => this.mutation(user, wb, tx => this.writeAt(tx, user, wb, path, bytes, placement, expected, provenance)));
  }
  async save(user: string, id: string, expected: number, bytes: Buffer) {
    this.checkBytes(bytes);
    const f = await this.file(this.pool, user, id, true);
    return this.placed(f.workbench_id, bytes, placement => this.mutation(user, f.workbench_id, tx => this.append(tx, user, id, bytes, expected, { kind: "user", ref: null }, placement)));
  }
  async get(user: string, id: string) { return toFile(await this.file(this.pool, user, id)); }
  async list(user: string, wb: string, folderId?: string): Promise<FolderListing> {
    await authorize(this.pool, user, wb, "workbench.read");
    const parent = await this.folder(this.pool, wb, folderId || wb);
    const folders = await this.pool.query<FolderRow>("SELECT * FROM folder_paths WHERE parent_id=$1 AND deleted_at IS NULL ORDER BY name,id", [parent.id]);
    const files = await this.pool.query<FileRow>(`${FILE_SELECT} WHERE f.folder_id=$1 AND f.deleted_at IS NULL ORDER BY f.name,f.id`, [parent.id]);
    return { folders: folders.rows.map(toFolder), files: files.rows.map(toFile), next_cursor: null };
  }
  async shared(user: string, wb: string): Promise<FolderListing> {
    await authorize(this.pool, user, wb, "workbench.read");
    // Resource grants are introduced in ticket 25. No cross-workbench access is implied by membership.
    return { folders: [], files: [], next_cursor: null };
  }
  /** Name and path matches, ordered by path; at most `limit` (≤ SEARCH_LIMIT) rows leave the database. */
  async search(user: string, wb: string, query: string, limit = SEARCH_LIMIT): Promise<File[]> {
    await authorize(this.pool, user, wb, "workbench.read");
    if (!query.length || query.length > 200) throw validationFailed("Query must be 1–200 characters");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_LIMIT) throw validationFailed(`Search limit must be 1–${SEARCH_LIMIT}`);
    const rows = await this.pool.query<FileRow>(`${FILE_SELECT} WHERE f.workbench_id=$1 AND f.deleted_at IS NULL AND strpos(lower(rtrim(p.path,'/') || '/' || f.name),lower($2)) > 0 ORDER BY path,f.id LIMIT $3`, [wb, query, limit]);
    return rows.rows.map(toFile);
  }
  async versions(user: string, id: string, historical = false): Promise<FileVersion[]> {
    await this.file(this.pool, user, id, false, historical);
    return (await this.pool.query<VersionRow>("SELECT * FROM file_versions WHERE file_id=$1 ORDER BY version DESC", [id])).rows.map(toVersion);
  }
  private async readIn(db: Db, user: string, fileId: string, versionId?: string) {
    const file = await this.file(db, user, fileId, false, !!versionId);
    if (versionId && !isUuid(versionId)) throw notFound();
    const v = (await db.query<VersionRow>(`SELECT * FROM file_versions WHERE file_id=$1 AND ${versionId ? "id=$2" : "version=$2"}`, [fileId, versionId ?? file.latest_version])).rows[0];
    if (!v) throw notFound();
    return { file: toFile(file), version: toVersion(v), bytes: await this.storage.read(db, v) };
  }
  async read(user: string, fileId: string, versionId?: string) { return this.readIn(this.pool, user, fileId, versionId); }
  async copy(user: string, id: string, wb: string, path: string, version?: number) {
    pathSegments(path);
    const source = await this.file(this.pool, user, id);
    const v = version === undefined ? undefined : (await this.pool.query<{ id: string }>("SELECT id FROM file_versions WHERE file_id=$1 AND version=$2", [source.id, version])).rows[0]?.id;
    if (version !== undefined && !v) throw notFound();
    const read = await this.readIn(this.pool, user, id, v);
    await authorize(this.pool, user, wb, "file.write");
    // ADR-004: the destination gets its own copy of the bytes, placed in its own workbench's storage.
    return this.placed(wb, read.bytes, placement => this.mutation(user, wb, tx => this.writeAt(tx, user, wb, path, read.bytes, placement, undefined, { kind: "copy", ref: read.version.id! }, true)));
  }
  async restore(user: string, id: string, versionId: string) {
    const file = await this.file(this.pool, user, id, true);
    const source = await this.readIn(this.pool, user, id, versionId);
    return this.placed(file.workbench_id, source.bytes, placement => this.mutation(user, file.workbench_id, tx => this.append(tx, user, id, source.bytes, undefined, { kind: "restore", ref: versionId }, placement)));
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
      const folder = await this.folder(tx, f.workbench_id, patch.folder_id || f.folder_id);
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
    const f = (await this.pool.query<FolderRow>("SELECT * FROM folder_paths WHERE id=$1 AND deleted_at IS NULL", [id])).rows[0];
    if (!f) throw notFound();
    await authorize(this.pool, user, f.workbench_id, "file.write");
    if (!f.parent_id) throw validationFailed("The root folder cannot be changed");
    return f;
  }
  async updateFolder(user: string, id: string, patch: { name?: string; parent_id?: string }): Promise<Folder> {
    if (patch.name !== undefined) validateName(patch.name);
    const before = await this.ownedFolder(user, id);
    return this.mutation(user, before.workbench_id, async tx => {
      const f = await this.folder(tx, before.workbench_id, id);
      const parent = await this.folder(tx, f.workbench_id, patch.parent_id || f.parent_id!);
      if (parent.id === id || parent.path.startsWith(f.path + "/")) throw validationFailed("A folder cannot move into itself or a descendant");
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
  /** Tool paths resolve only inside their bound workbench; a guessed ID is checked independently. */
  /** `historical`: an explicit file ID may name a deleted file, whose versions members can still read (pinned
   * attachments and earlier reads stay readable by their immutable version). */
  async find(user: string, wb: string, input: { path?: string; file_id?: string }, historical = false) {
    await authorize(this.pool, user, wb, "workbench.read");
    if ((input.path === undefined) === (input.file_id === undefined)) throw validationFailed("Provide exactly one of path or file_id");
    if (input.file_id) {
      const f = await this.file(this.pool, user, input.file_id, false, historical);
      if (f.workbench_id !== wb) throw notFound();
      return toFile(f);
    }
    const parts = pathSegments(input.path!);
    const name = parts.pop();
    if (!name) throw notFound();
    const parent = await this.resolve(this.pool, wb, parts, false);
    const f = (await this.pool.query<{ id: string }>("SELECT id FROM files WHERE folder_id=$1 AND name=$2 AND deleted_at IS NULL", [parent, name])).rows[0];
    if (!f) throw notFound();
    return this.get(user, f.id);
  }
  async listPath(user: string, wb: string, path: string) {
    await authorize(this.pool, user, wb, "workbench.read");
    return this.list(user, wb, await this.resolve(this.pool, wb, pathSegments(path), false));
  }
}
