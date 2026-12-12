import type { PlatformComponents } from "@arp/shared-types";
import type { LibraryConfig } from "./library";
type ConfigSchemas = PlatformComponents["schemas"];
import type { AgentRun, AgentRunCancellation, ApiError, Job, ContentUrl, File, FileVersion, Folder, FolderListing, ResourceGrant, Session, TranscriptEntry, TrashListing, User, Workbench, WorkbenchPage } from "@arp/shared-types";

/** Typed client for the platform API. Types are generated from platform-api.openapi.yaml (AR-11.5). */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly error: ApiError,
  ) {
    super(error.message);
  }
}

export class InvalidTextEncodingError extends Error {
  constructor() {
    super("This file isn't valid UTF-8. Download it to open it.");
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // FormData bodies set their own multipart boundary; other bodies are JSON. Bodyless requests (cancel, delete)
  // send no content type: the real API rejects an empty body declared as JSON.
  const jsonHeaders: Record<string, string> = init?.body == null || init.body instanceof FormData ? {} : { "content-type": "application/json" };
  const res = await fetch(path, { ...init, headers: { ...jsonHeaders, ...init?.headers } });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(res.status, body ?? { code: "internal", message: `HTTP ${res.status}`, request_id: "" });
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  library: (id: string) => request<ConfigSchemas["LibraryItemPage"]>(`/api/v1/workbenches/${id}/library/items`),
  createLibraryItem: (id: string, input: ConfigSchemas["LibraryItemInput"]) => request<ConfigSchemas["LibraryItemVersion"]>(`/api/v1/workbenches/${id}/library/items`, { method: "POST", body: JSON.stringify(input) }),
  versionLibraryItem: (id: string, input: ConfigSchemas["LibraryItemInput"]) => request<ConfigSchemas["LibraryItemVersion"]>(`/api/v1/library/items/${id}/versions`, { method: "POST", body: JSON.stringify(input) }),
  forkLibraryItem: (workbenchId: string, id: string, version: string) => request<ConfigSchemas["LibraryItemVersion"]>(`/api/v1/workbenches/${workbenchId}/library/items/${id}/fork`, { method: "POST", body: JSON.stringify({ version }) }),
  applyBundle: (workbenchId: string, id: string, version: string, draft: ConfigSchemas["AgentConfigSnapshotInput"]) => request<ConfigSchemas["BundleDraft"]>(`/api/v1/workbenches/${workbenchId}/library/items/${id}/apply`, { method: "POST", body: JSON.stringify({ version, draft }) }),
  bundleUpdates: (id: string) => request<ConfigSchemas["BundleUpdates"]>(`/api/v1/workbenches/${id}/agent-config/bundle-updates`),
  agentConfig: (id: string) => request<LibraryConfig>(`/api/v1/workbenches/${id}/agent-config`),
  agentConfigHistory: (id: string) => request<ConfigSchemas["AgentConfigVersion"][]>(`/api/v1/workbenches/${id}/agent-config/versions`),
  models: () => request<ConfigSchemas["CatalogModel"][]>("/api/v1/catalog/models"),
  tools: () => request<ConfigSchemas["ToolDefinition"][]>("/api/v1/catalog/tools"),
  skills: () => request<ConfigSchemas["Skill"][]>("/api/v1/catalog/skills"),
  saveAgentConfig: (id: string, version: number, input: ConfigSchemas["AgentConfigSnapshotInput"]) => request<LibraryConfig>(`/api/v1/workbenches/${id}/agent-config`, { method: "PUT", headers: { "if-match": `"${version}"` }, body: JSON.stringify(input) }),
  me: () => request<User>("/api/v1/me"),
  listWorkbenches: () => request<WorkbenchPage>("/api/v1/workbenches"),
  getWorkbench: (id: string) => request<Workbench>(`/api/v1/workbenches/${encodeURIComponent(id)}`),
  createWorkbench: (name: string) => request<Workbench>("/api/v1/workbenches", { method: "POST", body: JSON.stringify({ name }) }),
  deleteWorkbench: (id: string) => request<void>(`/api/v1/workbenches/${encodeURIComponent(id)}`, { method: "DELETE" }),
  renameWorkbench: (id: string, name: string) =>
    request<Workbench>(`/api/v1/workbenches/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),

  /** One folder's entries; the root when `folderId` is omitted. */
  listFolder: (workbenchId: string, folderId?: string) =>
    request<FolderListing>(
      `/api/v1/workbenches/${encodeURIComponent(workbenchId)}/files` + (folderId ? `?folder_id=${encodeURIComponent(folderId)}` : ""),
    ),
  createFolder: (workbenchId: string, parentId: string | undefined, name: string) =>
    request<Folder>("/api/v1/folders", {
      method: "POST",
      body: JSON.stringify({ workbench_id: workbenchId, parent_id: parentId, name }),
    }),
  /** Metadata-only move: same file ID, no new version (PR-5.3). */
  moveFile: (fileId: string, folderId: string) =>
    request<File>(`/api/v1/files/${encodeURIComponent(fileId)}`, { method: "PATCH", body: JSON.stringify({ folder_id: folderId }) }),
  moveFolder: (folderId: string, parentId: string) =>
    request<Folder>(`/api/v1/folders/${encodeURIComponent(folderId)}`, { method: "PATCH", body: JSON.stringify({ parent_id: parentId }) }),
  renameFile: (fileId: string, name: string) =>
    request<File>(`/api/v1/files/${encodeURIComponent(fileId)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  renameFolder: (folderId: string, name: string) =>
    request<Folder>(`/api/v1/folders/${encodeURIComponent(folderId)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  /** Moves to the Trash (PR-5.5; HC-06): restorable until the entry's `purge_at`. */
  deleteFile: (fileId: string) => request<void>(`/api/v1/files/${encodeURIComponent(fileId)}`, { method: "DELETE" }),
  deleteFolder: (folderId: string) => request<void>(`/api/v1/folders/${encodeURIComponent(folderId)}`, { method: "DELETE" }),
  /** The workbench's Trash entries, newest first (HC-06). */
  listTrash: (workbenchId: string, cursor?: string) =>
    request<TrashListing>(`/api/v1/workbenches/${encodeURIComponent(workbenchId)}/trash?limit=100` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "")),
  /** Restores a Trash entry (same IDs and versions); `name` after a `conflict` (its `details.suggested_name`). */
  restoreDeleted: (kind: "file" | "folder", id: string, name?: string) =>
    request<File | Folder>(`/api/v1/${kind === "file" ? "files" : "folders"}/${encodeURIComponent(id)}/restore`, { method: "POST", body: JSON.stringify(name === undefined ? {} : { name }) }),
  copyFile: (fileId: string, destinationWorkbenchId: string, path: string) =>
    request<FileVersion>(`/api/v1/files/${encodeURIComponent(fileId)}/copy`, {
      method: "POST",
      body: JSON.stringify({ destination_workbench_id: destinationWorkbenchId, path }),
    }),
  getFile: (fileId: string) => request<File>(`/api/v1/files/${encodeURIComponent(fileId)}`),
  /**
   * Files of one workbench whose path contains `query` (1–200 characters), ordered by path; at most 200. With
   * `includeShared`, resources shared with the workbench too (marked `shared`, read-only).
   */
  searchFiles: (workbenchId: string, query: string, includeShared = false) =>
    request<File[]>(
      `/api/v1/workbenches/${encodeURIComponent(workbenchId)}/search?q=${encodeURIComponent(query)}${includeShared ? "&include_shared=true" : ""}`,
    ),
  listVersions: (fileId: string) => request<FileVersion[]>(`/api/v1/files/${encodeURIComponent(fileId)}/versions`),
  restoreVersion: (fileId: string, versionId: string) =>
    request<FileVersion>(`/api/v1/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(versionId)}/restore`, { method: "POST" }),
  /** Read-only resources granted to this workbench or the caller (PR-5.9). */
  listShared: (workbenchId: string) => request<FolderListing>(`/api/v1/workbenches/${encodeURIComponent(workbenchId)}/shared`),
  /** The grants that cover a shared file or folder now and reach the caller from this workbench, with their `source` (ticket 49). */
  listGrantSources: (workbenchId: string, itemId: string) =>
    request<ResourceGrant[]>(`/api/v1/resource-grants?reaching_workbench_id=${encodeURIComponent(workbenchId)}&covering=${encodeURIComponent(itemId)}`),
  /** Lists a folder of another workbench reached through a folder grant. */
  listSharedFolder: (ownerWorkbenchId: string, folderId: string) =>
    request<FolderListing>(`/api/v1/workbenches/${encodeURIComponent(ownerWorkbenchId)}/files?folder_id=${encodeURIComponent(folderId)}`),
  /** Short-lived content-origin URL for an isolated preview (ADR-017). `unsupported_media_type` for other types. */
  createPreviewToken: (fileId: string, versionId: string) =>
    request<ContentUrl>(`/api/v1/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(versionId)}/preview-token`, { method: "POST" }),
  /** Reads a version's bytes as text (the API serves them as an attachment; fetch still reads the body). */
  readVersionText: async (fileId: string, versionId: string) => {
    const res = await fetch(`/api/v1/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(versionId)}/content`);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as ApiError | null;
      throw new ApiRequestError(res.status, body ?? { code: "internal", message: `HTTP ${res.status}`, request_id: "" });
    }
    const bytes = await res.arrayBuffer();
    try {
      return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes);
    } catch {
      throw new InvalidTextEncodingError();
    }
  },
  /**
   * Saves a new version; `baseVersion` goes in If-Match, so a stale base fails with `version_conflict` (PR-4.4).
   * With `idempotencyKey`, a retry of the same save returns the version first saved instead of adding one (ticket 38).
   */
  saveContent: (fileId: string, baseVersion: number, body: string | Blob, idempotencyKey?: string) =>
    request<FileVersion>(`/api/v1/files/${encodeURIComponent(fileId)}/content`, {
      method: "PUT",
      body,
      headers: { "content-type": "application/octet-stream", "if-match": String(baseVersion), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
    }),
  // ---------------------------------------------------------------- chat (PR-3.x)
  listSessions: (workbenchId: string) => request<Session[]>(`/api/v1/workbenches/${encodeURIComponent(workbenchId)}/sessions`),
  createSession: (workbenchId: string) =>
    request<Session>("/api/v1/sessions", { method: "POST", body: JSON.stringify({ workbench_id: workbenchId }) }),
  renameSession: (sessionId: string, title: string) =>
    request<Session>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "PATCH", body: JSON.stringify({ title }) }),
  /** Soft delete: the transcript and runs stay for lineage; refused with `run_active` during a run. */
  deleteSession: (sessionId: string) => request<void>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  getSession: (sessionId: string) => request<Session>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`),
  /** The whole persisted transcript, following `next_cursor` page by page (200 entries per request). */
  transcript: async (sessionId: string) => {
    const items: TranscriptEntry[] = [];
    let cursor: string | null | undefined;
    do {
      const page: { items?: TranscriptEntry[]; next_cursor?: string | null } = await request(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/transcript?limit=200` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""),
      );
      items.push(...(page.items ?? []));
      cursor = page.next_cursor;
    } while (cursor);
    return { items, next_cursor: null };
  },
  /**
   * Starts an agent run; `run_active` or `context_exceeded` when admission fails. `fileRefs` are committed version IDs
   * (at most 20), stored as `message.attachments`; a version that isn't a live file of the session's workbench is 422.
   */
  sendMessage: (sessionId: string, text: string, fileRefs: readonly string[] = []) =>
    request<AgentRun>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify(fileRefs.length ? { text, file_refs: fileRefs.map((version_id) => ({ version_id })) } : { text }),
    }),
  getRun: (runId: string) => request<AgentRun>(`/api/v1/agent-runs/${encodeURIComponent(runId)}`),
  /** D-06 (ticket 22): without `cancelSimulations` the run's active simulations keep running (the server default). */
  cancelRun: (runId: string, cancelSimulations?: boolean) =>
    request<AgentRunCancellation>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/cancel`, cancelSimulations === undefined ? { method: "POST" } : { method: "POST", body: JSON.stringify({ cancel_simulations: cancelSimulations }) }),
  /** The jobs one of the caller's runs started (its simulations), newest first. */
  runJobs: (workbenchId: string, runId: string, cursor?: string) =>
    request<Job[]>(`/api/v1/workbenches/${encodeURIComponent(workbenchId)}/jobs?agent_run_id=${encodeURIComponent(runId)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`),
  workbenchEventsUrl: (workbenchId: string) => `/api/v1/workbenches/${encodeURIComponent(workbenchId)}/events`,
  runEventsUrl: (runId: string) => `/api/v1/agent-runs/${encodeURIComponent(runId)}/events`,
  /**
   * Creates the file at `path`, or a new version when it exists. The server assigns the media type (ADR-017).
   * `expectedVersion` makes it conditional: 0 creates only (409 `version_conflict` when the path holds a file).
   * With `idempotencyKey`, a retry of the same upload returns the version first committed instead of adding one (ticket 38).
   */
  uploadFile: (workbenchId: string, path: string, file: Blob, expectedVersion?: number, idempotencyKey?: string) => {
    const form = new FormData();
    form.set("path", path);
    if (expectedVersion !== undefined) form.set("expected_version", String(expectedVersion));
    form.set("file", file);
    return request<FileVersion>(`/api/v1/workbenches/${encodeURIComponent(workbenchId)}/files`, { method: "POST", body: form, headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : undefined });
  },
};
