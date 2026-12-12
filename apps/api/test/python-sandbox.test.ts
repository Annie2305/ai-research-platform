import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpSandboxClient } from "../src/python/sandbox-client.ts";
import { ensureImages, SKIP_REASON, startManager, suiteTitle, TEST_LIMITS, type Manager } from "../../sandbox-manager/test/harness.ts";
import { execFileSync } from "node:child_process";
import { call, unique, type TestServer } from "./helpers.ts";
import { ac15, CSV, driveWorker, ownServer, pythonWorker, upload, workbench } from "./python-helpers.ts";
import { resolveTool } from "../src/catalog/tool-registry.ts";
import { PYTHON_DEFAULTS } from "../src/python/config.ts";
import { loadDomainBundles } from "../src/library/seed.ts";
import { PYTHON, SIMULATOR_DIR } from "./mock-simulator.ts";

/**
 * Ticket 27, AC-15 against the real Sandbox Manager and CPU sandbox (ticket 26's harness: the manager as Compose
 * configures it, with limits reduced for a 2 CPU / 4 GiB VM). Scenario 3 (no network, AC-13) is the sandbox's own;
 * here the generated code really runs pandas and matplotlib on the CSV and writes summary.csv, plot.png and report.md.
 * Needs a container engine: without one the suite skips with the reason, unless SANDBOX_TESTS_REQUIRED=1 (then it fails).
 */

let s: TestServer;
let manager: Manager | undefined;
let closeServer: () => Promise<void> = async () => {};

