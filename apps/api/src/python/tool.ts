import { Ajv } from "ajv";
import type { PlatformTool, PlatformToolResult } from "@arp/agent-runtime";
import type { Redis } from "ioredis";
import type pg from "pg";
import { ApiProblem, isDenial } from "../errors.ts";
import type { Files } from "../files/files.ts";
import { toolTimeoutS, type PythonConfig } from "./config.ts";
import { jobDoneChannel, PYTHON_TOOL_ID, type PythonExecutions, type PythonToolOutput } from "./executions.ts";

/**
 * `run_python` (agent-tools.md › run_python, ADR-015, PR-8.2): synchronous from the agent's point of view, an
 * asynchronous `python_execution` job inside. The tool records the job and its execution, then waits for the job's
 * terminal state: a Redis notification from the job-worker, with a database poll every second as the fallback, bounded
 * by `tool_timeout` = queue budget + job timeout + collection margin (always longer than the job timeout). The run's
 * AbortSignal requests the job's cancellation and waits up to the cancel grace for it to end.
 */

export interface PythonToolContext {
  executions: PythonExecutions;
  files: Files;
  pool: pg.Pool;
  config: PythonConfig;
  userId: string;
  workbenchId: string;
  runId?: string;
  /** The run's snapshot `limits.python.job_timeout_s`: the default when a call names none. */
  snapshotTimeoutS?: number;
  /** For the job-worker's terminal notification; without it the tool only polls. */
  redis?: Redis;
  /** Database poll interval (default 1 s). */
  pollMs?: number;
}

const parameters = {
  type: "object", additionalProperties: false, required: ["code"],
  properties: {
    code: { type: "string", minLength: 1, maxLength: 65536, description: "Python 3 source, UTF-8, at most 64 KiB. Inputs are read-only under /input/<as>; write results to /output/ (csv tsv txt md json png jpg jpeg svg html pdf). No network; nothing can be installed." },
    inputs: {
      type: "array", maxItems: 20,
      items: { type: "object", additionalProperties: false, required: ["version_id", "as"], properties: { version_id: { type: "string", format: "uuid" }, as: { type: "string", pattern: "^[A-Za-z0-9._-]{1,128}$" } } },
      description: "Exact file versions (version_id from read_file/list_files), mounted read-only at /input/<as>.",
    },
    output_folder: { type: "string", minLength: 1, maxLength: 4096, pattern: "^/", description: "Folder in this workbench for the outputs and the log. Default /analysis/runs/<date>-<id>/." },
    timeout_s: { type: "integer", minimum: 1, description: "Wall-clock limit in seconds (default 120, at most 600 unless configured otherwise)." },
  },
} as const;
const validate = new Ajv({ strict: false, validateFormats: false }).compile(parameters);

/** Failures the agent gets as errors with a stable code (agent-tools.md common rules); a non-zero exit is a result. */
const ERROR_FAILURES = new Set(["timeout", "oom", "output_quota_exceeded", "cancelled", "sandbox_lost", "worker_lost", "access_revoked", "queue_timeout", "staging_capacity_exceeded", "internal"]);
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
/** Added to `tool_timeout`: the job's own deadline starts when it is recorded, after the call started. */
export const TOOL_GRACE_MS = 10_000;
/** Redis only wakes the wait early; connecting and subscribing is given this long, in the background. */
const SUBSCRIBE_TIMEOUT_MS = 2_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An error result; `execution_id` (when the execution was recorded) is kept in the details too (audit, below). */
const problem = (code: string, message: string, details?: { execution_id?: string }) => ({ text: JSON.stringify({ code, message, ...(details ? { details } : {}) }), isError: true, details: { code, ...details } });

