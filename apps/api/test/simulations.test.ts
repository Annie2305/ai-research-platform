import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Queue } from "bullmq";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentModel, type AgentModel, type PlatformTool } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import type { AgentRunJob } from "../src/agent/redis.ts";
import { executeRun, type RunnerDeps } from "../src/agent-worker/runner.ts";
import { PLATFORM_BASE_PROMPT } from "../src/agent-worker/worker.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { BUILTIN_HANDLER_IDS } from "../src/catalog/builtin-tools.ts";
import { Chat } from "../src/chat/chat.ts";
import { WorkbenchEvents } from "../src/events/workbench-events.ts";
import { Files } from "../src/files/files.ts";
import { ApiProblem } from "../src/errors.ts";
import { uuidv7 } from "../src/ids.ts";
import { Simulations } from "../src/simulation/simulations.ts";
import { HttpSimulatorClient, SimulatorError, type Simulator } from "../src/simulation/simulator.ts";
import pg from "pg";
import { inject } from "vitest";
import { simulationTool, type SimulationToolId } from "../src/simulation/tools.ts";
import { SimulationWorker, type SimulationWorkerOptions } from "../src/simulation/worker.ts";
import { freePort } from "../scripts/local-postgres.ts";
import { call, readSse, startServer, unique, waitFor, type TestServer } from "./helpers.ts";
import { SIMULATOR_DIR, startMockSimulator, type MockSimulatorProcess } from "./mock-simulator.ts";

/**
 * Ticket 22 (AC-09, AC-10, D-06; ADR-024): simulations end to end against the real Mock Simulator (a Python
 * subprocess with a token verifier), the real API, the real agent runner with a scripted model and the real
 * job-worker simulation pass. Runs are executed here, never queued, so no other worker takes them.
 */

const FIXTURES = join(SIMULATOR_DIR, "fixtures/inputs");
const TOKEN = "arp-test-simulator-token-22";

let s: TestServer;
let chat: Chat;
let simPort: number;
let mock: MockSimulatorProcess | undefined;
let simBase: string;
const noQueue = { add: async () => undefined } as unknown as Queue<AgentRunJob>;

async function startSimulator(port: number): Promise<void> { mock = await startMockSimulator(port, TOKEN); }
async function stopSimulator(): Promise<void> { await mock?.stop(); mock = undefined; }

const client = (options: Partial<ConstructorParameters<typeof HttpSimulatorClient>[0]> = {}) => new HttpSimulatorClient({ baseUrl: simBase, token: TOKEN, ...options });
const worker = (options: Partial<SimulationWorkerOptions> = {}) => new SimulationWorker({ pool: s.pool, simulator: client(), files: new Files(s.pool), events: new WorkbenchEvents(s.redis), leaseSeconds: 30, ...options });

beforeAll(async () => {
  s = await startServer();
  chat = new Chat(s.pool, noQueue);
  simPort = await freePort();
  simBase = `http://127.0.0.1:${simPort}`;
  await startSimulator(simPort);
  await worker().refreshCapabilities(true); // what the job-worker reports for the API's submission checks
}, 60_000);
afterAll(async () => {
  await stopSimulator();
  await s?.close();
});

interface Bench { as: string; id: string; userId: string }
async function workbench(): Promise<Bench> {
  const as = unique("sim");
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique("sim") } });
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  await ensureDevelopmentConfig(s.pool, wb.json.id, me.json.id);
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
async function upload(w: Bench, path: string, bytes: Buffer | string) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([typeof bytes === "string" ? bytes : new Uint8Array(bytes)]), "x");
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  expect(res.status).toBe(201);
  return await res.json() as { file_id: string; id: string; version: number; sha256: string };
}
/** The synthetic Recipe A v3 inputs (ticket 35 fixtures), uploaded as JSON files. */
async function inputs(w: Bench) {
  const layout = await upload(w, "/inputs/layout-L1-v2.json", readFileSync(join(FIXTURES, "layout-L1-v2.json")));
  const recipe = await upload(w, "/inputs/recipe-A-v3.json", readFileSync(join(FIXTURES, "recipe-A-v3.json")));
  const material = await upload(w, "/inputs/material-M1-v1.json", readFileSync(join(FIXTURES, "material-M1-v1.json")));
  return { layout, recipe, material, list: [{ name: "layout", version_id: layout.id }, { name: "recipe", version_id: recipe.id }, { name: "material", version_id: material.id }] };
}
const submit = (w: Bench, body: Record<string, unknown>, headers: Record<string, string> = {}) => call(s.base, "POST", "/api/v1/simulations", { as: w.as, body: { workbench_id: w.id, ...body }, headers });
const simulation = (w: Bench, id: string) => call(s.base, "GET", `/api/v1/simulations/${id}`, { as: w.as });

/** Runs job-worker passes until the simulation reaches one of `statuses`. */
async function drive(w: Bench, id: string, until: (sim: any) => boolean, jobWorker = worker(), timeoutMs = 20_000) {
  return waitFor(async () => {
    await jobWorker.runCycle();
    const sim = (await simulation(w, id)).json;
    return until(sim) ? sim : undefined;
  }, timeoutMs);
}
const terminal = (sim: any) => ["succeeded", "failed", "cancelled"].includes(sim.status);

function deps(model: AgentModel, extra: (ctx: { userId: string; workbenchId: string; runId: string }) => PlatformTool[] = () => []): RunnerDeps {
  return {
    pool: s.pool, redis: s.redis, attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30, cancelPollMs: 50,
    resolve: async (run) => {
      const context = { simulations: new Simulations(s.pool), pool: s.pool, userId: run.user_id, workbenchId: run.workbench_id, runId: run.id };
      const tools = (["run_simulation", "get_simulation_status", "get_simulation_results"] as SimulationToolId[]).map((t) => simulationTool(t, context));
      return { model, tools: [...tools, ...extra(context)], systemPrompt: PLATFORM_BASE_PROMPT, secrets: [] };
    },
  };
}
const toolResults = (r: ScriptedRequest) => r.context.messages.filter((m) => m.role === "toolResult") as unknown as { toolName: string; content: { text: string }[] }[];
const resultOf = (r: ScriptedRequest, tool: string) => {
  const found = toolResults(r).filter((m) => m.toolName === tool).at(-1);
  return found ? JSON.parse(found.content[0]!.text) : undefined;
};
const callTool = (name: string, args: Record<string, unknown>): ScriptedResponse => ({ content: [{ type: "toolCall", id: `call_${uuidv7()}`, name, arguments: args as never }] });

describe("simulator client (ADR-024 interface over the Simulator Service contract)", () => {
  it("authenticates with the job-worker's service token and reports the mock's capabilities, including cancellation", async () => {
    const caps = await client().capabilities();
    expect(caps).toMatchObject({ simulator: "mock", simulator_version: "mock-1.0.0", supports_cancel: true });
    expect(caps.accepted_inputs.map((i) => i.name)).toEqual(["layout", "recipe", "material"]);
    const refused = await client({ token: "not-the-token" }).capabilities().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SimulatorError);
    expect(refused).toMatchObject({ status: 401, body: { category: "authentication" } });
  });

  it("registers exactly the eight builtin handlers (four file tools, three simulation tools, the mock tool)", () => {
    expect(BUILTIN_HANDLER_IDS).toEqual(["list_files", "read_file", "write_file", "search_files", "run_simulation", "get_simulation_status", "get_simulation_results", "run_python", "mock_lookup"]);
  });
});

