import { runAgentTurn, type AgentModel, type PlatformTool, type ProviderAttribution, type RunAgentTurnInput, type RunOutcome, type RunSink } from "@arp/agent-runtime";
import { RunConfigError } from "../agent-config/agent-config.ts";
import type { RunEvent } from "@arp/shared-types";
import type { Redis } from "ioredis";
import type pg from "pg";
import { EVENT_FIELD, runEventsKey } from "../agent/redis.ts";
import { appendEntry, loadMessages, repairInterruptedTurns } from "../chat/transcript-store.ts";
import { toJsonb } from "../db/jsonb.ts";
import { uuidv7 } from "../ids.ts";
import { recordEdges } from "../lineage/lineage.ts";
import { recordAudit } from "../audit/audit.ts";
import { AccessDenied, ApiProblem } from "../errors.ts";
import { authorize } from "../workbench/authorization.ts";
import { jobControlChannel, requestRunPythonCancel } from "../python/executions.ts";

/**
 * Executes one queued agent run (component-architecture §4.1, pi-integration §6.2).
 *
 * 1. Claims the run: `queued → running` (only one worker can win), with a lease that is renewed while it runs.
 * 2. Loads the session transcript (ending with the user entry the API stored) and runs it with `runAgentTurn`.
 * 3. Persists as it goes: provisional assistant entries, `tool_executions` rows, and the turn commit at `turn_end`.
 *    Token deltas and tool events go only to the run's Redis Stream (ADR-008).
 * 4. Writes the terminal status and usage to PostgreSQL first, then appends the terminal event, so a client that
 *    sees `run_finished` reads the complete transcript. The stream then expires after the retention period.
 *
 * Cancellation propagates through pub/sub and DB polling; abandoned queued runs and expired leases are swept, and
 * interrupted turns are repaired before reuse (ticket 11). Runtime provider overflow is repaired and fails with
 * `context_exceeded` (ticket 12); admission limits are shared with the API until ticket 13 adds model snapshots.
 */

export interface RunnerDeps {
  pool: pg.Pool;
  /** Publishes run events (a normal, non-blocking connection). */
  redis: Redis;
  attribution: ProviderAttribution;
  /** Builds the run's model, tools and system prompt from its configuration snapshot (ticket 13, `snapshotResolver`). */
  resolve: RunResolver;
  eventsRetentionSeconds: number;
  leaseSeconds: number;
  cancelPollMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** A stream lives at most this long while its run is still going (a crashed worker never finishes it). */
const LIVE_STREAM_TTL_SECONDS = 24 * 3600;

export interface ClaimedRun {
  id: string;
  session_id: string;
  user_id: string;
  workbench_id: string;
  agent_config_version_id: string;
  /** The `sendMessage` request that admitted it (audit). */
  request_id?: string | null;
}

/** What a run executes with, resolved from its snapshot. */
export interface ResolvedRun {
  model: AgentModel;
  tools: PlatformTool[];
  systemPrompt: string;
  thinkingLevel?: RunAgentTurnInput["thinkingLevel"];
  /** Secret values the run uses; removed from anything persisted, published or logged. */
  secrets: string[];
}

/** Throw `RunConfigError` when the snapshot can't be used: the run fails with `config_invalid`, never a fallback. */
export type RunResolver = (run: ClaimedRun) => Promise<ResolvedRun>;

/** Replaces every secret value in a string, or in every string (keys included) of a JSON-compatible value. */
export function redactor(secrets: string[]) {
  const values = secrets.filter((s) => s.length > 0);
  const text = (s: string) => values.reduce((acc, v) => acc.split(v).join("[REDACTED]"), s);
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), walk(v)]));
    return value;
  };
  return { text, json: <T>(value: T): T => (values.length === 0 ? value : (walk(value) as T)) };
}

export class RunEventPublisher {
  private first = true;
  lastId: string | null = null;
  constructor(
    private readonly redis: Redis,
    private readonly runId: string,
  ) {}