export function pythonTool(context?: PythonToolContext): PlatformTool {
  return {
    name: PYTHON_TOOL_ID, label: PYTHON_TOOL_ID, version: "1.0.0", replay: "never", parameters,
    description: "Run Python 3 analysis code in an isolated CPU sandbox and wait for it to finish. Inputs are exact file versions mounted read-only at /input/<as>; files written to /output/ become new versions in output_folder (with an execution log). Returns status, exit code, stdout/stderr tails, the output version IDs and any rejected outputs.",
    execute: async (args, invocation) => {
      try {
        invocation.signal?.throwIfAborted();
        if (!validate(args)) throw new ApiProblem(422, "validation_failed", "Invalid run_python arguments");
        if (!context) throw new Error("Python tool context missing");
        return await runPythonExecution(context, {
          code: args.code as string, inputs: (args.inputs as { version_id: string; as: string }[] | undefined) ?? [],
          ...(args.timeout_s !== undefined ? { timeoutS: args.timeout_s as number } : {}),
          ...(args.output_folder !== undefined ? { outputFolder: args.output_folder as string } : {}),
          toolId: PYTHON_TOOL_ID, toolVersion: "1.0.0",
        }, invocation);
      } catch (error) {
        return pythonToolError(error, invocation);
      }
    },
  };
}

/** What one call runs: `run_python`'s arguments, or a script tool's code and its staged arguments (ticket 36). */
export interface PythonCallRequest {
  code: string;
  inputs: { version_id: string; as: string }[];
  /** The call's (or the script definition's) limit; else the snapshot's, else the platform default. */
  timeoutS?: number;
  outputFolder?: string;
  /** A script tool call's validated arguments, staged at /input/.platform/args.json. */
  args?: Record<string, unknown>;
  toolId: string;
  toolVersion: string;
}

/**
 * The shared path of `run_python` and every script tool (agent-tools.md › script tools: "the same steps as
 * run_python"): limits, the output folder check, recording the execution, waiting for the job and the result shape.
 * Throws `ApiProblem` for a refusal (the caller turns it into a result with `pythonToolError`).
 */
export async function runPythonExecution(context: PythonToolContext, request: PythonCallRequest, invocation: { toolCallId: string; signal: AbortSignal | undefined }): Promise<PlatformToolResult> {
  const { config, executions, userId: user, workbenchId: wb } = context;
  if (!config.enabled) return problem("tool_disabled", "Python execution is disabled on this platform.");
  const timeoutS = request.timeoutS ?? context.snapshotTimeoutS ?? config.defaultTimeoutS;
  if (timeoutS > config.maxTimeoutS) throw new ApiProblem(422, "validation_failed", `timeout_s must be at most ${config.maxTimeoutS}`, { field: "timeout_s" });
  const outputFolder = request.outputFolder;
  // The output folder must be this workbench's own, never a shared one (agent-tools.md input constraints).
  if (outputFolder !== undefined && await context.files.listSharedPath(user, wb, outputFolder)) throw new ApiProblem(403, "forbidden", "output_folder is a folder shared with this workbench (read-only)", { field: "output_folder" });
  const toolExecutionId = context.runId
    ? (await context.pool.query<{ id: string }>("SELECT id FROM tool_executions WHERE agent_run_id = $1 AND tool_call_id = $2", [context.runId, invocation.toolCallId])).rows[0]?.id
    : undefined;
  const execution = await executions.create(user, {
    workbenchId: wb, code: request.code, inputs: request.inputs, timeoutS,
    ...(outputFolder !== undefined ? { outputFolder } : {}), ...(request.args !== undefined ? { args: request.args } : {}),
  }, { ...(context.runId ? { agentRunId: context.runId } : {}), ...(toolExecutionId ? { toolExecutionId } : {}), toolCallId: invocation.toolCallId, toolId: request.toolId, toolVersion: request.toolVersion });

  // The job-worker's deadline is the same sum counted from the job's creation, a moment after this call began; the
  // grace keeps the tool from giving up first.
  const ended = await waitForJob(context, execution.job_id, toolTimeoutS(config, timeoutS) * 1000 + TOOL_GRACE_MS, invocation.signal);
  if (ended === "aborted") {
    // ADR-022: the run was cancelled. The job-worker cancels the sandbox and commits only the log.
    await executions.requestCancel(execution.job_id);
    const settled = await waitForJob(context, execution.job_id, config.cancelGraceS * 1000);
    const output = settled === "terminal" ? await executions.toolOutput(execution.id) : undefined;
    return { text: JSON.stringify({ code: "cancelled", message: "The run was cancelled; the Python execution was cancelled.", ...(output ? { execution: output } : { execution_id: execution.id, job_id: execution.job_id }) }), isError: true, details: { code: "cancelled", execution_id: execution.id } };
  }
  if (ended === "timeout") {
    // Never expected: tool_timeout exceeds every budget of the job. An internal fault; the job is stopped.
    await executions.requestCancel(execution.job_id);
    return problem("internal", "The Python execution didn't finish within the tool timeout; it was cancelled.", { execution_id: execution.id });
  }
  const output: PythonToolOutput = await executions.toolOutput(execution.id);
  const isError = output.failure_code !== null && ERROR_FAILURES.has(output.failure_code);
  return { text: JSON.stringify(output), details: { ...(isError ? { code: output.failure_code } : {}), ...output }, ...(isError ? { isError: true } : {}) };
}

