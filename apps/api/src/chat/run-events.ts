import type { RunEvent } from "@arp/shared-types";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { EVENT_FIELD, runEventsKey, STREAM_ID } from "../agent/redis.ts";
import { TERMINAL, type Chat } from "./chat.ts";

/**
 * SSE relay for a run's events (streamAgentRunEvents; ADR-008, PR-3.5b).
 *
 * The worker appends RunEvents to the run's Redis Stream; this reads them with XREAD and writes them as SSE, with
 * the stream entry ID as each event's `id`. The stream is never trimmed while it exists, and it expires as a whole
 * (life of the run plus `RUN_EVENTS_RETENTION_SECONDS`), so:
 *
 * - **Replay without gaps.** A `Last-Event-ID` that is an entry of the stream resumes right after it.
 * - **Expired or unknown cursor.** A `Last-Event-ID` that isn't an entry of the stream (expired with the stream, never
 *   issued, or malformed), or no cursor once a finished run's stream has expired, gets one `cursor_expired` event
 *   carrying the persisted run state (`data.run`, the same object as getAgentRun), and the response ends. The client
 *   rebuilds its view from the persisted transcript.
 * - **Disconnects never cancel the run** (PR-3.5a): closing the connection only stops this reader.
 *
 * Each connection uses its own Redis connection, because XREAD BLOCK holds it.
 */

const TERMINAL_EVENTS = new Set(["run_finished", "run_failed", "run_cancelled"]);
const BLOCK_MS = 5_000;
const KEEPALIVE_MS = 15_000;

export interface RunEventsDeps {
  chat: Chat;
  redis: Redis;
}

export async function streamRunEvents(deps: RunEventsDeps, req: FastifyRequest<{ Params: { runId: string } }>, reply: FastifyReply, userId: string) {
  const { runId } = req.params;
  const run = await deps.chat.ownRun(userId, runId); // not_found before any stream bytes
  const lastEventId = typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"].trim() : "";
  const key = runEventsKey(runId);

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

  const conn = deps.redis.duplicate({ connectionName: `arp-sse-${runId}` });
  conn.on("error", () => undefined); // reported through the failed command below
  let open = true;
  const keepalive = setInterval(() => open && res.write(": keepalive\n\n"), KEEPALIVE_MS);
  const finish = () => {
    if (!open) return;
    open = false;
    clearInterval(keepalive);
    conn.disconnect();
    res.end();
  };
  res.on("close", finish); // response socket closure stops only this reader
  if (req.raw.destroyed || res.destroyed) finish();

  const write = (id: string | null, event: RunEvent) => {
    if (open) res.write(`${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
  };
  const expired = async () => {
    const detail = await deps.chat.getRun(userId, runId).catch(() => null);
    write(null, { type: "cursor_expired", run_id: runId, data: detail ? { run: detail } : {} });
    finish();
  };

  try {
    let cursor = "0-0";
    if (lastEventId) {
      const known = STREAM_ID.test(lastEventId) && (await conn.xrange(key, lastEventId, lastEventId)).length === 1;
      if (!known) return await expired();
      cursor = lastEventId;
    } else if (TERMINAL.includes(run.status) && !(await conn.exists(key))) {
      return await expired();
    }

    while (open) {
      const result = (await conn.xread("COUNT", 200, "BLOCK", BLOCK_MS, "STREAMS", key, cursor)) as [string, [string, string[]][]][] | null;
      if (!open) return;
      if (!result) {
        // Nothing new. A finished run whose stream is gone (or fully delivered) has nothing more to send.
        if (TERMINAL.includes(await deps.chat.runStatus(runId))) {
          if (!(await conn.exists(key))) return await expired();
          const tail = await conn.xrange(key, `(${cursor}`, "+", "COUNT", 1);
          if (tail.length === 0) {
            const current = cursor === "0-0" ? [] : await conn.xrange(key, cursor, cursor);
            const raw = current[0]?.[1]?.[current[0]![1].indexOf(EVENT_FIELD) + 1];
            const currentEvent = raw ? JSON.parse(raw) as RunEvent : null;
            return currentEvent && TERMINAL_EVENTS.has(currentEvent.type) ? finish() : await expired();
          }
        }
        continue;
      }
      try {
        await deps.chat.ownRun(userId, runId); // membership can be revoked while a long-lived stream is open
      } catch {
        return finish();
      }
      for (const [, entries] of result) {
        for (const [id, fields] of entries) {
          cursor = id;
          const raw = fields[fields.indexOf(EVENT_FIELD) + 1];
          if (raw === undefined) continue;
          const event = JSON.parse(raw) as RunEvent;
          write(id, event);
          if (TERMINAL_EVENTS.has(event.type)) return finish();
        }
      }
    }
  } catch (e) {
    if (open) req.log.warn({ err: e, run_id: runId }, "run event stream ended with an error");
    if (open && TERMINAL.includes(await deps.chat.runStatus(runId).catch(() => "running" as never))) await expired();
    else finish(); // the client reconnects with Last-Event-ID
  }
}
