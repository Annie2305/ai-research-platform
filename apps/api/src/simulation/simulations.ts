import { createHmac } from "node:crypto";
import { differingFields, IDEMPOTENCY_KEY_TTL_SECONDS, keyReusedMessage } from "@arp/shared-types/idempotency";
import { Ajv2020 } from "ajv/dist/2020.js";
import type pg from "pg";
import type { FileVersion, Job, JobError, Simulation } from "@arp/shared-types";
import { inTransaction } from "../db/pool.ts";
import { toJsonb } from "../db/jsonb.ts";
import { AccessDenied, ApiProblem, notFound, validationFailed } from "../errors.ts";
import { pathSegments } from "../files/files.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { recordEdges } from "../lineage/lineage.ts";
import { recordAudit } from "../audit/audit.ts";
import { authorize } from "../workbench/authorization.ts";
import { grantedFiles, grantReachesFile } from "../workbench/grants.ts";
import type { SimulatorCapabilities } from "./simulator.ts";
import type { WorkbenchEvents } from "../events/workbench-events.ts";

/**
 * Simulation jobs (AR-6, PR-7, data-model §6) on the API and agent-worker side. Nothing here talks to a simulator:
 * submission validates against the capabilities the job-worker last reported, then records the job, the simulation
 * run, its pinned inputs and its lineage in one transaction. The job-worker (`worker.ts`) does the rest.
 */

type Db = Pick<pg.Pool, "query"> | pg.PoolClient;
type Guard = (tx: Db) => Promise<void>;

/** The one configured simulator backend (ADR-024: the mock now, the punderfill adapter later). */
export const SIMULATOR_BACKEND = "default";
export const TERMINAL_JOB_STATUSES = ["succeeded", "failed", "cancelled"] as const;
const ACTIVE = "('queued','running')";

export interface SubmitSimulationInput {
  workbenchId: string;
  inputs: { version_id: string; name: string }[];
  parameters: Record<string, unknown>;
  outputFolder?: string;
  label?: string;
}
export interface SubmitContext {
  agentRunId?: string;
  toolExecutionId?: string;
  requestId?: string;
  /** submitSimulation's Idempotency-Key: recorded on the job, so a retry after a crash finds it instead of adding one. */
  idempotencyKey?: string;
  guard?: Guard;
  committed?: () => void;
  /**
   * The `run_simulation` tool call's audit details (ticket 24): its `simulation.submit` success event is written in
   * the transaction that creates the simulation, with the run's request ID. Refusals are recorded by the tool registry.
   */
  toolAudit?: { toolId: string; toolCallId: string };
}
export type RunSimulationOutcome = "kept_running" | "cancel_requested" | "cancelled" | "not_cancellable";

interface Row {
  id: string; job_id: string; workbench_id: string; status: NonNullable<Simulation["status"]>; progress: number | null; simulator_version: string | null;
  simulator_run_id: string | null; parameters: Record<string, unknown>; output_folder: string; label: string | null; tool_execution_id: string | null;
  initiated_by_user: string; error: JobError | null; failure_code: string | null; agent_run_id: string | null; cancel_requested_at: Date | null;
  cancel_status: "accepted" | "rejected" | null; attempt: number; submitted_attempt: number | null; lease_until: Date | null;
  /** The lease is live on the database's clock (clock_timestamp(); ticket 50), read with the row. */
  lease_live: boolean; created_at: Date; started_at: Date | null; ended_at: Date | null;
  /** `file_id`/`workbench_id`: the input version's, to decide whether the viewer may still see it (never returned). */
  inputs: { name: string; version_id: string; sha256: string; file_id: string; workbench_id: string }[];
}
const SELECT = `SELECT s.id, s.job_id, s.workbench_id, j.status, j.progress, s.simulator_version, s.simulator_run_id, s.parameters, s.output_folder, s.label,
    s.tool_execution_id, s.initiated_by_user, j.error, j.failure_code, j.agent_run_id, j.cancel_requested_at, j.cancel_status, j.attempt, j.submitted_attempt, j.lease_until,
    COALESCE(j.lease_until > clock_timestamp(), false) AS lease_live,
    j.created_at, j.started_at, j.ended_at,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name', i.input_name, 'version_id', i.file_version_id, 'sha256', i.sha256, 'file_id', v.file_id, 'workbench_id', v.workbench_id) ORDER BY i.input_name)
              FROM simulation_run_inputs i LEFT JOIN file_versions v ON v.id = i.file_version_id WHERE i.simulation_run_id = s.id), '[]'::jsonb) AS inputs
  FROM simulation_runs s JOIN jobs j ON j.id = s.job_id`;

