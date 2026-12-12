import { createHash } from "node:crypto";
import type { Queue } from "bullmq";
import { expect } from "vitest";
import { agentModel, DEVELOPMENT_ANALYSIS_CODE, type AgentModel, type PlatformTool } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import type { AgentRunJob } from "../src/agent/redis.ts";
import { executeRun, type RunnerDeps } from "../src/agent-worker/runner.ts";
import { PLATFORM_BASE_PROMPT } from "../src/agent-worker/worker.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { Chat } from "../src/chat/chat.ts";
import { WorkbenchEvents } from "../src/events/workbench-events.ts";
import { Files } from "../src/files/files.ts";
import { fileTool } from "../src/files/tools.ts";
import { uuidv7 } from "../src/ids.ts";
import { PYTHON_DEFAULTS, type PythonConfig } from "../src/python/config.ts";
import { PythonExecutions } from "../src/python/executions.ts";
import { SandboxError, type ExecutionResult, type ExecutionStatus, type SandboxManagerClient } from "../src/python/sandbox-client.ts";
import { pythonTool } from "../src/python/tool.ts";
import { PythonWorker, type PythonWorkerOptions } from "../src/python/worker.ts";
import { call, readSse, startServer, unique, type TestServer } from "./helpers.ts";
import { inject } from "vitest";
import { migrateUp } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { createDatabase, dropDatabase } from "../scripts/local-postgres.ts";

/**
 * Shared by the ticket 27 suites: a scripted agent run that reads a CSV and analyses it with `run_python` (AC-15),
 * driven against either a fake Sandbox Manager (`python.test.ts`) or the real one in containers
 * (`python-sandbox.test.ts`), and the in-process job-worker pass that runs the job meanwhile.
 */

export const PNG_1PX = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
export const CSV = "step,temperature,pressure\n1,20.5,1.01\n2,21.0,1.02\n3,22.4,1.00\n4,23.1,0.99\n";
export const noQueue = { add: async () => undefined } as unknown as Queue<AgentRunJob>;

/**
 * A server on this file's own database (handoff › API test isolation): job-worker passes claim every due Python job
 * in their database, so files that run them must not share one.
 */
export async function ownServer(prefix: string): Promise<{ s: TestServer; databaseUrl: string; close: () => Promise<void> }> {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  const serverUrl = url.toString().replace(/\/+$/, "");
  const name = `arp_test_${prefix}_${process.pid}_${Date.now().toString(36)}`;
  const databaseUrl = await createDatabase(serverUrl, name);
  const setup = createPool(databaseUrl);
  await migrateUp(setup);
  await setup.end();
  const s = await startServer({ databaseUrl });
  return { s, databaseUrl, close: async () => { await s.close(); await dropDatabase(serverUrl, name).catch((e) => console.error(`drop ${name}:`, e)); } };
}

export interface Bench { as: string; id: string; userId: string }
export async function workbench(s: TestServer, prefix = "py"): Promise<Bench> {
  const as = unique(prefix);
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique(prefix) } });
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  await ensureDevelopmentConfig(s.pool, wb.json.id, me.json.id);
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
export async function upload(s: TestServer, w: Bench, path: string, bytes: Buffer | string) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([typeof bytes === "string" ? bytes : new Uint8Array(bytes)]), "x");
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  expect(res.status).toBe(201);
  return (await res.json()) as { file_id: string; id: string; version: number; sha256: string };
}

export const toolResults = (r: ScriptedRequest) => r.context.messages.filter((m) => m.role === "toolResult") as unknown as { toolName: string; isError?: boolean; content: { text: string }[] }[];
export const resultOf = (r: ScriptedRequest, tool: string) => {
  const found = toolResults(r).filter((m) => m.toolName === tool).at(-1);
  return found ? JSON.parse(found.content[0]!.text) : undefined;
};
export const callTool = (name: string, args: Record<string, unknown>): ScriptedResponse => ({ content: [{ type: "toolCall", id: `call_${uuidv7()}`, name, arguments: args as never }] });

