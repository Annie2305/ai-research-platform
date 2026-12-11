import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentModel } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import { executeRun } from "../src/agent-worker/runner.ts";
import { BUILTIN_HANDLER_IDS } from "../src/catalog/builtin-tools.ts";
import { Chat } from "../src/chat/chat.ts";
import { loadPythonConfig, PYTHON_DEFAULTS, toolTimeoutS } from "../src/python/config.ts";
import { finishPythonJob, PythonExecutions } from "../src/python/executions.ts";
import { contentRejection } from "../src/python/outputs.ts";
import { pythonTool, TOOL_GRACE_MS, waitForJob } from "../src/python/tool.ts";
import { ConfigError } from "../src/config.ts";
import { call, readSse, unique, waitFor, type TestServer } from "./helpers.ts";
import { type FakeScript, ac15, AC15_FILES, analysisModel, callTool, CSV, deps, driveWorker, FakeManager, noQueue, ownServer, PNG_1PX, pythonWorker, resultOf, toolResults, upload, workbench } from "./python-helpers.ts";
import { Files } from "../src/files/files.ts";
import { WorkbenchEvents } from "../src/events/workbench-events.ts";
import { resolveTool } from "../src/catalog/tool-registry.ts";
import { expireUnstartablePython, republishPython, Semaphore, workbenchSlotLock } from "../src/python/worker.ts";
import { inTransaction } from "../src/db/pool.ts";
import { normaliseOutputPath } from "../src/python/outputs.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { HttpSandboxClient, SandboxError } from "../src/python/sandbox-client.ts";
import { buildTar } from "../src/python/tar.ts";
import { publishExecution } from "../src/python/worker.ts";
import type { Redis } from "ioredis";

/**
 * Ticket 27 (AC-15, ADR-015, PR-8) against a fake Sandbox Manager (the control API's behaviour in memory): the real API,
 * agent runner with a scripted model, tool and job-worker pass. The same AC-15 flow runs against the real manager in
 * containers in `python-sandbox.test.ts`.
 */

let s: TestServer;
let chat: Chat;
let closeServer: () => Promise<void> = async () => {};
// Its own database: its job-worker passes take every due Python job there (handoff › API test isolation).
beforeAll(async () => {
  ({ s, close: closeServer } = await ownServer("python"));
  chat = new Chat(s.pool, noQueue);
});
afterAll(async () => { await closeServer(); });

const resultFor = async (runId: string) => {
  const row = (await s.pool.query("SELECT status, error_code, result_summary FROM tool_executions WHERE agent_run_id=$1 AND tool_id='run_python'", [runId])).rows[0];
  return { ...row, result: JSON.parse(row.result_summary.text) };
};

describe("run_python configuration (agent-tools.md timeouts)", () => {
  it("tool_timeout = queue budget + job timeout + collection margin, always longer than the job timeout", () => {
    expect(toolTimeoutS(PYTHON_DEFAULTS, 120)).toBe(300);
    for (const t of [1, 120, 600]) expect(toolTimeoutS({ queueBudgetS: 1, collectionMarginS: 1 }, t)).toBeGreaterThan(t);
    const c = loadPythonConfig({ PYTHON_DEFAULT_JOB_TIMEOUT_S: "30", PYTHON_MAX_JOB_TIMEOUT_S: "60", PYTHON_QUEUE_WAIT_BUDGET_S: "5", PYTHON_COLLECTION_MARGIN_S: "7", PYTHON_CANCEL_GRACE_S: "0", PYTHON_EXECUTION_ENABLED: "false" });
    expect(c).toMatchObject({ defaultTimeoutS: 30, maxTimeoutS: 60, queueBudgetS: 5, collectionMarginS: 7, cancelGraceS: 0, enabled: false });
    expect(() => loadPythonConfig({ PYTHON_QUEUE_WAIT_BUDGET_S: "0" })).toThrow(ConfigError);
    expect(() => loadPythonConfig({ PYTHON_DEFAULT_JOB_TIMEOUT_S: "700" })).toThrow(ConfigError);
  });

  it("registers run_python as the eighth builtin", () => {
    expect(BUILTIN_HANDLER_IDS).toContain("run_python");
  });

  it("checks output content: allowlist, magic bytes, UTF-8 (D-05)", () => {
    expect(contentRejection("a/summary.csv", Buffer.from("a,b\n"), 100)).toBeNull();
    expect(contentRejection("plot.png", PNG_1PX, 1000)).toBeNull();
    expect(contentRejection("x.exe", Buffer.from("MZ"), 100)).toBe("extension_not_allowed");
    expect(contentRejection("fake.png", Buffer.from("not a png"), 100)).toBe("signature_mismatch");
    expect(contentRejection("doc.pdf", Buffer.from("%PDF-1.4"), 100)).toBeNull();
    expect(contentRejection("bad.csv", Buffer.from([0xff, 0xfe, 0x00]), 100)).toBe("invalid_utf8");
    expect(contentRejection("big.txt", Buffer.alloc(101, 0x61), 100)).toBe("file_too_large");
    expect(contentRejection("execution-log.txt", Buffer.from("x"), 100)).toBe("reserved_name");
  });
});

