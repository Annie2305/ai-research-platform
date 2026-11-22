import { createHash, createHmac } from "node:crypto";

/**
 * `Idempotency-Key` semantics shared by the real API and the mock (AR-11.4, ticket 38; contract `info.description`).
 * Server-only (node:crypto). A request is fingerprinted field by field (path parameters, body fields, file bytes by
 * SHA-256), so a key reused for a different request can say exactly which fields differed, without storing the values.
 * Each digest is an HMAC over the key's scope (user, operation, key) and the field, so equal inputs give different
 * digests across users and keys, and without the server's secret a database export can't confirm a guessed value.
 */

/** How long a finished request's result is kept for replay. */
export const IDEMPOTENCY_KEY_TTL_SECONDS = 24 * 60 * 60;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** JSON with object keys sorted at every level, so `{a, b}` and `{b, a}` fingerprint the same. */
function canonical(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  // NaN and ±Infinity would serialise as null, colliding with an absent field: refuse them.
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("idempotency fields must be finite numbers");
  return JSON.stringify(value);
}

/** Who the key belongs to: digests are bound to it. */
export interface IdempotencyScope { user: string; operation: string; key: string }

/**
 * One HMAC-SHA256 per request field (keyed with `secret`, over the scope, the field name and its canonical value); an
 * absent field (undefined) counts as null.
 */
export function fieldDigests(fields: Record<string, unknown>, scope: IdempotencyScope, secret: string): Record<string, string> {
  const prefix = canonical([scope.user, scope.operation, scope.key]);
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, createHmac("sha256", secret).update(`${prefix}\u0000${JSON.stringify(name)}\u0000${canonical(value)}`).digest("hex")]));
}

/** The whole request's fingerprint (stored as `request_sha256`). */
export const requestDigest = (digests: Record<string, string>) => sha256(canonical(digests));

/** The fields whose digests differ (or that only one request has), sorted. */
export function differingFields(stored: Record<string, string>, now: Record<string, string>): string[] {
  return [...new Set([...Object.keys(stored), ...Object.keys(now)])].filter((f) => stored[f] !== now[f]).sort();
}

const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** 422 `idempotency_key_reused`: what differed from the request that first used the key. */
export function keyReusedMessage(operation: string, fields: string[]): string {
  const what = fields.length ? `${list(fields)} ${fields.length === 1 ? "differs" : "differ"}` : "the request differs";
  return `This Idempotency-Key was already used for a different ${operation} request (${what}). Use a new key for a new request.`;
}

/** 409 `idempotency_request_in_progress`. */
export const IN_PROGRESS_MESSAGE = "The first request with this Idempotency-Key is still running. Retry later to get its result.";
