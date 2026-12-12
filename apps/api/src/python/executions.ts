import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { JobError, PythonExecution } from "@arp/shared-types";
import { inTransaction } from "../db/pool.ts";
import { AccessDenied, ApiProblem, notFound, validationFailed } from "../errors.ts";
import { pathSegments } from "../files/files.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { recordEdges } from "../lineage/lineage.ts";
import { recordAudit } from "../audit/audit.ts";
import { authorize } from "../workbench/authorization.ts";
import { grantedFiles, grantReachesFile } from "../workbench/grants.ts";
import type { WorkbenchEvents } from "../events/workbench-events.ts";
import { PYTHON_ARGS_MAX_BYTES, PYTHON_CODE_MAX_BYTES, PYTHON_MAX_INPUT_BYTES, PYTHON_MAX_INPUTS } from "./config.ts";
import { LOG_NAME } from "./outputs.ts";

/**
 * Python executions (ADR-015, PR-8, data-model §6) on the API and agent-worker side. Nothing here talks to the Sandbox
 * Manager: `create` records the `python_execution` job, its `sandbox_executions` row (code, code SHA-256, requested
 * limits), the pinned inputs, their lineage and the `python.execute` audit event in one transaction. The job-worker
 * (`worker.ts`) runs it and commits the outputs, the log and the terminal status together (`finishPythonJob`).
 */

type Db = Pick<pg.Pool, "query"> | pg.PoolClient;

export const PYTHON_TOOL_ID = "run_python";
export const ACTIVE_JOB = "('queued','running')";
/** Redis pub/sub: the job-worker announces a terminal job here; the waiting tool listens (agent-tools.md step 3). */
export const jobDoneChannel = (jobId: string) => `job-done:${jobId}`;
/** Redis pub/sub: a cancel request for the job-worker (agent-tools.md › Cancellation). */
export const jobControlChannel = (jobId: string) => `job-control:${jobId}`;
export const JOB_CONTROL_PATTERN = "job-control:*";

export type PythonFailureCode = "nonzero_exit" | "timeout" | "oom" | "output_quota_exceeded" | "cancelled" | "sandbox_lost" | "worker_lost" | "access_revoked" | "queue_timeout" | "staging_capacity_exceeded" | "internal";
/**
 * Mount names (`as`): the Sandbox Manager's own rule (`apps/sandbox-manager/src/bundle.ts`, input names), checked here at
 * admission so a call is refused before anything is recorded. Keep the two in step (the images share no code).
 */
const MOUNT_NAME = /^[A-Za-z0-9._-]{1,128}$/;
export const validMountName = (n: unknown): n is string => typeof n === "string" && MOUNT_NAME.test(n) && n !== "." && n !== ".." && n !== ".platform";
/** Code that isn't well-formed Unicode can't be hashed as the transcript shows it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface CreatePythonInput {
  workbenchId: string;
  code: string;
  inputs: { version_id: string; as: string }[];
  outputFolder?: string;
  timeoutS: number;
  /**
   * A script tool call's validated arguments (ticket 36), staged by the job-worker at /input/.platform/args.json. Never
   * code: the code is `code`, the tool version's `code_text`.
   */
  args?: Record<string, unknown>;
}
export interface CreatePythonContext {
  agentRunId?: string;
  toolExecutionId?: string;
  /** With `agentRunId`, the job's idempotency key (agent-tools.md: the tool call ID): a repeat finds the same job. */
  toolCallId?: string;
  toolId?: string;
  toolVersion?: string;
}

interface Row {
  id: string; job_id: string; workbench_id: string; tool_execution_id: string | null; tool_id: string; tool_version: string; image_digest: string | null;
  python_version: string | null; package_manifest_sha256: string | null; code_text: string; code_sha256: string; limits: Record<string, unknown>;
  output_folder: string; status: NonNullable<PythonExecution["status"]>; exit_code: number | null; failure_code: string | null; stdout_bytes: number | null;
  stderr_bytes: number | null; stdout_tail: string | null; stderr_tail: string | null; log_file_version_id: string | null; rejected_outputs: Record<string, unknown>[];
  created_at: Date; started_at: Date | null; ended_at: Date | null; created_by_user: string; agent_run_id: string | null;
  inputs: { mount_name: string; version_id: string; sha256: string; file_id: string; workbench_id: string }[];
}
const SELECT = `SELECT x.*, j.created_by_user, j.agent_run_id,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('mount_name', i.mount_name, 'version_id', i.file_version_id, 'sha256', i.sha256, 'file_id', v.file_id, 'workbench_id', v.workbench_id) ORDER BY i.mount_name)
              FROM sandbox_execution_inputs i LEFT JOIN file_versions v ON v.id = i.file_version_id WHERE i.sandbox_execution_id = x.id), '[]'::jsonb) AS inputs
  FROM sandbox_executions x JOIN jobs j ON j.id = x.job_id`;
