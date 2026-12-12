import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { agentModel } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import { createAgentRunQueue, createRedis, type AgentRunJob } from "../src/agent/redis.ts";
import { executeRun, sweepStaleRuns } from "../src/agent-worker/runner.ts";
import { Chat } from "../src/chat/chat.ts";
import { loadMessages } from "../src/chat/transcript-store.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { createPool } from "../src/db/pool.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { Files } from "../src/files/files.ts";
import { uuidv7 } from "../src/ids.ts";
import { PYTHON_DEFAULTS, type PythonConfig } from "../src/python/config.ts";
import { PythonExecutions } from "../src/python/executions.ts";
import { HttpSandboxClient, type SandboxManagerClient } from "../src/python/sandbox-client.ts";
import { pythonTool } from "../src/python/tool.ts";
import { pythonLeaseProblem, PythonWorker } from "../src/python/worker.ts";
import { DEFAULT_STORAGE_POLICY } from "../src/storage/config.ts";
import { Storage } from "../src/storage/storage.ts";
import { createDatabase, dropDatabase } from "../scripts/local-postgres.ts";
import { ensureImages, leftovers, SKIP_REASON, startManager, suiteTitle, TEST_LIMITS, type Manager } from "../../sandbox-manager/test/harness.ts";
import { call, isolatedObjectStore, testObjectStoreEnv, unique, waitFor, type TestServer } from "./helpers.ts";
import { type FakeScript, AC15_FILES, callTool, CSV, deps, driveWorker, FakeManager, noQueue, ownServer, pythonWorker, upload, workbench } from "./python-helpers.ts";

/**
 * Ticket 28: interruption and cancellation across Python execution (ADR-022, AC-16 (a)–(e), AR-6.5a/b). Agent runs,
 * jobs and sandboxes end consistent and recoverable, and the session continues after every case.
 *
 * - Job-worker ownership with a fake manager (always runs): a sent job stays leased to its job-worker; one that dies
 *   holding it leaves the lease to expire, and the next job-worker ends it `worker_lost` without resending.
 * - (b) with real agent-worker processes (always runs): one is SIGKILLed mid-`run_python`; a second sweeps the run to
 *   `worker_lost` and asks its Python job to stop, which the job-worker cancels.
 * - (a), (c), (d), (e) against the real Sandbox Manager (ticket 26's harness, reduced limits): cancel, a SIGKILLed
 *   job-worker process, a manager restart, a timeout. They skip without a container engine unless
 *   SANDBOX_TESTS_REQUIRED=1.
 *
 * Its own databases (handoff › API test isolation: job-worker passes claim every due Python job they see); the
 * job-worker processes also get their own object store, because a job-worker reconciles its whole bucket.
 */

let s: TestServer;
let databaseUrl: string;
let closeServer: () => Promise<void> = async () => {};
const children: ChildProcess[] = [];
const API_DIR = fileURLToPath(new URL("..", import.meta.url));

beforeAll(async () => {
  ({ s, databaseUrl, close: closeServer } = await ownServer("pyinterrupt"));
}, 60_000);
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await closeServer();
});

/** One process (no tsx CLI wrapper), so SIGKILL reaches the entry point itself. */
function spawnEntry(entry: string, env: Record<string, string>, ready: string) {
  const child = spawn(process.execPath, ["--import", "tsx", entry], { cwd: API_DIR, env: { PATH: process.env.PATH ?? "", DEPLOYMENT_ENV: "ci", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  const started = new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (d) => { output += d; if (output.includes(ready)) resolve(); });
    child.stderr!.on("data", (d) => { output += d; });
    child.on("exit", (code) => reject(new Error(`${entry} exited early (${code}): ${output}`)));
  });
  return { child, started, output: () => output };
}
const killed = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
};

/** A scripted model: each user message makes it call run_python with `argsFor(message)`, then answer from the result. */
function pythonModel(argsFor: (text: string) => Record<string, unknown>) {
  return agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => {
    const last = r.context.messages.at(-1) as { role: string; content: unknown };
    if (last.role === "user") {
      const text = typeof last.content === "string" ? last.content : (last.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");
      return callTool("run_python", argsFor(text));
    }
    return { content: [{ type: "text", text: "Done." }] };
  }));
}

const jobOf = async (pool: pg.Pool, runId: string) => (await pool.query(
  `SELECT j.id AS job_id, j.status, j.failure_code AS job_failure, j.cancel_status, x.id AS execution_id, x.failure_code, x.log_file_version_id
   FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.agent_run_id = $1 ORDER BY j.created_at`, [runId])).rows;
const committed = async (pool: pg.Pool, executionId: string) => (await pool.query(
  "SELECT f.name FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.created_by_kind = 'sandbox_execution' AND v.created_by_ref = $1 ORDER BY f.name", [executionId])).rows.map((r) => r.name);
const toolRow = async (pool: pg.Pool, runId: string) => (await pool.query("SELECT status, error_code, result_summary FROM tool_executions WHERE agent_run_id = $1 AND tool_id = 'run_python'", [runId])).rows[0];
const entryKinds = async (pool: pg.Pool, runId: string) => (await pool.query("SELECT entry_kind FROM session_transcript_entries WHERE run_id = $1 ORDER BY seq", [runId])).rows.map((r) => r.entry_kind);
/** Every tool call in the session's history has a result (the transcript is repaired). */
async function historyIsWhole(pool: pg.Pool, sessionId: string) {
  const messages = await loadMessages(pool, sessionId);
  const calls = messages.flatMap((m) => (m.role === "assistant" ? (m.content as { type: string; id?: string }[]).filter((c) => c.type === "toolCall").map((c) => c.id) : []));
  const results = messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId as string] : []));
  expect(results.sort()).toEqual([...calls].sort());
}

// ------------------------------------------------------------------ job-worker ownership (fake manager)

