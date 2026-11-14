import { randomUUID } from "node:crypto";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from "fastify";
import type pg from "pg";
import type { User } from "@arp/shared-types";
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
  authenticate: Authenticator;
  logger?: FastifyServerOptions["logger"];
}

/** An inbound `X-Request-Id` is kept when it's safe to log and echo; otherwise the API assigns one. */
const INBOUND_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The app API listener (component-architecture §1). Conventions from the contract header:
 * every response carries `X-Request-Id`, errors use the `Error` envelope, and every `/api/v1` route is authenticated.
 */
export function buildApp({ pool, authenticate, logger = false }: AppDeps): FastifyInstance {
  const app = Fastify({
    logger,
    requestIdHeader: false,
    genReqId: (req) => {
      const inbound = req.headers["x-request-id"];
      return typeof inbound === "string" && INBOUND_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    },
    bodyLimit: 1024 * 1024,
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
      return reply.status(err.status).send(envelope(err.code, err.message, req.id, err.details));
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