/** Runner dependencies whose run has read_file and run_python, as the agent-worker would resolve them. */
export function deps(s: TestServer, model: AgentModel, config: PythonConfig = PYTHON_DEFAULTS, extra: Partial<Parameters<typeof pythonTool>[0] & object> = {}): RunnerDeps {
  return {
    pool: s.pool, redis: s.redis, attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, cancelPollMs: 50,
    resolve: async (run) => {
      const base = { userId: run.user_id, workbenchId: run.workbench_id, runId: run.id };
      const tools: PlatformTool[] = [
        fileTool("read_file", { files: new Files(s.pool), ...base, verifiedVersions: new Set() }),
        pythonTool({ executions: new PythonExecutions(s.pool, { redis: s.redis }), files: new Files(s.pool), pool: s.pool, config, redis: s.redis, pollMs: 100, ...base, ...extra }),
      ];
      return { model, tools, systemPrompt: PLATFORM_BASE_PROMPT, secrets: [] };
    },
  };
}

/** A scripted model: read the CSV at `path`, run `code` on it (into `outputFolder`), then answer. */
export function analysisModel(path: string, code = DEVELOPMENT_ANALYSIS_CODE, outputFolder?: string, extraArgs: Record<string, unknown> = {}) {
  return agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => {
    const n = toolResults(r).length;
    if (n === 0) return callTool("read_file", { path });
    if (n === 1) return callTool("run_python", { code, inputs: [{ version_id: resultOf(r, "read_file").version_id, as: "data.csv" }], ...(outputFolder ? { output_folder: outputFolder } : {}), ...extraArgs });
    return { content: [{ type: "text", text: "Analysed." }] };
  }));
}

/** Runs job-worker passes in the background until stopped, as the job-worker does (steps in flight don't block a pass). */
export function driveWorker(worker: PythonWorker, intervalMs = 50) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      await worker.runCycle(() => stop, { wait: false }).catch((e: Error) => console.error("python pass failed in test:", e.message));
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    await worker.drain();
  })();
  return async () => { stop = true; await loop; };
}

export function pythonWorker(s: TestServer, manager: SandboxManagerClient, options: Partial<PythonWorkerOptions> = {}) {
  return new PythonWorker({ pool: s.pool, files: new Files(s.pool), manager, config: PYTHON_DEFAULTS, events: new WorkbenchEvents(s.redis), redis: s.redis, leaseSeconds: 30, retryMs: 100, backoffBaseMs: 50, backoffMaxMs: 200, ...options });
}

/**
 * AC-15 end to end (scenarios 1–6 at the API seam): read_file on an authorised CSV, run_python writing summary.csv,
 * plot.png and report.md; the outputs and the log are committed in output_folder in one transaction, appear on the
 * workbench event stream and in the tool result; lineage from plot.png reaches the execution (code hash = SHA-256 of the
 * transcript's toolCall code, environment, job, limits), the input and its hash, the tool execution, run and snapshot;
 * GET /python-executions/{id} returns code_text to members and 404 to others.
 */