describe("run_python end to end (AC-15, fake Sandbox Manager)", () => {
  it("reads a CSV, runs the analysis, commits outputs and log in one transaction, publishes them, records lineage and the code", async () => {
    const manager = new FakeManager();
    const { result } = await ac15(s, manager);
    // The bundle carried the code and the pinned input under its mount name.
    const sent = [...manager.created];
    expect(sent).toEqual([result.execution_id]);
    expect(manager.executions.size).toBe(0); // deleted on the manager after the commit
  });

  it("waits for completion while the job runs asynchronously, and is audited once as python.execute", async () => {
    const manager = new FakeManager(() => ({ files: { "a.csv": "x\n1\n" }, polls: 6 }));
    const w = await workbench(s);
    await upload(s, w, "/d/data.csv", CSV);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", "py-test", []);
    const stop = driveWorker(pythonWorker(s, manager), 100);
    try { expect(await executeRun(deps(s, analysisModel("/d/data.csv")), run.id!)).toMatchObject({ status: "succeeded" }); } finally { await stop(); }
    const { result, status } = await resultFor(run.id!);
    expect(status).toBe("succeeded");
    expect(result).toMatchObject({ status: "succeeded", exit_code: 0 });
    expect(result.duration_ms).toBeGreaterThan(0);
    const events = (await s.pool.query("SELECT action, outcome, actor_kind, resource_type, resource_id FROM audit_events WHERE details->>'agent_run_id' = $1", [run.id])).rows;
    expect(events).toEqual([{ action: "python.execute", outcome: "success", actor_kind: "agent_run", resource_type: "python_execution", resource_id: result.execution_id }]);
  });

  it("a non-zero exit fails with its valid outputs committed; invalid ones are rejected with a reason", async () => {
    const manager = new FakeManager(() => ({
      exitCode: 3, stderr: "Traceback: boom\n",
      files: { "ok.csv": "a\n1\n", "nested/ok.md": "# ok\n", "x.exe": "MZ", "fake.png": "not a png", "bad.txt": Buffer.from([0xff, 0xfe]), "execution-log.txt": "spoof" },
    }));
    const w = await workbench(s);
    await upload(s, w, "/d/data.csv", CSV);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", "py-test", []);
    const stop = driveWorker(pythonWorker(s, manager));
    try { await executeRun(deps(s, analysisModel("/d/data.csv", "raise SystemExit(3)", "/out")), run.id!); } finally { await stop(); }
    const { result, status } = await resultFor(run.id!);
    expect(status).toBe("succeeded"); // a non-zero exit is a result for the model, not a tool error
    expect(result).toMatchObject({ status: "failed", failure_code: "nonzero_exit", exit_code: 3 });
    expect(result.stderr_tail).toContain("Traceback: boom");
    expect(result.outputs.map((o: any) => o.path)).toEqual(["/out/nested/ok.md", "/out/ok.csv"]);
    expect(result.rejected_outputs).toEqual(expect.arrayContaining([
      { name: "x.exe", reason: "extension_not_allowed" }, { name: "fake.png", reason: "signature_mismatch" },
      { name: "bad.txt", reason: "invalid_utf8" }, { name: "execution-log.txt", reason: "reserved_name" },
    ]));
    const log = await (await fetch(`${s.base}/api/v1/files/${result.log.file_id}/versions/${result.log.version_id}/content`, { headers: { "x-dev-user": w.as } })).text();
    expect(log).toContain("failure_code: nonzero_exit");
    expect(log).toContain("Traceback: boom");
  });

  it("cancelling the run cancels the job: no outputs, the log with a cancelled marker; the tool returns cancelled", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 1_000_000 }));
    const w = await workbench(s);
    await upload(s, w, "/d/data.csv", CSV);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", "py-test", []);
    const stop = driveWorker(pythonWorker(s, manager));
    const cancelWhenRunning = (async () => {
      await waitFor(async () => (await s.pool.query("SELECT 1 FROM jobs WHERE agent_run_id=$1 AND status='running'", [run.id])).rowCount, 15_000);
      await chat.cancelRun(w.userId, run.id!);
    })();
    let outcome;
    try { outcome = await executeRun(deps(s, analysisModel("/d/data.csv", "while True: pass", "/cancelled")), run.id!); await cancelWhenRunning; } finally { await stop(); }
    expect(outcome).toMatchObject({ status: "cancelled" });
    const job = (await s.pool.query("SELECT j.id, j.status, j.cancel_status, x.id AS execution_id, x.failure_code, x.log_file_version_id FROM jobs j JOIN sandbox_executions x ON x.job_id=j.id WHERE j.agent_run_id=$1", [run.id])).rows[0];
    expect(job).toMatchObject({ status: "cancelled", cancel_status: "accepted", failure_code: "cancelled" });
    const versions = (await s.pool.query("SELECT f.name FROM file_versions v JOIN files f ON f.id=v.file_id WHERE v.created_by_ref=$1", [job.execution_id])).rows;
    expect(versions.map((v) => v.name)).toEqual(["execution-log.txt"]);
    const logFile = (await s.pool.query("SELECT file_id FROM file_versions WHERE id=$1", [job.log_file_version_id])).rows[0].file_id;
    const log = await (await fetch(`${s.base}/api/v1/files/${logFile}/versions/${job.log_file_version_id}/content`, { headers: { "x-dev-user": w.as } })).text();
    expect(log.split("\n")[0]).toMatch(/^CANCELLED/);
    const tool = (await s.pool.query("SELECT status, error_code FROM tool_executions WHERE agent_run_id=$1 AND tool_id='run_python'", [run.id])).rows[0];
    if (tool.status !== "interrupted") expect(tool.error_code).toBe("cancelled");
  });

  it("queues past the per-workbench cap in the job-worker (never sending early), and ends with queue_timeout past the budget", async () => {
    const manager = new FakeManager(() => ({ files: { "a.txt": "x" }, polls: 20 }));
    const w = await workbench(s);
    const input = await upload(s, w, "/d/data.csv", CSV);
    const executions = new PythonExecutions(s.pool);
    const make = () => executions.create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [{ version_id: input.id, as: "data.csv" }], timeoutS: 10 });
    const jobs = [await make(), await make(), await make()];
    const worker = pythonWorker(s, manager);
    await worker.runCycle();
    await worker.runCycle();
    const statuses = async () => (await s.pool.query("SELECT id, status FROM jobs WHERE id = ANY($1::uuid[]) ORDER BY created_at", [jobs.map((j) => j.job_id)])).rows.map((r) => r.status);
    expect(await statuses()).toEqual(["running", "running", "queued"]);
    expect(manager.created).toHaveLength(2);
    const stop = driveWorker(worker);
    try {
      await waitFor(async () => (await statuses()).every((st) => st === "succeeded") || undefined, 15_000);
    } finally { await stop(); }
    expect(manager.maxConcurrent.get(w.id)).toBe(2);

    // A job still queued past the budget ends with queue_timeout (cancelled, nothing committed).
    const late = await make();
    await s.pool.query("UPDATE jobs SET created_at = now() - interval '1 hour' WHERE id = $1", [late.job_id]);
    manager.refuseNext = 100;
    await pythonWorker(s, manager).runCycle();
    expect((await s.pool.query("SELECT j.status, x.failure_code FROM jobs j JOIN sandbox_executions x ON x.job_id=j.id WHERE j.id=$1", [late.job_id])).rows[0]).toEqual({ status: "cancelled", failure_code: "queue_timeout" });
  });

  it("a 429 from the manager leaves the job queued and it starts later", async () => {
    const manager = new FakeManager(() => ({ files: { "a.txt": "x" } }));
    manager.refuseNext = 2;
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [], timeoutS: 5 });
    const worker = pythonWorker(s, manager);
    await worker.runCycle();
    expect((await s.pool.query("SELECT status, submitted_attempt FROM jobs WHERE id=$1", [exec.job_id])).rows[0]).toEqual({ status: "queued", submitted_attempt: null });
    const stop = driveWorker(worker);
    try { await waitFor(async () => (await s.pool.query("SELECT 1 FROM jobs WHERE id=$1 AND status='succeeded'", [exec.job_id])).rowCount, 10_000); } finally { await stop(); }
  });

  it("an execution the manager lost is sandbox_lost (terminal, never retried)", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1000 }));
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [], timeoutS: 5 });
    const worker = pythonWorker(s, manager);
    await worker.runCycle();
    manager.restart();
    await s.pool.query("UPDATE jobs SET polled_at = NULL WHERE id=$1", [exec.job_id]);
    await worker.runCycle();
    expect((await s.pool.query("SELECT j.status, j.failure_code, x.failure_code AS code FROM jobs j JOIN sandbox_executions x ON x.job_id=j.id WHERE j.id=$1", [exec.job_id])).rows[0]).toEqual({ status: "failed", failure_code: "sandbox_lost", code: "sandbox_lost" });
    expect(manager.created).toHaveLength(1);
  });

  it("a timeout or OOM is an error result with its code; nothing but the log is committed", async () => {
    for (const failure of ["timeout", "oom"] as const) {
      const manager = new FakeManager(() => ({ failure, files: AC15_FILES }));
      const w = await workbench(s);
      await upload(s, w, "/d/data.csv", CSV);
      const session = await chat.createSession(w.userId, w.id, undefined);
      const run = await chat.sendMessage(w.userId, session.id!, "go", "py-test", []);
      const stop = driveWorker(pythonWorker(s, manager));
      try { await executeRun(deps(s, analysisModel("/d/data.csv", "x", `/${failure}`)), run.id!); } finally { await stop(); }
      const { status, error_code, result } = await resultFor(run.id!);
      expect([status, error_code]).toEqual(["failed", failure]);
      expect(result).toMatchObject({ status: "failed", failure_code: failure, outputs: [] });
    }
  });

  it("an input whose grant was revoked before the job started fails with access_revoked", async () => {
    const owner = await workbench(s, "owner");
    const shared = await upload(s, owner, "/shared/data.csv", CSV);
    const w = await workbench(s);
    const grant = await call(s.base, "POST", "/api/v1/resource-grants", { as: owner.as, body: { resource_type: "file", resource_id: shared.file_id, grantee_type: "workbench", grantee_id: w.id, permission: "read" } });
    expect(grant.status).toBe(201);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [{ version_id: shared.id, as: "data.csv" }], timeoutS: 5 });
    expect((await call(s.base, "DELETE", `/api/v1/resource-grants/${grant.json.id}`, { as: owner.as })).status).toBe(204);
    const manager = new FakeManager();
    await pythonWorker(s, manager).runCycle();
    expect((await s.pool.query("SELECT j.status, x.failure_code FROM jobs j JOIN sandbox_executions x ON x.job_id=j.id WHERE j.id=$1", [exec.job_id])).rows[0]).toEqual({ status: "failed", failure_code: "access_revoked" });
    expect(manager.created).toEqual([]);
    // Without a grant at the call, the input is not found.
    await expect(new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [{ version_id: shared.id, as: "data.csv" }], timeoutS: 5 })).rejects.toMatchObject({ status: 404 });
  });

  it("validates calls before recording anything: timeout, names, shared output folder, size, disabled", async () => {
    const w = await workbench(s);
    const input = await upload(s, w, "/d/data.csv", CSV);
    const session = await chat.createSession(w.userId, w.id, undefined);
    // null: refused by Pi's own schema validation before the tool runs (its row, if any, records no tool code).
    const attempts: [Record<string, unknown>, string | null][] = [
      [{ code: "x", timeout_s: 601 }, "validation_failed"],
      [{ code: "x", output_folder: "/" }, "validation_failed"],
      [{ code: "x", inputs: [{ version_id: input.id, as: "a" }, { version_id: input.id, as: "a" }] }, "validation_failed"],
      [{ code: "x", inputs: [{ version_id: input.id, as: "../a" }] }, null],
      [{ code: "x", unknown: 1 }, null],
      [{ code: "x".repeat(70_000) }, null],
    ];
    for (const [args, code] of attempts) {
      const run = await chat.sendMessage(w.userId, (await chat.createSession(w.userId, w.id, undefined)).id!, "go", "py-test", []);
      const model = agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => toolResults(r).length ? { content: [{ type: "text", text: "ok" }] } : callTool("run_python", args)));
      await executeRun(deps(s, model), run.id!);
      // Arguments that break the input schema are refused by Pi before the tool runs (no tool execution row); the
      // tool's own checks answer with their code. Either way the model gets an error result.
      const row = (await s.pool.query("SELECT error_code FROM tool_executions WHERE agent_run_id=$1", [run.id])).rows[0];
      if (code) expect(row?.error_code, JSON.stringify(args).slice(0, 80)).toBe(code);
      const results = (await s.pool.query("SELECT message FROM session_transcript_entries WHERE run_id=$1 AND entry_kind='tool_result'", [run.id])).rows;
      expect(results.map((r) => r.message.isError)).toEqual([true]);
    }
    const disabled = await chat.sendMessage(w.userId, session.id!, "go", "py-test", []);
    const model = agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => toolResults(r).length ? { content: [{ type: "text", text: resultOf(r, "run_python").code }] } : callTool("run_python", { code: "x" })));
    await executeRun(deps(s, model, { ...PYTHON_DEFAULTS, enabled: false }), disabled.id!);
    expect((await s.pool.query("SELECT error_code FROM tool_executions WHERE agent_run_id=$1", [disabled.id])).rows[0].error_code).toBe("tool_disabled");
    expect((await s.pool.query("SELECT count(*)::int AS n FROM sandbox_executions WHERE workbench_id=$1", [w.id])).rows[0].n).toBe(0);
  });

  it("a member can read the code through getPythonExecution, viewers too; cancelJob is owner/editor; listJobs shows the job", async () => {
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print('secret sauce')", inputs: [], timeoutS: 5 });
    const viewer = unique("viewer");
    const viewerId = (await call(s.base, "GET", "/api/v1/me", { as: viewer })).json.id;
    await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3)", [w.id, viewerId, w.userId]);
    const asViewer = await call(s.base, "GET", `/api/v1/python-executions/${exec.id}`, { as: viewer });
    expect(asViewer.status).toBe(200);
    expect(asViewer.json).toMatchObject({ code_text: "print('secret sauce')", status: "queued", agent_run_id: null });
    expect((await call(s.base, "GET", `/api/v1/python-executions/not-an-id`, { as: w.as })).status).toBe(404);
    expect((await call(s.base, "POST", `/api/v1/jobs/${exec.job_id}/cancel`, { as: viewer })).status).toBe(403);
    const listed = (await call(s.base, "GET", `/api/v1/workbenches/${w.id}/jobs?type=python_execution`, { as: w.as })).json;
    expect(listed.map((j: any) => j.python_execution_id)).toEqual([exec.id]);
    // Never sent to the manager: cancelled at once.
    const cancelled = await call(s.base, "POST", `/api/v1/jobs/${exec.job_id}/cancel`, { as: w.as });
    expect(cancelled.status).toBe(202);
    expect(cancelled.json).toMatchObject({ status: "cancelled", type: "python_execution", cancel_status: "accepted" });
    expect((await call(s.base, "POST", `/api/v1/jobs/${exec.job_id}/cancel`, { as: w.as })).status).toBe(409);
  });

  it("cancelAgentRun asks the run's Python jobs to stop (ADR-022)", async () => {
    const w = await workbench(s);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", "py-test", []);
    await s.pool.query("UPDATE agent_runs SET status='running', started_at=now() WHERE id=$1", [run.id]);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [], timeoutS: 5 }, { agentRunId: run.id!, toolCallId: "call-x" });
    // The same tool call again finds the same execution (idempotency key = tool call).
    expect((await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "print(1)", inputs: [], timeoutS: 5 }, { agentRunId: run.id!, toolCallId: "call-x" })).id).toBe(exec.id);
    expect((await call(s.base, "POST", `/api/v1/agent-runs/${run.id}/cancel`, { as: w.as })).status).toBe(202);
    expect((await s.pool.query("SELECT cancel_requested_at IS NOT NULL AS asked FROM jobs WHERE id=$1", [exec.job_id])).rows[0].asked).toBe(true);
    await pythonWorker(s, new FakeManager()).runCycle();
    expect((await s.pool.query("SELECT status FROM jobs WHERE id=$1", [exec.job_id])).rows[0].status).toBe("cancelled");
    expect(await waitForJob({ executions: new PythonExecutions(s.pool), pollMs: 10 }, exec.job_id, 1000)).toBe("terminal");
  });

});

