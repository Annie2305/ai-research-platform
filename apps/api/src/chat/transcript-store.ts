import type pg from "pg";
import { toJsonb } from "../db/jsonb.ts";
import { uuidv7 } from "../ids.ts";

/**
 * The session transcript store (ADR-013, pi-integration §6, data-model §4).
 *
 * One row per pi-agent-core `AgentMessage`, never per token: user, assistant (with its tool calls), tool result,
 * system (tool-change declarations) and, from ticket 11, platform interruption entries. Rows are append-only; the
 * only update is the status transition `provisional → committed | repaired` (enforced by a trigger).
 *
 * Write points (pi-integration §6.2):
 * - the API appends the user entry, `committed`, in the transaction that creates the queued run;
 * - the worker appends each assistant message as `provisional` at `message_end`;
 * - at `turn_end` the worker appends the turn's tool results and commits the turn, in one transaction.
 *
 * `seq` is monotonic per session. Only one writer exists per session at a time: the API writes while it holds the
 * session's single active-run slot (partial unique index), and then only that run's worker writes.
 * Repair of interrupted turns (`repaired`) is ticket 11 and runs before `load` hands the transcript to a new run.
 */

export type EntryKind = "system" | "user" | "assistant" | "tool_result" | "platform_interruption";
export type EntryStatus = "provisional" | "committed" | "repaired";
export type StoredMessage = { role: string } & Record<string, unknown>;

export interface TranscriptRow {
  seq: number;
  run_id: string;
  turn_index: number;
  entry_kind: EntryKind;
  status: EntryStatus;
  message: StoredMessage;
}

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export async function appendEntry(
  db: Queryable,
  entry: { sessionId: string; runId: string; turnIndex: number; kind: EntryKind; status: EntryStatus; message: StoredMessage },
): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `INSERT INTO session_transcript_entries (id, session_id, seq, run_id, turn_index, entry_kind, status, message)
     SELECT $1, $2, COALESCE(MAX(seq), 0) + 1, $3, $4, $5, $6, $7::jsonb FROM session_transcript_entries WHERE session_id = $2
     RETURNING seq`,
    [uuidv7(), entry.sessionId, entry.runId, entry.turnIndex, entry.kind, entry.status, toJsonb(entry.message)],
  );
  return Number(rows[0]!.seq);
}

/** The next turn index of a session: one past the highest stored, or 0 for a new session. */
export async function nextTurnIndex(db: Queryable, sessionId: string): Promise<number> {
  const { rows } = await db.query<{ next: number }>(
    "SELECT COALESCE(MAX(turn_index) + 1, 0)::int AS next FROM session_transcript_entries WHERE session_id = $1",
    [sessionId],
  );
  return rows[0]!.next;
}

/**
 * Turn commit (data-model §9): the turn's tool results are appended and every provisional entry of the turn becomes
 * `committed`, in one transaction.
 */
export async function commitTurn(
  pool: pg.Pool,
  turn: { sessionId: string; runId: string; turnIndex: number; toolResults: StoredMessage[] },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const message of turn.toolResults) {
      await appendEntry(client, { sessionId: turn.sessionId, runId: turn.runId, turnIndex: turn.turnIndex, kind: "tool_result", status: "provisional", message });
    }
    await client.query(
      "UPDATE session_transcript_entries SET status = 'committed' WHERE run_id = $1 AND turn_index = $2 AND status = 'provisional'",
      [turn.runId, turn.turnIndex],
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** The session's messages in order, as handed to a new run. */
export async function loadMessages(db: Queryable, sessionId: string): Promise<StoredMessage[]> {
  const { rows } = await db.query<{ message: StoredMessage }>(
    "SELECT message FROM session_transcript_entries WHERE session_id = $1 ORDER BY seq",
    [sessionId],
  );
  return rows.map((r) => r.message);
}

/**
 * A page of the transcript for the API (getTranscript), keyset on `seq`. System entries are internal (they declare
 * tool changes to the model) and are not part of the contract's `entry_kind`, so they're left out.
 */
export async function listEntries(db: Queryable, sessionId: string, opts: { afterSeq: number; limit: number }): Promise<TranscriptRow[]> {
  const { rows } = await db.query<TranscriptRow & { seq: string }>(
    `SELECT seq, run_id, turn_index, entry_kind, status, message FROM session_transcript_entries
     WHERE session_id = $1 AND seq > $2 AND entry_kind <> 'system' ORDER BY seq LIMIT $3`,
    [sessionId, opts.afterSeq, opts.limit],
  );
  return rows.map((r) => ({ ...r, seq: Number(r.seq) }));
}
