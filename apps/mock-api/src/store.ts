import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { File, FileVersion, Folder, FolderListing, Role, User, Workbench } from "@arp/shared-types";

/**
 * In-memory domain state for the Phase 1 mock API.
 * It mirrors the platform's authorisation rules closely enough that the UI is built
 * against the real behaviour: non-members get `not_found`, never `forbidden` (AR-11.3).
 * Synthetic data only.
 */

export class NotFound extends Error {}
export class Forbidden extends Error {}
export class ValidationFailed extends Error {}
/** 409. `version_conflict` for stale `expected_version`, `conflict` for name clashes (PR-5.6). */
export class Conflict extends Error {
  constructor(
    readonly code: "conflict" | "version_conflict",
    message: string,
  ) {
    super(message);
  }
}

/** Contract `Name` schema: 1..255 characters, no slash, backslash or NUL. */
export function validateName(name: string): string {
  if (name.length < 1 || name.length > 255) throw new ValidationFailed("name must be 1..255 characters");
  if (/[/\\\x00]/.test(name)) throw new ValidationFailed("name must not contain a slash, backslash or NUL");
  if (name === "." || name === "..") throw new ValidationFailed("name must not be . or ..");
  return name;
}

interface StoredUser { id: string; display_name: string; is_platform_admin: boolean }
interface StoredWorkbench { id: string; name: string; settings: Record<string, unknown>; created_at: string }
interface StoredFolder { id: string; workbench_id: string; parent_id: string | null; name: string }
interface StoredFile { id: string; workbench_id: string; folder_id: string; name: string; latest_version: number; deleted: boolean }
interface StoredVersion {
  id: string;
  file_id: string;
  version: number;
  bytes: Buffer;
  media_type: string;
  sha256: string;
  created_at: string;
  created_by: string;
}
interface PreviewToken { user_id: string; version_id: string; expires_at: number }

/** Media types that a browser could render actively. Never served inline from the API origin (ADR-017). */
export const ACTIVE_MEDIA_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
]);

/** Types previewed only through the content origin (PR-4.1, ADR-017). */
export const CONTENT_ORIGIN_PREVIEW_TYPES = new Set(["text/html", "image/svg+xml", "image/png", "image/jpeg"]);

const PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;

const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  pdf: "application/pdf",
};

/** Server-assigned media type: extension plus magic-byte check, never the client's claim (security-boundaries §5.4). */
export function sniffMediaType(name: string, bytes: Buffer): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const claimed = EXTENSION_MEDIA_TYPES[ext] ?? "application/octet-stream";
  const isPng = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpeg = bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  const isPdf = bytes.subarray(0, 5).toString("latin1") === "%PDF-";
  if (claimed === "image/png" && !isPng) return "application/octet-stream";
  if (claimed === "image/jpeg" && !isJpeg) return "application/octet-stream";
  if (claimed === "application/pdf" && !isPdf) return "application/octet-stream";
  return claimed;
}

export class Store {
  private users = new Map<string, StoredUser>();
  private workbenches = new Map<string, StoredWorkbench>();
  private members = new Map<string, Map<string, Role>>(); // workbench -> user -> role
  private folders = new Map<string, StoredFolder>();
  private files = new Map<string, StoredFile>();
  private versions = new Map<string, StoredVersion>();
  private previewTokens = new Map<string, PreviewToken>();

  // ---------------------------------------------------------------- users
  addUser(display_name: string, is_platform_admin = false): string {
    const id = randomUUID();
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
    return this.members.get(workbenchId)?.get(userId);
  }

  private requireRole(userId: string, workbenchId: string, allowed: readonly Role[]): Role {
    const role = this.roleOf(userId, workbenchId);
    if (!role) throw new NotFound(); // non-members never learn the workbench exists
    if (!allowed.includes(role)) throw new Forbidden();
    return role;
  }

  // ---------------------------------------------------------------- workbenches
  createWorkbench(userId: string, name: string): Workbench {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) throw new ValidationFailed("name must be 1..120 characters");
    const id = randomUUID();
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

  addMember(workbenchId: string, userId: string, role: Role): void {
    this.members.get(workbenchId)!.set(userId, role);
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
    this.folders.set(id, { id, workbench_id: workbenchId, parent_id: parentId, name });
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
    return [...this.folders.values()].find((f) => f.parent_id === parentId && f.name === name);
  }

  private childFile(folderId: string, name: string): StoredFile | undefined {
    return [...this.files.values()].find((f) => f.folder_id === folderId && f.name === name && !f.deleted);
  }

