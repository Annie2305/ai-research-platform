import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PlatformComponents, ApiError, ErrorCode } from "@arp/shared-types";
import { Conflict, Forbidden, NotFound, Store, ValidationFailed } from "./store.ts";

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
      if (e instanceof Conflict) return sendError(res, 409, e.code, e.message, requestId);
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
    const body = (await readJson(req)) as { name?: unknown };
    if (typeof body.name !== "string") throw new ValidationFailed("name is required");
    sendJson(res, 201, store.createWorkbench(userId, body.name));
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
    const form = await readMultipart(req);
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
    const bytes = Buffer.from(await file.arrayBuffer());
    sendJson(res, 201, store.writeFile(userId, params.workbenchId!, path, bytes, expectedVersion));
  });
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
  r.on("POST", "/api/v1/files/{fileId}/copy", async ({ req, res, params, userId }) => {
    const body = (await readJson(req)) as { destination_workbench_id?: unknown; path?: unknown; version?: unknown };
    if (typeof body.destination_workbench_id !== "string") throw new ValidationFailed("destination_workbench_id is required");
    if (typeof body.path !== "string") throw new ValidationFailed("path is required");
    if (body.version !== undefined && (!Number.isInteger(body.version) || (body.version as number) < 1)) {
      throw new ValidationFailed("version must be an integer >= 1");
    }
    sendJson(res, 201, store.copyFile(userId, params.fileId!, body.destination_workbench_id, body.path, body.version as number | undefined));
  });
  r.on("POST", "/api/v1/files/{fileId}/versions/{versionId}/restore", ({ res, params, userId }) =>
    sendJson(res, 201, store.restoreVersion(userId, params.fileId!, params.versionId!)),
  );
  r.on("PUT", "/api/v1/files/{fileId}/content", async ({ req, res, params, userId }) => {
    const ifMatch = String(req.headers["if-match"] ?? "").replace(/^W\//, "").replace(/"/g, "");
    const base = Number(ifMatch);
    if (!ifMatch || !Number.isInteger(base) || base < 1) throw new ValidationFailed("If-Match must carry the base version number");
    sendJson(res, 201, store.saveContent(userId, params.fileId!, base, await readBytes(req)));
  });
  // ---------------------------------------------------------------- sessions and agent runs (ticket 05)
  r.on("GET", "/api/v1/workbenches/{workbenchId}/sessions", ({ res, params, userId }) =>
    sendJson(res, 200, store.chat.listSessions(userId, params.workbenchId!)),
  );
  r.on("POST", "/api/v1/sessions", async ({ req, res, userId }) => {
    const body = (await readJson(req)) as { workbench_id?: unknown; title?: unknown };
    if (typeof body.workbench_id !== "string") throw new ValidationFailed("workbench_id is required");
    sendJson(res, 201, store.chat.createSession(userId, body.workbench_id, optionalString(body, "title")));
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
    sendJson(res, 202, store.chat.sendMessage(userId, params.sessionId!, body.text, (refs as { version_id: string }[]).map((r) => r.version_id)));
  });
  r.on("GET", "/api/v1/agent-runs/{runId}", ({ res, params, userId }) => sendJson(res, 200, store.chat.getRun(userId, params.runId!)));
  r.on("POST", "/api/v1/agent-runs/{runId}/cancel", ({ res, params, userId }) => sendJson(res, 202, store.chat.cancel(userId, params.runId!)));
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

  return createServer(wrap(r, store, config));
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
  return createServer(wrap(r, store, config));
}
