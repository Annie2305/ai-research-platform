import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PlatformComponents, ApiError, ErrorCode } from "@arp/shared-types";
import { Conflict, Forbidden, NotFound, Store, ValidationFailed } from "./store.ts";
import { IdempotencyInProgress, IdempotencyKeyReused, MockIdempotency, type MockOperation } from "./idempotency.ts";

export interface MockConfig {
  /** Origin of the web app, allowed to frame content-origin previews. */
  appOrigin: string;
  /** Public origin of the content listener; preview URLs point here. */
  contentOrigin: string;
  /** User assumed when no `x-mock-user` header is sent (mock stand-in for the session cookie). */
  defaultUserId: string;
}

type Params = Record<string, string>;
type Handler = (ctx: { req: IncomingMessage; res: ServerResponse; params: Params; url: URL; userId: string; requestId: string }) => Promise<void> | void;

class Router {
  private routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];
  on(method: string, path: string, handler: Handler) {
    const keys: string[] = [];
    const pattern = new RegExp("^" + path.replace(/\{(\w+)\}/g, (_, k: string) => (keys.push(k), "([^/]+)")) + "$");
    this.routes.push({ method, pattern, keys, handler });
  }
  match(method: string, pathname: string): { handler: Handler; params: Params } | undefined {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(pathname);
      if (m) {
        try {
          return { handler: r.handler, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)])) };
        } catch (e) {
          if (e instanceof URIError) return undefined;
          throw e;
        }
      }
    }
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** A JSON body already serialised (an idempotent result, replayed as the exact text first sent). */
function sendText(res: ServerResponse, result: { status: number; text: string }) {
  res.writeHead(result.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(result.text);
}

/** An idempotent operation whose request is read by `read` (once, by whichever of run/fields is called). */
function operation<T>(
  name: string, status: number, read: () => Promise<T>, fieldsOf: (input: T) => Record<string, unknown>,
  /** What the request acts on, stored with its result (from the request, or from the created resource). */
  targetOf: (input: T, body: unknown) => Record<string, unknown>,
  authorize: (target: Record<string, unknown>) => void, effect: (input: T) => unknown,
): MockOperation {
  let once: Promise<T> | undefined;
  const input = () => (once ??= read()); // the body can be read only once
  return {
    operation: name,
    status,
    authorize,
    run: async () => {
      const value = await input();
      const body = effect(value);
      return { body, fields: fieldsOf(value), target: targetOf(value, body) };
    },
    fields: async () => fieldsOf(await input()),
  };
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function sendError(res: ServerResponse, status: number, code: ErrorCode, message: string, requestId: string, details?: Record<string, unknown>) {
  const body: ApiError = { code, message, request_id: requestId, ...(details ? { details } : {}) };
  sendJson(res, status, body);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ValidationFailed("body must be JSON");
  }
}

/** Upload size cap for the mock (contract: 413 `payload_too_large`). */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Parses a multipart/form-data body with the platform's own Fetch implementation (no extra dependency). */
async function readMultipart(req: IncomingMessage): Promise<FormData> {
  const type = req.headers["content-type"] ?? "";
  if (!type.startsWith("multipart/form-data")) throw new ValidationFailed("body must be multipart/form-data");
  const length = Number(req.headers["content-length"] ?? 0);
  if (length > MAX_UPLOAD_BYTES) throw new PayloadTooLarge();
  try {
    return await new Request("http://mock.local/", {
      method: "POST",
      headers: { "content-type": type },
      body: Readable.toWeb(req) as ReadableStream,
      duplex: "half",
    } as RequestInit).formData();
  } catch {
    throw new ValidationFailed("malformed multipart body");
  }
}

class PayloadTooLarge extends Error {}

async function readBytes(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > MAX_UPLOAD_BYTES) throw new PayloadTooLarge();
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new ValidationFailed(`${key} must be a string`);
  return v;
}

export { sendFileBytesAsAttachment, contentOriginHeaders } from "@arp/shared-types/file-serving";
import { sendFileBytesAsAttachment, contentOriginHeaders, parseByteRange } from "@arp/shared-types/file-serving";