const iso = (d: Date | null) => d?.toISOString() ?? null;
const sha256 = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

export interface PythonOutput { path: string; file_id: string; version_id: string; media_type: string; size: number }
/** agent-tools.md › run_python output. */
export interface PythonToolOutput {
  execution_id: string; job_id: string; status: string; failure_code: string | null; exit_code: number | null; duration_ms: number | null;
  stdout_tail: string; stderr_tail: string; outputs: PythonOutput[]; rejected_outputs: Record<string, unknown>[];
  log: { file_id: string; version_id: string } | null;
  environment: { image_digest: string | null; python_version: string | null; package_manifest_sha256: string | null };
  output_folder: string;
}

export class PythonExecutions {
  constructor(private readonly pool: pg.Pool, private readonly options: { events?: WorkbenchEvents; redis?: Redis } = {}) {}

  private async row(db: Db, id: string, by: "execution" | "job" = "execution"): Promise<Row | undefined> {
    if (!isUuid(id)) return undefined;
    return (await db.query<Row>(`${SELECT} WHERE ${by === "job" ? "x.job_id" : "x.id"} = $1`, [id.toLowerCase()])).rows[0];
  }

  /**
   * Records an execution (agent-tools.md › run_python steps 1–2). The caller has validated the arguments' shape and the
   * timeout against configuration; here every input is authorised as a read from `workbenchId` (this workbench's
   * version, or another's whose live file a grant to this workbench or the user reaches; PR-9.4, ticket 25) and the
   * output folder as a write in it. With a run, a run whose cancellation was requested records nothing (409).
   */
  async create(user: string, input: CreatePythonInput, context: CreatePythonContext = {}): Promise<{ id: string; job_id: string; workbench_id: string; created: boolean }> {
    const wb = typeof input.workbenchId === "string" ? input.workbenchId.toLowerCase() : input.workbenchId;
    await authorize(this.pool, user, wb, "file.write");
    if (typeof input.code !== "string" || LONE_SURROGATE.test(input.code) || input.code.includes("\u0000")) throw validationFailed("code must be UTF-8 text without NUL characters", { field: "code" });
    if (Buffer.byteLength(input.code, "utf8") > PYTHON_CODE_MAX_BYTES) throw new ApiProblem(413, "payload_too_large", `code is larger than ${PYTHON_CODE_MAX_BYTES} bytes`, { field: "code" });
    if (!Array.isArray(input.inputs) || input.inputs.length > PYTHON_MAX_INPUTS) throw validationFailed(`At most ${PYTHON_MAX_INPUTS} inputs`, { field: "inputs" });
    const names = input.inputs.map(i => i.as);
    if (!names.every(validMountName)) throw validationFailed("Each input's `as` must match [A-Za-z0-9._-]{1,128} and not be ., .. or .platform", { field: "inputs" });
    if (new Set(names).size !== names.length) throw validationFailed("Input names (`as`) must be unique", { field: "inputs" });
    if (input.outputFolder !== undefined && pathSegments(input.outputFolder).length === 0) throw validationFailed("output_folder must name a folder, not the workbench root", { field: "output_folder" });
    if (!Number.isSafeInteger(input.timeoutS) || input.timeoutS < 1) throw validationFailed("timeout_s must be a positive integer", { field: "timeout_s" });
    const argsText = input.args === undefined ? undefined : JSON.stringify(input.args);
    if (argsText !== undefined && Buffer.byteLength(argsText, "utf8") > PYTHON_ARGS_MAX_BYTES) throw new ApiProblem(413, "payload_too_large", `The arguments are larger than ${PYTHON_ARGS_MAX_BYTES} bytes`, { field: "arguments" });

    const key = context.agentRunId && context.toolCallId ? `run_python:${context.agentRunId}:${context.toolCallId}` : null;
    const existing = async (db: Db) => key ? (await db.query<{ id: string; job_id: string; workbench_id: string }>(
      "SELECT x.id, x.job_id, x.workbench_id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.idempotency_key = $1", [key])).rows[0] : undefined;
    const id = uuidv7();
    const jobId = uuidv7();
    // agent-tools.md: /analysis/runs/{yyyy-mm-dd}-{short-execution-id}/ (the random tail of the ID: its head is a timestamp).
    const outputFolder = (input.outputFolder ?? `/analysis/runs/${new Date().toISOString().slice(0, 10)}-${id.slice(-8)}`).replace(/\/+$/, "");
    await this.checkOutputFolder(wb, outputFolder);
    let requestId: string | null = null;
    try {
      const out = await inTransaction(this.pool, async tx => {
        await authorize(tx, user, wb, "file.write");
        if (context.agentRunId) {
          const run = (await tx.query<{ cancel_requested_at: Date | null; status: string; request_id: string | null }>("SELECT cancel_requested_at, status, request_id FROM agent_runs WHERE id=$1 FOR SHARE", [context.agentRunId])).rows[0];
          if (!run || run.cancel_requested_at || run.status !== "running") throw new ApiProblem(409, "run_terminal", "The agent run was cancelled; the code wasn't run");
          requestId = run.request_id; // the job's denials and its audit event carry the run's request ID (ticket 24)
        }
        const found = await existing(tx);
        if (found) return { ...found, created: false };
        const pinned: { as: string; version_id: string; sha256: string }[] = [];
        let total = 0;
        for (const i of input.inputs) {
          const v = isUuid(i.version_id) ? (await tx.query<{ id: string; file_id: string; sha256: string; size: number; workbench_id: string }>(
            "SELECT id, file_id, sha256, size, workbench_id FROM file_versions WHERE id=$1", [i.version_id.toLowerCase()])).rows[0] : undefined;
          const missing = `Input ${i.as}: no such file version`, details = { field: "inputs", input: i.as };
          if (!v) throw new ApiProblem(404, "not_found", missing, details);
          // Another workbench's version only through a grant reaching its live file from here (or to the user); the
          // job-worker checks the same way again before it stages the bytes (`access_revoked`, PR-9.7).
          if (v.workbench_id !== wb && !await grantReachesFile(tx, user, v.file_id, wb)) throw new AccessDenied(404, v.workbench_id, "workbench.read", missing, details);
          total += v.size;
          pinned.push({ as: i.as, version_id: v.id, sha256: v.sha256 });
        }
        if (total > PYTHON_MAX_INPUT_BYTES) throw new ApiProblem(413, "payload_too_large", `The inputs total ${total} bytes; at most ${PYTHON_MAX_INPUT_BYTES} are staged`, { field: "inputs" });
        await tx.query(`INSERT INTO jobs(id, workbench_id, type, status, payload, max_attempts, created_by_user, agent_run_id, tool_execution_id, request_id, idempotency_key, idempotency_expires_at)
          VALUES ($1, $2, 'python_execution', 'queued', $3::jsonb, 1, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NULL THEN NULL ELSE now() + interval '24 hours' END)`,
        [jobId, wb, JSON.stringify({ python_execution_id: id }), user, context.agentRunId ?? null, context.toolExecutionId ?? null, requestId, key]);
        await tx.query(`INSERT INTO sandbox_executions(id, job_id, workbench_id, tool_execution_id, tool_id, tool_version, code_text, code_sha256, limits, output_folder, status, args)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 'queued', $11::jsonb)`,
        [id, jobId, wb, context.toolExecutionId ?? null, context.toolId ?? PYTHON_TOOL_ID, context.toolVersion ?? "1.0.0", input.code, sha256(input.code), JSON.stringify({ timeout_s: input.timeoutS }), outputFolder, argsText ?? null]);
        if (pinned.length) {
          await tx.query(`INSERT INTO sandbox_execution_inputs(sandbox_execution_id, file_version_id, mount_name, sha256) SELECT $1, * FROM unnest($2::uuid[], $3::text[], $4::text[])`,
            [id, pinned.map(p => p.version_id), pinned.map(p => p.as), pinned.map(p => p.sha256)]);
        }
        if (context.toolExecutionId) await tx.query("UPDATE tool_executions SET job_id=$2 WHERE id=$1", [context.toolExecutionId, jobId]);
        // Lineage (AR-10.4, agent-tools.md › run_python), in the transaction that creates the execution.
        await recordEdges(tx, [
          ...pinned.map(p => ({ sourceType: "sandbox_execution" as const, sourceId: id, relation: "used" as const, targetType: "file_version" as const, targetId: p.version_id, workbenchId: wb })),
          ...(context.toolExecutionId ? [{ sourceType: "tool_execution" as const, sourceId: context.toolExecutionId, relation: "invoked" as const, targetType: "sandbox_execution" as const, targetId: id, workbenchId: wb }] : []),
        ]);
        // AR-13.4: every run_python call is audited; its success is written with the effect.
        await recordAudit(tx, {
          actorUserId: user, actorKind: context.agentRunId ? "agent_run" : "user", action: "python.execute", outcome: "success", workbenchId: wb,
          resourceType: "python_execution", resourceId: id, requestId,
          details: { tool_id: context.toolId ?? PYTHON_TOOL_ID, job_id: jobId, code_sha256: sha256(input.code), ...(context.toolCallId ? { tool_call_id: context.toolCallId } : {}), ...(context.agentRunId ? { agent_run_id: context.agentRunId } : {}) },
        });
        return { id, job_id: jobId, workbench_id: wb, created: true };
      });
      if (out.created) await this.publish(wb, { job_id: jobId, python_execution_id: id, status: "queued" });
      return out;
    } catch (e) {
      // Another transaction with the same tool call committed first: that one is the execution.
      if ((e as { code?: string }).code === "23505" && key) {
        const found = await existing(this.pool);
        if (found) return { ...found, created: false };
      }
      throw e;
    }
  }