describe("AC-09 and AC-10: the agent runs a simulation asynchronously and its outputs are traceable workbench files", () => {
  it("submits on pinned versions, polls, retrieves results as workbench files on the event stream and in the Explorer, with full lineage", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    // A newer recipe version exists; the run pins v1 explicitly (PR-7.2).
    const recipeV2 = await upload(w, "/inputs/recipe-A-v3.json", readFileSync(join(FIXTURES, "recipe-test-1.json")));
    expect(recipeV2.version).toBe(2);
    const session = await chat.createSession(w.userId, w.id, undefined);

    // Run 1: submit, check status once, answer. The tool returns at once (asynchronous by design).
    const submitRun = agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => {
      const results = toolResults(r).length;
      if (results === 0) return callTool("run_simulation", { inputs: inp.list, parameters: { detail: "detailed", mock_duration_s: 0.3 }, label: "Recipe A v3" });
      if (results === 1) return callTool("get_simulation_status", { simulation_id: resultOf(r, "run_simulation").simulation_id });
      return { content: [{ type: "text", text: "Submitted." }] };
    }));
    const run1 = await chat.sendMessage(w.userId, session.id!, "Simulate Recipe A v3", "sim-test", []);
    expect(await executeRun(deps(submitRun), run1.id!)).toMatchObject({ status: "succeeded" });
    const run1Detail = (await call(s.base, "GET", `/api/v1/agent-runs/${run1.id}`, { as: w.as })).json;
    const [runTool, statusTool] = run1Detail.tool_executions;
    expect(runTool).toMatchObject({ tool_id: "run_simulation", status: "succeeded" });
    expect(statusTool).toMatchObject({ tool_id: "get_simulation_status", status: "succeeded" });
    const summary = (await s.pool.query("SELECT result_summary FROM tool_executions WHERE id=$1", [runTool.id])).rows[0].result_summary;
    const { simulation_id: simId, job_id: jobId, status: submittedStatus } = JSON.parse(summary.text);
    expect(submittedStatus).toBe("queued");
    expect(JSON.parse((await s.pool.query("SELECT result_summary FROM tool_executions WHERE id=$1", [statusTool.id])).rows[0].result_summary.text)).toMatchObject({ simulation_id: simId, status: "queued" });

    const queued = (await simulation(w, simId)).json;
    expect(queued).toMatchObject({ id: simId, job_id: jobId, status: "queued", agent_run_id: run1.id, tool_execution_id: runTool.id, label: "Recipe A v3", output_folder: `/simulations/${simId}` });
    expect(queued.inputs).toEqual([
      { name: "layout", version_id: inp.layout.id, sha256: inp.layout.sha256 },
      { name: "material", version_id: inp.material.id, sha256: inp.material.sha256 },
      { name: "recipe", version_id: inp.recipe.id, sha256: inp.recipe.sha256 },
    ]);
    expect((await call(s.base, "GET", `/api/v1/simulations/${simId}/results`, { as: w.as })).status).toBe(409);

    // The job-worker runs it; the workbench event stream carries status and the committed outputs.
    const events = readSse(`${s.base}/api/v1/workbenches/${w.id}/events`, {
      as: w.as, timeoutMs: 20_000,
      stop: (evs) => evs.filter((e) => e.event.type === "file_version_created").length >= 2 && evs.some((e) => e.event.type === "job_status_changed" && (e.event.data as any)?.status === "succeeded"),
    });
    await new Promise((r) => setTimeout(r, 200)); // the stream starts at the newest event
    const done = await drive(w, simId, terminal);
    expect(done).toMatchObject({ status: "succeeded", progress: 1, simulator_version: "mock-1.0.0", error: null });
    const stream = await events;
    const created = stream.events.filter((e) => e.event.type === "file_version_created").map((e) => e.event.data as any);
    expect(created.map((c) => c.path).sort()).toEqual([`/simulations/${simId}/result.json`, `/simulations/${simId}/timeseries.csv`]);
    expect(created.every((c) => c.provenance.kind === "simulation_run" && c.provenance.ref === simId)).toBe(true);
    expect(stream.events.some((e) => e.event.type === "job_status_changed" && (e.event.data as any).job_id === jobId && (e.event.data as any).status === "succeeded")).toBe(true);

    // Run 2: the agent polls again and retrieves the results.
    const resultsRun = agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => {
      const before = toolResults(r).length;
      if (before === 2) return callTool("get_simulation_status", { simulation_id: simId });
      if (before === 3) return callTool("get_simulation_results", { simulation_id: simId });
      return { content: [{ type: "text", text: "Here are the results." }] };
    }));
    const run2 = await chat.sendMessage(w.userId, session.id!, "Is it done?", "sim-test", []);
    expect(await executeRun(deps(resultsRun), run2.id!)).toMatchObject({ status: "succeeded" });
    const run2Tools = (await s.pool.query("SELECT tool_id, status, result_summary FROM tool_executions WHERE agent_run_id=$1 ORDER BY started_at", [run2.id])).rows;
    expect(JSON.parse(run2Tools[0].result_summary.text)).toMatchObject({ simulation_id: simId, status: "succeeded", progress: 1, simulator_version: "mock-1.0.0" });
    const toolResultsOut = JSON.parse(run2Tools[1].result_summary.text);
    expect(toolResultsOut.simulator_version).toBe("mock-1.0.0");
    expect(toolResultsOut.outputs.map((o: any) => o.path)).toEqual([`/simulations/${simId}/result.json`, `/simulations/${simId}/timeseries.csv`]);

    // The same files through the API: results, the File Explorer's folder listing, verified bytes.
    const results = (await call(s.base, "GET", `/api/v1/simulations/${simId}/results`, { as: w.as })).json;
    expect(results.outputs).toHaveLength(2);
    const root = (await call(s.base, "GET", `/api/v1/workbenches/${w.id}/files`, { as: w.as })).json;
    const sims = root.folders.find((f: any) => f.path === "/simulations");
    const listing = (await call(s.base, "GET", `/api/v1/workbenches/${w.id}/files?folder_id=${sims.id}`, { as: w.as })).json;
    const folder = listing.folders.find((f: any) => f.name === simId);
    const files = (await call(s.base, "GET", `/api/v1/workbenches/${w.id}/files?folder_id=${folder.id}`, { as: w.as })).json.files;
    expect(files.map((f: any) => f.name).sort()).toEqual(["result.json", "timeseries.csv"]);
    const resultJson = results.outputs.find((o: any) => o.name === "result.json");
    const bytes = Buffer.from(await (await fetch(`${s.base}/api/v1/files/${resultJson.file_id}/versions/${resultJson.id}/content`, { headers: { "x-dev-user": w.as } })).arrayBuffer());
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(resultJson.sha256);
    expect(JSON.parse(bytes.toString("utf8"))).toBeTruthy();
    expect(resultJson.provenance).toMatchObject({ kind: "simulation_run", ref: simId });

    // AC-10: from an output version (default depth): simulation run, pinned inputs and hashes, tool execution, agent run, snapshot.
    const graph = (await call(s.base, "GET", `/api/v1/lineage/files/${resultJson.id}`, { as: w.as })).json;
    const node = (key: string) => graph.nodes.find((n: any) => n.key === key);
    const simNode = node(`simulation_run:${simId}`);
    expect(simNode.attributes).toMatchObject({ simulator_version: "mock-1.0.0", job_id: jobId, status: "succeeded", parameters: { detail: "detailed", mock_duration_s: 0.3 } });
    expect(simNode.attributes.inputs).toEqual(queued.inputs);
    for (const v of [inp.layout, inp.recipe, inp.material]) expect(node(`file_version:${v.id}`).attributes).toMatchObject({ sha256: v.sha256, version: 1 });
    expect(node(`file_version:${recipeV2.id}`)).toBeUndefined();
    expect(node(`tool_execution:${runTool.id}`).attributes).toMatchObject({ tool_id: "run_simulation", tool_version: "1.0.0" });
    expect(node(`agent_run:${run1.id}`)).toBeTruthy();
    const snapshot = graph.nodes.find((n: any) => n.entity_type === "agent_config_version");
    expect(snapshot.id).toBe(run1.agent_config_version_id);
    const edges = graph.edges.map((e: any) => `${e.source} ${e.relation} ${e.target}`);
    expect(edges).toEqual(expect.arrayContaining([
      `file_version:${resultJson.id} generated_by simulation_run:${simId}`,
      `simulation_run:${simId} used file_version:${inp.layout.id}`,
      `simulation_run:${simId} used file_version:${inp.recipe.id}`,
      `simulation_run:${simId} used file_version:${inp.material.id}`,
      `tool_execution:${runTool.id} invoked simulation_run:${simId}`,
      `tool_execution:${runTool.id} executed_in agent_run:${run1.id}`,
      `agent_run:${run1.id} configured_by agent_config_version:${snapshot.id}`,
    ]));
    expect(graph.truncated).toBe(false);
    // From the simulation run: its outputs too.
    const simGraph = (await call(s.base, "GET", `/api/v1/lineage/simulations/${simId}`, { as: w.as })).json;
    expect(simGraph.edges.filter((e: any) => e.relation === "generated_by").map((e: any) => e.source).sort()).toEqual(results.outputs.map((o: any) => `file_version:${o.id}`).sort());
    // Another member of the workbench sees the simulation run and its inputs, but the private chat's tool execution and
    // agent run are redacted references, not expanded (ADR-020; PR-3.2), so the snapshot isn't reached through them.
    const colleague = unique("colleague");
    const colleagueId = (await call(s.base, "GET", "/api/v1/me", { as: colleague })).json.id;
    await s.pool.query("INSERT INTO workbench_members(workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $3)", [w.id, colleagueId, w.userId]);
    const seen = (await call(s.base, "GET", `/api/v1/lineage/files/${resultJson.id}`, { as: colleague })).json;
    expect(seen.nodes.find((n: any) => n.key === `simulation_run:${simId}`)).toMatchObject({ node: "visible" });
    expect(seen.nodes.filter((n: any) => n.entity_type === "tool_execution" || n.entity_type === "agent_run").map((n: any) => n.node)).toEqual(["redacted"]);
    expect(seen.nodes.some((n: any) => n.key === `tool_execution:${runTool.id}` || n.key === `agent_run:${run1.id}` || n.entity_type === "agent_config_version")).toBe(false);
    expect(JSON.stringify(seen)).not.toContain(runTool.id);
    // Another user (not a member) sees nothing.
    expect((await call(s.base, "GET", `/api/v1/simulations/${simId}`, { as: unique("stranger") })).status).toBe(404);
    expect((await call(s.base, "GET", `/api/v1/lineage/simulations/${simId}`, { as: unique("stranger") })).status).toBe(404);
    expect((await call(s.base, "GET", `/api/v1/jobs/${jobId}`, { as: w.as })).json).toMatchObject({ id: jobId, type: "simulation", status: "succeeded", simulation_id: simId, agent_run_id: run1.id });
    expect((await call(s.base, "GET", `/api/v1/workbenches/${w.id}/jobs?agent_run_id=${run1.id}`, { as: w.as })).json.map((j: any) => j.id)).toEqual([jobId]);
  });

  it("keeps the run's workbench boundary: another workbench's input version or simulation is not_found", async () => {
    const a = await workbench();
    const b = await workbench();
    const inp = await inputs(a);
    const theirs = (await submit(a, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    const runTool = simulationTool("run_simulation", { simulations: new Simulations(s.pool), pool: s.pool, userId: b.userId, workbenchId: b.id });
    const statusTool = simulationTool("get_simulation_status", { simulations: new Simulations(s.pool), pool: s.pool, userId: a.userId, workbenchId: b.id });
    const attempt = await runTool.execute({ inputs: inp.list, parameters: {} }, { toolCallId: "x", signal: undefined });
    expect(attempt).toMatchObject({ isError: true, details: { code: "not_found" } });
    expect(await statusTool.execute({ simulation_id: theirs.id }, { toolCallId: "y", signal: undefined })).toMatchObject({ isError: true, details: { code: "not_found" } });
    await drive(a, theirs.id, terminal);
  });
});