export async function ac15(s: TestServer, manager: SandboxManagerClient, options: { expectPythonVersion?: RegExp } = {}) {
  const chat = new Chat(s.pool, noQueue);
  const w = await workbench(s, "ac15");
  const csv = await upload(s, w, "/data/data.csv", CSV);
  const session = await chat.createSession(w.userId, w.id, undefined);
  const folder = `/analysis/${unique("ac15")}`;
  const events = readSse(`${s.base}/api/v1/workbenches/${w.id}/events`, {
    as: w.as, timeoutMs: 180_000,
    stop: (evs) => evs.filter((e) => e.event.type === "file_version_created").length >= 4 && evs.some((e) => e.event.type === "job_status_changed" && ["succeeded", "failed", "cancelled"].includes((e.event.data as any)?.status)),
  });
  await new Promise((r) => setTimeout(r, 200)); // the stream starts at the newest event
  const stopWorker = driveWorker(pythonWorker(s, manager));
  let outcome;
  const run = await chat.sendMessage(w.userId, session.id!, "Analyse data.csv", "py-test", []);
  try {
    outcome = await executeRun(deps(s, analysisModel("/data/data.csv", DEVELOPMENT_ANALYSIS_CODE, folder)), run.id!);
  } finally {
    await stopWorker();
  }
  expect(outcome).toMatchObject({ status: "succeeded" });

  const tools = (await s.pool.query("SELECT id, tool_id, status, result_summary, job_id FROM tool_executions WHERE agent_run_id=$1 ORDER BY started_at", [run.id])).rows;
  expect(tools.map((t) => [t.tool_id, t.status])).toEqual([["read_file", "succeeded"], ["run_python", "succeeded"]]);
  const pyTool = tools[1]!;
  const result = JSON.parse(pyTool.result_summary.text);
  expect(result, JSON.stringify(result)).toMatchObject({ status: "succeeded", failure_code: null, exit_code: 0, rejected_outputs: [], output_folder: folder });
  expect(result.outputs.map((o: any) => o.path)).toEqual([`${folder}/plot.png`, `${folder}/report.md`, `${folder}/summary.csv`]);
  expect(result.outputs.map((o: any) => o.media_type)).toEqual(["image/png", "text/markdown", "text/csv"]);
  expect(result.log).toMatchObject({ file_id: expect.any(String), version_id: expect.any(String) });
  if (options.expectPythonVersion) expect(result.environment.python_version).toMatch(options.expectPythonVersion);
  expect(result.environment.image_digest).toBeTruthy();
  expect(result.environment.package_manifest_sha256).toMatch(/^[0-9a-f]{64}$/);

  // One transaction: every output, the log and the terminal status, with one creation time.
  const committed = (await s.pool.query("SELECT v.id, v.created_at, f.name FROM file_versions v JOIN files f ON f.id=v.file_id WHERE v.created_by_kind='sandbox_execution' AND v.created_by_ref=$1 ORDER BY f.name", [result.execution_id])).rows;
  expect(committed.map((c) => c.name)).toEqual(["execution-log.txt", "plot.png", "report.md", "summary.csv"]);
  const job = (await s.pool.query("SELECT status, ended_at, type, agent_run_id, tool_execution_id FROM jobs WHERE id=$1", [result.job_id])).rows[0];
  expect(job).toMatchObject({ status: "succeeded", type: "python_execution", agent_run_id: run.id, tool_execution_id: pyTool.id });
  expect(new Set(committed.map((c) => c.created_at.getTime()))).toEqual(new Set([committed[0]!.created_at.getTime()])); // now() of one transaction
  const log = await (await fetch(`${s.base}/api/v1/files/${result.log.file_id}/versions/${result.log.version_id}/content`, { headers: { "x-dev-user": w.as } })).text();
  expect(log).toContain(`execution_id: ${result.execution_id}`);
  expect(log).toContain("status: succeeded");

  // The event stream carried the four new versions and the terminal status.
  const stream = await events;
  const created = stream.events.filter((e) => e.event.type === "file_version_created").map((e) => e.event.data as any);
  expect(created.map((c) => c.path).sort()).toEqual([`${folder}/execution-log.txt`, `${folder}/plot.png`, `${folder}/report.md`, `${folder}/summary.csv`]);
  expect(created.every((c) => c.provenance.kind === "sandbox_execution" && c.provenance.ref === result.execution_id)).toBe(true);
  expect(stream.events.some((e) => e.event.type === "job_status_changed" && (e.event.data as any).job_id === result.job_id && (e.event.data as any).status === "succeeded")).toBe(true);

  // Lineage from plot.png (default depth).
  const plot = result.outputs.find((o: any) => o.path.endsWith("plot.png"));
  const graph = (await call(s.base, "GET", `/api/v1/lineage/files/${plot.version_id}`, { as: w.as })).json;
  const node = (key: string) => graph.nodes.find((n: any) => n.key === key);
  const transcript = (await s.pool.query("SELECT message FROM session_transcript_entries WHERE run_id=$1 AND entry_kind='assistant' ORDER BY seq", [run.id])).rows;
  const toolCall = transcript.flatMap((t) => t.message.content).find((c: any) => c.type === "toolCall" && c.name === "run_python");
  const codeSha = createHash("sha256").update(toolCall.arguments.code, "utf8").digest("hex");
  const exec = node(`sandbox_execution:${result.execution_id}`);
  expect(exec.attributes).toMatchObject({
    code_sha256: codeSha, image_digest: result.environment.image_digest, python_version: result.environment.python_version,
    package_manifest_sha256: result.environment.package_manifest_sha256, job_id: result.job_id, status: "succeeded", tool_id: "run_python",
    inputs: [{ name: "data.csv", version_id: csv.id, sha256: csv.sha256 }],
  });
  expect(exec.attributes.limits).toMatchObject({ timeout_s: 120, memory_bytes: expect.any(Number), cpus: expect.any(Number) });
  expect(node(`file_version:${csv.id}`).attributes).toMatchObject({ sha256: csv.sha256 });
  expect(node(`tool_execution:${pyTool.id}`).attributes).toMatchObject({ tool_id: "run_python", tool_version: "1.0.0" });
  expect(node(`agent_run:${run.id}`)).toBeTruthy();
  const snapshot = graph.nodes.find((n: any) => n.entity_type === "agent_config_version");
  expect(snapshot.id).toBe(run.agent_config_version_id);
  expect(graph.edges.map((e: any) => `${e.source} ${e.relation} ${e.target}`)).toEqual(expect.arrayContaining([
    `file_version:${plot.version_id} generated_by sandbox_execution:${result.execution_id}`,
    `sandbox_execution:${result.execution_id} used file_version:${csv.id}`,
    `tool_execution:${pyTool.id} invoked sandbox_execution:${result.execution_id}`,
    `tool_execution:${pyTool.id} executed_in agent_run:${run.id}`,
    `agent_run:${run.id} configured_by agent_config_version:${snapshot.id}`,
  ]));
  // From the execution: its outputs and log too.
  const execGraph = (await call(s.base, "GET", `/api/v1/lineage/python-executions/${result.execution_id}`, { as: w.as })).json;
  expect(execGraph.edges.filter((e: any) => e.relation === "generated_by").length).toBe(4);

  // The code from the execution record, for an authorised user only.
  const record = await call(s.base, "GET", `/api/v1/python-executions/${result.execution_id}`, { as: w.as });
  expect(record.status).toBe(200);
  expect(record.json).toMatchObject({ id: result.execution_id, job_id: result.job_id, code_text: toolCall.arguments.code, code_sha256: codeSha, status: "succeeded", tool_execution_id: pyTool.id, agent_run_id: run.id, log_version_id: result.log.version_id, inputs: [{ mount_name: "data.csv", version_id: csv.id, sha256: csv.sha256 }] });
  expect(record.json.outputs.map((o: any) => o.path)).toEqual(result.outputs.map((o: any) => o.path));
  expect((await call(s.base, "GET", `/api/v1/python-executions/${result.execution_id}`, { as: unique("outsider") })).status).toBe(404);
  // Another member reads the code, but the private chat's run and tool execution stay hidden (PR-3.2).
  const colleague = unique("colleague");
  const colleagueId = (await call(s.base, "GET", "/api/v1/me", { as: colleague })).json.id;
  await s.pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $3)", [w.id, colleagueId, w.userId]);
  const seen = (await call(s.base, "GET", `/api/v1/python-executions/${result.execution_id}`, { as: colleague })).json;
  expect(seen).toMatchObject({ code_text: toolCall.arguments.code, agent_run_id: null, tool_execution_id: null });
  const colleagueGraph = (await call(s.base, "GET", `/api/v1/lineage/files/${plot.version_id}`, { as: colleague })).json;
  expect(colleagueGraph.nodes.find((n: any) => n.entity_type === "tool_execution")).toMatchObject({ node: "redacted" });
  expect(colleagueGraph.nodes.find((n: any) => n.key === `sandbox_execution:${result.execution_id}`)).toMatchObject({ node: "visible" });
  // A reader with only a grant on plot.png (from their own workbench) sees the output, not the execution or its code.
  const reader = await workbench(s, "reader");
  const fileId = result.outputs.find((o: any) => o.path.endsWith("plot.png")).file_id;
  expect((await call(s.base, "POST", "/api/v1/resource-grants", { as: w.as, body: { resource_type: "file", resource_id: fileId, grantee_type: "workbench", grantee_id: reader.id, permission: "read" } })).status).toBe(201);
  const readerGraph = await call(s.base, "GET", `/api/v1/lineage/files/${plot.version_id}?workbench_id=${reader.id}`, { as: reader.as });
  expect(readerGraph.status).toBe(200);
  expect(readerGraph.json.nodes.find((n: any) => n.entity_type === "sandbox_execution")).toMatchObject({ node: "redacted" });
  expect(JSON.stringify(readerGraph.json)).not.toContain(result.execution_id);
  expect((await call(s.base, "GET", `/api/v1/python-executions/${result.execution_id}`, { as: reader.as })).status).toBe(404);
  const jobRead = (await call(s.base, "GET", `/api/v1/jobs/${result.job_id}`, { as: w.as })).json;
  expect(jobRead).toMatchObject({ type: "python_execution", status: "succeeded", python_execution_id: result.execution_id, simulation_id: null, agent_run_id: run.id });
  return { w, result, run };
}

