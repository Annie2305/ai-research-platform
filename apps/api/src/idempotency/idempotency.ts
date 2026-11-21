import { createHmac, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { differingFields, fieldDigests, IDEMPOTENCY_KEY_TTL_SECONDS, IN_PROGRESS_MESSAGE, keyReusedMessage, requestDigest } from "@arp/shared-types/idempotency";
import { ApiProblem, envelope } from "../errors.ts";

/**
 * `Idempotency-Key` on creating operations (AR-11.4, ticket 38; data-model §8 `idempotency_keys`).
 *
 * A key belongs to one user and one operation (the contract operationId). The first request claims it with a row whose
 * lease it renews while it runs, so a second request with the key gets 409 `idempotency_request_in_progress` instead of
 * running too; a crashed request's claim lapses after the lease. Effects that run in a transaction call the claim's
 * `guard` inside it: it confirms the claim is still ours and renews it under a row lock, so a lapsed claim can't commit.
 * A successful request stores its per-field digests and its exact response for IDEMPOTENCY_KEY_TTL_SECONDS; a repeat
 * with the same fields gets that response (after the route's access check passes again), one with other fields gets
 * 422 `idempotency_key_reused` naming them. A request that fails before its effect commits deletes its claim, so the same
 * key retries it; one that fails after (`committed()` was called) stores the failure as its result.
 */

/** How long a claim lasts without renewal; the running request renews it every fifth of this. */
export const IDEMPOTENCY_LEASE_SECONDS = 300;

/** The header as every idempotent route validates it (contract `IdempotencyKey`). */
export const idempotencyKeyHeader = { "idempotency-key": { type: "string", minLength: 8, maxLength: 128 } } as const;
export const idempotencyHeaders = { type: "object", properties: idempotencyKeyHeader } as const;

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;
/** A stored result: its status, the exact JSON text sent, and the target whose access a replay checks again. */
interface StoredResponse { status: number; body: string; target: Record<string, unknown> }
export type Claim =
  | { kind: "new"; token: string }
  | { kind: "in_progress" }
  | { kind: "done"; fields: Record<string, string>; response: StoredResponse };

/** Lost the claim inside the effect's transaction: the transaction rolls back and nothing happens. */
const claimLost = () => new ApiProblem(409, "idempotency_request_in_progress", IN_PROGRESS_MESSAGE, undefined, true);

export interface IdempotencyOptions {
  ttlSeconds?: number;
  leaseSeconds?: number;
  /** Keys the per-field digests (HMAC), so stored digests can't confirm guesses about request values. */
  secret?: string;
  /** Waits between attempts to store a result (ms). */
  completeRetryDelays?: readonly number[];
}

export class Idempotency {
  readonly ttlSeconds: number;
  readonly leaseSeconds: number;
  readonly secret: string;
  private readonly completeRetryDelays: readonly number[];
  constructor(private readonly pool: pg.Pool, options: IdempotencyOptions = {}) {
    this.ttlSeconds = options.ttlSeconds ?? IDEMPOTENCY_KEY_TTL_SECONDS;
    this.leaseSeconds = options.leaseSeconds ?? IDEMPOTENCY_LEASE_SECONDS;
    this.secret = options.secret ?? "";
    this.completeRetryDelays = options.completeRetryDelays ?? [50, 250, 1000];
  }

  /**
   * Claims the key, or reports who has it. An expired result or a lapsed claim is taken over. It never queues behind a
   * claim locked by its holder's transaction (`guard`): a row lock not granted at once means the first request is still
   * running (409).
   */
  async claim(user: string, endpoint: string, key: string): Promise<Claim> {
    for (let i = 0; i < 3; i++) {
      const token = randomUUID();
      let won: pg.QueryResult;
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '100ms'");
        won = await client.query(
        `INSERT INTO idempotency_keys(actor_user_id, endpoint, key, owner_token, locked_until, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), now() + make_interval(secs => $6))
         ON CONFLICT (actor_user_id, endpoint, key) DO UPDATE
           SET owner_token = EXCLUDED.owner_token, locked_until = EXCLUDED.locked_until, expires_at = EXCLUDED.expires_at,
               request_sha256 = NULL, request_fields = NULL, response_ref = NULL, created_at = now()
           WHERE idempotency_keys.expires_at <= now()
              OR (idempotency_keys.response_ref IS NULL AND idempotency_keys.locked_until <= now())
         RETURNING owner_token`,
          [user, endpoint, key, token, this.leaseSeconds, this.ttlSeconds],
        );
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        if ((e as { code?: string }).code === "55P03") return { kind: "in_progress" }; // lock_not_available
        throw e;
      } finally {
        client.release();
      }
      if (won.rowCount) return { kind: "new", token };
      const row = (await this.pool.query<{ request_fields: Record<string, string> | null; response_ref: StoredResponse | null }>(
        "SELECT request_fields, response_ref FROM idempotency_keys WHERE actor_user_id = $1 AND endpoint = $2 AND key = $3",
        [user, endpoint, key],
      )).rows[0];
      if (!row) continue; // the claim was released meanwhile: try again
      if (!row.response_ref) return { kind: "in_progress" };
      return { kind: "done", fields: row.request_fields!, response: row.response_ref };
    }
    return { kind: "in_progress" };
  }

  /** Renews the claim (and keeps its expiry past the lease). False when it isn't ours any more. */
  async renew(db: Queryable, token: string, lock = false): Promise<boolean> {
    const r = await db.query(
      // clock_timestamp(), not now(): inside a long transaction now() is when it began, which would shorten the lease.
      `UPDATE idempotency_keys SET locked_until = greatest(locked_until, clock_timestamp() + make_interval(secs => $2)),
              expires_at = greatest(expires_at, clock_timestamp() + make_interval(secs => $2 * 2))
        WHERE owner_token = $1 AND response_ref IS NULL${lock ? " RETURNING 1" : ""}`,
      [token, this.leaseSeconds],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Renews the claim while the request runs; call the returned function when it ends. */
  hold(token: string): () => void {
    const timer = setInterval(() => void this.renew(this.pool, token).catch(() => undefined), (this.leaseSeconds * 1000) / 5);
    timer.unref();
    return () => clearInterval(timer);
  }

  /**
   * Inside an effect's transaction: confirms the claim is still ours and renews it. The UPDATE keeps the row locked until
   * the transaction ends, so the claim can't be taken over between this check and the commit.
   */
  async guard(tx: Queryable, token: string): Promise<void> {
    if (!(await this.renew(tx, token, true))) throw claimLost();
  }

  /** Stores the response for replay. False when the claim was lost (lapsed and taken over). */
  async complete(user: string, endpoint: string, key: string, token: string, digests: Record<string, string>, response: StoredResponse): Promise<boolean> {
    const done = await this.pool.query(
      `UPDATE idempotency_keys SET request_fields = $5, request_sha256 = $6, response_ref = $7, owner_token = NULL, locked_until = NULL,
              expires_at = clock_timestamp() + make_interval(secs => $8)
        WHERE actor_user_id = $1 AND endpoint = $2 AND key = $3 AND owner_token = $4`,
      [user, endpoint, key, token, JSON.stringify(digests), requestDigest(digests), JSON.stringify(response), this.ttlSeconds],
    );
    return (done.rowCount ?? 0) > 0;
  }

  /** `complete`, retried. If it never succeeds, the claim is held until the key expires: a retry gets 409, never a rerun. */
  async completeOrHold(log: FastifyRequest["log"], user: string, endpoint: string, key: string, token: string, digests: Record<string, string>, response: StoredResponse): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!(await this.complete(user, endpoint, key, token, digests, response))) {
          log.error({ operation: endpoint }, "idempotency claim was lost before the result was stored: the effect happened, and a request that took the key over may have repeated it");
        }
        return;
      } catch (err) {
        if (attempt >= this.completeRetryDelays.length) {
          log.error({ err, operation: endpoint }, "idempotency result not stored: holding the key until it expires");
          await this.holdUntilExpiry(log, token);
          return;
        }
        await new Promise((ok) => setTimeout(ok, this.completeRetryDelays[attempt]));
      }
    }
  }

  /** Keeps the claim until the key expires, so every retry gets 409 rather than repeating a committed effect. */
  async holdUntilExpiry(log: FastifyRequest["log"], token: string): Promise<void> {
    await this.pool
      .query("UPDATE idempotency_keys SET locked_until = expires_at WHERE owner_token = $1 AND response_ref IS NULL", [token])
      .catch((e: unknown) => log.error({ err: e }, "idempotency key could not be held; its claim lapses after the lease"));
  }

  /** Gives the key back after a failure, so a retry with it runs again. */
  async release(user: string, endpoint: string, key: string, token: string): Promise<void> {
    await this.pool.query("DELETE FROM idempotency_keys WHERE actor_user_id = $1 AND endpoint = $2 AND key = $3 AND owner_token = $4", [user, endpoint, key, token]);
  }
}