describe("submitSimulation (API)", () => {
  it("validates against the simulator's capabilities, enforces roles and replays with the same Idempotency-Key", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    expect((await submit(w, { inputs: inp.list, parameters: { mock_duration_s: "slow" } })).json).toMatchObject({ code: "validation_failed", details: { field: "parameters" } });
    expect((await submit(w, { inputs: inp.list.slice(0, 2), parameters: {} })).json).toMatchObject({ code: "validation_failed", details: { missing: ["material"] } });
    expect((await submit(w, { inputs: [...inp.list, { name: "mesh", version_id: inp.layout.id }], parameters: {} })).json).toMatchObject({ code: "validation_failed", details: { unknown: ["mesh"] } });
    const text = await upload(w, "/inputs/notes.txt", "not json");
    expect((await submit(w, { inputs: [{ name: "layout", version_id: text.id }, ...inp.list.slice(1)], parameters: {} })).status).toBe(422);
    const other = await workbench();
    const foreign = await inputs(other);
    expect((await submit(w, { inputs: [{ name: "layout", version_id: foreign.layout.id }, ...inp.list.slice(1)], parameters: {} })).status).toBe(404);

    // A viewer can read but not submit (PR-1.4).
    const viewer = unique("viewer");
    const viewerId = (await call(s.base, "GET", "/api/v1/me", { as: viewer })).json.id;
    await s.pool.query("INSERT INTO workbench_members(workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3)", [w.id, viewerId, w.userId]);
    expect((await call(s.base, "POST", "/api/v1/simulations", { as: viewer, body: { workbench_id: w.id, inputs: inp.list, parameters: {} } })).status).toBe(403);

    const key = { "idempotency-key": `sim-${uuidv7()}` };
    const first = await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 }, output_folder: "/runs/a" }, key);
    expect(first.status).toBe(202);
    expect(first.json).toMatchObject({ status: "queued", output_folder: "/runs/a", agent_run_id: null });
    const replay = await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 }, output_folder: "/runs/a" }, key);
    expect(replay.status).toBe(202);
    expect(replay.json.id).toBe(first.json.id);
    const reused = await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 1 }, output_folder: "/runs/a" }, key);
    expect(reused.json).toMatchObject({ code: "idempotency_key_reused", details: { fields: ["parameters"] } });
    expect((await s.pool.query("SELECT count(*)::int AS n FROM simulation_runs WHERE workbench_id=$1", [w.id])).rows[0].n).toBe(1);
    expect((await simulation({ ...w, as: viewer }, first.json.id)).json.status).toBe("queued"); // viewers monitor

    const done = await drive(w, first.json.id, terminal);
    expect(done.status).toBe("succeeded");
    expect((await call(s.base, "GET", `/api/v1/simulations/${first.json.id}/results`, { as: w.as })).json.outputs.map((o: any) => o.path)).toEqual(["/runs/a/result.json"]);
  });

  it("answers 503 simulator_unavailable before the job-worker has reported the simulator's capabilities", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const saved = (await s.pool.query("DELETE FROM simulator_capabilities RETURNING *")).rows;
    try {
      expect((await submit(w, { inputs: inp.list, parameters: {} })).json).toMatchObject({ code: "simulator_unavailable", retryable: true });
    } finally {
      await worker().refreshCapabilities(true);
    }
    expect(saved).toHaveLength(1);
  });
});

describe("cancel and failure fixtures: terminal states and structured errors (AR-6.3)", () => {
  it("fails with the simulator's structured error (solver_diverged), and results are refused", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0.1, mock_failure: "solver_diverged" } })).json;
    const done = await drive(w, sim.id, terminal);
    expect(done).toMatchObject({ status: "failed", failure_code: "simulator_failure", error: { category: "simulator_failure", code: "solver_diverged", retryable: false } });
    expect((await call(s.base, "GET", `/api/v1/simulations/${sim.id}/results`, { as: w.as })).json).toMatchObject({ code: "conflict", details: { status: "failed" } });
    const tools = { simulations: new Simulations(s.pool), pool: s.pool, userId: w.userId, workbenchId: w.id };
    expect(JSON.parse((await simulationTool("get_simulation_status", tools).execute({ simulation_id: sim.id }, { toolCallId: "a", signal: undefined })).text))
      .toMatchObject({ status: "failed", error: { category: "simulator_failure", code: "solver_diverged" } });
    expect(await simulationTool("get_simulation_results", tools).execute({ simulation_id: sim.id }, { toolCallId: "b", signal: undefined })).toMatchObject({ isError: true, details: { code: "validation_failed" } });
    expect((await s.pool.query("SELECT count(*)::int AS n FROM file_versions WHERE created_by_kind='simulation_run' AND created_by_ref=$1", [sim.id])).rows[0].n).toBe(0);
  });

  it("fails with timeout when the run exceeds timeout_s", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 5 } })).json;
    const done = await drive(w, sim.id, terminal, worker({ timeoutSeconds: 1 }));
    expect(done).toMatchObject({ status: "failed", failure_code: "timeout", error: { category: "timeout", code: "timeout" } });
  });

  it("resubmits a transient infrastructure failure up to max_attempts, then fails (AR-6.4)", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0, mock_failure: "worker_lost" } })).json;
    const done = await drive(w, sim.id, terminal);
    expect(done).toMatchObject({ status: "failed", failure_code: "infrastructure", error: { category: "infrastructure", code: "worker_lost" } });
    expect((await call(s.base, "GET", `/api/v1/jobs/${sim.job_id}`, { as: w.as })).json.attempt).toBe(3);
  });

  it("fails without committing anything when an artefact fails its SHA-256 check", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const corrupting: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!String(input).includes("/artifacts/")) return res;
      const bytes = Buffer.from(await res.arrayBuffer());
      bytes[0] = bytes[0]! ^ 0xff;
      return new Response(bytes, { status: res.status, headers: res.headers });
    };
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    const done = await drive(w, sim.id, terminal, worker({ simulator: client({ fetch: corrupting }) }));
    expect(done).toMatchObject({ status: "failed", error: { code: "checksum_mismatch" } });
    expect((await s.pool.query("SELECT count(*)::int AS n FROM file_versions WHERE created_by_kind='simulation_run' AND created_by_ref=$1", [sim.id])).rows[0].n).toBe(0);
  });

  it("cancels a queued simulation at once, and a running one through the simulator; a terminal one is run_terminal", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const queued = (await submit(w, { inputs: inp.list, parameters: {} })).json;
    const cancelled = await call(s.base, "POST", `/api/v1/simulations/${queued.id}/cancel`, { as: w.as });
    expect(cancelled.status).toBe(202);
    expect(cancelled.json).toMatchObject({ status: "cancelled", cancel_requested: true, cancel_status: "accepted", error: { category: "cancelled" } });

    const running = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, running.id, (x) => x.status === "running");
    const requested = await call(s.base, "POST", `/api/v1/jobs/${running.job_id}/cancel`, { as: w.as });
    expect(requested.json).toMatchObject({ status: "running", cancel_requested: true, cancel_status: "pending" });
    const done = await drive(w, running.id, terminal);
    expect(done).toMatchObject({ status: "cancelled", cancel_status: "accepted", error: { category: "cancelled", code: "cancelled" } });
    expect((await call(s.base, "POST", `/api/v1/simulations/${running.id}/cancel`, { as: w.as })).json).toMatchObject({ code: "run_terminal" });
  });

  it("records a refused cancel (not_cancellable): the simulation keeps running and finishes", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 2, mock_ignore_cancel: true } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    expect((await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: w.as })).status).toBe(202);
    await drive(w, sim.id, (x) => x.cancel_status === "rejected");
    expect((await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: w.as })).json).toMatchObject({ code: "not_cancellable" });
    expect(await drive(w, sim.id, terminal)).toMatchObject({ status: "succeeded", cancel_requested: true, cancel_status: "rejected" });
  });

  it("refuses to cancel a submitted simulation when the simulator has no cancel capability (ADR-024)", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const real = client();
    const noCancel: Simulator = { ...real, capabilities: async () => ({ ...await real.capabilities(), supports_cancel: false }), submit: (r) => real.submit(r), status: (id) => real.status(id), cancel: () => { throw new Error("cancel must not be called"); }, results: (id) => real.results(id), artifact: (id, a) => real.artifact(id, a), release: (id) => real.release(id) };
    const limited = worker({ simulator: noCancel });
    await limited.refreshCapabilities(true);
    try {
      const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 1 } })).json;
      await drive(w, sim.id, (x) => x.status === "running", limited);
      const refused = await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: w.as });
      expect(refused.status).toBe(409);
      expect(refused.json).toMatchObject({ code: "not_cancellable", message: expect.stringContaining("will continue") });
      expect(await drive(w, sim.id, terminal, limited)).toMatchObject({ status: "succeeded" });
    } finally {
      await worker().refreshCapabilities(true);
    }
  });

  it("reports a run the simulator lost on restart as failed: simulation service restarted; job lost", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    await stopSimulator();
    await startSimulator(simPort); // in-memory store: the run is gone
    expect(await drive(w, sim.id, terminal)).toMatchObject({ status: "failed", error: { category: "infrastructure", code: "job_lost", message: "simulation service restarted; job lost" } });
  });
});

