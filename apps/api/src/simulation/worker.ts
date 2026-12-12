import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { JobError } from "@arp/shared-types";
import { inTransaction } from "../db/pool.ts";
import { AccessDenied, ApiProblem, isDenial } from "../errors.ts";
import { recordAudit } from "../audit/audit.ts";
import { MAX_FILE_BYTES, type Files } from "../files/files.ts";
import type { WorkbenchEvents } from "../events/workbench-events.ts";
import { authorize } from "../workbench/authorization.ts";
import { grantReachesFile } from "../workbench/grants.ts";
import { finishJob, loadCapabilities, storeCapabilities } from "./simulations.ts";
import { SimulatorError, type Simulator, type SimulatorCapabilities, type SimulatorRun } from "./simulator.ts";

/**
 * The job-worker's simulation pass (AR-6, ADR-024, component-architecture §4.4 and §5). PostgreSQL holds every job's
 * state. A pass claims due jobs one at a time, least recently worked first (so a stuck job never starves the others),
 * under a lease that belongs to this claim (`lease_owner`), is renewed while the step runs, is checked inside every
 * write (a worker whose lease was taken over changes nothing) and is released only by its owner. Each claim moves the
 * job one step:
 *
 * - **Submit** a queued job: re-authorise the submitting user (`simulation.submit`, I-6), read its pinned inputs
 *   (verified and re-authorised), send them with `Idempotency-Key` = job + attempt. The key stays the same until the
 *   outcome is known (a lost response is retried with it and the simulator answers with the run it accepted); only a
 *   resubmission after a terminal transient failure takes the next attempt's key.
 * - **Deadline** first: a run past its platform deadline is cancelled (best effort) and fails with `timeout`, even while
 *   the simulator is unreachable.
 * - **Cancel** (ADR-022 via `jobs.cancel_requested_at`) is forwarded when the simulator supports it; the answer is
 *   recorded (`cancel_status`) and published.
 * - **Poll** status and progress (job and run rows in one transaction), publishing `job_status_changed`.
 * - **Commit** a success: refuse outputs over the file limit from the manifest, download each artefact (capped at its
 *   declared size, SHA-256 verified), then commit every output version, its `generated_by` edge and the terminal status
 *   in one transaction; publish `file_version_created`; release simulator-side data.
 * - **Transient failures** (unreachable, 5xx, retryable `infrastructure`) back off exponentially and, after
 *   `maxTransientFailures` in a row, fail the job with `simulator_unavailable` (AR-6.4). A run the simulator no longer
 *   knows is "simulation service restarted; job lost". A run that fails with a retryable `infrastructure` error is
 *   resubmitted up to `max_attempts`.
 */

export type Log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

export interface SimulationWorkerOptions {
  pool: pg.Pool;
  simulator: Simulator;
  files: Files;
  events?: WorkbenchEvents;
  log?: Log;
  /** How long a claim holds a job; renewed every third of it while the step runs. */
  leaseSeconds?: number;
  /** `RunManifest.timeout_s` sent with every run (`SIMULATION_TIMEOUT_S`). */
  timeoutSeconds?: number;
  /** Extra time past `timeout_s` before the platform gives up on a run that never ends. */
  deadlineGraceSeconds?: number;
  /** Capabilities are re-read this often. */
  capabilitiesTtlMs?: number;
  /** Jobs per pass. */
  batch?: number;
  /** Consecutive transient failures before `simulator_unavailable`. */
  maxTransientFailures?: number;
  /** Backoff after the n-th transient failure: min(base · 2^(n-1), max). */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Largest output artefact accepted (the file limit). */
  maxOutputBytes?: number;
  /** Largest total of a run's declared artefacts, checked before any download (`MAX_RUN_OUTPUT_BYTES`). */
  maxRunOutputBytes?: number;
}

/** A run's outputs are buffered until they commit together, so their total is bounded (ticket 22). */
export const MAX_RUN_OUTPUT_BYTES = 200 * 1024 * 1024;

/** The submitter's account must still be active (I-6); `authorize` checks membership and role. */
async function activeUser(db: Pick<pg.Pool, "query">, userId: string): Promise<boolean> {
  return (await db.query<{ status: string }>("SELECT status FROM users WHERE id = $1", [userId])).rows[0]?.status === "active";
}