function wrap(router: Router, store: Store, config: MockConfig) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const requestId = (req.headers["x-request-id"] as string | undefined) ?? randomUUID();
    res.setHeader("x-request-id", requestId);
    const url = new URL(req.url ?? "/", "http://mock.local");
    const found = router.match(req.method ?? "GET", url.pathname);
    if (!found) return sendError(res, 404, "not_found", "No such route", requestId);
    const userId = (req.headers["x-mock-user"] as string | undefined) ?? config.defaultUserId;
    try {
      await found.handler({ req, res, params: found.params, url, userId, requestId });
    } catch (e) {
      if (e instanceof NotFound) return sendError(res, 404, "not_found", "Not found", requestId);
      if (e instanceof Forbidden) return sendError(res, 403, "forbidden", "Not allowed", requestId);
      if (res.headersSent) return void res.end();
      if (e instanceof Conflict) return sendError(res, 409, e.code, e.message, requestId, e.details);
      if (e instanceof IdempotencyInProgress) return sendJson(res, 409, { code: "idempotency_request_in_progress", message: e.message, request_id: requestId, retryable: true });
      if (e instanceof IdempotencyKeyReused) return sendError(res, 422, "idempotency_key_reused", e.message, requestId, { fields: e.fields });
      if (e instanceof PayloadTooLarge) return sendError(res, 413, "payload_too_large", "File is too large", requestId);
      if (e instanceof ValidationFailed) {
        if (e.message === "unsupported_media_type") return sendError(res, 415, "unsupported_media_type", "Preview not supported for this type", requestId);
        return sendError(res, 422, "validation_failed", e.message, requestId, e.details);
      }
      console.error(e);
      return sendError(res, 500, "internal", "Internal error", requestId);
    }
  };
}