describe("a sent job belongs to the job-worker that sent it (ticket 28, AC-16c, AR-6.5b)", () => {
  /** Runs passes until stopped, then just stops: no drain, so its leases are left to expire (a killed process). */
  function driveUntilKilled(worker: PythonWorker) {
    let stop = false;
    const loop = (async () => { while (!stop) { await worker.runCycle(() => stop, { wait: false }).catch(() => undefined); await new Promise((r) => setTimeout(r, 50)); } })();
    return async () => { stop = true; await loop; worker.halt(); };
  }

  it("a job-worker that dies holding a sent job: the next one ends it worker_lost, never resends, deletes the sandbox; the tool returns worker_lost", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 1_000_000 }));
    const w = await workbench(s);
    const config: PythonConfig = { ...PYTHON_DEFAULTS, queueBudgetS: 10, collectionMarginS: 10 };
    const tool = pythonTool({ executions: new PythonExecutions(s.pool, { redis: s.redis }), files: new Files(s.pool), pool: s.pool, config, redis: s.redis, pollMs: 50, userId: w.userId, workbenchId: w.id });
    const dying = pythonWorker(s, manager, { config, leaseSeconds: 2 });
    const kill = driveUntilKilled(dying);
    const result = tool.execute({ code: "while True: pass", timeout_s: 30, output_folder: `/${unique("lost")}` }, { toolCallId: unique("call"), signal: undefined });
    const job = await waitFor(async () => (await s.pool.query("SELECT j.id, x.id AS execution_id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.workbench_id = $1 AND j.status = 'running'", [w.id])).rows[0], 10_000);

    // While its owner lives, the job is not another job-worker's to step (its lease is kept between steps).
    const other = pythonWorker(s, manager, { config });
    await new Promise((r) => setTimeout(r, 300));
    expect(await other.runCycle()).toBe(0);
    await kill(); // the owner stops renewing: its lease expires

    const stopOther = driveWorker(other);
    let out;
    try { out = await result; } finally { await stopOther(); }
    expect(out.isError).toBe(true);
    expect(out.details).toMatchObject({ code: "worker_lost", status: "failed", failure_code: "worker_lost", outputs: [] });
    expect((await s.pool.query("SELECT j.status, j.failure_code, x.failure_code AS code FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.id = $1", [job.id])).rows[0])
      .toEqual({ status: "failed", failure_code: "worker_lost", code: "worker_lost" });
    expect(manager.posts).toBe(1); // never sent again
    await waitFor(async () => !manager.executions.has(job.execution_id), 5_000); // deleted on the manager (its sandbox is removed)
    expect(await committed(s.pool, job.execution_id)).toEqual(["execution-log.txt"]);
  });

  it("a clean shutdown (drain) hands its sent jobs over: another job-worker continues them to success", async () => {
    const manager = new FakeManager(() => ({ files: { "a.csv": "a\n1\n" }, polls: 15 }));
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [], timeoutS: 30 });
    const first = pythonWorker(s, manager);
    await first.runCycle();
    expect((await s.pool.query("SELECT status, lease_owner IS NOT NULL AS leased FROM jobs WHERE id = $1", [exec.job_id])).rows[0]).toEqual({ status: "running", leased: true });
    await first.drain();
    expect((await s.pool.query("SELECT lease_owner FROM jobs WHERE id = $1", [exec.job_id])).rows[0].lease_owner).toBeNull();
    const stop = driveWorker(pythonWorker(s, manager));
    try { await waitFor(async () => (await s.pool.query("SELECT 1 FROM jobs WHERE id = $1 AND status = 'succeeded'", [exec.job_id])).rowCount, 10_000); } finally { await stop(); }
    expect(manager.posts).toBe(1);
  });
});