  /** createFolder: owner or editor; names are unique among non-deleted siblings, files included (PR-5.6). */
  createFolder(userId: string, workbenchId: string, parentId: string | undefined, name: string): Folder {
    this.requireRole(userId, workbenchId, ["owner", "editor"]);
    const parent = parentId ?? this.rootFolderId(workbenchId);
    const parentFolder = this.folders.get(parent);
    if (!parentFolder || parentFolder.workbench_id !== workbenchId) throw new NotFound();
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
  writeFile(userId: string, workbenchId: string, path: string, bytes: Buffer, expectedVersion?: number): FileVersion {
    this.requireRole(userId, workbenchId, ["owner", "editor"]);
    if (!path.startsWith("/") || path.length > 4096) throw new ValidationFailed("path must start with / (max 4096 characters)");
    const segments = path.split("/").filter(Boolean);
    segments.forEach(validateName);
    const name = segments.pop();
    if (!name) throw new ValidationFailed("path must name a file");
    const folderId = this.ensureFolderPath(workbenchId, segments.join("/"));
    if (this.childFolder(folderId, name)) throw new Conflict("conflict", `a folder named ${name} already exists here`);
    let file = [...this.files.values()].find((f) => f.folder_id === folderId && f.name === name && !f.deleted);
    if (expectedVersion !== undefined && (file?.latest_version ?? 0) !== expectedVersion) {
      throw new Conflict("version_conflict", `expected version ${expectedVersion}, latest is ${file?.latest_version ?? 0}`);
    }
    if (!file) {
      file = { id: randomUUID(), workbench_id: workbenchId, folder_id: folderId, name, latest_version: 0, deleted: false };
      this.files.set(file.id, file);
    }
    file.latest_version += 1;
    const v: StoredVersion = {
      id: randomUUID(),
      file_id: file.id,
      version: file.latest_version,
      bytes,
      media_type: sniffMediaType(name, bytes),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      created_at: new Date().toISOString(),
      created_by: userId,
    };
    this.versions.set(v.id, v);
    return this.toFileVersion(v);
  }

  /** Folder in `workbenchId`, or not_found (folders of other workbenches are invisible). */
  private folderIn(workbenchId: string, folderId: string): StoredFolder {
    const f = this.folders.get(folderId);
    if (!f || f.workbench_id !== workbenchId) throw new NotFound();
    return f;
  }

  /** renameOrMoveFile: metadata only, same file ID, no new version (PR-5.3); unique among siblings (PR-5.6). */
  updateFile(userId: string, fileId: string, patch: { name?: string; folder_id?: string }): File {
    const f = this.files.get(fileId);
    if (!f || f.deleted) throw new NotFound();
    this.requireRole(userId, f.workbench_id, ["owner", "editor"]);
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
    if (!f) throw new NotFound();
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

  listFolder(userId: string, workbenchId: string, folderId?: string): FolderListing {
    this.requireRole(userId, workbenchId, ["owner", "editor", "viewer"]);
    const parent = folderId ?? this.rootFolderId(workbenchId);
    const parentFolder = this.folders.get(parent);
    if (!parentFolder || parentFolder.workbench_id !== workbenchId) throw new NotFound();
    const folders: Folder[] = [...this.folders.values()]
      .filter((f) => f.parent_id === parent)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => this.toFolder(f));
    const files: File[] = [...this.files.values()]
      .filter((f) => f.folder_id === parent && !f.deleted)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => this.toFile(f));
    return { folders, files, next_cursor: null };
  }

  getFile(userId: string, fileId: string): File {
    const f = this.files.get(fileId);
    if (!f || f.deleted) throw new NotFound();
    this.requireRole(userId, f.workbench_id, ["owner", "editor", "viewer"]);
    return this.toFile(f);
  }

  listVersions(userId: string, fileId: string): FileVersion[] {
    this.getFile(userId, fileId);
    return [...this.versions.values()]
      .filter((v) => v.file_id === fileId)
      .sort((a, b) => b.version - a.version)
      .map((v) => this.toFileVersion(v));
  }

  /** Returns raw bytes after authorisation. `versionId` omitted means latest. */
  readVersion(userId: string, fileId: string, versionId?: string): { version: StoredVersion; file: StoredFile } {
    this.getFile(userId, fileId);
    const file = this.files.get(fileId)!;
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

  private toFile(f: StoredFile): File {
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
      shared: false,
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
      provenance: { kind: "user", ref: null, user_id: v.created_by },
    };
  }
}
