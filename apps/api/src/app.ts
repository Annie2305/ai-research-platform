import { randomUUID } from "node:crypto";
import type { Queue } from "bullmq";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { User } from "@arp/shared-types";
import type { AgentRunJob } from "./agent/redis.ts";
import { Chat } from "./chat/chat.ts";
import { streamRunEvents } from "./chat/run-events.ts";
import { ApiProblem, envelope, validationFailed } from "./errors.ts";
import type { Authenticator, Principal } from "./identity/dev-auth.ts";
import { Workbenches } from "./workbench/workbenches.ts";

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
  logger?: FastifyServerOptions["logger"];
}

/** An inbound `X-Request-Id` is kept when it's safe to log and echo; otherwise the API assigns one. */
const INBOUND_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The app API listener (component-architecture §1). Conventions from the contract header:
 * every response carries `X-Request-Id`, errors use the `Error` envelope, and every `/api/v1` route is authenticated.
 */
export function buildApp({ pool, redis, agentQueue, authenticate, logger = false }: AppDeps): FastifyInstance {
  const app = Fastify({
    logger,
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

  app.setErrorHandler((err: FastifyError | ApiProblem, req, reply) => {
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
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send(envelope("internal", "Internal error", req.id));
  });

  app.setNotFoundHandler((req, reply) => reply.status(404).send(envelope("not_found", "No such route", req.id)));

  app.get("/healthz", async (req, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ok" };
    } catch (e) {
      req.log.warn({ err: e }, "health check failed");
      return reply.status(503).send({ ...envelope("internal", "Database unavailable", req.id), retryable: true });
    }
  });

  app.register(
    async (v1) => {
      // Authentication runs before body parsing and validation, so an anonymous caller learns nothing else.
      v1.addHook("onRequest", async (req) => {
        req.principal = await authenticate(req.headers);
      });
      registerRoutes(v1, new Workbenches(pool));
      registerChatRoutes(v1, new Chat(pool, agentQueue, redis), redis);
    },
    { prefix: "/api/v1" },
  );

  return app;
}

const me = (req: { principal: Principal | null }): Principal => req.principal!;

const nameSchema = { type: "string", minLength: 1, maxLength: 120 } as const;
const idempotencyHeaders = {
  type: "object",
  properties: { "idempotency-key": { type: "string", minLength: 8, maxLength: 128 } },
} as const;

function registerRoutes(v1: FastifyInstance, workbenches: Workbenches) {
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
    async (req, reply) => reply.status(201).send(await workbenches.create(me(req).id, req.body.name)),
  );

  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId", async (req) => workbenches.get(me(req).id, req.params.workbenchId));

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

const limitOf = (raw: string | undefined) => {
  const limit = raw === undefined ? 50 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationFailed("limit must be an integer from 1 to 200", { field: "limit" });
  return limit;
};

/** Chat sessions, messages and agent runs (contract tags `sessions` and `agent-runs`; ticket 10). */
function registerChatRoutes(v1: FastifyInstance, chat: Chat, redis: Redis) {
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
    async (req, reply) => reply.status(201).send(await chat.createSession(me(req).id, req.body.workbench_id, req.body.title)),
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
              items: { type: "object", required: ["version_id"], properties: { version_id: { type: "string" } } },
            },
          },
        },
      },
    },
    async (req, reply) => {
      // File references need the storage module (Phase 3); refuse them rather than drop them silently.
      if (req.body.file_refs?.length) throw validationFailed("file_refs are not supported yet", { field: "file_refs" });
      return reply.status(202).send(await chat.sendMessage(me(req).id, req.params.sessionId, req.body.text, req.id));
    },
  );

  v1.get<{ Params: { runId: string } }>("/agent-runs/:runId", async (req) => chat.getRun(me(req).id, req.params.runId));

  v1.post<{ Params: { runId: string } }>("/agent-runs/:runId/cancel", async (req, reply) => reply.status(202).send(await chat.cancelRun(me(req).id, req.params.runId)));

  v1.get<{ Params: { runId: string } }>("/agent-runs/:runId/events", async (req, reply) => streamRunEvents({ chat, redis }, req, reply, me(req).id));
}