// ---------------------------------------------------------------- a fake Sandbox Manager

export interface FakeScript { outputsDelayMs?: number; exitCode?: number; files?: Record<string, Buffer | string>; stdout?: string; stderr?: string; polls?: number; failure?: "timeout" | "oom" | "output_quota_exceeded" | "sandbox_lost" }
interface FakeExecution { spec: { execution_id: string; workbench_id: string; timeout_s: number }; code: string; inputs: Map<string, Buffer>; args: string | undefined; polls: number; cancelled: boolean; script: FakeScript }

export const FAKE_ENVIRONMENT = { image_digest: "sha256:fakeimage", python_version: "3.13.9", package_manifest_sha256: "a".repeat(64) };
export const FAKE_LIMITS = { cpus: 2, memory_bytes: 4294967296, swap_bytes: 0 as const, pids: 256, scratch_bytes: 1073741824, output_quota_bytes: 536870912, output_max_files: 50, output_max_file_bytes: 104857600, nofile: 1024 };
export const AC15_FILES = { "summary.csv": "column,mean\ntemperature,21.75\n", "plot.png": PNG_1PX, "report.md": "# Analysis of data.csv\n\n4 rows.\n" };

/**
 * The control API's behaviour as the job-worker sees it (docs/api/sandbox-manager.openapi.yaml), in memory: each
 * execution runs `script(code)` and becomes terminal after `polls` status reads. Tracks the concurrency per workbench.
 */
