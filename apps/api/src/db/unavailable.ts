import type { FastifyReply, FastifyRequest } from "fastify";
import { envelope } from "../errors.ts";

/**
 * The one place that decides whether a failure is a temporary outage of a backing service (ticket 6-09): PostgreSQL
 * restarting, failing over or out of connections, or a dependency refusing or dropping a connection. Those answer 503
 * `internal` with `retryable: true` and `Retry-After`; any other failure stays 500.
 */

/** Seconds a client should wait before retrying (`Retry-After`). */
export const RETRY_AFTER_SECONDS = 5;
export const DATABASE_UNAVAILABLE_MESSAGE = "Database unavailable";
export const SERVICE_UNAVAILABLE_MESSAGE = "Service temporarily unavailable";

/**
 * Socket errors: node-postgres passes them through when PostgreSQL can't be reached or drops the connection, but the
 * object store's client raises the same ones, so a socket code alone doesn't say which service is down.
 */
const SOCKET_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"]);
/**
 * SQLSTATEs for "the server can't serve now": class 08 (connection exception), 57P01 `admin_shutdown`, 57P02
 * `crash_shutdown`, 57P03 `cannot_connect_now`, 53300 `too_many_connections`.
 */
const UNAVAILABLE_SQLSTATE = /^(08[0-9A-Z]{3}|57P0[123]|53300)$/;
/**
 * node-postgres messages without a code: the client's "Connection terminated" family (unexpectedly, due to connection
 * timeout), a client that already failed, and pg-pool's connect timeout (`connectionTimeoutMillis`).
 */
const UNAVAILABLE_PG_MESSAGES: Array<[RegExp, string]> = [
  [/^Connection terminated\b/, "postgres connection terminated"],
  [/^Client has encountered a connection error and is not queryable$/, "postgres client not queryable"],
  [/^timeout exceeded when trying to connect$/, "postgres pool connect timeout"],
];

/** An outage found in a failure: the error that matched, and whether it is known to come from PostgreSQL. */
export interface Unavailable {
  /** The matching error itself (perhaps wrapped in the failure). Never logged: its message can carry anything. */
  error: Error;
  /** True for a SQLSTATE or node-postgres message; false for a socket code, which any dependency can raise. */
  database: boolean;
  /** What is safe to log: the allowlisted code (socket code or SQLSTATE) and a fixed description, never a message. */
  log: { code?: string; reason: string };
}

/** The outage in `e`, or in an error it wraps (`cause`, `AggregateError`); undefined when `e` isn't one. */
export function findUnavailable(e: unknown, depth = 0): Unavailable | undefined {
  if (!(e instanceof Error) || depth > 3) return undefined;
  const code = (e as { code?: unknown }).code;
  if (typeof code === "string" && UNAVAILABLE_SQLSTATE.test(code)) return { error: e, database: true, log: { code, reason: "postgres server can't serve now" } };
  const pgMessage = UNAVAILABLE_PG_MESSAGES.find(([pattern]) => pattern.test(e.message));
  if (pgMessage) return { error: e, database: true, log: { reason: pgMessage[1] } };
  if (typeof code === "string" && SOCKET_CODES.has(code)) return { error: e, database: false, log: { code, reason: "connection failed" } };
  if (e instanceof AggregateError) {
    for (const inner of e.errors) {
      const found = findUnavailable(inner, depth + 1);
      if (found) return found;
    }
  }
  return findUnavailable(e.cause, depth + 1);
}

export const isUnavailable = (e: unknown): boolean => findUnavailable(e) !== undefined;

/** A log-safe description of any failure: `findUnavailable`'s, or only that it was something else. */
export const safeFailureLog = (e: unknown): { code?: string; reason: string } => findUnavailable(e)?.log ?? { reason: "unclassified error" };

/**
 * Answers 503 `internal` (`retryable`, `Retry-After`): "Database unavailable" when the outage is known to be
 * PostgreSQL's (or `database` says so), otherwise "Service temporarily unavailable". Logs at `warn` only the
 * allowlisted code and a fixed description (`Unavailable.log`): never an error message, which (the failure's or one it
 * wraps) could carry connection details.
 */
export function sendUnavailable(req: FastifyRequest, reply: FastifyReply, found: Unavailable, options: { database?: boolean; logMessage?: string } = {}) {
  const database = options.database ?? found.database;
  req.log.warn({ unavailable: found.log }, options.logMessage ?? (database ? "database unavailable" : "dependency unavailable"));
  return reply
    .status(503)
    .header("retry-after", String(RETRY_AFTER_SECONDS))
    .send({ ...envelope("internal", database ? DATABASE_UNAVAILABLE_MESSAGE : SERVICE_UNAVAILABLE_MESSAGE, req.id), retryable: true });
}
