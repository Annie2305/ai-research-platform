import { presetBase, presetDefinition, type PresetRow } from "../library/presets.ts";
import { bundleCustomised, mergeBundle, newerVersion, resolveBundle, type BundleReference } from "../library/bundles.ts";
import { createHash } from "node:crypto";
import {
  DEVELOPMENT_API,
  renderSkill,
  SKILL_MAX_RENDERED_BYTES,
  PLATFORM_BASE_PROMPT,
  renderSystemPrompt,
  promptContentSha256,
  renderedBytes,
  skillContentSha256,
  type RenderableSkill,
  type RenderablePrompt,
} from "@arp/agent-runtime";
import type pg from "pg";
import { configInvalid, type CatalogModelRow } from "../catalog/catalog.ts";
import { modelProblems, type ModelPolicy } from "../catalog/model-policy.ts";
import { inTransaction } from "../db/pool.ts";
import { ApiProblem, notFound } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "../workbench/authorization.ts";
import { loadLibraryCaps, type LibraryCaps } from "../library/caps.ts";
import { modelSchema } from "../python/script.ts";

/**
 * Immutable agent configuration snapshots (ADR-014, PR-2.2 to PR-2.4, contract tag `agent-config`, ticket 13).
 *
 * Saving validates the input against the catalogue and writes a new `agent_config_versions` row conditional on
 * `If-Match`, moving `workbenches.current_agent_config_version_id` in the same transaction. The ETag is the quoted
 * version number; before the first save a workbench's ETag is `"0"`.
 */
export const SNAPSHOT_SCHEMA = "agent-config-snapshot/2";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface SnapshotInput {
  model: { catalog_entry_id: string };
  parameters: { thinking_level?: ThinkingLevel; max_output_tokens?: number; workbench_prompt?: string };
  tools: { tool_id: string; version: string }[];
  skills: { skill_id: string; version: string }[];
  prompts?: { prompt_id: string; version: string }[];
  bundles?: BundleReference[];
  limits?: { python?: { job_timeout_s?: number } };
}

export interface Snapshot {
  schema: typeof SNAPSHOT_SCHEMA | "agent-config-snapshot/1";
  model: { catalog_entry_id: string; provider_id: string; model_id: string; revision: number };
  parameters: SnapshotInput["parameters"];
  tools: { tool_id: string; version: string }[];
  skills: { skill_id: string; version: string; content_sha256: string }[];
  prompts?: { prompt_id: string; version: string; kind: "system" | "message"; content_sha256: string }[];
  bundles?: (BundleReference & { customised: boolean })[];
  limits: NonNullable<SnapshotInput["limits"]>;
}

interface VersionRow {
  id: string;
  workbench_id: string;
  version: number;
  snapshot: Snapshot;
  snapshot_sha256: string;
  created_by: string | null;
  created_at: Date;
}

const toVersion = (r: VersionRow) => ({
  id: r.id,
  workbench_id: r.workbench_id,
  version: r.version,
  snapshot: r.snapshot,
  snapshot_sha256: r.snapshot_sha256,
  created_by: r.created_by,
  created_at: r.created_at.toISOString(),
});

export const etagOf = (version: number) => `"${version}"`;

/** The one hash of a snapshot: sha256 over stable JSON (sorted keys). */
export const snapshotSha256 = (snapshot: Snapshot) => createHash("sha256").update(canonical(snapshot)).digest("hex");