/** A queued execution in a fresh workbench, and helpers to read its outcome. */
async function queued(code = "print(1)", inputs: { version_id: string; as: string }[] = [], w?: Awaited<ReturnType<typeof workbench>>) {
  const bench = w ?? await workbench(s);
  const exec = await new PythonExecutions(s.pool).create(bench.userId, { workbenchId: bench.id, code, inputs, outputFolder: `/${unique("out")}`, timeoutS: 5 });
  return { w: bench, exec };
}
const outcome = async (jobId: string) => (await s.pool.query("SELECT j.status, x.failure_code, x.id AS execution_id, x.log_file_version_id, x.rejected_outputs FROM jobs j JOIN sandbox_executions x ON x.job_id=j.id WHERE j.id=$1", [jobId])).rows[0];
const committedNames = async (executionId: string) => (await s.pool.query("SELECT rtrim(folder_path(f.folder_id), '/') || '/' || f.name AS path FROM file_versions v JOIN files f ON f.id=v.file_id WHERE v.created_by_kind='sandbox_execution' AND v.created_by_ref=$1 ORDER BY 1", [executionId])).rows.map((r) => r.path.split("/").slice(2).join("/"));
async function runToEnd(manager: FakeManager, jobId: string) {
  const worker = pythonWorker(s, manager);
  await waitFor(async () => {
    await worker.runCycle();
    return ["succeeded", "failed", "cancelled"].includes((await outcome(jobId)).status);
  }, 10_000);
  return outcome(jobId);
}