const iso = (d: Date | null) => d?.toISOString() ?? null;
const cancelStatus = (r: Pick<Row, "cancel_requested_at" | "cancel_status">) => r.cancel_requested_at ? r.cancel_status ?? "pending" : null;

/**
 * Runs are private to their user (PR-3.2): only that user sees which run and tool execution submitted a simulation.
 * `visibleInputs`: the input versions the viewer may see; any other input (another workbench's version no active grant
 * reaches from this simulation's workbench or the viewer, e.g. after revocation) keeps its name only (ticket 25).
 */
function toSimulation(r: Row, viewer: string, visibleInputs: Set<string>): Simulation {
  const own = r.initiated_by_user === viewer;
  return {
    id: r.id, job_id: r.job_id, workbench_id: r.workbench_id, status: r.status, progress: r.progress, simulator_version: r.simulator_version,
    parameters: r.parameters, output_folder: r.output_folder, label: r.label,
    inputs: r.inputs.map(i => visibleInputs.has(i.version_id) ? { name: i.name, version_id: i.version_id, sha256: i.sha256 } : { name: i.name, version_id: null, sha256: null }),
    agent_run_id: own ? r.agent_run_id : null, tool_execution_id: own ? r.tool_execution_id : null,
    cancel_requested: r.cancel_requested_at !== null, cancel_status: cancelStatus(r), failure_code: r.failure_code, error: r.error,
    created_at: r.created_at.toISOString(), started_at: iso(r.started_at), ended_at: iso(r.ended_at),
  };
}
/**
 * Jobs of either recorded kind (simulation, ticket 22; python_execution, ticket 27), as the jobs routes show them.
 * Runs are private (PR-3.2): only the job's own user sees its agent run.
 */
interface JobRow {
  job_id: string; workbench_id: string; type: "simulation" | "python_execution"; status: NonNullable<Job["status"]>; progress: number | null; failure_code: string | null;
  error: JobError | null; agent_run_id: string | null; initiated_by_user: string; cancel_requested_at: Date | null; cancel_status: "accepted" | "rejected" | null;
  attempt: number; created_at: Date; started_at: Date | null; ended_at: Date | null; simulation_id: string | null; python_execution_id: string | null;
}
const JOB_SELECT = `SELECT j.id AS job_id, j.workbench_id, j.type, j.status, j.progress, j.failure_code, j.error, j.agent_run_id, j.created_by_user AS initiated_by_user,
    j.cancel_requested_at, j.cancel_status, j.attempt, j.created_at, j.started_at, j.ended_at, s.id AS simulation_id, x.id AS python_execution_id
  FROM jobs j LEFT JOIN simulation_runs s ON s.job_id = j.id LEFT JOIN sandbox_executions x ON x.job_id = j.id`;
const RECORDED_JOB_TYPES = ["simulation", "python_execution"];
function toJob(r: JobRow, viewer: string): Job {
  return {
    id: r.job_id, workbench_id: r.workbench_id, type: r.type, status: r.status, progress: r.progress, failure_code: r.failure_code, error: r.error,
    agent_run_id: r.initiated_by_user === viewer ? r.agent_run_id : null, simulation_id: r.simulation_id, python_execution_id: r.python_execution_id,
    cancel_requested: r.cancel_requested_at !== null, cancel_status: cancelStatus(r), attempt: r.attempt,
    created_at: r.created_at.toISOString(), started_at: iso(r.started_at), ended_at: iso(r.ended_at),
  };
}
/** A simulation's row as its job. */
const simulationJob = (r: Row): JobRow => ({ ...r, type: "simulation", simulation_id: r.id, python_execution_id: null });

