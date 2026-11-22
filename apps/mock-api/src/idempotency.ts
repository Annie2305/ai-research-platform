import type { IncomingMessage } from "node:http";
import { differingFields, fieldDigests, IDEMPOTENCY_KEY_TTL_SECONDS, IN_PROGRESS_MESSAGE, keyReusedMessage } from "@arp/shared-types/idempotency";
import { ValidationFailed } from "./errors.ts";

/**
 * `Idempotency-Key` in the mock, with the real API's semantics (ticket 38; contract `info.description`): per user and
 * operation; a successful result is replayed (same status, same JSON text) for 24 hours; another request with the key
 * is 422 `idempotency_key_reused` naming what differed; while the first runs, 409 `idempotency_request_in_progress`;
 * a failed request keeps nothing; a replay runs the route's access check again first. Expired entries are purged on
 * every idempotent request. Messages come from `@arp/shared-types/idempotency`, shared with the real API.
 */

export class IdempotencyInProgress extends Error {
  constructor() { super(IN_PROGRESS_MESSAGE); }
}
export class IdempotencyKeyReused extends Error {
  constructor(operation: string, readonly fields: string[]) { super(keyReusedMessage(operation, fields)); }
}

type Target = Record<string, unknown>;
type Entry = { running: true } | { running: false; fields: Record<string, string>; status: number; text: string; target: Target; expires: number };

export interface MockOperation {
  operation: string;
  status: number;
  /** Reads the request and performs the effect. */
  run: () => Promise<{ body: unknown; fields: Record<string, unknown>; target: Target }>;
  /** Reads the request's fields only (a repeat of a finished request). */
  fields: () => Promise<Record<string, unknown>>;
  /** The route's access check against the stored target, before a replay compares anything and again after reading the body. */
  authorize: (target: Target) => void | Promise<void>;
}

/** The mock's digest key: synthetic data only. */
const SECRET = "arp-mock-idempotency";

export class MockIdempotency {
  private readonly entries = new Map<string, Entry>();

  /** Drops finished results past their expiry. */
  purge(now = Date.now()): void {
    for (const [id, e] of this.entries) if (!e.running && e.expires <= now) this.entries.delete(id);
  }

  /** How many keys are held (tests). */
  get size(): number { return this.entries.size; }

  /** Returns the status and JSON text to send. */
  async run(req: IncomingMessage, userId: string, op: MockOperation): Promise<{ status: number; text: string }> {
    const raw = req.headers["idempotency-key"];
    if (raw === undefined) {
      const { body } = await op.run();
      return { status: op.status, text: JSON.stringify(body) };
    }
    const key = Array.isArray(raw) ? raw[0]! : raw;
    // Like the real API's header schema.
    if (Array.isArray(raw) || key.length < 8 || key.length > 128) {
      throw new ValidationFailed("Request is invalid", { issues: [{ at: "idempotency-key", problem: "must be 8 to 128 characters" }] });
    }
    this.purge();
    const id = `${userId}\u0000${op.operation}\u0000${key}`;
    const digest = (fields: Record<string, unknown>) => fieldDigests(fields, { user: userId, operation: op.operation, key }, SECRET);
    const entry = this.entries.get(id);
    if (entry) {
      if (entry.running) throw new IdempotencyInProgress();
      await op.authorize(entry.target);
      const differ = differingFields(entry.fields, digest(await op.fields()));
      await op.authorize(entry.target); // access may have changed while the body was read
      if (differ.length) throw new IdempotencyKeyReused(op.operation, differ);
      return { status: entry.status, text: entry.text };
    }
    this.entries.set(id, { running: true });
    try {
      const { body, fields, target } = await op.run();
      const text = JSON.stringify(body);
      this.entries.set(id, { running: false, fields: digest(fields), status: op.status, text, target, expires: Date.now() + IDEMPOTENCY_KEY_TTL_SECONDS * 1000 });
      return { status: op.status, text };
    } catch (e) {
      this.entries.delete(id);
      throw e;
    }
  }
}