describe("D-06: cancelling an agent run with active simulations", () => {
  /** A run that submits a long simulation, then streams slowly so the test can cancel it mid-run. */
  async function runWithSimulation(w: Bench) {
    const inp = await inputs(w);
    const model = agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => {
      if (toolResults(r).length === 0) return callTool("run_simulation", { inputs: inp.list, parameters: { mock_duration_s: 30 } });
      return { content: [{ type: "text", text: "Waiting for the simulation. ".repeat(40) }] };
    }, { delayMs: 25, chunkSize: 1 }));
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "Run it", "d06", []);
    const outcome = executeRun(deps(model), run.id!);
    const job = await waitFor(async () => (await s.pool.query("SELECT id FROM jobs WHERE agent_run_id=$1", [run.id])).rows[0]);
    const simId = (await s.pool.query("SELECT id FROM simulation_runs WHERE job_id=$1", [job.id])).rows[0].id as string;
    await drive(w, simId, (x) => x.status === "running");
    return { runId: run.id!, simId, jobId: job.id as string, outcome };
  }

  it("keeps the simulations running by default (and with cancel_simulations=false); each can still be cancelled on its own afterwards", async () => {
    const w = await workbench();
    const r = await runWithSimulation(w);
    const cancel = await call(s.base, "POST", `/api/v1/agent-runs/${r.runId}/cancel`, { as: w.as }); // no body: the default
    expect(cancel.status).toBe(202);
    expect(cancel.json).toMatchObject({ id: r.runId, cancel_requested: true, simulations: [{ simulation_id: r.simId, job_id: r.jobId, outcome: "kept_running" }] });
    expect(await r.outcome).toMatchObject({ status: "cancelled" });
    const still = await drive(w, r.simId, (x) => x.status === "running");
    expect(still).toMatchObject({ cancel_requested: false });

    const explicit = await runWithSimulation(w);
    expect((await call(s.base, "POST", `/api/v1/agent-runs/${explicit.runId}/cancel`, { as: w.as, body: { cancel_simulations: false } })).json.simulations)
      .toEqual([{ simulation_id: explicit.simId, job_id: explicit.jobId, outcome: "kept_running" }]);
    expect(await explicit.outcome).toMatchObject({ status: "cancelled" });

    // Cancelled on its own later.
    for (const id of [r.simId, explicit.simId]) {
      expect((await call(s.base, "POST", `/api/v1/simulations/${id}/cancel`, { as: w.as })).status).toBe(202);
      expect(await drive(w, id, terminal)).toMatchObject({ status: "cancelled", cancel_status: "accepted" });
    }
  });

  it("stops the run's active simulations through the job cancel path with cancel_simulations=true", async () => {
    const w = await workbench();
    const r = await runWithSimulation(w);
    const cancel = await call(s.base, "POST", `/api/v1/agent-runs/${r.runId}/cancel`, { as: w.as, body: { cancel_simulations: true } });
    expect(cancel.status).toBe(202);
    expect(cancel.json.simulations).toEqual([{ simulation_id: r.simId, job_id: r.jobId, outcome: "cancel_requested" }]);
    expect((await call(s.base, "GET", `/api/v1/jobs/${r.jobId}`, { as: w.as })).json).toMatchObject({ cancel_requested: true, cancel_status: "pending" });
    expect(await r.outcome).toMatchObject({ status: "cancelled" });
    expect(await drive(w, r.simId, terminal)).toMatchObject({ status: "cancelled", cancel_status: "accepted", error: { category: "cancelled" } });
    expect((await call(s.base, "POST", `/api/v1/agent-runs/${r.runId}/cancel`, { as: w.as, body: { cancel_simulations: "yes" } })).status).toBe(422);
  });
});

/** The real client's methods, some replaced (fault injection for the review cases). */
function fake(overrides: Partial<Simulator>, real: Simulator = client()): Simulator {
  return {
    capabilities: () => real.capabilities(), submit: (r) => real.submit(r), status: (id) => real.status(id), cancel: (id) => real.cancel(id),
    results: (id) => real.results(id), artifact: (id, a) => real.artifact(id, a), release: (id) => real.release(id), ...overrides,
  };
}
const unreachable = () => new SimulatorError(0, { category: "infrastructure", code: "simulator_unreachable", message: "injected", retryable: true });
const jobRow = async (jobId: string) => (await s.pool.query("SELECT * FROM jobs WHERE id = $1", [jobId])).rows[0];

