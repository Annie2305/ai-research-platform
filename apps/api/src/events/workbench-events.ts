import type { WorkbenchEvent } from "@arp/shared-types";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { EVENT_FIELD, STREAM_ID } from "../agent/redis.ts";
import { authorize } from "../workbench/authorization.ts";

/**
 * Workbench event stream (streamWorkbenchEvents, PR-5.7; ADR-008 transport). Publishers append to one Redis Stream per
 * workbench, trimmed to about `MAX_EVENTS` entries and expiring when idle; the SSE relay reads it with XREAD. Events
 * never carry content: IDs, paths, statuses. Redis is never the record: a lost event costs a re-list, nothing else.
 *
 * Since ticket 22 the job-worker publishes `job_status_changed` and `file_version_created` for simulation outputs, and
 * since ticket 27 for Python executions (`type: python_execution`) and their outputs and log.
 */

export const workbenchEventsKey = (workbenchId: string) => `workbench-events:${workbenchId}`;
const MAX_EVENTS = 1000;
const RETENTION_SECONDS = 7 * 24 * 3600;
const BLOCK_MS = 5_000;
const KEEPALIVE_MS = 15_000;

export type WorkbenchEventType = NonNullable<WorkbenchEvent["type"]>;

export class WorkbenchEvents {
  constructor(private readonly redis: Redis) {}

  async publish(workbenchId: string, type: WorkbenchEventType, data: Record<string, unknown>): Promise<string | null> {
    const key = workbenchEventsKey(workbenchId);
    const event: WorkbenchEvent = { type, workbench_id: workbenchId, data };
    const results = await this.redis.multi().xadd(key, "MAXLEN", "~", MAX_EVENTS, "*", EVENT_FIELD, JSON.stringify(event)).expire(key, RETENTION_SECONDS).exec();
    const id = results?.[0]?.[1];
    return typeof id === "string" ? id : null;
  }
}

/** An active account that can still read the workbench. */
async function stillAllowed(pool: pg.Pool, userId: string, workbenchId: string): Promise<boolean> {
  const user = (await pool.query<{ status: string }>("SELECT status FROM users WHERE id = $1", [userId])).rows[0];
  if (user?.status !== "active") return false;
  return authorize(pool, userId, workbenchId, "workbench.read").then(() => true, () => false);
}

/**
 * The SSE relay. Without `Last-Event-ID` it starts at the newest event. A `Last-Event-ID` that is still in the stream
 * resumes right after it; any other (trimmed, expired, never issued) gets one `cursor_expired` event and the response
 * ends, so the client re-lists. The account's status and membership are re-checked before every delivered batch. Disconnects only stop the reader.
 */
export async function streamWorkbenchEvents(deps: { pool: pg.Pool; redis: Redis }, req: FastifyRequest<{ Params: { workbenchId: string } }>, reply: FastifyReply, userId: string) {
  const { workbenchId } = req.params;
  await authorize(deps.pool, userId, workbenchId, "workbench.read"); // not_found before any stream bytes
  const lastEventId = typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"].trim() : "";
  const key = workbenchEventsKey(workbenchId);

  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-request-id": req.id,
  });
  res.write("retry: 1000\n\n");

  const conn = deps.redis.duplicate({ connectionName: `arp-wb-sse-${workbenchId}` });
  conn.on("error", () => undefined);
  let open = true;
  const keepalive = setInterval(() => open && res.write(": keepalive\n\n"), KEEPALIVE_MS);
  const finish = () => {
    if (!open) return;
    open = false;
    clearInterval(keepalive);
    conn.disconnect();
    res.end();
  };
  res.on("close", finish);
  if (req.raw.destroyed || res.destroyed) finish();
  const write = (id: string | null, event: WorkbenchEvent) => {
    if (open) res.write(`${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    let cursor: string;
    if (lastEventId) {
      const known = STREAM_ID.test(lastEventId) && (await conn.xrange(key, lastEventId, lastEventId)).length === 1;
      if (!known) {
        write(null, { type: "cursor_expired", workbench_id: workbenchId, data: {} });
        return finish();
      }
      cursor = lastEventId;
    } else {
      const newest = await conn.xrevrange(key, "+", "-", "COUNT", 1);
      cursor = newest[0]?.[0] ?? "0-0";
    }
    while (open) {
      const result = (await conn.xread("COUNT", 200, "BLOCK", BLOCK_MS, "STREAMS", key, cursor)) as [string, [string, string[]][]][] | null;
      if (!open) return;
      if (!result) continue;
      // The account can be disabled and the membership revoked while a long-lived stream is open (I-6).
      if (!await stillAllowed(deps.pool, userId, workbenchId)) return finish();
      for (const [, entries] of result) {
        for (const [id, fields] of entries) {
          cursor = id;
          const raw = fields[fields.indexOf(EVENT_FIELD) + 1];
          if (raw !== undefined) write(id, JSON.parse(raw) as WorkbenchEvent);
        }
      }
    }
  } catch (e) {
    if (open) req.log.warn({ err: e, workbench_id: workbenchId }, "workbench event stream ended with an error");
    finish(); // the client reconnects with Last-Event-ID
  }
}