describe("review round 1 (ticket 27)", () => {
  it("never sends the code twice: a manager that forgets a sent execution makes it sandbox_lost, with only a log", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES }));
    manager.forgetNextCreate = true;
    const { exec } = await queued();
    const done = await runToEnd(manager, exec.job_id);
    expect(done).toMatchObject({ status: "failed", failure_code: "sandbox_lost" });
    expect(manager.posts).toBe(1);
    expect(await committedNames(exec.id)).toEqual(["execution-log.txt"]);
  });

  it("a lost POST answer is never resent: the next status read decides (sandbox_lost)", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES }));
    manager.loseNextCreate = true;
    const { exec } = await queued();
    const done = await runToEnd(manager, exec.job_id);
    expect(done).toMatchObject({ status: "failed", failure_code: "sandbox_lost" });
    expect(manager.posts).toBe(1);
  });

  it("a cancel that arrives while the finished outputs are collected commits only the CANCELLED log", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES }));
    const { w, exec } = await queued();
    manager.onOutputs = async () => { await s.pool.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = $1", [exec.job_id]); };
    const done = await runToEnd(manager, exec.job_id);
    expect(done).toMatchObject({ status: "cancelled", failure_code: "cancelled" });
    expect(await committedNames(exec.id)).toEqual(["execution-log.txt"]);
    const logFile = (await s.pool.query("SELECT file_id FROM file_versions WHERE id=$1", [done.log_file_version_id])).rows[0].file_id;
    const log = await (await fetch(`${s.base}/api/v1/files/${logFile}/versions/${done.log_file_version_id}/content`, { headers: { "x-dev-user": w.as } })).text();
    expect(log.split("\n")[0]).toMatch(/^CANCELLED/);
  });

  it("a cancel that lands inside the output transaction (after the pre-commit check) still wins", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES }));
    const { exec } = await queued();
    const files = new Files(s.pool);
    let once = true;
    // The cancel commits right before the output transaction takes the job's row lock.
    const racing = new Proxy(files, { get(f, k) {
      if (k !== "writeMany") return Reflect.get(f, k, f);
      return async (...args: Parameters<Files["writeMany"]>) => {
        if (once) { once = false; await s.pool.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = $1", [exec.job_id]); }
        return f.writeMany(...args);
      };
    } });
    const worker = pythonWorker(s, manager, { files: racing });
    await waitFor(async () => { await worker.runCycle(); return (await outcome(exec.job_id)).status !== "queued" && (await outcome(exec.job_id)).status !== "running"; }, 10_000);
    expect(await outcome(exec.job_id)).toMatchObject({ status: "cancelled", failure_code: "cancelled" });
    expect(await committedNames(exec.id)).toEqual(["execution-log.txt"]);
  });

  it("a cancel or an expired budget found under the pre-POST lock (after staging) sends nothing", async () => {
    const w = await workbench(s);
    const input = await upload(s, w, "/d/data.csv", CSV);
    const { exec } = await queued("print(1)", [{ version_id: input.id, as: "data.csv" }], w);
    const files = new Files(s.pool);
    const staging = new Proxy(files, { get(f, k) {
      if (k !== "read") return Reflect.get(f, k, f);
      return async (...args: Parameters<Files["read"]>) => {
        await s.pool.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = $1", [exec.job_id]);
        return f.read(...args);
      };
    } });
    const manager = new FakeManager();
    await pythonWorker(s, manager, { files: staging }).runCycle();
    expect(await outcome(exec.job_id)).toMatchObject({ status: "cancelled", failure_code: "cancelled" });
    expect(manager.posts).toBe(0);
  });

  it("without a Sandbox Manager, queued jobs end: cancelled ones at once, the rest with queue_timeout after the budget", async () => {
    const { exec: waiting } = await queued();
    const { exec: cancelled } = await queued();
    await s.pool.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = $1", [cancelled.job_id]);
    const deps = { pool: s.pool, config: { queueBudgetS: 3600 } };
    await expireUnstartablePython(deps);
    expect(await outcome(cancelled.job_id)).toMatchObject({ status: "cancelled", failure_code: "cancelled" });
    expect((await outcome(waiting.job_id)).status).toBe("queued");
    await s.pool.query("UPDATE jobs SET created_at = now() - interval '2 hours' WHERE id = $1", [waiting.job_id]);
    await expireUnstartablePython(deps);
    expect(await outcome(waiting.job_id)).toMatchObject({ status: "cancelled", failure_code: "queue_timeout" });
  });

  it("normalises output paths: bad, duplicate, reserved and conflicting paths are rejected one by one; valid siblings commit", async () => {
    const w = await workbench(s);
    const folder = `/${unique("paths")}`;
    await upload(s, w, `${folder}/clash.csv`, "x\n");
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], outputFolder: folder, timeoutS: 5 });
    const manager = new FakeManager(() => ({ files: {
      "good.csv": "a\n1\n", "sub/also.md": "# ok\n", "../escape.csv": "x", "/abs.csv": "x", "a//b.csv": "x", "./dot.csv": "x",
      "execution-log.txt/part.csv": "x", "clash.csv/inner.csv": "x",
    } }));
    const done = await runToEnd(manager, exec.job_id);
    expect(done.status).toBe("succeeded");
    expect(await committedNames(exec.id)).toEqual(["execution-log.txt", "good.csv", "sub/also.md"]);
    expect(done.rejected_outputs).toEqual(expect.arrayContaining([
      { name: "../escape.csv", reason: "invalid_path" }, { name: "/abs.csv", reason: "invalid_path" }, { name: "a//b.csv", reason: "invalid_path" },
      { name: "./dot.csv", reason: "invalid_path" }, { name: "execution-log.txt/part.csv", reason: "reserved_name" }, { name: "clash.csv/inner.csv", reason: "path_conflict" },
    ]));
    expect(normaliseOutputPath("a/b/c/d/e.csv")).toEqual({ reason: "invalid_path" });
    expect(normaliseOutputPath("a/b.csv")).toEqual({ path: "a/b.csv" });
  });

  it("an output missing from the archive fails the collection (sandbox_lost) and commits nothing partial", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES }));
    manager.dropFromArchive = ["report.md"];
    const { exec } = await queued();
    const done = await runToEnd(manager, exec.job_id);
    expect(done).toMatchObject({ status: "failed", failure_code: "sandbox_lost" });
    expect(await committedNames(exec.id)).toEqual(["execution-log.txt"]);
  });

  it("two job-workers never exceed the per-workbench cap (count and reserve under one lock)", async () => {
    const manager = new FakeManager(() => ({ files: {}, polls: 1000 }));
    const w = await workbench(s);
    const jobs = [];
    for (let i = 0; i < 5; i++) jobs.push((await queued("print(1)", [], w)).exec);
    const a = pythonWorker(s, manager), b = pythonWorker(s, manager);
    for (let i = 0; i < 3; i++) await Promise.all([a.runCycle(), b.runCycle()]);
    expect(manager.posts).toBe(2);
    expect(manager.maxConcurrent.get(w.id)).toBe(2);
    // The lock itself: a second holder waits until the first commits.
    let second = false;
    await inTransaction(s.pool, async (tx) => {
      await workbenchSlotLock(tx, w.id);
      const other = inTransaction(s.pool, async (tx2) => { await workbenchSlotLock(tx2, w.id); second = true; });
      await new Promise((r) => setTimeout(r, 200));
      expect(second).toBe(false);
      void other;
    });
    await waitFor(async () => second, 2000);
    await s.pool.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = ANY($1::uuid[])", [jobs.map((j) => j.job_id)]);
    await Promise.all([a.drain(), b.drain()]); // hand their sent jobs over, so a later pass cancels them (ticket 28: sent jobs stay leased)
  });

  it("publishes the queued event from the tool path, and republishes a terminal execution whose events were lost", async () => {
    const w = await workbench(s);
    const events = readSse(`${s.base}/api/v1/workbenches/${w.id}/events`, { as: w.as, timeoutMs: 10_000, stop: (evs) => evs.some((e) => (e.event.data as any)?.status === "succeeded") });
    await new Promise((r) => setTimeout(r, 200));
    const exec = await new PythonExecutions(s.pool, { events: new WorkbenchEvents(s.redis) }).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], timeoutS: 5 });
    // The commit's publish fails (Redis down): nothing is marked published.
    const broken = { publish: async () => { throw new Error("redis down"); } } as unknown as WorkbenchEvents;
    await runToEndWith(pythonWorker(s, new FakeManager(() => ({ files: { "a.csv": "x\n" } })), { events: broken, republishAfterMs: 3_600_000 }), exec.job_id);
    expect((await s.pool.query("SELECT events_published_at FROM sandbox_executions WHERE id=$1", [exec.id])).rows[0].events_published_at).toBeNull();
    expect(await republishPython({ pool: s.pool, events: new WorkbenchEvents(s.redis) }, 0)).toBeGreaterThanOrEqual(1);
    expect((await s.pool.query("SELECT events_published_at FROM sandbox_executions WHERE id=$1", [exec.id])).rows[0].events_published_at).not.toBeNull();
    const seen = (await events).events.map((e) => e.event);
    expect(seen.some((e) => e.type === "job_status_changed" && (e.data as any).status === "queued" && (e.data as any).python_execution_id === exec.id)).toBe(true);
    expect(seen.filter((e) => e.type === "file_version_created").map((e) => (e.data as any).path.split("/").pop()).sort()).toEqual(["a.csv", "execution-log.txt"]);
  });

  it("a run_python call naming another workbench's version without a grant is audited as denied", async () => {
    const owner = await workbench(s, "owner");
    const foreign = await upload(s, owner, "/x/data.csv", CSV);
    const w = await workbench(s);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", unique("req"), []);
    await s.pool.query("UPDATE agent_runs SET status='running', started_at=now() WHERE id=$1", [run.id]);
    const tool = await resolveTool(s.pool, { tool_id: "run_python", version: "1.0.0" }, { userId: w.userId, workbenchId: w.id, runId: run.id! });
    const toolCallId = unique("call");
    const result = await tool.execute({ code: "x", inputs: [{ version_id: foreign.id, as: "data.csv" }] }, { toolCallId, signal: undefined });
    expect(result).toMatchObject({ isError: true, details: { code: "not_found" } });
    const events = (await s.pool.query("SELECT action, outcome, details FROM audit_events WHERE details->>'tool_call_id' = $1", [toolCallId])).rows;
    expect(events).toMatchObject([{ action: "python.execute", outcome: "denied", details: { code: "not_found" } }]);
  });

  it("lineage scopes inputs to the viewer workbench: a grant to another workbench doesn't reveal a revoked input", async () => {
    const owner = await workbench(s, "owner");
    const shared = await upload(s, owner, "/x/data.csv", CSV);
    const b = await workbench(s, "b");
    // The same user is a member of C too, and C keeps its grant.
    const c = (await call(s.base, "POST", "/api/v1/workbenches", { as: b.as, body: { name: unique("c") } })).json.id as string;
    const grant = (to: string) => call(s.base, "POST", "/api/v1/resource-grants", { as: owner.as, body: { resource_type: "file", resource_id: shared.file_id, grantee_type: "workbench", grantee_id: to, permission: "read" } });
    const toB = await grant(b.id);
    expect((await grant(c)).status).toBe(201);
    const exec = await new PythonExecutions(s.pool).create(b.userId, { workbenchId: b.id, code: "x", inputs: [{ version_id: shared.id, as: "data.csv" }], outputFolder: "/scoped", timeoutS: 5 });
    await runToEnd(new FakeManager(() => ({ files: { "out.csv": "x\n" } })), exec.job_id);
    const out = (await s.pool.query("SELECT v.id FROM file_versions v JOIN files f ON f.id=v.file_id WHERE v.created_by_ref=$1 AND f.name='out.csv'", [exec.id])).rows[0].id;
    const before = (await call(s.base, "GET", `/api/v1/lineage/files/${out}`, { as: b.as })).json;
    expect(before.nodes.find((n: any) => n.key === `file_version:${shared.id}`)).toBeTruthy();
    expect((await call(s.base, "DELETE", `/api/v1/resource-grants/${toB.json.id}`, { as: owner.as })).status).toBe(204);
    const after = (await call(s.base, "GET", `/api/v1/lineage/files/${out}`, { as: b.as })).json;
    expect(JSON.stringify(after)).not.toContain(shared.id);
    const node = after.nodes.find((n: any) => n.key === `sandbox_execution:${exec.id}`);
    expect(node.attributes.inputs).toEqual([{ name: "data.csv", version_id: expect.stringMatching(/^rdx_/), sha256: null }]);
    expect(after.nodes.filter((n: any) => n.entity_type === "file_version" && n.node === "redacted")).toHaveLength(1);
    // Viewed from C (which still has its grant), the input is visible.
    const fromC = (await call(s.base, "GET", `/api/v1/lineage/files/${out}?workbench_id=${c}`, { as: b.as })).json;
    expect(fromC.nodes.find((n: any) => n.key === `file_version:${shared.id}`)).toBeTruthy();
  });
});