describe("job-worker robustness (ticket 22 review)", () => {
  it("retries a submit whose response was lost with the same Idempotency-Key, so the simulator keeps one run", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const keys: string[] = [];
    const runs: string[] = [];
    const real = client();
    const dropping = fake({
      submit: async (r) => {
        keys.push(r.idempotencyKey);
        const run = await real.submit(r);
        runs.push(run.run_id);
        if (runs.length === 1) throw unreachable(); // accepted, but the answer never arrives
        return run;
      },
    }, real);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    const done = await drive(w, sim.id, terminal, worker({ simulator: dropping, backoffBaseMs: 1 }));
    expect(done.status).toBe("succeeded");
    expect(new Set(keys)).toEqual(new Set([`${sim.job_id}.1`]));
    expect(keys.length).toBe(2);
    expect(new Set(runs).size).toBe(1); // the retry was answered with the run first accepted
    expect((await jobRow(sim.job_id)).attempt).toBe(1);
  });

  it("returns the same simulation when a submit with the same key is retried after its stored result was lost", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const key = `sim-crash-${uuidv7()}`;
    const body = { inputs: inp.list, parameters: { mock_duration_s: 0 } };
    const first = await submit(w, body, { "idempotency-key": key });
    // As if the API crashed after the job committed and before the idempotency result was stored.
    await s.pool.query("DELETE FROM idempotency_keys WHERE key = $1", [key]);
    const retry = await submit(w, body, { "idempotency-key": key });
    expect(retry.status).toBe(202);
    expect(retry.json.id).toBe(first.json.id);
    await s.pool.query("DELETE FROM idempotency_keys WHERE key = $1", [key]);
    expect((await submit(w, { ...body, parameters: { mock_duration_s: 1 } }, { "idempotency-key": key })).json).toMatchObject({ code: "idempotency_key_reused" });
    expect((await s.pool.query("SELECT count(*)::int AS n FROM simulation_runs WHERE workbench_id = $1", [w.id])).rows[0].n).toBe(1);
    await drive(w, first.json.id, terminal);
  });

  it("fences a job-worker whose lease was taken over: it writes nothing and never releases the new owner's lease", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    let openA!: () => void;
    let openB!: () => void;
    const gateA = new Promise<void>((r) => { openA = r; });
    const gateB = new Promise<void>((r) => { openB = r; });
    const real = client();
    const logA: string[] = [];
    // A's status read stalls; then it reports progress, which A must not write.
    const a = worker({ simulator: fake({ status: async (id) => { await gateA; return { ...(await real.status(id)), status: "running", progress: 0.99 }; } }, real), log: (_l, msg) => logA.push(msg) });
    const b = worker({ simulator: fake({ status: async (id) => { await gateB; return real.status(id); } }, real) });
    const passA = a.runCycle();
    await waitFor(async () => (await jobRow(sim.job_id)).lease_owner);
    const ownerA = (await jobRow(sim.job_id)).lease_owner;
    expect(await b.runCycle()).toBe(0); // leased: not B's
    await s.pool.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [sim.job_id]); // A's lease lapses
    const passB = b.runCycle();
    const ownerB = await waitFor(async () => { const o = (await jobRow(sim.job_id)).lease_owner; return o && o !== ownerA ? o : undefined; });
    openA();
    await passA;
    expect(logA).toContain("simulation lease lost; another job-worker continues");
    const during = await jobRow(sim.job_id);
    expect(during).toMatchObject({ status: "running", lease_owner: ownerB });
    expect(during.progress).not.toBe(0.99);
    expect(during.lease_until.getTime()).toBeGreaterThan(Date.now());
    expect((await s.pool.query("SELECT count(*)::int AS n FROM file_versions WHERE created_by_ref = $1", [sim.id])).rows[0].n).toBe(0);
    openB();
    await passB;
    expect((await jobRow(sim.job_id)).lease_owner).toBeNull();
    expect((await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: w.as })).status).toBe(202);
    await drive(w, sim.id, terminal);
  });

  it("backs off through a simulator outage and fails with simulator_unavailable; the deadline holds during an outage; a stuck job doesn't starve others", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const down = fake({ status: async () => { throw unreachable(); } });
    const outage = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, outage.id, (x) => x.status === "running");
    const failed = await drive(w, outage.id, terminal, worker({ simulator: down, maxTransientFailures: 3, backoffBaseMs: 1 }));
    expect(failed).toMatchObject({ status: "failed", failure_code: "infrastructure", error: { code: "simulator_unavailable" } });

    const late = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, late.id, (x) => x.status === "running");
    await s.pool.query("UPDATE jobs SET timeout_at = now() - interval '1 second' WHERE id = $1", [late.job_id]);
    expect(await drive(w, late.id, terminal, worker({ simulator: down, maxTransientFailures: 100 }))).toMatchObject({ status: "failed", error: { category: "timeout", code: "timeout" } });

    const stuck = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, stuck.id, (x) => x.status === "running");
    const stuckRun = (await s.pool.query("SELECT simulator_run_id FROM simulation_runs WHERE id = $1", [stuck.id])).rows[0].simulator_run_id;
    const partial = fake({ status: async (id) => { if (id === stuckRun) throw unreachable(); return client().status(id); } });
    const fine = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    expect((await drive(w, fine.id, terminal, worker({ simulator: partial, batch: 1, maxTransientFailures: 100, backoffBaseMs: 60_000 }))).status).toBe("succeeded");
    expect((await jobRow(stuck.job_id))).toMatchObject({ status: "running", transient_failures: 1 });
    await call(s.base, "POST", `/api/v1/simulations/${stuck.id}/cancel`, { as: w.as });
    await s.pool.query("UPDATE jobs SET next_attempt_at = NULL WHERE id = $1", [stuck.job_id]);
    await drive(w, stuck.id, terminal);
  });

  it("re-authorises the submitter when the job starts (I-6)", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const editor = unique("editor");
    const editorId = (await call(s.base, "GET", "/api/v1/me", { as: editor })).json.id;
    await s.pool.query("INSERT INTO workbench_members(workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $3)", [w.id, editorId, w.userId]);
    const requestId = unique("submit-req");
    const sim = (await call(s.base, "POST", "/api/v1/simulations", { as: editor, body: { workbench_id: w.id, inputs: inp.list, parameters: {} }, headers: { "x-request-id": requestId } })).json;
    await s.pool.query("UPDATE workbench_members SET role = 'viewer' WHERE workbench_id = $1 AND user_id = $2", [w.id, editorId]);
    expect(await drive(w, sim.id, terminal)).toMatchObject({ status: "failed", error: { category: "access_revoked", code: "submit_not_authorized" } });
    // AR-13.4 (ticket 24): the job-worker's refusal is an authorisation denial for the submitter, with the submit's request ID.
    const denied = (await s.pool.query("SELECT actor_user_id, outcome, workbench_id, resource_id, details FROM audit_events WHERE request_id = $1 AND action = 'authorization.denied'", [requestId])).rows;
    expect(denied).toMatchObject([{ actor_user_id: editorId, outcome: "denied", workbench_id: w.id, resource_id: sim.id, details: { stage: "submit", code: "forbidden", denied_action: "simulation.submit" } }]);
  });

  it("re-authorises the submitter when the outputs commit, and records the refusal at that stage (ticket 24)", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const editor = unique("editor");
    const editorId = (await call(s.base, "GET", "/api/v1/me", { as: editor })).json.id;
    await s.pool.query("INSERT INTO workbench_members(workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $3)", [w.id, editorId, w.userId]);
    const requestId = unique("commit-req");
    const sim = (await call(s.base, "POST", "/api/v1/simulations", { as: editor, body: { workbench_id: w.id, inputs: inp.list, parameters: { mock_duration_s: 0 } }, headers: { "x-request-id": requestId } })).json;
    // The remote run has been submitted and has finished; the submitter is demoted while its outputs download.
    let demoted = false;
    const demoting = fake({ artifact: async (id, a) => {
      if (!demoted) { demoted = true; await s.pool.query("UPDATE workbench_members SET role = 'viewer' WHERE workbench_id = $1 AND user_id = $2", [w.id, editorId]); }
      return client().artifact(id, a);
    } });
    expect(await drive(w, sim.id, terminal, worker({ simulator: demoting }))).toMatchObject({ status: "failed", error: { category: "access_revoked" } });
    expect(demoted).toBe(true);
    const denied = (await s.pool.query("SELECT actor_user_id, details FROM audit_events WHERE request_id = $1 AND action = 'authorization.denied'", [requestId])).rows;
    expect(denied).toMatchObject([{ actor_user_id: editorId, details: { stage: "output_commit", code: "forbidden", denied_action: "file.write" } }]);
    expect((await s.pool.query("SELECT count(*)::int AS n FROM file_versions WHERE created_by_ref = $1", [sim.id])).rows[0].n).toBe(0);
  });

  it("refuses outputs over the file limit from the manifest, and stops reading a download past its declared size", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    let downloads = 0;
    const counting = fake({ artifact: (id, a) => { downloads++; return client().artifact(id, a); } });
    const big = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    expect(await drive(w, big.id, terminal, worker({ simulator: counting, maxOutputBytes: 10 }))).toMatchObject({ status: "failed", error: { code: "output_too_large" } });
    expect(downloads).toBe(0);

    const padding: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!String(input).includes("/artifacts/")) return res;
      const bytes = Buffer.concat([Buffer.from(await res.arrayBuffer()), Buffer.alloc(1 << 20)]);
      return new Response(bytes, { status: res.status, headers: { "digest-sha256": res.headers.get("digest-sha256") ?? "" } });
    };
    const long = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    expect(await drive(w, long.id, terminal, worker({ simulator: client({ fetch: padding }) }))).toMatchObject({ status: "failed", error: { code: "size_mismatch" } });
    expect((await s.pool.query("SELECT count(*)::int AS n FROM file_versions WHERE created_by_ref = $1", [long.id])).rows[0].n).toBe(0);
  });

  it("publishes a later cancel refusal and the API's own cancel of a queued job on the workbench stream", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const stream = readSse(`${s.base}/api/v1/workbenches/${w.id}/events`, {
      as: w.as, timeoutMs: 20_000,
      stop: (evs) => evs.some((e) => (e.event.data as any)?.cancel_status === "rejected") && evs.some((e) => (e.event.data as any)?.status === "cancelled"),
    });
    await new Promise((r) => setTimeout(r, 200));
    const stubborn = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 2, mock_ignore_cancel: true } })).json;
    await drive(w, stubborn.id, (x) => x.status === "running");
    await call(s.base, "POST", `/api/v1/simulations/${stubborn.id}/cancel`, { as: w.as });
    await drive(w, stubborn.id, (x) => x.cancel_status === "rejected");
    const queued = (await submit(w, { inputs: inp.list, parameters: {} })).json;
    expect((await call(s.base, "POST", `/api/v1/simulations/${queued.id}/cancel`, { as: w.as })).json.status).toBe("cancelled");
    const events = (await stream).events.map((e) => e.event.data as any);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ simulation_id: stubborn.id, cancel_status: "rejected" }),
      expect.objectContaining({ simulation_id: queued.id, status: "cancelled" }),
    ]));
    await drive(w, stubborn.id, terminal);
  });

  it("ends a workbench stream when the account is disabled or the membership is revoked", async () => {
    const w = await workbench();
    const viewer = unique("watcher");
    const viewerId = (await call(s.base, "GET", "/api/v1/me", { as: viewer })).json.id;
    await s.pool.query("INSERT INTO workbench_members(workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3)", [w.id, viewerId, w.userId]);
    const events = new WorkbenchEvents(s.redis);
    for (const revoke of [
      () => s.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [viewerId]),
      () => s.pool.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [w.id, viewerId]),
    ]) {
      const stream = readSse(`${s.base}/api/v1/workbenches/${w.id}/events`, { as: viewer, timeoutMs: 10_000 });
      await new Promise((r) => setTimeout(r, 200));
      await revoke();
      await events.publish(w.id, "job_status_changed", { job_id: uuidv7(), status: "running" });
      const result = await stream;
      expect(result).toMatchObject({ status: 200, serverClosed: true, events: [] });
      await s.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [viewerId]);
    }
  });

  it("D-06 cancels run their reads in the run cancel's transaction, so concurrent cancels never wait for a second connection", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const one = new pg.Pool({ connectionString: inject("databaseUrl"), max: 1 });
    try {
      const chatOne = new Chat(one, noQueue);
      const simsOne = new Simulations(one);
      const runs = [];
      for (let i = 0; i < 2; i++) {
        const session = await chat.createSession(w.userId, w.id, undefined);
        const run = await chat.sendMessage(w.userId, session.id!, "simulate", "pool", []);
        await s.pool.query("UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = $1", [run.id]);
        const sim = await new Simulations(s.pool).submit(w.userId, { workbenchId: w.id, inputs: inp.list, parameters: {} }, { agentRunId: run.id! });
        runs.push({ runId: run.id!, simId: sim.id! });
      }
      const cancels = runs.map(async ({ runId }) => {
        let outcomes: Awaited<ReturnType<Simulations["forRunCancel"]>> = [];
        await chatOne.cancelRun(w.userId, runId, async (tx) => { outcomes = await simsOne.forRunCancel(w.userId, runId, true, tx); });
        return outcomes;
      });
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("deadlocked on the pool")), 5_000));
      const results = (await Promise.race([Promise.all(cancels), timeout])) as Awaited<ReturnType<Simulations["forRunCancel"]>>[];
      expect(results.map((r) => r.map((o) => o.outcome))).toEqual([["cancelled"], ["cancelled"]]);
      for (const { runId } of runs) await s.pool.query("UPDATE agent_runs SET status = 'cancelled', ended_at = now() WHERE id = $1", [runId]);
    } finally {
      await one.end();
    }
  });
});