describe("review round 1 (ticket 28)", () => {
  const sent = async (w: Awaited<ReturnType<typeof workbench>>, code: string, context: Parameters<PythonExecutions["create"]>[2] = {}) =>
    new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code, inputs: [], outputFolder: `/${unique("r1")}`, timeoutS: 60 }, context);
  const row = async (jobId: string) => (await s.pool.query(
    "SELECT j.status, j.failure_code, j.lease_owner, x.id AS execution_id, x.failure_code AS code, x.worker_lost_at, x.cleanup_pending_at, x.log_file_version_id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.id = $1", [jobId])).rows[0];
  /** As if its process were killed: no more renewals (one already sent is let through), then its lease lapses. */
  const killWorker = async (worker: PythonWorker, jobId: string) => {
    worker.halt();
    await new Promise((r) => setTimeout(r, 300));
    await s.pool.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [jobId]);
  };
  const logOf = async (w: Awaited<ReturnType<typeof workbench>>, versionId: string) => {
    const fileId = (await s.pool.query("SELECT file_id FROM file_versions WHERE id = $1", [versionId])).rows[0].file_id;
    return (await new Files(s.pool).read(w.userId, fileId, versionId, w.id)).bytes.toString("utf8");
  };

  it("#1 leases are renewed on their own timer: a healthy owner that runs no pass for over three leases keeps its job", async () => {
    expect(pythonLeaseProblem(2, 5_000, 60)).toMatch(/at least 3/);
    expect(pythonLeaseProblem(3, 5_000, 60)).toMatch(/three PYTHON_POLL_INTERVAL_MS/);
    expect(pythonLeaseProblem(30, 500, 60)).toBeNull();
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const exec = await sent(w, "print(1)");
    // Lease 2 s; the owner's next pass would come after 5 s or more (a slow poll or a long republish): it runs none.
    const owner = pythonWorker(s, manager, { leaseSeconds: 2 });
    await owner.runCycle();
    const ownerToken = (await row(exec.job_id)).lease_owner;
    expect((await row(exec.job_id)).status).toBe("running");
    const competitor = driveWorker(pythonWorker(s, manager, { leaseSeconds: 2 }));
    await new Promise((r) => setTimeout(r, 7_000));
    expect(await row(exec.job_id)).toMatchObject({ status: "running", lease_owner: ownerToken, worker_lost_at: null });
    await owner.drain(); // hands it over; the competitor ends it
    await new PythonExecutions(s.pool).requestCancel(exec.job_id);
    try { await waitFor(async () => (await row(exec.job_id)).status === "cancelled", 5_000); } finally { await competitor(); }
    expect(manager.posts).toBe(1);
  }, 20_000);

  it("#2 drain hands idle sent jobs over at once and keeps renewing those in a step until they end", async () => {
    const manager = new FakeManager((code): FakeScript => code.includes("slow") ? { files: { "s.csv": "s\n1\n" }, outputsDelayMs: 3_000 } : { files: {}, polls: 1_000_000 });
    const w = await workbench(s);
    const idle = await sent(w, "print('idle')");
    const slow = await sent(w, "print('slow')");
    const worker = pythonWorker(s, manager, { leaseSeconds: 3 });
    await waitFor(async () => { await worker.runCycle(() => false, { wait: false }); return manager.outputsTimeouts.length > 0; }, 5_000); // the slow one is collecting
    const draining = worker.drain();
    await waitFor(async () => (await row(idle.job_id)).lease_owner === null, 1_000); // handed over at once
    const other = driveWorker(pythonWorker(s, manager));
    try {
      await new PythonExecutions(s.pool).requestCancel(idle.job_id);
      await waitFor(async () => (await row(idle.job_id)).status === "cancelled", 5_000);
      await draining; // the step in flight finished under its renewed lease
    } finally { await other(); }
    expect(await row(idle.job_id)).toMatchObject({ status: "cancelled", worker_lost_at: null });
    expect(await row(slow.job_id)).toMatchObject({ status: "succeeded", worker_lost_at: null });
  }, 20_000);

  it("#3 a takeover's worker_lost survives a failed commit, and the DELETE waits for the commit", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const exec = await sent(w, "print(1)");
    const dead = pythonWorker(s, manager, { leaseSeconds: 2 });
    await dead.runCycle();
    await killWorker(dead, exec.job_id);
    let failNext = true;
    const files = new Files(s.pool);
    const flaky = new Proxy(files, { get(f, k) {
      if (k !== "writeMany") return Reflect.get(f, k, f);
      return async (...args: Parameters<Files["writeMany"]>) => { if (failNext) { failNext = false; throw new Error("object store unavailable"); } return f.writeMany(...args); };
    } });
    const survivor = pythonWorker(s, manager, { files: flaky });
    await survivor.runCycle(); // takes over, records worker_lost, the log write fails: backs off
    expect(await row(exec.job_id)).toMatchObject({ status: "running", worker_lost_at: expect.any(Date) });
    expect(manager.executions.has(exec.id)).toBe(true); // not deleted before the commit
    expect(manager.executions.get(exec.id)!.cancelled).toBe(true); // but asked to stop
    await waitFor(async () => { await survivor.runCycle(); return (await row(exec.job_id)).status !== "running"; }, 10_000);
    expect(await row(exec.job_id)).toMatchObject({ status: "failed", failure_code: "worker_lost", code: "worker_lost", cleanup_pending_at: null });
    expect(manager.executions.has(exec.id)).toBe(false);
    await survivor.drain();
  });

  it("#4 a run whose agent-worker lease expired gets no outputs, even if its sandbox finishes before the sweep", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 3 }));
    const w = await workbench(s);
    const chat = new Chat(s.pool, noQueue);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", "py-r1-4", []);
    await s.pool.query("UPDATE agent_runs SET status = 'running', started_at = now(), lease_until = now() + interval '30 seconds' WHERE id = $1", [run.id]);
    const exec = await sent(w, "print(1)", { agentRunId: run.id!, toolCallId: unique("call") });
    const worker = pythonWorker(s, manager);
    await worker.runCycle(); // sent; the sandbox runs
    // The agent-worker is killed: its run lease lapses, and the sandbox finishes before any sweeper runs.
    await s.pool.query("UPDATE agent_runs SET lease_until = now() - interval '1 second' WHERE id = $1", [run.id]);
    await waitFor(async () => { await worker.runCycle(); return (await row(exec.job_id)).status !== "running"; }, 10_000);
    const r = await row(exec.job_id);
    expect(r).toMatchObject({ status: "cancelled", code: "cancelled" });
    expect(await committed(s.pool, exec.id)).toEqual(["execution-log.txt"]);
    expect((await logOf(w, r.log_file_version_id)).split("\n")[0]).toMatch(/^CANCELLED/);
    expect(await sweepStaleRuns(deps(s, pythonModel(() => ({}))), { jobState: async () => "unknown" })).toBeGreaterThanOrEqual(1);
    expect((await s.pool.query("SELECT status, failure_code FROM agent_runs WHERE id = $1", [run.id])).rows[0]).toEqual({ status: "failed", failure_code: "worker_lost" });
    await worker.drain();
  });

  it("#7 when the manager can't be reached after a takeover, the log doesn't claim cleanup, and later passes DELETE once it recovers", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const exec = await sent(w, "print(1)");
    const dead = pythonWorker(s, manager, { leaseSeconds: 2 });
    await dead.runCycle();
    await killWorker(dead, exec.job_id);
    manager.controlUnreachable = true;
    const survivor = pythonWorker(s, manager, { cleanupRetryMs: 100 });
    await waitFor(async () => { await survivor.runCycle(); return (await row(exec.job_id)).status === "failed"; }, 10_000);
    const r = await row(exec.job_id);
    expect(r).toMatchObject({ failure_code: "worker_lost", cleanup_pending_at: expect.any(Date) });
    const log = await logOf(w, r.log_file_version_id);
    expect(log).toContain("couldn't be reached to stop the sandbox");
    expect(log).not.toMatch(/was (stopped|removed|deleted)/);
    expect(manager.executions.has(exec.id)).toBe(true);
    manager.controlUnreachable = false; // the manager recovers
    const stop = driveWorker(survivor);
    try { await waitFor(async () => (await row(exec.job_id)).cleanup_pending_at === null, 10_000); } finally { await stop(); }
    expect(manager.executions.has(exec.id)).toBe(false);
  }, 20_000);

  it("AC-16(g) for run_python: with Redis pub/sub unused, a cancel completes within the poll intervals plus PYTHON_CANCEL_GRACE_S", async () => {
    const POLL_MS = 500;
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 1_000_000 }));
    const w = await workbench(s);
    const chat = new Chat(s.pool, noQueue); // no run-control publish
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", "py-r1-g", []);
    // Neither job-done (tool, worker) nor job-control (no listener): every step is found by polling.
    const stop = driveWorker(pythonWorker(s, manager, { redis: undefined }), POLL_MS);
    let cancelledAt = 0;
    try {
      const executing = executeRun(deps(s, pythonModel(() => ({ code: "while True: pass", timeout_s: 60, output_folder: `/${unique("g")}` })), PYTHON_DEFAULTS, { redis: undefined, executions: new PythonExecutions(s.pool) }), run.id!);
      await waitFor(async () => (await jobOf(s.pool, run.id!)).find((j) => j.status === "running"), 10_000);
      cancelledAt = Date.now();
      await chat.cancelRun(w.userId, run.id!);
      expect(await executing).toMatchObject({ status: "cancelled" });
    } finally { await stop(); }
    const elapsed = Date.now() - cancelledAt;
    // The runner's cancel poll (50 ms here; 2 s in production) + one job-worker pass + the grace the tool may wait.
    expect(elapsed).toBeLessThan(50 + POLL_MS + PYTHON_DEFAULTS.cancelGraceS * 1000);
    expect((await jobOf(s.pool, run.id!))[0]).toMatchObject({ status: "cancelled", failure_code: "cancelled" });
    const tool = await toolRow(s.pool, run.id!);
    if (tool.status !== "interrupted") expect(JSON.parse(tool.result_summary.text)).toMatchObject({ code: "cancelled", execution: { status: "cancelled" } });
  }, 30_000);
});