const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
const validators = new Map<string, ReturnType<typeof ajv.compile>>();
export function parameterProblems(schema: Record<string, unknown>, parameters: unknown): string[] {
  const key = JSON.stringify(schema);
  let validate = validators.get(key);
  if (!validate) {
    validate = ajv.compile(schema);
    if (validators.size > 16) validators.clear();
    validators.set(key, validate);
  }
  return validate(parameters) ? [] : (validate.errors ?? []).map(e => `${e.instancePath || "(root)"} ${e.message ?? "is invalid"}`).slice(0, 20);
}

/** Object keys sorted at every level, so equal requests digest equally. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  return JSON.stringify(value);
}

export async function loadCapabilities(db: Db): Promise<SimulatorCapabilities | undefined> {
  return (await db.query<{ capabilities: SimulatorCapabilities }>("SELECT capabilities FROM simulator_capabilities WHERE backend=$1", [SIMULATOR_BACKEND])).rows[0]?.capabilities;
}
export async function storeCapabilities(db: Db, capabilities: SimulatorCapabilities): Promise<void> {
  await db.query(`INSERT INTO simulator_capabilities(backend, capabilities, refreshed_at) VALUES ($1, $2::jsonb, now())
    ON CONFLICT (backend) DO UPDATE SET capabilities = EXCLUDED.capabilities, refreshed_at = now()`, [SIMULATOR_BACKEND, JSON.stringify(capabilities)]);
}

export class Simulations {
  constructor(private readonly pool: pg.Pool, private readonly options: { maxAttempts?: number; events?: WorkbenchEvents; idempotencySecret?: string } = {}) {}

  private async row(db: Db, id: string, by: "simulation" | "job" = "simulation", lock = false): Promise<Row | undefined> {
    if (!isUuid(id)) return undefined;
    return (await db.query<Row>(`${SELECT} WHERE ${by === "job" ? "s.job_id" : "s.id"} = $1${lock ? " FOR UPDATE OF j" : ""}`, [id])).rows[0];
  }
  /** The simulation if the caller can read its workbench (and it is in `workbenchId`, when given: the tool boundary). */
  private async readable(user: string, id: string, by: "simulation" | "job" = "simulation", workbenchId?: string, db: Db = this.pool): Promise<Row> {
    const r = await this.row(db, id, by);
    if (!r || (workbenchId !== undefined && r.workbench_id !== workbenchId)) throw notFound();
    await authorize(db, user, r.workbench_id, "workbench.read");
    return r;
  }

  /** The simulation as `user` may see it: inputs from another workbench only while a grant still reaches them. */
  private async shown(user: string, r: Row, db: Db = this.pool): Promise<Simulation> {
    const foreign = r.inputs.filter(i => i.workbench_id !== r.workbench_id);
    // A purged input (HC-06) has no version, file or workbench any more: it is shown by name only.
    const granted = await grantedFiles(db, user, [...new Set(foreign.flatMap(i => i.file_id ? [i.file_id] : []))], r.workbench_id);
    return toSimulation(r, user, new Set(r.inputs.filter(i => i.workbench_id === r.workbench_id || granted.has(i.file_id)).map(i => i.version_id)));
  }

  /** Access check of submitSimulation without the effect (an Idempotency-Key replay runs it first). */
  async authorizeSubmit(user: string, workbenchId: string): Promise<void> {
    await authorize(this.pool, user, workbenchId, "simulation.submit");
  }

  async submit(user: string, input: SubmitSimulationInput, context: SubmitContext = {}): Promise<Simulation> {
    // Compared as text with database IDs below: one spelling, the database's.
    const wb = typeof input.workbenchId === "string" ? input.workbenchId.toLowerCase() : input.workbenchId;
    await authorize(this.pool, user, wb, "simulation.submit");
    if (!Array.isArray(input.inputs) || input.inputs.length === 0) throw validationFailed("At least one input is required", { field: "inputs" });
    if (!input.parameters || typeof input.parameters !== "object" || Array.isArray(input.parameters)) throw validationFailed("parameters must be an object", { field: "parameters" });
    const names = input.inputs.map(i => i.name);
    if (new Set(names).size !== names.length) throw validationFailed("Input names must be unique", { field: "inputs" });
    if (input.outputFolder !== undefined) pathSegments(input.outputFolder);
    if (input.label !== undefined && (typeof input.label !== "string" || input.label.length < 1 || input.label.length > 200)) throw validationFailed("label must be 1–200 characters", { field: "label" });

    const capabilities = await loadCapabilities(this.pool);
    if (!capabilities) throw new ApiProblem(503, "simulator_unavailable", "The simulator hasn't reported its capabilities yet; try again shortly", undefined, true);
    const accepted = new Map(capabilities.accepted_inputs.map(a => [a.name, a]));
    const unknown = names.filter(n => !accepted.has(n));
    const missing = capabilities.accepted_inputs.filter(a => a.required && !names.includes(a.name)).map(a => a.name);
    if (unknown.length || missing.length) throw validationFailed(`The simulator ${unknown.length ? `doesn't accept input ${unknown.join(", ")}` : `requires input ${missing.join(", ")}`}`, { field: "inputs", unknown, missing, accepted: [...accepted.keys()] });
    const problems = parameterProblems(capabilities.parameters_schema, input.parameters);
    if (problems.length) throw validationFailed("parameters don't match the simulator's parameter schema", { field: "parameters", issues: problems });

    const id = uuidv7();
    const jobId = uuidv7();
    const outputFolder = input.outputFolder ?? `/simulations/${id}`;
    // Scoped like the Idempotency-Key wrapper: operation + user + key, whatever the workbench (ticket 38).
    const scopedKey = context.idempotencyKey === undefined ? null : `submitSimulation:${user}:${context.idempotencyKey}`;
    const fields = { workbench_id: wb, inputs: input.inputs, parameters: input.parameters, output_folder: input.outputFolder ?? null, label: input.label ?? null };
    const secret = this.options.idempotencySecret ?? "arp-simulation-idempotency";
    const requestFields = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, createHmac("sha256", secret).update(`${scopedKey}\u0000${k}\u0000${canonicalJson(v)}`).digest("hex")]));
    let runRequestId: string | null = null;
    const row = await inTransaction(this.pool, async tx => {
      await authorize(tx, user, wb, "simulation.submit");
      // D-06: a run whose cancellation was requested submits nothing more, so cancelling it with
      // `cancel_simulations` sees every simulation it submitted (the cancel holds this row while it lists them).
      if (context.agentRunId) {
        const run = (await tx.query<{ cancel_requested_at: Date | null; status: string; request_id: string | null }>("SELECT cancel_requested_at, status, request_id FROM agent_runs WHERE id=$1 FOR SHARE", [context.agentRunId])).rows[0];
        if (!run || run.cancel_requested_at || run.status !== "running") throw new ApiProblem(409, "run_terminal", "The agent run was cancelled; the simulation wasn't submitted");
        runRequestId = run.request_id; // a tool's job carries its run's request ID (worker denials, ticket 24)
      }
      const pinned: { name: string; version_id: string; sha256: string; size: number; media_type: string }[] = [];
      for (const i of input.inputs) {
        // Exact versions of this workbench's files (PR-7.2); a deleted file's version stays usable by ID, like read_file.
        // Another workbench's version only when a grant to this workbench or the user reaches its live file (PR-9.4);
        // the job-worker re-checks it when the job starts (`access_revoked`, PR-9.7).
        const v = isUuid(i.version_id) ? (await tx.query<{ id: string; file_id: string; sha256: string; size: number; media_type: string; workbench_id: string }>(
          "SELECT id, file_id, sha256, size, media_type, workbench_id FROM file_versions WHERE id=$1", [i.version_id])).rows[0] : undefined;
        const missing = `Input ${i.name}: no such file version in this workbench`, details = { field: "inputs", input: i.name };
        if (!v) throw new ApiProblem(404, "not_found", missing, details);
        // Another workbench's version no grant reaches: an authorisation denial (audited as one), still 404 to the caller.
        if (v.workbench_id !== wb && !await grantReachesFile(tx, user, v.file_id, wb)) throw new AccessDenied(404, v.workbench_id, "workbench.read", missing, details);
        const spec = accepted.get(i.name)!;
        if (spec.max_bytes !== undefined && v.size > spec.max_bytes) throw validationFailed(`Input ${i.name} is larger than the simulator accepts (${spec.max_bytes} bytes)`, { field: "inputs", input: i.name });
        if (spec.media_types.length && !spec.media_types.includes(v.media_type)) throw validationFailed(`Input ${i.name} must be ${spec.media_types.join(" or ")}, not ${v.media_type}`, { field: "inputs", input: i.name });
        pinned.push({ name: i.name, version_id: v.id, sha256: v.sha256, size: v.size, media_type: v.media_type });
      }
      await context.guard?.(tx);
      if (scopedKey) {
        // An expired key may be used again (24 h, like the wrapper's results).
        await tx.query("UPDATE jobs SET idempotency_key = NULL, idempotency_expires_at = NULL WHERE idempotency_key = $1 AND idempotency_expires_at <= clock_timestamp()", [scopedKey]);
        // A first request that committed but crashed before its result was stored: answer with its simulation.
        const earlier = (await tx.query<{ id: string; workbench_id: string; request_fields: Record<string, string> | null }>(
          `SELECT s.id, s.workbench_id, j.payload->'request_fields' AS request_fields FROM jobs j JOIN simulation_runs s ON s.job_id = j.id
           WHERE j.idempotency_key = $1`, [scopedKey])).rows[0];
        if (earlier) {
          // Like a stored replay: the route's access check against the original target first (404/403), before
          // anything about the first request is compared or returned.
          await authorize(tx, user, earlier.workbench_id, "simulation.submit");
          const differ = differingFields(earlier.request_fields ?? {}, requestFields);
          if (differ.length) throw new ApiProblem(422, "idempotency_key_reused", keyReusedMessage("submitSimulation", differ), { fields: differ });
          return (await this.row(tx, earlier.id))!;
        }
      }
      try {
        await tx.query(`INSERT INTO jobs(id, workbench_id, type, status, payload, max_attempts, created_by_user, agent_run_id, tool_execution_id, request_id, idempotency_key, idempotency_expires_at)
          VALUES ($1, $2, 'simulation', 'queued', $3::jsonb, $4, $5, $6, $7, $8, $9, CASE WHEN $9::text IS NULL THEN NULL ELSE clock_timestamp() + make_interval(secs => $10) END)`,
        [jobId, wb, JSON.stringify({ simulation_id: id, ...(scopedKey ? { request_fields: requestFields } : {}) }), this.options.maxAttempts ?? 3, user, context.agentRunId ?? null, context.toolExecutionId ?? null, context.requestId ?? runRequestId, scopedKey, IDEMPOTENCY_KEY_TTL_SECONDS]);
      } catch (e) {
        // Another transaction with the same key committed first (the unique constraint caught it).
        if ((e as { code?: string }).code === "23505") throw new ApiProblem(409, "idempotency_request_in_progress", "A request with this Idempotency-Key is still running", undefined, true);
        throw e;
      }
      await tx.query(`INSERT INTO simulation_runs(id, job_id, workbench_id, tool_execution_id, initiated_by_user, label, parameters, output_folder, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'queued')`,
      [id, jobId, wb, context.toolExecutionId ?? null, user, input.label ?? null, toJsonb(input.parameters), outputFolder]);
      await tx.query(`INSERT INTO simulation_run_inputs(simulation_run_id, file_version_id, input_name, sha256)
        SELECT $1, * FROM unnest($2::uuid[], $3::text[], $4::text[])`, [id, pinned.map(p => p.version_id), pinned.map(p => p.name), pinned.map(p => p.sha256)]);
      if (context.toolExecutionId) await tx.query("UPDATE tool_executions SET job_id=$2 WHERE id=$1", [context.toolExecutionId, jobId]);
      // Lineage (AR-10.1, agent-tools.md run_simulation), in the transaction that creates the run.
      await recordEdges(tx, [
        ...pinned.map(p => ({ sourceType: "simulation_run" as const, sourceId: id, relation: "used" as const, targetType: "file_version" as const, targetId: p.version_id, workbenchId: wb })),
        ...(context.toolExecutionId ? [{ sourceType: "tool_execution" as const, sourceId: context.toolExecutionId, relation: "invoked" as const, targetType: "simulation_run" as const, targetId: id, workbenchId: wb }] : []),
      ]);
      if (context.toolAudit) {
        await recordAudit(tx, {
          actorUserId: user, actorKind: "agent_run", action: "simulation.submit", outcome: "success", workbenchId: wb, resourceType: "simulation", resourceId: id,
          requestId: runRequestId, details: { tool_id: context.toolAudit.toolId, tool_call_id: context.toolAudit.toolCallId, ...(context.agentRunId ? { agent_run_id: context.agentRunId } : {}) },
        });
      }
      return (await this.row(tx, id))!;
    });
    context.committed?.();
    return this.shown(user, row);
  }

  async get(user: string, id: string, workbenchId?: string): Promise<Simulation> {
    return this.shown(user, await this.readable(user, id, "simulation", workbenchId));
  }

  /** The committed output versions, once the simulation has succeeded. */
  async results(user: string, id: string, workbenchId?: string): Promise<{ simulation_id: string; simulator_version: string | null; outputs: (FileVersion & { path: string; name: string })[] }> {
    const r = await this.readable(user, id, "simulation", workbenchId);
    if (r.status !== "succeeded") throw new ApiProblem(409, "conflict", `The simulation hasn't succeeded (status ${r.status})`, { status: r.status });
    const outputs = (await this.pool.query<{ id: string; file_id: string; version: number; size: number; media_type: string; sha256: string; created_at: Date; created_by_user: string; name: string; path: string }>(
      `SELECT v.id, v.file_id, v.version, v.size, v.media_type, v.sha256, v.created_at, v.created_by_user, f.name,
              rtrim(folder_path(f.folder_id), '/') || '/' || f.name AS path
       FROM file_versions v JOIN files f ON f.id = v.file_id
       WHERE v.created_by_kind = 'simulation_run' AND v.created_by_ref = $1 AND v.workbench_id = $2 ORDER BY f.name`, [r.id, r.workbench_id])).rows;
    return {
      simulation_id: r.id, simulator_version: r.simulator_version,
      outputs: outputs.map(o => ({ id: o.id, file_id: o.file_id, version: o.version, size: o.size, media_type: o.media_type, sha256: o.sha256, created_at: o.created_at.toISOString(), provenance: { kind: "simulation_run", ref: r.id, user_id: o.created_by_user }, name: o.name, path: o.path })),
    };
  }

  /** Any recorded job (simulation or Python execution) the caller can read. */
  async getJob(user: string, jobId: string): Promise<Job> {
    const r = isUuid(jobId) ? (await this.pool.query<JobRow>(`${JOB_SELECT} WHERE j.id = $1 AND j.type = ANY($2::text[])`, [jobId.toLowerCase(), RECORDED_JOB_TYPES])).rows[0] : undefined;
    if (!r) throw notFound();
    await authorize(this.pool, user, r.workbench_id, "workbench.read");
    return toJob(r, user);
  }

  /** Newest first, at most 200; `cursor` is the last job ID of the previous page. */
  async listJobs(user: string, workbenchId: string, filter: { type?: string; agentRunId?: string; cursor?: string } = {}): Promise<Job[]> {
    await authorize(this.pool, user, workbenchId, "workbench.read");
    if (filter.type !== undefined && !RECORDED_JOB_TYPES.includes(filter.type)) return []; // only simulation and Python jobs are recorded as jobs so far
    if (filter.agentRunId !== undefined && !isUuid(filter.agentRunId)) throw validationFailed("agent_run_id must be a UUID", { field: "agent_run_id" });
    if (filter.cursor !== undefined && !isUuid(filter.cursor)) throw validationFailed("cursor is not valid", { field: "cursor" });
    const params: unknown[] = [workbenchId, filter.type ? [filter.type] : RECORDED_JOB_TYPES];
    let where = "j.workbench_id = $1 AND j.type = ANY($2::text[])";
    if (filter.agentRunId) { params.push(filter.agentRunId, user); where += ` AND j.agent_run_id = $${params.length - 1} AND j.created_by_user = $${params.length}`; }
    if (filter.cursor) {
      // Resolved inside this workbench only: an unknown and another workbench's job are the same invalid cursor.
      const known = await this.pool.query("SELECT 1 FROM jobs WHERE id = $1 AND workbench_id = $2", [filter.cursor, workbenchId]);
      if (known.rowCount !== 1) throw validationFailed("cursor is not valid", { field: "cursor" });
      params.push(filter.cursor);
      where += ` AND (j.created_at, j.id) < (SELECT created_at, id FROM jobs WHERE id = $${params.length} AND workbench_id = $1)`;
    }
    const rows = (await this.pool.query<JobRow>(`${JOB_SELECT} WHERE ${where} ORDER BY j.created_at DESC, j.id DESC LIMIT 200`, params)).rows;
    return rows.map(r => toJob(r, user));
  }

  /**
   * The job cancel path (cancelJob, cancelSimulation, D-06). Idempotent. A job the simulator hasn't accepted (and no
   * job-worker is submitting) ends `cancelled` at once (AR-6.3); otherwise the request is recorded and the job-worker
   * forwards it. A simulator without cancellation refuses with `not_cancellable` (ADR-024): it will finish.
   */
  async cancelJob(user: string, jobId: string): Promise<Job> {
    const r = await this.cancelRow(user, jobId);
    await this.announce([r]);
    return toJob(simulationJob(r), user);
  }
  async cancel(user: string, simulationId: string): Promise<Simulation> {
    const r = await this.readable(user, simulationId);
    const after = await this.cancelRow(user, r.job_id);
    await this.announce([after]);
    return this.shown(user, after);
  }
  /** A job the API itself cancelled (before the simulator had it) is published like the job-worker's terminal states. */
  private async announce(rows: Pick<Row, "id" | "job_id" | "workbench_id" | "status" | "progress">[]) {
    for (const r of rows) {
      if (r.status !== "cancelled") continue;
      await this.options.events?.publish(r.workbench_id, "job_status_changed", { job_id: r.job_id, type: "simulation", simulation_id: r.id, status: "cancelled", progress: r.progress })
        .catch(() => undefined); // the stream is not the record; a re-list shows the state
    }
  }
  /** After a D-06 run cancel committed: the terminal events of the simulations it cancelled outright. */
  async announceCancelled(outcomes: { simulation_id: string; outcome: RunSimulationOutcome }[]) {
    const ids = outcomes.filter(o => o.outcome === "cancelled").map(o => o.simulation_id);
    if (!ids.length) return;
    await this.announce((await this.pool.query<Row>(`${SELECT} WHERE s.id = ANY($1::uuid[])`, [ids])).rows);
  }
  /** In `within`, the caller's transaction (D-06), otherwise its own. Every read uses that connection too. */
  private async cancelRow(user: string, jobId: string, within?: pg.PoolClient): Promise<Row> {
    await this.readable(user, jobId, "job", undefined, within ?? this.pool);
    const capabilities = await loadCapabilities(within ?? this.pool);
    const work = async (tx: pg.PoolClient) => {
      const r = await this.row(tx, jobId, "job", true);
      if (!r) throw notFound();
      await authorize(tx, user, r.workbench_id, "simulation.submit");
      if ((TERMINAL_JOB_STATUSES as readonly string[]).includes(r.status)) throw new ApiProblem(409, "run_terminal", "The simulation has already finished");
      // Read under the row lock (`row(..., true)`), on the database's clock (ticket 50).
      const submitting = r.lease_live;
      // A job whose current attempt was never sent (a new job, or a retry not yet submitted) ends here. After a send
      // whose outcome is unknown the simulator may have a run, so the request is recorded and the job-worker
      // resubmits with the same key to learn it, then cancels it.
      const ambiguous = r.simulator_run_id === null && r.submitted_attempt !== null && r.submitted_attempt === r.attempt;
      if (r.simulator_run_id === null && !submitting && !ambiguous) {
        await finishJob(tx, r.job_id, "cancelled", { category: "cancelled", code: "cancelled", message: "Cancelled before the simulator started it." }, { cancel: true });
      } else {
        if ((r.simulator_run_id !== null || ambiguous) && capabilities && !capabilities.supports_cancel) {
          throw new ApiProblem(409, "not_cancellable", "This simulator can't cancel simulations; the simulation will continue and finish on its own.", { simulation_id: r.id });
        }
        if (r.cancel_status === "rejected") throw new ApiProblem(409, "not_cancellable", "The simulator refused to cancel this simulation; it will continue.", { simulation_id: r.id });
        await tx.query("UPDATE jobs SET cancel_requested_at = COALESCE(cancel_requested_at, now()) WHERE id=$1", [r.job_id]);
      }
      return (await this.row(tx, jobId, "job"))!;
    };
    return within ? work(within) : inTransaction(this.pool, work);
  }

  /**
   * D-06 for cancelAgentRun: every active simulation of the run, cancelled through the job cancel path when `stop`,
   * otherwise left running. Called in the run cancel's transaction, after its request is recorded: a `run_simulation`
   * still submitting holds the run row (FOR SHARE) until it commits, and any later one is refused, so none is missed.
   * A refusal (`not_cancellable`) throws before any write, so it never rolls the run's cancel back.
   */
  async forRunCancel(user: string, runId: string, stop: boolean, tx?: pg.PoolClient): Promise<{ simulation_id: string; job_id: string; outcome: RunSimulationOutcome }[]> {
    const active = (await (tx ?? this.pool).query<{ id: string; job_id: string }>(
      `SELECT s.id, s.job_id FROM jobs j JOIN simulation_runs s ON s.job_id = j.id WHERE j.agent_run_id = $1 AND j.status IN ${ACTIVE} ORDER BY j.created_at`, [runId])).rows;
    const out: { simulation_id: string; job_id: string; outcome: RunSimulationOutcome }[] = [];
    for (const a of active) {
      if (!stop) { out.push({ simulation_id: a.id, job_id: a.job_id, outcome: "kept_running" }); continue; }
      try {
        const job = await this.cancelRow(user, a.job_id, tx);
        out.push({ simulation_id: a.id, job_id: a.job_id, outcome: job.status === "cancelled" ? "cancelled" : "cancel_requested" });
      } catch (e) {
        if (e instanceof ApiProblem && e.code === "not_cancellable") out.push({ simulation_id: a.id, job_id: a.job_id, outcome: "not_cancellable" });
        else if (e instanceof ApiProblem && e.code === "run_terminal") continue; // finished meanwhile
        else if (e instanceof ApiProblem && (e.code === "forbidden" || e.code === "not_found")) out.push({ simulation_id: a.id, job_id: a.job_id, outcome: "kept_running" });
        else throw e;
      }
    }
    return out;
  }
}