/** Stable JSON (sorted keys) so the hash identifies the content. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

interface SkillRow {
  skill_id: string;
  version: string;
  owner_workbench_id: string | null;
  body_md: string;
  text_resources: Record<string, string>;
  allowed_tools: string[];
  content_sha256: string;
  status: string;
  visibility: string;
}

const renderable = (s: SkillRow): RenderableSkill => ({ skillId: s.skill_id, version: s.version, body: s.body_md, resources: s.text_resources });

interface PromptRow {
  prompt_id: string;
  version: string;
  owner_workbench_id: string | null;
  kind: "system" | "message";
  body: string;
  variables: string[];
  content_sha256: string;
  status: string;
}

interface ToolRow {
  tool_id: string;
  version: string;
  owner_workbench_id: string | null;
  kind: string;
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  status: string;
}

const renderablePrompt = (p: PromptRow): RenderablePrompt => ({ promptId: p.prompt_id, version: p.version, kind: p.kind, body: p.body, variables: p.variables });

export interface ConfigurationUsage {
  systemBytes: number;
  toolBytes: number;
  /** Conservative fallback until the catalogue supplies a model token counter: one UTF-8 byte per token. */
  fixedInputTokens: number;
  outputReserveTokens: number;
  contextWindow: number;
}

export function configurationUsage(systemPrompt: string, tools: (Pick<ToolRow, "name" | "description" | "input_schema"> & { kind?: string })[], entry: CatalogModelRow, parameters: SnapshotInput["parameters"]): ConfigurationUsage {
  const systemBytes = renderedBytes(systemPrompt);
  // What the model receives: a script tool's schema as rendered for it (`modelSchema`), not as stored (ticket 36).
  const toolBytes = tools.length ? renderedBytes(JSON.stringify(tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.kind === "script" ? modelSchema(tool.input_schema) : tool.input_schema })))) : 0;
  return {
    systemBytes,
    toolBytes,
    fixedInputTokens: systemBytes + toolBytes,
    outputReserveTokens: Math.min(Number(entry.pi_model.maxTokens), parameters.max_output_tokens ?? Infinity),
    contextWindow: Number(entry.pi_model.contextWindow),
  };
}

export function configurationBudgetProblems(usage: ConfigurationUsage, toolCount: number, caps: LibraryCaps): string[] {
  const problems: string[] = [];
  if (usage.systemBytes > caps.systemMaxBytes) problems.push(`system: renders to ${usage.systemBytes} bytes, over the ${caps.systemMaxBytes}-byte total cap (D-09)`);
  if (toolCount > caps.toolsMax) problems.push(`tools: ${toolCount} enabled, over the ${caps.toolsMax}-tool cap (D-09)`);
  if (usage.fixedInputTokens + usage.outputReserveTokens > Math.floor(usage.contextWindow / 2)) {
    problems.push(`context: fixed input ${usage.fixedInputTokens} estimated tokens (UTF-8 byte fallback) plus output reserve ${usage.outputReserveTokens} exceeds 50% of the ${usage.contextWindow}-token context window (D-09)`);
  }
  return problems;
}

async function skillVisible(db: Queryable, row: SkillRow, workbenchId: string): Promise<boolean> {
  return row.owner_workbench_id === null
    ? row.visibility === "all" || !!(await db.query("SELECT 1 FROM skill_visibility WHERE skill_id = $1 AND workbench_id = $2", [row.skill_id, workbenchId])).rowCount
    : row.owner_workbench_id === workbenchId;
}

