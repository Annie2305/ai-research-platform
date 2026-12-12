import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { agentModel } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import type { AgentRunJob } from "../src/agent/redis.ts";
import { loadRunConfiguration } from "../src/agent-config/agent-config.ts";
import { snapshotResolver } from "../src/agent-worker/resolve.ts";
import { executeRun } from "../src/agent-worker/runner.ts";
import { syncBuiltinTools } from "../src/catalog/builtin-tools.ts";
import { ensureDevelopmentModel } from "../src/catalog/dev-catalog.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { Chat } from "../src/chat/chat.ts";
import { createPool, inTransaction } from "../src/db/pool.ts";
import { ApiProblem } from "../src/errors.ts";
import { WorkbenchEvents } from "../src/events/workbench-events.ts";
import { Files } from "../src/files/files.ts";
import { uuidv7 } from "../src/ids.ts";
import { Library } from "../src/library/library.ts";
import { DOMAIN_BUNDLES_DIR, DomainBundleSeeder, loadDomainBundles, seedDomainBundles } from "../src/library/seed.ts";
import { storeCapabilities } from "../src/simulation/simulations.ts";
import { HttpSimulatorClient, type Simulator, type SubmitRequest } from "../src/simulation/simulator.ts";
import { SimulationWorker } from "../src/simulation/worker.ts";
import { createDatabase, dropDatabase, freePort } from "../scripts/local-postgres.ts";
import { call, startServer, unique, waitFor, type TestServer } from "./helpers.ts";
import { SIMULATOR_DIR, startMockSimulator, type MockSimulatorProcess } from "./mock-simulator.ts";
import { PYTHON_DEFAULTS } from "../src/python/config.ts";

/**
 * Ticket 34 (PR-2.10, AC-19, AC-20 preset parts; ADR-023, ADR-024): the built-in Domain Bundle seeded from
 * `apps/api/domain-bundles`, applied to a fresh workbench, and a simulation run through its preset against the real
 * Mock Simulator. Runs execute here, never queued. Its own database: a simulation pass works on every due job it sees,
 * so on the shared one it would take other files' simulations (and theirs this file's).
 */

const TOKEN = "arp-test-simulator-token-34";
const FIXTURES = join(SIMULATOR_DIR, "fixtures/inputs");
// 0.2.0 (ticket 36) adds the analysis script tools; 0.1.0 had the presets only.
const BUNDLE = { bundle_id: "underfill", version: "0.2.0" };
const QUICK = "underfill_quick_preview";
const DETAILED = "underfill_detailed_run";
const COMPARE_RECIPES = "underfill_compare_recipes";
const COMPARE_EXPERIMENT = "underfill_compare_experiment";
const policy = { development: true, allowedOrigins: null };

let s: TestServer;
let serverUrl: string;
const dbName = `arp_test_bundles_${process.pid}_${Date.now().toString(36)}`;
let mock: MockSimulatorProcess;
let simBase: string;
const noQueue = { add: async () => undefined } as unknown as Queue<AgentRunJob>;
const client = () => new HttpSimulatorClient({ baseUrl: simBase, token: TOKEN });
const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, `/api/v1${path}`, opts);

beforeAll(async () => {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  serverUrl = url.toString().replace(/\/+$/, "");
  const databaseUrl = await createDatabase(serverUrl, dbName);
  const setup = createPool(databaseUrl);
  try {
    await migrateUp(setup);
    await syncBuiltinTools(setup); // what the migrate step does on deploy
  } finally { await setup.end(); }
  s = await startServer({ databaseUrl });
  const port = await freePort();
  simBase = `http://127.0.0.1:${port}`;
  mock = await startMockSimulator(port, TOKEN);
  // What the job-worker records from GET /v1/capabilities for registration and submission checks.
  await new SimulationWorker({ pool: s.pool, simulator: client(), files: new Files(s.pool) }).refreshCapabilities(true);
}, 60_000);
afterAll(async () => {
  await mock?.stop();
  await s?.close();
  if (serverUrl) await dropDatabase(serverUrl, dbName).catch((e) => console.error("drop bundle test database:", e));
});

const SEEDED_IDS = loadDomainBundles().map((i) => i.item_id);
/** Every row the seed writes, with `xmin` (changes on any write to a row). */
async function seededRows() {
  const q = async (sql: string) => (await s.pool.query(sql, [SEEDED_IDS])).rows;
  return {
    items: await q("SELECT xmin::text, * FROM library_items WHERE item_id = ANY($1) ORDER BY item_id"),
    skills: await q("SELECT xmin::text, * FROM skills WHERE skill_id = ANY($1) ORDER BY skill_id, version"),
    prompts: await q("SELECT xmin::text, * FROM prompts WHERE prompt_id = ANY($1) ORDER BY prompt_id, version"),
    tools: await q("SELECT xmin::text, * FROM tool_definitions WHERE tool_id = ANY($1) ORDER BY tool_id, version"),
    bundles: await q("SELECT xmin::text, * FROM domain_bundles WHERE bundle_id = ANY($1) ORDER BY bundle_id, version"),
  };
}

