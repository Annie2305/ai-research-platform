import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import type pg from "pg";
import { inTransaction } from "../db/pool.ts";
import { ApiProblem } from "../errors.ts";
import type { BundleManifest } from "./bundles.ts";
import { Library, type ItemInput } from "./library.ts";
import { itemInput } from "./routes.ts";

/**
 * Built-in Domain Bundles as version-controlled data (ADR-023, PR-2.10; ticket 34). Each subdirectory of
 * `apps/api/domain-bundles` holds one platform-scope bundle: a `bundle.json` naming its skills, prompts, preset and
 * script tools and the bundle manifest, plus the Markdown files their bodies (and the `.py` files script code) come from. Nothing here knows any domain: it seeds
 * whatever the directory contains. Each expanded item is validated against the admin registration route's request
 * schema (`itemInput`), then registered through the same `Library` validation as an admin registration.
 *
 * The job-worker seeds once this process has read the simulator's parameter schema (`DomainBundleSeeder`), because a
 * preset over `run_simulation` is validated against it at registration (`checkPresetSimulatorParameters`). Seeding is
 * one transaction under an advisory lock, so concurrent job-workers seed once. An unchanged version is left alone;
 * different content at an existing version fails the whole seed, because Library versions are immutable.
 * Symbolic links are refused: a bundle directory, its `bundle.json` and every body file must be real files inside it.
 */
export const DOMAIN_BUNDLES_DIR = fileURLToPath(new URL("../../domain-bundles", import.meta.url));
const SEED_LOCK = "arp:domain-bundle-seed";

interface SeedFile {
  skills?: (Omit<ItemInput, "kind" | "body_md"> & { skill_id: string; body_md_file: string })[];
  prompts?: (Omit<ItemInput, "kind" | "body"> & { prompt_id: string; body_file: string })[];
  /** Preset tools, or script tools (`tool_kind: "script"`) whose code comes from `code_file` (a `.py` file in the bundle). */
  tools?: (Omit<ItemInput, "kind" | "code_text"> & { tool_id: string; code_file?: string })[];
  bundle: Omit<ItemInput, "kind" | "manifest"> & { bundle_id: string; manifest: BundleManifest };
}
export interface SeedItem { item_id: string; input: ItemInput }
export interface SeedResult { inserted: string[]; unchanged: string[] }

