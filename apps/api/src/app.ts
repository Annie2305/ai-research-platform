import { snapshotInputSchema } from "./agent-config/schema.ts";
import { createHash, randomUUID } from "node:crypto";
import type { Queue } from "bullmq";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Role, User } from "@arp/shared-types";
import type { AgentRunJob } from "./agent/redis.ts";
import { AgentConfigs, etagOf, type SnapshotInput } from "./agent-config/agent-config.ts";
import { Files } from "./files/files.ts";
import type { Storage } from "./storage/storage.ts";
import { registerFileRoutes } from "./files/routes.ts";
import { ContentTokens, type ContentConfig } from "./files/content.ts";
import { Lineage } from "./lineage/lineage.ts";
import { DEV_LINEAGE_REDACTION_KEY } from "./config.ts";
import { sendFileBytesAsAttachment } from "@arp/shared-types/file-serving";
import { Library } from "./library/library.ts";
import { registerLibraryRoutes } from "./library/routes.ts";
import { loadLibraryCaps, type LibraryCaps } from "./library/caps.ts";
import { Catalog } from "./catalog/catalog.ts";
import type { ModelPolicy } from "./catalog/model-policy.ts";
import { Chat } from "./chat/chat.ts";
import { streamRunEvents } from "./chat/run-events.ts";
import { ApiProblem, envelope, isDenial, validationFailed } from "./errors.ts";
import { findUnavailable, sendUnavailable } from "./db/unavailable.ts";
import type { Authenticator, Principal } from "./identity/dev-auth.ts";
import { Workbenches } from "./workbench/workbenches.ts";
import { Members } from "./workbench/members.ts";
import { Grants, type GrantInput } from "./workbench/grants.ts";
import { isUuid } from "./ids.ts";
import { registerAuditHook } from "./audit/audit.ts";
import { Idempotency, idempotencyHeaders, idempotencySecret, jsonOperation, sendIdempotent } from "./idempotency/idempotency.ts";
import { Simulations } from "./simulation/simulations.ts";
import { registerSimulationRoutes } from "./simulation/routes.ts";
import { WorkbenchEvents } from "./events/workbench-events.ts";
import { jobControlChannel, PythonExecutions, requestRunPythonCancel } from "./python/executions.ts";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

export interface AppDeps {
  pool: pg.Pool;
  /** Reads run event streams (SSE); each SSE connection duplicates it. */
  redis: Redis;
  /** The agent-run queue (BullMQ) the agent-worker consumes. */
  agentQueue: Queue<AgentRunJob>;
  authenticate: Authenticator;
  /** Which model endpoints this deployment may use (`loadModelPolicy`). */
  modelPolicy: ModelPolicy;
  logger?: FastifyServerOptions["logger"];
  libraryCaps?: LibraryCaps;
  /** Unified File Storage; defaults to the process configuration (ADR-003). */
  storage?: Storage;
  /** Content-origin URLs for preview links and framing (ADR-017). */
  content?: ContentConfig;
  /** HMAC key for redacted lineage references (ADR-020). */
  lineageRedactionKey?: string;
  /** Idempotency-Key store (ticket 38); defaults to one on `pool` with digests keyed from the lineage secret. */
  idempotency?: Idempotency;
}

export const DEFAULT_CONTENT_CONFIG: ContentConfig = { contentOrigin: "http://localhost:8081", appOrigin: "http://localhost:3000" };

/** An inbound `X-Request-Id` is kept when it's safe to log and echo; otherwise the API assigns one. */
const INBOUND_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Preview and download tokens are credentials in the path; request logs carry only their SHA-256 (security-boundaries §7).
 * A matched route logs its own pattern with the hashed `token` param, so no URL encoding (`/%70/<token>`) slips through;
 * an unmatched URL is decoded and then redacted by shape.
 */