  /** Published (a stream entry ID came back); false when there is no stream or the publish failed. */
  private async publish(workbenchId: string, data: Record<string, unknown>): Promise<boolean> {
    if (!this.options.events) return false;
    const id = await this.options.events.publish(workbenchId, "job_status_changed", { type: "python_execution", ...data }).catch(() => null);
    return typeof id === "string";
  }

  /**
   * The output folder must be able to take the outputs and the log (`<folder>/execution-log.txt`), checked before
   * anything runs: the log path within the path limit, no file where a folder of the path goes, and no folder named
   * like the log. Otherwise the call is `validation_failed` (an output that clashes later is rejected on its own).
   */
  private async checkOutputFolder(wb: string, folder: string): Promise<void> {
    const log = logPath(folder);
    if (log.length > 4096) throw validationFailed("output_folder is too long to hold the execution log", { field: "output_folder" });
    const parts = pathSegments(log);
    let parent = wb;
    for (const [i, name] of parts.entries()) {
      const last = i === parts.length - 1;
      const r = (await this.pool.query<{ kind: string; id: string }>(
        "SELECT 'folder' AS kind, id FROM folders WHERE parent_id = $1 AND name = $2 AND deleted_at IS NULL UNION ALL SELECT 'file', id FROM files WHERE folder_id = $1 AND name = $2 AND deleted_at IS NULL LIMIT 1",
        [parent, name])).rows[0];
      if (!r) return;
      if (last ? r.kind === "folder" : r.kind === "file") {
        throw validationFailed(last ? `output_folder already holds a folder named ${LOG_NAME}, where the execution log goes` : `output_folder runs through the file ${name}`, { field: "output_folder" });
      }
      parent = r.id;
    }
  }

