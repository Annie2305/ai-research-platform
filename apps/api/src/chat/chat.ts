import type { AgentRun, Session, TranscriptEntry } from "@arp/shared-types";
import type { Queue } from "bullmq";
import type pg from "pg";
import type { Redis } from "ioredis";
import { loadRunConfiguration, RunConfigError } from "../agent-config/agent-config.ts";
import { loadLibraryCaps, type LibraryCaps } from "../library/caps.ts";
import { type ModelPolicy } from "../catalog/model-policy.ts";
import { enqueueAgentRun, type AgentRunJob } from "../agent/redis.ts";
import { safeText } from "../db/jsonb.ts";
import { inTransaction } from "../db/pool.ts";
import { ApiProblem, notFound, validationFailed } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "../workbench/authorization.ts";
import { appendEntry, listEntries, nextTurnIndex, repairInterruptedTurns } from "./transcript-store.ts";
import { recordEdges, type Edge } from "../lineage/lineage.ts";

/** A chat attachment pinned to an immutable file version (PR-3.4), as stored on the user transcript entry. */
export interface Attachment { version_id: string; file_id: string; version: number; name: string; path: string; media_type: string; size: number; sha256: string }

/** What the model sees for the attachments: logical paths and IDs it can pass to `read_file`, never storage details. */
export function attachmentNote(attachments: Attachment[]): string {
  return [
    "Attached files (pinned versions; read them with read_file using file_id and version):",
    ...attachments.map((a) => `- ${a.path} — file_id ${a.file_id}, version ${a.version} (version_id ${a.version_id}, ${a.media_type}, ${a.size} bytes, sha256 ${a.sha256})`),
  ].join("\n");
}

/**
 * Chat sessions and agent runs (PR-3.1 to PR-3.5a, ADR-013, ADR-022).
 *
 * - A session belongs to its creator and is invisible to everyone else, members included (PR-3.2): `not_found`.
 *   The creator must also still be a member of the workbench; access is re-checked on every request (I-6).
 * - Sending a message creates a `queued` run and the user transcript entry in one transaction, then adds the run to
 *   the agent queue. The API never runs the agent loop (ADR-001).
 * - At most one active run per session is enforced by PostgreSQL (partial unique index); a violation is `run_active`.
 */

const DEFAULT_TITLE = "New chat";

export type RunStatus = NonNullable<AgentRun["status"]>;
export const TERMINAL: readonly RunStatus[] = ["succeeded", "failed", "cancelled"];

interface SessionRow {
  id: string;
  workbench_id: string;
  title: string;
  created_at: Date;
  active_run_id: string | null;
  last_usage: Record<string, unknown> | null;
}

export interface RunRow {
  id: string;
  session_id: string;
  workbench_id: string;
  user_id: string;
  agent_config_version_id: string | null;
  status: RunStatus;
  failure_code: AgentRun["failure_code"];
  cancel_requested_at: Date | null;
  usage: Record<string, unknown>;
  last_event_cursor: string | null;
  created_at: Date;
  ended_at: Date | null;
}

export type AgentRunDetail = AgentRun & {
  usage: Record<string, unknown>;
  last_event_cursor: string | null;
  tool_executions: { id: string; tool_call_id: string; tool_id: string; tool_version: string; status: string; error_code: string | null }[];
};

const SESSION_COLUMNS = `s.id, s.workbench_id, s.title, s.created_at,
  (SELECT r.id FROM agent_runs r WHERE r.session_id = s.id AND r.status IN ('queued', 'running') LIMIT 1) AS active_run_id,
  (SELECT r.usage FROM agent_runs r WHERE r.session_id = s.id AND r.status IN ('succeeded', 'failed', 'cancelled') AND r.usage ? 'context_window'
       AND (r.usage->>'last_input_tokens')::bigint > 0
     ORDER BY r.ended_at DESC LIMIT 1) AS last_usage`;

function toSession(r: SessionRow): Session {
  const s: Session = { id: r.id, workbench_id: r.workbench_id, title: r.title, active_run_id: r.active_run_id, created_at: r.created_at.toISOString() };
  // Context usage (PR-3.7) from the last finished run; unknown until a run has finished.
  const window = Number(r.last_usage?.context_window);
  if (Number.isFinite(window) && window > 0) s.context = { last_input_tokens: Number(r.last_usage?.last_input_tokens ?? 0), context_window: window };
  return s;
}