const TOKEN_PATH = /^(\/+p\/+|\/+api\/+v1\/+downloads\/+)([^/?#]+)/i;
const hashedToken = (token: string) => `sha256:${createHash("sha256").update(token).digest("hex")}`;
export function loggedUrl(url: string, route?: { pattern?: string; token?: unknown }): string {
  if (typeof route?.token === "string" && route.pattern?.includes(":token")) {
    const query = url.indexOf("?");
    return route.pattern.replace(":token", hashedToken(route.token)) + (query < 0 ? "" : url.slice(query));
  }
  let decoded: string;
  try { decoded = decodeURI(url); } catch { return "[undecodable url]"; }
  return decoded.replace(TOKEN_PATH, (_, prefix: string, token: string) => prefix + hashedToken(token));
}

/** Fastify's default request serializer, with the token path segment hashed. */
function tokenSafeLogger(logger: AppDeps["logger"]): AppDeps["logger"] {
  if (!logger) return logger;
  const options = logger === true ? {} : logger;
  const req = (r: FastifyRequest) => ({
    method: r.method,
    url: loggedUrl(r.url, { pattern: r.routeOptions?.url, token: (r.params as { token?: unknown } | undefined)?.token }),
    host: r.host, remoteAddress: r.ip, remotePort: r.socket?.remotePort,
  });
  return { ...options, serializers: { ...options.serializers, req } };
}

/**
 * Whether the request's client has gone: it aborted the request, or its connection is closed. Not `raw.destroyed`,
 * which is also true once a body has been read to its end.
 */
export function clientGone(req: Pick<FastifyRequest, "raw">): boolean {
  return req.raw.aborted || req.raw.socket?.destroyed === true;
}

/**
 * The app API listener (component-architecture §1). Conventions from the contract header:
 * every response carries `X-Request-Id`, errors use the `Error` envelope, and every `/api/v1` route is authenticated.
 */
export function buildApp({ pool, redis, agentQueue, authenticate, modelPolicy, logger = false, libraryCaps = loadLibraryCaps(), storage, content = DEFAULT_CONTENT_CONFIG, lineageRedactionKey = DEV_LINEAGE_REDACTION_KEY, idempotency = new Idempotency(pool, { secret: idempotencySecret(lineageRedactionKey) }) }: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: tokenSafeLogger(logger),
    requestIdHeader: false,
    genReqId: (req) => {
      const inbound = req.headers["x-request-id"];
      return typeof inbound === "string" && INBOUND_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    },
    bodyLimit: 1024 * 1024,
    // Long-lived SSE responses must not hold up shutdown; clients reconnect with Last-Event-ID.
    forceCloseConnections: true,
    // Reject unknown body properties (contract `additionalProperties: false`) instead of silently dropping them,
    // and never coerce types.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });

  app.decorateRequest("principal", null);
  // The v1 routes take JSON only; anything else is 415 rather than a confusing validation error.
  app.removeContentTypeParser("text/plain");

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
    reply.header("cache-control", "no-store");
  });

  // Audit events (AR-13.4, ticket 24): audited operations and authorisation denials, recorded before the response.
  registerAuditHook(app, pool);

  app.setErrorHandler((err: FastifyError | ApiProblem, req, reply) => {
    if (isDenial(err)) req.auditDenial = err;
    if (err instanceof ApiProblem) {
      const body = envelope(err.code, err.message, req.id, err.details);
      return reply.status(err.status).send(err.retryable === undefined ? body : { ...body, retryable: err.retryable });
    }
    if (err.validation) {
      const issues = err.validation.map((v) => ({ at: v.instancePath || err.validationContext, problem: v.message }));
      return reply.status(422).send(envelope("validation_failed", "Request is invalid", req.id, { issues }));
    }
    const status = err.statusCode ?? 500;
    if (status === 413) return reply.status(413).send(envelope("payload_too_large", "Request body is too large", req.id));
    if (status === 415) return reply.status(415).send(envelope("unsupported_media_type", "Content-Type must be application/json", req.id));
    if (status >= 400 && status < 500) return reply.status(422).send(envelope("validation_failed", err.message, req.id));
    // A temporary outage (database restart, failover, connection limit; a dependency refusing connections) is 503
    // retryable, logged at warn (ticket 6-09). Not when the client itself went away (an aborted upload's body rejects
    // with ECONNRESET): that is no outage, and it keeps the general answer below.
    const unavailable = clientGone(req) ? undefined : findUnavailable(err);
    if (unavailable) return sendUnavailable(req, reply, unavailable);
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send(envelope("internal", "Internal error", req.id));
  });

  app.setNotFoundHandler((req, reply) => reply.status(404).send(envelope("not_found", "No such route", req.id)));

  // Same rule as every route: an outage is 503 retryable; any other failure reaches the error handler (500).
  app.get("/healthz", async (req, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ok" };
    } catch (e) {
      // Only PostgreSQL is asked here, so any outage found is the database's.
      const unavailable = findUnavailable(e);
      if (unavailable) return sendUnavailable(req, reply, unavailable, { database: true, logMessage: "health check failed" });
      throw e;
    }
  });

  const files = new Files(pool, storage);
  const tokens = new ContentTokens(pool, files, content);
  // Single-use download links carry their own authority (the token), so this route sits outside the authenticated
  // v1 scope; redemption re-authorises the token's user (ADR-009, I-6).
  app.get<{ Params: { token: string } }>("/api/v1/downloads/:token", async (req, reply) => {
    const read = await tokens.redeemDownload(req.params.token, req.id);
    reply.raw.setHeader("x-request-id", req.id);
    reply.hijack();
    sendFileBytesAsAttachment(reply.raw, read.bytes, read.version.media_type!, read.file.name!, read.version.sha256!);
  });

  app.register(
    async (v1) => {
      // Authentication runs before body parsing and validation, so an anonymous caller learns nothing else.
      v1.addHook("onRequest", async (req) => {
        req.principal = await authenticate(req.headers);
      });
      registerFileRoutes(v1, files, tokens, idempotency);
      registerLineageRoutes(v1, new Lineage(pool, lineageRedactionKey));
      registerRoutes(v1, new Workbenches(pool), idempotency);
      registerMemberRoutes(v1, new Members(pool));
      registerGrantRoutes(v1, new Grants(pool), idempotency);
      const simulations = new Simulations(pool, { events: new WorkbenchEvents(redis), idempotencySecret: idempotency.secret });
      const python = new PythonExecutions(pool, { events: new WorkbenchEvents(redis), redis });
      registerChatRoutes(v1, new Chat(pool, agentQueue, redis, modelPolicy, libraryCaps), redis, idempotency, simulations);
      registerSimulationRoutes(v1, simulations, idempotency, { pool, redis, python });
      // Python executions (ticket 27, ADR-015): the record with its code, for members of its workbench.
      v1.get<{ Params: { executionId: string } }>("/python-executions/:executionId", async (req) => python.get(me(req).id, req.params.executionId));
      registerCatalogRoutes(v1, new Catalog(pool, modelPolicy));
      registerAgentConfigRoutes(v1, new AgentConfigs(pool, modelPolicy, libraryCaps));
      registerLibraryRoutes(v1, new Library(pool, libraryCaps), new AgentConfigs(pool, modelPolicy, libraryCaps));
    },
    { prefix: "/api/v1" },
  );

  return app;
}