interface JobRow {
  job_id: string; simulation_id: string; workbench_id: string; status: string; progress: number | null; attempt: number; submitted_attempt: number | null; max_attempts: number;
  cancel_requested_at: Date | null; cancel_status: string | null; timeout_at: Date | null; request_id: string | null; transient_failures: number;
  /** The database's clock when the row was read, and this process's monotonic clock then (`dbNow`; ticket 50). */
  db_now: Date; loaded_mono: number;
  simulator_run_id: string | null; simulator_version: string | null; parameters: Record<string, unknown>; output_folder: string; initiated_by_user: string;
}
interface Lease { jobId: string; token: string }

/** This claim's lease was taken over (it expired); its owner now is another worker. */
class LeaseLost extends Error {}

const lost: JobError = { category: "infrastructure", code: "job_lost", message: "simulation service restarted; job lost", retryable: false };
const asJobError = (e: SimulatorError): JobError => ({ category: e.category, code: e.code, message: e.message, retryable: e.retryable, ...(e.body.details ? { details: e.body.details } : {}) });
/** AR-6.4: only transient infrastructure failures are retried. */
const transient = (e: unknown): e is SimulatorError => e instanceof SimulatorError && e.category === "infrastructure" && e.retryable && e.status !== 404 && e.code !== "checksum_mismatch";

export class SimulationWorker {
  private capabilities: SimulatorCapabilities | undefined;
  /** When this process last read them, on its monotonic clock (ticket 50: a wall-clock step must not stretch the cache). */
  private capabilitiesAt: number | undefined;
  private readonly log: Log;
  constructor(private readonly o: SimulationWorkerOptions) {
    this.log = o.log ?? (() => undefined);
  }

  /**
   * True once this process has read the capabilities from its configured simulator (not merely loaded a row a
   * previous deployment or another endpoint left in `simulator_capabilities`). Built-in bundle seeding waits for it.
   */
  get capabilitiesReported(): boolean {
    return this.capabilitiesAt !== undefined;
  }

  /** Asks the simulator for its capabilities and records them for the API's submission checks. */
  async refreshCapabilities(force = false): Promise<SimulatorCapabilities | undefined> {
    if (!force && this.capabilities && this.capabilitiesAt !== undefined && performance.now() - this.capabilitiesAt < (this.o.capabilitiesTtlMs ?? 60_000)) return this.capabilities;
    try {
      const capabilities = await this.o.simulator.capabilities();
      await storeCapabilities(this.o.pool, capabilities);
      this.capabilities = capabilities;
      this.capabilitiesAt = performance.now();
    } catch (e) {
      this.log("warn", "simulator capabilities unavailable", { error: (e as Error).message });
      this.capabilities ??= await loadCapabilities(this.o.pool);
    }
    return this.capabilities;
  }