/** Resolves immutable references and checks current visibility/status for both saves and new runs. */
export async function resolveContents(db: Queryable, workbenchId: string, refs: Pick<SnapshotInput, "skills" | "tools" | "prompts">, caps: LibraryCaps) {
  const problems: string[] = [];
  const tools: ToolRow[] = [];
  const toolIds = new Set<string>();
  const toolNames = new Set<string>();
  const builtinNames = new Set((await db.query<{ name: string }>("SELECT DISTINCT name FROM tool_definitions WHERE kind = 'builtin'")).rows.map((row) => row.name));
  for (const tool of refs.tools) {
    if (toolIds.has(tool.tool_id)) problems.push(`tools: ${tool.tool_id} is listed twice`);
    toolIds.add(tool.tool_id);
    const row = (await db.query<ToolRow>("SELECT * FROM tool_definitions WHERE tool_id = $1 AND version = $2", [tool.tool_id, tool.version])).rows[0];
    if (!row || (row.owner_workbench_id !== null && row.owner_workbench_id !== workbenchId)) {
      problems.push(`tools: unknown tool version ${tool.tool_id} ${tool.version}`);
      continue;
    }
    if (row.status !== "approved") problems.push(`tools: ${tool.tool_id} ${tool.version} is withdrawn`);
    if (toolNames.has(row.name)) problems.push(`tools: duplicate name ${row.name}`);
    toolNames.add(row.name);
    if (row.kind !== "builtin" && builtinNames.has(row.name)) problems.push(`tools: ${row.name} shadows a builtin tool`);
    if (row.kind === "preset") {
      try { await presetBase(db, presetDefinition(row as unknown as PresetRow)); }
      catch (e) { if (!(e instanceof ApiProblem)) throw e; problems.push(`tools: invalid preset ${row.tool_id}: ${e.message}`); }
    } else if (row.kind !== "builtin" && row.kind !== "script") problems.push(`tools: unsupported handler kind ${row.kind}`);
    // A script tool (ADR-023) was validated when it was registered and is immutable; it needs Python execution enabled
    // on the platform when called, never `run_python` in the snapshot.
    tools.push(row);
  }
  const skills: RenderableSkill[] = [];
  const skillRefs: Snapshot["skills"] = [];
  const seenSkills = new Set<string>();
  for (const skill of refs.skills) {
    if (seenSkills.has(skill.skill_id)) problems.push(`skills: ${skill.skill_id} is listed twice`);
    seenSkills.add(skill.skill_id);
    const row = (await db.query<SkillRow>("SELECT * FROM skills WHERE skill_id = $1 AND version = $2", [skill.skill_id, skill.version])).rows[0];
    if (!row || !await skillVisible(db, row, workbenchId)) {
      problems.push(`skills: unknown skill version ${skill.skill_id} ${skill.version}`);
      continue;
    }
    if (row.status !== "approved") problems.push(`skills: ${skill.skill_id} ${skill.version} has been withdrawn`);
    const rendered = renderable(row);
    const hash = skillContentSha256(rendered);
    if (row.content_sha256 !== hash || ("content_sha256" in skill && skill.content_sha256 !== hash)) problems.push(`skill ${skill.skill_id} ${skill.version} doesn't match the snapshot`);
    const missing = row.allowed_tools.filter((toolId) => !toolNames.has(toolId));
    if (missing.length) problems.push(`skills: ${skill.skill_id} requires tools that aren't enabled: ${missing.join(", ")}`);
    const bytes = renderedBytes(renderSkill(rendered));
    if (bytes > SKILL_MAX_RENDERED_BYTES) problems.push(`skills: ${skill.skill_id} renders to ${bytes} bytes, over the ${SKILL_MAX_RENDERED_BYTES}-byte cap per skill (D-07)`);
    skills.push(rendered);
    skillRefs.push({ skill_id: row.skill_id, version: row.version, content_sha256: hash });
  }
  const prompts: RenderablePrompt[] = [];
  const promptRefs: NonNullable<Snapshot["prompts"]> = [];
  const seenPrompts = new Set<string>();
  for (const prompt of refs.prompts ?? []) {
    if (seenPrompts.has(prompt.prompt_id)) problems.push(`prompts: ${prompt.prompt_id} is listed twice`);
    seenPrompts.add(prompt.prompt_id);
    const row = (await db.query<PromptRow>("SELECT * FROM prompts WHERE prompt_id = $1 AND version = $2", [prompt.prompt_id, prompt.version])).rows[0];
    if (!row || (row.owner_workbench_id !== null && row.owner_workbench_id !== workbenchId)) {
      problems.push(`prompts: unknown prompt version ${prompt.prompt_id} ${prompt.version}`);
      continue;
    }
    if (row.status !== "approved") problems.push(`prompts: ${prompt.prompt_id} ${prompt.version} has been withdrawn`);
    const rendered = renderablePrompt(row);
    const hash = promptContentSha256(rendered);
    if (row.content_sha256 !== hash || ("content_sha256" in prompt && prompt.content_sha256 !== hash) || ("kind" in prompt && prompt.kind !== row.kind)) problems.push(`prompt ${prompt.prompt_id} ${prompt.version} doesn't match the snapshot`);
    const bytes = renderedBytes(row.body);
    if (bytes > caps.promptMaxBytes) problems.push(`prompts: ${prompt.prompt_id} has ${bytes} bytes, over the ${caps.promptMaxBytes}-byte prompt cap (D-09)`);
    prompts.push(rendered);
    promptRefs.push({ prompt_id: row.prompt_id, version: row.version, kind: row.kind, content_sha256: hash });
  }
  return { tools, skills, skillRefs, prompts, promptRefs, problems };
}