async function runToEndWith(worker: ReturnType<typeof pythonWorker>, jobId: string) {
  await waitFor(async () => {
    await worker.runCycle();
    return ["succeeded", "failed", "cancelled"].includes((await outcome(jobId)).status);
  }, 10_000);
}

describe("review round 2 (ticket 27)", () => {
  it("PYTHON_EXECUTION_ENABLED=false in the job-worker: an unsent job is never sent; it ends cancelled with a log", async () => {
    const { w, exec } = await queued();
    const manager = new FakeManager();
    await pythonWorker(s, manager, { config: { ...PYTHON_DEFAULTS, enabled: false } }).runCycle();
    expect(manager.posts).toBe(0);
    const done = await outcome(exec.job_id);
    expect(done).toMatchObject({ status: "cancelled", failure_code: "cancelled" });
    expect(await committedNames(exec.id)).toEqual(["execution-log.txt"]);
    const logFile = (await s.pool.query("SELECT file_id FROM file_versions WHERE id=$1", [done.log_file_version_id])).rows[0].file_id;
    expect(await (await fetch(`${s.base}/api/v1/files/${logFile}/versions/${done.log_file_version_id}/content`, { headers: { "x-dev-user": w.as } })).text()).toContain("PYTHON_EXECUTION_ENABLED=false");
  });

  it("a sent job whose answer was lost is never ended with queue_timeout, even past the budget: it is sandbox_lost", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES }));
    manager.loseNextCreate = true;
    manager.unreachable = true;
    const { exec } = await queued();
    const worker = pythonWorker(s, manager, { maxTransientFailures: 3, backoffBaseMs: 10, backoffMaxMs: 20 });
    await worker.runCycle(); // POST sent, answer lost
    await s.pool.query("UPDATE jobs SET created_at = now() - interval '2 hours', polled_at = NULL WHERE id = $1", [exec.job_id]);
    await waitFor(async () => {
      await s.pool.query("UPDATE jobs SET next_attempt_at = NULL, polled_at = NULL WHERE id = $1", [exec.job_id]);
      await worker.runCycle();
      return (await outcome(exec.job_id)).status !== "queued";
    }, 10_000);
    expect(await outcome(exec.job_id)).toMatchObject({ status: "failed", failure_code: "sandbox_lost" });
    expect(manager.posts).toBe(1);
  });

  it("worst-case timeline: started at the end of the queue budget, full runtime, slow collection within the margin → collected", async () => {
    const config = { ...PYTHON_DEFAULTS, queueBudgetS: 2, collectionMarginS: 3 };
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 4 }));
    manager.outputsDelayMs = 1500;
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], outputFolder: `/${unique("late")}`, timeoutS: 1 });
    await s.pool.query("UPDATE jobs SET created_at = now() - interval '1800 milliseconds' WHERE id = $1", [exec.job_id]); // just inside the budget
    const worker = pythonWorker(s, manager, { config });
    await waitFor(async () => { await worker.runCycle(); return ["succeeded", "failed", "cancelled"].includes((await outcome(exec.job_id)).status); }, 15_000);
    expect(await outcome(exec.job_id)).toMatchObject({ status: "succeeded", failure_code: null });
    expect(await committedNames(exec.id)).toEqual(["execution-log.txt", "plot.png", "report.md", "summary.csv"]);
    // The read was bounded by what remained of the one margin (deadline = created + budget + timeout + margin).
    expect(manager.outputsTimeouts[0]).toBeGreaterThan(1500);
    expect(manager.outputsTimeouts[0]).toBeLessThanOrEqual((2 + 1 + 3) * 1000);
  });

  it("an inaccessible version and a nonexistent one give the caller the same result; only the audit tells them apart", async () => {
    const owner = await workbench(s, "owner");
    const foreign = await upload(s, owner, "/x/data.csv", CSV);
    const w = await workbench(s);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "go", unique("req"), []);
    await s.pool.query("UPDATE agent_runs SET status='running', started_at=now() WHERE id=$1", [run.id]);
    const tool = await resolveTool(s.pool, { tool_id: "run_python", version: "1.0.0" }, { userId: w.userId, workbenchId: w.id, runId: run.id! });
    const missing = "01900000-0000-7000-8000-00000000abcd";
    const [a, b] = [unique("call"), unique("call")];
    const denied = await tool.execute({ code: "x", inputs: [{ version_id: foreign.id, as: "data.csv" }] }, { toolCallId: a, signal: undefined });
    const absent = await tool.execute({ code: "x", inputs: [{ version_id: missing, as: "data.csv" }] }, { toolCallId: b, signal: undefined });
    expect(denied).toEqual(absent);
    expect(denied.details).toEqual({ code: "not_found" });
    const outcomes = async (id: string) => (await s.pool.query("SELECT outcome FROM audit_events WHERE details->>'tool_call_id' = $1", [id])).rows.map((r) => r.outcome);
    expect([await outcomes(a), await outcomes(b)]).toEqual([["denied"], ["failed"]]);
  });

  it("refuses up front an output folder that can't take the log, or runs through a file; and mount names . and ..", async () => {
    const w = await workbench(s);
    await upload(s, w, "/blocked/execution-log.txt/x.csv", "x\n");
    await upload(s, w, "/afile.csv", "x\n");
    const executions = new PythonExecutions(s.pool);
    const make = (outputFolder: string, as = "data.csv") => executions.create(w.userId, { workbenchId: w.id, code: "x", inputs: as === "data.csv" ? [] : [{ version_id: "01900000-0000-7000-8000-00000000abcd", as }], outputFolder, timeoutS: 5 });
    await expect(make("/blocked")).rejects.toMatchObject({ status: 422, code: "validation_failed", details: { field: "output_folder" } });
    await expect(make("/afile.csv/out")).rejects.toMatchObject({ status: 422, code: "validation_failed" });
    const longest = `${`/${"a".repeat(200)}`.repeat(20)}/${"c".repeat(64)}`; // 4085 characters: valid, but its log path isn't
    expect(longest.length).toBe(4085);
    await expect(make(longest)).rejects.toMatchObject({ status: 422, code: "validation_failed", details: { field: "output_folder" } });
    for (const as of [".", ".."]) await expect(make("/fine", as)).rejects.toMatchObject({ status: 422, code: "validation_failed", details: { field: "inputs" } });
    expect((await s.pool.query("SELECT count(*)::int AS n FROM sandbox_executions WHERE workbench_id=$1", [w.id])).rows[0].n).toBe(0);
  });

  it("a result archive without stderr.log (or stdout.log) is incomplete through the real tar reader; never retried as transient", async () => {
    const manifest = { execution_id: "x", state: "exited", exit_code: 0, kill_reason: null, failure_code: null, outputs_collected: true, outputs: [], rejected_outputs: [], stdout_bytes: 0, stderr_bytes: 0, environment: {} };
    let archive = buildTar([{ name: "manifest.json", data: JSON.stringify(manifest) }, { name: "stdout.log", data: "out" }]);
    const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/x-tar" }); res.end(archive); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const client = new HttpSandboxClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
      const id = "01900000-0000-7000-8000-000000000001";
      await expect(client.outputs(id, 1024)).rejects.toMatchObject({ code: "archive_incomplete", retryable: false });
      archive = buildTar([{ name: "manifest.json", data: JSON.stringify(manifest) }, { name: "stderr.log", data: "" }]);
      await expect(client.outputs(id, 1024)).rejects.toBeInstanceOf(SandboxError);
      archive = buildTar([{ name: "manifest.json", data: JSON.stringify(manifest) }, { name: "stdout.log", data: "o" }, { name: "stderr.log", data: "e" }]);
      expect((await client.outputs(id, 1024)).stderr.toString()).toBe("e");
    } finally { server.close(); }
  });

  it("the real client accepts a fractional timeout (ticket 50: timeouts derived from performance.now() aren't integers)", async () => {
    const manifest = { execution_id: "x", state: "exited", exit_code: 0, kill_reason: null, failure_code: null, outputs_collected: true, outputs: [], rejected_outputs: [], stdout_bytes: 0, stderr_bytes: 0, environment: {} };
    const archive = buildTar([{ name: "manifest.json", data: JSON.stringify(manifest) }, { name: "stdout.log", data: "o" }, { name: "stderr.log", data: "e" }]);
    const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/x-tar" }); res.end(archive); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // AbortSignal.timeout throws ERR_OUT_OF_RANGE on 59999.68; the client rounds every timeout up to an integer.
      const client = new HttpSandboxClient({ baseUrl: base, token: "t", timeoutMs: 2_500.5 });
      expect((await client.outputs("01900000-0000-7000-8000-000000000001", 1024, 59_999.68)).stdout.toString()).toBe("o");
      expect((await client.outputs("01900000-0000-7000-8000-000000000001", 1024, 1_500.4)).stderr.toString()).toBe("e");
    } finally { server.close(); }
  });

  it("a publish that returns no stream entry isn't marked published (worker and the API's queued-cancel path)", async () => {
    const { w, exec } = await queued();
    const nothing = { publish: async () => null } as unknown as WorkbenchEvents;
    // One worker throughout: since ticket 28 a sent job stays with the job-worker that sent it.
    const worker = pythonWorker(s, new FakeManager(() => ({ files: { "a.csv": "x\n" } })), { events: nothing, republishAfterMs: 3_600_000 });
    await worker.runCycle();
    await runToEndWith(worker, exec.job_id);
    await publishExecution({ pool: s.pool, events: nothing }, { job_id: exec.job_id, execution_id: exec.id, workbench_id: w.id, status: "succeeded", failure_code: null });
    expect((await s.pool.query("SELECT events_published_at FROM sandbox_executions WHERE id=$1", [exec.id])).rows[0].events_published_at).toBeNull();
    const { exec: other } = await queued("print(1)", [], w);
    await new PythonExecutions(s.pool, { events: nothing }).cancelJob(w.userId, other.job_id);
    expect((await s.pool.query("SELECT events_published_at FROM sandbox_executions WHERE id=$1", [other.id])).rows[0].events_published_at).toBeNull();
    await new PythonExecutions(s.pool, { events: new WorkbenchEvents(s.redis) }).cancelJob(w.userId, (await queued("print(1)", [], w)).exec.job_id);
  });

  it("the no-manager expiry never ends a job a job-worker has claimed or sent", async () => {
    const { exec: claimed } = await queued();
    const { exec: sent } = await queued();
    await s.pool.query("UPDATE jobs SET created_at = now() - interval '2 hours' WHERE id = ANY($1::uuid[])", [[claimed.job_id, sent.job_id]]);
    await s.pool.query("UPDATE jobs SET lease_until = now() + interval '1 minute', lease_owner = gen_random_uuid() WHERE id = $1", [claimed.job_id]);
    await s.pool.query("UPDATE jobs SET attempt = 1, submitted_attempt = 1 WHERE id = $1", [sent.job_id]);
    // Even when the candidate list was read before the claim, the UPDATE itself rechecks.
    expect(await inTransaction(s.pool, (tx) => finishPythonJob(tx, claimed.job_id, "cancelled", { failureCode: "queue_timeout" }, { onlyUnsent: true }))).toBe(false);
    await expireUnstartablePython({ pool: s.pool, config: { queueBudgetS: 60 } });
    expect((await outcome(claimed.job_id)).status).toBe("queued");
    expect((await outcome(sent.job_id)).status).toBe("queued");
    await s.pool.query("UPDATE jobs SET lease_until = NULL, lease_owner = NULL, cancel_requested_at = now() WHERE id = ANY($1::uuid[])", [[claimed.job_id, sent.job_id]]);
  });

  it("waitForJob polls the database at once even when Redis never completes connect/subscribe", async () => {
    const { exec } = await queued();
    await inTransaction(s.pool, (tx) => finishPythonJob(tx, exec.job_id, "cancelled", { failureCode: "cancelled" }));
    const stalled = { duplicate: () => ({ on: () => undefined, connect: () => new Promise(() => undefined), subscribe: () => new Promise(() => undefined), disconnect: () => undefined }) } as unknown as Redis;
    const started = Date.now();
    expect(await waitForJob({ executions: new PythonExecutions(s.pool), redis: stalled, pollMs: 50 }, exec.job_id, 5_000)).toBe("terminal");
    expect(Date.now() - started).toBeLessThan(1000);
    const controller = new AbortController();
    const { exec: open } = await queued();
    setTimeout(() => controller.abort(), 100);
    expect(await waitForJob({ executions: new PythonExecutions(s.pool), redis: stalled, pollMs: 1000 }, open.job_id, 5_000, controller.signal)).toBe("aborted");
    await s.pool.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = $1", [open.job_id]);
  });
});