export class FakeManager implements SandboxManagerClient {
  readonly executions = new Map<string, FakeExecution>();
  refuseNext = 0;
  /** Every POST, whatever happened to it. */
  posts = 0;
  /** Accept the next POST, then forget it (a restart) before anyone asks. */
  forgetNextCreate = false;
  /** Lose the next POST's answer (status 0) without creating anything. */
  loseNextCreate = false;
  /** Paths listed in the manifest but left out of the archive. */
  dropFromArchive: string[] = [];
  /** Runs when the result archive is read (a cancel arriving during collection, say). */
  onOutputs?: (id: string) => Promise<void>;
  /** Status reads fail as if the manager were unreachable. */
  unreachable = false;
  /** How long each status read takes (ticket 28). */
  statusDelayMs = 0;
  /** Cancels and DELETEs fail as if the manager were unreachable (ticket 28). */
  controlUnreachable = false;
  removed: string[] = [];
  /** How long reading the result archive takes, and the bound each read was given. */
  outputsDelayMs = 0;
  outputsTimeouts: (number | undefined)[] = [];
  maxConcurrent = new Map<string, number>();
  created: string[] = [];
  constructor(public script: (code: string) => FakeScript = () => ({ files: AC15_FILES, stdout: "analysed 4 rows\n" })) {}