  async publish(type: RunEvent["type"], data: Record<string, unknown> = {}): Promise<string> {
    const event: RunEvent = { type, run_id: this.runId, data };
    const key = runEventsKey(this.runId);
    let id: string;
    if (this.first) {
      const results = await this.redis.multi().xadd(key, "*", EVENT_FIELD, JSON.stringify(event)).expire(key, LIVE_STREAM_TTL_SECONDS).exec();
      const xadd = results?.[0];
      const expire = results?.[1];
      if (!xadd || xadd[0] || typeof xadd[1] !== "string") throw xadd?.[0] ?? new Error("Redis did not append the initial run event");
      if (!expire || expire[0] || expire[1] !== 1) throw expire?.[0] ?? new Error("Redis did not set the initial run stream expiry");
      id = xadd[1];
    } else {
      id = (await this.redis.xadd(key, "*", EVENT_FIELD, JSON.stringify(event)))!;
    }
    if (this.first) {
      this.first = false;
    }
    this.lastId = id;
    return id;
  }

  /** After the terminal event: keep the stream for the retention window only. */
  async retain(seconds: number): Promise<void> {
    await this.redis.expire(runEventsKey(this.runId), seconds);
  }
}

const SUMMARY_MAX = 2_000;

export async function executeRun(deps: RunnerDeps, runId: string): Promise<RunOutcome | "skipped"> {
  const log = deps.log ?? (() => undefined);
  const claimed = await deps.pool.query<ClaimedRun>(
    `UPDATE agent_runs SET status = 'running', started_at = now(), lease_until = now() + make_interval(secs => $2)
     WHERE id = $1 AND status = 'queued' RETURNING id, session_id, user_id, workbench_id, agent_config_version_id, request_id`,
    [runId, deps.leaseSeconds],
  );
  const run = claimed.rows[0];
  if (!run) {
    log("run is not queued; skipping", { run_id: runId });
    return "skipped";
  }

  const publisher = new RunEventPublisher(deps.redis, runId);
  const lease = setInterval(() => {
    deps.pool
      .query("UPDATE agent_runs SET lease_until = clock_timestamp() + make_interval(secs => $2) WHERE id = $1 AND status = 'running'", [runId, deps.leaseSeconds])
      .catch((e: Error) => log("lease renewal failed", { run_id: runId, error: e.message }));
  }, (deps.leaseSeconds * 1000) / 3);
  const abort = new AbortController();
  const control = deps.redis.duplicate({ connectionName: `arp-run-control-${runId}` });
  control.on("error", () => undefined);
  const cancel = () => abort.abort();
  control.on("message", (_channel, message) => { if (message === "cancel") cancel(); });
  const poll = setInterval(() => {
    deps.pool.query<{ cancel_requested_at: Date | null; status: string }>("SELECT cancel_requested_at, status FROM agent_runs WHERE id = $1", [runId])
      .then(({ rows }) => { if (!rows[0] || rows[0].cancel_requested_at || rows[0].status !== "running") cancel(); })
      .catch((e: Error) => log("cancel poll failed", { run_id: runId, error: e.message }));
  }, deps.cancelPollMs ?? 2_000);
  // Pub/sub makes cancellation prompt; DB polling remains authoritative when Redis is unavailable.
  void control.subscribe(`run-control:${runId}`).catch(() => undefined);
  await deps.pool.query<{ cancel_requested_at: Date | null; status: string }>("SELECT cancel_requested_at, status FROM agent_runs WHERE id = $1", [runId])
    .then(({ rows }) => { if (!rows[0] || rows[0].cancel_requested_at || rows[0].status !== "running") cancel(); })
    .catch((e: Error) => log("initial cancel check failed", { run_id: runId, error: e.message }));

  let outcome: RunOutcome;
  let resolved: ResolvedRun | undefined;
  let redact = redactor([]);
  try {
    // ADR-007, I-6 (ticket 24): the run's user is re-authorised when the run starts, before its transcript or model is
    // touched: a user removed, demoted or disabled while the run was queued gets no turn. `identity_mismatch` is the
    // run-start identity check's failure code (AR-3.5): the identity the run acts for is no longer allowed to act.
    try {
      await authorize(deps.pool, run.user_id, run.workbench_id, "agent.run");
    } catch (e) {
      if (!(e instanceof ApiProblem)) throw e;
      await recordAudit(deps.pool, {
        actorUserId: run.user_id, actorKind: "user", action: "authorization.denied", outcome: "denied", workbenchId: run.workbench_id,
        resourceType: "agent_run", resourceId: runId, requestId: run.request_id ?? null,
        details: { stage: "run_start", code: e.code, ...(e instanceof AccessDenied ? { denied_action: e.action } : {}) },
      }).catch((err: Error) => log("audit event not recorded", { run_id: runId, error: err.message }));
      log("run's user can no longer run the agent", { run_id: runId, code: e.code });
      throw new ConfigFailure({ status: "failed", failureCode: "identity_mismatch", errorMessage: "The user who sent this message can no longer run the agent in this workbench.", usage: emptyUsage() });
    }
    try {
      resolved = await deps.resolve(run);
      redact = redactor(resolved.secrets);
    } catch (e) {
      if (!(e instanceof RunConfigError)) throw e;
      log("run configuration is invalid", { run_id: runId, error: e.message });
      throw new ConfigFailure({ status: "failed", failureCode: "config_invalid", errorMessage: e.message, usage: emptyUsage() });
    }
    const config = resolved;
    // Serialize repair with message admission, then read only provider-valid entries.
    await withRunLock(deps.pool, runId, async (tx) => repairInterruptedTurns(tx, run.session_id));
    const transcript = await loadMessages(deps.pool, run.session_id);
    const userEntry = await deps.pool.query<{ turn_index: number }>(
      "SELECT turn_index FROM session_transcript_entries WHERE run_id = $1 AND entry_kind = 'user' ORDER BY seq LIMIT 1",
      [runId],
    );
    const turnBase = userEntry.rows[0]?.turn_index ?? 0;
    await publisher.publish("run_started", { turn_index: turnBase });

    const sink: RunSink = {
      textDelta: async (text) => {
        if (abort.signal.aborted) return; // cancelled or fenced: nothing more for live readers
        await publisher.publish("text_delta", { text: redact.text(text) });
      },
      message: async ({ kind, message, turn }) => {
        await withRunLock(deps.pool, runId, async (tx) => appendEntry(tx, {
            sessionId: run.session_id, runId, turnIndex: turnBase + turn, kind,
            status: kind === "assistant" ? "provisional" : "committed", message: redact.json(message),
          }));
      },
      toolStarted: async ({ toolCallId, toolName, args, turn }) => {
        const tool = config.tools.find((t) => t.name === toolName);
        const effectiveInput = tool?.executionInput?.((args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Record<string, unknown>) ?? args ?? {};
        const toolExecutionId = uuidv7();
        await withRunLock(deps.pool, runId, async (tx) => {
          await tx.query(
            `INSERT INTO tool_executions (id, agent_run_id, tool_call_id, tool_id, tool_version, turn_index, input, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'started')`,
            [toolExecutionId, runId, toolCallId, tool?.toolId ?? toolName, tool?.version ?? "unknown", turnBase + turn, toJsonb(redact.json(effectiveInput))],
          );
          // Lineage (AR-10.1, Agent Run → Tool Executions), in the same transaction as the execution record.
          await recordEdges(tx, [{ sourceType: "tool_execution", sourceId: toolExecutionId, relation: "executed_in", targetType: "agent_run", targetId: runId, workbenchId: run.workbench_id }]);
        });
        await publisher.publish("tool_call_started", { tool_call_id: toolCallId, tool_id: toolName, arguments: redact.json(args ?? {}) });
      },
      toolFinished: async ({ toolCallId, toolName, status, summary, details, durationMs }) => {
        const errorCode = status === "blocked" ? "tool_disabled" : status === "failed" ? errorCodeOf(details) : null;
        await withRunLock(deps.pool, runId, async (tx) => tx.query(
          `UPDATE tool_executions SET status = $3, error_code = $4, result_summary = $5::jsonb, ended_at = now()
           WHERE agent_run_id = $1 AND tool_call_id = $2`,
          [runId, toolCallId, status, errorCode, toJsonb(redact.json({ text: summary.slice(0, SUMMARY_MAX), details: details ?? null, duration_ms: durationMs ?? null }))],
        ));
        await publisher.publish("tool_call_finished", { tool_call_id: toolCallId, tool_id: toolName, status, summary: redact.text(summary.slice(0, SUMMARY_MAX)) });
      },
      turnCommitted: async ({ turn, toolResults }) => {
        await withRunLock(deps.pool, runId, async (tx) => {
          for (const message of toolResults) await appendEntry(tx, { sessionId: run.session_id, runId, turnIndex: turnBase + turn, kind: "tool_result", status: "provisional", message: redact.json(message) });
          await tx.query("UPDATE session_transcript_entries SET status = 'committed' WHERE run_id = $1 AND turn_index = $2 AND status = 'provisional'", [runId, turnBase + turn]);
        });
      },
    };

    outcome = await runAgentTurn({
      sessionId: run.session_id,
      model: config.model,
      systemPrompt: config.systemPrompt,
      tools: config.tools,
      ...(config.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
      transcript,
      attribution: deps.attribution,
      sink,
      signal: abort.signal,
      gate: async () => {
        if (abort.signal.aborted) return { reason: "Run cancelled." };
        const { rows } = await deps.pool.query<{ cancel_requested_at: Date | null }>("SELECT cancel_requested_at FROM agent_runs WHERE id = $1 AND status = 'running'", [runId]);
        if (!rows[0] || rows[0].cancel_requested_at) { cancel(); return { reason: "Run cancelled." }; }
        return undefined;
      },
    });
  } catch (e) {
    if (e instanceof ConfigFailure) outcome = e.outcome;
    else {
      log("run failed unexpectedly", { run_id: runId, error: redact.text((e as Error).message) });
      outcome = { status: "failed", failureCode: "internal", errorMessage: (e as Error).message, usage: emptyUsage() };
    }
  } finally {
    clearInterval(lease);
    clearInterval(poll);
    control.disconnect();
  }

  if (outcome.errorMessage) outcome = { ...outcome, errorMessage: redact.text(outcome.errorMessage) };
  await finish(deps, publisher, runId, outcome, resolved);
  return outcome;
}

async function withRunLock<T>(pool: pg.Pool, runId: string, operation: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const { rows } = await tx.query<{ status: string }>("SELECT status FROM agent_runs WHERE id = $1 FOR UPDATE", [runId]);
    if (rows[0]?.status !== "running") throw new Error("agent run is no longer active");
    const result = await operation(tx);
    await tx.query("COMMIT");
    return result;
  } catch (e) {
    await tx.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    tx.release();
  }
}

function errorCodeOf(details: unknown): string {
  const code = details && typeof details === "object" ? (details as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "internal";
}

async function finish(deps: RunnerDeps, publisher: RunEventPublisher, runId: string, outcome: RunOutcome, resolved?: ResolvedRun): Promise<void> {
  const usage = {
    input_tokens: outcome.usage.input,
    output_tokens: outcome.usage.output,
    cache_read_tokens: outcome.usage.cacheRead,
    cache_write_tokens: outcome.usage.cacheWrite,
    total_tokens: outcome.usage.totalTokens,
    cost: outcome.usage.cost,
    last_input_tokens: outcome.usage.lastInputTokens,
    ...(resolved ? { context_window: resolved.model.contextWindow, model: resolved.model.id } : {}),
  };
  const tx = await deps.pool.connect();
  let terminalized = false;
  try {
    await tx.query("BEGIN");
    const run = await tx.query<{ session_id: string; status: string }>("SELECT session_id, status FROM agent_runs WHERE id = $1 FOR UPDATE", [runId]);
    if (run.rows[0]?.status === "running") {
      if (outcome.status !== "succeeded") await repairInterruptedTurns(tx, run.rows[0].session_id, { runId, reason: outcome.status === "failed" ? outcome.failureCode ?? "internal" : "cancelled" });
      const updated = await tx.query(
        `UPDATE agent_runs SET status = $2, failure_code = $3, usage = $4::jsonb, ended_at = now(), lease_until = NULL
         WHERE id = $1 AND status = 'running' RETURNING id`,
        [runId, outcome.status, outcome.status === "failed" ? (outcome.failureCode ?? "internal") : null, toJsonb(usage)],
      );
      terminalized = updated.rowCount === 1;
    }
    await tx.query("COMMIT");
  } catch (e) {
    await tx.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    tx.release();
  }
  if (!terminalized) return; // stale workers are fenced after a sweeper has terminalized this run
  try {
    if (outcome.status === "succeeded") await publisher.publish("run_finished", { usage });
    else if (outcome.status === "cancelled") await publisher.publish("run_cancelled", {});
    else await publisher.publish("run_failed", { code: outcome.failureCode ?? "internal", message: outcome.errorMessage ?? "" });
    await publisher.retain(deps.eventsRetentionSeconds);
  } finally {
    // The cursor is recorded even if Redis failed midway, so getAgentRun shows how far the stream got.
    if (publisher.lastId) await deps.pool.query("UPDATE agent_runs SET last_event_cursor = $2 WHERE id = $1", [runId, publisher.lastId]);
  }
}

/** BullMQ job states (the job ID is the run ID) in which a queued run still has a live job and must be left alone. */
const LIVE_JOB_STATES = new Set(["waiting", "active", "delayed", "prioritized", "waiting-children"]);

export interface SweepOptions {
  /** BullMQ state of the run's job; `Queue.getJobState`. */
  jobState: (runId: string) => Promise<string>;
  /** Grace period for the gap between the API's commit and its enqueue. */
  queuedGraceSeconds?: number;
}

/**
 * Fail abandoned queued work and expired worker leases; PostgreSQL remains the authority and jobs are never retried.
 * A swept run's active Python jobs are asked to stop in the same transaction (AR-6.5a, F-54; ticket 28, AC-16b), and
 * the job-worker is told after the commit (`job-control:<job>`; it also polls the flag).
 * A queued run is abandoned only when its job is gone (`unknown`) or finished without claiming it: a backlog of
 * waiting jobs behind busy workers is normal and is never swept.
 */
export async function sweepStaleRuns(deps: RunnerDeps, options: SweepOptions): Promise<number> {
  const old = await deps.pool.query<{ id: string }>(
    `SELECT id FROM agent_runs WHERE status = 'queued' AND cancel_requested_at IS NULL
       AND created_at < now() - make_interval(secs => $1)`,
    [options.queuedGraceSeconds ?? 30],
  );
  const lost: string[] = [];
  for (const { id } of old.rows) {
    const state = await options.jobState(id).catch(() => "error");
    if (state === "error") continue; // Redis unavailable: decide next time rather than guess
    if (!LIVE_JOB_STATES.has(state)) lost.push(id);
  }

  const client = await deps.pool.connect();
  const abandoned: { id: string; session_id: string; status: "failed" | "cancelled"; code: string }[] = [];
  const pythonJobs: string[] = [];
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string; session_id: string; status: string; cancel_requested_at: Date | null }>(
      `SELECT id, session_id, status, cancel_requested_at FROM agent_runs
       WHERE (status = 'queued' AND (cancel_requested_at IS NOT NULL OR id = ANY($1::uuid[])))
          OR (status = 'running' AND lease_until < now())
       ORDER BY created_at FOR UPDATE SKIP LOCKED`,
      [lost],
    );
    for (const run of rows) {
      const cancelled = run.cancel_requested_at !== null;
      const status = cancelled ? "cancelled" : "failed";
      const code = cancelled ? "cancelled" : "worker_lost";
      await client.query(
        "UPDATE agent_runs SET status = $2, failure_code = $3, ended_at = now(), lease_until = NULL WHERE id = $1 AND status IN ('queued', 'running')",
        [run.id, status, cancelled ? null : code],
      );
      await repairInterruptedTurns(client, run.session_id, { runId: run.id, reason: code });
      pythonJobs.push(...await requestRunPythonCancel(client, run.id));
      abandoned.push({ id: run.id, session_id: run.session_id, status, code });
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  for (const job of pythonJobs) await deps.redis.publish(jobControlChannel(job), "cancel").catch(() => undefined);
  for (const run of abandoned) {
    const publisher = new RunEventPublisher(deps.redis, run.id);
    try {
      if (run.status === "cancelled") await publisher.publish("run_cancelled", {});
      else await publisher.publish("run_failed", { code: run.code, message: "The agent worker stopped before the run completed." });
      await publisher.retain(deps.eventsRetentionSeconds);
      if (publisher.lastId) await deps.pool.query("UPDATE agent_runs SET last_event_cursor = $2 WHERE id = $1", [run.id, publisher.lastId]);
    } catch (e) {
      (deps.log ?? (() => undefined))("could not publish abandoned run event", { run_id: run.id, error: (e as Error).message });
    }
  }
  return abandoned.length;
}

/** Thrown inside executeRun to skip the agent turn once the outcome is already known (`config_invalid`, `identity_mismatch`). */
class ConfigFailure extends Error {
  constructor(readonly outcome: RunOutcome) {
    super("config_invalid");
  }
}

function emptyUsage(): RunOutcome["usage"] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, lastInputTokens: 0 };
}