/** The digest secret for a deployment, derived from its HMAC secret with domain separation. */
export const idempotencySecret = (serverSecret: string) => createHmac("sha256", serverSecret).update("arp idempotency field digests v1").digest("hex");

/** Removes results past their expiry (the job-worker calls it each pass); lapsed claims go once they expire too. */
export async function purgeExpiredIdempotencyKeys(pool: pg.Pool): Promise<number> {
  return (await pool.query("DELETE FROM idempotency_keys WHERE expires_at < now()")).rowCount ?? 0;
}

/** What an effect gets from its claim. Both are no-ops without an Idempotency-Key. */
export interface ClaimHooks {
  /** Call inside the effect's transaction, before it commits: refuses (409) if the claim was lost. */
  guard: (tx: Queryable) => Promise<void>;
  /** Call once the durable effect has committed: a later failure is then stored as the result, not retried. */
  committed: () => void;
}
const NO_HOOKS: ClaimHooks = { guard: async () => {}, committed: () => {} };

export interface IdempotentOperation {
  /** The contract operationId: the key's scope, and the name in error messages. */
  operation: string;
  /** The success status (201, 202). */
  status: number;
  /**
   * Performs the effect; returns the response body, the request's fields (path parameters, body fields, bytes as
   * SHA-256) and optionally the target (when it's known only afterwards, like a created workbench's ID).
   */
  run: (hooks: ClaimHooks) => Promise<{ body: unknown; fields: Record<string, unknown>; target?: Record<string, unknown> }>;
  /** What the request acts on (from the request); stored with the result for the replay's access check. */
  target: Record<string, unknown>;
  /** A streamed body: a replay checks access again after reading and hashing it. */
  streamed?: boolean;
  /** The same fields without the effect, for a repeat of a finished request (a streamed body is read and hashed), validated as `run` validates them. */
  fields: () => Promise<Record<string, unknown>>;
  /**
   * The route's access check against the stored result's target, run before a replay compares anything (throws
   * 404/403 as the route would, so a caller who lost access learns nothing about the first request).
   */
  authorize: (target: Record<string, unknown>) => Promise<void>;
}