describe("review round 2 (ticket 28)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const sent = async (w: Awaited<ReturnType<typeof workbench>>, code: string, context: Parameters<PythonExecutions["create"]>[2] = {}) =>
    new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code, inputs: [], outputFolder: `/${unique("r2")}`, timeoutS: 60 }, context);
  const row = async (jobId: string) => (await s.pool.query(
    "SELECT j.status, j.failure_code, j.lease_owner, j.lease_until > now() AS live, x.id AS execution_id, x.failure_code AS code, x.worker_lost_at, x.log_file_version_id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.id = $1", [jobId])).rows[0];
  const killWorker = async (worker: PythonWorker, jobId: string) => {
    worker.halt();
    await sleep(300);
    await s.pool.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [jobId]);
  };
  /** The pool, with the first query whose text contains `match` failing once (a database hiccup at that exact point). */
  const failingOnce = (match: string): pg.Pool => {
    let failed = false;
    return new Proxy(s.pool, { get(p, k) {
      const v = Reflect.get(p, k, p) as unknown;
      if (k === "query") return (...a: unknown[]) => {
        if (!failed && typeof a[0] === "string" && a[0].includes(match)) { failed = true; return Promise.reject(new Error("injected database failure")); }
        return (v as (...x: unknown[]) => unknown).apply(p, a);
      };
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(p) : v;
    } }) as pg.Pool;
  };
  async function runningRun(w: Awaited<ReturnType<typeof workbench>>) {
    const chat = new Chat(s.pool, noQueue);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", unique("r2"), []);
    await s.pool.query("UPDATE agent_runs SET status = 'running', started_at = now(), lease_until = now() + interval '30 seconds' WHERE id = $1", [run.id]);
    return run.id!;
  }
  const firstLine = async (w: Awaited<ReturnType<typeof workbench>>, versionId: string) => {
    const fileId = (await s.pool.query("SELECT file_id FROM file_versions WHERE id = $1", [versionId])).rows[0].file_id;
    return (await new Files(s.pool).read(w.userId, fileId, versionId, w.id)).bytes.toString("utf8").split("\n")[0];
  };

  it("#1 the run's lease is checked against the clock at commit time: a commit that waited on the workbench lock past the run's expiry commits only the log", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 2 }));
    const w = await workbench(s);
    const runId = await runningRun(w);
    const exec = await sent(w, "print(1)", { agentRunId: runId, toolCallId: unique("call") });
    let held: Promise<void> | undefined;
    manager.onOutputs = async () => {
      if (held) return;
      // The run has one more second; the commit's transaction starts now and waits 2.5 s on the workbench row.
      await s.pool.query("UPDATE agent_runs SET lease_until = clock_timestamp() + interval '1 second' WHERE id = $1", [runId]);
      const client = await s.pool.connect();
      await client.query("BEGIN");
      await client.query("SELECT id FROM workbenches WHERE id = $1 FOR UPDATE", [w.id]);
      held = (async () => { await sleep(2_500); await client.query("COMMIT"); client.release(); })();
    };
    const worker = pythonWorker(s, manager);
    try {
      await waitFor(async () => { await worker.runCycle(); return (await row(exec.job_id)).status !== "running"; }, 15_000);
    } finally { await held; await worker.drain(); }
    const r = await row(exec.job_id);
    expect(r).toMatchObject({ status: "cancelled", code: "cancelled" });
    expect(await committed(s.pool, exec.id)).toEqual(["execution-log.txt"]);
    expect(await firstLine(w, r.log_file_version_id)).toMatch(/^CANCELLED/);
  }, 20_000);

  it("#2 a log-only success of a run that is no longer alive is cancelled too", async () => {
    const manager = new FakeManager(() => ({ files: {}, stdout: "done\n", polls: 2 }));
    const w = await workbench(s);
    const runId = await runningRun(w);
    const exec = await sent(w, 'print("done")', { agentRunId: runId, toolCallId: unique("call") });
    const worker = pythonWorker(s, manager);
    await worker.runCycle();
    await s.pool.query("UPDATE agent_runs SET lease_until = now() - interval '1 second' WHERE id = $1", [runId]);
    await waitFor(async () => { await worker.runCycle(); return (await row(exec.job_id)).status !== "running"; }, 10_000);
    const r = await row(exec.job_id);
    expect(r).toMatchObject({ status: "cancelled", code: "cancelled" });
    expect(await firstLine(w, r.log_file_version_id)).toMatch(/^CANCELLED/);
    await worker.drain();
  });

  it("#3 one held row locked by another transaction past the lease doesn't stop the other leases renewing", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const a = await sent(w, "print('a')");
    const b = await sent(w, "print('b')");
    const owner = pythonWorker(s, manager, { leaseSeconds: 2 });
    await owner.runCycle();
    expect([(await row(a.job_id)).status, (await row(b.job_id)).status]).toEqual(["running", "running"]);
    const ownerOfB = (await row(b.job_id)).lease_owner;
    const client = await s.pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", [a.job_id]); // held for 5 s (2.5 leases)
    const competitor = driveWorker(pythonWorker(s, manager, { leaseSeconds: 2 }));
    try {
      await sleep(4_000);
      expect(await row(b.job_id)).toMatchObject({ status: "running", lease_owner: ownerOfB, live: true, worker_lost_at: null });
      await sleep(1_000);
    } finally {
      await client.query("COMMIT");
      client.release();
      await owner.drain();
      await new PythonExecutions(s.pool).requestCancel(a.job_id);
      await new PythonExecutions(s.pool).requestCancel(b.job_id);
      await waitFor(async () => (await row(a.job_id)).status !== "running" && (await row(b.job_id)).status !== "running", 10_000);
      await competitor();
    }
    expect((await row(b.job_id)).worker_lost_at).toBeNull();
  }, 30_000);

  it("#4 a takeover records worker_lost with the claim itself: a failure right after the claim still ends worker_lost", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const exec = await sent(w, "print(1)");
    const dead = pythonWorker(s, manager, { leaseSeconds: 2 });
    await dead.runCycle();
    await killWorker(dead, exec.job_id);
    // The survivor's first read of the job after its claim fails.
    const survivor = pythonWorker(s, manager, { pool: failingOnce("j.id AS job_id, x.id AS execution_id") });
    await survivor.runCycle();
    expect(await row(exec.job_id)).toMatchObject({ status: "running", worker_lost_at: expect.any(Date) });
    await waitFor(async () => { await survivor.runCycle(); return (await row(exec.job_id)).status !== "running"; }, 10_000);
    expect(await row(exec.job_id)).toMatchObject({ status: "failed", failure_code: "worker_lost" });
    expect(manager.posts).toBe(1);
    await survivor.drain();
  });

  it("#7 a release that fails at shutdown is retried; ownership is given up only once it is written", async () => {
    const manager = new FakeManager(() => ({ files: { "a.csv": "a\n1\n" }, polls: 20 }));
    const w = await workbench(s);
    const exec = await sent(w, "print(1)");
    const first = pythonWorker(s, manager, { pool: failingOnce("lease_owner = NULL FROM unnest") });
    await first.runCycle();
    expect((await row(exec.job_id)).lease_owner).not.toBeNull();
    await first.drain(); // the first release fails, the retry succeeds
    expect((await row(exec.job_id)).lease_owner).toBeNull();
    const stop = driveWorker(pythonWorker(s, manager));
    try { await waitFor(async () => (await row(exec.job_id)).status === "succeeded", 10_000); } finally { await stop(); }
    expect((await row(exec.job_id)).worker_lost_at).toBeNull();
  });

  it("#8 start-up refuses a lease that can't detect a dead job-worker within the collection margin", () => {
    expect(pythonLeaseProblem(30, 500, 60)).toBeNull();
    expect(pythonLeaseProblem(30, 500, 40)).toMatch(/PYTHON_JOB_LEASE_SECONDS \(30 s\) \+ PYTHON_POLL_INTERVAL_MS \(500 ms\) \+ 10 s to commit worker_lost must fit in PYTHON_COLLECTION_MARGIN_S \(40 s\)/);
    expect(pythonLeaseProblem(50, 500, 60)).toMatch(/must fit in PYTHON_COLLECTION_MARGIN_S/);
    expect(pythonLeaseProblem(3, 200, 20)).toBeNull(); // this file's process tests
  });
});

