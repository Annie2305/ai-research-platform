import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { File, FileVersion, Folder, FolderListing, ResourceGrant, Role, TrashItem, TrashListing, User, Workbench } from "@arp/shared-types";

/**
 * In-memory domain state for the Phase 1 mock API.
 * It mirrors the platform's authorisation rules closely enough that the UI is built
 * against the real behaviour: non-members get `not_found`, never `forbidden` (AR-11.3).
 * Synthetic data only.
 */

export { Conflict, Forbidden, NotFound, ValidationFailed } from "./errors.ts";
import { Conflict, Forbidden, NotFound, ValidationFailed } from "./errors.ts";
import { MockSimulations } from "./simulations.ts";
import { MockWorkbenchEvents } from "./workbench-events.ts";
import { ChatService, type Attachment } from "./chat.ts";

/** Contract `Name` schema: 1..255 characters, no slash, backslash or NUL. */
export function validateName(name: string): string {
  if (name.length < 1 || name.length > 255) throw new ValidationFailed("name must be 1..255 characters");
  if (/[/\\\x00]/.test(name)) throw new ValidationFailed("name must not contain a slash, backslash or NUL");
  if (name === "." || name === "..") throw new ValidationFailed("name must not be . or ..");
  return name;
}

/** `name (n).ext` (folders `name (n)`), always within `validateName`'s 255: the base is shortened to make room, and
 * an extension too long to leave one character of base counts as part of the name (HC-06, as the API). */
export function suggestedName(name: string, n: number, kind: "file" | "folder"): string {
  const marker = ` (${n})`;
  const dot = kind === "file" ? name.lastIndexOf(".") : -1;
  let [base, ext] = [name, ""];
  if (dot > 0 && name.length - dot + marker.length < 255) [base, ext] = [name.slice(0, dot), name.slice(dot)];
  return base.slice(0, 255 - marker.length - ext.length) + marker + ext;
}

interface StoredUser { id: string; display_name: string; is_platform_admin: boolean }
interface StoredWorkbench { id: string; name: string; settings: Record<string, unknown>; created_at: string; deleted?: boolean }
/** A deleted item is in the Trash (HC-06): `trash_root` is its own ID for the item a user deleted (an entry), or the
 * deleted folder's for everything deleted with it; `deleted_at` and `purge_at` (fixed at delete time) are ms on this
 * process's clock (the only one here). */
interface Trashed { deleted_at?: number; purge_at?: number; deleted_by?: string; trash_root?: string }
interface StoredFolder extends Trashed { id: string; workbench_id: string; parent_id: string | null; name: string; deleted: boolean }
interface StoredFile extends Trashed { id: string; workbench_id: string; folder_id: string; name: string; latest_version: number; deleted: boolean }
interface StoredVersion {
  id: string;
  file_id: string;
  version: number;
  bytes: Buffer;
  media_type: string;
  sha256: string;
  created_at: string;
  created_by: string;
  provenance: { kind: ProvenanceKind; ref: string | null };
}
type ProvenanceKind = "user" | "restore" | "copy" | "simulation_run";
interface StoredGrant {
  id: string;
  owner_workbench_id: string;
  resource_type: "file" | "folder";
  resource_id: string;
  grantee_type: "user" | "workbench";
  grantee_id: string;
  granted_by: string;
  created_at: string;
  revoked_at: string | null;
}
interface PreviewToken { user_id: string; version_id: string; expires_at: number }

export { ACTIVE_MEDIA_TYPES, CONTENT_ORIGIN_PREVIEW_TYPES, sniffMediaType } from "@arp/shared-types/file-serving";
import { CONTENT_ORIGIN_PREVIEW_TYPES, sniffMediaType } from "@arp/shared-types/file-serving";
const PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;

export interface StoreOptions {
  /** Delay between scripted agent-run events in ms (MOCK_RUN_STEP_MS). */
  runStepMs?: number;
  /** Days a Trash entry stays restorable before it is purged (TRASH_RETENTION_DAYS, default and minimum 30; HC-06). */
  trashRetentionDays?: number;
  /** The store's clock in ms (tests move it to cross the retention boundary). */
  now?: () => number;
}

const DAY_MS = 24 * 3600 * 1000;

export class Store {
  /** Chat sessions and scripted agent runs (ticket 05). */
  readonly chat: ChatService;
  /** Simulations and their jobs (ticket 22). */
  readonly simulations: MockSimulations;
  /** The workbench event stream (ticket 22): only simulations publish. */
  readonly events = new MockWorkbenchEvents();

  readonly trashRetentionDays: number;
  private readonly now: () => number;

  constructor(options: StoreOptions = {}) {
    this.trashRetentionDays = options.trashRetentionDays ?? 30;
    if (!Number.isSafeInteger(this.trashRetentionDays) || this.trashRetentionDays < 30) throw new Error("TRASH_RETENTION_DAYS must be an integer ≥ 30 (HC-06)");
    this.now = options.now ?? Date.now;
    this.chat = new ChatService({
      roleOf: (u, w) => this.roleOf(u, w),
      stepMs: options.runStepMs ?? 120,
      attachments: (w, refs) => this.attachments(w, refs),
      readAttachment: (u, a) => this.readAttachment(u, a),
    });
    this.simulations = new MockSimulations({
      roleOf: (u, w) => this.roleOf(u, w),
      runContext: (r) => this.chat.runContext(r),
      version: (w, id) => {
        const v = this.versions.get(id);
        return v && this.files.get(v.file_id)?.workbench_id === w ? { sha256: v.sha256 } : undefined;
      },
      writeOutput: (u, w, path, bytes, simulationId) => {
        const v = this.writeFile(u, w, path, bytes, undefined, { kind: "simulation_run", ref: simulationId });
        return { file_id: v.file_id!, version_id: v.id!, version: v.version!, size: v.size!, media_type: v.media_type!, sha256: v.sha256! };
      },
      publish: (w, type, data) => this.events.publish(w, type, data),
    });
  }

  private users = new Map<string, StoredUser>();
  private workbenches = new Map<string, StoredWorkbench>();
  private members = new Map<string, Map<string, Role>>(); // workbench -> user -> role
  private folders = new Map<string, StoredFolder>();
  private files = new Map<string, StoredFile>();
  private versions = new Map<string, StoredVersion>();
  private previewTokens = new Map<string, PreviewToken>();
  private downloadTokens = new Map<string, PreviewToken>();
  private grants: StoredGrant[] = [];

