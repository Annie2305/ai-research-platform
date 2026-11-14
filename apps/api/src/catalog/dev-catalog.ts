import type pg from "pg";
import { buildSnapshot, snapshotSha256 } from "../agent-config/agent-config.ts";
import { uuidv7 } from "../ids.ts";
import { syncBuiltinTools } from "./builtin-tools.ts";
import type { ModelPolicy } from "./model-policy.ts";

/**
 * Local and CI only: the scripted development model as an approved catalogue entry, and a development snapshot
 * (that model plus the mock tool) for a workbench that has no configuration yet. The dev seed and the tests use it,
 * so chat works out of the box without an external provider.
 */
export const DEVELOPMENT_PI_MODEL = {
  id: "scripted-dev",
  name: "Scripted development model",
  api: "scripted",
  provider: "scripted",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_192,
};

type Db = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export async function ensureDevelopmentModel(db: Db): Promise<string> {
  const existing = await db.query<{ id: string }>(
    "SELECT id FROM model_catalog_entries WHERE provider_id = 'scripted' AND model_id = 'scripted-dev' AND status = 'approved' ORDER BY revision DESC LIMIT 1",
  );
  if (existing.rows[0]) return existing.rows[0].id;
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO model_catalog_entries (id, provider_id, model_id, pi_model, secret_ref, status, revision)
     VALUES ($1, 'scripted', 'scripted-dev', $2::jsonb, 'none', 'approved',
       (SELECT COALESCE(max(revision), 0) + 1 FROM model_catalog_entries WHERE provider_id = 'scripted' AND model_id = 'scripted-dev'))
     ON CONFLICT DO NOTHING RETURNING id`,
    [uuidv7(), JSON.stringify(DEVELOPMENT_PI_MODEL)],
  );
  return rows[0]?.id ?? ensureDevelopmentModel(db);
}

/** Saves the development snapshot as version 1 if the workbench has none. Returns the current version ID. */
export async function ensureDevelopmentConfig(db: Db, workbenchId: string, createdBy: string | null): Promise<string> {
  const current = await db.query<{ id: string | null }>("SELECT current_agent_config_version_id AS id FROM workbenches WHERE id = $1", [workbenchId]);
  if (current.rows[0]?.id) return current.rows[0].id;
  await syncBuiltinTools(db);
  const entryId = await ensureDevelopmentModel(db);
  const policy: ModelPolicy = { development: true, allowedOrigins: null };
  const snapshot = await buildSnapshot(db, policy, workbenchId, {
    model: { catalog_entry_id: entryId },
    parameters: {},
    tools: [{ tool_id: "mock_lookup", version: "1.0.0" }],
    skills: [],
  });
  const id = uuidv7();
  await db.query(
    `INSERT INTO agent_config_versions (id, workbench_id, version, snapshot, snapshot_sha256, created_by)
     VALUES ($1, $2, (SELECT COALESCE(max(version), 0) + 1 FROM agent_config_versions WHERE workbench_id = $2), $3::jsonb, $4, $5)`,
    [id, workbenchId, JSON.stringify(snapshot), snapshotSha256(snapshot), createdBy],
  );
  await db.query("UPDATE workbenches SET current_agent_config_version_id = $2 WHERE id = $1", [workbenchId, id]);
  return id;
}