const SEED_KEYS = new Set(["$comment", "skills", "prompts", "tools", "bundle"]);
// Options as the API's (app.ts): no coercion, defaults or removal, so a seed item passes exactly when the route would.
// One validator per `oneOf` branch of the route's schema (the branches are told apart by `kind`), for precise problems.
const ajv = new Ajv({ strict: false, allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
const branchKey = (kind: string, toolKind?: unknown) => kind === "tool" ? `tool:${String(toolKind)}` : kind;
const itemValidators = new Map(itemInput.oneOf.map((branch) => [branchKey(branch.properties.kind.const, "tool_kind" in branch.properties ? branch.properties.tool_kind.const : undefined), ajv.compile(branch)]));

/** Reads every bundle directory, in name order. Within a bundle: skills, prompts, tools, then the bundle itself. */
export function loadDomainBundles(dir: string = DOMAIN_BUNDLES_DIR): SeedItem[] {
  const items: SeedItem[] = [];
  for (const name of readdirSync(dir).sort()) {
    const bundleDir = join(dir, name);
    const stat = lstatSync(bundleDir);
    if (stat.isSymbolicLink()) throw new Error(`${bundleDir}: bundle directories can't be symbolic links`);
    if (!stat.isDirectory()) continue;
    items.push(...loadBundle(bundleDir));
  }
  return items;
}

function loadBundle(bundleDir: string): SeedItem[] {
  const where = (msg: string) => new Error(`${join(bundleDir, "bundle.json")}: ${msg}`);
  const realDir = realpathSync(bundleDir);
  /** A regular file inside this bundle's directory (no symbolic link anywhere on the way), as UTF-8 text. */
  const read = (path: unknown, field: string) => {
    if (typeof path !== "string" || !path) throw where(`${field} is required`);
    const full = resolve(bundleDir, path);
    const inside = (root: string, p: string) => { const rel = relative(root, p); return !!rel && !rel.startsWith("..") && !isAbsolute(rel); };
    if (!inside(bundleDir, full)) throw where(`${field} must stay inside the bundle directory`);
    if (lstatSync(full).isSymbolicLink() || !inside(realDir, realpathSync(full))) throw where(`${field} can't be (or pass through) a symbolic link`);
    return readFileSync(full, "utf8");
  };
  let file: SeedFile;
  try { file = JSON.parse(read("bundle.json", "bundle.json")) as SeedFile; }
  catch (e) { throw e instanceof SyntaxError ? where(`invalid JSON: ${e.message}`) : e; }
  if (!file || typeof file !== "object" || Array.isArray(file)) throw where("must be a JSON object");
  const unknown = Object.keys(file).filter((k) => !SEED_KEYS.has(k));
  if (unknown.length) throw where(`unknown keys ${unknown.join(", ")}`);
  if (!file.bundle || typeof file.bundle.bundle_id !== "string" || !file.bundle.bundle_id) throw where("bundle.bundle_id is required");
  const items: SeedItem[] = [];
  for (const { skill_id, body_md_file, ...rest } of file.skills ?? []) {
    items.push({ item_id: skill_id, input: { ...rest, kind: "skill", body_md: read(body_md_file, `skill ${skill_id} body_md_file`) } });
  }
  for (const { prompt_id, body_file, ...rest } of file.prompts ?? []) {
    items.push({ item_id: prompt_id, input: { ...rest, kind: "prompt", body: read(body_file, `prompt ${prompt_id} body_file`) } });
  }
  for (const { tool_id, code_file, ...rest } of file.tools ?? []) {
    // `tool_kind` defaults to "preset" only when absent; any other explicit kind fails validation below.
    if (rest.tool_kind === "script") items.push({ item_id: tool_id, input: { ...rest, kind: "tool", tool_kind: "script", code_text: read(code_file, `tool ${tool_id} code_file`) } });
    else if (code_file !== undefined) throw where(`tool ${tool_id}: code_file is only for script tools (tool_kind "script")`);
    else items.push({ item_id: tool_id, input: { ...rest, kind: "tool", tool_kind: Object.hasOwn(rest, "tool_kind") ? rest.tool_kind : "preset" } });
  }
  const { bundle_id, ...bundle } = file.bundle;
  items.push({ item_id: bundle_id, input: { ...bundle, kind: "bundle" } });
  for (const { item_id, input } of items) {
    const id: unknown = item_id;
    if (typeof id !== "string" || !id) throw where(`every ${input.kind} needs a string ID`);
    const validate = itemValidators.get(branchKey(input.kind, input.tool_kind));
    if (!validate) throw where(`tool ${item_id}: unknown tool_kind ${JSON.stringify(input.tool_kind)} (a built-in bundle seeds "preset" or "script" tools)`);
    if (!validate(input)) {
      const problems = (validate.errors ?? []).map((e) => `${e.instancePath || "(root)"} ${e.message ?? "is invalid"}`);
      throw where(`${input.kind} ${item_id} doesn't match the Library registration schema: ${[...new Set(problems)].slice(0, 10).join("; ")}`);
    }
  }
  // Every item the directory defines belongs to its bundle; a stray one would be seeded but never applied.
  const manifest = bundle.manifest;
  const listed = new Set([
    ...manifest.skills.map((r) => `${r.skill_id} ${r.version}`),
    ...(manifest.prompts ?? []).map((r) => `${r.prompt_id} ${r.version}`),
    ...manifest.tools.map((r) => `${r.tool_id} ${r.version}`),
  ]);
  const stray = items.filter((i) => i.input.kind !== "bundle" && !listed.has(`${i.item_id} ${i.input.version}`)).map((i) => `${i.item_id} ${i.input.version}`);
  if (stray.length) throw where(`items missing from the bundle manifest: ${stray.join(", ")}`);
  return items;
}

/** Seeds `items` inside `tx` (an open transaction). */
export async function seedItems(tx: pg.PoolClient, library: Library, items: SeedItem[]): Promise<SeedResult> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SEED_LOCK]);
  const result: SeedResult = { inserted: [], unchanged: [] };
  for (const { item_id, input } of items) {
    const outcome = await library.seedPlatformVersion(tx, item_id, input);
    result[outcome].push(`${input.kind} ${item_id} ${input.version}`);
  }
  return result;
}

export async function seedDomainBundles(pool: pg.Pool, dir: string = DOMAIN_BUNDLES_DIR, library = new Library(pool)): Promise<SeedResult> {
  const items = loadDomainBundles(dir);
  return inTransaction(pool, (tx) => seedItems(tx, library, items));
}

type Log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

/**
 * The job-worker's seeding step, called after every simulation pass with whether this process has read the
 * capabilities from its configured simulator (`SimulationWorker.capabilitiesReported`). A capabilities row left by a
 * previous deployment or another simulator endpoint never counts. Seeds once per process; a failed seed is retried
 * after `retryMs`.
 */
export class DomainBundleSeeder {
  private seeded = false;
  private waitingLogged = false;
  private nextAt = 0;
  constructor(private readonly pool: pg.Pool, private readonly log: Log, private readonly options: { dir?: string; retryMs?: number; now?: () => number } = {}) {}

  get done(): boolean { return this.seeded; }

  async afterPass(capabilitiesReported: boolean): Promise<SeedResult | undefined> {
    // Monotonic (ticket 50): a wall-clock step back must not postpone the retry, nor a step forward hurry it.
    const now = this.options.now ?? (() => performance.now());
    if (this.seeded || now() < this.nextAt) return undefined;
    if (!capabilitiesReported) {
      if (!this.waitingLogged) this.log("warn", "domain bundles not seeded yet: the simulator hasn't reported its parameter schema");
      this.waitingLogged = true;
      return undefined;
    }
    try {
      const result = await seedDomainBundles(this.pool, this.options.dir);
      this.seeded = true;
      this.log("info", "domain bundles seeded", { inserted: result.inserted, unchanged: result.unchanged.length });
      return result;
    } catch (e) {
      this.nextAt = now() + (this.options.retryMs ?? 60_000);
      this.log("error", "domain bundle seeding failed", { error: (e as Error).message, ...(e instanceof ApiProblem && e.details ? { details: e.details } : {}) });
      return undefined;
    }
  }
}
