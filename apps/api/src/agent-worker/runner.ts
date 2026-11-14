import { runAgentTurn, type AgentModel, type PlatformTool, type ProviderAttribution, type RunOutcome, type RunSink } from "@arp/agent-runtime";
import type { RunEvent } from "@arp/shared-types";
import type { Redis } from "ioredis";
import type pg from "pg";
import { EVENT_FIELD, runEventsKey } from "../agent/redis.ts";
import { appendEntry, commitTurn, loadMessages } from "../chat/transcript-store.ts";
import { toJsonb } from "../db/jsonb.ts";
import { uuidv7 } from "../ids.ts";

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
 * Not here yet (ticket 11): cancellation (`cancel_requested_at`, `run-control:{id}`, polling) through `signal`,
 * worker_lost detection from expired leases, and repair of interrupted turns before `loadMessages`.
 * Not here yet (ticket 12): the admission check; runtime overflow already maps to `context_exceeded`.
 */

export interface RunnerDeps {
  pool: pg.Pool;
  /** Publishes run events (a normal, non-blocking connection). */
  redis: Redis;
  attribution: ProviderAttribution;
  /** Ticket 13: resolved from the run's configuration snapshot. */
  model: AgentModel;
  tools: PlatformTool[];
  systemPrompt: string;
  eventsRetentionSeconds: number;
  leaseSeconds: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** A stream lives at most this long while its run is still going (a crashed worker never finishes it). */
const LIVE_STREAM_TTL_SECONDS = 24 * 3600;

interface ClaimedRun {
  id: string;
  session_id: string;
  user_id: string;
  workbench_id: string;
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
    const id = (await this.redis.xadd(key, "*", EVENT_FIELD, JSON.stringify(event)))!;
    if (this.first) {
      this.first = false;
      await this.redis.expire(key, LIVE_STREAM_TTL_SECONDS);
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
     WHERE id = $1 AND status = 'queued' RETURNING id, session_id, user_id, workbench_id`,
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
      .query("UPDATE agent_runs SET lease_until = now() + make_interval(secs => $2) WHERE id = $1 AND status = 'running'", [runId, deps.leaseSeconds])
      .catch((e: Error) => log("lease renewal failed", { run_id: runId, error: e.message }));
  }, (deps.leaseSeconds * 1000) / 3);

  let outcome: RunOutcome;
  try {
    const transcript = await loadMessages(deps.pool, run.session_id);
    const userEntry = await deps.pool.query<{ turn_index: number }>(
      "SELECT turn_index FROM session_transcript_entries WHERE run_id = $1 AND entry_kind = 'user' ORDER BY seq LIMIT 1",
      [runId],
    );
    const turnBase = userEntry.rows[0]?.turn_index ?? 0;
    await publisher.publish("run_started", { turn_index: turnBase });

    const sink: RunSink = {
      textDelta: async (text) => {
        await publisher.publish("text_delta", { text });
      },
      message: async ({ kind, message, turn }) => {
        await appendEntry(deps.pool, {
          sessionId: run.session_id,
          runId,
          turnIndex: turnBase + turn,
          kind,
          status: kind === "assistant" ? "provisional" : "committed",
          message,
        });
      },
      toolStarted: async ({ toolCallId, toolName, args, turn }) => {
        await deps.pool.query(
          `INSERT INTO tool_executions (id, agent_run_id, tool_call_id, tool_id, tool_version, turn_index, input, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'started')`,
          [uuidv7(), runId, toolCallId, toolName, deps.tools.find((t) => t.name === toolName)?.version ?? "unknown", turnBase + turn, toJsonb(args ?? {})],
        );
        await publisher.publish("tool_call_started", { tool_call_id: toolCallId, tool_id: toolName, arguments: args ?? {} });
      },
      toolFinished: async ({ toolCallId, toolName, status, summary, details, durationMs }) => {
        const errorCode = status === "blocked" ? "tool_disabled" : status === "failed" ? errorCodeOf(details) : null;
        await deps.pool.query(
          `UPDATE tool_executions SET status = $3, error_code = $4, result_summary = $5::jsonb, ended_at = now()
           WHERE agent_run_id = $1 AND tool_call_id = $2`,
          [runId, toolCallId, status, errorCode, toJsonb({ text: summary.slice(0, SUMMARY_MAX), details: details ?? null, duration_ms: durationMs ?? null })],
        );
        await publisher.publish("tool_call_finished", { tool_call_id: toolCallId, tool_id: toolName, status, summary: summary.slice(0, SUMMARY_MAX) });
      },
      turnCommitted: async ({ turn, toolResults }) => {
        await commitTurn(deps.pool, { sessionId: run.session_id, runId, turnIndex: turnBase + turn, toolResults });
      },
    };

    outcome = await runAgentTurn({
      sessionId: run.session_id,
      model: deps.model,
      systemPrompt: deps.systemPrompt,
      tools: deps.tools,
      transcript,
      attribution: deps.attribution,
      sink,
    });
  } catch (e) {
    log("run failed unexpectedly", { run_id: runId, error: (e as Error).message });
    outcome = {
      status: "failed",
      failureCode: "internal",
      errorMessage: (e as Error).message,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, lastInputTokens: 0 },
    };
  } finally {
    clearInterval(lease);
  }

  await finish(deps, publisher, runId, outcome);
  return outcome;
}

function errorCodeOf(details: unknown): string {
  const code = details && typeof details === "object" ? (details as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "internal";
}

async function finish(deps: RunnerDeps, publisher: RunEventPublisher, runId: string, outcome: RunOutcome): Promise<void> {
  const usage = {
    input_tokens: outcome.usage.input,
    output_tokens: outcome.usage.output,
    cache_read_tokens: outcome.usage.cacheRead,
    cache_write_tokens: outcome.usage.cacheWrite,
    total_tokens: outcome.usage.totalTokens,
    cost: outcome.usage.cost,
    last_input_tokens: outcome.usage.lastInputTokens,
    context_window: deps.model.contextWindow,
    model: deps.model.id,
  };
  await deps.pool.query(
    `UPDATE agent_runs SET status = $2, failure_code = $3, usage = $4::jsonb, ended_at = now(), lease_until = NULL
     WHERE id = $1 AND status = 'running'`,
    [runId, outcome.status, outcome.status === "failed" ? (outcome.failureCode ?? "internal") : null, toJsonb(usage)],
  );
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