  // ---------------------------------------------------------------- users
  addUser(display_name: string, is_platform_admin = false, id: string = randomUUID()): string {
    this.users.set(id, { id, display_name, is_platform_admin });
    return id;
  }

  me(userId: string): User {
    const u = this.users.get(userId);
    if (!u) throw new NotFound();
    return { ...u };
  }

  // ---------------------------------------------------------------- authorisation
  roleOf(userId: string, workbenchId: string): Role | undefined {
    if (this.workbenches.get(workbenchId)?.deleted) return undefined;
    return this.members.get(workbenchId)?.get(userId);
  }

  /** Access checks of the write routes, for Idempotency-Key replays (ticket 38): NotFound or Forbidden as the route. */
  assertWorkbenchWrite(userId: string, workbenchId: string): void { this.requireRole(userId, workbenchId, ["owner", "editor"]); }
  assertFileWrite(userId: string, fileId: string): void { this.requireFileWrite(userId, this.liveFile(fileId)); }
  assertCopy(userId: string, fileId: string, destinationWorkbenchId: string): void {
    this.fileReadAccess(userId, this.liveFile(fileId));
    this.requireRole(userId, destinationWorkbenchId, ["owner", "editor"]);
  }

  private requireRole(userId: string, workbenchId: string, allowed: readonly Role[]): Role {
    const role = this.roleOf(userId, workbenchId);
    if (!role) throw new NotFound(); // non-members never learn the workbench exists
    if (!allowed.includes(role)) throw new Forbidden();
    return role;
  }

