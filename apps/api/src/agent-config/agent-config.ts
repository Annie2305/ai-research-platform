import { createHash } from "node:crypto";
import {
  DEVELOPMENT_API,
  renderSkill,
  SKILL_MAX_RENDERED_BYTES,
  SKILLS_MAX_TOTAL_RENDERED_BYTES,
  renderedBytes,
  skillContentSha256,
  type RenderableSkill,
} from "@arp/agent-runtime";
import type pg from "pg";
import { configInvalid, type CatalogModelRow } from "../catalog/catalog.ts";
import { modelProblems, type ModelPolicy } from "../catalog/model-policy.ts";
import { inTransaction } from "../db/pool.ts";
import { ApiProblem, notFound } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "../workbench/authorization.ts";

/**
 * Immutable agent configuration snapshots (ADR-014, PR-2.2 to PR-2.4, contract tag `agent-config`, ticket 13).
 *
 * Saving validates the input against the catalogue and writes a new `agent_config_versions` row conditional on
 * `If-Match`, moving `workbenches.current_agent_config_version_id` in the same transaction. The ETag is the quoted
 * version number; before the first save a workbench's ETag is `"0"`.
 */
export const SNAPSHOT_SCHEMA = "agent-config-snapshot/1";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface SnapshotInput {
  model: { catalog_entry_id: string };
  parameters: { thinking_level?: ThinkingLevel; max_output_tokens?: number; workbench_prompt?: string };
  tools: { tool_id: string; version: string }[];
  skills: { skill_id: string; version: string }[];
  limits?: { python?: { job_timeout_s?: number } };
}