/** Validates a schema-2 snapshot without changing the shape/content of any existing schema-1 snapshot. */
export async function buildSnapshot(db: Queryable, policy: ModelPolicy, workbenchId: string, input: SnapshotInput, caps: LibraryCaps = loadLibraryCaps()): Promise<Snapshot> {
  const entry = isUuid(input.model.catalog_entry_id)
    ? (await db.query<CatalogModelRow>("SELECT * FROM model_catalog_entries WHERE id = $1", [input.model.catalog_entry_id])).rows[0]
    : undefined;
  const content = await resolveContents(db, workbenchId, input, caps);
  const problems = content.problems;
  if (!entry) problems.push("model: no such catalogue entry");
  else {
    if (entry.status !== "approved") problems.push(`model: ${entry.provider_id}/${entry.model_id} revision ${entry.revision} is ${entry.status}, not approved`);
    problems.push(...modelProblems(entry.pi_model, policy).map((problem) => `model: ${problem}`));
    if (input.parameters.max_output_tokens !== undefined && input.parameters.max_output_tokens > Number(entry.pi_model.maxTokens)) problems.push(`parameters.max_output_tokens exceeds the model's maximum of ${entry.pi_model.maxTokens}`);
    const systemPrompt = renderSystemPrompt({ basePrompt: PLATFORM_BASE_PROMPT, skills: content.skills, prompts: content.prompts, workbenchPrompt: input.parameters.workbench_prompt });
    problems.push(...configurationBudgetProblems(configurationUsage(systemPrompt, content.tools, entry, input.parameters), input.tools.length, caps));
  }
  const bundles: NonNullable<Snapshot["bundles"]> = [];
  const seenBundles = new Set<string>();
  for (const ref of input.bundles ?? []) {
    if (seenBundles.has(ref.bundle_id)) problems.push(`bundles: ${ref.bundle_id} is listed twice`);
    seenBundles.add(ref.bundle_id);
    const bundle = await resolveBundle(db, workbenchId, ref);
    bundles.push({ bundle_id: ref.bundle_id, version: ref.version, customised: bundleCustomised(bundle.manifest, input) });
  }
  if (problems.length) throw configInvalid("The agent configuration is invalid", problems);
  return {
    schema: SNAPSHOT_SCHEMA,
    model: { catalog_entry_id: entry!.id, provider_id: entry!.provider_id, model_id: entry!.model_id, revision: entry!.revision },
    parameters: input.parameters,
    tools: input.tools.map((tool) => ({ tool_id: tool.tool_id, version: tool.version })),
    skills: content.skillRefs,
    prompts: content.promptRefs,
    bundles,
    limits: input.limits ?? {},
  };
}

export class AgentConfigs {
  constructor(
    private readonly pool: pg.Pool,
    private readonly policy: ModelPolicy,
    private readonly caps: LibraryCaps = loadLibraryCaps(),
  ) {}