describe.skipIf(!!SKIP_REASON)(suiteTitle("run_python against the real Sandbox Manager (AC-15)"), () => {
  beforeAll(async () => {
    ({ s, close: closeServer } = await ownServer("pysandbox")); // its own database (handoff › API test isolation)
    manager = await startManager(ensureImages(), TEST_LIMITS);
  }, 1_800_000);
  afterAll(async () => {
    manager?.stop();
    await closeServer();
  });

  it("analyses an authorised CSV with generated Python: outputs, log, events, lineage and code record", async () => {
    const client = new HttpSandboxClient({ baseUrl: manager!.url, token: manager!.token });
    const { result } = await ac15(s, client, { expectPythonVersion: /^3\.13\./ });
    expect(result.stdout_tail).toContain("analysed 4 rows");
    expect(result.environment.image_digest).toMatch(/^sha256:/);
  }, 240_000);

  /** A workbench script tool (ticket 36) run by the real manager through the script dispatcher, as an agent run would. */
  async function runScript(prefix: string, code: string, inputSchema: Record<string, unknown>, files: Record<string, string | Buffer>, extra: Record<string, unknown> = {}) {
    const w = await workbench(s, prefix);
    const args: Record<string, unknown> = { ...extra };
    for (const [name, bytes] of Object.entries(files)) args[name] = (await upload(s, w, `/in/${name}.txt`, bytes)).id;
    const created = await call(s.base, "POST", `/api/v1/workbenches/${w.id}/library/items`, { as: w.as, body: { kind: "tool", tool_kind: "script", name: `${prefix.replace(/-/g, "_")}_${Math.random().toString(36).slice(2, 8)}`, description: "Sandbox test script", version: "1.0.0", code_text: code, input_schema: inputSchema, timeout_s: 60 } });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const client = new HttpSandboxClient({ baseUrl: manager!.url, token: manager!.token });
    const tool = await resolveTool(s.pool, { tool_id: created.json.item_id, version: "1.0.0" }, { userId: w.userId, workbenchId: w.id }, { python: { config: PYTHON_DEFAULTS, redis: s.redis, pollMs: 200 } });
    const stop = driveWorker(pythonWorker(s, client), 200);
    try {
      const result = await tool.execute(args, { toolCallId: unique("call"), signal: undefined });
      const output = JSON.parse(result.text);
      const read = async (name: string) => {
        const o = output.outputs.find((x: { path: string }) => x.path.endsWith(`/${name}`));
        return (await fetch(`${s.base}/api/v1/files/${o.file_id}/versions/${o.version_id}/content`, { headers: { "x-dev-user": w.as } })).text();
      };
      return { result, output, read, args, item: created.json };
    } finally { await stop(); }
  }

  it("runs a script tool: the definition's code with args.json and the file argument under /input/.platform and /input/<name>", async () => {
    const code = [
      "import json, os",
      "args = json.load(open('/input/.platform/args.json'))",
      "try:",
      "    open('/input/.platform/args.json', 'w').write('{}')",
      "    writable = True",
      "except OSError:",
      "    writable = False",
      "out = {'args': args, 'platform': sorted(os.listdir('/input/.platform')), 'inputs': sorted(os.listdir('/input')), 'data': open('/input/data').read(), 'args_writable': writable}",
      "open('/output/check.json', 'w').write(json.dumps(out))",
    ].join("\n") + "\n";
    const schema = { type: "object", additionalProperties: false, required: ["data"], properties: { data: { type: "string", "x-platform-file": true }, label: { type: "string" } } };
    const { result, output, read, args, item } = await runScript("sc-sandbox", code, schema, { data: CSV }, { label: "real manager" });
    expect(result.isError ?? false, result.text).toBe(false);
    expect(output).toMatchObject({ status: "succeeded", exit_code: 0 });
    const check = JSON.parse(await read("check.json"));
    expect(check).toEqual({ args, platform: ["args.json", "main.py"], inputs: [".platform", "data"], data: CSV, args_writable: false });
    const x = (await s.pool.query("SELECT tool_id, tool_version, code_sha256 FROM sandbox_executions WHERE id = $1", [output.execution_id])).rows[0];
    expect(x).toEqual({ tool_id: item.item_id, tool_version: "1.0.0", code_sha256: item.code_sha256 });
  }, 240_000);

  // The underfill bundle's analysis scripts (ticket 35's analyses), exactly as seeded, run in the real sandbox image on
  // the Mock Simulator's own result.json files (generated by its code, so the format is the real one).
  const mockResult = (caseId: string) => execFileSync(PYTHON, ["-c", [
    "import hashlib, json, sys", "from pathlib import Path", "from mock_simulator.outputs import compute",
    "case = json.load(open('fixtures/cases.json'))['cases'][sys.argv[1]]",
    "inputs = {n: hashlib.sha256(Path('fixtures', r).read_bytes()).hexdigest() for n, r in case['inputs'].items()}",
    "sys.stdout.buffer.write(compute(inputs, {'detail': 'detailed'})[0].data)",
  ].join("\n"), caseId], { cwd: SIMULATOR_DIR, env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1" } });
  const seeded = (toolId: string) => {
    const found = loadDomainBundles().find((i) => i.item_id === toolId)!.input;
    return { code: found.code_text!, schema: found.input_schema! };
  };
  const recipes = seeded("underfill_compare_recipes");
  const experiment = seeded("underfill_compare_experiment");
  const synthetic = (passes: { pass: number; observation_point: string; ce_ratio: number }[]) => JSON.stringify({ synthetic: true, passes: passes.map((p) => ({ ...p, fill_percent: 50, front_distance_mm: { center: 10, edge: 8 }, void_indicators: [] })) });

  it("underfill compare-recipes: Test 1 vs Test 2 per pass finds Pass 1 and reports voids separately", async () => {
    const { output, read } = await runScript("sc-uf", recipes.code, recipes.schema, { first_result: mockResult("m1_test_1"), second_result: mockResult("m1_test_2") }, { first_label: "Test 1", second_label: "Test 2" });
    expect(output, JSON.stringify(output)).toMatchObject({ status: "succeeded", exit_code: 0 });
    expect(output.outputs.map((o: { path: string }) => o.path.split("/").pop())).toEqual(["recipe-comparison.csv", "recipe-comparison.md"]);
    const csv = (await read("recipe-comparison.csv")).trim().split("\n").map((l) => l.split(","));
    const col = (row: string[], name: string) => row[csv[0]!.indexOf(name)];
    expect(csv.slice(1).map((row) => [col(row, "pass"), col(row, "observation_point"), col(row, "first_ce_ratio"), col(row, "second_ce_ratio"), col(row, "ce_ratio_difference")])).toEqual([
      ["1", "after_pass_1_dwell", "1.05", "1.35", "0.3"], ["2", "after_pass_2_dwell", "1.1", "1.2", "0.1"],
    ]);
    const md = await read("recipe-comparison.md");
    expect(md).toContain("**Largest C/E difference:** pass 1 (after_pass_1_dwell): 1.05 vs 1.35");
    expect(md).toMatch(/## Void indicators \(reported separately\)\n\n- Test 2, pass 1 \(after_pass_1_dwell\): trapped_air_risk V1/);
    expect(md).not.toContain("## Not compared");
  }, 240_000);

  it("underfill compare-recipes compares only the same (pass, observation point): a shared label doesn't pair different passes; unmatched pairs are listed", async () => {
    // Both passes observed at a point labelled the same way: each pass is still compared with the same pass only.
    const same = await runScript("sc-uf-same", recipes.code, recipes.schema, {
      first_result: synthetic([{ pass: 1, observation_point: "after_dwell", ce_ratio: 1.0 }, { pass: 2, observation_point: "after_dwell", ce_ratio: 1.1 }]),
      second_result: synthetic([{ pass: 1, observation_point: "after_dwell", ce_ratio: 1.4 }, { pass: 2, observation_point: "after_dwell", ce_ratio: 1.2 }]),
    });
    expect(same.output).toMatchObject({ status: "succeeded" });
    expect(await same.read("recipe-comparison.md")).toContain("**Largest C/E difference:** pass 1 (after_dwell): 1 vs 1.4");
    // Mismatched labels: only the pair present in both is compared; the rest are reported as not compared.
    const mixed = await runScript("sc-uf-mixed", recipes.code, recipes.schema, {
      first_result: synthetic([{ pass: 1, observation_point: "after_pass_1_dwell", ce_ratio: 1.0 }, { pass: 2, observation_point: "after_pass_2_dwell", ce_ratio: 1.1 }]),
      second_result: synthetic([{ pass: 1, observation_point: "end_of_pass_1", ce_ratio: 1.9 }, { pass: 2, observation_point: "after_pass_2_dwell", ce_ratio: 1.3 }]),
    }, { first_label: "A", second_label: "B" });
    expect(mixed.output).toMatchObject({ status: "succeeded" });
    const md = await mixed.read("recipe-comparison.md");
    expect(md).toContain("**Largest C/E difference:** pass 2 (after_pass_2_dwell)");
    expect(md).toContain("## Not compared (no matching pass and observation point in the other result)\n\n- A: pass 1 at after_pass_1_dwell\n- B: pass 1 at end_of_pass_1");
    // Nothing in common: a non-zero exit with the reason, and no outputs.
    const none = await runScript("sc-uf-none", recipes.code, recipes.schema, {
      first_result: synthetic([{ pass: 1, observation_point: "x", ce_ratio: 1 }]), second_result: synthetic([{ pass: 1, observation_point: "y", ce_ratio: 1 }]),
    });
    expect(none.output).toMatchObject({ status: "failed", failure_code: "nonzero_exit", outputs: [] });
    expect(none.output.stderr_tail).toContain("share no (pass, observation point) pair");
  }, 240_000);

  it("underfill compare-experiment: Recipe A v3 is 2 percentage points lower; flow speed and fill time unavailable; no matched point fails", async () => {
    const inspection = JSON.stringify({ kind: "static_inspection", synthetic: true, observation_points: [{ observation_point: "after_pass_2_dwell", fill_percent: 96.0 }] });
    const r = await runScript("sc-uf-exp", experiment.code, experiment.schema, { simulation_result: mockResult("recipe_a_v3"), experiment: inspection });
    expect(r.output, JSON.stringify(r.output)).toMatchObject({ status: "succeeded", exit_code: 0 });
    expect(r.output.stdout_tail).toContain("Simulated fill is 94% vs 96% measured: 2 percentage points lower than the experiment.");
    const csv = await r.read("experiment-comparison.csv");
    expect(csv).toContain("after_pass_2_dwell,fill_percent,%,94,96,-2,percentage points,compared,");
    expect(csv).toMatch(/after_pass_2_dwell,flow_speed,mm\/s,,,,mm\/s,unavailable,/);
    expect(csv).toMatch(/after_pass_2_dwell,fill_time,s,,,,s,unavailable,/);
    expect(await r.read("experiment-comparison.md")).toContain(`- Experiment file version: ${r.args.experiment}`);
    // A label that names more than one pass is never resolved by guessing: refused without a pass, compared with one.
    const repeated = JSON.stringify({ synthetic: true, passes: [
      { pass: 1, observation_point: "after_dwell", fill_percent: 45, front_distance_mm: { center: 8, edge: 8 } },
      { pass: 2, observation_point: "after_dwell", fill_percent: 94, front_distance_mm: { center: 18, edge: 17 } },
    ] });
    const unlabelledPass = JSON.stringify({ observation_points: [{ observation_point: "after_dwell", fill_percent: 96 }] });
    const ambiguous = await runScript("sc-uf-exp-amb", experiment.code, experiment.schema, { simulation_result: repeated, experiment: unlabelledPass });
    expect(ambiguous.output).toMatchObject({ status: "failed", failure_code: "nonzero_exit", outputs: [] });
    expect(ambiguous.output.stderr_tail).toContain("The observation point after_dwell occurs more than once (simulation passes 1, 2");
    const byArgument = await runScript("sc-uf-exp-arg", experiment.code, experiment.schema, { simulation_result: repeated, experiment: unlabelledPass }, { pass: 2 });
    expect(byArgument.output.stdout_tail).toContain("Simulated fill is 94% vs 96% measured: 2 percentage points lower");
    expect(await byArgument.read("experiment-comparison.md")).toContain("- Observation point: after_dwell (pass 2)");
    const byExperiment = await runScript("sc-uf-exp-pass", experiment.code, experiment.schema, { simulation_result: repeated, experiment: JSON.stringify({ observation_points: [{ observation_point: "after_dwell", pass: 1, fill_percent: 40 }] }) });
    expect(byExperiment.output.stdout_tail).toContain("Simulated fill is 45% vs 40% measured: 5 percentage points higher");
    const none = await runScript("sc-uf-exp-none", experiment.code, experiment.schema, { simulation_result: mockResult("recipe_a_v3"), experiment: JSON.stringify({ observation_points: [{ observation_point: "elsewhere", fill_percent: 1 }] }) });
    expect(none.output).toMatchObject({ status: "failed", failure_code: "nonzero_exit", outputs: [] });
    expect(none.output.stderr_tail).toMatch(/No matched observation point/);
  }, 240_000);
});