export function toRun(r: RunRow): AgentRun {
  const run: AgentRun = {
    id: r.id,
    session_id: r.session_id,
    status: r.status,
    failure_code: r.failure_code ?? null,
    cancel_requested: r.cancel_requested_at !== null,
    created_at: r.created_at.toISOString(),
    ended_at: r.ended_at ? r.ended_at.toISOString() : null,
  };
  // Until configuration snapshots exist (ticket 13) a run has no snapshot; the contract's Uuid isn't nullable.
  if (r.agent_config_version_id) run.agent_config_version_id = r.agent_config_version_id;
  return run;
}

const encodeCursor = (seq: number) => Buffer.from(String(seq), "utf8").toString("base64url");
function decodeCursor(cursor: string): number {
  const seq = Number(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!Number.isSafeInteger(seq) || seq < 0) throw validationFailed("cursor is invalid", { field: "cursor" });
  return seq;
}

function sessionTitle(title: string | undefined): string {
  if (title === undefined) return DEFAULT_TITLE;
  const trimmed = safeText(title).trim().replace(/\s+/g, " ");
  if (trimmed.length > 200) throw validationFailed("title must be at most 200 characters", { field: "title" });
  return trimmed || DEFAULT_TITLE;
}

const isUniqueViolation = (e: unknown, constraint: string) =>
  typeof e === "object" && e !== null && (e as { code?: string }).code === "23505" && (e as { constraint?: string }).constraint === constraint;

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export class Chat {
  constructor(
    private readonly pool: pg.Pool,
    private readonly queue: Queue<AgentRunJob>,
    private readonly redis?: Redis,
    private readonly modelPolicy?: ModelPolicy,
    private readonly libraryCaps: LibraryCaps = loadLibraryCaps(),
  ) {}

  /**
   * The workbench's current snapshot and the limits of its model (ADR-014, ADR-019). The run records this exact
   * version. A workbench without a valid configuration can't start runs (`config_invalid`).
   */
  private async runConfiguration(tx: pg.PoolClient, workbenchId: string) {
    const { rows } = await tx.query<{ version_id: string | null; pi_model: Record<string, unknown> | null; status: string | null; max_output_tokens: string | null }>(
      `SELECT w.current_agent_config_version_id AS version_id, e.pi_model, e.status, v.snapshot -> 'parameters' ->> 'max_output_tokens' AS max_output_tokens
       FROM workbenches w
       LEFT JOIN agent_config_versions v ON v.id = w.current_agent_config_version_id
       LEFT JOIN model_catalog_entries e ON e.id = (v.snapshot -> 'model' ->> 'catalog_entry_id')::uuid
       WHERE w.id = $1`,
      [workbenchId],
    );
    const r = rows[0];
    if (!r?.version_id || !r.pi_model) {
      throw new ApiProblem(422, "config_invalid", "This workbench has no agent configuration yet; an owner must save one", { problems: ["no agent configuration"] });
    }
    try {
      // Revalidate the exact snapshot before creating a run, including scope, withdrawal and first-turn context.
      const config = await loadRunConfiguration(tx, this.modelPolicy ?? { development: true, allowedOrigins: null }, r.version_id, this.libraryCaps);
      return {
        versionId: r.version_id,
        contextWindow: Number(config.entry.pi_model.contextWindow),
        maxOutputTokens: config.usage.outputReserveTokens,
        fixedInputTokens: config.usage.fixedInputTokens,
      };
    } catch (e) {
      if (!(e instanceof RunConfigError)) throw e;
      throw new ApiProblem(422, "config_invalid", "The workbench's agent configuration can't be used; an owner must save a valid one", { problems: [e.message] });
    }
  }

  // ---------------------------------------------------------------- sessions
  async listSessions(userId: string, workbenchId: string): Promise<Session[]> {
    await authorize(this.pool, userId, workbenchId, "workbench.read");
    const { rows } = await this.pool.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM chat_sessions s
       WHERE s.workbench_id = $1 AND s.user_id = $2 AND s.archived_at IS NULL ORDER BY s.created_at DESC, s.id DESC`,
      [workbenchId, userId],
    );
    return rows.map(toSession);
  }

  /**
   * Idempotency-Key hooks (ticket 38): `guard` inside the insert's transaction; `committed` once it has committed, so a
   * failing follow-up read is stored as the key's result instead of letting a retry create a second session.
   */
  async createSession(
    userId: string, workbenchId: string, title: string | undefined,
    hooks: { guard?: (tx: Queryable) => Promise<void>; committed?: () => void } = {},
  ): Promise<Session> {
    await authorize(this.pool, userId, workbenchId, "session.create");
    const id = uuidv7();
    await inTransaction(this.pool, async (tx) => {
      await hooks.guard?.(tx);
      await tx.query("INSERT INTO chat_sessions (id, workbench_id, user_id, title) VALUES ($1, $2, $3, $4)", [id, workbenchId, userId, sessionTitle(title)]);
    });
    hooks.committed?.();
    return this.getSession(userId, id);
  }

  /** The access check createSession makes (for replays). */
  async authorizeCreateSession(userId: string, workbenchId: string): Promise<void> {
    await authorize(this.pool, userId, workbenchId, "session.create");
  }

  /** The access checks sendMessage makes before admission (the caller's live session, `agent.run`); for replays. */
  async authorizeSend(userId: string, sessionId: string): Promise<void> {
    const s = await this.ownSession(this.pool, userId, sessionId);
    await authorize(this.pool, userId, s.workbench_id, "agent.run");
  }

  async getSession(userId: string, sessionId: string): Promise<Session> {
    const { rows } = await this.pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM chat_sessions s WHERE s.id = $1`, [
      (await this.ownSession(this.pool, userId, sessionId)).id,
    ]);
    return toSession(rows[0]!);
  }

  async renameSession(userId: string, sessionId: string, title: string): Promise<Session> {
    const s = await this.ownSession(this.pool, userId, sessionId);
    await authorize(this.pool, userId, s.workbench_id, "session.write"); // PR-1.4: a viewer reads their history only
    const trimmed = safeText(title).trim();
    if (trimmed.length < 1 || trimmed.length > 200) throw validationFailed("title must be 1..200 characters", { field: "title" });
    await this.pool.query("UPDATE chat_sessions SET title = $2 WHERE id = $1", [sessionId, trimmed]);
    return this.getSession(userId, sessionId);
  }

  /** Soft delete (contract 0.4.2): transcript and runs are kept. Refused while a run is active. */
  async deleteSession(userId: string, sessionId: string): Promise<void> {
    await inTransaction(this.pool, async (tx) => {
      const s = await this.ownSession(tx, userId, sessionId, true);
      await authorize(tx, userId, s.workbench_id, "session.write");
      const active = await tx.query("SELECT 1 FROM agent_runs WHERE session_id = $1 AND status IN ('queued', 'running')", [sessionId]);
      if (active.rowCount) throw new ApiProblem(409, "run_active", "Cancel the active run before deleting this chat");
      await tx.query("UPDATE chat_sessions SET archived_at = now() WHERE id = $1", [sessionId]);
    });
  }

  async transcript(userId: string, sessionId: string, opts: { cursor?: string | undefined; limit: number }) {
    await this.ownSession(this.pool, userId, sessionId);
    const afterSeq = opts.cursor ? decodeCursor(opts.cursor) : 0;
    const rows = await listEntries(this.pool, sessionId, { afterSeq, limit: opts.limit + 1 });
    const page = rows.slice(0, opts.limit);
    const items: TranscriptEntry[] = page.map((r) => ({
      seq: r.seq,
      run_id: r.run_id,
      turn_index: r.turn_index,
      entry_kind: r.entry_kind as NonNullable<TranscriptEntry["entry_kind"]>,
      status: r.status,
      message: r.message,
    }));
    return { items, next_cursor: rows.length > opts.limit ? encodeCursor(page.at(-1)!.seq) : null };
  }

  /** The creator's live session, or `not_found` (PR-3.2). `forUpdate` locks the session row. */
  private async ownSession(db: Queryable, userId: string, sessionId: string, forUpdate = false): Promise<{ id: string; workbench_id: string; title: string }> {
    if (!isUuid(sessionId)) throw notFound();
    const { rows } = await db.query<{ id: string; workbench_id: string; title: string }>(
      `SELECT id, workbench_id, title FROM chat_sessions WHERE id = $1 AND user_id = $2 AND archived_at IS NULL${forUpdate ? " FOR UPDATE" : ""}`,
      [sessionId, userId],
    );
    const s = rows[0];
    if (!s) throw notFound();
    await authorize(db, userId, s.workbench_id, "workbench.read"); // still a member
    return s;
  }

  // ---------------------------------------------------------------- runs
  /**
   * sendMessage: in one transaction, the queued run (taking the session's single active-run slot) and the user's
   * committed transcript entry; then the run goes onto the agent queue. If the queue can't be reached, the run is
   * failed (`internal`) so the session isn't left blocked, and the caller gets a retryable error.
   */
  async sendMessage(
    userId: string, sessionId: string, text: string, requestId: string, fileRefs: string[] = [],
    /** Idempotency-Key hooks (ticket 38): `guard` inside the transaction; `committed` once the run and message are durable. */
    hooks: { guard?: (tx: Queryable) => Promise<void>; committed?: () => void } = {},
  ): Promise<AgentRun> {
    if (!text.trim()) throw validationFailed("text must not be blank", { field: "text" });
    const refs = [...new Set(fileRefs)];
    if (refs.some((r) => !isUuid(r))) throw validationFailed("file_refs must be file version IDs", { field: "file_refs" });
    const run = await inTransaction(this.pool, async (tx) => {
      const s = await this.ownSession(tx, userId, sessionId, true);
      await hooks.guard?.(tx);
      await tx.query("SELECT id FROM workbenches WHERE id=$1 FOR UPDATE", [s.workbench_id]);
      await authorize(tx, userId, s.workbench_id, "agent.run");
      const active = await tx.query("SELECT 1 FROM agent_runs WHERE session_id = $1 AND status IN ('queued', 'running')", [sessionId]);
      if (active.rowCount) throw new ApiProblem(409, "run_active", "A run is already active in this session; wait for it or cancel it");
      await repairInterruptedTurns(tx, sessionId);
      const config = await this.runConfiguration(tx, s.workbench_id);
      // Attachments must be versions of files in this session's workbench; a guessed ID from elsewhere is refused
      // without saying whether it exists.
      const attachments = refs.length ? (await tx.query<Attachment>(
        `SELECT v.id AS version_id, v.file_id, v.version, f.name, rtrim(folder_path(f.folder_id),'/') || '/' || f.name AS path, v.media_type, v.size, v.sha256
         FROM file_versions v JOIN files f ON f.id=v.file_id
         WHERE v.id = ANY($1::uuid[]) AND v.workbench_id=$2 AND f.deleted_at IS NULL`, [refs, s.workbench_id])).rows : [];
      if (attachments.length !== refs.length) throw validationFailed("file_refs must be versions of live files in this workbench", { field: "file_refs" });
      attachments.sort((a, b) => refs.indexOf(a.version_id) - refs.indexOf(b.version_id));
      const note = attachments.length ? attachmentNote(attachments) : undefined;
      // A run that already overflowed means the session is full: the next message would overflow again (ADR-019).
      const { rows: lastRun } = await tx.query<{ failure_code: string | null }>(
        "SELECT failure_code FROM agent_runs WHERE session_id = $1 AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1",
        [sessionId],
      );
      if (lastRun[0]?.failure_code === "context_exceeded") {
        throw new ApiProblem(409, "context_exceeded", "This chat has reached the model context window; start a new chat", {
          context_window: config.contextWindow,
        });
      }
      // Failed, cancelled and errored runs can record 0; only real measurements count.
      const { rows: usageRows } = await tx.query<{ usage: Record<string, unknown>; agent_config_version_id: string }>(
        `SELECT usage, agent_config_version_id FROM agent_runs WHERE session_id = $1 AND status IN ('succeeded', 'failed', 'cancelled')
           AND (usage->>'last_input_tokens')::bigint > 0
         ORDER BY ended_at DESC LIMIT 1`,
        [sessionId],
      );
      const lastInputTokens = Number(usageRows[0]?.usage.last_input_tokens ?? 0);
      // Old measurements include the old fixed prompt. Keep that conservative history estimate when switching
      // snapshots, and add the new fixed input instead of pretending the previous model's measurement still fits.
      const measured = usageRows[0];
      const inputTokens = measured && measured.agent_config_version_id !== config.versionId
        ? lastInputTokens + config.fixedInputTokens
        : Math.max(lastInputTokens, config.fixedInputTokens);
      const estimatedTokens = Math.ceil(Buffer.byteLength(text + (note ?? ""), "utf8") / 3);
      if (inputTokens + estimatedTokens + config.maxOutputTokens > config.contextWindow) {
        throw new ApiProblem(409, "context_exceeded", "This message would exceed the model context window; start a new chat", {
          last_input_tokens: lastInputTokens,
          fixed_input_tokens: config.fixedInputTokens,
          estimated_message_tokens: estimatedTokens,
          max_output_tokens: config.maxOutputTokens,
          context_window: config.contextWindow,
        });
      }
      const runId = uuidv7();
      try {
        await tx.query(
          `INSERT INTO agent_runs (id, session_id, workbench_id, user_id, agent_config_version_id, status, request_id) VALUES ($1, $2, $3, $4, $5, 'queued', $6)`,
          [runId, sessionId, s.workbench_id, userId, config.versionId, requestId],
        );
      } catch (e) {
        if (isUniqueViolation(e, "agent_runs_one_active_per_session")) {
          throw new ApiProblem(409, "run_active", "A run is already active in this session; wait for it or cancel it");
        }
        throw e;
      }
      const turnIndex = await nextTurnIndex(tx, sessionId);
      await appendEntry(tx, {
        sessionId,
        runId,
        turnIndex,
        kind: "user",
        status: "committed",
        message: {
          role: "user",
          content: note ? [{ type: "text", text }, { type: "text", text: note }] : [{ type: "text", text }],
          timestamp: Date.now(),
          // Structured references for the UI (ticket 43); stripped before the transcript reaches the model.
          ...(attachments.length ? { attachments } : {}),
        },
      });
      // Lineage (AR-10): the run is configured by its snapshot and uses its attachments as inputs.
      const runEdge = { sourceType: "agent_run" as const, sourceId: runId, workbenchId: s.workbench_id };
      const edges: Edge[] = [
        { ...runEdge, relation: "configured_by", targetType: "agent_config_version", targetId: config.versionId },
        ...attachments.map((a) => ({ ...runEdge, relation: "used" as const, targetType: "file_version" as const, targetId: a.version_id })),
      ];
      await recordEdges(tx, edges);
      if (s.title === DEFAULT_TITLE) {
        await tx.query("UPDATE chat_sessions SET title = $2 WHERE id = $1", [sessionId, Array.from(safeText(text).trim().replace(/\s+/g, " ")).slice(0, 60).join("")]);
      }
      return this.readRun(tx, runId);
    });
    hooks.committed?.();
    try {
      await enqueueAgentRun(this.queue, run.id);
    } catch (e) {
      await this.pool.query(
        "UPDATE agent_runs SET status = 'failed', failure_code = 'internal', ended_at = now() WHERE id = $1 AND status = 'queued'",
        [run.id],
      );
      console.error("enqueue agent run failed:", e);
      throw new ApiProblem(503, "internal", "The agent queue is unavailable; try again", undefined, true);
    }
    return toRun(run);
  }

  /** Idempotently request cancellation; the worker polls PostgreSQL if Redis pub/sub is missed. */
  /**
   * `alsoInTransaction` runs after the run's cancel request is recorded, in the same transaction (D-06: stopping the
   * run's simulations too; component-architecture §4.2).
   */
  async cancelRun(userId: string, runId: string, alsoInTransaction?: (tx: pg.PoolClient) => Promise<void>): Promise<AgentRun> {
    // The access check runs before the transaction, so the transaction never waits for a second pool connection.
    const run = await this.ownRun(userId, runId);
    // PR-1.4: cancelling a run (a job) is owner/editor, like starting one; a demoted viewer's tools are refused anyway.
    await authorize(this.pool, userId, run.workbench_id, "agent.run");
    if (TERMINAL.includes(run.status)) throw new ApiProblem(409, "run_terminal", "The run has already finished");
    const result = await inTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<RunRow>(
        `UPDATE agent_runs SET cancel_requested_at = COALESCE(cancel_requested_at, now())
         WHERE id = $1 AND status IN ('queued', 'running') RETURNING *`,
        [runId],
      );
      if (!rows[0]) throw new ApiProblem(409, "run_terminal", "The run has already finished");
      await alsoInTransaction?.(tx);
      return rows[0];
    });
    if (this.redis) await this.redis.publish(`run-control:${runId}`, "cancel").catch(() => undefined);
    return toRun(result);
  }

  async getRun(userId: string, runId: string): Promise<AgentRunDetail> {
    const run = await this.ownRun(userId, runId);
    const { rows } = await this.pool.query<AgentRunDetail["tool_executions"][number]>(
      "SELECT id, tool_call_id, tool_id, tool_version, status, error_code FROM tool_executions WHERE agent_run_id = $1 ORDER BY started_at, id",
      [runId],
    );
    return { ...toRun(run), usage: run.usage, last_event_cursor: run.last_event_cursor, tool_executions: rows };
  }

  /** The run, if it belongs to one of the caller's own live sessions; otherwise `not_found`. */
  async ownRun(userId: string, runId: string): Promise<RunRow> {
    if (!isUuid(runId)) throw notFound();
    const run = await this.readRun(this.pool, runId).catch((e: unknown) => {
      if (e instanceof ApiProblem && e.code === "not_found") return null;
      throw e;
    });
    if (!run) throw notFound();
    await this.ownSession(this.pool, userId, run.session_id);
    return run;
  }

  async runStatus(runId: string): Promise<RunStatus> {
    return (await this.readRun(this.pool, runId)).status;
  }

  private async readRun(db: Queryable, runId: string): Promise<RunRow> {
    const { rows } = await db.query<RunRow>("SELECT * FROM agent_runs WHERE id = $1", [runId]);
    if (!rows[0]) throw notFound();
    return rows[0];
  }
}