  async current(userId: string, workbenchId: string) {
    await authorize(this.pool, userId, workbenchId, "workbench.read");
    const { rows } = await this.pool.query<VersionRow>(
      `SELECT v.* FROM workbenches w JOIN agent_config_versions v ON v.id = w.current_agent_config_version_id WHERE w.id = $1`,
      [workbenchId],
    );
    if (!rows[0]) throw notFound();
    return toVersion(rows[0]);
  }

  async applyBundle(userId: string, workbenchId: string, ref: BundleReference, input?: SnapshotInput) {
    await authorize(this.pool, userId, workbenchId, "agent_config.write");
    return inTransaction(this.pool, async (tx) => {
      // A consistent base ETag is returned even when another owner saves concurrently.
      await tx.query("SELECT 1 FROM workbenches WHERE id=$1 FOR SHARE", [workbenchId]);
      const current = (await tx.query<VersionRow>(
        "SELECT v.* FROM workbenches w JOIN agent_config_versions v ON v.id=w.current_agent_config_version_id WHERE w.id=$1", [workbenchId],
      )).rows[0];
      const base = input ?? current?.snapshot;
      if (!base) throw configInvalid("A draft with a model is required before the first configuration save", ["draft: required"]);
      const bundle = await resolveBundle(tx, workbenchId, ref);
      const draft = mergeBundle(base, ref, bundle.manifest);
      await buildSnapshot(tx, this.policy, workbenchId, draft, this.caps);
      return { draft, base_etag: etagOf(current?.version ?? 0) };
    });
  }

  async bundleUpdates(userId: string, workbenchId: string) {
    const current = await this.current(userId, workbenchId);
    const items = [];
    for (const ref of current.snapshot.bundles ?? []) {
      const versions = (await this.pool.query<{ version: string }>(
        "SELECT version FROM domain_bundles WHERE bundle_id=$1 AND status='approved' AND (owner_workbench_id IS NULL OR owner_workbench_id=$2)", [ref.bundle_id, workbenchId],
      )).rows;
      let latest = ref.version;
      for (const row of versions) if (newerVersion(row.version, latest)) latest = row.version;
      items.push({ bundle_id: ref.bundle_id, version: ref.version, latest_version: latest, update_available: latest !== ref.version });
    }
    return { items };
  }