/**
 * Terminal status for a simulation job and its run, once (a job already terminal is left alone and `false` returned).
 * Shared by the API (cancelling an unsubmitted job) and the job-worker.
 */
export async function finishJob(tx: Db, jobId: string, status: "succeeded" | "failed" | "cancelled", error: JobError | null, options: { cancel?: boolean } = {}): Promise<boolean> {
  const updated = await tx.query(
    `UPDATE jobs SET status = $2, failure_code = $3, error = $4::jsonb, ended_at = now(), lease_until = NULL,
       progress = CASE WHEN $2 = 'succeeded' THEN 1 ELSE progress END,
       cancel_requested_at = CASE WHEN $5 THEN COALESCE(cancel_requested_at, now()) ELSE cancel_requested_at END,
       cancel_status = CASE WHEN $5 OR ($2 = 'cancelled' AND cancel_requested_at IS NOT NULL) THEN 'accepted' ELSE cancel_status END
     WHERE id = $1 AND status IN ${ACTIVE} RETURNING id`,
    [jobId, status, status === "failed" ? error?.category ?? "infrastructure" : null, error ? JSON.stringify(error) : null, options.cancel ?? false]);
  if (updated.rowCount !== 1) return false;
  await tx.query("UPDATE simulation_runs SET status = $2, error = $3::jsonb, ended_at = now() WHERE job_id = $1", [jobId, status, error ? JSON.stringify(error) : null]);
  return true;
}