describe("job-worker recovery (ticket 22 review, round 2)", () => {
  it("R2-1: a cancel after a send with an unknown outcome resolves the run with the same key, then cancels it (independent and D-06)", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const real = client();
    const accepted = new Map<string, string>(); // idempotency key -> run first accepted
    let dropping = true;
    const lossy = fake({
      submit: async (r) => {
        const run = await real.submit(r);
        if (!accepted.has(r.idempotencyKey)) accepted.set(r.idempotencyKey, run.run_id);
        if (dropping) throw unreachable();
        return run;
      },
    }, real);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const agentRun = await chat.sendMessage(w.userId, session.id!, "simulate", "r2-1", []);
    await s.pool.query("UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = $1", [agentRun.id]);
    const own = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    const linked = await new Simulations(s.pool).submit(w.userId, { workbenchId: w.id, inputs: inp.list, parameters: { mock_duration_s: 30 } }, { agentRunId: agentRun.id! });
    const lossyWorker = worker({ simulator: lossy, backoffBaseMs: 60_000, maxTransientFailures: 100 });
    for (const id of [own.job_id, linked.job_id!]) await waitFor(async () => { await lossyWorker.runCycle(); return (await jobRow(id)).attempt === 1 && accepted.has(`${id}.1`); });

    const cancelled = await call(s.base, "POST", `/api/v1/simulations/${own.id}/cancel`, { as: w.as });
    expect(cancelled.json).toMatchObject({ status: "queued", cancel_requested: true, cancel_status: "pending" });
    let outcomes: Awaited<ReturnType<Simulations["forRunCancel"]>> = [];
    await chat.cancelRun(w.userId, agentRun.id!, async (tx) => { outcomes = await new Simulations(s.pool).forRunCancel(w.userId, agentRun.id!, true, tx); });
    expect(outcomes).toEqual([{ simulation_id: linked.id, job_id: linked.job_id, outcome: "cancel_requested" }]);

    dropping = false;
    await s.pool.query("UPDATE jobs SET next_attempt_at = NULL WHERE id = ANY($1::uuid[])", [[own.job_id, linked.job_id]]);
    for (const sim of [own, linked]) {
      expect(await drive(w, sim.id!, terminal, worker({ simulator: lossy }))).toMatchObject({ status: "cancelled", cancel_status: "accepted" });
      const first = accepted.get(`${sim.job_id}.1`)!;
      expect((await s.pool.query("SELECT simulator_run_id FROM simulation_runs WHERE id = $1", [sim.id])).rows[0].simulator_run_id).toBe(first);
    }
    await s.pool.query("UPDATE agent_runs SET status = 'cancelled', ended_at = now() WHERE id = $1", [agentRun.id]);
  });

  it("R2-2: a worker that paused before its POST and lost its lease sends nothing", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const files = new Files(s.pool);
    const paused = { read: async (...args: Parameters<Files["read"]>) => { await gate; return files.read(...args); }, writeMany: files.writeMany.bind(files) } as unknown as Files;
    let posts = 0;
    const counting = fake({ submit: (r) => { posts++; return client().submit(r); } });
    const log: string[] = [];
    const a = worker({ files: paused, simulator: counting, log: (_l, msg) => log.push(msg) });
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    const passA = a.runCycle();
    await waitFor(async () => (await jobRow(sim.job_id)).attempt === 1);
    await s.pool.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [sim.job_id]);
    expect((await drive(w, sim.id, terminal)).status).toBe("succeeded"); // B takes over and finishes
    open();
    await passA;
    expect(posts).toBe(0);
    expect(log).toContain("simulation lease lost; another job-worker continues");
  });

  it("R2-3: a run that succeeded while the worker was away is committed even past the deadline", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0.2 } })).json;
    await worker().runCycle(); // submitted; then the worker is away
    expect((await s.pool.query("SELECT simulator_run_id FROM simulation_runs WHERE id = $1", [sim.id])).rows[0].simulator_run_id).toBeTruthy();
    await new Promise((r) => setTimeout(r, 400)); // finished remotely
    await s.pool.query("UPDATE jobs SET timeout_at = now() - interval '1 second' WHERE id = $1", [sim.job_id]);
    expect(await drive(w, sim.id, terminal)).toMatchObject({ status: "succeeded" });
    expect((await call(s.base, "GET", `/api/v1/simulations/${sim.id}/results`, { as: w.as })).json.outputs).toHaveLength(1);
  });

  it("R2-4: a disabled submitter's job neither starts nor commits outputs", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const member = async () => {
      const as = unique("member");
      const id = (await call(s.base, "GET", "/api/v1/me", { as })).json.id as string;
      await s.pool.query("INSERT INTO workbench_members(workbench_id, user_id, role, added_by) VALUES ($1, $2, 'editor', $3)", [w.id, id, w.userId]);
      return { as, id };
    };
    const early = await member();
    const before = (await call(s.base, "POST", "/api/v1/simulations", { as: early.as, body: { workbench_id: w.id, inputs: inp.list, parameters: {} } })).json;
    await s.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [early.id]);
    expect(await drive(w, before.id, terminal)).toMatchObject({ status: "failed", error: { category: "access_revoked", code: "submit_not_authorized" } });

    const late = await member();
    const during = (await call(s.base, "POST", "/api/v1/simulations", { as: late.as, body: { workbench_id: w.id, inputs: inp.list, parameters: { mock_duration_s: 0.3 } } })).json;
    await drive(w, during.id, (x) => x.status === "running");
    await s.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [late.id]);
    expect(await drive(w, during.id, terminal)).toMatchObject({ status: "failed", error: { category: "access_revoked" } });
    expect((await s.pool.query("SELECT count(*)::int AS n FROM file_versions WHERE created_by_ref = $1", [during.id])).rows[0].n).toBe(0);
  });

  it("R2-5: crash recovery is scoped to user + operation + key across workbenches, names differing fields, and expires", async () => {
    const w = await workbench();
    const other = (await call(s.base, "POST", "/api/v1/workbenches", { as: w.as, body: { name: unique("sim-b") } })).json;
    await ensureDevelopmentConfig(s.pool, other.id, w.userId);
    const b = { ...w, id: other.id as string };
    const [inA, inB] = [await inputs(w), await inputs(b)];
    const key = `sim-scope-${uuidv7()}`;
    const first = await submit(w, { inputs: inA.list, parameters: {} }, { "idempotency-key": key });
    expect(first.status).toBe(202);
    const forget = () => s.pool.query("DELETE FROM idempotency_keys WHERE key = $1", [key]); // the stored result was lost
    await forget();
    const elsewhere = await submit(b, { inputs: inB.list, parameters: {} }, { "idempotency-key": key });
    expect(elsewhere.json).toMatchObject({ code: "idempotency_key_reused", details: { fields: ["inputs", "workbench_id"] } });
    await s.pool.query("UPDATE jobs SET idempotency_expires_at = now() - interval '1 second' WHERE id = $1", [first.json.job_id]);
    await forget();
    const reused = await submit(b, { inputs: inB.list, parameters: {} }, { "idempotency-key": key });
    expect(reused.status).toBe(202);
    expect(reused.json.id).not.toBe(first.json.id);
    await call(s.base, "POST", `/api/v1/simulations/${first.json.id}/cancel`, { as: w.as });
    await call(s.base, "POST", `/api/v1/simulations/${reused.json.id}/cancel`, { as: w.as });
  });

  it("R2-6: an authentication failure while polling is terminal with its cause; a read reset mid-body backs off", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    const rejected = fake({ status: async () => { throw new SimulatorError(401, { category: "authentication", code: "invalid_token", message: "token rotated", retryable: false }); } });
    expect(await drive(w, sim.id, terminal, worker({ simulator: rejected }))).toMatchObject({ status: "failed", failure_code: "authentication", error: { code: "invalid_token" } });

    const resetting: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!String(input).includes("/artifacts/")) return res;
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([123])); c.error(new TypeError("terminated")); } });
      return new Response(body, { status: res.status, headers: res.headers });
    };
    const reset = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    expect(await drive(w, reset.id, terminal, worker({ simulator: client({ fetch: resetting }), maxTransientFailures: 2, backoffBaseMs: 1 })))
      .toMatchObject({ status: "failed", error: { code: "simulator_unavailable", message: expect.stringContaining("simulator_read_failed") } });
  });

  it("R2-9 and R2-10: the run's total output is capped before downloading; a job-list cursor resolves only in the caller's workbench", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { detail: "detailed", mock_duration_s: 0 } })).json;
    expect(await drive(w, sim.id, terminal, worker({ maxRunOutputBytes: 100 }))).toMatchObject({ status: "failed", error: { code: "output_too_large", message: expect.stringContaining("per run") } });

    const other = await workbench();
    const foreign = (await submit(other, { inputs: (await inputs(other)).list, parameters: {} })).json;
    expect((await call(s.base, "GET", `/api/v1/workbenches/${w.id}/jobs?cursor=${foreign.job_id}`, { as: w.as })).json).toMatchObject({ code: "validation_failed" });
    expect((await call(s.base, "GET", `/api/v1/workbenches/${w.id}/jobs?cursor=${uuidv7()}`, { as: w.as })).json).toMatchObject({ code: "validation_failed" });
    const page = await call(s.base, "GET", `/api/v1/workbenches/${w.id}/jobs?cursor=${sim.job_id}`, { as: w.as });
    expect(page.status).toBe(200);
    expect(page.json.map((j: any) => j.id)).not.toContain(sim.job_id);
    await call(s.base, "POST", `/api/v1/simulations/${foreign.id}/cancel`, { as: other.as });
  });
});