  async save(userId: string, workbenchId: string, ifMatch: string, input: SnapshotInput) {
    await authorize(this.pool, userId, workbenchId, "agent_config.write");
    return inTransaction(this.pool, async (tx) => {
      // Lock the workbench row first, then read: a waiter re-reads the committed pointer after the lock is released.
      await tx.query("SELECT 1 FROM workbenches WHERE id = $1 FOR UPDATE", [workbenchId]);
      // Again under the lock membership changes also take, so an owner demoted meanwhile can't save (ticket 24).
      await authorize(tx, userId, workbenchId, "agent_config.write");
      const wb = await tx.query<{ current: number | null; latest: number | null }>(
        `SELECT (SELECT v.version FROM workbenches w JOIN agent_config_versions v ON v.id = w.current_agent_config_version_id WHERE w.id = $1) AS current,
                (SELECT max(version) FROM agent_config_versions WHERE workbench_id = $1) AS latest`,
        [workbenchId],
      );
      const currentVersion = wb.rows[0]?.current ?? 0;
      // Versions only grow; backfilled versions (migration 0003) exist without being current.
      const nextVersion = Math.max(currentVersion, wb.rows[0]?.latest ?? 0) + 1;
      if (ifMatch.replace(/^W\//, "") !== etagOf(currentVersion)) {
        throw new ApiProblem(409, "version_conflict", "The configuration changed since you loaded it", { current_etag: etagOf(currentVersion) });
      }
      const snapshot = await buildSnapshot(tx, this.policy, workbenchId, input, this.caps);
      let rows: VersionRow[];
      try {
        ({ rows } = await tx.query<VersionRow>(
          `INSERT INTO agent_config_versions (id, workbench_id, version, snapshot, snapshot_sha256, created_by)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING *`,
          [uuidv7(), workbenchId, nextVersion, JSON.stringify(snapshot), snapshotSha256(snapshot), userId],
        ));
      } catch (e) {
        if ((e as { code?: string }).code === "23505") throw new ApiProblem(409, "version_conflict", "The configuration changed since you loaded it");
        throw e;
      }
      await tx.query("UPDATE workbenches SET current_agent_config_version_id = $2, updated_at = now() WHERE id = $1", [workbenchId, rows[0]!.id]);
      return toVersion(rows[0]!);
    });
  }

  async list(userId: string, workbenchId: string) {
    await authorize(this.pool, userId, workbenchId, "workbench.read");
    const { rows } = await this.pool.query<VersionRow>("SELECT * FROM agent_config_versions WHERE workbench_id = $1 ORDER BY version DESC", [workbenchId]);
    return rows.map(toVersion);
  }

  async get(userId: string, versionId: string) {
    if (!isUuid(versionId)) throw notFound();
    const { rows } = await this.pool.query<VersionRow>("SELECT * FROM agent_config_versions WHERE id = $1", [versionId]);
    if (!rows[0]) throw notFound();
    await authorize(this.pool, userId, rows[0].workbench_id, "workbench.read");
    return toVersion(rows[0]);
  }
}

/** Everything the worker/admission check needs from the run's immutable configuration. */
export interface RunConfiguration {
  versionId: string;
  snapshot: Snapshot;
  entry: CatalogModelRow;
  skills: RenderableSkill[];
  prompts: RenderablePrompt[];
  systemPrompt: string;
  usage: ConfigurationUsage;
}

export class RunConfigError extends Error {}

export async function loadRunConfiguration(db: Queryable, policy: ModelPolicy, versionId: string, caps: LibraryCaps = loadLibraryCaps()): Promise<RunConfiguration> {
  const version = (await db.query<VersionRow>("SELECT * FROM agent_config_versions WHERE id = $1", [versionId])).rows[0];
  if (!version) throw new RunConfigError("the run's configuration snapshot doesn't exist");
  const snapshot = version.snapshot;
  if (snapshot.schema !== SNAPSHOT_SCHEMA && snapshot.schema !== "agent-config-snapshot/1") throw new RunConfigError(`unsupported snapshot schema ${String(snapshot.schema)}`);
  const entry = (await db.query<CatalogModelRow>("SELECT * FROM model_catalog_entries WHERE id = $1", [snapshot.model.catalog_entry_id])).rows[0];
  if (!entry) throw new RunConfigError("the snapshot's catalogue entry doesn't exist");
  if (entry.status === "revoked") throw new RunConfigError(`model ${entry.provider_id}/${entry.model_id} revision ${entry.revision} has been revoked`);
  const problems = modelProblems(entry.pi_model, policy);
  if (entry.pi_model.api === DEVELOPMENT_API && !policy.development) problems.push("the development model runs only in local and ci");
  const content = await resolveContents(db, version.workbench_id, { ...snapshot, prompts: snapshot.schema === "agent-config-snapshot/1" ? [] : snapshot.prompts }, caps);
  problems.push(...content.problems);
  const systemPrompt = renderSystemPrompt({ basePrompt: PLATFORM_BASE_PROMPT, skills: content.skills, prompts: content.prompts, workbenchPrompt: snapshot.parameters.workbench_prompt });
  const usage = configurationUsage(systemPrompt, content.tools, entry, snapshot.parameters);
  problems.push(...configurationBudgetProblems(usage, snapshot.tools.length, caps));
  if (problems.length) throw new RunConfigError(problems.join("; "));
  return { versionId, snapshot, entry, skills: content.skills, prompts: content.prompts, systemPrompt, usage };
}
