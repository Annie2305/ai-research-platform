import { createHash, randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type pg from "pg";
import { inTransaction } from "../db/pool.ts";
import { AccessDenied, ApiProblem, isDenial } from "../errors.ts";
import { recordAudit } from "../audit/audit.ts";
import { MAX_FILE_BYTES, type Files } from "../files/files.ts";
import type { WorkbenchEvents } from "../events/workbench-events.ts";
import { authorize } from "../workbench/authorization.ts";
import { grantReachesFile } from "../workbench/grants.ts";
import type { PythonConfig } from "./config.ts";
import { finishPythonJob, jobDoneChannel, logPath, type FinishFields, type PythonFailureCode } from "./executions.ts";
import { contentRejection, executionLog, normaliseOutputPath, tail } from "./outputs.ts";
import { SandboxError, type ExecutionResult, type ExecutionStatus, type SandboxManagerClient } from "./sandbox-client.ts";

/**
 * The job-worker's Python pass (ADR-015, ADR-016, agent-tools.md › run_python step 4). PostgreSQL holds every job's
 * state; the job-worker is the Sandbox Manager's only client. Like the simulation pass (`simulation/worker.ts`), it
 * claims due jobs one at a time, least recently worked first, under a lease that belongs to the claim, is renewed while
 * the step runs, is checked inside every write (`fenced`) and is released only by its owner. Each claim moves a job one
 * step:
 *
 * - **Start** a queued job: give up with `queue_timeout` past `PYTHON_QUEUE_WAIT_BUDGET_S`, end a cancelled one,
 *   re-authorise the user and every pinned input from the job's workbench (`access_revoked`), read the inputs (verified
 *   against their pinned SHA-256), then, under a per-workbench lock, recheck the budget and the cancel, count the
 *   workbench's sent jobs against `PYTHON_MAX_CONCURRENT_PER_WORKBENCH` (the manager would answer 429; the job waits
 *   here instead) and mark the job sent, all in one transaction, before the one POST. A 429 or 503 answer (nothing was
 *   created) leaves it queued.
 * - **Poll** a sent job: forward a cancel request; wait for `terminal`. The code is never sent twice (AR-6.5b): a
 *   manager that doesn't know a sent execution (it restarted, or the POST's outcome was lost) is `sandbox_lost`.
 * - **Collect** a terminal one: read the result archive when `outputs_ready`, normalise and check every output (paths,
 *   extension allowlist, magic bytes, UTF-8; D-05) and commit the valid outputs, the execution log, their lineage and the
 *   terminal status in one `Files.writeMany` transaction (data-model §9). A cancel requested at any point before that
 *   transaction commits (rechecked under the job's row lock inside it) commits the log alone, marked CANCELLED.
 * - **Publish** the terminal status and new versions; a terminal execution whose events weren't all published (a crash or
 *   Redis failure after the commit) is published again by a later pass.
 */

export type Log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

export interface PythonWorkerOptions {
  pool: pg.Pool;
  files: Files;
  manager: SandboxManagerClient;
  config: PythonConfig;
  events?: WorkbenchEvents;
  /** Publishes `job-done:<job>` for the waiting tool. */
  redis?: Redis;
  log?: Log;
  leaseSeconds?: number;
  batch?: number;
  /** A queued job waiting for capacity, or refused with 429/503, is tried again after this long. */
  retryMs?: number;
  /** Consecutive transient failures of a sent job (manager unreachable, 5xx) before it is `sandbox_lost`. */
  maxTransientFailures?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Largest output committed (the platform's file limit). */
  maxFileBytes?: number;
  /** Largest total of one execution's outputs, buffered until they commit together. */
  maxRunOutputBytes?: number;
  /** A terminal execution not yet published is republished after this long (default 10 s). */
  republishAfterMs?: number;
}

/** One execution's outputs are buffered until they commit together, so their total is bounded (as for simulations). */
export const MAX_PYTHON_RUN_OUTPUT_BYTES = 200 * 1024 * 1024;

interface JobRow {
  job_id: string; execution_id: string; workbench_id: string; status: string; submitted_attempt: number | null; cancel_requested_at: Date | null; cancel_status: string | null;
  created_at: Date; started_at: Date | null; request_id: string | null; transient_failures: number; created_by_user: string; code_text: string;
  limits: { timeout_s: number }; output_folder: string;
}
interface Lease { jobId: string; token: string }
class LeaseLost extends Error {}
/** A cancel was requested after the outputs were collected: the commit is redone as a cancellation. */
class CancelledLate extends Error {}

async function activeUser(db: Pick<pg.Pool, "query">, userId: string): Promise<boolean> {
  return (await db.query<{ status: string }>("SELECT status FROM users WHERE id = $1", [userId])).rows[0]?.status === "active";
}

/** Platform-wide slots (PYTHON_MAX_CONCURRENT_EXECUTIONS); always taken before a workbench's, so the order never inverts. */
export const platformSlotLock = (tx: Pick<pg.PoolClient, "query">) => tx.query("SELECT pg_advisory_xact_lock(hashtext('python-slots:platform'))");

/** At most `size` holders at once (the steps that hold staged inputs or downloaded results in memory). */
export class Semaphore {
  private held = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly size: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.held >= this.size) await new Promise<void>((r) => this.waiting.push(r));
    else this.held++;
    try { return await fn(); } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.held--;
    }
  }
}