describe("final round (ticket 28)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const sent = async (w: Awaited<ReturnType<typeof workbench>>, code: string, context: Parameters<PythonExecutions["create"]>[2] = {}) =>
    new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code, inputs: [], outputFolder: `/${unique("r3")}`, timeoutS: 60 }, context);
  const row = async (jobId: string) => (await s.pool.query(
    "SELECT j.status, j.failure_code, j.lease_owner, x.id AS execution_id, x.failure_code AS code, x.worker_lost_at, x.log_file_version_id FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.id = $1", [jobId])).rows[0];
  /** The pool, with the first `times` queries whose text contains `match` failing. */
  const failing = (match: string, times: number): pg.Pool => {
    let left = times;
    return new Proxy(s.pool, { get(p, k) {
      const v = Reflect.get(p, k, p) as unknown;
      if (k === "query") return (...a: unknown[]) => {
        if (left > 0 && typeof a[0] === "string" && a[0].includes(match)) { left--; return Promise.reject(new Error("injected database failure")); }
        return (v as (...x: unknown[]) => unknown).apply(p, a);
      };
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(p) : v;
    } }) as pg.Pool;
  };
  async function runningRun(w: Awaited<ReturnType<typeof workbench>>) {
    const chat = new Chat(s.pool, noQueue);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", unique("r3"), []);
    await s.pool.query("UPDATE agent_runs SET status = 'running', started_at = now(), lease_until = now() + interval '30 seconds' WHERE id = $1", [run.id]);
    return run.id!;
  }

  it("#1 the run's lease is checked again after the job row lock: a commit that waited on the job row past the run's expiry commits only the log", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 2 }));
    const w = await workbench(s);
    const runId = await runningRun(w);
    const exec = await sent(w, "print(1)", { agentRunId: runId, toolCallId: unique("call") });
    let held: Promise<void> | undefined;
    manager.onOutputs = async () => {
      if (held) return;
      // The run has one more second: the commit passes its first run check, then waits 2.5 s on the job row.
      await s.pool.query("UPDATE agent_runs SET lease_until = clock_timestamp() + interval '1 second' WHERE id = $1", [runId]);
      const client = await s.pool.connect();
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", [exec.job_id]);
      held = (async () => { await sleep(2_500); await client.query("COMMIT"); client.release(); })();
    };
    const worker = pythonWorker(s, manager);
    try {
      await waitFor(async () => { await worker.runCycle(); return (await row(exec.job_id)).status !== "running"; }, 15_000);
    } finally { await held; await worker.drain(); }
    expect(await row(exec.job_id)).toMatchObject({ status: "cancelled", code: "cancelled" });
    expect(await committed(s.pool, exec.id)).toEqual(["execution-log.txt"]);
  }, 20_000);

  it("#2 the owner's lease on a row another transaction held past the lease is renewed as the lock is released, before a competitor can claim it", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const exec = await sent(w, "print(1)");
    const owner = pythonWorker(s, manager, { leaseSeconds: 2 });
    await owner.runCycle();
    const token = (await row(exec.job_id)).lease_owner;
    const client = await s.pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", [exec.job_id]);
    const competitor = driveWorker(pythonWorker(s, manager, { leaseSeconds: 2 }), 20); // claims every 20 ms
    try {
      await sleep(3_000); // past the 2 s lease, which couldn't be renewed while the row was locked
      await client.query("COMMIT");
      await sleep(1_500);
      expect(await row(exec.job_id)).toMatchObject({ status: "running", lease_owner: token, worker_lost_at: null });
    } finally {
      client.release();
      await owner.drain();
      await new PythonExecutions(s.pool).requestCancel(exec.job_id);
      await waitFor(async () => (await row(exec.job_id)).status !== "running", 10_000);
      await competitor();
    }
    expect((await row(exec.job_id)).worker_lost_at).toBeNull();
  }, 30_000);

  it("#5a the fallback after a failed log write applies the run check too: a run gone meanwhile ends cancelled, not internal", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 2 }));
    const w = await workbench(s);
    const runId = await runningRun(w);
    const exec = await sent(w, "print(1)", { agentRunId: runId, toolCallId: unique("call") });
    const files = new Files(s.pool);
    const broken = new Proxy(files, { get(f, k) {
      if (k !== "writeMany") return Reflect.get(f, k, f);
      return async () => { throw new Error("object store unavailable"); };
    } });
    const worker = pythonWorker(s, manager, { files: broken, maxTransientFailures: 1 });
    await worker.runCycle();
    await s.pool.query("UPDATE agent_runs SET lease_until = now() - interval '1 second' WHERE id = $1", [runId]);
    await waitFor(async () => { await worker.runCycle(); return (await row(exec.job_id)).status !== "running"; }, 10_000);
    expect(await row(exec.job_id)).toMatchObject({ status: "cancelled", code: "cancelled" });
    await worker.drain();
  });

  it("#5b an in-step release that keeps failing during drain keeps the job listed, and drain's last pass releases it", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const exec = await sent(w, "print(1)");
    // The four tries of the in-step release fail; drain's last pass succeeds.
    const worker = pythonWorker(s, manager, { pool: failing("lease_owner = NULL, polled_at", 4) });
    await worker.runCycle(); // sent
    manager.statusDelayMs = 500;
    await s.pool.query("UPDATE jobs SET polled_at = NULL WHERE id = $1", [exec.job_id]);
    await worker.runCycle(() => false, { wait: false }); // a status poll in flight
    await worker.drain();
    expect((await row(exec.job_id)).lease_owner).toBeNull(); // handed over, not left to expire
    manager.statusDelayMs = 0;
    await new PythonExecutions(s.pool).requestCancel(exec.job_id);
    const stop = driveWorker(pythonWorker(s, manager));
    try { await waitFor(async () => (await row(exec.job_id)).status === "cancelled", 10_000); } finally { await stop(); }
    expect((await row(exec.job_id)).worker_lost_at).toBeNull();
  }, 20_000);
});