  /** The job's status, for the waiting tool (no access check: the tool created it). */
  async jobStatus(jobId: string): Promise<string | undefined> {
    return (await this.pool.query<{ status: string }>("SELECT status FROM jobs WHERE id = $1", [jobId])).rows[0]?.status;
  }

  /** Records a cancel request and tells the job-worker (agent-tools.md › Cancellation). Idempotent; a terminal job is left alone. */
  async requestCancel(jobId: string): Promise<void> {
    const r = await this.pool.query("UPDATE jobs SET cancel_requested_at = COALESCE(cancel_requested_at, now()) WHERE id = $1 AND status IN " + ACTIVE_JOB, [jobId]);
    if (r.rowCount) await this.options.redis?.publish(jobControlChannel(jobId), "cancel").catch(() => undefined);
  }

  /**
   * cancelJob for a `python_execution` job (PR-1.4: owner and editor). A job never sent to the Sandbox Manager (and not
   * being sent now: no live lease) ends `cancelled` at once; otherwise the request is recorded and the job-worker
   * cancels the sandbox, committing the log only.
   */
  async cancelJob(user: string, jobId: string): Promise<void> {
    const r = await this.row(this.pool, jobId, "job");
    if (!r) throw notFound();
    await authorize(this.pool, user, r.workbench_id, "workbench.read");
    const outcome = await inTransaction(this.pool, async tx => {
      await authorize(tx, user, r.workbench_id, "simulation.submit");
      // The lease is the database's clock: judged by clock_timestamp() after the row lock, never this process's clock (ticket 50).
      const job = (await tx.query<{ status: string; submitted_attempt: number | null; sending: boolean }>("SELECT status, submitted_attempt, COALESCE(lease_until > clock_timestamp(), false) AS sending FROM jobs WHERE id = $1 FOR UPDATE", [r.job_id])).rows[0]!;
      if (!["queued", "running"].includes(job.status)) throw new ApiProblem(409, "run_terminal", "The Python execution has already finished");
      const sending = job.sending;
      if (job.submitted_attempt === null && !sending) {
        await finishPythonJob(tx, r.job_id, "cancelled", { failureCode: "cancelled", note: "Cancelled before it started." }, { cancel: true });
        return "cancelled" as const;
      }
      await tx.query("UPDATE jobs SET cancel_requested_at = COALESCE(cancel_requested_at, now()) WHERE id = $1", [r.job_id]);
      return "requested" as const;
    });
    if (outcome === "cancelled") {
      await this.options.redis?.publish(jobDoneChannel(r.job_id), "cancelled").catch(() => undefined);
      // Marked only when published; otherwise the job-worker's next pass publishes it (sandbox_executions.events_published_at).
      if (await this.publish(r.workbench_id, { job_id: r.job_id, python_execution_id: r.id, status: "cancelled", failure_code: "cancelled" })) await this.pool.query("UPDATE sandbox_executions SET events_published_at = now() WHERE id = $1", [r.id]).catch(() => undefined);
    } else await this.options.redis?.publish(jobControlChannel(r.job_id), "cancel").catch(() => undefined);
  }