describe("review round 3 (ticket 27): each job progresses on its own timeline", () => {
  it("one job's slow archive never delays another's collection: B succeeds first, its tool returns its result, A succeeds too", async () => {
    const config = { ...PYTHON_DEFAULTS, queueBudgetS: 2, collectionMarginS: 4 };
    // A's archive read stalls 3 s (inside its own 4 s margin); B finishes at once.
    const manager = new FakeManager((code): FakeScript => code.includes("slow") ? { files: { "a.csv": "a\n1\n" }, outputsDelayMs: 3000 } : { files: { "b.csv": "b\n2\n" } });
    const w = await workbench(s);
    const stop = driveWorker(pythonWorker(s, manager, { config }), 25);
    const tool = pythonTool({ executions: new PythonExecutions(s.pool, { redis: s.redis }), files: new Files(s.pool), pool: s.pool, config, redis: s.redis, pollMs: 50, userId: w.userId, workbenchId: w.id });
    let bResult, aResult;
    const started = Date.now();
    try {
      const a = tool.execute({ code: "slow", timeout_s: 1, output_folder: "/a" }, { toolCallId: unique("a"), signal: undefined });
      await new Promise((r) => setTimeout(r, 300)); // A is being collected when B arrives
      const b = tool.execute({ code: "fast", timeout_s: 1, output_folder: "/b" }, { toolCallId: unique("b"), signal: undefined });
      bResult = await b;
      const bDone = Date.now() - started;
      aResult = await a;
      expect(bDone).toBeLessThan(Date.now() - started); // B's tool returned before A's
      expect(bDone).toBeLessThan((2 + 1 + 4) * 1000 + TOOL_GRACE_MS);
    } finally { await stop(); }
    expect(bResult!.isError ?? false).toBe(false);
    expect(bResult!.details).toMatchObject({ status: "succeeded", outputs: [expect.objectContaining({ path: "/b/b.csv" })] });
    expect(aResult!.isError ?? false).toBe(false);
    expect(aResult!.details).toMatchObject({ status: "succeeded", outputs: [expect.objectContaining({ path: "/a/a.csv" })] });
    const ended = (await s.pool.query("SELECT x.output_folder, x.ended_at FROM sandbox_executions x WHERE x.workbench_id = $1 ORDER BY x.ended_at", [w.id])).rows.map((r) => r.output_folder);
    expect(ended).toEqual(["/b", "/a"]);
  });

  it("an output whose full path would pass the path limit is rejected on its own; its siblings commit", async () => {
    const w = await workbench(s);
    const folder = `${`/${"f".repeat(200)}`.repeat(19)}`; // 3819 characters
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], outputFolder: folder, timeoutS: 5 });
    const long = `${"a".repeat(128)}/${"b".repeat(128)}/${"c".repeat(124)}.csv`;
    const done = await runToEnd(new FakeManager(() => ({ files: { [long]: "x\n", "ok.csv": "y\n" } })), exec.job_id);
    expect(done.status).toBe("succeeded");
    expect(done.rejected_outputs).toEqual(expect.arrayContaining([{ name: long, reason: "invalid_path" }]));
    expect((await committedNames(exec.id)).map((p) => p.split("/").pop()).sort()).toEqual(["execution-log.txt", "ok.csv"]);
  });
});