describe("queued renewal without a connection (ticket 28, closing fix)", () => {
  it("a pool whose connect() rejects during a queued renewal causes no unhandled rejection; the worker keeps its job and renews it later", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const manager = new FakeManager(() => ({ files: {}, polls: 1_000_000 }));
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [], outputFolder: `/${unique("conn")}`, timeoutS: 60 });
    let refuse = false;
    const pool = new Proxy(s.pool, { get(p, k) {
      const v = Reflect.get(p, k, p) as unknown;
      if (k === "connect") return () => (refuse ? Promise.reject(new Error("too many clients already")) : (v as () => Promise<pg.PoolClient>).call(p));
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(p) : v;
    } }) as pg.Pool;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const owner = pythonWorker(s, manager, { pool, leaseSeconds: 3 });
    const client = await s.pool.connect();
    try {
      await owner.runCycle(); // sent; the owner holds it
      const token = (await s.pool.query("SELECT lease_owner FROM jobs WHERE id = $1", [exec.job_id])).rows[0].lease_owner;
      refuse = true;
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", [exec.job_id]); // renewal is skipped, then queued: connect() rejects
      await sleep(2_500);
      await client.query("COMMIT");
      refuse = false;
      await sleep(1_500); // the next ticks renew it
      expect(unhandled).toEqual([]);
      expect((await s.pool.query("SELECT lease_owner, lease_until > clock_timestamp() + interval '1 second' AS renewed FROM jobs WHERE id = $1", [exec.job_id])).rows[0]).toEqual({ lease_owner: token, renewed: true });
    } finally {
      process.off("unhandledRejection", onUnhandled);
      client.release();
      refuse = false;
      await owner.drain();
      await new PythonExecutions(s.pool).requestCancel(exec.job_id);
      const stop = driveWorker(pythonWorker(s, manager));
      try { await waitFor(async () => (await s.pool.query("SELECT 1 FROM jobs WHERE id = $1 AND status = 'cancelled'", [exec.job_id])).rowCount, 10_000); } finally { await stop(); }
    }
  }, 20_000);
});

describe("a queued job whose shared input was revoked (ticket 28, AC-11 for Python)", () => {
  it("waits behind the per-workbench cap, then fails access_revoked at its start: nothing is sent, the tool returns access_revoked", async () => {
    const manager = new FakeManager((code) => ({ files: {}, polls: code.includes("long") ? 1_000_000 : 1 }));
    const owner = await workbench(s, "owner");
    const shared = await upload(s, owner, "/shared/data.csv", CSV);
    const w = await workbench(s);
    const grant = await call(s.base, "POST", "/api/v1/resource-grants", { as: owner.as, body: { resource_type: "file", resource_id: shared.file_id, grantee_type: "workbench", grantee_id: w.id, permission: "read" } });
    expect(grant.status).toBe(201);
    const executions = new PythonExecutions(s.pool, { redis: s.redis });
    // The workbench's two slots are taken (PYTHON_MAX_CONCURRENT_PER_WORKBENCH = 2).
    const busy = [await executions.create(w.userId, { workbenchId: w.id, code: "long", inputs: [], timeoutS: 60 }), await executions.create(w.userId, { workbenchId: w.id, code: "long", inputs: [], timeoutS: 60 })];
    const worker = pythonWorker(s, manager);
    const stop = driveWorker(worker);
    try {
      await waitFor(async () => (await s.pool.query("SELECT count(*)::int AS n FROM jobs WHERE id = ANY($1::uuid[]) AND status = 'running'", [busy.map((b) => b.job_id)])).rows[0].n === 2 || undefined, 10_000);
      const tool = pythonTool({ executions, files: new Files(s.pool), pool: s.pool, config: PYTHON_DEFAULTS, redis: s.redis, pollMs: 50, userId: w.userId, workbenchId: w.id });
      const result = tool.execute({ code: "print(open('/input/data.csv').read())", inputs: [{ version_id: shared.id, as: "data.csv" }], output_folder: `/${unique("revoked")}` }, { toolCallId: unique("call"), signal: undefined });
      const queuedJob = await waitFor(async () => (await s.pool.query("SELECT j.id, j.status, j.submitted_attempt FROM jobs j JOIN sandbox_executions x ON x.job_id = j.id WHERE j.workbench_id = $1 AND x.code_text LIKE 'print(open%'", [w.id])).rows[0], 5_000);
      await new Promise((r) => setTimeout(r, 300)); // a few passes: it stays queued behind the cap
      expect((await s.pool.query("SELECT status, submitted_attempt FROM jobs WHERE id = $1", [queuedJob.id])).rows[0]).toEqual({ status: "queued", submitted_attempt: null });
      expect((await call(s.base, "DELETE", `/api/v1/resource-grants/${grant.json.id}`, { as: owner.as })).status).toBe(204);
      const posts = manager.posts;
      await executions.requestCancel(busy[0]!.job_id); // a slot frees up: the queued job starts, and is refused
      const out = await result;
      expect(out.isError).toBe(true);
      expect(out.details).toMatchObject({ code: "access_revoked", status: "failed", failure_code: "access_revoked", outputs: [] });
      expect(manager.posts).toBe(posts); // its code was never sent
      const denial = (await s.pool.query("SELECT details FROM audit_events WHERE action = 'authorization.denied' AND resource_id = $1", [out.details!.execution_id])).rows;
      expect(denial.map((d) => d.details.stage)).toEqual(["input_read"]);
      await executions.requestCancel(busy[1]!.job_id);
      await waitFor(async () => (await s.pool.query("SELECT 1 FROM jobs WHERE id = $1 AND status = 'cancelled'", [busy[1]!.job_id])).rowCount, 5_000);
    } finally { await stop(); }
  });
});

// ------------------------------------------------------------------ (b) real agent-worker processes