  /** Whether `jobId` is a Python execution's job. */
  async isPythonJob(jobId: string): Promise<boolean> {
    return isUuid(jobId) && (await this.pool.query("SELECT 1 FROM jobs WHERE id = $1 AND type = 'python_execution'", [jobId.toLowerCase()])).rowCount === 1;
  }

  /** getPythonExecution: members of the execution's workbench (with its code); runs stay private to their user. */
  async get(user: string, id: string): Promise<PythonExecution> {
    const r = await this.row(this.pool, id);
    if (!r) throw notFound();
    await authorize(this.pool, user, r.workbench_id, "workbench.read");
    const foreign = r.inputs.filter(i => i.workbench_id !== r.workbench_id);
    // A purged input (HC-06) has no version, file or workbench any more: it is shown by name only.
    const granted = await grantedFiles(this.pool, user, [...new Set(foreign.flatMap(i => i.file_id ? [i.file_id] : []))], r.workbench_id);
    const own = r.created_by_user === user;
    const outputs = await this.outputs(r);
    return {
      id: r.id, job_id: r.job_id, workbench_id: r.workbench_id, tool_id: r.tool_id, tool_version: r.tool_version,
      tool_execution_id: own ? r.tool_execution_id : null, agent_run_id: own ? r.agent_run_id : null,
      status: r.status, failure_code: r.failure_code, exit_code: r.exit_code, code_text: r.code_text, code_sha256: r.code_sha256,
      environment: { image_digest: r.image_digest, python_version: r.python_version, package_manifest_sha256: r.package_manifest_sha256 },
      limits: r.limits, output_folder: r.output_folder,
      inputs: r.inputs.map(i => i.workbench_id === r.workbench_id || granted.has(i.file_id) ? { mount_name: i.mount_name, version_id: i.version_id, sha256: i.sha256 } : { mount_name: i.mount_name, version_id: null, sha256: null }),
      outputs: outputs.map(o => ({ id: o.id, file_id: o.file_id, version: o.version, size: o.size, media_type: o.media_type, sha256: o.sha256, created_at: o.created_at.toISOString(), provenance: { kind: "sandbox_execution", ref: r.id, user_id: o.created_by_user }, path: o.path })),
      log_version_id: r.log_file_version_id, rejected_outputs: r.rejected_outputs, stdout_bytes: r.stdout_bytes, stderr_bytes: r.stderr_bytes,
      created_at: r.created_at.toISOString(), started_at: iso(r.started_at), ended_at: iso(r.ended_at),
    };
  }