describe("platform cap in the job-worker (ticket 27, orchestrator review)", () => {
  it("with PYTHON_MAX_CONCURRENT_EXECUTIONS=1, two jobs in different workbenches never stage at once and only one is sent", async () => {
    const config = { ...PYTHON_DEFAULTS, maxConcurrentExecutions: 1 };
    const staging = { now: 0, max: 0 };
    const files = new Files(s.pool);
    const slowRead = new Proxy(files, { get(f, k) {
      if (k !== "read") return Reflect.get(f, k, f);
      return async (...args: Parameters<Files["read"]>) => {
        staging.now++; staging.max = Math.max(staging.max, staging.now);
        try { await new Promise((r) => setTimeout(r, 300)); return await f.read(...args); } finally { staging.now--; }
      };
    } });
    const jobs = [];
    for (const name of ["p1", "p2"]) {
      const w = await workbench(s, name);
      const input = await upload(s, w, "/d/data.csv", CSV);
      jobs.push((await queued("print(1)", [{ version_id: input.id, as: "data.csv" }], w)).exec);
    }
    const manager = new FakeManager(() => ({ files: {}, polls: 1000 }));
    const worker = pythonWorker(s, manager, { config, files: slowRead });
    // Only these two jobs may be due: anything earlier tests left behind is ended first.
    await s.pool.query("UPDATE jobs SET status = 'cancelled', ended_at = now(), lease_until = NULL WHERE type = 'python_execution' AND status IN ('queued','running') AND NOT (id = ANY($1::uuid[]))", [jobs.map((j) => j.job_id)]);
    await worker.runCycle(); // both claimed at once: one stages, the other waits (or defers)
    await s.pool.query("UPDATE jobs SET next_attempt_at = NULL, polled_at = NULL WHERE id = ANY($1::uuid[])", [jobs.map((j) => j.job_id)]);
    await worker.runCycle();
    expect(staging.max).toBe(1);
    expect(manager.posts).toBe(1);
    const statuses = (await s.pool.query("SELECT status FROM jobs WHERE id = ANY($1::uuid[]) ORDER BY status", [jobs.map((j) => j.job_id)])).rows.map((r) => r.status);
    expect(statuses).toEqual(["queued", "running"]);
    await s.pool.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = ANY($1::uuid[])", [jobs.map((j) => j.job_id)]);
    await worker.drain(); // hand its sent job over (ticket 28: sent jobs stay leased)
  });

  it("the semaphore admits at most its size", async () => {
    const sem = new Semaphore(2);
    let now = 0, max = 0;
    await Promise.all(Array.from({ length: 6 }, () => sem.run(async () => { now++; max = Math.max(max, now); await new Promise((r) => setTimeout(r, 20)); now--; })));
    expect(max).toBe(2);
  });
});