const me = (req: { principal: Principal | null }): Principal => req.principal!;

const nameSchema = { type: "string", minLength: 1, maxLength: 120 } as const;

function registerRoutes(v1: FastifyInstance, workbenches: Workbenches, idempotency: Idempotency) {
  v1.get("/me", async (req): Promise<User> => {
    const p = me(req);
    return { id: p.id, display_name: p.display_name, is_platform_admin: p.is_platform_admin };
  });

  v1.get<{ Querystring: { cursor?: string; limit?: string } }>(
    "/workbenches",
    { schema: { querystring: { type: "object", properties: { cursor: { type: "string" }, limit: { type: "string" } } } } },
    async (req) => {
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationFailed("limit must be an integer from 1 to 200", { field: "limit" });
      return workbenches.list(me(req).id, { cursor: req.query.cursor, limit });
    },
  );

  v1.post<{ Body: { name: string } }>(
    "/workbenches",
    {
      schema: {
        headers: idempotencyHeaders,
        body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: nameSchema } },
      },
    },
    async (req, reply) =>
      sendIdempotent(idempotency, req, reply, jsonOperation(
        "createWorkbench", 201, { name: req.body.name }, {},
        // A replay shows the workbench only while the caller can still read it (not removed, still a member).
        async (target) => { await workbenches.get(me(req).id, String(target.workbenchId)); },
        ({ guard }) => workbenches.create(me(req).id, req.body.name, guard),
        (body) => ({ workbenchId: (body as { id: string }).id }),
      )),
  );

  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId", async (req) => workbenches.get(me(req).id, req.params.workbenchId));
  v1.delete<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId", async (req, reply) => {
    await workbenches.remove(me(req).id, req.params.workbenchId);
    return reply.status(204).send();
  });

  v1.patch<{ Params: { workbenchId: string }; Body: { name?: string; settings?: Record<string, unknown> } }>(
    "/workbenches/:workbenchId",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: { name: nameSchema, settings: { type: "object" } },
        },
      },
    },
    async (req) => workbenches.update(me(req).id, req.params.workbenchId, req.body),
  );
}

