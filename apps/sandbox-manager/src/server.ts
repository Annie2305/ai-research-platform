/**
 * The Sandbox Manager control API (security-boundaries §4.4, docs/api/sandbox-manager.openapi.yaml), on the internal
 * `sandbox-control` network only. Every route but `/healthz` needs the job-worker's bearer token; the manager holds
 * only its SHA-256.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BundleError, ManagerError, type SandboxManager } from "./manager.ts";
import { TarError } from "./tar.ts";

function send(res: ServerResponse, status: number, body?: unknown) {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const json = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "content-length": json.length, "cache-control": "no-store" }).end(json);
}

function problem(res: ServerResponse, status: number, code: string, message: string, retryable?: boolean) {
  send(res, status, { code, message, request_id: randomUUID(), ...(retryable !== undefined ? { retryable } : {}) });
}

export function authorised(header: string | undefined, tokenSha256: string): boolean {
  const m = /^Bearer ([^\s]+)$/i.exec(header ?? "");
  if (!m) return false;
  const presented = createHash("sha256").update(m[1]!).digest();
  return timingSafeEqual(presented, Buffer.from(tokenSha256, "hex"));
}

const ID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const ROUTES: Array<[string, RegExp, string]> = [
  ["POST", /^\/v1\/executions$/, "create"],
  ["GET", new RegExp(`^/v1/executions/${ID}$`), "status"],
  ["POST", new RegExp(`^/v1/executions/${ID}/cancel$`), "cancel"],
  ["GET", new RegExp(`^/v1/executions/${ID}/outputs$`), "outputs"],
  ["DELETE", new RegExp(`^/v1/executions/${ID}$`), "delete"],
];

export function buildServer(manager: SandboxManager, tokenSha256: string, log: (msg: string, fields?: Record<string, unknown>) => void = () => {}): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch((e) => {
      log("request failed", { method: req.method, url: req.url, error: String(e) });
      if (!res.headersSent) problem(res, 500, "internal", "internal error");
      else res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? "/").split("?")[0]!;
    if (path === "/healthz" && req.method === "GET") return send(res, 200, { status: "ok" });
    if (!path.startsWith("/v1/")) return problem(res, 404, "not_found", "not found");
    if (!authorised(req.headers.authorization, tokenSha256)) return problem(res, 401, "unauthenticated", "a valid bearer token is required");

    let route: string | null = null;
    let id = "";
    let pathMatched = false;
    for (const [method, pattern, name] of ROUTES) {
      const m = pattern.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (method !== req.method) continue;
      route = name;
      id = m[1] ?? "";
      break;
    }
    if (!route) return problem(res, pathMatched ? 405 : 404, pathMatched ? "method_not_allowed" : "not_found", pathMatched ? "method not allowed" : "not found");

    try {
      switch (route) {
        case "create": {
          const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim();
          if (type !== "application/x-tar") return problem(res, 415, "unsupported_media_type", "the bundle must be application/x-tar");
          const { created, status } = await manager.create(req);
          // A duplicate may answer before reading the whole body; close the connection rather than drain it.
          if (!created || !req.complete) res.setHeader("connection", "close");
          return send(res, created ? 201 : 200, status);
        }
        case "status":
          return send(res, 200, manager.status(manager.get(id)));
        case "cancel":
          return send(res, 200, manager.cancel(id));
        case "delete":
          await manager.destroy(id);
          return send(res, 204);
        case "outputs": {
          const tar = manager.outputs(id);
          // The first step checks the execution, so a 404 or 409 goes out before any headers.
          const first = await tar.next();
          res.writeHead(200, { "content-type": "application/x-tar", "cache-control": "no-store" });
          if (!first.done) res.write(first.value);
          await pipeline(Readable.from(tar), res);
          return;
        }
      }
    } catch (e) {
      if (req.readable && !req.complete) res.setHeader("connection", "close");
      if (e instanceof ManagerError) return problem(res, e.status, e.code, e.message, e.retryable || undefined);
      if (e instanceof BundleError) return problem(res, e.code === "payload_too_large" ? 413 : 422, e.code, e.message);
      if (e instanceof TarError) return problem(res, 422, "validation_failed", `invalid bundle: ${e.message}`);
      throw e;
    }
  }
}