  /** One pass: up to `batch` due jobs, each claimed, stepped and released in turn. Returns how many it worked on. */
  async runCycle(shouldStop: () => boolean = () => false): Promise<number> {
    const capabilities = await this.refreshCapabilities();
    const started = (await this.o.pool.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
    let worked = 0;
    for (let i = 0; i < (this.o.batch ?? 16) && !shouldStop(); i++) {
      const lease = await this.claim(started);
      if (!lease) break;
      worked++;
      await this.work(lease, capabilities);
    }
    return worked;
  }

  /** The least recently worked due job not already worked in this pass, leased to a fresh token. */
  private async claim(passStarted: Date): Promise<Lease | undefined> {
    const token = randomUUID();
    const row = (await this.o.pool.query<{ id: string }>(
      `UPDATE jobs SET lease_until = now() + make_interval(secs => $1), lease_owner = $2 WHERE id = (
         SELECT id FROM jobs WHERE type = 'simulation' AND status IN ('queued','running')
           AND (lease_until IS NULL OR lease_until < now()) AND (next_attempt_at IS NULL OR next_attempt_at <= now())
           AND (polled_at IS NULL OR polled_at < $3)
         ORDER BY polled_at NULLS FIRST, created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id`,
      [this.o.leaseSeconds ?? 120, token, passStarted])).rows[0];
    return row && { jobId: row.id, token };
  }

  private async work(lease: Lease, capabilities: SimulatorCapabilities | undefined) {
    const seconds = this.o.leaseSeconds ?? 120;
    const renew = setInterval(() => {
      this.o.pool.query("UPDATE jobs SET lease_until = clock_timestamp() + make_interval(secs => $3) WHERE id = $1 AND lease_owner = $2", [lease.jobId, lease.token, seconds])
        .catch((e: Error) => this.log("warn", "simulation lease renewal failed", { job_id: lease.jobId, error: e.message }));
    }, (seconds * 1000) / 3);
    try {
      await this.step(lease, capabilities);
    } catch (e) {
      if (e instanceof LeaseLost) this.log("warn", "simulation lease lost; another job-worker continues", { job_id: lease.jobId });
      else this.log("error", "simulation job step failed", { job_id: lease.jobId, error: (e as Error).message });
    } finally {
      clearInterval(renew);
      await this.o.pool.query("UPDATE jobs SET lease_until = NULL, lease_owner = NULL, polled_at = clock_timestamp() WHERE id = $1 AND lease_owner = $2", [lease.jobId, lease.token])
        .catch(() => undefined);
    }
  }

  /** A write under this claim's lease, or `LeaseLost` (nothing written). */
  private fenced<T>(lease: Lease, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
    return inTransaction(this.o.pool, async (tx) => {
      const held = await tx.query("SELECT 1 FROM jobs WHERE id = $1 AND lease_owner = $2 FOR UPDATE", [lease.jobId, lease.token]);
      if (held.rowCount !== 1) throw new LeaseLost();
      return fn(tx);
    });
  }

  private async load(jobId: string): Promise<JobRow | undefined> {
    return (await this.o.pool.query<JobRow>(
      `SELECT j.id AS job_id, s.id AS simulation_id, j.workbench_id, j.status, j.progress, j.attempt, j.submitted_attempt, j.max_attempts, j.cancel_requested_at, j.cancel_status,
              j.timeout_at, clock_timestamp() AS db_now, j.request_id, j.transient_failures, s.simulator_run_id, s.simulator_version, s.parameters, s.output_folder, s.initiated_by_user
       FROM jobs j JOIN simulation_runs s ON s.job_id = j.id WHERE j.id = $1`, [jobId])).rows.map(r => ({ ...r, loaded_mono: performance.now() }))[0];
  }

  /**
   * The database's clock now, from the row's read plus this process's monotonic time since (ticket 50: deadlines are
   * judged on the clock that wrote `timeout_at`, never this process's wall clock, and at the moment they're acted on,
   * not when the row was read: a simulator call in between can take its whole timeout).
   */
  private dbNow(job: JobRow): number {
    return job.db_now.getTime() + (performance.now() - job.loaded_mono);
  }

  private pastDeadline(job: JobRow): boolean {
    return job.timeout_at !== null && job.timeout_at.getTime() < this.dbNow(job);
  }

  private async step(lease: Lease, capabilities: SimulatorCapabilities | undefined) {
    const job = await this.load(lease.jobId);
    if (!job || !["queued", "running"].includes(job.status)) return;
    // A run past its deadline that the simulator can't be asked about fails with `timeout` (AR-6.3), even during an
    // outage; its remote data is kept (never released), since it may still hold outputs.
    const timedOut = () => this.finish(lease, job, "failed", { category: "timeout", code: "timeout", message: "The simulation passed its platform deadline.", retryable: false });
    try {
      if (job.simulator_run_id === null) {
        // Never sent: nothing to stop. Sent before with an unknown outcome (attempt > 0): resubmit with the same key to
        // learn the run the simulator may have accepted, then forward the cancel (submit does), so nothing is orphaned.
        const sentUnknown = job.submitted_attempt !== null && job.submitted_attempt === job.attempt;
        if (job.cancel_requested_at && !sentUnknown) return await this.finish(lease, job, "cancelled", { category: "cancelled", code: "cancelled", message: "Cancelled before the simulator started it." });
        if (!capabilities) throw new SimulatorError(0, { category: "infrastructure", code: "simulator_unreachable", message: "The simulator hasn't reported its capabilities", retryable: true });
        return await this.submit(lease, job);
      }
      const runId = job.simulator_run_id;
      if (job.cancel_requested_at && job.cancel_status === null && !this.pastDeadline(job)) await this.forwardCancel(lease, job, runId, capabilities);
      let run: SimulatorRun;
      try {
        run = await this.o.simulator.status(runId);
      } catch (e) {
        if (e instanceof SimulatorError && e.status === 404) return await this.finish(lease, job, "failed", lost);
        // Judged after the call, which may have taken its whole timeout and crossed the deadline.
        if (this.pastDeadline(job)) return await timedOut();
        throw e;
      }
      // The remote state first: a run that finished (even past the deadline, while the worker was down) is committed.
      if (run.status === "succeeded") return await this.commit(lease, job, run);
      if (run.status === "failed") return await this.failed(lease, job, runId, run);
      if (run.status === "cancelled") {
        await this.finish(lease, job, "cancelled", run.error ? { ...run.error } : { category: "cancelled", code: "cancelled", message: "The run was cancelled." });
        return await this.releaseRun(runId);
      }
      if (this.pastDeadline(job)) {
        if (capabilities?.supports_cancel) await this.o.simulator.cancel(runId).catch(() => undefined);
        return await timedOut();
      }
      const status = run.status === "running" ? "running" : "queued";
      const progress = typeof run.progress === "number" ? run.progress : job.progress;
      await this.fenced(lease, async (tx) => {
        await tx.query(
          `UPDATE jobs SET status = $2, progress = $3, transient_failures = 0, next_attempt_at = NULL,
             started_at = CASE WHEN $2 = 'running' THEN COALESCE(started_at, $4::timestamptz, now()) ELSE started_at END
           WHERE id = $1 AND status IN ('queued','running')`, [job.job_id, status, progress, run.started_at ?? null]);
        await tx.query(
          "UPDATE simulation_runs SET status = $2, started_at = CASE WHEN $2 = 'running' THEN COALESCE(started_at, $3::timestamptz, now()) ELSE started_at END WHERE job_id = $1 AND ended_at IS NULL",
          [job.job_id, status, run.started_at ?? null]);
      });
      if (status !== job.status || progress !== job.progress) await this.publishStatus(job, status, progress);
    } catch (e) {
      // A sent run whose call (a forwarded cancel, say) failed transiently past its deadline: `timeout`, judged after
      // the call like the status path, never `simulator_unavailable` (ticket 50, round 3).
      if (transient(e) && job.simulator_run_id !== null && this.pastDeadline(job)) return timedOut();
      if (transient(e)) return this.backoff(lease, job, e);
      // Any other simulator failure (an authentication change, a 4xx) is terminal, with its own structured cause.
      if (e instanceof SimulatorError) return this.finish(lease, job, "failed", asJobError(e));
      throw e;
    }
  }

  /** A transient failure: back off; past the bound, fail with `simulator_unavailable` (component-architecture §5). */
  private async backoff(lease: Lease, job: JobRow, e: { code: string }, terminal?: (failures: number) => JobError) {
    const failures = job.transient_failures + 1;
    const limit = this.o.maxTransientFailures ?? 8;
    if (failures >= limit) {
      this.log("error", "simulation step kept failing; giving up on the job", { job_id: job.job_id, failures, code: e.code });
      return this.finish(lease, job, "failed", terminal?.(failures) ?? { category: "infrastructure", code: "simulator_unavailable", message: `The simulator was unavailable for ${failures} attempts in a row (${e.code}).`, retryable: false });
    }
    const delay = Math.min((this.o.backoffBaseMs ?? 1000) * 2 ** (failures - 1), this.o.backoffMaxMs ?? 60_000);
    await this.fenced(lease, tx => tx.query("UPDATE jobs SET transient_failures = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1", [job.job_id, failures, delay / 1000]));
    this.log("warn", "simulator call failed; backing off", { job_id: job.job_id, failures, delay_ms: delay, code: e.code });
  }

  private async failed(lease: Lease, job: JobRow, runId: string, run: SimulatorRun) {
    const error: JobError = run.error ? { ...run.error } : { category: "simulator_failure", code: "failed", message: "The simulator reported a failure.", retryable: false };
    if (error.category === "infrastructure" && error.retryable && job.attempt < job.max_attempts && !job.cancel_requested_at) {
      // AR-6.4: a run that failed transiently is resubmitted, with the next attempt's key and the same pinned inputs.
      await this.fenced(lease, async (tx) => {
        await tx.query("UPDATE simulation_runs SET simulator_run_id = NULL, status = 'queued' WHERE job_id = $1", [job.job_id]);
        await tx.query("UPDATE jobs SET status = 'queued', attempt = attempt + 1, progress = NULL, error = $2::jsonb WHERE id = $1 AND status IN ('queued','running')", [job.job_id, JSON.stringify(error)]);
      });
      this.log("warn", "simulation resubmitted after a transient failure", { job_id: job.job_id, attempt: job.attempt + 1, code: error.code });
      await this.releaseRun(runId);
      return this.publishStatus(job, "queued", null);
    }
    await this.finish(lease, job, "failed", error);
    await this.releaseRun(runId);
  }

  private async submit(lease: Lease, job: JobRow) {
    // I-6: the job start re-authorises the user who submitted it.
    try {
      if (!await activeUser(this.o.pool, job.initiated_by_user)) throw new ApiProblem(403, "forbidden", "The account is disabled");
      await authorize(this.o.pool, job.initiated_by_user, job.workbench_id, "simulation.submit");
    } catch (e) {
      if (e instanceof ApiProblem) await this.auditDenial(job, "submit", e);
      if (e instanceof ApiProblem) return this.finish(lease, job, "failed", { category: "access_revoked", code: "submit_not_authorized", message: "The user who submitted this simulation can no longer submit simulations in this workbench.", retryable: false });
      throw e;
    }
    // The first attempt is recorded before anything is sent, so its key never changes while its outcome is unknown.
    const attempt = Math.max(job.attempt, 1);
    if (job.attempt === 0) await this.fenced(lease, tx => tx.query("UPDATE jobs SET attempt = 1 WHERE id = $1 AND attempt = 0", [job.job_id]));
    let inputs;
    try {
      const pinned = (await this.o.pool.query<{ name: string; version_id: string; file_id: string; workbench_id: string; sha256: string }>(
        `SELECT i.input_name AS name, i.file_version_id AS version_id, v.file_id, v.workbench_id, i.sha256 FROM simulation_run_inputs i LEFT JOIN file_versions v ON v.id = i.file_version_id
         WHERE i.simulation_run_id = $1 ORDER BY i.input_name`, [job.simulation_id])).rows;
      inputs = [];
      for (const p of pinned) {
        // The purge (HC-06) waits for queued and running jobs, so this only guards that rule.
        if (!p.version_id) throw new ApiProblem(404, "not_found", `Input ${p.name} was permanently deleted`);
        // Re-authorised for the submitting user exactly as submission authorised it (PR-9.7): this workbench's version,
        // or a grant reaching it from this job's workbench (or to the user). Another route to the same file (a grant to
        // another workbench, membership of the source) doesn't count. Then read, and verified against the pinned SHA-256.
        if (p.workbench_id !== job.workbench_id && !await grantReachesFile(this.o.pool, job.initiated_by_user, p.file_id, job.workbench_id)) {
          throw new AccessDenied(404, p.workbench_id, "workbench.read", `Input ${p.name} is no longer shared with this workbench`);
        }
        const read = await this.o.files.read(job.initiated_by_user, p.file_id, p.version_id, job.workbench_id); // same scope again for the bytes
        if (read.version.sha256 !== p.sha256) throw new ApiProblem(409, "conflict", `Input ${p.name} no longer matches its pinned SHA-256`);
        inputs.push({ name: p.name, sha256: p.sha256, size: read.bytes.length, media_type: read.version.media_type!, bytes: read.bytes });
      }
    } catch (e) {
      if (e instanceof ApiProblem && e.status < 500) {
        if (isDenial(e)) await this.auditDenial(job, "input_read", e);
        return this.finish(lease, job, "failed", { category: e.status === 404 || e.status === 403 ? "access_revoked" : "input_validation", code: "input_unavailable", message: `A pinned input can't be read: ${e.message}`, retryable: false });
      }
      throw e;
    }
    const timeoutS = this.o.timeoutSeconds ?? 3600;
    // Still ours, checked and renewed immediately before the POST: a worker that paused past its lease (another one
    // has the job now) sends nothing. Known limit: a pause between this check and the POST itself remains.
    // The same transaction marks this attempt as sent: from here its outcome is unknown until the simulator answers.
    // clock_timestamp(), not now(): the fenced row lock may have been waited on, and now() is the transaction's start.
    await this.fenced(lease, tx => tx.query("UPDATE jobs SET lease_until = clock_timestamp() + make_interval(secs => $2), submitted_attempt = $3 WHERE id = $1", [job.job_id, this.o.leaseSeconds ?? 120, attempt]));
    let run: SimulatorRun;
    try {
      run = await this.o.simulator.submit({
        idempotencyKey: `${job.job_id}.${attempt}`, inputs, parameters: job.parameters, timeoutS,
        platformRef: { job_id: job.job_id, ...(job.request_id ? { request_id: job.request_id } : {}) },
      });
    } catch (e) {
      if (transient(e) || !(e instanceof SimulatorError)) throw e; // backoff, then the same key again
      return this.finish(lease, job, "failed", asJobError(e));
    }
    const status = run.status === "running" ? "running" : "queued";
    await this.fenced(lease, async (tx) => {
      await tx.query("UPDATE simulation_runs SET simulator_run_id = $2, simulator_version = $3, status = $4 WHERE job_id = $1", [job.job_id, run.run_id, run.simulator_version, status]);
      await tx.query(`UPDATE jobs SET status = $2, progress = $3, transient_failures = 0, next_attempt_at = NULL, timeout_at = clock_timestamp() + make_interval(secs => $4),
          started_at = CASE WHEN $2 = 'running' THEN COALESCE(started_at, now()) ELSE started_at END WHERE id = $1`,
      [job.job_id, status, run.progress ?? 0, timeoutS + (this.o.deadlineGraceSeconds ?? 120)]);
    });
    this.log("info", "simulation submitted", { job_id: job.job_id, simulator_run_id: run.run_id, attempt });
    await this.publishStatus(job, status, run.progress ?? 0);
    // A cancel requested while the send's outcome was unknown: now that the run is known, stop it.
    if (job.cancel_requested_at && job.cancel_status === null) await this.forwardCancel(lease, { ...job, status }, run.run_id, this.capabilities);
  }

  private async forwardCancel(lease: Lease, job: JobRow, runId: string, capabilities: SimulatorCapabilities | undefined) {
    let result: "accepted" | "rejected" | undefined;
    if (!capabilities?.supports_cancel) result = "rejected";
    else {
      const outcome = await this.o.simulator.cancel(runId).catch((e: unknown) => {
        if (e instanceof SimulatorError && e.status === 404) return "terminal" as const; // the next status read reports it lost
        throw e;
      });
      result = outcome === "accepted" ? "accepted" : outcome === "not_cancellable" ? "rejected" : undefined;
    }
    if (!result) return;
    await this.fenced(lease, tx => tx.query("UPDATE jobs SET cancel_status = $2 WHERE id = $1 AND cancel_status IS NULL", [job.job_id, result]));
    if (result === "rejected") this.log("info", "simulation cancel rejected; it keeps running", { job_id: job.job_id });
    await this.publishStatus(job, job.status, job.progress, { cancel_status: result });
  }

  private async commit(lease: Lease, job: JobRow, run: SimulatorRun) {
    const runId = job.simulator_run_id!;
    const limit = this.o.maxOutputBytes ?? MAX_FILE_BYTES;
    let items: { path: string; body: Buffer }[];
    try {
      const manifest = await this.o.simulator.results(runId);
      // Refused from the manifest, before any download (and each download stops at its declared size).
      const big = manifest.artifacts.find(a => a.size > limit);
      const total = manifest.artifacts.reduce((n, a) => n + a.size, 0);
      const totalLimit = this.o.maxRunOutputBytes ?? MAX_RUN_OUTPUT_BYTES;
      if (big || total > totalLimit) {
        const message = big ? `Output ${big.name} is ${big.size} bytes; the limit is ${limit}.` : `The outputs total ${total} bytes; the limit per run is ${totalLimit}.`;
        await this.finish(lease, job, "failed", { category: "simulator_failure", code: "output_too_large", message, retryable: false });
        return await this.releaseRun(runId);
      }
      items = [];
      for (const artifact of manifest.artifacts) {
        items.push({ path: `${job.output_folder.replace(/\/+$/, "")}/${artifact.name}`, body: await this.o.simulator.artifact(runId, artifact) });
      }
    } catch (e) {
      if (e instanceof SimulatorError && (e.code === "checksum_mismatch" || e.code === "size_mismatch")) return this.finish(lease, job, "failed", { ...asJobError(e), retryable: false });
      if (e instanceof SimulatorError && e.status === 404) return this.finish(lease, job, "failed", lost);
      throw e;
    }
    let versions;
    try {
      versions = await this.o.files.writeMany(job.initiated_by_user, job.workbench_id, items, { kind: "simulation_run", ref: job.simulation_id }, async (tx) => {
        const held = await tx.query("SELECT 1 FROM jobs WHERE id = $1 AND lease_owner = $2 FOR UPDATE", [job.job_id, lease.token]);
        if (held.rowCount !== 1) throw new LeaseLost();
        if (!await activeUser(tx, job.initiated_by_user)) throw new ApiProblem(403, "forbidden", "The submitter's account is disabled");
        await tx.query("UPDATE simulation_runs SET simulator_version = $2 WHERE job_id = $1", [job.job_id, run.simulator_version]);
        // Outputs, lineage and the terminal status commit together, once (data-model §9).
        if (!await finishJob(tx, job.job_id, "succeeded", null)) throw new Error("simulation job is no longer active");
      });
    } catch (e) {
      if (e instanceof ApiProblem && e.status < 500) {
        if (isDenial(e)) await this.auditDenial(job, "output_commit", e);
        return this.finish(lease, job, "failed", { category: e.status === 404 || e.status === 403 ? "access_revoked" : "input_validation", code: e.code, message: `The outputs couldn't be saved: ${e.message}`, retryable: false });
      }
      if (e instanceof LeaseLost) throw e;
      // A storage failure (503 staging_capacity_exceeded, an object store or database error): the remote run is kept
      // (never released here) and the commit is retried with backoff, then fails with a structured error.
      const code = e instanceof ApiProblem ? e.code : "storage_error";
      return this.backoff(lease, job, { code }, (failures) => ({ category: "infrastructure", code: "output_commit_failed", message: `The outputs couldn't be saved after ${failures} attempts (${code}).`, retryable: false, details: { cause: code } }));
    }
    this.log("info", "simulation outputs committed", { job_id: job.job_id, outputs: versions.length });
    for (const v of versions) {
      await this.o.events?.publish(job.workbench_id, "file_version_created", { file_id: v.file_id, version_id: v.id, version: v.version, path: v.path, provenance: { kind: "simulation_run", ref: job.simulation_id } })
        .catch((e: Error) => this.log("warn", "workbench event publish failed", { error: e.message }));
    }
    await this.publishStatus(job, "succeeded", 1);
    await this.releaseRun(runId);
  }

  /**
   * AR-13.4: the job-worker refusing a submitter who lost access (demoted, removed, disabled) is an authorisation
   * denial, recorded for the submitter with the submit's request ID. Never fails the job step.
   */
  private async auditDenial(job: JobRow, stage: string, e: ApiProblem) {
    await recordAudit(this.o.pool, {
      actorUserId: job.initiated_by_user, actorKind: "user", action: "authorization.denied", outcome: "denied", workbenchId: job.workbench_id,
      resourceType: "simulation", resourceId: job.simulation_id, requestId: job.request_id,
      details: { stage, job_id: job.job_id, code: e.code, ...(e instanceof AccessDenied ? { denied_action: e.action } : {}) },
    }).catch((err: Error) => this.log("warn", "audit event not recorded", { job_id: job.job_id, error: err.message }));
  }

  private async finish(lease: Lease, job: JobRow, status: "succeeded" | "failed" | "cancelled", error: JobError | null) {
    const done = await this.fenced(lease, tx => finishJob(tx, job.job_id, status, error));
    if (done) {
      this.log("info", "simulation finished", { job_id: job.job_id, status, code: error?.code });
      await this.publishStatus(job, status, status === "succeeded" ? 1 : job.progress, error ? { error_code: error.code } : {});
    }
  }

  private async releaseRun(runId: string) {
    await this.o.simulator.release(runId).catch((e: Error) => this.log("warn", "simulator release failed", { simulator_run_id: runId, error: e.message }));
  }

  private async publishStatus(job: JobRow, status: string, progress: number | null, extra: Record<string, unknown> = {}) {
    await this.o.events?.publish(job.workbench_id, "job_status_changed", { job_id: job.job_id, type: "simulation", simulation_id: job.simulation_id, status, progress, ...extra })
      .catch((e: Error) => this.log("warn", "workbench event publish failed", { error: e.message }));
  }
}