/** Workbench membership (contract tag `members`, ticket 24). Owners manage members; the last owner stays (PR-1.5).
 * `Members` records these routes' audit events itself, the success inside the change's transaction. */
function registerMemberRoutes(v1: FastifyInstance, members: Members) {
  type P = { workbenchId: string };
  type PU = P & { userId: string };
  const role = { type: "string", enum: ["owner", "editor", "viewer"] } as const;
  v1.get<{ Params: P }>("/workbenches/:workbenchId/members", async (req) => members.list(me(req).id, req.params.workbenchId));
  v1.post<{ Params: P; Body: { user_id: string; role: Role } }>(
    "/workbenches/:workbenchId/members",
    { schema: { body: { type: "object", required: ["user_id", "role"], additionalProperties: false, properties: { user_id: { type: "string" }, role } } } },
    async (req, reply) => {
      req.auditRecorded = true;
      const change = await members.add(me(req).id, req.params.workbenchId, req.body.user_id, req.body.role, { requestId: req.id });
      return reply.status(201).send(change.member);
    },
  );
  v1.patch<{ Params: PU; Body: { role: Role } }>(
    "/workbenches/:workbenchId/members/:userId",
    { schema: { body: { type: "object", required: ["role"], additionalProperties: false, properties: { role } } } },
    async (req) => {
      req.auditRecorded = true;
      return (await members.changeRole(me(req).id, req.params.workbenchId, req.params.userId, req.body.role, { requestId: req.id })).member;
    },
  );
  v1.delete<{ Params: PU }>("/workbenches/:workbenchId/members/:userId", async (req, reply) => {
    req.auditRecorded = true;
    await members.remove(me(req).id, req.params.workbenchId, req.params.userId, { requestId: req.id });
    return reply.status(204).send();
  });
}

const limitOf = (raw: string | undefined) => {
  const limit = raw === undefined ? 50 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationFailed("limit must be an integer from 1 to 200", { field: "limit" });
  return limit;
};