/** Serialises the count-and-reserve of one workbench's sandbox slots across job-workers (PYTHON_MAX_CONCURRENT_PER_WORKBENCH). */
export const workbenchSlotLock = (tx: Pick<pg.PoolClient, "query">, workbenchId: string) => tx.query("SELECT pg_advisory_xact_lock(hashtext('python-slots:' || $1))", [workbenchId]);

const QUEUE_TIMEOUT_NOTE = (budget: number) => `Still queued after ${budget} s (PYTHON_QUEUE_WAIT_BUDGET_S).`;

export class PythonWorker {
  private readonly log: Log;
  constructor(private readonly o: PythonWorkerOptions) {
    this.log = o.log ?? (() => undefined);
    this.heavy = new Semaphore(Math.max(1, o.config.maxConcurrentExecutions));
  }

  /** Steps in progress, one per claimed job (each under its own lease). */
  private readonly inFlight = new Set<Promise<void>>();
  /** Bounds the steps holding bundles or results in memory to the platform cap; polls aren't counted. */
  private readonly heavy: Semaphore;

  /**
   * One pass: claims due jobs (up to `batch` in flight at once) and steps each **independently**, so one job's slow
   * step (a large archive download) never delays another's: a job's progress depends only on its own timeline (ticket 27,
   * review round 3). The manager's per-workbench and platform caps bound how many are running anyway. With `wait`
   * (tests, the default) it returns once this pass's steps are done; the job-worker loop passes `wait: false` and keeps
   * claiming while slow steps continue, then `drain()`s on shutdown. Returns how many jobs it claimed.
   */
  async runCycle(shouldStop: () => boolean = () => false, options: { wait?: boolean } = {}): Promise<number> {
    const started = (await this.o.pool.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
    const launched: Promise<void>[] = [];
    while (this.inFlight.size < (this.o.batch ?? 16) && !shouldStop()) {
      const lease = await this.claim(started);
      if (!lease) break;
      const step = this.work(lease).finally(() => this.inFlight.delete(step));
      this.inFlight.add(step);
      launched.push(step);
    }
    if (options.wait ?? true) await Promise.all(launched);
    await republishPython(this.o, this.o.republishAfterMs ?? 10_000).catch((e: Error) => this.log("warn", "python event republish failed", { error: e.message }));
    return launched.length;
  }

  /** Waits for every step in flight (shutdown, tests). */
  async drain(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }

  private async claim(passStarted: Date): Promise<Lease | undefined> {
    const token = randomUUID();
    const row = (await this.o.pool.query<{ id: string }>(
      `UPDATE jobs SET lease_until = now() + make_interval(secs => $1), lease_owner = $2 WHERE id = (
         SELECT id FROM jobs WHERE type = 'python_execution' AND status IN ('queued','running')
           AND (lease_until IS NULL OR lease_until < now()) AND (next_attempt_at IS NULL OR next_attempt_at <= now())
           AND (polled_at IS NULL OR polled_at < $3)
         ORDER BY polled_at NULLS FIRST, created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id`,
      [this.o.leaseSeconds ?? 120, token, passStarted])).rows[0];
    return row && { jobId: row.id, token };
  }

  private async work(lease: Lease) {
    const seconds = this.o.leaseSeconds ?? 120;
    const renew = setInterval(() => {
      this.o.pool.query("UPDATE jobs SET lease_until = now() + make_interval(secs => $3) WHERE id = $1 AND lease_owner = $2", [lease.jobId, lease.token, seconds])
        .catch((e: Error) => this.log("warn", "python lease renewal failed", { job_id: lease.jobId, error: e.message }));
    }, (seconds * 1000) / 3);
    try {
      await this.step(lease);
    } catch (e) {
      if (e instanceof LeaseLost) this.log("warn", "python lease lost; another job-worker continues", { job_id: lease.jobId });
      else this.log("error", "python job step failed", { job_id: lease.jobId, error: (e as Error).message });
    } finally {
      clearInterval(renew);
      await this.o.pool.query("UPDATE jobs SET lease_until = NULL, lease_owner = NULL, polled_at = clock_timestamp() WHERE id = $1 AND lease_owner = $2", [lease.jobId, lease.token])
        .catch(() => undefined);
    }
  }

  private fenced<T>(lease: Lease, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
    return inTransaction(this.o.pool, async (tx) => {
      const held = await tx.query("SELECT 1 FROM jobs WHERE id = $1 AND lease_owner = $2 FOR UPDATE", [lease.jobId, lease.token]);
      if (held.rowCount !== 1) throw new LeaseLost();
      return fn(tx);
    });
  }

  private async load(jobId: string): Promise<JobRow | undefined> {
    return (await this.o.pool.query<JobRow>(
      `SELECT j.id AS job_id, x.id AS execution_id, j.workbench_id, j.status, j.submitted_attempt, j.cancel_requested_at, j.cancel_status, j.created_at, j.started_at,
              j.request_id, j.transient_failures, j.created_by_user, x.code_text, x.limits, x.output_folder
       FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.id = $1`, [jobId])).rows[0];
  }

  private async step(lease: Lease) {
    const job = await this.load(lease.jobId);
    if (!job || !["queued", "running"].includes(job.status)) return;
    try {
      if (job.submitted_attempt === null) return await this.start(lease, job);
      return await this.poll(lease, job);
    } catch (e) {
      if (e instanceof SandboxError && e.retryable) return this.transient(lease, job, e);
      if (e instanceof SandboxError) {
        await this.lost(lease, job, `The Sandbox Manager refused the execution: ${e.message}`);
        return this.removeRemote(job);
      }
      throw e;
    }
  }

  private queueExpired(job: Pick<JobRow, "created_at">) {
    return job.created_at.getTime() + this.o.config.queueBudgetS * 1000 < Date.now();
  }

  private async start(lease: Lease, job: JobRow) {
    // RA-01's switch (PYTHON_EXECUTION_ENABLED=false): nothing more is sent; a job not yet sent ends cancelled, with a log.
    if (!this.o.config.enabled) return this.commitTerminal(lease, job, null, { cancelled: true, cancelNote: "Python execution is disabled on this platform (PYTHON_EXECUTION_ENABLED=false); the code was not run." });
    if (job.cancel_requested_at) return this.finish(lease, job, "cancelled", { failureCode: "cancelled", note: "Cancelled before it started." });
    if (this.queueExpired(job)) return this.finish(lease, job, "cancelled", { failureCode: "queue_timeout", note: QUEUE_TIMEOUT_NOTE(this.o.config.queueBudgetS) });
    // Cheap checks before staging (the gate below decides under the locks): the workbench's and the platform's slots.
    if (await this.slotsTaken(this.o.pool, job) >= this.o.config.maxConcurrentPerWorkbench || await this.platformSlotsTaken(this.o.pool, job) >= this.o.config.maxConcurrentExecutions) return this.defer(lease, job);
    return this.heavy.run(() => this.stageAndSend(lease, job));
  }

  /** Re-authorisation, staging and the one POST: holds the inputs in memory, so it runs under the `heavy` bound. */
  private async stageAndSend(lease: Lease, job: JobRow) {
    // I-6: the job start re-authorises the user who asked for it, and every input from the job's workbench (PR-9.7).
    try {
      if (!await activeUser(this.o.pool, job.created_by_user)) throw new ApiProblem(403, "forbidden", "The account is disabled");
      await authorize(this.o.pool, job.created_by_user, job.workbench_id, "file.write");
    } catch (e) {
      if (!(e instanceof ApiProblem)) throw e;
      await this.auditDenial(job, "start", e);
      return this.finish(lease, job, "failed", { failureCode: "access_revoked", note: "The user who started this execution can no longer write in this workbench." });
    }
    const inputs: { name: string; bytes: Buffer }[] = [];
    try {
      const pinned = (await this.o.pool.query<{ name: string; version_id: string; file_id: string; workbench_id: string; sha256: string }>(
        `SELECT i.mount_name AS name, i.file_version_id AS version_id, v.file_id, v.workbench_id, i.sha256 FROM sandbox_execution_inputs i JOIN file_versions v ON v.id = i.file_version_id
         WHERE i.sandbox_execution_id = $1 ORDER BY i.mount_name`, [job.execution_id])).rows;
      for (const p of pinned) {
        // Exactly as the call authorised it: this workbench's version, or a grant reaching it from this job's workbench
        // (or to the user). Every read passes that workbench (`from`), the staging read included (ticket 25).
        if (p.workbench_id !== job.workbench_id && !await grantReachesFile(this.o.pool, job.created_by_user, p.file_id, job.workbench_id)) {
          throw new AccessDenied(404, p.workbench_id, "workbench.read", `Input ${p.name} is no longer shared with this workbench`);
        }
        const read = await this.o.files.read(job.created_by_user, p.file_id, p.version_id, job.workbench_id);
        if (read.version.sha256 !== p.sha256 || createHash("sha256").update(read.bytes).digest("hex") !== p.sha256) throw new ApiProblem(409, "conflict", `Input ${p.name} no longer matches its pinned SHA-256`);
        inputs.push({ name: p.name, bytes: read.bytes });
      }
    } catch (e) {
      if (e instanceof ApiProblem && e.status < 500) {
        if (isDenial(e)) await this.auditDenial(job, "input_read", e);
        return this.finish(lease, job, "failed", { failureCode: "access_revoked", note: `A pinned input can't be read: ${e.message}` });
      }
      throw e;
    }
    // Staging took time: under the workbench's slot lock and the job's row lock, recheck the cancel and the budget,
    // count the workbench's sent jobs and mark this one sent, atomically. From here its code is never sent again.
    const gate = await this.fenced(lease, async (tx) => {
      await platformSlotLock(tx);
      await workbenchSlotLock(tx, job.workbench_id);
      if (!this.o.config.enabled) return "disabled" as const;
      const now = (await tx.query<{ cancel_requested_at: Date | null; created_at: Date }>("SELECT cancel_requested_at, created_at FROM jobs WHERE id = $1", [job.job_id])).rows[0]!;
      if (now.cancel_requested_at) return "cancelled" as const;
      if (this.queueExpired(now)) return "expired" as const;
      // First come, first served within the workbench (jobs are stepped concurrently): older jobs still waiting to be
      // sent take the free slots before this one.
      const older = (await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM jobs WHERE workbench_id = $1 AND type = 'python_execution' AND status = 'queued' AND submitted_attempt IS NULL
           AND cancel_requested_at IS NULL AND (created_at, id) < ($2::timestamptz, $3::uuid)`, [job.workbench_id, now.created_at, job.job_id])).rows[0]!.n;
      if (await this.slotsTaken(tx, job) + older >= this.o.config.maxConcurrentPerWorkbench) return "busy" as const;
      if (await this.platformSlotsTaken(tx, job) >= this.o.config.maxConcurrentExecutions) return "busy" as const;
      await tx.query("UPDATE jobs SET attempt = 1, submitted_attempt = 1, lease_until = now() + make_interval(secs => $2) WHERE id = $1", [job.job_id, this.o.leaseSeconds ?? 120]);
      return "send" as const;
    });
    if (gate === "disabled") return this.commitTerminal(lease, job, null, { cancelled: true, cancelNote: "Python execution is disabled on this platform (PYTHON_EXECUTION_ENABLED=false); the code was not run." });
    job.submitted_attempt = gate === "send" ? 1 : job.submitted_attempt; // what the database now says
    if (gate === "cancelled") return this.finish(lease, job, "cancelled", { failureCode: "cancelled", note: "Cancelled before it started." });
    if (gate === "expired") return this.finish(lease, job, "cancelled", { failureCode: "queue_timeout", note: QUEUE_TIMEOUT_NOTE(this.o.config.queueBudgetS) });
    if (gate === "busy") return this.defer(lease, job);
    let status: ExecutionStatus;
    try {
      status = (await this.o.manager.create({ execution_id: job.execution_id, workbench_id: job.workbench_id, timeout_s: job.limits.timeout_s }, job.code_text, inputs)).status;
    } catch (e) {
      // Refused for capacity (429) or staging space (503): nothing was created; it waits, still queued.
      if (e instanceof SandboxError && (e.status === 429 || e.status === 503)) {
        await this.fenced(lease, tx => tx.query("UPDATE jobs SET submitted_attempt = NULL, next_attempt_at = now() + make_interval(secs => $2) WHERE id = $1", [job.job_id, (this.o.retryMs ?? 1000) / 1000]));
        this.log("info", "python job waits for sandbox capacity", { job_id: job.job_id, code: e.code });
        return;
      }
      throw e; // an unknown outcome: the next status read decides (never a second POST)
    }
    await this.started(lease, job, status);
  }

  /** The workbench's jobs already sent to the manager and not finished, other than this one. */
  private async slotsTaken(db: Pick<pg.Pool, "query"> | pg.PoolClient, job: JobRow): Promise<number> {
    return (await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM jobs WHERE workbench_id = $1 AND type = 'python_execution' AND status IN ('queued','running') AND submitted_attempt IS NOT NULL AND id <> $2",
      [job.workbench_id, job.job_id])).rows[0]!.n;
  }

  /** Every workbench's jobs already sent and not finished, other than this one (the manager's platform cap). */
  private async platformSlotsTaken(db: Pick<pg.Pool, "query"> | pg.PoolClient, job: JobRow): Promise<number> {
    return (await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM jobs WHERE type = 'python_execution' AND status IN ('queued','running') AND submitted_attempt IS NOT NULL AND id <> $1", [job.job_id])).rows[0]!.n;
  }

  /** Waits for capacity without counting against anything but the queue budget. */
  private async defer(lease: Lease, job: JobRow) {
    await this.fenced(lease, tx => tx.query("UPDATE jobs SET next_attempt_at = now() + make_interval(secs => $2) WHERE id = $1", [job.job_id, (this.o.retryMs ?? 1000) / 1000]));
  }

  private async started(lease: Lease, job: JobRow, status: ExecutionStatus) {
    if (job.status === "running") return;
    await this.fenced(lease, async tx => {
      await tx.query("UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, now()), transient_failures = 0, next_attempt_at = NULL WHERE id = $1 AND status = 'queued'", [job.job_id]);
      await tx.query(`UPDATE sandbox_executions SET status = 'running', started_at = COALESCE(started_at, now()), image_digest = $2, python_version = $3, package_manifest_sha256 = $4,
          limits = limits || $5::jsonb WHERE job_id = $1 AND status = 'queued'`,
      [job.job_id, status.environment.image_digest, status.environment.python_version, status.environment.package_manifest_sha256, JSON.stringify(status.limits)]);
    });
    job.status = "running";
    this.log("info", "python execution started", { job_id: job.job_id, execution_id: job.execution_id });
    await this.publishStatus(job, "running");
  }

  private async poll(lease: Lease, job: JobRow) {
    let status: ExecutionStatus;
    try {
      status = await this.o.manager.status(job.execution_id);
    } catch (e) {
      // AR-6.5b: sent, and the manager doesn't know it (it restarted, its result expired, or the POST never arrived).
      // Whether the code ran is unknown, so it is never sent again.
      if (e instanceof SandboxError && e.status === 404) return this.lost(lease, job, "The Sandbox Manager no longer knows this execution (it restarted, its result expired, or the request was lost).");
      throw e;
    }
    await this.started(lease, job, status);
    if (job.cancel_requested_at && job.cancel_status === null && !status.terminal) {
      status = await this.o.manager.cancel(job.execution_id);
      await this.fenced(lease, tx => tx.query("UPDATE jobs SET cancel_status = 'accepted' WHERE id = $1 AND cancel_status IS NULL", [job.job_id]));
      await this.publishStatus(job, job.status, { cancel_status: "accepted" });
    }
    if (status.terminal) return this.collect(lease, job, status);
    if (job.transient_failures) await this.fenced(lease, tx => tx.query("UPDATE jobs SET transient_failures = 0 WHERE id = $1", [job.job_id]));
    // The manager enforces the wall-clock limit; one that never reports an end by the job's deadline is lost.
    if (this.deadline(job) < Date.now()) {
      await this.o.manager.cancel(job.execution_id).catch(() => undefined);
      await this.lost(lease, job, "The sandbox didn't finish within its timeout and collection margin.");
      return this.removeRemote(job);
    }
  }

  /** A transient manager failure: back off; a sent job that keeps failing is `sandbox_lost`, a queued one waits out the budget. */
  private async transient(lease: Lease, job: JobRow, e: SandboxError) {
    // Sent or not is what the database says (a POST whose answer was lost was marked sent before it went out): a sent
    // job is never ended with queue_timeout without asking the manager.
    job.submitted_attempt = (await this.o.pool.query<{ s: number | null }>("SELECT submitted_attempt AS s FROM jobs WHERE id = $1", [job.job_id])).rows[0]?.s ?? null;
    const failures = job.transient_failures + 1;
    if (job.submitted_attempt !== null && failures >= (this.o.maxTransientFailures ?? 8)) {
      this.log("error", "the Sandbox Manager kept failing; giving up on the execution", { job_id: job.job_id, failures, code: e.code });
      await this.o.manager.cancel(job.execution_id).catch(() => undefined);
      await this.lost(lease, job, `The Sandbox Manager was unavailable for ${failures} attempts in a row (${e.code}).`);
      return this.removeRemote(job);
    }
    if (job.submitted_attempt === null && this.queueExpired(job)) return this.finish(lease, job, "cancelled", { failureCode: "queue_timeout", note: `The Sandbox Manager was unavailable (${e.code}) for the whole queue budget.` });
    const delay = Math.min((this.o.backoffBaseMs ?? 500) * 2 ** (failures - 1), this.o.backoffMaxMs ?? 10_000);
    await this.fenced(lease, tx => tx.query("UPDATE jobs SET transient_failures = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1", [job.job_id, failures, delay / 1000]));
    this.log("warn", "Sandbox Manager call failed; backing off", { job_id: job.job_id, failures, delay_ms: delay, code: e.code });
  }

  /** `sandbox_lost` (terminal, never retried) after the code was sent: only a log is committed (or a cancel, if one was asked). */
  private async lost(lease: Lease, job: JobRow, note: string) {
    await this.commitTerminal(lease, job, null, { forced: { failureCode: "sandbox_lost", note } });
  }

  /**
   * The job's end, on the tool's timeline (agent-tools.md): it was sent at the latest when the queue budget ran out
   * (the pre-POST gate), the manager stops it `timeout_s` later, and one collection margin covers staging, collection,
   * validation and commit. The tool waits `tool_timeout` = the same sum (plus a grace), so a job inside these budgets is
   * always collected before the tool gives up.
   */
  private deadline(job: Pick<JobRow, "created_at" | "limits">): number {
    return job.created_at.getTime() + (this.o.config.queueBudgetS + job.limits.timeout_s + this.o.config.collectionMarginS) * 1000;
  }

  private async collect(lease: Lease, job: JobRow, status: ExecutionStatus) {
    return this.heavy.run(() => this.collectNow(lease, job, status));
  }

  /** Downloads the result and commits it: holds the outputs in memory, so it runs under the `heavy` bound. */
  private async collectNow(lease: Lease, job: JobRow, status: ExecutionStatus) {
    let result: ExecutionResult | null = null;
    // Bounded by this job's own remaining collection margin, counted from when its sandbox finished (and never past its
    // deadline): unused queue or runtime budget doesn't lengthen it. At least a few seconds, so a job at its deadline
    // still gets its log.
    const finished = status.finished_at ? Date.parse(status.finished_at) : Date.now();
    const collectBy = Math.min(this.deadline(job), (Number.isFinite(finished) ? finished : Date.now()) + this.o.config.collectionMarginS * 1000);
    if (status.outputs_ready) result = await this.o.manager.outputs(job.execution_id, this.o.maxRunOutputBytes ?? MAX_PYTHON_RUN_OUTPUT_BYTES, Math.max(5_000, collectBy - Date.now()));
    await this.commitTerminal(lease, job, { status, result });
  }

  /**
   * The terminal commit: valid outputs (none when cancelled or lost), the log, lineage and status in one transaction.
   * A cancel found under the job's row lock inside it redoes the commit as a cancellation (log only).
   */
  private async commitTerminal(lease: Lease, job: JobRow, run: { status: ExecutionStatus; result: ExecutionResult | null } | null, options: { forced?: { failureCode: PythonFailureCode; note: string }; cancelled?: boolean; cancelNote?: string } = {}): Promise<void> {
    const status = run?.status ?? null;
    const result = run?.result ?? null;
    // A cancel requested before this point wins over whatever the sandbox did (ADR-015: nothing from it is committed).
    const asked = options.cancelled ?? (await this.o.pool.query<{ c: Date | null }>("SELECT cancel_requested_at AS c FROM jobs WHERE id = $1", [job.job_id])).rows[0]?.c != null;
    const cancelled = asked || status?.failure_code === "cancelled" || status?.kill_reason === "cancelled";
    let failureCode: PythonFailureCode | null;
    let note: string | null = status?.error ?? null;
    if (cancelled) { failureCode = "cancelled"; if (options.cancelNote) note = options.cancelNote; }
    else if (options.forced) ({ failureCode, note } = options.forced);
    else failureCode = status!.failure_code ?? (status!.outputs_ready ? null : "sandbox_lost");
    const folder = job.output_folder.replace(/\/+$/, "");
    const items: { path: string; body: Buffer }[] = [];
    const rejected: Record<string, unknown>[] = [...(result?.manifest.rejected_outputs ?? [])];
    if (result && !cancelled && !options.forced && result.manifest.outputs_collected) {
      const seen = new Set<string>();
      const candidates: { path: string; body: Buffer }[] = [];
      for (const o of result.manifest.outputs) {
        const normal = normaliseOutputPath(o.path);
        if ("reason" in normal) { rejected.push({ name: o.path, reason: normal.reason }); continue; }
        if (seen.has(normal.path)) { rejected.push({ name: o.path, reason: "duplicate" }); continue; }
        seen.add(normal.path);
        const bytes = result.files.get(o.path);
        if (!bytes) {
          if (result.overLimit.includes(o.path)) { rejected.push({ name: o.path, reason: "run_outputs_too_large" }); continue; }
          // In the manifest but not in the archive: the collection is incomplete; nothing partial is committed.
          failureCode = "sandbox_lost";
          note = `The result archive is incomplete: ${o.path} is missing.`;
          candidates.length = 0;
          break;
        }
        if (createHash("sha256").update(bytes).digest("hex") !== o.sha256) { rejected.push({ name: o.path, reason: "checksum_mismatch" }); continue; }
        const reason = contentRejection(normal.path, bytes, this.o.maxFileBytes ?? MAX_FILE_BYTES);
        if (reason) rejected.push({ name: o.path, reason });
        else if (folder.length + 1 + normal.path.length > 4096) rejected.push({ name: o.path, reason: "invalid_path" }); // past the path limit
        else candidates.push({ path: `${folder}/${normal.path}`, body: bytes });
      }
      if (failureCode !== "sandbox_lost") items.push(...await this.withoutConflicts(job, candidates, rejected));
    }
    const final = cancelled ? "cancelled" : failureCode ? "failed" : "succeeded";
    const stdout = result?.stdout ?? Buffer.alloc(0);
    const stderr = result?.stderr ?? Buffer.alloc(0);
    const fields: FinishFields = {
      failureCode, exitCode: status?.exit_code ?? null, stdoutBytes: result?.manifest.stdout_bytes ?? null, stderrBytes: result?.manifest.stderr_bytes ?? null,
      stdoutTail: tail(stdout), stderrTail: tail(stderr), rejectedOutputs: rejected, environment: status?.environment ?? null,
      limits: (status?.limits as unknown as Record<string, unknown>) ?? null, startedAt: status?.started_at ?? null, note,
    };
    items.push({ path: logPath(folder), body: executionLog({ executionId: job.execution_id, jobId: job.job_id, status: final, failureCode, exitCode: fields.exitCode ?? null, durationMs: status?.duration_ms ?? null, environment: status?.environment ?? null, note }, stdout, stderr) });

    let versions;
    try {
      versions = await this.o.files.writeMany(job.created_by_user, job.workbench_id, items, { kind: "sandbox_execution", ref: job.execution_id }, async (tx, written) => {
        const held = await tx.query<{ cancel_requested_at: Date | null }>("SELECT cancel_requested_at FROM jobs WHERE id = $1 AND lease_owner = $2 FOR UPDATE", [job.job_id, lease.token]);
        if (held.rowCount !== 1) throw new LeaseLost();
        if (held.rows[0]!.cancel_requested_at && final !== "cancelled") throw new CancelledLate();
        if (!await activeUser(tx, job.created_by_user)) throw new ApiProblem(403, "forbidden", "The account is disabled");
        const log = written.at(-1)!;
        const folderId = (await tx.query<{ folder_id: string }>("SELECT folder_id FROM files WHERE id = $1", [log.file_id])).rows[0]!.folder_id;
        if (!await finishPythonJob(tx, job.job_id, final, { ...fields, logVersionId: log.id, outputFolderId: folderId })) throw new Error("python job is no longer active");
      });
    } catch (e) {
      if (e instanceof LeaseLost) throw e;
      if (e instanceof CancelledLate) return this.commitTerminal(lease, job, run, { ...options, cancelled: true });
      if (isDenial(e) || (e instanceof ApiProblem && (e.status === 403 || e.status === 404))) {
        if (isDenial(e)) await this.auditDenial(job, "output_commit", e as ApiProblem);
        await this.finish(lease, job, "failed", { ...fields, failureCode: "access_revoked", note: `The outputs couldn't be saved: ${(e as Error).message}` });
        return this.removeRemote(job);
      }
      // Anything else (storage trouble, 503 staging_capacity_exceeded, a namespace race): the manager keeps the result
      // until its TTL, so the commit is retried with backoff, then the execution fails without outputs.
      const code = e instanceof ApiProblem ? e.code : "storage_error";
      const failures = job.transient_failures + 1;
      if (failures >= (this.o.maxTransientFailures ?? 8)) {
        await this.finish(lease, job, "failed", { ...fields, failureCode: code === "staging_capacity_exceeded" ? "staging_capacity_exceeded" : "internal", note: `The outputs couldn't be saved after ${failures} attempts (${code}).` });
        return this.removeRemote(job);
      }
      const delay = Math.min((this.o.backoffBaseMs ?? 500) * 2 ** (failures - 1), this.o.backoffMaxMs ?? 10_000);
      await this.fenced(lease, tx => tx.query("UPDATE jobs SET transient_failures = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1", [job.job_id, failures, delay / 1000]));
      this.log("warn", "python outputs couldn't be committed; backing off", { job_id: job.job_id, failures, code });
      return;
    }
    this.log("info", "python execution committed", { job_id: job.job_id, status: final, outputs: versions.length - 1, rejected: rejected.length });
    await publishExecution(this.o, { job_id: job.job_id, execution_id: job.execution_id, workbench_id: job.workbench_id, status: final, failure_code: failureCode });
    await this.removeRemote(job);
  }

  /**
   * Outputs whose path clashes with what the output folder already holds (a folder where a file goes, or a file where a
   * folder must be) are rejected one by one (`path_conflict`), so they never roll back their valid siblings.
   */
  private async withoutConflicts(job: JobRow, candidates: { path: string; body: Buffer }[], rejected: Record<string, unknown>[]) {
    const kept: { path: string; body: Buffer }[] = [];
    for (const c of candidates) {
      const parts = c.path.split("/").filter(Boolean);
      let parent: string | null = job.workbench_id;
      let clash = false;
      for (const [i, name] of parts.entries()) {
        const last = i === parts.length - 1;
        const r: { kind: string; id: string } | undefined = (await this.o.pool.query<{ kind: string; id: string }>(
          "SELECT 'folder' AS kind, id FROM folders WHERE parent_id = $1 AND name = $2 AND deleted_at IS NULL UNION ALL SELECT 'file', id FROM files WHERE folder_id = $1 AND name = $2 AND deleted_at IS NULL LIMIT 1",
          [parent, name])).rows[0];
        if (!r) break;
        if (last ? r.kind === "folder" : r.kind === "file") { clash = true; break; }
        parent = r.id;
      }
      if (clash) rejected.push({ name: c.path.slice(job.output_folder.replace(/\/+$/, "").length + 1), reason: "path_conflict" });
      else kept.push(c);
    }
    return kept;
  }

  /** Terminal without anything committed (nothing ran, or nothing can be written). */
  private async finish(lease: Lease, job: JobRow, status: "succeeded" | "failed" | "cancelled", fields: FinishFields) {
    const done = await this.fenced(lease, tx => finishPythonJob(tx, job.job_id, status, fields));
    if (done) await publishExecution(this.o, { job_id: job.job_id, execution_id: job.execution_id, workbench_id: job.workbench_id, status, failure_code: fields.failureCode ?? null });
  }

  /** Deletes the execution's staging on the manager (best effort; its TTL removes anything left). */
  private async removeRemote(job: JobRow) {
    for (let i = 0; i < 3; i++) {
      try {
        await this.o.manager.remove(job.execution_id);
        return;
      } catch (e) {
        if (e instanceof SandboxError && e.status === 404) return;
        if (!(e instanceof SandboxError && e.retryable)) break;
        await new Promise(r => setTimeout(r, 200 * 2 ** i));
      }
    }
    this.log("warn", "sandbox execution not deleted; the manager's TTL removes it", { job_id: job.job_id, execution_id: job.execution_id });
  }

  /** AR-13.4: refusing a user who lost access is an authorisation denial, recorded with the run's request ID. */
  private async auditDenial(job: JobRow, stage: string, e: ApiProblem) {
    await recordAudit(this.o.pool, {
      actorUserId: job.created_by_user, actorKind: "user", action: "authorization.denied", outcome: "denied", workbenchId: job.workbench_id,
      resourceType: "python_execution", resourceId: job.execution_id, requestId: job.request_id,
      details: { stage, job_id: job.job_id, code: e.code, ...(e instanceof AccessDenied ? { denied_action: e.action } : {}) },
    }).catch((err: Error) => this.log("warn", "audit event not recorded", { job_id: job.job_id, error: err.message }));
  }

  private async publishStatus(job: JobRow, status: string, extra: Record<string, unknown> = {}) {
    await this.o.events?.publish(job.workbench_id, "job_status_changed", { job_id: job.job_id, type: "python_execution", python_execution_id: job.execution_id, status, ...extra })
      .catch((e: Error) => this.log("warn", "workbench event publish failed", { error: e.message }));
  }
}

type PublishDeps = Pick<PythonWorkerOptions, "pool" | "events" | "redis" | "log">;

/**
 * Publishes a terminal execution: every version it created (outputs and log), the terminal status, and `job-done` for
 * the waiting tool; then marks it published. A failure leaves it unmarked for `republishPython`.
 */
export async function publishExecution(o: PublishDeps, x: { job_id: string; execution_id: string; workbench_id: string; status: string; failure_code: string | null }): Promise<void> {
  try {
    if (o.events) {
      const versions = (await o.pool.query<{ id: string; file_id: string; version: number; path: string }>(
        `SELECT v.id, v.file_id, v.version, rtrim(folder_path(f.folder_id), '/') || '/' || f.name AS path FROM file_versions v JOIN files f ON f.id = v.file_id
         WHERE v.created_by_kind = 'sandbox_execution' AND v.created_by_ref = $1 ORDER BY v.created_at, v.id`, [x.execution_id])).rows;
      // A publish that returns no stream entry ID didn't happen: the execution stays unmarked for the next pass.
      const sent = (id: string | null) => { if (typeof id !== "string") throw new Error("the workbench event wasn't appended"); };
      for (const v of versions) sent(await o.events.publish(x.workbench_id, "file_version_created", { file_id: v.file_id, version_id: v.id, version: v.version, path: v.path, provenance: { kind: "sandbox_execution", ref: x.execution_id } }));
      sent(await o.events.publish(x.workbench_id, "job_status_changed", { job_id: x.job_id, type: "python_execution", python_execution_id: x.execution_id, status: x.status, ...(x.failure_code ? { failure_code: x.failure_code } : {}) }));
    }
    await o.redis?.publish(jobDoneChannel(x.job_id), x.status);
    if (o.events) await o.pool.query("UPDATE sandbox_executions SET events_published_at = now() WHERE id = $1", [x.execution_id]);
    o.log?.("info", "python execution finished", { job_id: x.job_id, status: x.status, failure_code: x.failure_code });
  } catch (e) {
    o.log?.("warn", "python execution events not published; a later pass publishes them", { job_id: x.job_id, error: (e as Error).message });
  }
}

/** Terminal executions whose events weren't all published `afterMs` after they ended (a crash or Redis failure after the commit). */
export async function republishPython(o: PublishDeps, afterMs: number): Promise<number> {
  if (!o.events) return 0;
  const rows = (await o.pool.query<{ job_id: string; execution_id: string; workbench_id: string; status: string; failure_code: string | null }>(
    `SELECT x.job_id, x.id AS execution_id, x.workbench_id, x.status, x.failure_code FROM sandbox_executions x
     WHERE x.ended_at IS NOT NULL AND x.events_published_at IS NULL AND x.ended_at < now() - make_interval(secs => $1) ORDER BY x.ended_at LIMIT 50`, [afterMs / 1000])).rows;
  for (const r of rows) await publishExecution(o, r);
  return rows.length;
}

/**
 * Without a Sandbox Manager (no `SANDBOX_MANAGER_URL`), queued Python jobs can't start: a cancelled one, and one past
 * the queue budget (`queue_timeout`), still end, so no tool call waits for them past its budget.
 */
export async function expireUnstartablePython(o: PublishDeps & { config: Pick<PythonConfig, "queueBudgetS"> }): Promise<number> {
  const due = (await o.pool.query<{ job_id: string; execution_id: string; workbench_id: string; cancelled: boolean }>(
    `SELECT j.id AS job_id, x.id AS execution_id, j.workbench_id, j.cancel_requested_at IS NOT NULL AS cancelled FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id
     WHERE j.type = 'python_execution' AND j.status = 'queued' AND j.submitted_attempt IS NULL
       AND (j.lease_until IS NULL OR j.lease_until < now())
       AND (j.cancel_requested_at IS NOT NULL OR j.created_at < now() - make_interval(secs => $1)) LIMIT 100`, [o.config.queueBudgetS])).rows;
  let ended = 0;
  for (const d of due) {
    const fields: FinishFields = d.cancelled ? { failureCode: "cancelled", note: "Cancelled before it started." } : { failureCode: "queue_timeout", note: `${QUEUE_TIMEOUT_NOTE(o.config.queueBudgetS)} No Sandbox Manager is configured.` };
    // Rechecked in the same UPDATE: still queued, never sent, not claimed (a job-worker may have taken it meanwhile).
    const done = await inTransaction(o.pool, tx => finishPythonJob(tx, d.job_id, "cancelled", fields, { onlyUnsent: true }));
    if (!done) continue;
    ended++;
    await publishExecution(o, { job_id: d.job_id, execution_id: d.execution_id, workbench_id: d.workbench_id, status: "cancelled", failure_code: fields.failureCode ?? null });
  }
  return ended;
}
