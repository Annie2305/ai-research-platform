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
    "SELECT message FROM session_transcript_entries WHERE session_id = $1 AND status <> 'provisional' ORDER BY seq",
    [sessionId],
  );
  // `attachments` on a user entry is for the UI; the model gets the same references as a text block.
  return rows.map((r) => {
    if (!("attachments" in r.message)) return r.message;
    const { attachments: _attachments, ...message } = r.message;
    return message as StoredMessage;
  });
}

/** Repairs every finished interrupted run in a session, plus an optional current run before it is terminalized. */
export async function repairInterruptedTurns(tx: Queryable, sessionId: string, current?: { runId: string; reason: string }): Promise<void> {
    // Admission also locks this row, so a repair is complete before a new user entry can be appended.
    await tx.query("SELECT id FROM chat_sessions WHERE id = $1 FOR UPDATE", [sessionId]);
    const candidates = await tx.query<{ id: string; failure_code: string | null; status: string }>(
      `SELECT r.id, r.failure_code, r.status FROM agent_runs r
       WHERE r.session_id = $1 AND (r.status IN ('failed', 'cancelled') OR r.id = $2)
       AND EXISTS (SELECT 1 FROM session_transcript_entries e WHERE e.run_id = r.id AND e.entry_kind = 'user')
       AND NOT EXISTS (SELECT 1 FROM session_transcript_entries e WHERE e.run_id = r.id AND e.entry_kind = 'platform_interruption')
       ORDER BY r.created_at, r.id`,
      [sessionId, current?.runId ?? null],
    );
    for (const run of candidates.rows) {
      const entries = await tx.query<{ seq: string; turn_index: number; entry_kind: EntryKind; status: EntryStatus; message: StoredMessage }>(
        "SELECT seq, turn_index, entry_kind, status, message FROM session_transcript_entries WHERE run_id = $1 ORDER BY seq",
        [run.id],
      );
      const existingToolResults = new Set(entries.rows.filter((r) => r.entry_kind === "tool_result").map((r) => String(r.message.toolCallId)));
      // Pi drops errored and aborted assistant messages from provider requests (pi-ai transformMessages), so a
      // synthetic result for one of their tool calls would reach the provider as an orphan tool result.
      const replayable = entries.rows.filter((r) => r.entry_kind === "assistant" && r.message.stopReason !== "error" && r.message.stopReason !== "aborted");
      for (const entry of replayable) {
        const blocks = Array.isArray(entry.message.content) ? entry.message.content as Array<Record<string, unknown>> : [];
        for (const block of blocks.filter((b) => b.type === "toolCall")) {
          const callId = String(block.id ?? "");
          if (!callId || existingToolResults.has(callId)) continue;
          const execution = await tx.query<{ id: string; status: string; result_summary: Record<string, unknown> | null }>(
            "SELECT id, status, result_summary FROM tool_executions WHERE agent_run_id = $1 AND tool_call_id = $2",
            [run.id, callId],
          );
          const record = execution.rows[0];
          const resultText = record?.status === "succeeded"
            ? `Tool completed before the interruption. ${JSON.stringify(record.result_summary ?? {})}`
            : record?.status === "started"
              ? `Tool outcome is unknown after interruption; see tool execution ${record.id}.`
              : record
                ? `Tool ended with status ${record.status}; see tool execution ${record.id}.`
                : "Tool was not executed because the run was interrupted.";
          await appendEntry(tx, {
            sessionId,
            runId: run.id,
            turnIndex: entry.turn_index,
            kind: "tool_result",
            status: "repaired",
            message: {
              role: "toolResult",
              toolCallId: callId,
              toolName: String(block.name ?? "unknown"),
              content: [{ type: "text", text: resultText }],
              isError: true,
              details: { repaired: true, tool_execution_id: record?.id ?? null },
              timestamp: Date.now(),
            },
          });
          existingToolResults.add(callId);
        }
      }
      // A tool still marked started can't finish any more: the run is over.
      await tx.query("UPDATE tool_executions SET status = 'interrupted', ended_at = now() WHERE agent_run_id = $1 AND status = 'started'", [run.id]);
      const reason = current?.runId === run.id ? current.reason : run.failure_code ?? run.status;
      const turnIndex = Math.max(0, ...entries.rows.map((entry) => entry.turn_index));
      await appendEntry(tx, {
        sessionId,
        runId: run.id,
        turnIndex,
        kind: "platform_interruption",
        status: "repaired",
        message: {
          role: "custom",
          customType: "platform_interruption",
          content: [{ type: "text", text: `The previous turn was interrupted (${reason}). Continue from the user's latest message without repeating actions whose outcome is unknown.` }],
          timestamp: Date.now(),
        },
      });
      await tx.query("UPDATE session_transcript_entries SET status = 'repaired' WHERE run_id = $1 AND status = 'provisional'", [run.id]);
    }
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