  // ---------------------------------------------------------------- workbenches
  /** `id` is set only by the seed, which shares fixed IDs with the real API's dev seed (`DEV_SEED`). */
  createWorkbench(userId: string, name: string, id: string = randomUUID()): Workbench {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) throw new ValidationFailed("name must be 1..120 characters");
    this.workbenches.set(id, { id, name: trimmed, settings: {}, created_at: new Date().toISOString() });
    this.members.set(id, new Map([[userId, "owner"]]));
    this.createFolderInternal(id, null, ""); // root
    return this.toWorkbench(userId, id);
  }

  listWorkbenches(userId: string): Workbench[] {
    return [...this.workbenches.keys()]
      .filter((id) => this.roleOf(userId, id))
      .map((id) => this.toWorkbench(userId, id));
  }

  getWorkbench(userId: string, id: string): Workbench {
    this.requireRole(userId, id, ["owner", "editor", "viewer"]);
    return this.toWorkbench(userId, id);
  }

  renameWorkbench(userId: string, id: string, name: string): Workbench {
    this.requireRole(userId, id, ["owner"]);
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) throw new ValidationFailed("name must be 1..120 characters");
    this.workbenches.get(id)!.name = trimmed;
    return this.toWorkbench(userId, id);
  }

  deleteWorkbench(userId: string, id: string): void {
    this.requireRole(userId, id, ["owner"]);
    if (this.chat.hasActiveWorkbenchRun(id)) throw new Conflict("run_active", "Wait for active agent runs to finish or cancel them before deleting this workbench");
    this.workbenches.get(id)!.deleted = true;
  }

  addMember(workbenchId: string, userId: string, role: Role): void {
    this.members.get(workbenchId)!.set(userId, role);
  }
  /** Test seam (no member routes in the mock yet). */
  removeMember(workbenchId: string, userId: string): void {
    this.members.get(workbenchId)?.delete(userId);
  }

  private toWorkbench(userId: string, id: string): Workbench {
    const w = this.workbenches.get(id)!;
    return {
      id: w.id,
      name: w.name,
      my_role: this.roleOf(userId, id)!,
      current_agent_config_version_id: null,
      settings: w.settings,
      created_at: w.created_at,
    };
  }

  // ---------------------------------------------------------------- folders & files
  rootFolderId(workbenchId: string): string {
    for (const f of this.folders.values()) if (f.workbench_id === workbenchId && f.parent_id === null) return f.id;
    throw new NotFound();
  }

  private createFolderInternal(workbenchId: string, parentId: string | null, name: string): string {
    const id = randomUUID();
    this.folders.set(id, { id, workbench_id: workbenchId, parent_id: parentId, name, deleted: false });
    return id;
  }

  /** Creates any missing folders along `path` (like write_file) and returns the leaf folder id. */
  ensureFolderPath(workbenchId: string, path: string): string {
    let current = this.rootFolderId(workbenchId);
    for (const segment of path.split("/").filter(Boolean)) {
      const existing = this.childFolder(current, segment);
      if (!existing && this.childFile(current, segment)) throw new Conflict("conflict", `a file named ${segment} already exists here`);
      current = existing ? existing.id : this.createFolderInternal(workbenchId, current, segment);
    }
    return current;
  }

  private childFolder(parentId: string, name: string): StoredFolder | undefined {
    return [...this.folders.values()].find((f) => f.parent_id === parentId && f.name === name && !f.deleted);
  }

  private childFile(folderId: string, name: string): StoredFile | undefined {
    return [...this.files.values()].find((f) => f.folder_id === folderId && f.name === name && !f.deleted);
  }

  /** createFolder: owner or editor; names are unique among non-deleted siblings, files included (PR-5.6). */
  createFolder(userId: string, workbenchId: string, parentId: string | undefined, name: string): Folder {
    this.requireRole(userId, workbenchId, ["owner", "editor"]);
    const parent = parentId ?? this.rootFolderId(workbenchId);
    const parentFolder = this.folders.get(parent);
    // A folder in the Trash takes no new children (HC-06: a live item never sits in a deleted folder), as on the API.
    if (!parentFolder || parentFolder.deleted || parentFolder.workbench_id !== workbenchId) throw new NotFound();
    validateName(name);
    if (this.childFolder(parent, name) || this.childFile(parent, name)) {
      throw new Conflict("conflict", `an item named ${name} already exists here`);
    }
    return this.toFolder(this.folders.get(this.createFolderInternal(workbenchId, parent, name))!);
  }

  folderPath(folderId: string): string {
    const parts: string[] = [];
    let f = this.folders.get(folderId);
    while (f && f.parent_id !== null) {
      parts.unshift(f.name);
      f = this.folders.get(f.parent_id);
    }
    return "/" + parts.join("/");
  }

  /**
   * Saves a file at `path` (uploadFile, seed data): creates the file, or a new version when the path exists.
   * Missing folders along the path are created. Media type is sniffed, never taken from the client (ADR-017).
   */
  writeFile(userId: string, workbenchId: string, path: string, bytes: Buffer, expectedVersion?: number, provenance: StoredVersion["provenance"] = { kind: "user", ref: null }): FileVersion {
    this.requireRole(userId, workbenchId, ["owner", "editor"]);
    const { folderId, name } = this.resolveFilePath(workbenchId, path, expectedVersion);
    let file = this.childFile(folderId, name);
    if (expectedVersion !== undefined && (file?.latest_version ?? 0) !== expectedVersion) {
      throw new Conflict("version_conflict", `expected version ${expectedVersion}, latest is ${file?.latest_version ?? 0}`);
    }
    file ??= this.newFile(workbenchId, folderId, name);
    return this.appendVersion(file, bytes, userId, provenance);
  }

  /** saveContent (PR-4.4): a new version only when `baseVersion` is still the latest, else `version_conflict`. */
  saveContent(userId: string, fileId: string, baseVersion: number, bytes: Buffer): FileVersion {
    const f = this.liveFile(fileId);
    this.requireFileWrite(userId, f);
    if (baseVersion !== f.latest_version) {
      throw new Conflict("version_conflict", `this file changed: you edited version ${baseVersion}, the latest is ${f.latest_version}`);
    }
    return this.appendVersion(f, bytes, userId, { kind: "user", ref: null });
  }

  /** copyFile (PR-5.4): a new file whose version 1 has the source bytes. The destination path must be free. */
  copyFile(userId: string, fileId: string, destinationWorkbenchId: string, path: string, versionNumber?: number): FileVersion {
    const f = this.liveFile(fileId);
    this.fileReadAccess(userId, f);
    const source = [...this.versions.values()].find((v) => v.file_id === f.id && v.version === (versionNumber ?? f.latest_version));
    if (!source) throw new NotFound();
    this.requireRole(userId, destinationWorkbenchId, ["owner", "editor"]);
    const { folderId, name } = this.resolveFilePath(destinationWorkbenchId, path, undefined, true);
    if (this.childFile(folderId, name)) throw new Conflict("conflict", `an item named ${name} already exists in ${this.folderPath(folderId)}`);
    const copy = this.newFile(destinationWorkbenchId, folderId, name);
    // Cross-workbench copies rewrite the bytes into the destination (ADR-004): a fresh buffer, never shared storage.
    return this.appendVersion(copy, Buffer.from(source.bytes), userId, { kind: "copy", ref: source.id });
  }

  /** restoreVersion: the old bytes become version N+1 with a `restore` provenance edge. History is never rewritten. */
  restoreVersion(userId: string, fileId: string, versionId: string): FileVersion {
    const f = this.liveFile(fileId);
    this.requireFileWrite(userId, f);
    const source = this.versions.get(versionId);
    if (!source || source.file_id !== f.id) throw new NotFound();
    return this.appendVersion(f, Buffer.from(source.bytes), userId, { kind: "restore", ref: source.id });
  }

  /** deleteFile (PR-5.5; HC-06): moves the file to the Trash and revokes its grants. */
  deleteFile(userId: string, fileId: string): void {
    const f = this.liveFile(fileId);
    this.requireFileWrite(userId, f);
    Object.assign(f, { deleted: true, ...this.trashedNow(), deleted_by: userId, trash_root: f.id });
    this.revokeGrantsOn([f.id]);
  }

  /** deleteFolder (PR-5.5; HC-06): the folder and everything live below it become one Trash entry; grants revoked. */
  deleteFolder(userId: string, folderId: string): void {
    const f = this.folders.get(folderId);
    if (!f || f.deleted) throw new NotFound();
    this.requireRole(userId, f.workbench_id, ["owner", "editor"]);
    if (f.parent_id === null) throw new ValidationFailed("the root folder can't be deleted");
    const doomed = new Set([f.id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const c of this.folders.values()) {
        if (!c.deleted && c.parent_id && doomed.has(c.parent_id) && !doomed.has(c.id)) (doomed.add(c.id), (grew = true));
      }
    }
    const mark = { deleted: true, ...this.trashedNow(), deleted_by: userId, trash_root: f.id };
    const moved: string[] = [...doomed];
    for (const id of doomed) Object.assign(this.folders.get(id)!, mark);
    for (const file of this.files.values()) if (!file.deleted && doomed.has(file.folder_id)) (Object.assign(file, mark), moved.push(file.id));
    this.revokeGrantsOn(moved);
  }

  private revokeGrantsOn(ids: string[]) {
    const set = new Set(ids), at = new Date(this.now()).toISOString();
    for (const g of this.grants) if (!g.revoked_at && set.has(g.resource_id)) g.revoked_at = at;
  }

  // ---------------------------------------------------------------- Trash (HC-06)
  /** The deadline is fixed when the item enters the Trash, so a later setting never moves it. */
  private trashedNow() { const at = this.now(); return { deleted_at: at, purge_at: at + this.trashRetentionDays * DAY_MS }; }
  private trashEntries(): (StoredFolder | StoredFile)[] {
    return [...this.files.values(), ...this.folders.values()].filter((i) => i.deleted && i.trash_root === i.id);
  }
  private restorable(e: Trashed) { return e.purge_at! > this.now(); }
  /** A folder and every folder below it, deleted or not. */
  private subtree(folderId: string): Set<string> {
    const folders = new Set([folderId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const c of this.folders.values()) if (c.parent_id && folders.has(c.parent_id) && !folders.has(c.id)) (folders.add(c.id), (grew = true));
    }
    return folders;
  }

  /**
   * The job-worker's purge, run by the mock server before every request: removes each entry past its `purge_at` with
   * everything deleted with it and below it, like the real purge. An entry waits while a queued or running simulation
   * uses one of its versions, or while an entry inside a folder entry is still restorable.
   */
  purgeExpiredTrash(): number {
    const now = this.now(), pinned = this.simulations.pinnedVersionIds();
    const due = this.trashEntries().filter((e) => e.purge_at! <= now).sort((a, b) => a.purge_at! - b.purge_at!);
    let purged = 0;
    for (const e of due) {
      if (!e.deleted || !this.folders.has(e.id) && !this.files.has(e.id)) continue; // purged with an earlier entry
      const folders = this.folders.has(e.id) ? this.subtree(e.id) : new Set<string>();
      const files = [...this.files.values()].filter((f) => f.id === e.id || folders.has(f.folder_id));
      const rows = [...[...folders].map((id) => this.folders.get(id)!), ...files];
      // Never remove something live (the API's purge refuses the same way); never before an entry inside is due.
      if (rows.some((r) => !r.deleted)) {
        console.error(`mock: Trash entry ${e.id} has a live item inside; not purged`);
        continue;
      }
      if (rows.some((r) => r.trash_root === r.id && r.purge_at! > now)) continue;
      const fileIds = new Set(files.map((f) => f.id));
      const versions = [...this.versions.values()].filter((v) => fileIds.has(v.file_id));
      if (versions.some((v) => pinned.has(v.id))) continue;
      this.revokeGrantsOn([...fileIds, ...folders]);
      for (const v of versions) this.versions.delete(v.id);
      for (const id of fileIds) this.files.delete(id);
      for (const id of folders) this.folders.delete(id);
      purged++;
    }
    return purged;
  }

  /** listTrash: any member; entries not yet past their purge time, newest first. */
  listTrash(userId: string, workbenchId: string, cursor?: string, limit = 50): TrashListing {
    this.requireRole(userId, workbenchId, ["owner", "editor", "viewer"]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ValidationFailed("limit must be 1..200");
    let after: { at: number; id: string } | undefined;
    if (cursor !== undefined) {
      const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
      if (!at || !id || !Number.isFinite(Number(at))) throw new ValidationFailed("Invalid cursor");
      after = { at: Number(at), id };
    }
    const entries = this.trashEntries()
      .filter((e) => e.workbench_id === workbenchId && this.restorable(e))
      .sort((a, b) => b.deleted_at! - a.deleted_at! || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .filter((e) => !after || e.deleted_at! < after.at || (e.deleted_at === after.at && e.id < after.id));
    const page = entries.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((e) => this.toTrashItem(e)),
      retention_days: this.trashRetentionDays,
      next_cursor: entries.length > limit && last ? Buffer.from(`${last.deleted_at}|${last.id}`, "utf8").toString("base64url") : null,
    };
  }

  private toTrashItem(e: StoredFolder | StoredFile): TrashItem {
    const isFile = "folder_id" in e;
    const parentId = isFile ? e.folder_id : e.parent_id!;
    const parent = this.folders.get(parentId)!;
    const parentPath = this.folderPath(parentId);
    const latest = isFile ? [...this.versions.values()].find((v) => v.file_id === e.id && v.version === e.latest_version) : undefined;
    return {
      id: e.id, kind: isFile ? "file" : "folder", workbench_id: e.workbench_id, name: e.name,
      original_path: (parentPath === "/" ? "" : parentPath) + "/" + e.name,
      restore_path: parent.deleted ? "/" : parentPath,
      original_folder_in_trash: parent.deleted,
      deleted_at: new Date(e.deleted_at!).toISOString(),
      deleted_by: { id: e.deleted_by!, display_name: this.users.get(e.deleted_by!)?.display_name ?? "Unknown user" },
      purge_at: new Date(e.purge_at!).toISOString(),
      latest_version: isFile ? e.latest_version : null,
      media_type: isFile ? latest?.media_type ?? "application/octet-stream" : null,
      size: isFile ? latest?.bytes.length ?? 0 : null,
      file_count: isFile ? null : [...this.files.values()].filter((f) => f.trash_root === e.id).length,
    };
  }

  restoreDeletedFile(userId: string, fileId: string, name?: string): File {
    return this.toFile(this.restoreEntry(userId, "file", fileId, name) as StoredFile);
  }
  restoreDeletedFolder(userId: string, folderId: string, name?: string): Folder {
    return this.toFolder(this.restoreEntry(userId, "folder", folderId, name) as StoredFolder);
  }

  /**
   * One Trash entry back with everything deleted with it (same IDs and versions), into its original folder, or the
   * root when that folder is in the Trash. A taken name is `conflict` with a free `suggested_name`; grants stay revoked.
   */
  private restoreEntry(userId: string, kind: "file" | "folder", id: string, name?: string): StoredFolder | StoredFile {
    if (name !== undefined) validateName(name);
    // Looked up now, so an entry purged meanwhile is gone; one past its purge time is never restored, purged or not.
    const e = kind === "file" ? this.files.get(id) : this.folders.get(id);
    if (!e || !e.deleted) throw new NotFound();
    this.requireRole(userId, e.workbench_id, ["owner", "editor"]);
    if (e.trash_root !== e.id || !this.restorable(e)) throw new NotFound();
    const isFile = "folder_id" in e;
    const parent = this.folders.get(isFile ? e.folder_id : e.parent_id!)!;
    const destination = parent.deleted ? this.rootFolderId(e.workbench_id) : parent.id;
    const finalName = name ?? e.name;
    const taken = (n: string) => !!(this.childFolder(destination, n) || this.childFile(destination, n));
    if (taken(finalName)) {
      let n = 2;
      while (taken(suggestedName(finalName, n, kind))) n++;
      const path = this.folderPath(destination);
      throw new Conflict("conflict", `An item named “${finalName}” already exists in ${path}`, { suggested_name: suggestedName(finalName, n, kind), destination_path: path });
    }
    const root = e.id, clear = { deleted: false, deleted_at: undefined, purge_at: undefined, deleted_by: undefined, trash_root: undefined };
    if (isFile) Object.assign(e, { folder_id: destination, name: finalName });
    else Object.assign(e, { parent_id: destination, name: finalName });
    for (const i of [...this.folders.values(), ...this.files.values()]) if (i.trash_root === root) Object.assign(i, clear);
    return e;
  }

  private resolveFilePath(workbenchId: string, path: string, expectedVersion?: number, copying = false): { folderId: string; name: string } {
    if (!path.startsWith("/") || path.length > 4096) throw new ValidationFailed("path must start with / (max 4096 characters)");
    const segments = path.split("/").filter(Boolean);
    segments.forEach(validateName);
    const name = segments.pop();
    if (!name) throw new ValidationFailed("path must name a file");
    // Preflight the complete path before materialising any missing folder.
    let existingParent: string | undefined = this.rootFolderId(workbenchId);
    for (const segment of segments) {
      if (!existingParent) break;
      if (this.childFile(existingParent, segment)) throw new Conflict("conflict", "a file blocks the folder path");
      existingParent = this.childFolder(existingParent, segment)?.id;
    }
    const existing = existingParent ? this.childFile(existingParent, name) : undefined;
    // A folder at the destination is a name clash whatever expected_version says (contract 0.4.12).
    if (existingParent && this.childFolder(existingParent, name)) throw new Conflict("conflict", "a folder occupies the destination");
    if (expectedVersion !== undefined && (existing?.latest_version ?? 0) !== expectedVersion) throw new Conflict("version_conflict", "the file version changed");
    if (copying && existing) throw new Conflict("conflict", "the destination exists");
    const folderId = this.ensureFolderPath(workbenchId, segments.join("/"));
    if (this.childFolder(folderId, name)) throw new Conflict("conflict", `a folder named ${name} already exists here`);
    return { folderId, name };
  }

  private newFile(workbenchId: string, folderId: string, name: string): StoredFile {
    const file: StoredFile = { id: randomUUID(), workbench_id: workbenchId, folder_id: folderId, name, latest_version: 0, deleted: false };
    this.files.set(file.id, file);
    return file;
  }

  private appendVersion(file: StoredFile, bytes: Buffer, userId: string, provenance: StoredVersion["provenance"]): FileVersion {
    file.latest_version += 1;
    const v: StoredVersion = {
      id: randomUUID(),
      file_id: file.id,
      version: file.latest_version,
      bytes,
      media_type: sniffMediaType(file.name, bytes),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      created_at: new Date().toISOString(),
      created_by: userId,
      provenance,
    };
    this.versions.set(v.id, v);
    return this.toFileVersion(v);
  }

  /** Folder in `workbenchId`, or not_found (folders of other workbenches are invisible). */
  private folderIn(workbenchId: string, folderId: string): StoredFolder {
    const f = this.folders.get(folderId);
    if (!f || f.deleted || f.workbench_id !== workbenchId) throw new NotFound();
    return f;
  }

  private liveFile(fileId: string): StoredFile {
    const f = this.files.get(fileId);
    if (!f || f.deleted) throw new NotFound();
    return f;
  }

  // ---------------------------------------------------------------- grants (ADR-009, PR-5.9)
  /** Read-only grant of a file or folder, recorded as granted by `grantedBy` (seed data, and createGrant). */
  addGrant(ownerWorkbenchId: string, resource: { type: "file" | "folder"; id: string }, grantee: { type: "user" | "workbench"; id: string }, grantedBy: string): StoredGrant {
    const grant: StoredGrant = {
      id: randomUUID(),
      owner_workbench_id: ownerWorkbenchId,
      resource_type: resource.type,
      resource_id: resource.id,
      grantee_type: grantee.type,
      grantee_id: grantee.id,
      granted_by: grantedBy,
      created_at: new Date().toISOString(),
      revoked_at: null,
    };
    this.grants.push(grant);
    return grant;
  }

  /** Live grants reaching `userId`: granted to them, or to a workbench they're a member of; the owner workbench live. */
  private grantsFor(userId: string): StoredGrant[] {
    return this.grants.filter((g) => this.grantReaches(userId, g));
  }

  /** Whether grant `g` reaches `userId` now (with `from`: only granted to them or to that workbench). */
  private grantReaches(userId: string, g: StoredGrant, from?: string): boolean {
    // Deleted files and folders are never shared.
    if ((g.resource_type === "file" ? this.files.get(g.resource_id) : this.folders.get(g.resource_id))?.deleted !== false) return false;
    return this.grantedTo(userId, g, from);
  }

  /** The real API's `reaches`: active, owner workbench live, granted to the user or a workbench of theirs (resource aside). */
  private grantedTo(userId: string, g: StoredGrant, from?: string): boolean {
    if (g.revoked_at || this.workbenches.get(g.owner_workbench_id)?.deleted) return false;
    if (g.grantee_type === "user") return g.grantee_id === userId;
    return (from === undefined || g.grantee_id === from) && this.roleOf(userId, g.grantee_id) !== undefined;
  }

  /**
   * listGrants (contract 0.4.17): grants of the caller's workbenches and grants reaching them, oldest first. A grant
   * that reaches the caller now carries its `source` (owner workbench name, granter); `reaching_workbench_id` keeps
   * only the active grants from other workbenches that reach the caller from that workbench (ticket 49), and with
   * `covering` only those covering that live item now (on it, or on a folder above it), resolved upward here.
   * IDs compare case-insensitively, like the database's.
   */
  listGrants(userId: string, filter: { owner_workbench_id?: string; grantee_workbench_id?: string; reaching_workbench_id?: string; covering?: string; include_revoked?: boolean }): ResourceGrant[] {
    filter = Object.fromEntries(Object.entries(filter).map(([k, v]) => [k, typeof v === "string" ? v.toLowerCase() : v]));
    if (filter.covering !== undefined && filter.reaching_workbench_id === undefined) throw new ValidationFailed("covering needs reaching_workbench_id", { field: "covering" });
    const read = ["owner", "editor", "viewer"] as const;
    for (const wb of [filter.owner_workbench_id, filter.grantee_workbench_id, filter.reaching_workbench_id]) if (wb !== undefined) this.requireRole(userId, wb, read);
    const member = (wb: string) => this.roleOf(userId, wb) !== undefined;
    const covers = filter.covering === undefined ? undefined : this.coveringResources(filter.covering);
    return this.grants
      .filter((g) => covers === undefined || covers.has(`${g.resource_type}:${g.resource_id}`))
      .filter((g) => filter.include_revoked || !g.revoked_at)
      .filter((g) => filter.owner_workbench_id === undefined || g.owner_workbench_id === filter.owner_workbench_id)
      .filter((g) => filter.grantee_workbench_id === undefined || (g.grantee_type === "workbench" && g.grantee_id === filter.grantee_workbench_id))
      .filter((g) => filter.reaching_workbench_id === undefined ||
        (g.owner_workbench_id !== filter.reaching_workbench_id && this.grantReaches(userId, g, filter.reaching_workbench_id)))
      .filter((g) => member(g.owner_workbench_id) || (g.grantee_type === "user" ? g.grantee_id === userId : member(g.grantee_id)))
      .slice(0, filter.covering === undefined ? 1000 : undefined) // one item's answer is bounded by its depth
      .map((g) => this.toGrant(g, this.grantReaches(userId, g)));
  }

  /** `file:<id>` / `folder:<id>` of a live item and every folder above it (what a grant must be on to cover it). */
  private coveringResources(itemId: string): Set<string> {
    const out = new Set<string>();
    const file = this.files.get(itemId);
    let folderId: string | null | undefined;
    if (file && !file.deleted) {
      out.add(`file:${file.id}`);
      folderId = file.folder_id;
    } else if (this.folders.get(itemId) && !this.folders.get(itemId)!.deleted) {
      folderId = itemId;
    }
    for (let f = folderId ? this.folders.get(folderId) : undefined; f; f = f.parent_id ? this.folders.get(f.parent_id) : undefined) out.add(`folder:${f.id}`);
    return out;
  }

  /** createGrant: owners of the resource's workbench; a grantee of the resource gets forbidden, anyone else not_found. */
  createGrant(userId: string, input: { resource_type: "file" | "folder"; resource_id: string; grantee_type: "user" | "workbench"; grantee_id: string }): ResourceGrant {
    input = { ...input, resource_id: input.resource_id.toLowerCase(), grantee_id: input.grantee_id.toLowerCase() };
    const wb = this.authorizeGrantManage(userId, input.resource_type, input.resource_id);
    if (input.grantee_type === "user" ? !this.users.has(input.grantee_id) : input.grantee_id === wb || !this.workbenches.get(input.grantee_id) || this.workbenches.get(input.grantee_id)!.deleted) {
      throw new ValidationFailed("grantee_id must be an active user or another live workbench", { field: "grantee_id" });
    }
    const existing = this.grants.find((g) => !g.revoked_at && g.resource_type === input.resource_type && g.resource_id === input.resource_id && g.grantee_type === input.grantee_type && g.grantee_id === input.grantee_id);
    if (existing) throw new Conflict("conflict", "This resource is already shared with this grantee", { grant_id: existing.id });
    // Like the real API, only listGrants carries `source`.
    const { source: _source, ...grant } = this.toGrant(this.addGrant(wb, { type: input.resource_type, id: input.resource_id }, { type: input.grantee_type, id: input.grantee_id }, userId), false);
    return grant;
  }

  /** Access check of createGrant (Idempotency-Key replays). */
  assertGrantManage(userId: string, type: string, id: string): void {
    this.authorizeGrantManage(userId, type, id.toLowerCase());
  }

  /** revokeGrant: takes effect at the next check; revoking a revoked grant changes nothing. */
  revokeGrant(userId: string, grantId: string): void {
    const g = this.grants.find((x) => x.id === grantId.toLowerCase());
    if (!g) throw new NotFound();
    if (this.roleOf(userId, g.owner_workbench_id) !== "owner") {
      // Its grantee gets forbidden even when the resource was deleted, like the real API.
      if (this.roleOf(userId, g.owner_workbench_id) || this.grantedTo(userId, g)) throw new Forbidden();
      throw new NotFound();
    }
    g.revoked_at ??= new Date().toISOString();
  }

  private authorizeGrantManage(userId: string, type: string, id: string): string {
    const resource = type === "file" ? this.files.get(id) : type === "folder" ? this.folders.get(id) : undefined;
    if (!resource || resource.deleted || this.workbenches.get(resource.workbench_id)?.deleted) throw new NotFound();
    const role = this.roleOf(userId, resource.workbench_id);
    if (role === "owner") return resource.workbench_id;
    if (role) throw new Forbidden();
    if (type === "file") this.fileReadAccess(userId, resource as StoredFile);
    else if (!this.folderGranted(userId, id)) throw new NotFound();
    throw new Forbidden();
  }

  private toGrant(g: StoredGrant, reaches: boolean): ResourceGrant {
    const { granted_by, ...grant } = g;
    return {
      ...grant, permission: "read",
      source: reaches ? { workbench_name: this.workbenches.get(g.owner_workbench_id)!.name, granted_by_name: this.users.get(granted_by)?.display_name ?? "" } : null,
    };
  }

  /** True when a live folder grant covers `folderId` or one of its ancestors. */
  private folderGranted(userId: string, folderId: string): boolean {
    const granted = new Set(this.grantsFor(userId).filter((g) => g.resource_type === "folder").map((g) => g.resource_id));
    for (let f = this.folders.get(folderId); f; f = f.parent_id ? this.folders.get(f.parent_id) : undefined) {
      if (f.deleted || this.workbenches.get(f.workbench_id)?.deleted) return false;
      if (granted.has(f.id)) return true;
    }
    return false;
  }

  /** "member" for workbench members, "grant" for read-only access through a grant; otherwise not_found. */
  private fileReadAccess(userId: string, f: StoredFile): "member" | "grant" {
    if (this.workbenches.get(f.workbench_id)?.deleted) throw new NotFound();
    if (this.roleOf(userId, f.workbench_id)) return "member";
    const direct = this.grantsFor(userId).some((g) => g.resource_type === "file" && g.resource_id === f.id);
    if (direct || this.folderGranted(userId, f.folder_id)) return "grant";
    throw new NotFound();
  }

  /** Writers only. Readers (viewers, or grantees: shared resources are read-only) get forbidden. */
  private requireFileWrite(userId: string, f: StoredFile): void {
    const role = this.roleOf(userId, f.workbench_id);
    if (role === "owner" || role === "editor") return;
    this.fileReadAccess(userId, f); // not_found when the caller can't even read it
    throw new Forbidden();
  }

  /** listSharedWithWorkbench (PR-5.9): resources granted to this workbench or to the caller, from other workbenches. */
  listShared(userId: string, workbenchId: string): FolderListing {
    this.requireRole(userId, workbenchId, ["owner", "editor", "viewer"]);
    const grants = this.grants.filter(
      (g) => !g.revoked_at && g.owner_workbench_id !== workbenchId &&
        ((g.grantee_type === "workbench" && g.grantee_id === workbenchId) || (g.grantee_type === "user" && g.grantee_id === userId)),
    );
    // One row per resource, even when it is shared both with the workbench and with the caller (like the real API).
    const ids = (type: "file" | "folder") => [...new Set(grants.filter((g) => g.resource_type === type).map((g) => g.resource_id))];
    const folders = ids("folder")
      .map((id) => this.folders.get(id))
      .filter((f): f is StoredFolder => !!f && !f.deleted && !this.workbenches.get(f.workbench_id)?.deleted)
      .map((f) => this.toFolder(f));
    const files = ids("file")
      .map((id) => this.files.get(id))
      .filter((f): f is StoredFile => !!f && !f.deleted && !this.workbenches.get(f.workbench_id)?.deleted)
      .map((f) => this.toFile(f, true));
    return { folders, files, next_cursor: null };
  }

  /** renameOrMoveFile: metadata only, same file ID, no new version (PR-5.3); unique among siblings (PR-5.6). */
  updateFile(userId: string, fileId: string, patch: { name?: string; folder_id?: string }): File {
    const f = this.liveFile(fileId);
    this.requireFileWrite(userId, f);
    const folderId = patch.folder_id ?? f.folder_id;
    this.folderIn(f.workbench_id, folderId);
    const name = patch.name === undefined ? f.name : validateName(patch.name);
    const clash = this.childFolder(folderId, name) ?? this.childFile(folderId, name);
    if (clash && clash.id !== f.id) throw new Conflict("conflict", `an item named ${name} already exists in ${this.folderPath(folderId)}`);
    f.folder_id = folderId;
    f.name = name;
    return this.toFile(f);
  }

  /** updateFolder: rename or move. The root can't change; a folder can't move into itself or a descendant. */
  updateFolder(userId: string, folderId: string, patch: { name?: string; parent_id?: string }): Folder {
    const f = this.folders.get(folderId);
    if (!f || f.deleted) throw new NotFound();
    this.requireRole(userId, f.workbench_id, ["owner", "editor"]);
    if (f.parent_id === null) throw new ValidationFailed("the root folder can't be renamed or moved");
    const parentId = patch.parent_id ?? f.parent_id;
    this.folderIn(f.workbench_id, parentId);
    for (let p: StoredFolder | undefined = this.folders.get(parentId); p; p = p.parent_id ? this.folders.get(p.parent_id) : undefined) {
      if (p.id === f.id) throw new ValidationFailed("a folder can't be moved into itself or one of its subfolders");
    }
    const name = patch.name === undefined ? f.name : validateName(patch.name);
    const clash = this.childFolder(parentId, name) ?? this.childFile(parentId, name);
    if (clash && clash.id !== f.id) throw new Conflict("conflict", `an item named ${name} already exists in ${this.folderPath(parentId)}`);
    f.parent_id = parentId;
    f.name = name;
    return this.toFolder(f);
  }

  /** Members list any folder; grantees list only folders a folder grant covers, marked shared (read-only). */
  listFolder(userId: string, workbenchId: string, folderId?: string): FolderListing {
    let shared = false;
    if (!this.roleOf(userId, workbenchId)) {
      if (!folderId || !this.folderGranted(userId, folderId)) throw new NotFound();
      shared = true;
    }
    const parent = folderId ?? this.rootFolderId(workbenchId);
    this.folderIn(workbenchId, parent);
    const folders: Folder[] = [...this.folders.values()]
      .filter((f) => f.parent_id === parent && !f.deleted)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => this.toFolder(f));
    const files: File[] = [...this.files.values()]
      .filter((f) => f.folder_id === parent && !f.deleted)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => this.toFile(f, shared));
    return { folders, files, next_cursor: null };
  }

  /**
   * searchFiles: live files of one workbench whose path contains `query` (case-insensitive), by path, at most 200 per scope.
   * With `includeShared`, also the live files `listShared` reaches (granted files, and every file below a granted
   * folder), marked shared (read-only); their paths are in the owning workbench.
   */
  searchFiles(userId: string, workbenchId: string, query: string, includeShared = false): File[] {
    if (!this.roleOf(userId, workbenchId)) throw new NotFound();
    const q = query.toLowerCase();
    const own = [...this.files.values()]
      .filter((f) => f.workbench_id === workbenchId && !f.deleted && !this.inDeletedFolder(f))
      .map((f) => this.toFile(f));
    const shared = includeShared ? this.sharedFiles(userId, workbenchId) : [];
    // At most 200 per scope (contract 0.4.16), so local matches never crowd out shared ones.
    const matches = (files: File[]) => files
      .filter((f) => f.path!.toLowerCase().includes(q))
      .sort((a, b) => a.path!.localeCompare(b.path!) || a.id!.localeCompare(b.id!))
      .slice(0, 200);
    return [...matches(own), ...matches(shared)].sort((a, b) => a.path!.localeCompare(b.path!) || a.id!.localeCompare(b.id!));
  }

  /** Every live file reached by the grants `listShared` shows (to this workbench or the caller), once each. */
  private sharedFiles(userId: string, workbenchId: string): File[] {
    const { folders = [], files = [] } = this.listShared(userId, workbenchId);
    const byId = new Map<string, File>(files.map((f) => [f.id!, f]));
    if (folders.length === 0) return [...byId.values()];
    // Only the granted folders' own workbenches are looked at; a file counts when a granted folder is an ancestor.
    const roots = new Set(folders.map((f) => f.id!));
    const sources = new Set(folders.map((f) => f.workbench_id!));
    for (const f of this.files.values()) {
      if (!sources.has(f.workbench_id) || f.deleted || this.inDeletedFolder(f)) continue;
      for (let folder = this.folders.get(f.folder_id); folder; folder = folder.parent_id ? this.folders.get(folder.parent_id) : undefined) {
        if (roots.has(folder.id)) {
          byId.set(f.id, this.toFile(f, true));
          break;
        }
      }
    }
    return [...byId.values()];
  }

  private inDeletedFolder(f: StoredFile): boolean {
    for (let folder = this.folders.get(f.folder_id); folder; folder = folder.parent_id ? this.folders.get(folder.parent_id) : undefined) {
      if (folder.deleted) return true;
    }
    return false;
  }

  /** Chat attachments (file_refs, ticket 18 contract): versions of live files in the session's workbench, else 422. */
  private attachments(workbenchId: string, refs: string[]): Attachment[] {
    return [...new Set(refs)].map((id) => {
      const v = this.versions.get(id);
      const f = v && this.files.get(v.file_id);
      if (!v || !f || f.deleted || f.workbench_id !== workbenchId) throw new ValidationFailed("file_refs must be versions of live files in this workbench", { field: "file_refs" });
      return { version_id: v.id, file_id: f.id, version: v.version, name: f.name, path: this.toFile(f).path!, media_type: v.media_type, size: v.bytes.length, sha256: v.sha256 };
    });
  }

  /** What the scripted agent's read_file returns for an attachment, re-authorised at read time (a removed member can't read). */
  private readAttachment(userId: string, a: Attachment): string {
    const { version } = this.readVersion(userId, a.file_id, a.version_id);
    return version.media_type.startsWith("text/") || version.media_type === "application/json"
      ? version.bytes.toString("utf8").slice(0, 4000)
      : `${version.media_type}, ${version.bytes.length} bytes (binary)`;
  }

  getFile(userId: string, fileId: string): File {
    const f = this.liveFile(fileId);
    return this.toFile(f, this.fileReadAccess(userId, f) === "grant");
  }

  listVersions(userId: string, fileId: string): FileVersion[] {
    this.getFile(userId, fileId);
    return [...this.versions.values()]
      .filter((v) => v.file_id === fileId)
      .sort((a, b) => b.version - a.version)
      .map((v) => this.toFileVersion(v));
  }

  /**
   * Returns raw bytes after authorisation. `versionId` omitted means latest.
   * A soft-deleted file's versions stay readable by version ID to its workbench members (PR-5.5).
   */
  readVersion(userId: string, fileId: string, versionId?: string): { version: StoredVersion; file: StoredFile } {
    const file = this.files.get(fileId);
    if (!file) throw new NotFound();
    if (file.deleted) {
      if (!versionId || !this.roleOf(userId, file.workbench_id)) throw new NotFound();
    } else {
      this.fileReadAccess(userId, file);
    }
    const version = versionId
      ? this.versions.get(versionId)
      : [...this.versions.values()].find((v) => v.file_id === fileId && v.version === file.latest_version);
    if (!version || version.file_id !== fileId) throw new NotFound();
    return { version, file };
  }

  // ---------------------------------------------------------------- preview tokens (ADR-017)
  createPreviewToken(userId: string, fileId: string, versionId: string): { token: string; expires_at: string } {
    const { version } = this.readVersion(userId, fileId, versionId);
    if (!CONTENT_ORIGIN_PREVIEW_TYPES.has(version.media_type)) throw new ValidationFailed("unsupported_media_type");
    const token = randomBytes(32).toString("base64url");
    const expires = Date.now() + PREVIEW_TOKEN_TTL_MS;
    this.previewTokens.set(token, { user_id: userId, version_id: version.id, expires_at: expires });
    return { token, expires_at: new Date(expires).toISOString() };
  }

  /** Single-use download link bound to (user, version), like the real API (ticket 17). */
  createDownloadToken(userId: string, fileId: string, versionId: string): { token: string; expires_at: string } {
    const { version } = this.readVersion(userId, fileId, versionId);
    const token = randomBytes(32).toString("base64url");
    const expires = Date.now() + PREVIEW_TOKEN_TTL_MS;
    this.downloadTokens.set(token, { user_id: userId, version_id: version.id, expires_at: expires });
    return { token, expires_at: new Date(expires).toISOString() };
  }

  /** Consumes the token first (single use), then re-authorises its user. */
  redeemDownloadToken(token: string): { version: StoredVersion; name: string } {
    const t = this.downloadTokens.get(token);
    this.downloadTokens.delete(token);
    if (!t || t.expires_at < Date.now()) throw new NotFound();
    const version = this.versions.get(t.version_id);
    if (!version) throw new NotFound();
    const { file } = this.readVersion(t.user_id, version.file_id, version.id);
    return { version, name: file.name };
  }

  /** Content-origin redemption: re-authorises the token's user on every fetch (security-boundaries I-6). */
  redeemPreviewToken(token: string): StoredVersion {
    const t = this.previewTokens.get(token);
    if (!t || t.expires_at < Date.now()) throw new NotFound();
    const version = this.versions.get(t.version_id);
    if (!version) throw new NotFound();
    this.readVersion(t.user_id, version.file_id, version.id); // throws if access was lost
    return version;
  }

  // ---------------------------------------------------------------- mapping
  private toFolder(f: StoredFolder): Folder {
    return { id: f.id, workbench_id: f.workbench_id, parent_id: f.parent_id, name: f.name, path: this.folderPath(f.id) };
  }

  private toFile(f: StoredFile, shared = false): File {
    const latest = [...this.versions.values()].find((v) => v.file_id === f.id && v.version === f.latest_version);
    const folderPath = this.folderPath(f.folder_id);
    return {
      id: f.id,
      workbench_id: f.workbench_id,
      folder_id: f.folder_id,
      name: f.name,
      path: (folderPath === "/" ? "" : folderPath) + "/" + f.name,
      latest_version: f.latest_version,
      media_type: latest?.media_type ?? "application/octet-stream",
      shared,
      deleted: f.deleted,
    };
  }

  private toFileVersion(v: StoredVersion): FileVersion {
    return {
      id: v.id,
      file_id: v.file_id,
      version: v.version,
      size: v.bytes.length,
      media_type: v.media_type,
      sha256: v.sha256,
      created_at: v.created_at,
      provenance: { kind: v.provenance.kind, ref: v.provenance.ref, user_id: v.created_by },
    };
  }
}