describe("ticket 22 review, round 4", () => {
  /** Steps the job until attempt N failed remotely and attempt N+1 is queued but not sent. */
  async function queuedRetry(w: Bench, sim: { id: string; job_id: string }, jobWorker: SimulationWorker) {
    await waitFor(async () => {
      await jobWorker.runCycle();
      const row = (await s.pool.query("SELECT j.attempt, j.submitted_attempt, j.status, s.simulator_run_id FROM jobs j JOIN simulation_runs s ON s.job_id = j.id WHERE j.id = $1", [sim.job_id])).rows[0];
      return row.attempt === 2 && row.submitted_attempt === 1 && row.simulator_run_id === null && row.status === "queued";
    });
  }

  it("cancels a queued retry at once, on a cancellable and a non-cancellable simulator, and through D-06", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    let posts = 0;
    const real = client();
    const counting = (caps?: (c: Awaited<ReturnType<Simulator["capabilities"]>>) => Awaited<ReturnType<Simulator["capabilities"]>>) =>
      fake({ submit: (r) => { posts++; return real.submit(r); }, capabilities: async () => (caps ?? ((c) => c))(await real.capabilities()) }, real);
    const failing = { mock_duration_s: 0, mock_failure: "worker_lost" };

    const one = (await submit(w, { inputs: inp.list, parameters: failing })).json;
    await queuedRetry(w, one, worker({ simulator: counting(), batch: 1 }));
    expect((await call(s.base, "POST", `/api/v1/simulations/${one.id}/cancel`, { as: w.as })).json).toMatchObject({ status: "cancelled", cancel_status: "accepted" });

    const noCancel = worker({ simulator: counting((c) => ({ ...c, supports_cancel: false })), batch: 1 });
    await noCancel.refreshCapabilities(true);
    try {
      const two = (await submit(w, { inputs: inp.list, parameters: failing })).json;
      await queuedRetry(w, two, noCancel);
      const cancelled = await call(s.base, "POST", `/api/v1/simulations/${two.id}/cancel`, { as: w.as });
      expect(cancelled.status).toBe(202);
      expect(cancelled.json).toMatchObject({ status: "cancelled" });
    } finally {
      await worker().refreshCapabilities(true);
    }

    const session = await chat.createSession(w.userId, w.id, undefined);
    const agentRun = await chat.sendMessage(w.userId, session.id!, "simulate", "r4", []);
    await s.pool.query("UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = $1", [agentRun.id]);
    const linked = await new Simulations(s.pool).submit(w.userId, { workbenchId: w.id, inputs: inp.list, parameters: failing }, { agentRunId: agentRun.id! });
    await queuedRetry(w, { id: linked.id!, job_id: linked.job_id! }, worker({ simulator: counting(), batch: 1 }));
    let outcomes: Awaited<ReturnType<Simulations["forRunCancel"]>> = [];
    await chat.cancelRun(w.userId, agentRun.id!, async (tx) => { outcomes = await new Simulations(s.pool).forRunCancel(w.userId, agentRun.id!, true, tx); });
    expect(outcomes).toEqual([{ simulation_id: linked.id, job_id: linked.job_id, outcome: "cancelled" }]);
    await s.pool.query("UPDATE agent_runs SET status = 'cancelled', ended_at = now() WHERE id = $1", [agentRun.id]);

    const posted = posts;
    await worker({ simulator: counting() }).runCycle();
    expect(posts).toBe(posted); // no fresh simulation was launched for any of them
    expect(posted).toBe(3); // one send each, before its remote failure
  });

  it("backs off a failed output commit, keeps the remote run, commits once on recovery, and fails with a structured error when it persists", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const files = new Files(s.pool);
    let failuresLeft = 2;
    const flaky = {
      read: files.read.bind(files),
      writeMany: async (...args: Parameters<Files["writeMany"]>) => {
        if (failuresLeft-- > 0) throw new ApiProblem(503, "staging_capacity_exceeded", "Staging is full", undefined, true);
        return files.writeMany(...args);
      },
    } as unknown as Files;
    let downloads = 0;
    const counting = fake({ artifact: (id, a) => { downloads++; return client().artifact(id, a); } });
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    expect(await drive(w, sim.id, terminal, worker({ files: flaky, simulator: counting, backoffBaseMs: 1 }))).toMatchObject({ status: "succeeded" });
    expect(downloads).toBe(3); // one artefact, fetched once per attempt
    expect((await s.pool.query("SELECT count(*)::int AS n FROM file_versions WHERE created_by_ref = $1", [sim.id])).rows[0].n).toBe(1);

    failuresLeft = Number.POSITIVE_INFINITY;
    const stuck = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 0 } })).json;
    expect(await drive(w, stuck.id, terminal, worker({ files: flaky, backoffBaseMs: 1, maxTransientFailures: 2 })))
      .toMatchObject({ status: "failed", failure_code: "infrastructure", error: { code: "output_commit_failed", details: { cause: "staging_capacity_exceeded" } } });
    const runId = (await s.pool.query("SELECT simulator_run_id FROM simulation_runs WHERE id = $1", [stuck.id])).rows[0].simulator_run_id;
    expect((await client().status(runId)).status).toBe("succeeded"); // not released: the outputs are still there
  });

  it("checks access to the original job's workbench before a crash-recovery replay compares anything", async () => {
    const w = await workbench();
    const other = (await call(s.base, "POST", "/api/v1/workbenches", { as: w.as, body: { name: unique("sim-b") } })).json;
    await ensureDevelopmentConfig(s.pool, other.id, w.userId);
    const b = { ...w, id: other.id as string };
    const [inA, inB] = [await inputs(w), await inputs(b)];
    const key = `sim-access-${uuidv7()}`;
    const first = (await submit(w, { inputs: inA.list, parameters: {} }, { "idempotency-key": key })).json;
    await call(s.base, "POST", `/api/v1/simulations/${first.id}/cancel`, { as: w.as });
    await s.pool.query("DELETE FROM idempotency_keys WHERE key = $1", [key]);
    await s.pool.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [w.id, w.userId]); // access to A lost
    const replay = await submit(b, { inputs: inB.list, parameters: {} }, { "idempotency-key": key });
    expect(replay.status).toBe(404);
    expect(replay.json).toMatchObject({ code: "not_found" });
    expect(replay.json.details).toBeUndefined();
  });
});