describe("clocks (ticket 50): budgets and leases are judged on the database's clock", () => {
  const HOUR = 3_600_000;
  /** This process's wall clock moved by `ms` from the database's (which runs on the same host here). */
  const skewWallClock = (ms: number) => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + ms);
  };
  afterEach(() => { vi.useRealTimers(); });

  it("a job-worker whose wall clock is an hour ahead of the database still sends, polls and collects a fresh job", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 3 }));
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], outputFolder: `/${unique("ahead")}`, timeoutS: 5 });
    skewWallClock(HOUR);
    const worker = pythonWorker(s, manager);
    await waitFor(async () => { await worker.runCycle(); return ["succeeded", "failed", "cancelled"].includes((await outcome(exec.job_id)).status); }, 15_000);
    expect(await outcome(exec.job_id)).toMatchObject({ status: "succeeded", failure_code: null });
    expect(manager.posts).toBe(1);
  });

  it("the archive read gets the full collection margin, counted on this job-worker's monotonic clock, with its wall clock an hour ahead of the manager's", async () => {
    const config = { ...PYTHON_DEFAULTS, collectionMarginS: 30 };
    const manager = new FakeManager(() => ({ files: AC15_FILES, polls: 2 }));
    // The manager's clock is the real one: its finished_at is an hour behind this process's (skewed) wall clock.
    const status = manager.status.bind(manager);
    manager.status = async (id) => { const st = await status(id); return st.finished_at ? { ...st, finished_at: new Date(Date.now() - HOUR).toISOString() } : st; };
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], outputFolder: `/${unique("margin")}`, timeoutS: 5 });
    skewWallClock(HOUR);
    const worker = pythonWorker(s, manager, { config });
    await waitFor(async () => { await worker.runCycle(); return ["succeeded", "failed", "cancelled"].includes((await outcome(exec.job_id)).status); }, 15_000);
    expect(await outcome(exec.job_id)).toMatchObject({ status: "succeeded", failure_code: null });
    // Not the 5 s floor a comparison of the two hosts' wall clocks gave.
    expect(manager.outputsTimeouts[0]).toBeGreaterThan(29_000);
    expect(manager.outputsTimeouts[0]).toBeLessThanOrEqual(30_000);
  });

  it("a job-worker whose wall clock is an hour behind ends a job past its queue budget on the database's clock with queue_timeout, unsent", async () => {
    const manager = new FakeManager(() => ({ files: AC15_FILES }));
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], outputFolder: `/${unique("behind")}`, timeoutS: 5 });
    await s.pool.query("UPDATE jobs SET created_at = now() - make_interval(secs => $2) WHERE id = $1", [exec.job_id, PYTHON_DEFAULTS.queueBudgetS + 60]);
    skewWallClock(-HOUR);
    await pythonWorker(s, manager).runCycle();
    expect(await outcome(exec.job_id)).toMatchObject({ status: "cancelled", failure_code: "queue_timeout" });
    expect(manager.posts).toBe(0);
  });

  it("cancelling a queued job a job-worker holds a live lease on (it may be sending) records the request, even with the API's wall clock an hour ahead", async () => {
    const w = await workbench(s);
    const exec = await new PythonExecutions(s.pool).create(w.userId, { workbenchId: w.id, code: "x", inputs: [], outputFolder: `/${unique("lease")}`, timeoutS: 5 });
    await s.pool.query("UPDATE jobs SET lease_until = clock_timestamp() + interval '30 seconds', lease_owner = gen_random_uuid() WHERE id = $1", [exec.job_id]);
    skewWallClock(HOUR);
    await new PythonExecutions(s.pool).cancelJob(w.userId, exec.job_id);
    vi.useRealTimers();
    const job = (await s.pool.query("SELECT status, cancel_requested_at FROM jobs WHERE id = $1", [exec.job_id])).rows[0];
    expect(job.status).toBe("queued"); // the lease holder decides; not ended behind its back
    expect(job.cancel_requested_at).not.toBeNull();
    await s.pool.query("UPDATE jobs SET lease_until = NULL, lease_owner = NULL WHERE id = $1", [exec.job_id]);
    await pythonWorker(s, new FakeManager(() => ({ files: {} }))).runCycle();
    expect(await outcome(exec.job_id)).toMatchObject({ status: "cancelled" });
  });

  it("the tool's wait is timed on the monotonic clock: a wall-clock jump of an hour doesn't end it", async () => {
    let calls = 0;
    const context = { executions: { jobStatus: async () => { calls++; return calls >= 3 ? "succeeded" : "running"; } } as never, redis: undefined, pollMs: 50 };
    skewWallClock(0);
    const waiting = waitForJob(context, "00000000-0000-7000-8000-000000000000", 5_000);
    vi.setSystemTime(Date.now() + HOUR);
    expect(await waiting).toBe("terminal");
  });
});