  private running(wb: string) { return [...this.executions.values()].filter((e) => e.spec.workbench_id === wb && !this.terminal(e)).length; }
  private terminal(e: FakeExecution) { return e.cancelled || e.polls >= (e.script.polls ?? 1); }
  private state(e: FakeExecution): ExecutionStatus {
    const done = this.terminal(e);
    const failure = e.cancelled ? "cancelled" : e.script.failure ?? ((e.script.exitCode ?? 0) !== 0 ? "nonzero_exit" : null);
    const killed = e.cancelled || ["timeout", "oom"].includes(e.script.failure ?? "");
    return {
      execution_id: e.spec.execution_id, workbench_id: e.spec.workbench_id, state: done ? (killed ? "killed" : "exited") : "running", terminal: done,
      exit_code: done && !killed ? e.script.exitCode ?? 0 : null, kill_reason: e.cancelled ? "cancelled" : killed ? (e.script.failure as "timeout" | "oom") : null,
      failure_code: done ? (failure as ExecutionStatus["failure_code"]) : null, error: e.script.failure === "sandbox_lost" ? "collection failed" : null, timeout_s: e.spec.timeout_s,
      created_at: new Date().toISOString(), started_at: new Date().toISOString(), finished_at: done ? new Date().toISOString() : null, duration_ms: done ? 42 : null,
      outputs_ready: done && e.script.failure !== "sandbox_lost", limits: FAKE_LIMITS, environment: FAKE_ENVIRONMENT,
    };
  }
  /** Every bundle the manager accepted, as sent (code, input names and bytes, the args.json text of a script call). */
  bundles: { execution_id: string; code: string; inputs: Map<string, Buffer>; args: string | undefined }[] = [];
  async create(spec: FakeExecution["spec"], code: string, inputs: { name: string; bytes: Buffer }[], args?: string) {
    this.posts++;
    if (this.loseNextCreate) { this.loseNextCreate = false; throw new SandboxError(0, "sandbox_unreachable", "connection reset", true); }
    const known = this.executions.get(spec.execution_id);
    if (known) return { created: false, status: this.state(known) };
    if (this.refuseNext > 0) { this.refuseNext--; throw new SandboxError(429, "capacity_exceeded", "cap reached", true); }
    if (this.running(spec.workbench_id) >= 2) throw new SandboxError(429, "capacity_exceeded", "per-workbench cap reached", true);
    const e: FakeExecution = { spec, code, inputs: new Map(inputs.map((i) => [i.name, i.bytes])), args, polls: 0, cancelled: false, script: this.script(code) };
    this.bundles.push({ execution_id: spec.execution_id, code, inputs: e.inputs, args });
    this.executions.set(spec.execution_id, e);
    this.created.push(spec.execution_id);
    this.maxConcurrent.set(spec.workbench_id, Math.max(this.maxConcurrent.get(spec.workbench_id) ?? 0, this.running(spec.workbench_id)));
    const status = this.state(e);
    if (this.forgetNextCreate) { this.forgetNextCreate = false; this.executions.delete(spec.execution_id); }
    return { created: true, status };
  }
  async status(id: string) {
    if (this.statusDelayMs) await new Promise((r) => setTimeout(r, this.statusDelayMs));
    if (this.unreachable) throw new SandboxError(0, "sandbox_unreachable", "connection refused", true);
    const e = this.executions.get(id);
    if (!e) throw new SandboxError(404, "not_found", "unknown execution", false);
    if (!this.terminal(e)) e.polls++;
    return this.state(e);
  }
  async cancel(id: string) {
    if (this.controlUnreachable) throw new SandboxError(0, "sandbox_unreachable", "connection refused", true);
    const e = this.executions.get(id);
    if (!e) throw new SandboxError(404, "not_found", "unknown execution", false);
    if (!this.terminal(e)) e.cancelled = true;
    return this.state(e);
  }
  async outputs(id: string, _maxBytes?: number, timeoutMs?: number): Promise<ExecutionResult> {
    this.outputsTimeouts.push(timeoutMs);
    const delay = (this.executions.get(id)?.script.outputsDelayMs ?? 0) + this.outputsDelayMs;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    await this.onOutputs?.(id);
    const e = this.executions.get(id)!;
    const s = this.state(e);
    const collected = s.state === "exited" && e.script.failure !== "output_quota_exceeded";
    const files = new Map(collected ? Object.entries(e.script.files ?? {}).map(([k, v]) => [k, Buffer.from(v)]) : []);
    const stdout = Buffer.from(e.script.stdout ?? ""), stderr = Buffer.from(e.script.stderr ?? "");
    return {
      manifest: {
        execution_id: id, state: s.state as "exited" | "killed", exit_code: s.exit_code, kill_reason: s.kill_reason, failure_code: s.failure_code, outputs_collected: collected,
        outputs: [...files].map(([path, b]) => ({ path, size: b.length, sha256: createHash("sha256").update(b).digest("hex") })), rejected_outputs: [],
        stdout_bytes: stdout.length, stderr_bytes: stderr.length, environment: FAKE_ENVIRONMENT,
      },
      stdout, stderr, files: new Map([...files].filter(([k]) => !this.dropFromArchive.includes(k))), overLimit: [],
    };
  }
  async remove(id: string) {
    if (this.controlUnreachable) throw new SandboxError(0, "sandbox_unreachable", "connection refused", true);
    this.executions.delete(id);
    this.removed.push(id);
  }
  /** Forget everything (a manager restart). */
  restart() { this.executions.clear(); }
}
