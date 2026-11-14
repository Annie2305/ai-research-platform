import { renderedBytes, renderSkill, skillContentSha256 } from "@arp/agent-runtime";
import type pg from "pg";
import { ApiProblem, forbidden, notFound, validationFailed } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import type { Principal } from "../identity/dev-auth.ts";
import { modelProblems, secretRefProblems, type ModelPolicy } from "./model-policy.ts";
import { BundleError, parseSkillBundle } from "./skill-bundle.ts";

/**
 * The model catalogue and the platform-scope Library reads (PR-2.1, contract tag `catalog`, ticket 13).
 * Platform Admins register models and skills; everyone authenticated can list what is approved.
 * `secret_ref` is write-only: no response, log line or error message ever includes it.
 */
export interface CatalogModelRow {
  id: string;
  provider_id: string;
  model_id: string;
  pi_model: Record<string, unknown>;
  secret_ref: string;
  status: "approved" | "deprecated" | "revoked";
  revision: number;
  created_at: Date;
}

export function toCatalogModel(r: CatalogModelRow) {
  const m = r.pi_model;
  return {
    id: r.id,
    provider_id: r.provider_id,
    model_id: r.model_id,
    revision: r.revision,
    status: r.status,
    name: m.name,
    api: m.api,
    base_url: m.baseUrl,
    reasoning: m.reasoning,
    input: m.input,
    context_window: m.contextWindow,
    max_tokens: m.maxTokens,
    created_at: r.created_at.toISOString(),
  };
}

const requireAdmin = (p: Principal) => {
  if (!p.is_platform_admin) throw forbidden("Platform Admin only");
};

export const configInvalid = (message: string, problems: string[]) => new ApiProblem(422, "config_invalid", message, { problems });

export class Catalog {
  constructor(
    private readonly pool: pg.Pool,
    private readonly policy: ModelPolicy,
  ) {}

  /** Approved and deprecated entries (deprecated ones still run existing snapshots). Revoked ones only for admins. */
  async listModels(p: Principal) {
    const { rows } = await this.pool.query<CatalogModelRow>(
      `SELECT * FROM model_catalog_entries WHERE status <> 'revoked' OR $1 ORDER BY provider_id, model_id, revision`,
      [p.is_platform_admin],
    );
    return rows.map(toCatalogModel);
  }

  async registerModel(p: Principal, body: { provider_id: string; model_id: string; pi_model: Record<string, unknown>; secret_ref: string }) {
    requireAdmin(p);
    const refProblems = secretRefProblems(body.secret_ref, body.pi_model.provider);
    if (refProblems.length) throw validationFailed(refProblems[0]!, { field: "secret_ref" });
    const problems = modelProblems(body.pi_model, this.policy);
    if (body.pi_model.provider !== body.provider_id) problems.push("provider_id must equal pi_model.provider");
    if (body.pi_model.id !== body.model_id) problems.push("model_id must equal pi_model.id");
    if (problems.length) throw configInvalid("The model can't be registered", problems);
    const { rows } = await this.pool.query<CatalogModelRow>(
      `INSERT INTO model_catalog_entries (id, provider_id, model_id, pi_model, secret_ref, status, revision, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5, 'approved',
         (SELECT COALESCE(max(revision), 0) + 1 FROM model_catalog_entries WHERE provider_id = $2 AND model_id = $3), $6)
       RETURNING *`,
      [uuidv7(), body.provider_id, body.model_id, JSON.stringify(body.pi_model), body.secret_ref, p.id],
    );
    return toCatalogModel(rows[0]!);
  }

  async updateModelStatus(p: Principal, entryId: string, status: CatalogModelRow["status"]) {
    requireAdmin(p);
    if (!isUuid(entryId)) throw notFound();
    const current = await this.pool.query<CatalogModelRow>("SELECT * FROM model_catalog_entries WHERE id = $1", [entryId]);
    const row = current.rows[0];
    if (!row) throw notFound();
    if (row.status === "revoked" && status !== "revoked") throw validationFailed("A revoked entry stays revoked; register a new revision");
    if (status === "approved" && row.status !== "approved") {
      const problems = modelProblems(row.pi_model, this.policy);
      if (problems.length) throw configInvalid("The entry can't be approved in this deployment", problems);
    }
    const { rows } = await this.pool.query<CatalogModelRow>("UPDATE model_catalog_entries SET status = $2 WHERE id = $1 RETURNING *", [entryId, status]);
    return toCatalogModel(rows[0]!);
  }

  async listTools() {
    const { rows } = await this.pool.query(
      `SELECT tool_id, version, name, description, input_schema, output_schema, required_permission, status
       FROM tool_definitions WHERE owner_workbench_id IS NULL ORDER BY tool_id, version`,
    );
    return rows;
  }

  /** Platform-scope skills visible to everyone (`visibility = all`); listed skills come with workbench context (ADR-023). */
  async listSkills() {
    const { rows } = await this.pool.query(
      `SELECT skill_id, version, name, description, allowed_tools, content_sha256, rendered_bytes, status
       FROM skills WHERE owner_workbench_id IS NULL AND visibility = 'all' AND status = 'approved' ORDER BY skill_id, version`,
    );
    return rows;
  }

  async registerSkill(p: Principal, archive: Buffer) {
    requireAdmin(p);
    let bundle;
    try {
      bundle = parseSkillBundle(archive);
    } catch (e) {
      if (e instanceof BundleError) throw validationFailed(e.message, { field: "bundle" });
      throw e;
    }
    const renderable = { skillId: bundle.skillId, version: bundle.version, body: bundle.body, resources: bundle.resources };
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO skills (skill_id, version, name, description, body_md, text_resources, allowed_tools, content_sha256, rendered_bytes, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, 'approved', $10)
         RETURNING skill_id, version, name, description, allowed_tools, content_sha256, rendered_bytes, status`,
        [
          bundle.skillId, bundle.version, bundle.name, bundle.description, bundle.body, JSON.stringify(bundle.resources),
          bundle.allowedTools, skillContentSha256(renderable), renderedBytes(renderSkill(renderable)), p.id,
        ],
      );
      return rows[0];
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ApiProblem(409, "conflict", `Skill ${bundle.skillId} ${bundle.version} already exists; skill versions are immutable`);
      throw e;
    }
  }
}