describe("agent-worker process killed mid-run_python (AC-16b)", () => {
  const LEASE_SECONDS = 3;
  let redisUrl: string;
  let queueConnection: Redis;
  let queue: Queue<AgentRunJob>;
  let redis: Redis;
  beforeAll(() => {
    const url = new URL(inject("redisUrl"));
    url.pathname = "/12"; // the processes' own Redis database: nothing else takes their runs
    redisUrl = url.toString();
    queueConnection = createRedis(redisUrl, "test-py-interrupt-queue");
    queue = createAgentRunQueue(queueConnection);
    redis = createRedis(redisUrl, "test-py-interrupt-events");
  });
  afterAll(async () => {
    await queue.close();
    queueConnection.disconnect();
    redis.disconnect();
  });

  const agentWorker = () => spawnEntry("src/agent-worker/main.ts", {
    DATABASE_URL: databaseUrl, REDIS_URL: redisUrl, AGENT_PROVIDER_ATTRIBUTION: "none", AGENT_WORKER_CONCURRENCY: "1",
    RUN_LEASE_SECONDS: String(LEASE_SECONDS), AGENT_DEV_STREAM_DELAY_MS: "0", ...testObjectStoreEnv(),
  }, "agent-worker started");

  it("the run fails worker_lost, its Python job is cancelled, the transcript is repaired, and the session continues", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 1_000_000 })); // runs until cancelled
    const w = await workbench(s);
    // read_file and run_python as well as mock_lookup: an attached CSV is analysed with run_python (the dev model).
    const current = (await call(s.base, "GET", `/api/v1/workbenches/${w.id}/agent-config`, { as: w.as })).json;
    const catalogue = (await call(s.base, "GET", "/api/v1/catalog/tools", { as: w.as })).json as { tool_id: string; version: string }[];
    const tools = ["mock_lookup", "read_file", "run_python"].map((id) => catalogue.find((t) => t.tool_id === id)!).map((t) => ({ tool_id: t.tool_id, version: t.version }));
    const saved = await call(s.base, "PUT", `/api/v1/workbenches/${w.id}/agent-config`, { as: w.as, headers: { "if-match": `"${current.version}"` }, body: { model: { catalog_entry_id: current.snapshot.model.catalog_entry_id }, parameters: {}, tools, skills: [] } });
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    const csv = await upload(s, w, "/data/data.csv", CSV);
    const chat = new Chat(s.pool, queue, redis);
    const session = await chat.createSession(w.userId, w.id, undefined);

    const stopJobs = driveWorker(pythonWorker(s, manager));
    try {
      const doomed = agentWorker();
      await doomed.started;
      const run = await chat.sendMessage(w.userId, session.id!, "Analyse this", "py-kill", [csv.id]);
      const job = await waitFor(async () => (await jobOf(s.pool, run.id!)).find((j) => j.status === "running"), 20_000);
      expect((await s.pool.query("SELECT status FROM agent_runs WHERE id = $1", [run.id])).rows[0].status).toBe("running");

      await killed(doomed.child);
      const survivor = agentWorker();
      await survivor.started;
      await waitFor(async () => (await s.pool.query("SELECT 1 FROM agent_runs WHERE id = $1 AND status = 'failed'", [run.id])).rowCount, (LEASE_SECONDS + 10) * 1000);
      expect((await s.pool.query("SELECT status, failure_code FROM agent_runs WHERE id = $1", [run.id])).rows[0]).toEqual({ status: "failed", failure_code: "worker_lost" });

      // Its Python job is cancelled through the job cancel path: no outputs, only the CANCELLED log.
      await waitFor(async () => (await jobOf(s.pool, run.id!))[0]?.status === "cancelled", 15_000);
      expect((await jobOf(s.pool, run.id!))[0]).toMatchObject({ job_id: job.job_id, status: "cancelled", cancel_status: "accepted", failure_code: "cancelled" });
      await waitFor(async () => !manager.executions.has(job.execution_id), 5_000); // deleted after the commit
      expect(await committed(s.pool, job.execution_id)).toEqual(["execution-log.txt"]);

      // The transcript keeps the provisional toolCall plus a synthetic result and an interruption entry.
      expect(await entryKinds(s.pool, run.id!)).toEqual(["user", "assistant", "tool_result", "assistant", "tool_result", "platform_interruption"]);
      expect((await toolRow(s.pool, run.id!)).status).toBe("interrupted");

      // The session continues on the surviving worker.
      const next = await chat.sendMessage(w.userId, session.id!, "look something up", "py-kill-next");
      await waitFor(async () => (await s.pool.query("SELECT 1 FROM agent_runs WHERE id = $1 AND status = 'succeeded'", [next.id])).rowCount, 20_000);
      await historyIsWhole(s.pool, session.id!);
    } finally {
      await stopJobs();
      for (const c of children) await killed(c);
    }
  }, 90_000);
});

// ------------------------------------------------------------------ (a), (c), (d), (e) against the real Sandbox Manager