export function createApiServer(store: Store, config: MockConfig): Server {
  const r = new Router();
  const idempotency = new MockIdempotency();

  type ConfigInput = PlatformComponents["schemas"]["AgentConfigSnapshotInput"];
  type ConfigVersion = PlatformComponents["schemas"]["AgentConfigVersion"];
  const modelId = "01900000-0000-7000-8000-000000000040";
  const models = [{ id: modelId, provider_id: "development", model_id: "scripted", revision: 1, status: "approved", max_tokens: 4096 }];
  const tools = [
    { tool_id: "mock_tool", version: "1", description: "Development tool", status: "approved" },
    // Like the real catalogue's file tool: the scripted agent reads a message's attachment only when this is enabled.
    { tool_id: "read_file", version: "1.0.0", description: "Read a file version in this workbench.", status: "approved" },
  ];
  const versions = new Map<string, ConfigVersion[]>();
  const history = (workbenchId: string) => {
    let list = versions.get(workbenchId);
    if (!list) {
      list = [{ id: randomUUID(), workbench_id: workbenchId, version: 1, created_at: new Date().toISOString(), snapshot: { model: { catalog_entry_id: modelId }, parameters: {}, tools: [], skills: [], limits: {} } }];
      versions.set(workbenchId, list);
    }
    return list;
  };
  // The scripted agent sees the workbench's current snapshot tools (read_file enables attachment reads).
  store.chat.enabledTools = (workbenchId) => ((history(workbenchId)[0]!.snapshot as { tools?: { tool_id: string }[] } | undefined)?.tools ?? []).map((t) => t.tool_id);
  r.on("GET", "/api/v1/catalog/models", ({ res }) => sendJson(res, 200, models));
  r.on("GET", "/api/v1/catalog/tools", ({ res }) => sendJson(res, 200, tools));
  r.on("GET", "/api/v1/catalog/skills", ({ res }) => sendJson(res, 200, []));
  r.on("GET", "/api/v1/workbenches/{workbenchId}/agent-config", ({ res, params, userId }) => {
    store.getWorkbench(userId, params.workbenchId!);
    const current = history(params.workbenchId!)[0]!;
    res.setHeader("etag", `"${current.version}"`); sendJson(res, 200, current);
  });
  r.on("GET", "/api/v1/workbenches/{workbenchId}/agent-config/versions", ({ res, params, userId }) => {
    store.getWorkbench(userId, params.workbenchId!); sendJson(res, 200, history(params.workbenchId!));
  });
  r.on("GET", "/api/v1/agent-config-versions/{versionId}", ({ res, params, userId }) => {
    const version = [...versions.values()].flat().find(v => v.id === params.versionId);
    if (!version) throw new NotFound();
    store.getWorkbench(userId, version.workbench_id!); sendJson(res, 200, version);
  });
  r.on("PUT", "/api/v1/workbenches/{workbenchId}/agent-config", async ({ req, res, params, userId, requestId }) => {
    if (store.getWorkbench(userId, params.workbenchId!).my_role !== "owner") throw new Forbidden();
    const body = await readJson(req) as ConfigInput;
    const list = history(params.workbenchId!);
    if (req.headers["if-match"] !== `"${list[0]!.version}"`) throw new Conflict("version_conflict", "Settings changed. Reload before saving.");
    const problems: string[] = [];
    if (body.model?.catalog_entry_id !== modelId) problems.push("model: choose an approved model");
    if (!body.parameters || typeof body.parameters !== "object") problems.push("parameters: required");
    const max = body.parameters?.max_output_tokens;
    if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 4096)) problems.push("parameters.max_output_tokens must be between 1 and 4096");
    if (!Array.isArray(body.tools) || body.tools.some(t => !tools.some(k => k.tool_id === t.tool_id && k.version === t.version))) problems.push("tools: unknown tool version");
    if (!Array.isArray(body.skills) || body.skills.length) problems.push("skills: unknown skill version");
    if (problems.length) { sendJson(res, 422, { code: "config_invalid", message: "Check the configuration fields", details: { problems }, request_id: requestId }); return; }
    const saved: ConfigVersion = { id: randomUUID(), workbench_id: params.workbenchId!, version: list[0]!.version! + 1, created_at: new Date().toISOString(), created_by: userId, snapshot: { ...body } };
    list.unshift(saved); res.setHeader("etag", `"${saved.version}"`); sendJson(res, 201, saved);
  });

  r.on("GET", "/healthz", ({ res }) => sendJson(res, 200, { status: "ok" }));
  r.on("GET", "/api/v1/me", ({ res, userId }) => sendJson(res, 200, store.me(userId)));

  r.on("GET", "/api/v1/workbenches", ({ res, userId }) =>
    sendJson(res, 200, { items: store.listWorkbenches(userId), next_cursor: null }),
  );
  r.on("POST", "/api/v1/workbenches", async ({ req, res, userId }) => {
    const read = async () => {
      const body = (await readJson(req)) as { name?: unknown };
      if (typeof body.name !== "string") throw new ValidationFailed("name is required");
      return body.name;
    };
    sendText(res, await idempotency.run(req, userId, operation("createWorkbench", 201, read, (name) => ({ name }), (_, body) => ({ workbenchId: (body as { id: string }).id }),
      (t) => void store.getWorkbench(userId, String(t.workbenchId)), (name) => store.createWorkbench(userId, name))));
  });
  r.on("GET", "/api/v1/workbenches/{workbenchId}", ({ res, params, userId }) =>
    sendJson(res, 200, store.getWorkbench(userId, params.workbenchId!)),
  );
  r.on("PATCH", "/api/v1/workbenches/{workbenchId}", async ({ req, res, params, userId }) => {
    const body = (await readJson(req)) as { name?: unknown };
    if (typeof body.name !== "string") throw new ValidationFailed("name is required");
    sendJson(res, 200, store.renameWorkbench(userId, params.workbenchId!, body.name));
  });
  r.on("DELETE", "/api/v1/workbenches/{workbenchId}", ({ res, params, userId }) => {
    store.deleteWorkbench(userId, params.workbenchId!);
    res.writeHead(204).end();
  });

  r.on("GET", "/api/v1/workbenches/{workbenchId}/files", ({ res, params, url, userId }) =>
    sendJson(res, 200, store.listFolder(userId, params.workbenchId!, url.searchParams.get("folder_id") ?? undefined)),
  );
  r.on("POST", "/api/v1/workbenches/{workbenchId}/files", async ({ req, res, params, userId }) => {
    const workbenchId = params.workbenchId!;
    sendText(res, await idempotency.run(req, userId, operation(
      "uploadFile", 201, () => readUpload(req),
      (u) => ({ workbenchId, path: u.path, expected_version: u.expectedVersion, file: sha256(u.bytes) }),
      () => ({ workbenchId }), (t) => store.assertWorkbenchWrite(userId, String(t.workbenchId)),
      (u) => store.writeFile(userId, workbenchId, u.path, u.bytes, u.expectedVersion),
    )));
  });
  /** An upload's fields and bytes. */
  async function readUpload(req: IncomingMessage) {
    const form = await readMultipart(req);
    // Like the real API's streamed parser: only path, file and expected_version, each at most once.
    for (const name of new Set(form.keys())) {
      if (!["path", "file", "expected_version"].includes(name) || form.getAll(name).length > 1) throw new ValidationFailed("Invalid upload fields");
    }
    const path = form.get("path");
    const file = form.get("file");
    const expected = form.get("expected_version");
    if (typeof path !== "string") throw new ValidationFailed("path is required");
    if (!(file instanceof Blob)) throw new ValidationFailed("file is required");
    if (file.size > MAX_UPLOAD_BYTES) throw new PayloadTooLarge();
    let expectedVersion: number | undefined;
    if (expected !== null) {
      expectedVersion = Number(expected);
      // 0 is create-only: the store answers version_conflict when the path already holds a live file.
      if (typeof expected !== "string" || !/^\d+$/.test(expected) || !Number.isSafeInteger(expectedVersion)) {
        throw new ValidationFailed("expected_version must be an integer >= 0");
      }
    }
    // The part's Content-Type is ignored: the server assigns the media type (ADR-017).
    return { path, expectedVersion, bytes: Buffer.from(await file.arrayBuffer()) };
  }
  r.on("GET", "/api/v1/workbenches/{workbenchId}/search", ({ res, params, url, userId }) => {
    const q = url.searchParams.get("q") ?? "";
    if (q.length < 1 || q.length > 200) throw new ValidationFailed("q must be 1..200 characters");
    const shared = url.searchParams.getAll("include_shared");
    const includeShared = shared[0] ?? "false";
    // Like the real API's schema: one boolean, given at most once.
    if (shared.length > 1 || (includeShared !== "true" && includeShared !== "false")) throw new ValidationFailed("include_shared must be given once, as true or false");
    sendJson(res, 200, store.searchFiles(userId, params.workbenchId!, q, includeShared === "true"));
  });
  r.on("POST", "/api/v1/folders", async ({ req, res, userId }) => {
    const body = (await readJson(req)) as { workbench_id?: unknown; parent_id?: unknown; name?: unknown };
    if (typeof body.workbench_id !== "string") throw new ValidationFailed("workbench_id is required");
    if (typeof body.name !== "string") throw new ValidationFailed("name is required");
    if (body.parent_id !== undefined && typeof body.parent_id !== "string") throw new ValidationFailed("parent_id must be a string");
    sendJson(res, 201, store.createFolder(userId, body.workbench_id, body.parent_id, body.name));
  });

  r.on("PATCH", "/api/v1/folders/{folderId}", async ({ req, res, params, userId }) => {
    const body = (await readJson(req)) as { name?: unknown; parent_id?: unknown };
    sendJson(res, 200, store.updateFolder(userId, params.folderId!, { name: optionalString(body, "name"), parent_id: optionalString(body, "parent_id") }));
  });
  r.on("PATCH", "/api/v1/files/{fileId}", async ({ req, res, params, userId }) => {
    const body = (await readJson(req)) as { name?: unknown; folder_id?: unknown };
    sendJson(res, 200, store.updateFile(userId, params.fileId!, { name: optionalString(body, "name"), folder_id: optionalString(body, "folder_id") }));
  });

  r.on("DELETE", "/api/v1/folders/{folderId}", ({ res, params, userId }) => {
    store.deleteFolder(userId, params.folderId!);
    res.writeHead(204).end();
  });
  r.on("DELETE", "/api/v1/files/{fileId}", ({ res, params, userId }) => {
    store.deleteFile(userId, params.fileId!);
    res.writeHead(204).end();
  });
  // Trash (HC-06): listTrash, restoreDeletedFile, restoreDeletedFolder. The body is optional ({} or { name }).
  r.on("GET", "/api/v1/workbenches/{workbenchId}/trash", ({ res, params, url, userId }) => {
    const limit = url.searchParams.get("limit");
    if (limit !== null && !/^[0-9]{1,3}$/.test(limit)) throw new ValidationFailed("limit must be an integer");
    sendJson(res, 200, store.listTrash(userId, params.workbenchId!, url.searchParams.get("cursor") ?? undefined, limit === null ? undefined : Number(limit)));
  });
  const restoreName = async (req: IncomingMessage): Promise<string | undefined> => {
    const body = await readJson(req); // an empty body reads as {}; an explicit `null` is not a TrashRestoreInput
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((k) => k !== "name")) throw new ValidationFailed("The body may only contain name");
    const name = (body as { name?: unknown }).name;
    if (name !== undefined && typeof name !== "string") throw new ValidationFailed("name must be a string");
    return name;
  };
  r.on("POST", "/api/v1/files/{fileId}/restore", async ({ req, res, params, userId }) => {
    sendJson(res, 200, store.restoreDeletedFile(userId, params.fileId!, await restoreName(req)));
  });
  r.on("POST", "/api/v1/folders/{folderId}/restore", async ({ req, res, params, userId }) => {
    sendJson(res, 200, store.restoreDeletedFolder(userId, params.folderId!, await restoreName(req)));
  });
  r.on("POST", "/api/v1/files/{fileId}/copy", async ({ req, res, params, userId }) => {
    const fileId = params.fileId!;
    const read = async () => {
      const body = (await readJson(req)) as { destination_workbench_id?: unknown; path?: unknown; version?: unknown };
      if (typeof body.destination_workbench_id !== "string") throw new ValidationFailed("destination_workbench_id is required");
      if (typeof body.path !== "string") throw new ValidationFailed("path is required");
      if (body.version !== undefined && (!Number.isInteger(body.version) || (body.version as number) < 1)) {
        throw new ValidationFailed("version must be an integer >= 1");
      }
      return { destination_workbench_id: body.destination_workbench_id, path: body.path, version: body.version as number | undefined };
    };
    sendText(res, await idempotency.run(req, userId, operation("copyFile", 201, read, (b) => ({ fileId, ...b }), (b) => ({ fileId, destination_workbench_id: b.destination_workbench_id }),
      (t) => store.assertCopy(userId, String(t.fileId), String(t.destination_workbench_id)),
      (b) => store.copyFile(userId, fileId, b.destination_workbench_id, b.path, b.version))));
  });
  r.on("POST", "/api/v1/files/{fileId}/versions/{versionId}/restore", async ({ req, res, params, userId }) => {
    const { fileId, versionId } = params as { fileId: string; versionId: string };
    sendText(res, await idempotency.run(req, userId, operation("restoreVersion", 201, async () => undefined, () => ({ fileId, versionId }), () => ({ fileId }), (t) => store.assertFileWrite(userId, String(t.fileId)),
      () => store.restoreVersion(userId, fileId, versionId))));
  });
  r.on("PUT", "/api/v1/files/{fileId}/content", async ({ req, res, params, userId, requestId }) => {
    // Like the real route: If-Match exactly `n` or `"n"` (n ≥ 1; no weak tags; its header schema runs first), then raw bytes only.
    const header = req.headers["if-match"];
    if (typeof header !== "string" || !/^(?:[1-9][0-9]*|"[1-9][0-9]*")$/.test(header)) throw new ValidationFailed("If-Match must carry the base version number");
    if (!/^application\/octet-stream\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
      return sendError(res, 415, "unsupported_media_type", "Send application/octet-stream", requestId);
    }
    const base = Number(header.replaceAll('"', ""));
    if (!Number.isSafeInteger(base)) throw new ValidationFailed("Invalid If-Match");
    const fileId = params.fileId!;
    sendText(res, await idempotency.run(req, userId, operation("saveContent", 201, () => readBytes(req),
      (bytes) => ({ fileId, "If-Match": base, body: sha256(bytes) }), () => ({ fileId }), (t) => store.assertFileWrite(userId, String(t.fileId)), (bytes) => store.saveContent(userId, fileId, base, bytes))));
  });
  // ---------------------------------------------------------------- sessions and agent runs (ticket 05)
  r.on("GET", "/api/v1/workbenches/{workbenchId}/sessions", ({ res, params, userId }) =>
    sendJson(res, 200, store.chat.listSessions(userId, params.workbenchId!)),
  );
  r.on("POST", "/api/v1/sessions", async ({ req, res, userId }) => {
    const read = async () => {
      const body = (await readJson(req)) as { workbench_id?: unknown; title?: unknown };
      if (typeof body.workbench_id !== "string") throw new ValidationFailed("workbench_id is required");
      return { workbench_id: body.workbench_id, title: optionalString(body, "title") };
    };
    sendText(res, await idempotency.run(req, userId, operation("createSession", 201, read, (b) => b,
      (b) => ({ workbench_id: b.workbench_id }), (t) => store.chat.assertCanCreate(userId, String(t.workbench_id)), (b) => store.chat.createSession(userId, b.workbench_id, b.title))));
  });
  r.on("GET", "/api/v1/sessions/{sessionId}", ({ res, params, userId }) => sendJson(res, 200, store.chat.getSession(userId, params.sessionId!)));
  r.on("PATCH", "/api/v1/sessions/{sessionId}", async ({ req, res, params, userId }) => {
    const body = (await readJson(req)) as { title?: unknown };
    if (typeof body.title !== "string") throw new ValidationFailed("title is required");
    sendJson(res, 200, store.chat.renameSession(userId, params.sessionId!, body.title));
  });
  r.on("DELETE", "/api/v1/sessions/{sessionId}", ({ res, params, userId }) => {
    store.chat.deleteSession(userId, params.sessionId!);
    res.writeHead(204).end();
  });
  r.on("GET", "/api/v1/sessions/{sessionId}/transcript", ({ res, params, userId }) =>
    sendJson(res, 200, store.chat.transcript(userId, params.sessionId!)),
  );
  r.on("POST", "/api/v1/sessions/{sessionId}/messages", async ({ req, res, params, userId }) => {
    const sessionId = params.sessionId!;
    sendText(res, await idempotency.run(req, userId, operation("sendMessage", 202, () => readMessage(req),
      (m) => ({ sessionId, text: m.text, file_refs: m.fileRefs }), () => ({ sessionId }), (t) => store.chat.assertCanSend(userId, String(t.sessionId)), (m) => store.chat.sendMessage(userId, sessionId, m.text, m.fileRefs))));
  });
  /** A message's text and file_refs, validated like the real API's schema. */
  async function readMessage(req: IncomingMessage) {
    const body = (await readJson(req)) as { text?: unknown; file_refs?: unknown };
    if (typeof body.text !== "string") throw new ValidationFailed("text is required");
    const refs = body.file_refs === undefined ? [] : body.file_refs; // null is refused, as by the real API's schema
    // Shape errors are schema validation in the real API: "Request is invalid" with details.issues (not details.field).
    const invalid = (problem: string) => new ValidationFailed("Request is invalid", { issues: [{ at: "/file_refs", problem }] });
    if (!Array.isArray(refs)) throw invalid("must be array");
    if (refs.length > 20) throw invalid("must NOT have more than 20 items");
    if (refs.some((r) => typeof r !== "object" || r === null || typeof (r as { version_id?: unknown }).version_id !== "string" || Object.keys(r).length !== 1)) {
      throw invalid("must be an object with only a string version_id");
    }
    return { text: body.text, fileRefs: (refs as { version_id: string }[]).map((r) => r.version_id) };
  }
  r.on("GET", "/api/v1/agent-runs/{runId}", ({ res, params, userId }) => sendJson(res, 200, store.chat.getRun(userId, params.runId!)));
  // D-06 (ticket 22): `cancel_simulations` (default false) also stops the run's active simulations through the job cancel path.
  r.on("POST", "/api/v1/agent-runs/{runId}/cancel", async ({ req, res, params, userId }) => {
    const body = (await readJson(req)) as Record<string, unknown>;
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((k) => k !== "cancel_simulations") || (body.cancel_simulations !== undefined && typeof body.cancel_simulations !== "boolean")) {
      throw new ValidationFailed("Request is invalid", { issues: [{ at: "/body", problem: "only a boolean cancel_simulations is allowed" }] });
    }
    const run = store.chat.cancel(userId, params.runId!);
    sendJson(res, 202, { ...run, simulations: store.simulations.forRunCancel(userId, params.runId!, body.cancel_simulations === true) });
  });

  // ---------------------------------------------------------------- simulations and jobs (ticket 22)
  r.on("POST", "/api/v1/simulations", async ({ req, res, userId }) => {
    const agentRun = req.headers["x-mock-agent-run"] as string | undefined;
    type Submit = { workbench_id: string; inputs: { version_id: string; name: string }[]; parameters: Record<string, unknown>; output_folder?: string; label?: string };
    const read = async (): Promise<Submit> => {
      const b = (await readJson(req)) as Record<string, unknown>;
      if (typeof b.workbench_id !== "string") throw new ValidationFailed("workbench_id is required");
      if (!Array.isArray(b.inputs) || b.inputs.length === 0 || b.inputs.some((i) => typeof i?.version_id !== "string" || typeof i?.name !== "string")) throw new ValidationFailed("inputs must be a non-empty array of { version_id, name }");
      if (!b.parameters || typeof b.parameters !== "object" || Array.isArray(b.parameters)) throw new ValidationFailed("parameters must be an object");
      return { workbench_id: b.workbench_id, inputs: b.inputs as Submit["inputs"], parameters: b.parameters as Record<string, unknown>, output_folder: optionalString(b, "output_folder"), label: optionalString(b, "label") };
    };
    // The run link is part of the request: the same key with another (or no) run is a different request.
    sendText(res, await idempotency.run(req, userId, operation("submitSimulation", 202, read, (b) => ({ ...b, agent_run: agentRun ?? null }),
      (b) => ({ workbench_id: b.workbench_id }), (t) => store.simulations.assertCanSubmit(userId, String(t.workbench_id)), (b) => store.simulations.submit(userId, b, agentRun))));
  });
  r.on("GET", "/api/v1/simulations/{simulationId}", ({ res, params, userId }) => sendJson(res, 200, store.simulations.get(userId, params.simulationId!)));
  r.on("GET", "/api/v1/simulations/{simulationId}/results", ({ res, params, userId }) => sendJson(res, 200, store.simulations.results(userId, params.simulationId!)));
  r.on("POST", "/api/v1/simulations/{simulationId}/cancel", ({ res, params, userId }) => sendJson(res, 202, store.simulations.cancel(userId, params.simulationId!)));
  r.on("GET", "/api/v1/workbenches/{workbenchId}/jobs", ({ res, params, url, userId }) =>
    sendJson(res, 200, store.simulations.listJobs(userId, params.workbenchId!, url.searchParams.get("agent_run_id") ?? undefined, url.searchParams.get("type") ?? undefined, url.searchParams.get("cursor") ?? undefined)));
  r.on("GET", "/api/v1/jobs/{jobId}", ({ res, params, userId }) => sendJson(res, 200, store.simulations.getJob(userId, params.jobId!)));
  r.on("POST", "/api/v1/jobs/{jobId}/cancel", ({ res, params, userId }) => sendJson(res, 202, store.simulations.cancelJob(userId, params.jobId!)));
  r.on("GET", "/api/v1/workbenches/{workbenchId}/events", ({ req, res, params, userId }) => {
    const workbenchId = params.workbenchId!;
    if (!store.roleOf(userId, workbenchId)) throw new NotFound();
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-store", connection: "keep-alive" });
    res.write("retry: 1000\n\n");
    let stop = () => {};
    const sub = store.events.subscribe(workbenchId, req.headers["last-event-id"] as string | undefined, {
      // Membership is re-checked before every event, like the real API's per-batch check.
      send: (cursor, event) => {
        if (!store.roleOf(userId, workbenchId)) { stop(); res.end(); return; }
        res.write(`id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`);
      },
    });
    if (sub.expired) {
      res.end(`data: ${JSON.stringify({ type: "cursor_expired", workbench_id: workbenchId, data: {} })}\n\n`);
      return;
    }
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    stop = () => { clearInterval(keepalive); sub.unsubscribe(); };
    req.on("close", stop);
  });
  r.on("GET", "/api/v1/agent-runs/{runId}/events", ({ req, res, params, url, userId }) => {
    // EventSource sends Last-Event-ID on reconnect; `cursor` lets a client start from a known cursor.
    const cursor = (req.headers["last-event-id"] as string | undefined) ?? url.searchParams.get("cursor") ?? undefined;
    let open = false;
    const start = () => {
      if (open) return;
      open = true;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write("retry: 250\n\n");
    };
    const detach = store.chat.subscribe(userId, params.runId!, cursor, {
      send: (id, event) => {
        start();
        res.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
      },
      close: () => {
        start();
        res.end();
      },
    });
    start();
    req.on("close", detach); // a disconnect never cancels the run (PR-3.5a)
  });

  r.on("GET", "/api/v1/workbenches/{workbenchId}/shared", ({ res, params, userId }) =>
    sendJson(res, 200, store.listShared(userId, params.workbenchId!)),
  );

  // Read-only grants (contract tag `grants`; ticket 25, sources 0.4.17), so E2E can share and revoke on this backend too.
  // Like the real route's schema (no extra properties, no type coercion): unknown fields are 422.
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const GRANT_QUERY = ["owner_workbench_id", "grantee_workbench_id", "reaching_workbench_id", "covering", "include_revoked"];
  r.on("GET", "/api/v1/resource-grants", ({ res, url, userId }) => {
    const unknown = [...url.searchParams.keys()].find((k) => !GRANT_QUERY.includes(k));
    if (unknown !== undefined) throw new ValidationFailed(`unknown query parameter ${unknown}`, { field: unknown });
    const repeated = GRANT_QUERY.find((k) => url.searchParams.getAll(k).length > 1);
    if (repeated) throw new ValidationFailed(`${repeated} must be given once`, { field: repeated });
    const id = (name: string) => url.searchParams.get(name) ?? undefined;
    const revoked = url.searchParams.get("include_revoked") ?? "false";
    if (revoked !== "true" && revoked !== "false") throw new ValidationFailed("include_revoked must be true or false");
    sendJson(res, 200, store.listGrants(userId, {
      owner_workbench_id: id("owner_workbench_id"), grantee_workbench_id: id("grantee_workbench_id"),
      reaching_workbench_id: id("reaching_workbench_id"), covering: id("covering"), include_revoked: revoked === "true",
    }));
  });
  r.on("POST", "/api/v1/resource-grants", async ({ req, res, userId }) => {
    const read = async () => {
      const raw = await readJson(req);
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationFailed("body must be a JSON object");
      const body = raw as Record<string, unknown>;
      const unknown = Object.keys(body).find((k) => !["resource_type", "resource_id", "grantee_type", "grantee_id", "permission"].includes(k));
      if (unknown !== undefined) throw new ValidationFailed(`unknown field ${unknown}`, { field: unknown });
      if (body.resource_type !== "file" && body.resource_type !== "folder") throw new ValidationFailed("resource_type must be file or folder", { field: "resource_type" });
      if (body.grantee_type !== "user" && body.grantee_type !== "workbench") throw new ValidationFailed("grantee_type must be user or workbench", { field: "grantee_type" });
      if (body.permission !== "read") throw new ValidationFailed("permission must be read", { field: "permission" });
      for (const field of ["resource_id", "grantee_id"]) {
        if (typeof body[field] !== "string" || !UUID.test(body[field])) throw new ValidationFailed("resource_id and grantee_id must be IDs", { field });
      }
      if (typeof body.resource_id !== "string" || typeof body.grantee_id !== "string") throw new ValidationFailed("resource_id and grantee_id are required");
      const resource_type: "file" | "folder" = body.resource_type, grantee_type: "user" | "workbench" = body.grantee_type;
      return { resource_type, resource_id: body.resource_id, grantee_type, grantee_id: body.grantee_id, permission: "read" as const };
    };
    sendText(res, await idempotency.run(req, userId, operation("createGrant", 201, read, (b) => b, (b) => ({ resource_type: b.resource_type, resource_id: b.resource_id }),
      (t) => store.assertGrantManage(userId, String(t.resource_type), String(t.resource_id)),
      (b) => store.createGrant(userId, b))));
  });
  r.on("DELETE", "/api/v1/resource-grants/{grantId}", ({ res, params, userId }) => {
    store.revokeGrant(userId, params.grantId!);
    res.writeHead(204).end();
  });

  r.on("GET", "/api/v1/files/{fileId}", ({ res, params, userId }) => sendJson(res, 200, store.getFile(userId, params.fileId!)));
  r.on("GET", "/api/v1/files/{fileId}/versions", ({ res, params, userId }) =>
    sendJson(res, 200, store.listVersions(userId, params.fileId!)),
  );
  r.on("GET", "/api/v1/files/{fileId}/content", ({ res, params, userId }) => {
    const { version, file } = store.readVersion(userId, params.fileId!);
    sendFileBytesAsAttachment(res, version.bytes, version.media_type, file.name, version.sha256);
  });
  r.on("GET", "/api/v1/files/{fileId}/versions/{versionId}/content", ({ req, res, params, userId, requestId }) => {
    const { version, file } = store.readVersion(userId, params.fileId!, params.versionId!);
    const ifRange = req.headers["if-range"];
    const range = parseByteRange(req.headers.range, version.bytes.length, ifRange === undefined ? undefined : String(ifRange));
    if (range === "unsatisfiable") {
      res.setHeader("content-range", `bytes */${version.bytes.length}`);
      return sendError(res, 416, "range_not_satisfiable", "The requested range is outside the file", requestId);
    }
    sendFileBytesAsAttachment(res, range ? version.bytes.subarray(range.start, range.end + 1) : version.bytes, version.media_type, file.name, version.sha256,
      range ? { part: { start: range.start, size: version.bytes.length } } : { acceptRanges: true });
  });
  r.on("POST", "/api/v1/files/{fileId}/versions/{versionId}/download-link", ({ res, params, userId }) => {
    const { token, expires_at } = store.createDownloadToken(userId, params.fileId!, params.versionId!);
    sendJson(res, 201, { url: `/api/v1/downloads/${token}`, expires_at });
  });
  r.on("GET", "/api/v1/downloads/{token}", ({ res, params }) => {
    const { version, name } = store.redeemDownloadToken(params.token!);
    sendFileBytesAsAttachment(res, version.bytes, version.media_type, name, version.sha256);
  });
  r.on("POST", "/api/v1/files/{fileId}/versions/{versionId}/preview-token", ({ res, params, userId }) => {
    const { token, expires_at } = store.createPreviewToken(userId, params.fileId!, params.versionId!);
    sendJson(res, 201, { url: `${config.contentOrigin}/p/${token}`, expires_at });
  });

  const handle = wrap(r, store, config);
  // Expired Idempotency-Key results go on every request, keyed or not; so do Trash entries past their purge time
  // (HC-06: the job-worker's purge), before any route can read them.
  return createServer((req, res) => { idempotency.purge(); store.purgeExpiredTrash(); return handle(req, res); });
}

/**
 * Mock content origin (ADR-017): a separate listener (different port = different origin).
 * Never reads cookies; authenticates only via the preview token, re-authorised per fetch.
 */
export function createContentServer(store: Store, config: MockConfig): Server {
  const r = new Router();
  r.on("GET", "/healthz", ({ res }) => sendJson(res, 200, { status: "ok" }));
  r.on("GET", "/p/{token}", ({ res, params }) => {
    const version = store.redeemPreviewToken(params.token!);
    res.writeHead(200, { ...contentOriginHeaders(version.media_type, config.appOrigin), "content-length": String(version.bytes.length) });
    res.end(version.bytes);
  });
  const handle = wrap(r, store, config);
  return createServer((req, res) => { store.purgeExpiredTrash(); return handle(req, res); });
}