  /** The committed outputs (not the log), by path. */
  private async outputs(r: Pick<Row, "id" | "workbench_id" | "log_file_version_id">) {
    return (await this.pool.query<{ id: string; file_id: string; version: number; size: number; media_type: string; sha256: string; created_at: Date; created_by_user: string; path: string }>(
      `SELECT v.id, v.file_id, v.version, v.size, v.media_type, v.sha256, v.created_at, v.created_by_user, rtrim(folder_path(f.folder_id), '/') || '/' || f.name AS path
       FROM file_versions v JOIN files f ON f.id = v.file_id
       WHERE v.created_by_kind = 'sandbox_execution' AND v.created_by_ref = $1 AND v.workbench_id = $2 AND v.id IS DISTINCT FROM $3 ORDER BY path`,
      [r.id, r.workbench_id, r.log_file_version_id])).rows;
  }

  /** The tool's result for its own execution (agent-tools.md › run_python output). */
  async toolOutput(executionId: string): Promise<PythonToolOutput> {
    const r = (await this.row(this.pool, executionId))!;
    const log = r.log_file_version_id ? (await this.pool.query<{ file_id: string }>("SELECT file_id FROM file_versions WHERE id = $1", [r.log_file_version_id])).rows[0] : undefined;
    return {
      execution_id: r.id, job_id: r.job_id, status: r.status, failure_code: r.failure_code, exit_code: r.exit_code,
      duration_ms: r.started_at && r.ended_at ? r.ended_at.getTime() - r.started_at.getTime() : null,
      stdout_tail: r.stdout_tail ?? "", stderr_tail: r.stderr_tail ?? "",
      outputs: (await this.outputs(r)).map(o => ({ path: o.path, file_id: o.file_id, version_id: o.id, media_type: o.media_type, size: o.size })),
      rejected_outputs: r.rejected_outputs,
      log: log && r.log_file_version_id ? { file_id: log.file_id, version_id: r.log_file_version_id } : null,
      environment: { image_digest: r.image_digest, python_version: r.python_version, package_manifest_sha256: r.package_manifest_sha256 },
      output_folder: r.output_folder,
    };
  }
}

/**
 * ADR-022 for cancelAgentRun: the run's active Python jobs get a cancel request in the run cancel's transaction (the
 * tool also asks when its AbortSignal fires). Returns their IDs, to tell the job-worker after the commit.
 */
export async function requestRunPythonCancel(tx: Db, runId: string): Promise<string[]> {
  return (await tx.query<{ id: string }>(
    `UPDATE jobs SET cancel_requested_at = COALESCE(cancel_requested_at, now()) WHERE agent_run_id = $1 AND type = 'python_execution' AND status IN ${ACTIVE_JOB} RETURNING id`, [runId])).rows.map(r => r.id);
}

export interface FinishFields {
  failureCode?: PythonFailureCode | null;
  exitCode?: number | null;
  stdoutBytes?: number | null;
  stderrBytes?: number | null;
  stdoutTail?: string | null;
  stderrTail?: string | null;
  logVersionId?: string | null;
  outputFolderId?: string | null;
  rejectedOutputs?: Record<string, unknown>[];
  environment?: { image_digest?: string | null; python_version?: string | null; package_manifest_sha256?: string | null } | null;
  /** The manager's limits, merged into the recorded ones. */
  limits?: Record<string, unknown> | null;
  startedAt?: string | null;
  note?: string | null;
}