/** Chat sessions, messages and agent runs (contract tags `sessions` and `agent-runs`; ticket 10). */
function registerChatRoutes(v1: FastifyInstance, chat: Chat, redis: Redis, idempotency: Idempotency, simulations: Simulations) {
  const titleSchema = { type: "string", maxLength: 200 } as const;

  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId/sessions", async (req) => chat.listSessions(me(req).id, req.params.workbenchId));

  v1.post<{ Body: { workbench_id: string; title?: string } }>(
    "/sessions",
    {
      schema: {
        headers: idempotencyHeaders,
        body: {
          type: "object",
          required: ["workbench_id"],
          additionalProperties: false,
          properties: { workbench_id: { type: "string" }, title: titleSchema },
        },
      },
    },
    async (req, reply) =>
      sendIdempotent(idempotency, req, reply, jsonOperation(
        "createSession", 201, { workbench_id: req.body.workbench_id, title: req.body.title }, { workbench_id: req.body.workbench_id },
        (target) => chat.authorizeCreateSession(me(req).id, String(target.workbench_id)),
        (hooks) => chat.createSession(me(req).id, req.body.workbench_id, req.body.title, hooks),
      )),
  );

  v1.get<{ Params: { sessionId: string } }>("/sessions/:sessionId", async (req) => chat.getSession(me(req).id, req.params.sessionId));

  v1.patch<{ Params: { sessionId: string }; Body: { title: string } }>(
    "/sessions/:sessionId",
    {
      schema: {
        body: { type: "object", required: ["title"], additionalProperties: false, properties: { title: { type: "string", minLength: 1, maxLength: 200 } } },
      },
    },
    async (req) => chat.renameSession(me(req).id, req.params.sessionId, req.body.title),
  );

  v1.delete<{ Params: { sessionId: string } }>("/sessions/:sessionId", async (req, reply) => {
    await chat.deleteSession(me(req).id, req.params.sessionId);
    return reply.status(204).send();
  });

  v1.get<{ Params: { sessionId: string }; Querystring: { cursor?: string; limit?: string } }>(
    "/sessions/:sessionId/transcript",
    { schema: { querystring: { type: "object", properties: { cursor: { type: "string" }, limit: { type: "string" } } } } },
    async (req) => chat.transcript(me(req).id, req.params.sessionId, { cursor: req.query.cursor, limit: limitOf(req.query.limit) }),
  );

  v1.post<{ Params: { sessionId: string }; Body: { text: string; file_refs?: { version_id: string }[] } }>(
    "/sessions/:sessionId/messages",
    {
      schema: {
        headers: idempotencyHeaders,
        body: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: {
            text: { type: "string", minLength: 1, maxLength: 100_000 },
            file_refs: {
              type: "array",
              maxItems: 20,
              items: { type: "object", required: ["version_id"], additionalProperties: false, properties: { version_id: { type: "string" } } },
            },
          },
        },
      },
    },
    async (req, reply) => {
      // Attachments are committed as workbench files first (upload), then referenced here by version (PR-3.4).
      const fileRefs = (req.body.file_refs ?? []).map((r) => r.version_id);
      // A replay returns the run first created (202 with its status then); no second run is admitted or queued.
      // An enqueue failure after the run committed is stored too (503), so a retry with the key never adds a second run.
      return sendIdempotent(idempotency, req, reply, jsonOperation(
        "sendMessage", 202, { sessionId: req.params.sessionId, text: req.body.text, file_refs: fileRefs }, { sessionId: req.params.sessionId },
        (target) => chat.authorizeSend(me(req).id, String(target.sessionId)),
        (hooks) => chat.sendMessage(me(req).id, req.params.sessionId, req.body.text, req.id, fileRefs, hooks),
      ));
    },
  );

  v1.get<{ Params: { runId: string } }>("/agent-runs/:runId", async (req) => chat.getRun(me(req).id, req.params.runId));

  // D-06 (ticket 22): the run's active simulations keep running unless `cancel_simulations`; then each goes through the
  // job cancel path, in the run cancel's transaction. A running `run_simulation` holds the run row, so the list taken
  // after the cancel is recorded includes it, and nothing is submitted afterwards.
  v1.post<{ Params: { runId: string }; Body: { cancel_simulations?: boolean } | undefined }>(
    "/agent-runs/:runId/cancel",
    async (req, reply) => {
      // The body is optional (a bodyless cancel is the default choice), so it is checked here rather than by a schema.
      const body: unknown = req.body;
      if (body !== undefined && (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((k) => k !== "cancel_simulations")
        || ((body as { cancel_simulations?: unknown }).cancel_simulations !== undefined && typeof (body as { cancel_simulations?: unknown }).cancel_simulations !== "boolean"))) {
        throw validationFailed("Request is invalid", { issues: [{ at: "/cancel_simulations", problem: "the body may only hold a boolean cancel_simulations" }] });
      }
      let outcomes: Awaited<ReturnType<Simulations["forRunCancel"]>> = [];
      const stop = (body as { cancel_simulations?: boolean } | undefined)?.cancel_simulations === true;
      // ADR-022: the run's Python jobs are asked to stop in the same transaction (the tool asks too when it sees the cancel).
      let pythonJobs: string[] = [];
      const run = await chat.cancelRun(me(req).id, req.params.runId, async (tx) => {
        outcomes = await simulations.forRunCancel(me(req).id, req.params.runId, stop, tx);
        pythonJobs = await requestRunPythonCancel(tx, req.params.runId);
      });
      await simulations.announceCancelled(outcomes);
      for (const job of pythonJobs) await redis.publish(jobControlChannel(job), "cancel").catch(() => undefined);
      return reply.status(202).send({ ...run, simulations: outcomes });
    },
  );

  v1.get<{ Params: { runId: string } }>("/agent-runs/:runId/events", async (req, reply) => streamRunEvents({ chat, redis }, req, reply, me(req).id));
}