/** A scratch copy of the bundle directory to edit. */
function bundleCopy(edit: (file: any, dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "arp-bundles-"));
  cpSync(DOMAIN_BUNDLES_DIR, dir, { recursive: true });
  const path = join(dir, "underfill", "bundle.json");
  const file = JSON.parse(readFileSync(path, "utf8"));
  edit(file, join(dir, "underfill"));
  writeFileSync(path, JSON.stringify(file));
  return dir;
}

/** A copy of the bundle directory with every identifier renamed, so it seeds as a separate bundle. */
function renamedCopy(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), "arp-bundles-"));
  cpSync(DOMAIN_BUNDLES_DIR, dir, { recursive: true });
  const bundleDir = join(dir, "underfill");
  for (const sub of ["skills", "prompts"]) {
    for (const name of readdirSync(join(bundleDir, sub))) renameSync(join(bundleDir, sub, name), join(bundleDir, sub, name.replaceAll("underfill", prefix)));
  }
  const path = join(bundleDir, "bundle.json");
  writeFileSync(path, readFileSync(path, "utf8").replaceAll("underfill", prefix));
  return dir;
}

async function workbench() {
  const as = unique("uf-owner");
  const me = await req("GET", "/me", { as });
  const wb = await req("POST", "/workbenches", { as, body: { name: unique("uf-wb") } });
  expect(wb.status).toBe(201);
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
type Wb = Awaited<ReturnType<typeof workbench>>;
const emptyDraft = async () => ({ model: { catalog_entry_id: await ensureDevelopmentModel(s.pool) }, parameters: {}, tools: [], skills: [], prompts: [] });
const apply = async (w: Wb) => req("POST", `/workbenches/${w.id}/library/items/${BUNDLE.bundle_id}/apply`, { as: w.as, body: { version: BUNDLE.version, draft: await emptyDraft() } });
const save = (w: Wb, body: unknown, etag: string) => req("PUT", `/workbenches/${w.id}/agent-config`, { as: w.as, headers: { "if-match": etag }, body });

describe("seeded built-in Domain Bundle (ticket 34, PR-2.10)", () => {
  it("seeds the bundle directory once; re-seeding an unchanged version writes nothing", async () => {
    const items = loadDomainBundles();
    expect(items.map((i) => `${i.input.kind} ${i.item_id}`)).toEqual([
      "skill underfill-simulation-workflows",
      "prompt underfill-system", "prompt underfill-run-recipe", "prompt underfill-compare-recipes", "prompt underfill-compare-experiment",
      `tool ${QUICK}`, `tool ${DETAILED}`, `tool ${COMPARE_RECIPES}`, `tool ${COMPARE_EXPERIMENT}`,
      "bundle underfill",
    ]);
    // Placeholder content until ticket 35: clearly marked, and on 0.x versions.
    for (const { input } of items) {
      expect(input.name, input.name).toMatch(/\(placeholder\)$|^underfill_/);
      expect(`${input.description}`).toContain("PLACEHOLDER");
      expect(input.version).toMatch(/^0\./);
    }
    for (const { input } of items.filter((i) => i.input.kind === "skill" || i.input.kind === "prompt")) {
      if (input.prompt_kind !== "message") expect(input.body_md ?? input.body).toContain("PLACEHOLDER");
    }

    const first = await seedDomainBundles(s.pool);
    expect(first.unchanged).toEqual([]);
    expect(first.inserted).toEqual(items.map((i) => `${i.input.kind} ${i.item_id} ${i.input.version}`));
    const before = await seededRows();
    expect(before.items.map((r) => [r.item_id, r.owner_workbench_id, r.created_by])).toEqual(SEEDED_IDS.slice().sort().map((id) => [id, null, null]));
    expect(before.bundles).toHaveLength(1);
    expect(before.tools.map((r) => [r.tool_id, r.kind, r.base_tool_id, r.fixed_arguments])).toEqual([
      [COMPARE_EXPERIMENT, "script", null, null],
      [COMPARE_RECIPES, "script", null, null],
      [DETAILED, "preset", "run_simulation", { parameters: { detail: "detailed" } }],
      [QUICK, "preset", "run_simulation", { parameters: { detail: "summary" } }],
    ]);
    // The scripts' code is the bundle's .py files, exactly (code_sha256 of the file's bytes).
    for (const [id, file] of [[COMPARE_RECIPES, "compare-recipes.py"], [COMPARE_EXPERIMENT, "compare-experiment.py"]]) {
      const code = readFileSync(join(DOMAIN_BUNDLES_DIR, "underfill/scripts", file!), "utf8");
      expect(before.tools.find((r) => r.tool_id === id)).toMatchObject({ code_text: code, code_sha256: createHash("sha256").update(code).digest("hex"), required_permission: "file.write", replay: "never", script_timeout_s: null });
    }
    // The code is run in the real sandbox by python-sandbox.test.ts; here only parsed (no Library code runs on the host).

    const again = await seedDomainBundles(s.pool);
    expect(again).toEqual({ inserted: [], unchanged: first.inserted });
    expect(await seededRows()).toEqual(before);
  });

  it("seeds the script tools on a deployment with a stricter job timeout: they inherit the deployment's limit (review round 1)", async () => {
    const dir = renamedCopy(`tm${Math.random().toString(36).slice(2, 8)}`);
    try {
      const strict = new Library(s.pool, undefined, { ...PYTHON_DEFAULTS, maxTimeoutS: 30, defaultTimeoutS: 30 });
      const result = await seedDomainBundles(s.pool, dir, strict);
      const scripts = loadDomainBundles(dir).filter((i) => i.input.kind === "tool" && i.input.tool_kind === "script");
      expect(scripts).toHaveLength(2);
      for (const { item_id, input } of scripts) {
        expect(input.timeout_s).toBeUndefined();
        expect(result.inserted).toContain(`tool ${item_id} ${input.version}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("serialises concurrent seeds (several job-workers): one inserts, the other finds every version unchanged", async () => {
    const dir = renamedCopy(`cx${Math.random().toString(36).slice(2, 8)}`);
    try {
      const results = await Promise.all([seedDomainBundles(s.pool, dir), seedDomainBundles(s.pool, dir)]);
      const count = loadDomainBundles(dir).length;
      expect(results.map((r) => [r.inserted.length, r.unchanged.length]).sort()).toEqual([[0, count], [count, 0]]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses changed content at an existing version, and a failing seed writes nothing", async () => {
    await seedDomainBundles(s.pool);
    const before = await seededRows();
    const changed = bundleCopy((_file, dir) => writeFileSync(join(dir, "skills/underfill-simulation-workflows.md"), "Edited without a new version."));
    try {
      await expect(seedDomainBundles(s.pool, changed)).rejects.toThrow(/underfill-simulation-workflows 0\.1\.0 differs from the seeded data/);
    } finally { rmSync(changed, { recursive: true, force: true }); }
    // A new bundle version whose new preset fixes a parameter the simulator's schema rejects: nothing of it is kept.
    const invalid = bundleCopy((file) => {
      file.skills[0].version = "0.3.0";
      file.tools[0].version = "0.3.0";
      file.tools[0].fixed_arguments = { parameters: { detail: "everything" } };
      file.bundle.version = "0.3.0";
      file.bundle.manifest.skills[0].version = "0.3.0";
      file.bundle.manifest.tools.find((t: any) => t.tool_id === QUICK).version = "0.3.0";
    });
    try {
      const error = await seedDomainBundles(s.pool, invalid).catch((e) => e);
      expect(error).toBeInstanceOf(ApiProblem);
      expect(error).toMatchObject({ code: "config_invalid", details: { problems: [expect.stringMatching(/^fixed_arguments\.parameters \/detail must be equal to one of the allowed values/)] } });
    } finally { rmSync(invalid, { recursive: true, force: true }); }
    expect(await seededRows()).toEqual(before);
    // The loader refuses stray items and unknown keys.
    const stray = bundleCopy((file) => { file.prompts.push({ ...file.prompts[1], prompt_id: "stray-prompt" }); });
    const keys = bundleCopy((file) => { file.models = []; });
    try {
      expect(() => loadDomainBundles(stray)).toThrow(/items missing from the bundle manifest: stray-prompt 0\.1\.0/);
      expect(() => loadDomainBundles(keys)).toThrow(/unknown keys models/);
    } finally { for (const d of [stray, keys]) rmSync(d, { recursive: true, force: true }); }
  });
});

describe("seeding gates and input checks (ticket 34 review)", () => {
  it("seeds only after this process read the simulator's capabilities: a stale stored row never counts", async () => {
    const dir = renamedCopy(`st${Math.random().toString(36).slice(2, 8)}`);
    const [bundle] = loadDomainBundles(dir).filter((i) => i.input.kind === "bundle");
    const exists = async () => (await s.pool.query("SELECT 1 FROM domain_bundles WHERE bundle_id=$1", [bundle!.item_id])).rowCount === 1;
    const logs: string[] = [];
    let clock = 0;
    const seeder = new DomainBundleSeeder(s.pool, (_level, msg) => logs.push(msg), { dir, retryMs: 1000, now: () => clock });
    try {
      // A row a previous deployment (another simulator) left behind, and this process's simulator unreachable.
      const real = await client().capabilities();
      await storeCapabilities(s.pool, { ...real, simulator: "previous-deployment" });
      const offline = new SimulationWorker({ pool: s.pool, simulator: new HttpSimulatorClient({ baseUrl: `http://127.0.0.1:${await freePort()}`, token: TOKEN, timeoutMs: 500 }), files: new Files(s.pool) });
      await offline.runCycle();
      expect(offline.capabilitiesReported).toBe(false);
      expect(await seeder.afterPass(offline.capabilitiesReported)).toBeUndefined();
      expect(await seeder.afterPass(offline.capabilitiesReported)).toBeUndefined();
      expect(await exists()).toBe(false);
      expect(logs).toEqual(["domain bundles not seeded yet: the simulator hasn't reported its parameter schema"]); // once
      // A successful refresh from the configured simulator in this process: then it seeds, once.
      const online = new SimulationWorker({ pool: s.pool, simulator: client(), files: new Files(s.pool) });
      await online.runCycle();
      expect(online.capabilitiesReported).toBe(true);
      expect((await s.pool.query("SELECT capabilities->>'simulator' AS sim FROM simulator_capabilities WHERE backend='default'")).rows[0].sim).toBe("mock");
      expect((await seeder.afterPass(online.capabilitiesReported))?.inserted).toHaveLength(loadDomainBundles(dir).length);
      expect(await exists()).toBe(true);
      expect(seeder.done).toBe(true);
      expect(await seeder.afterPass(true)).toBeUndefined();
      expect(logs.at(-1)).toBe("domain bundles seeded");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await new SimulationWorker({ pool: s.pool, simulator: client(), files: new Files(s.pool) }).refreshCapabilities(true);
    }
    // A failed seed is retried after retryMs, not on every pass.
    const broken = bundleCopy((file) => { file.tools[0].version = "0.9.0"; file.tools[0].fixed_arguments = { parameters: { detail: "everything" } }; file.bundle.version = "0.9.0"; file.bundle.manifest.tools.find((t: any) => t.tool_id === QUICK).version = "0.9.0"; });
    try {
      const failing = new DomainBundleSeeder(s.pool, (_level, msg) => logs.push(msg), { dir: broken, retryMs: 1000, now: () => clock });
      const before = logs.length;
      await failing.afterPass(true);
      await failing.afterPass(true);
      expect(logs.slice(before)).toEqual(["domain bundle seeding failed"]);
      clock += 1000;
      await failing.afterPass(true);
      expect(logs.slice(before)).toEqual(["domain bundle seeding failed", "domain bundle seeding failed"]);
      expect(failing.done).toBe(false);
    } finally { rmSync(broken, { recursive: true, force: true }); }
  });

  it("the capabilities cache and the seed retry follow the monotonic clock, not wall-clock steps (ticket 50)", async () => {
    const skewWallClock = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true }); vi.setSystemTime(Date.now() + ms); };
    const HOUR = 3_600_000;
    const real = client();
    let reads = 0;
    const counting: Simulator = Object.assign(Object.create(real) as Simulator, { capabilities: () => { reads++; return real.capabilities(); } });
    const broken = bundleCopy((file) => { file.tools[0].version = "0.9.0"; file.tools[0].fixed_arguments = { parameters: { detail: "everything" } }; file.bundle.version = "0.9.0"; file.bundle.manifest.tools.find((t: any) => t.tool_id === QUICK).version = "0.9.0"; });
    const logs: string[] = [];
    try {
      // Capabilities cached for 60 s: a wall clock stepped an hour ahead doesn't expire them.
      const cached = new SimulationWorker({ pool: s.pool, simulator: counting, files: new Files(s.pool), capabilitiesTtlMs: 60_000 });
      await cached.refreshCapabilities();
      skewWallClock(HOUR);
      await cached.refreshCapabilities();
      vi.useRealTimers();
      expect(reads).toBe(1);
      // Cached for 200 ms: a wall clock stepped an hour back doesn't keep them past that.
      const short = new SimulationWorker({ pool: s.pool, simulator: counting, files: new Files(s.pool), capabilitiesTtlMs: 200 });
      await short.refreshCapabilities();
      skewWallClock(-HOUR);
      await new Promise((r) => setTimeout(r, 300));
      await short.refreshCapabilities();
      vi.useRealTimers();
      expect(reads).toBe(3);
      // A failed seed is retried after retryMs of monotonic time: not earlier when the wall clock jumps ahead.
      const failing = new DomainBundleSeeder(s.pool, (_level, msg) => logs.push(msg), { dir: broken, retryMs: 1000 });
      await failing.afterPass(true);
      skewWallClock(HOUR);
      await failing.afterPass(true);
      expect(logs).toEqual(["domain bundle seeding failed"]);
      // Nor later when it jumps back.
      vi.setSystemTime(Date.now() - 2 * HOUR);
      await new Promise((r) => setTimeout(r, 1_100));
      await failing.afterPass(true);
      expect(logs).toEqual(["domain bundle seeding failed", "domain bundle seeding failed"]);
    } finally {
      vi.useRealTimers();
      rmSync(broken, { recursive: true, force: true });
    }
  });

  it("validates every item against the Library registration route's request schema", async () => {
    // The admin route refuses this bundle body, so the seed does too.
    const admin = unique("uf-admin");
    await req("GET", "/me", { as: admin });
    await s.pool.query("UPDATE users SET is_platform_admin=true WHERE identity_provider_id LIKE $1", [`%${admin}`]);
    const items = loadDomainBundles();
    const { manifest, ...rest } = items.find((i) => i.input.kind === "bundle")!.input as any;
    const viaRoute = await req("POST", "/library/items", { as: admin, body: { ...rest, name: unique("route-bundle"), manifest: { ...manifest, parameters: { max_output_tokens: 0 } } } });
    expect(viaRoute.status, JSON.stringify(viaRoute.json)).toBe(422);
    expect(viaRoute.json).toMatchObject({ code: "validation_failed", details: { issues: expect.arrayContaining([{ at: "/manifest/parameters/max_output_tokens", problem: "must be >= 1" }]) } });
    const cases: [(file: any) => void, RegExp][] = [
      [(file) => { file.bundle.manifest.parameters = { max_output_tokens: 0 }; }, /bundle underfill doesn't match the Library registration schema: .*\/manifest\/parameters\/max_output_tokens must be >= 1/],
      [(file) => { file.tools[0].timeout_ms = 1; }, /tool underfill_quick_preview doesn't match the Library registration schema: .*must NOT have additional properties/],
      [(file) => { file.prompts[0].variables = "none"; }, /prompt underfill-system doesn't match the Library registration schema: .*\/variables must be array/],
      [(file) => { file.skills[0].allowed_tools = ["Not A Tool"]; }, /skill underfill-simulation-workflows doesn't match the Library registration schema: .*\/allowed_tools\/0 must match pattern/],
      [(file) => { file.tools.find((t: any) => t.tool_id === COMPARE_RECIPES).timeout_s = 0; }, /tool underfill_compare_recipes doesn't match the Library registration schema: .*\/timeout_s must be >= 1/],
      // tool_kind defaults to preset only when absent; an unknown explicit kind fails (review round 2).
      [(file) => { file.tools[0].tool_kind = "builtin"; }, /tool underfill_quick_preview: unknown tool_kind "builtin"/],
      [(file) => { file.tools[0].tool_kind = null; }, /tool underfill_quick_preview: unknown tool_kind null/],
    ];
    for (const [edit, problem] of cases) {
      const dir = bundleCopy(edit);
      try { expect(() => loadDomainBundles(dir)).toThrow(problem); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it("refuses symbolic links: a linked bundle directory, a linked body file, a linked bundle.json", () => {
    const outside = mkdtempSync(join(tmpdir(), "arp-outside-"));
    writeFileSync(join(outside, "secret.md"), "not bundle content");
    const dirs: string[] = [outside];
    try {
      const linkedBody = bundleCopy((_file, dir) => {
        unlinkSync(join(dir, "skills/underfill-simulation-workflows.md"));
        symlinkSync(join(outside, "secret.md"), join(dir, "skills/underfill-simulation-workflows.md"));
      });
      dirs.push(linkedBody);
      expect(() => loadDomainBundles(linkedBody)).toThrow(/skill underfill-simulation-workflows body_md_file can't be \(or pass through\) a symbolic link/);
      const linkedSubdir = bundleCopy((_file, dir) => {
        cpSync(join(dir, "skills"), join(outside, "skills"), { recursive: true });
        rmSync(join(dir, "skills"), { recursive: true });
        symlinkSync(join(outside, "skills"), join(dir, "skills"));
      });
      dirs.push(linkedSubdir);
      expect(() => loadDomainBundles(linkedSubdir)).toThrow(/symbolic link/);
      const linkedDir = mkdtempSync(join(tmpdir(), "arp-bundles-"));
      dirs.push(linkedDir);
      symlinkSync(join(DOMAIN_BUNDLES_DIR, "underfill"), join(linkedDir, "underfill"));
      expect(() => loadDomainBundles(linkedDir)).toThrow(/bundle directories can't be symbolic links/);
      const linkedJson = bundleCopy((_file, dir) => {
        writeFileSync(join(outside, "bundle.json"), readFileSync(join(dir, "bundle.json")));
        unlinkSync(join(dir, "bundle.json"));
        symlinkSync(join(outside, "bundle.json"), join(dir, "bundle.json"));
      });
      dirs.push(linkedJson);
      expect(() => loadDomainBundles(linkedJson)).toThrow(/bundle\.json can't be \(or pass through\) a symbolic link/);
    } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
  });
});

describe("preset registration checks fixed parameters against GET /v1/capabilities (ticket 34)", () => {
  const preset = (fixed: Record<string, unknown>) => {
    const quick = loadDomainBundles().find((i) => i.item_id === QUICK)!.input;
    return { ...quick, name: `sim_${Math.random().toString(36).slice(2, 10)}`, version: "1.0.0", fixed_arguments: fixed };
  };

  it("validates against the parameter schema the simulator reported", async () => {
    const reported = (await client().capabilities()).parameters_schema;
    expect((await s.pool.query("SELECT capabilities FROM simulator_capabilities WHERE backend='default'")).rows[0].capabilities.parameters_schema).toEqual(reported);
    const w = await workbench();
    const create = (body: unknown) => req("POST", `/workbenches/${w.id}/library/items`, { as: w.as, body });
    for (const [parameters, problem] of [
      [{ detail: "everything" }, /\/detail must be equal to one of the allowed values/],
      [{ detail: "summary", solver: "fast" }, /must NOT have additional properties/],
      [{ mock_duration_s: -1 }, /\/mock_duration_s must be >= 0/],
    ] as const) {
      const res = await create(preset({ parameters }));
      expect(res.status, JSON.stringify(res.json)).toBe(422);
      expect(res.json).toMatchObject({ code: "config_invalid", details: { problems: [expect.stringMatching(problem)] } });
    }
    for (const parameters of [{ detail: "summary" }, { detail: "detailed", mock_duration_s: 0 }]) {
      const res = await create(preset({ parameters }));
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      expect(res.json).toMatchObject({ tool_kind: "preset", base_tool: { tool_id: "run_simulation", version: "1.0.0" }, fixed_arguments: { parameters } });
    }
  });

  it("refuses a simulation preset while the simulator hasn't reported its schema", async () => {
    const library = new Library(s.pool);
    const id = `sim_${uuidv7().replace(/-/g, "").slice(0, 20)}`;
    // In a transaction that is rolled back, so the other tests keep the recorded capabilities.
    const error = await inTransaction(s.pool, async (tx) => {
      await tx.query("DELETE FROM simulator_capabilities WHERE backend='default'");
      const e = await library.seedPlatformVersion(tx, id, { ...preset({ parameters: { detail: "summary" } }), name: id }).catch((x) => x);
      throw Object.assign(new Error("rollback"), { inner: e });
    }).catch((e) => e.inner);
    expect(error).toMatchObject({ code: "config_invalid", details: { problems: [expect.stringContaining("the simulator hasn't reported its parameter schema yet")] } });
    expect((await s.pool.query("SELECT 1 FROM simulator_capabilities WHERE backend='default'")).rowCount).toBe(1);
    expect((await s.pool.query("SELECT 1 FROM tool_definitions WHERE tool_id=$1", [id])).rowCount).toBe(0);
  });
});

describe("AC-19: applying the seeded bundle to a fresh workbench (ticket 34)", () => {
  it("saves a valid snapshot that records the bundle with customised: false; removing an item makes it customised", async () => {
    await seedDomainBundles(s.pool);
    const w = await workbench();
    const listed = (await req("GET", `/workbenches/${w.id}/library/items`, { as: w.as })).json.items;
    expect(listed.find((i: any) => i.item_id === "underfill")).toMatchObject({ kind: "bundle", scope: "platform", domain: "underfill", version: "0.2.0", status: "approved" });
    const applied = await apply(w);
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect(applied.json.base_etag).toBe('"0"');
    const saved = await save(w, applied.json.draft, applied.json.base_etag);
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    const snapshot = saved.json.snapshot;
    expect(snapshot.schema).toBe("agent-config-snapshot/2");
    expect(snapshot.bundles).toEqual([{ ...BUNDLE, customised: false }]);
    expect(snapshot.tools.map((t: any) => t.tool_id).sort()).toEqual(["get_simulation_results", "get_simulation_status", "list_files", "read_file", "search_files", DETAILED, QUICK, COMPARE_RECIPES, COMPARE_EXPERIMENT, "write_file"].sort());
    expect(snapshot.skills.map((k: any) => k.skill_id)).toEqual(["underfill-simulation-workflows"]);
    expect(snapshot.prompts.map((p: any) => [p.prompt_id, p.kind])).toEqual([
      ["underfill-system", "system"], ["underfill-run-recipe", "message"], ["underfill-compare-recipes", "message"], ["underfill-compare-experiment", "message"],
    ]);
    const config = await loadRunConfiguration(s.pool, policy, saved.json.id);
    expect(config.systemPrompt).toContain("# Underfill simulation workflows");
    expect(config.systemPrompt).toContain("You are assisting underfill process engineers.");
    expect(config.systemPrompt).not.toContain("{{recipe}}"); // message templates aren't system text
    // The skill requires the presets, so dropping one is refused; dropping write_file is a customisation.
    const withoutPreset = await save(w, { ...applied.json.draft, tools: applied.json.draft.tools.filter((t: any) => t.tool_id !== DETAILED) }, '"1"');
    expect(withoutPreset.json).toMatchObject({ code: "config_invalid", details: { problems: [`skills: underfill-simulation-workflows requires tools that aren't enabled: ${DETAILED}`] } });
    const removed = await save(w, { ...applied.json.draft, tools: applied.json.draft.tools.filter((t: any) => t.tool_id !== "write_file") }, '"1"');
    expect(removed.status, JSON.stringify(removed.json)).toBe(201);
    expect(removed.json.snapshot.bundles).toEqual([{ ...BUNDLE, customised: true }]);
  });
});

describe("AC-20: the agent runs a mock simulation through a seeded preset (ticket 34)", () => {
  it("the simulator receives the fixed parameters, the model can't override them, and lineage matches run_simulation's", async () => {
    await seedDomainBundles(s.pool);
    const w = await workbench();
    // Snapshot 1: the bundle exactly as applied (raw run_simulation is not enabled).
    const applied = (await apply(w)).json;
    const saved = await save(w, applied.draft, applied.base_etag);
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    expect(saved.json.snapshot.bundles).toEqual([{ ...BUNDLE, customised: false }]);
    expect(saved.json.snapshot.tools.some((t: any) => t.tool_id === "run_simulation")).toBe(false);

    const upload = async (path: string, file: string) => {
      const form = new FormData();
      form.set("path", path);
      form.set("file", new Blob([readFileSync(join(FIXTURES, file))]), file);
      const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
      expect(res.status).toBe(201);
      return await res.json() as { id: string; sha256: string };
    };
    const layout = await upload("/inputs/layout-L1-v2.json", "layout-L1-v2.json");
    const recipe = await upload("/inputs/recipe-A-v3.json", "recipe-A-v3.json");
    const material = await upload("/inputs/material-M1-v1.json", "material-M1-v1.json");
    const inputs = [{ name: "layout", version_id: layout.id }, { name: "recipe", version_id: recipe.id }, { name: "material", version_id: material.id }];

    const chat = new Chat(s.pool, noQueue, undefined, policy);
    const session = await chat.createSession(w.userId, w.id, undefined);
    const callTool = (name: string, args: Record<string, unknown>): ScriptedResponse => ({ content: [{ type: "toolCall", id: `call_${uuidv7()}`, name, arguments: args as never }] });
    const resolve = snapshotResolver({ pool: s.pool, policy });
    /** One agent run on the workbench's current snapshot, its model scripted by `steps`; returns the run and its tool executions. */
    const agentRun = async (text: string, steps: ScriptedResponse[], expectTools: (names: string[]) => void) => {
      const run = await chat.sendMessage(w.userId, session.id!, text, "uf-test");
      const outcome = await executeRun({
        pool: s.pool, redis: s.redis, attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30,
        resolve: async (r) => {
          const resolved = await resolve(r);
          expectTools(resolved.tools.map((t) => t.name));
          return { ...resolved, model: agentModel(scriptedModel(), createScriptedStreamFn((_r: ScriptedRequest) => steps.shift()!)) };
        },
      }, run.id!);
      expect(outcome).toMatchObject({ status: "succeeded" });
      const executions = (await s.pool.query("SELECT id, tool_id, tool_version, input, status, result_summary FROM tool_executions WHERE agent_run_id=$1 ORDER BY started_at", [run.id])).rows;
      return { run, executions };
    };

    // Run 1, on the applied bundle: the preset, then an attempt to override its fixed parameters.
    const { run, executions } = await agentRun("Run Recipe A v3 with Layout L1 v2 and Material M1 v1.", [
      callTool(QUICK, { inputs, label: "Recipe A v3 quick preview" }),
      callTool(QUICK, { inputs, parameters: { detail: "detailed", mock_failure: "solver_diverged" } }),
      { content: [{ type: "text", text: "Submitted." }] },
    ], (names) => {
      expect(names).toEqual(expect.arrayContaining([QUICK, DETAILED, "get_simulation_status", "get_simulation_results"]));
      expect(names).not.toContain("run_simulation");
    });
    expect(run.agent_config_version_id).toBe(saved.json.id);
    expect(executions.map((e) => [e.tool_id, e.tool_version, e.status])).toEqual([[QUICK, "0.1.0", "succeeded"], [QUICK, "0.1.0", "failed"]]);
    // The record keeps the preset version and the merged input (agent-tools.md › preset tools).
    expect(executions[0].input).toEqual({ inputs, label: "Recipe A v3 quick preview", parameters: { detail: "summary" } });
    expect(executions[1].result_summary.text).toMatch(/^Validation failed for tool "underfill_quick_preview":\n {2}- parameters: unknown field/);
    const presetSim = JSON.parse(executions[0].result_summary.text).simulation_id as string;
    expect((await s.pool.query("SELECT count(*)::int AS n FROM simulation_runs s JOIN jobs j ON j.id=s.job_id WHERE j.agent_run_id=$1", [run.id])).rows[0].n).toBe(1);

    // Snapshot 2 adds the base tool (an addition, so still uncustomised); run 2 calls it directly with the same parameters.
    const withBase = await save(w, { ...applied.draft, tools: [...applied.draft.tools, { tool_id: "run_simulation", version: "1.0.0" }] }, '"1"');
    expect(withBase.status, JSON.stringify(withBase.json)).toBe(201);
    expect(withBase.json.snapshot.bundles).toEqual([{ ...BUNDLE, customised: false }]);
    const { run: baseRun, executions: baseExecutions } = await agentRun("Run it again with the base tool.", [
      callTool("run_simulation", { inputs, parameters: { detail: "summary" }, label: "Recipe A v3 base tool" }),
      { content: [{ type: "text", text: "Submitted." }] },
    ], (names) => expect(names).toContain("run_simulation"));
    expect(baseRun.agent_config_version_id).toBe(withBase.json.id);
    expect(baseExecutions.map((e) => [e.tool_id, e.tool_version, e.status])).toEqual([["run_simulation", "1.0.0", "succeeded"]]);
    const baseSim = JSON.parse(baseExecutions[0].result_summary.text).simulation_id as string;

    // The job-worker submits to the real Mock Simulator through a recorder.
    const real = client();
    const submitted: SubmitRequest[] = [];
    const recorder: Simulator = {
      capabilities: () => real.capabilities(), submit: (r) => { submitted.push(r); return real.submit(r); }, status: (id) => real.status(id),
      cancel: (id) => real.cancel(id), results: (id) => real.results(id), artifact: (id, a) => real.artifact(id, a), release: (id) => real.release(id),
    };
    const jobWorker = new SimulationWorker({ pool: s.pool, simulator: recorder, files: new Files(s.pool), events: new WorkbenchEvents(s.redis), leaseSeconds: 30 });
    const sims = await waitFor(async () => {
      await jobWorker.runCycle();
      const both = await Promise.all([presetSim, baseSim].map(async (id) => (await req("GET", `/simulations/${id}`, { as: w.as })).json));
      return both.every((x) => ["succeeded", "failed", "cancelled"].includes(x.status)) ? both : undefined;
    }, 30_000);
    expect(sims.map((x) => x.status)).toEqual(["succeeded", "succeeded"]);
    const jobOf = (id: string) => sims.find((x) => x.id === id).job_id;
    const sent = submitted.find((r) => r.platformRef?.job_id === jobOf(presetSim));
    expect(sent?.parameters).toEqual({ detail: "summary" });
    expect(sent?.inputs.map((i) => [i.name, i.sha256]).sort()).toEqual([["layout", layout.sha256], ["material", material.sha256], ["recipe", recipe.sha256]]);
    expect(submitted.find((r) => r.platformRef?.job_id === jobOf(baseSim))?.parameters).toEqual({ detail: "summary" });

    // Outputs: the summary preset gives result.json only (no time series), with the fixed parameters echoed.
    const results = async (id: string) => (await req("GET", `/simulations/${id}/results`, { as: w.as })).json.outputs as any[];
    const presetOut = await results(presetSim);
    const baseOut = await results(baseSim);
    expect(presetOut.map((o) => o.name)).toEqual(["result.json"]);
    const bytes = await (await fetch(`${s.base}/api/v1/files/${presetOut[0].file_id}/versions/${presetOut[0].id}/content`, { headers: { "x-dev-user": w.as } })).text();
    expect(JSON.parse(bytes).parameters).toEqual({ detail: "summary" });
    expect(presetOut[0].sha256).toBe(baseOut[0].sha256); // deterministic mock: same inputs and parameters

    // Lineage from each output: the same graph, apart from the IDs and the tool execution's tool.
    const shape = async (output: any, sim: string, execution: any, agentRun: { id?: string; agent_config_version_id?: string }) => {
      const graph = (await req("GET", `/lineage/files/${output.id}`, { as: w.as })).json;
      const names: Record<string, string> = {
        [`file_version:${output.id}`]: "output", [`simulation_run:${sim}`]: "simulation_run", [`tool_execution:${execution.id}`]: "tool_execution",
        [`agent_run:${agentRun.id}`]: "agent_run", [`agent_config_version:${agentRun.agent_config_version_id}`]: "snapshot",
        [`file_version:${layout.id}`]: "layout", [`file_version:${recipe.id}`]: "recipe", [`file_version:${material.id}`]: "material",
      };
      const edges = graph.edges.map((e: any) => `${names[e.source] ?? e.source} ${e.relation} ${names[e.target] ?? e.target}`).sort();
      const simNode = graph.nodes.find((n: any) => n.key === `simulation_run:${sim}`);
      const toolNode = graph.nodes.find((n: any) => n.key === `tool_execution:${execution.id}`);
      return { edges, truncated: graph.truncated, parameters: simNode.attributes.parameters, inputs: simNode.attributes.inputs.map((i: any) => i.name), tool: [toolNode.attributes.tool_id, toolNode.attributes.tool_version] };
    };
    const viaPreset = await shape(presetOut[0], presetSim, executions[0], run);
    const viaBase = await shape(baseOut[0], baseSim, baseExecutions[0], baseRun);
    expect(viaPreset.edges).toEqual(expect.arrayContaining([
      "output generated_by simulation_run", "simulation_run used layout", "simulation_run used recipe", "simulation_run used material",
      "tool_execution invoked simulation_run", "tool_execution executed_in agent_run", "agent_run configured_by snapshot",
    ]));
    expect(viaPreset.edges.every((e: string) => !/[0-9a-f]{8}-/.test(e))).toBe(true); // every node is accounted for
    expect({ ...viaPreset, tool: undefined }).toEqual({ ...viaBase, tool: undefined });
    expect(viaPreset.tool).toEqual([QUICK, "0.1.0"]);
    expect(viaBase.tool).toEqual(["run_simulation", "1.0.0"]);
  }, 60_000);
});