/** The job error's category for a Python failure code (`code` keeps the exact one). */
function categoryOf(code: PythonFailureCode): JobError["category"] {
  if (code === "nonzero_exit" || code === "oom" || code === "output_quota_exceeded") return "execution_failure";
  if (code === "timeout" || code === "access_revoked") return code;
  if (code === "cancelled" || code === "queue_timeout") return "cancelled";
  return "infrastructure";
}

/** NUL can't be stored in a text column; the log file keeps the original bytes. */
const storable = (s: string | null | undefined) => (s == null ? null : s.replace(/\u0000/g, "�"));

/**
 * The terminal status of a Python job and its execution, once (a job already terminal is left alone: false). Shared by
 * the API (cancelling a job never sent) and the job-worker, which calls it inside the output commit's transaction.
 */
export async function finishPythonJob(tx: Db, jobId: string, status: "succeeded" | "failed" | "cancelled", f: FinishFields = {}, options: { cancel?: boolean; onlyUnsent?: boolean } = {}): Promise<boolean> {
  const code = f.failureCode ?? null;
  const error: JobError | null = code ? { category: categoryOf(code), code, message: f.note ?? `The Python execution ended: ${code}.`, retryable: false } : null;
  const updated = await tx.query(
    `UPDATE jobs SET status = $2, failure_code = $3, error = $4::jsonb, ended_at = now(), lease_until = NULL,
       progress = CASE WHEN $2 = 'succeeded' THEN 1 ELSE progress END,
       started_at = CASE WHEN $6::timestamptz IS NOT NULL THEN COALESCE(started_at, $6::timestamptz) ELSE started_at END,
       cancel_requested_at = CASE WHEN $5 THEN COALESCE(cancel_requested_at, now()) ELSE cancel_requested_at END,
       cancel_status = CASE WHEN $5 OR ($2 = 'cancelled' AND cancel_requested_at IS NOT NULL) THEN 'accepted' ELSE cancel_status END
     WHERE id = $1 AND status IN ${ACTIVE_JOB}${options.onlyUnsent ? " AND status = 'queued' AND submitted_attempt IS NULL AND (lease_until IS NULL OR lease_until < now())" : ""} RETURNING id`,
    [jobId, status, status === "failed" ? code ?? "internal" : null, error ? JSON.stringify(error) : null, options.cancel ?? false, f.startedAt ?? null]);
  if (updated.rowCount !== 1) return false;
  await tx.query(
    `UPDATE sandbox_executions SET status = $2, failure_code = $3, exit_code = $4, stdout_bytes = $5, stderr_bytes = $6, stdout_tail = $7, stderr_tail = $8,
       log_file_version_id = $9, output_folder_id = $10, rejected_outputs = $11::jsonb,
       image_digest = COALESCE($12, image_digest), python_version = COALESCE($13, python_version), package_manifest_sha256 = COALESCE($14, package_manifest_sha256),
       limits = limits || COALESCE($15::jsonb, '{}'::jsonb), started_at = COALESCE(started_at, $16::timestamptz), ended_at = now(),
       -- Sent to the Sandbox Manager: its DELETE is owed until the manager confirms it (ticket 28; retryRemoteCleanup).
       cleanup_pending_at = CASE WHEN (SELECT submitted_attempt FROM jobs WHERE id = $1) IS NOT NULL THEN now() ELSE cleanup_pending_at END
     WHERE job_id = $1`,
    [jobId, status, status === "succeeded" ? null : code, f.exitCode ?? null, f.stdoutBytes ?? null, f.stderrBytes ?? null, storable(f.stdoutTail), storable(f.stderrTail),
      f.logVersionId ?? null, f.outputFolderId ?? null, JSON.stringify(f.rejectedOutputs ?? []),
      f.environment?.image_digest ?? null, f.environment?.python_version ?? null, f.environment?.package_manifest_sha256 ?? null, f.limits ? JSON.stringify(f.limits) : null, f.startedAt ?? null]);
  return true;
}

/** The log's path in an execution's output folder. */
export const logPath = (outputFolder: string) => `${outputFolder.replace(/\/+$/, "")}/${LOG_NAME}`;