/** Model catalogue and platform Library reads (contract tag `catalog`, ticket 13). */
function registerCatalogRoutes(v1: FastifyInstance, catalog: Catalog) {
  v1.get("/catalog/models", async (req) => catalog.listModels(me(req)));

  v1.post<{ Body: { provider_id: string; model_id: string; pi_model: Record<string, unknown>; secret_ref: string } }>(
    "/catalog/models",
    {
      schema: {
        body: {
          type: "object",
          required: ["provider_id", "model_id", "pi_model", "secret_ref"],
          additionalProperties: false,
          properties: {
            provider_id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
            model_id: { type: "string", minLength: 1, maxLength: 200 },
            pi_model: { type: "object" },
            secret_ref: { type: "string", maxLength: 140 },
          },
        },
      },
    },
    async (req, reply) => reply.status(201).send(await catalog.registerModel(me(req), req.body)),
  );

  v1.patch<{ Params: { entryId: string }; Body: { status: "approved" | "deprecated" | "revoked" } }>(
    "/catalog/models/:entryId",
    {
      schema: {
        body: { type: "object", required: ["status"], additionalProperties: false, properties: { status: { type: "string", enum: ["approved", "deprecated", "revoked"] } } },
      },
    },
    async (req) => catalog.updateModelStatus(me(req), req.params.entryId, req.body.status),
  );

  v1.get("/catalog/tools", async () => catalog.listTools());
  v1.get("/catalog/skills", async () => catalog.listSkills());

  // registerSkill takes multipart/form-data with one `bundle` file part (a .tar.gz); only this route parses it.
  v1.register(async (scope) => {
    scope.addContentTypeParser("multipart/form-data", { parseAs: "buffer", bodyLimit: 2 * 1024 * 1024 }, (req, body, done) => {
      try {
        done(null, bundlePart(String(req.headers["content-type"]), body as Buffer));
      } catch (e) {
        done(Object.assign(e as Error, { statusCode: 400 }), undefined);
      }
    });
    scope.post<{ Body: Buffer }>("/catalog/skills", async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) throw validationFailed("Send multipart/form-data with a `bundle` file part", { field: "bundle" });
      return reply.status(201).send(await catalog.registerSkill(me(req), req.body));
    });
  });
}

/** The `bundle` part of a multipart/form-data body. */
function bundlePart(contentType: string, body: Buffer): Buffer {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!boundary) throw new Error("multipart boundary missing");
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const next = body.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    const part = body.subarray(start + delimiter.length + 2, next - 2); // skip CRLF after the delimiter and before the next
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString("utf8");
      if (/content-disposition:[^\r\n]*\bname="bundle"/i.test(headers)) return Buffer.from(part.subarray(headerEnd + 4));
    }
    start = next;
  }
  throw new Error("multipart body has no `bundle` part");
}

/** Immutable agent configuration snapshots (contract tag `agent-config`, ADR-014, ticket 13). */
function registerAgentConfigRoutes(v1: FastifyInstance, configs: AgentConfigs) {

  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId/agent-config", async (req, reply) => {
    const current = await configs.current(me(req).id, req.params.workbenchId);
    return reply.header("etag", etagOf(current.version)).send(current);
  });

  v1.put<{ Params: { workbenchId: string }; Body: SnapshotInput; Headers: { "if-match": string } }>(
    "/workbenches/:workbenchId/agent-config",
    {
      schema: {
        headers: { type: "object", required: ["if-match"], properties: { "if-match": { type: "string", minLength: 1, maxLength: 64 } } },
        body: snapshotInputSchema,
      },
    },
    async (req, reply) => {
      const saved = await configs.save(me(req).id, req.params.workbenchId, req.headers["if-match"], req.body);
      return reply.status(201).header("etag", etagOf(saved.version)).send(saved);
    },
  );

  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId/agent-config/versions", async (req) => configs.list(me(req).id, req.params.workbenchId));
  v1.get<{ Params: { versionId: string } }>("/agent-config-versions/:versionId", async (req) => configs.get(me(req).id, req.params.versionId));
}

/**
 * The content-origin listener (ADR-017; security-boundaries §5.1): a second listener of the api deployable that serves
 * only `GET /p/{token}`. It has no session or cookie handling at all; the preview token is the only credential.
 */
export function buildContentApp({ pool, storage, content = DEFAULT_CONTENT_CONFIG, logger = false }: Pick<AppDeps, "pool" | "storage" | "content" | "logger">): FastifyInstance {
  const app = Fastify({ logger: tokenSafeLogger(logger), requestIdHeader: false, genReqId: () => randomUUID() });
  const tokens = new ContentTokens(pool, new Files(pool, storage), content);
  app.setNotFoundHandler((req, reply) => reply.status(404).send(envelope("not_found", "Not found", req.id)));
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get<{ Params: { token: string } }>("/p/:token", async (req, reply) => {
    reply.hijack();
    try {
      await tokens.servePreview(req.params.token, reply.raw, req.id);
    } catch (e) {
      const status = e instanceof ApiProblem && e.status < 500 ? 404 : 500;
      if (status === 500) req.log.error({ err: e }, "content origin error");
      reply.raw.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-request-id": req.id });
      reply.raw.end(JSON.stringify(envelope(status === 404 ? "not_found" : "internal", status === 404 ? "Not found" : "Internal error", req.id)));
    }
  });
  return app;
}