describe("clocks (ticket 50): deadlines and leases are judged on the database's clock", () => {
  const HOUR = 3_600_000;
  const skewWallClock = (ms: number) => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + ms);
  };
  afterEach(() => { vi.useRealTimers(); });

  it("a job-worker whose wall clock is three hours ahead doesn't fail a running simulation within its deadline as timeout", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    const down = fake({ status: async () => { throw unreachable(); } });
    skewWallClock(3 * HOUR); // past the default deadline (3600 s + 120 s grace) on this clock, not the database's
    await worker({ simulator: down, maxTransientFailures: 100 }).runCycle();
    vi.useRealTimers();
    expect(await jobRow(sim.job_id)).toMatchObject({ status: "running", transient_failures: 1 });
    await s.pool.query("UPDATE jobs SET next_attempt_at = NULL WHERE id = $1", [sim.job_id]);
    await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: w.as });
    await drive(w, sim.id, terminal);
  });

  it("a job-worker whose wall clock is an hour behind fails a simulation past its deadline on the database's clock with timeout", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    await s.pool.query("UPDATE jobs SET timeout_at = clock_timestamp() - interval '1 second' WHERE id = $1", [sim.job_id]);
    const down = fake({ status: async () => { throw unreachable(); } });
    skewWallClock(-HOUR);
    await worker({ simulator: down, maxTransientFailures: 100 }).runCycle();
    vi.useRealTimers();
    expect(await jobRow(sim.job_id)).toMatchObject({ status: "failed" });
    expect((await simulation(w, sim.id)).json).toMatchObject({ status: "failed", error: { category: "timeout", code: "timeout" } });
  });

  it("a status call that fails just after the deadline fails the simulation with timeout, judged after the call (not simulator_unavailable later)", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    await s.pool.query("UPDATE jobs SET timeout_at = clock_timestamp() + interval '1 second' WHERE id = $1", [sim.job_id]);
    const down = fake({ status: async () => { await new Promise((r) => setTimeout(r, 1_500)); throw unreachable(); } });
    await worker({ simulator: down, maxTransientFailures: 100 }).runCycle();
    expect(await jobRow(sim.job_id)).toMatchObject({ status: "failed", transient_failures: 0 });
    expect((await simulation(w, sim.id)).json).toMatchObject({ status: "failed", error: { category: "timeout", code: "timeout" } });
  });

  it("a cancel forwarded at the deadline that gets a 503 on the last transient attempt fails the simulation with timeout, not simulator_unavailable", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    await s.pool.query("UPDATE jobs SET timeout_at = clock_timestamp() + interval '1 second', cancel_requested_at = clock_timestamp(), transient_failures = 2 WHERE id = $1", [sim.job_id]);
    const unavailable = new SimulatorError(503, { category: "infrastructure", code: "simulator_unavailable", message: "injected 503", retryable: true });
    const failing = fake({ cancel: async () => { await new Promise((r) => setTimeout(r, 1_500)); throw unavailable; } });
    await worker({ simulator: failing, maxTransientFailures: 3 }).runCycle();
    expect((await simulation(w, sim.id)).json).toMatchObject({ status: "failed", error: { category: "timeout", code: "timeout" } });
  });

  it("a slow `running` reply that arrives after the deadline fails the simulation with timeout", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await drive(w, sim.id, (x) => x.status === "running");
    await s.pool.query("UPDATE jobs SET timeout_at = clock_timestamp() + interval '1 second' WHERE id = $1", [sim.job_id]);
    const real = client();
    const slow = fake({ status: async (id) => { const run = await real.status(id); await new Promise((r) => setTimeout(r, 1_500)); return run; } }, real);
    await worker({ simulator: slow }).runCycle();
    expect((await simulation(w, sim.id)).json).toMatchObject({ status: "failed", error: { category: "timeout", code: "timeout" } });
  });

  it("cancelling a queued simulation a job-worker holds a live lease on records the request, even with the API's wall clock an hour ahead", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    await s.pool.query("UPDATE jobs SET lease_until = clock_timestamp() + interval '30 seconds', lease_owner = gen_random_uuid() WHERE id = $1", [sim.job_id]);
    skewWallClock(HOUR);
    const res = await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: w.as });
    vi.useRealTimers();
    expect(res.status).toBeLessThan(300);
    const job = await jobRow(sim.job_id);
    expect(job.status).toBe("queued"); // the lease holder may be submitting: it decides
    expect(job.cancel_requested_at).not.toBeNull();
    await s.pool.query("UPDATE jobs SET lease_until = NULL, lease_owner = NULL WHERE id = $1", [sim.job_id]);
    expect((await drive(w, sim.id, terminal)).status).toBe("cancelled");
  });

  it("the submission's lease and deadline count from after the fenced row lock was granted (clock_timestamp(), not the transaction's start)", async () => {
    const w = await workbench();
    const inp = await inputs(w);
    const sim = (await submit(w, { inputs: inp.list, parameters: { mock_duration_s: 30 } })).json;
    // Twice another transaction holds the job's row lock for 2 s: while the worker reads the inputs (so its fenced
    // pre-POST write of lease_until waits for it), and after the simulator answers (so its write of timeout_at does).
    const holder = new pg.Client({ connectionString: inject("databaseUrl") });
    await holder.connect();
    const releases: Date[] = [];
    const holdRow = async () => {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", [sim.job_id]);
      void new Promise((r) => setTimeout(r, 2_000)).then(async () => {
        releases.push((await holder.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t);
        await holder.query("COMMIT");
      });
    };
    const files = new Files(s.pool);
    let held = false;
    const locking = { read: async (...args: Parameters<Files["read"]>) => { if (!held) { held = true; await holdRow(); } return files.read(...args); }, writeMany: files.writeMany.bind(files) } as unknown as Files;
    let leaseAtPost: Date | undefined;
    const slow = fake({
      submit: async (req) => {
        leaseAtPost = (await jobRow(sim.job_id)).lease_until;
        const run = await client().submit(req);
        await holdRow();
        return run;
      },
    });
    try {
      await worker({ simulator: slow, files: locking, timeoutSeconds: 60, deadlineGraceSeconds: 0 }).runCycle();
    } finally {
      await holder.end().catch(() => undefined);
    }
    const job = await jobRow(sim.job_id);
    expect(releases).toHaveLength(2);
    // now() would date each from its transaction's start, about 2 s before the lock was granted.
    expect(leaseAtPost!.getTime() - releases[0]!.getTime()).toBeGreaterThan(30_000 - 500); // leaseSeconds: 30
    expect(job.timeout_at.getTime() - releases[1]!.getTime()).toBeGreaterThan(60_000 - 500);
    await call(s.base, "POST", `/api/v1/simulations/${sim.id}/cancel`, { as: w.as });
    await drive(w, sim.id, terminal);
  });
});