/** A refusal or failure as the model's result. `denied`: an authorisation denial (a foreign input no grant reaches, a shared output folder), audited as one. */
export function pythonToolError(error: unknown, invocation: { signal: AbortSignal | undefined }): PlatformToolResult {
  if (error instanceof ApiProblem) return { text: JSON.stringify({ code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }), isError: true, details: { code: error.code, ...(isDenial(error) ? { denied: true } : {}) } };
  if (invocation.signal?.aborted) throw error;
  return problem("internal", "Python execution failed");
}

/**
 * Waits for the job's terminal state: woken by the job-worker's notification (`job-done:<job>`), polling the database
 * every `pollMs` in any case. "aborted" when `signal` fires first, "timeout" after `budgetMs`.
 */
export async function waitForJob(context: Pick<PythonToolContext, "executions" | "redis" | "pollMs">, jobId: string, budgetMs: number, signal?: AbortSignal): Promise<"terminal" | "aborted" | "timeout"> {
  // Monotonic (ticket 50): a wall-clock step must neither end the wait early nor stretch it.
  const deadline = performance.now() + budgetMs;
  let wake: (() => void) | undefined;
  // The abort listener and the database poll come first; Redis is only an accelerator, subscribed in the background
  // with a bound, so a stalled Redis never delays or blocks the wait.
  const onAbort = () => wake?.();
  signal?.addEventListener("abort", onAbort);
  const subscriber = context.redis?.duplicate({ connectionName: `arp-python-wait-${jobId}`, lazyConnect: true, connectTimeout: SUBSCRIBE_TIMEOUT_MS, maxRetriesPerRequest: 1 });
  subscriber?.on("error", () => undefined);
  subscriber?.on("message", () => wake?.());
  if (subscriber) {
    const giveUp = setTimeout(() => subscriber.disconnect(), SUBSCRIBE_TIMEOUT_MS);
    void subscriber.connect().then(() => subscriber.subscribe(jobDoneChannel(jobId))).then(() => clearTimeout(giveUp), () => undefined);
  }
  try {
    for (;;) {
      if (signal?.aborted) return "aborted";
      const status = await context.executions.jobStatus(jobId);
      if (status && TERMINAL.has(status)) return "terminal";
      const left = deadline - performance.now();
      if (left <= 0) return "timeout";
      await Promise.race([sleep(Math.min(context.pollMs ?? 1000, left)), new Promise<void>((r) => { wake = r; })]);
      wake = undefined;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    subscriber?.disconnect();
  }
}