/** What to answer: a fresh result (serialised by Fastify) or a stored one (the exact JSON text first sent). */
export type IdempotentResult = { status: number; body: unknown } | { status: number; text: string };

/**
 * Runs an operation, honouring `Idempotency-Key` when the request has one, and returns what to send (nothing is sent
 * here, so a streamed route can finish with its body before answering).
 */
export async function runIdempotent(idempotency: Idempotency, req: FastifyRequest, op: IdempotentOperation): Promise<IdempotentResult> {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string") return { status: op.status, body: (await op.run(NO_HOOKS)).body };
  const user = req.principal!.id;
  const scope = { user, operation: op.operation, key };
  const digest = (fields: Record<string, unknown>) => fieldDigests(fields, scope, idempotency.secret);
  const claim = await idempotency.claim(user, op.operation, key);
  if (claim.kind === "in_progress") throw new ApiProblem(409, "idempotency_request_in_progress", IN_PROGRESS_MESSAGE, undefined, true);
  if (claim.kind === "done") {
    const target = claim.response.target ?? op.target;
    await op.authorize(target);
    const differ = differingFields(claim.fields, digest(await op.fields()));
    // Reading a streamed body takes time: access may have changed meanwhile.
    if (op.streamed) await op.authorize(target);
    if (differ.length) throw new ApiProblem(422, "idempotency_key_reused", keyReusedMessage(op.operation, differ), { fields: differ });
    return { status: claim.response.status, text: claim.response.body };
  }
  const { token } = claim;
  const stop = idempotency.hold(token);
  let committed = false;
  let fields: Record<string, unknown> | undefined;
  let response: StoredResponse;
  try {
    const result = await op.run({ guard: (tx) => idempotency.guard(tx, token), committed: () => { committed = true; } });
    fields = result.fields;
    response = { status: op.status, body: JSON.stringify(result.body), target: result.target ?? op.target };
  } catch (e) {
    stop();
    if (!committed) {
      await idempotency.release(user, op.operation, key, token).catch((err: unknown) => req.log.error({ err }, "idempotency key release failed"));
      throw e;
    }
    // The effect is durable; this failure is the request's outcome, so a retry replays it instead of repeating the effect.
    const problem = e instanceof ApiProblem ? e : new ApiProblem(500, "internal", "Internal error");
    if (!(e instanceof ApiProblem)) req.log.error({ err: e }, "unhandled error after an idempotent effect committed");
    const body = envelope(problem.code, problem.message, req.id, problem.details);
    response = { status: problem.status, body: JSON.stringify(problem.retryable === undefined ? body : { ...body, retryable: problem.retryable }), target: op.target };
    // JSON routes know their fields without re-reading; a streamed body can't be read twice, so its key is held instead.
    fields = await op.fields().catch(() => undefined);
    if (!fields) {
      await idempotency.holdUntilExpiry(req.log, token);
      return { status: response.status, text: response.body };
    }
  }
  stop();
  await idempotency.completeOrHold(req.log, user, op.operation, key, token, digest(fields), response);
  return { status: response.status, text: response.body };
}

export function sendResult(reply: FastifyReply, result: IdempotentResult): FastifyReply {
  if ("text" in result) return reply.status(result.status).type("application/json; charset=utf-8").send(result.text);
  return reply.status(result.status).send(result.body);
}

export const sendIdempotent = async (idempotency: Idempotency, req: FastifyRequest, reply: FastifyReply, op: IdempotentOperation) =>
  sendResult(reply, await runIdempotent(idempotency, req, op));

/** For JSON routes, whose fields are known before the effect. */
export const jsonOperation = (
  operation: string,
  status: number,
  fields: Record<string, unknown>,
  target: Record<string, unknown>,
  authorize: IdempotentOperation["authorize"],
  effect: (hooks: ClaimHooks) => Promise<unknown>,
  /** The target once the effect is done (a created resource), when it differs from `target`. */
  targetOf?: (body: unknown) => Record<string, unknown>,
): IdempotentOperation => ({
  operation,
  status,
  target,
  run: async (hooks) => {
    const body = await effect(hooks);
    return { body, fields, target: targetOf?.(body) };
  },
  fields: async () => fields,
  authorize,
});