describe.skipIf(!!SKIP_REASON)(suiteTitle("run_python interruption against the real Sandbox Manager (AC-16 a, c, d, e)"), () => {
  let manager: Manager | undefined;
  /** The manager may come back on another port after a restart: every call reads its current address. */
  let client: SandboxManagerClient;
  const config: PythonConfig = { ...PYTHON_DEFAULTS, queueBudgetS: 30, collectionMarginS: 20 };
  beforeAll(async () => {
    manager = await startManager(ensureImages(), TEST_LIMITS);
    const m = manager;
    const http = () => new HttpSandboxClient({ baseUrl: m.url, token: m.token, uploadTimeoutMs: 10_000 });
    client = {
      create: (...a) => http().create(...a), status: (...a) => http().status(...a), cancel: (...a) => http().cancel(...a),
      outputs: (...a) => http().outputs(...a), remove: (...a) => http().remove(...a),
    };
  }, 1_800_000);
  afterAll(() => manager?.stop());

  const gone = (executionId: string) => waitFor(async () => {
    const left = leftovers(manager!, executionId);
    return left.containers.length + left.volumes.length + left.staging.length === 0;
  }, 60_000);
  const sandboxRunning = (executionId: string) => waitFor(async () => leftovers(manager!, executionId).containers.length >= 2 || undefined, 60_000); // sandbox + keeper

  /** A chat whose run calls run_python with `args`, run in process; returns the run, its outcome and the session. */
  async function turn(w: Awaited<ReturnType<typeof workbench>>, sessionId: string, chat: Chat, args: Record<string, unknown>, during?: (runId: string) => Promise<void>) {
    const run = await chat.sendMessage(w.userId, sessionId, `turn ${unique("t")}`, "py-real", []);
    const executing = executeRun(deps(s, pythonModel(() => args), config), run.id!);
    if (during) await during(run.id!);
    return { run, outcome: await executing };
  }
  /** The session continues: the next message runs Python again and succeeds. */
  async function nextSucceeds(w: Awaited<ReturnType<typeof workbench>>, sessionId: string, chat: Chat) {
    const { run, outcome } = await turn(w, sessionId, chat, { code: "print('again')", timeout_s: 30, output_folder: `/${unique("again")}` });
    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(JSON.parse((await toolRow(s.pool, run.id!)).result_summary.text)).toMatchObject({ status: "succeeded", stdout_tail: "again\n" });
    await historyIsWhole(s.pool, sessionId);
  }

  it("(a) cancel during run_python: the job is cancelled, the container removed, no outputs; the run is cancelled and repaired; the next message succeeds", async () => {
    const w = await workbench(s);
    const chat = new Chat(s.pool, noQueue);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const stop = driveWorker(pythonWorker(s, client, { config }));
    try {
      let executionId = "";
      const { run, outcome } = await turn(w, session.id!, chat, { code: "import time\nopen('/output/partial.csv','w').write('a\\n1\\n')\ntime.sleep(120)", timeout_s: 120, output_folder: `/${unique("cancel")}` }, async (runId) => {
        executionId = (await waitFor(async () => (await jobOf(s.pool, runId)).find((j) => j.status === "running"), 60_000)).execution_id;
        await sandboxRunning(executionId);
        await chat.cancelRun(w.userId, runId);
      });
      expect(outcome).toMatchObject({ status: "cancelled" });
      expect((await jobOf(s.pool, run.id!))[0]).toMatchObject({ status: "cancelled", cancel_status: "accepted", failure_code: "cancelled" });
      expect(await committed(s.pool, executionId)).toEqual(["execution-log.txt"]); // partial.csv was never committed
      await gone(executionId);
      const kinds = await entryKinds(s.pool, run.id!);
      expect(kinds.slice(0, 3)).toEqual(["user", "assistant", "tool_result"]);
      expect(kinds).toContain("platform_interruption");
      await historyIsWhole(s.pool, session.id!);
      await nextSucceeds(w, session.id!, chat);
    } finally { await stop(); }
  }, 300_000);

  it("(d) restarting the Sandbox Manager mid-execution: sandbox_lost, the sandbox is reaped; the next message succeeds", async () => {
    const w = await workbench(s);
    const chat = new Chat(s.pool, noQueue);
    const session = await chat.createSession(w.userId, w.id, undefined);
    // Waits out the restart (unreachable ≠ lost), so the restarted manager's 404 decides.
    const stop = driveWorker(pythonWorker(s, client, { config, maxTransientFailures: 1000 }));
    try {
      let executionId = "";
      const { run, outcome } = await turn(w, session.id!, chat, { code: "import time\ntime.sleep(120)", timeout_s: 120, output_folder: `/${unique("restart")}` }, async (runId) => {
        executionId = (await waitFor(async () => (await jobOf(s.pool, runId)).find((j) => j.status === "running"), 60_000)).execution_id;
        await sandboxRunning(executionId);
        await manager!.restart();
      });
      expect(outcome).toMatchObject({ status: "succeeded" }); // the tool returned an error result; the model answered
      const tool = await toolRow(s.pool, run.id!);
      expect([tool.status, tool.error_code]).toEqual(["failed", "sandbox_lost"]);
      expect(JSON.parse(tool.result_summary.text)).toMatchObject({ status: "failed", failure_code: "sandbox_lost", outputs: [] });
      expect(await committed(s.pool, executionId)).toEqual(["execution-log.txt"]);
      await gone(executionId);
      await nextSucceeds(w, session.id!, chat);
    } finally { await stop(); }
  }, 300_000);

  it("(e) a timeout is an error result with code timeout, and the log is committed; the next message succeeds", async () => {
    const w = await workbench(s);
    const chat = new Chat(s.pool, noQueue);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const stop = driveWorker(pythonWorker(s, client, { config }));
    try {
      const { run, outcome } = await turn(w, session.id!, chat, { code: "import time\nprint('working', flush=True)\ntime.sleep(60)", timeout_s: 2, output_folder: `/${unique("timeout")}` });
      expect(outcome).toMatchObject({ status: "succeeded" });
      const tool = await toolRow(s.pool, run.id!);
      expect([tool.status, tool.error_code]).toEqual(["failed", "timeout"]);
      const result = JSON.parse(tool.result_summary.text);
      expect(result).toMatchObject({ status: "failed", failure_code: "timeout", outputs: [], log: { version_id: expect.any(String) } });
      const log = (await new Files(s.pool).read(w.userId, result.log.file_id, result.log.version_id, w.id)).bytes.toString("utf8");
      expect(log).toContain("failure_code: timeout");
      expect(log).toContain("working");
      await gone(result.execution_id);
      await nextSucceeds(w, session.id!, chat);
    } finally { await stop(); }
  }, 300_000);

  it("(c) SIGKILLing the job-worker process during execution: the job fails worker_lost, the tool returns it, the sandbox is cleaned up; the next message succeeds", async () => {
    // Its own database and object store: these job-worker processes take every job (and reconcile every object) they see.
    const url = new URL(inject("databaseUrl"));
    url.pathname = "";
    const serverUrl = url.toString().replace(/\/+$/, "");
    const name = `arp_test_pyjwkill_${process.pid}_${Date.now().toString(36)}`;
    const ownUrl = await createDatabase(serverUrl, name);
    const pool = createPool(ownUrl);
    const isolated = await isolatedObjectStore();
    const jobWorker = () => spawnEntry("src/job-worker/main.ts", {
      DATABASE_URL: ownUrl, SANDBOX_MANAGER_URL: manager!.url, SANDBOX_MANAGER_TOKEN: manager!.token,
      PYTHON_JOB_LEASE_SECONDS: "3", PYTHON_POLL_INTERVAL_MS: "200", PYTHON_QUEUE_WAIT_BUDGET_S: String(config.queueBudgetS), PYTHON_COLLECTION_MARGIN_S: String(config.collectionMarginS),
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? "", AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? "", ...isolated.env,
    }, "job-worker started");
    try {
      await migrateUp(pool);
      const userId = uuidv7(), workbenchId = uuidv7();
      await pool.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, 'Job-worker kill')", [userId, `test:${userId}`]);
      await pool.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, 'JW kill', $2)", [workbenchId, userId]);
      await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [workbenchId, userId]);
      await ensureDevelopmentConfig(pool, workbenchId, userId);
      const chat = new Chat(pool, noQueue);
      const session = await chat.createSession(userId, workbenchId, undefined);
      const db = { pool, redis: s.redis } as unknown as TestServer; // the tool polls this database; Redis only accelerates it
      const files = new Files(pool, new Storage(pool, isolated.store, DEFAULT_STORAGE_POLICY));

      const doomed = jobWorker();
      await doomed.started;
      const run = await chat.sendMessage(userId, session.id!, "sleep", "py-jw-kill", []);
      const executing = executeRun(deps(db, pythonModel(() => ({ code: "import time\ntime.sleep(120)", timeout_s: 120, output_folder: "/jwkill" })), config), run.id!);
      const job = await waitFor(async () => (await jobOf(pool, run.id!)).find((j) => j.status === "running"), 60_000);
      await sandboxRunning(job.execution_id);
      await killed(doomed.child);

      const survivor = jobWorker();
      await survivor.started;
      const outcome = await executing;
      expect(outcome).toMatchObject({ status: "succeeded" }); // the tool returned an error result; the model answered
      const tool = await toolRow(pool, run.id!);
      expect([tool.status, tool.error_code]).toEqual(["failed", "worker_lost"]);
      const result = JSON.parse(tool.result_summary.text);
      expect(result).toMatchObject({ status: "failed", failure_code: "worker_lost", outputs: [] });
      expect((await jobOf(pool, run.id!))[0]).toMatchObject({ status: "failed", job_failure: "worker_lost", failure_code: "worker_lost" });
      const log = (await files.read(userId, result.log.file_id, result.log.version_id, workbenchId)).bytes.toString("utf8");
      expect(log).toContain("failure_code: worker_lost");
      await gone(job.execution_id); // the survivor cancelled and deleted it on the manager

      // The session continues: the next message's Python runs on the surviving job-worker.
      const next = await chat.sendMessage(userId, session.id!, "again", "py-jw-kill-next", []);
      const nextOutcome = await executeRun(deps(db, pythonModel(() => ({ code: "print('again')", timeout_s: 30, output_folder: "/jwkill-next" })), config), next.id!);
      expect(nextOutcome).toMatchObject({ status: "succeeded" });
      expect(JSON.parse((await toolRow(pool, next.id!)).result_summary.text)).toMatchObject({ status: "succeeded", stdout_tail: "again\n" });
      await historyIsWhole(pool, session.id!);
    } finally {
      for (const c of children) await killed(c);
      await pool.end();
      await isolated.cleanup();
      await dropDatabase(serverUrl, name).catch((e) => console.error(`drop ${name}:`, e));
    }
  }, 300_000);
});