function registerLineageRoutes(v1: FastifyInstance, lineage: Lineage) {
  // `workbench_id`: the viewer workbench, which scopes redacted keys (ADR-020; default: the root's workbench).
  const depth = { type: "object", additionalProperties: false, properties: { depth: { type: "string", pattern: "^(10|[1-9])$" }, workbench_id: { type: "string" } } } as const;
  type Q = { Querystring: { depth?: string; workbench_id?: string } };
  v1.get<{ Params: { versionId: string } } & Q>("/lineage/files/:versionId", { schema: { querystring: depth } }, async (req) =>
    lineage.fileVersion(me(req).id, req.params.versionId, Number(req.query.depth ?? 3), req.query.workbench_id));
  v1.get<{ Params: { runId: string } } & Q>("/lineage/agent-runs/:runId", { schema: { querystring: depth } }, async (req) =>
    lineage.agentRun(me(req).id, req.params.runId, Number(req.query.depth ?? 3), req.query.workbench_id));
  v1.get<{ Params: { runId: string } } & Q>("/lineage/simulations/:runId", { schema: { querystring: depth } }, async (req) =>
    lineage.simulation(me(req).id, req.params.runId, Number(req.query.depth ?? 3), req.query.workbench_id));
  v1.get<{ Params: { executionId: string } } & Q>("/lineage/python-executions/:executionId", { schema: { querystring: depth } }, async (req) =>
    lineage.pythonExecution(me(req).id, req.params.executionId, Number(req.query.depth ?? 3), req.query.workbench_id));
}

/**
 * Read-only resource grants (contract tag `grants`, ADR-009; ticket 25). Owners of the resource's workbench create
 * and revoke them; createGrant honours Idempotency-Key. Audited through `AUDITED_ROUTES` (`grant.create`, `grant.revoke`).
 */
function registerGrantRoutes(v1: FastifyInstance, grants: Grants, idempotency: Idempotency) {
  const uuid = { type: "string" } as const;
  v1.get<{ Querystring: { owner_workbench_id?: string; grantee_workbench_id?: string; reaching_workbench_id?: string; covering?: string; include_revoked?: string } }>(
    "/resource-grants",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { owner_workbench_id: uuid, grantee_workbench_id: uuid, reaching_workbench_id: uuid, covering: uuid, include_revoked: { type: "string", enum: ["true", "false"] } } } } },
    async (req) => grants.list(me(req).id, {
      owner_workbench_id: req.query.owner_workbench_id, grantee_workbench_id: req.query.grantee_workbench_id,
      reaching_workbench_id: req.query.reaching_workbench_id, covering: req.query.covering, include_revoked: req.query.include_revoked === "true",
    }),
  );
  v1.post<{ Body: GrantInput }>(
    "/resource-grants",
    {
      schema: {
        headers: idempotencyHeaders,
        body: {
          type: "object", additionalProperties: false, required: ["resource_type", "resource_id", "grantee_type", "grantee_id", "permission"],
          properties: { resource_type: { type: "string", enum: ["file", "folder"] }, resource_id: uuid, grantee_type: { type: "string", enum: ["user", "workbench"] }, grantee_id: uuid, permission: { type: "string", enum: ["read"] } },
        },
      },
    },
    async (req, reply) => {
      const { resource_type, resource_id, grantee_type, grantee_id, permission } = req.body;
      if (!isUuid(resource_id) || !isUuid(grantee_id)) throw validationFailed("resource_id and grantee_id must be IDs", { field: isUuid(resource_id) ? "grantee_id" : "resource_id" });
      req.auditDetails = { resource_type, resource_id, grantee_type, grantee_id };
      return sendIdempotent(idempotency, req, reply, jsonOperation(
        "createGrant", 201, { resource_type, resource_id, grantee_type, grantee_id, permission }, { resource_type, resource_id },
        (target) => grants.authorizeCreate(me(req).id, String(target.resource_type), String(target.resource_id)),
        ({ guard }) => grants.create(me(req).id, req.body, guard),
      ));
    },
  );
  v1.delete<{ Params: { grantId: string } }>("/resource-grants/:grantId", async (req, reply) => {
    await grants.revoke(me(req).id, req.params.grantId);
    return reply.status(204).send();
  });
}