export interface Snapshot {
  schema: typeof SNAPSHOT_SCHEMA;
  model: { catalog_entry_id: string; provider_id: string; model_id: string; revision: number };
  parameters: SnapshotInput["parameters"];
  tools: { tool_id: string; version: string }[];
  skills: { skill_id: string; version: string; content_sha256: string }[];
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
function canonical(value: unknown): string {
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

/** Validates a snapshot input against the catalogue. Returns the snapshot to store, or throws `config_invalid`. */
export async function buildSnapshot(db: Queryable, policy: ModelPolicy, workbenchId: string, input: SnapshotInput): Promise<Snapshot> {
  const problems: string[] = [];

  const entry = isUuid(input.model.catalog_entry_id)
    ? (await db.query<CatalogModelRow>("SELECT * FROM model_catalog_entries WHERE id = $1", [input.model.catalog_entry_id])).rows[0]
    : undefined;
  if (!entry) problems.push("model: no such catalogue entry");
  else {
    if (entry.status !== "approved") problems.push(`model: ${entry.provider_id}/${entry.model_id} revision ${entry.revision} is ${entry.status}, not approved`);
    problems.push(...modelProblems(entry.pi_model, policy).map((p) => `model: ${p}`));
    const maxTokens = Number(entry.pi_model.maxTokens);
    if (input.parameters.max_output_tokens !== undefined && input.parameters.max_output_tokens > maxTokens) {
      problems.push(`parameters.max_output_tokens exceeds the model's maximum of ${maxTokens}`);
    }
  }

  const toolIds = new Set<string>();
  for (const t of input.tools) {
    if (toolIds.has(t.tool_id)) problems.push(`tools: ${t.tool_id} is listed twice`);
    toolIds.add(t.tool_id);
    const row = (await db.query<{ status: string; owner_workbench_id: string | null }>(
      "SELECT status, owner_workbench_id FROM tool_definitions WHERE tool_id = $1 AND version = $2", [t.tool_id, t.version],
    )).rows[0];
    if (!row || (row.owner_workbench_id !== null && row.owner_workbench_id !== workbenchId)) problems.push(`tools: unknown tool version ${t.tool_id} ${t.version}`);
    else if (row.status !== "approved") problems.push(`tools: ${t.tool_id} ${t.version} is withdrawn`);
  }

  const skills: Snapshot["skills"] = [];
  let total = 0;
  const seenSkills = new Set<string>();
  for (const s of input.skills) {
    if (seenSkills.has(s.skill_id)) problems.push(`skills: ${s.skill_id} is listed twice`);
    seenSkills.add(s.skill_id);
    const row = (await db.query<SkillRow>("SELECT * FROM skills WHERE skill_id = $1 AND version = $2", [s.skill_id, s.version])).rows[0];
    const visible = row && (row.owner_workbench_id === null
      ? row.visibility === "all" || (await db.query("SELECT 1 FROM skill_visibility WHERE skill_id = $1 AND workbench_id = $2", [s.skill_id, workbenchId])).rowCount
      : row.owner_workbench_id === workbenchId);
    if (!row || !visible) {
      problems.push(`skills: unknown skill version ${s.skill_id} ${s.version}`);
      continue;
    }
    if (row.status !== "approved") problems.push(`skills: ${s.skill_id} ${s.version} is withdrawn`);
    const missing = row.allowed_tools.filter((t) => !toolIds.has(t));
    if (missing.length) problems.push(`skills: ${s.skill_id} requires tools that aren't enabled: ${missing.join(", ")}`);
    const bytes = renderedBytes(renderSkill(renderable(row)));
    total += bytes;
    if (bytes > SKILL_MAX_RENDERED_BYTES) problems.push(`skills: ${s.skill_id} renders to ${bytes} bytes, over the ${SKILL_MAX_RENDERED_BYTES}-byte cap per skill (D-07)`);
    skills.push({ skill_id: row.skill_id, version: row.version, content_sha256: row.content_sha256 });
  }
  if (total > SKILLS_MAX_TOTAL_RENDERED_BYTES) problems.push(`skills: together they render to ${total} bytes, over the ${SKILLS_MAX_TOTAL_RENDERED_BYTES}-byte total cap (D-07)`);

  if (problems.length) throw configInvalid("The agent configuration is invalid", problems);
  return {
    schema: SNAPSHOT_SCHEMA,
    model: { catalog_entry_id: entry!.id, provider_id: entry!.provider_id, model_id: entry!.model_id, revision: entry!.revision },
    parameters: input.parameters,
    tools: input.tools.map((t) => ({ tool_id: t.tool_id, version: t.version })),
    skills,
    limits: input.limits ?? {},
  };
}

export class AgentConfigs {
  constructor(
    private readonly pool: pg.Pool,
    private readonly policy: ModelPolicy,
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

  async save(userId: string, workbenchId: string, ifMatch: string, input: SnapshotInput) {
    await authorize(this.pool, userId, workbenchId, "agent_config.write");
    return inTransaction(this.pool, async (tx) => {
      // Lock the workbench row first, then read: a waiter re-reads the committed pointer after the lock is released.
      await tx.query("SELECT 1 FROM workbenches WHERE id = $1 FOR UPDATE", [workbenchId]);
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
      const snapshot = await buildSnapshot(tx, this.policy, workbenchId, input);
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

/** Everything the worker needs to build a run, read from the run's snapshot. Throws `RunConfigError`. */
export interface RunConfiguration {
  versionId: string;
  snapshot: Snapshot;
  entry: CatalogModelRow;
  skills: RenderableSkill[];
}

export class RunConfigError extends Error {}

export async function loadRunConfiguration(db: Queryable, policy: ModelPolicy, versionId: string): Promise<RunConfiguration> {
  const v = (await db.query<VersionRow>("SELECT * FROM agent_config_versions WHERE id = $1", [versionId])).rows[0];
  if (!v) throw new RunConfigError("the run's configuration snapshot doesn't exist");
  const snapshot = v.snapshot;
  if (snapshot.schema !== SNAPSHOT_SCHEMA) throw new RunConfigError(`unsupported snapshot schema ${String(snapshot.schema)}`);
  const entry = (await db.query<CatalogModelRow>("SELECT * FROM model_catalog_entries WHERE id = $1", [snapshot.model.catalog_entry_id])).rows[0];
  if (!entry) throw new RunConfigError("the snapshot's catalogue entry doesn't exist");
  // A withdrawn model stops new runs until an owner saves a valid snapshot (ADR-014); deprecated ones still run.
  if (entry.status === "revoked") throw new RunConfigError(`model ${entry.provider_id}/${entry.model_id} revision ${entry.revision} has been revoked`);
  const problems = modelProblems(entry.pi_model, policy);
  if (problems.length) throw new RunConfigError(`model can't be used here: ${problems.join("; ")}`);
  if (entry.pi_model.api === DEVELOPMENT_API && !policy.development) throw new RunConfigError("the development model runs only in local and ci");
  const skills: RenderableSkill[] = [];
  for (const s of snapshot.skills) {
    const row = (await db.query<SkillRow>("SELECT * FROM skills WHERE skill_id = $1 AND version = $2", [s.skill_id, s.version])).rows[0];
    // Recompute from the stored content, so a changed row can't pass on its recorded hash alone.
    if (!row || row.content_sha256 !== s.content_sha256 || skillContentSha256(renderable(row)) !== s.content_sha256) {
      throw new RunConfigError(`skill ${s.skill_id} ${s.version} doesn't match the snapshot`);
    }
    if (row.status !== "approved") throw new RunConfigError(`skill ${s.skill_id} ${s.version} has been withdrawn`);
    skills.push(renderable(row));
  }
  return { versionId, snapshot, entry, skills };
}
