import type pg from "pg";
import type { SnapshotInput } from "../agent-config/agent-config.ts";
import { configInvalid } from "../catalog/catalog.ts";

export type BundleManifest = Pick<SnapshotInput, "skills" | "tools" | "prompts"> & Partial<Pick<SnapshotInput, "parameters" | "limits">>;
export interface BundleReference { bundle_id: string; version: string }
export type BundleDb = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;
export interface BundleRow {
  bundle_id: string;
  version: string;
  owner_workbench_id: string | null;
  manifest: BundleManifest;
  status: string;
}

/** Bundle provenance is resolved at draft/save time; runs keep the copied, pinned references. */
export async function resolveBundle(db: BundleDb, workbenchId: string, ref: BundleReference): Promise<BundleRow> {
  const row = (await db.query<BundleRow>("SELECT * FROM domain_bundles WHERE bundle_id=$1 AND version=$2", [ref.bundle_id, ref.version])).rows[0];
  if (!row || (row.owner_workbench_id !== null && row.owner_workbench_id !== workbenchId) || row.status !== "approved") {
    throw configInvalid("The bundle is unavailable", [`bundles: unknown or withdrawn bundle version ${ref.bundle_id} ${ref.version}`]);
  }
  return row;
}

export function bundleCustomised(manifest: BundleManifest, input: SnapshotInput): boolean {
  return manifest.skills.some((r) => !input.skills.some((s) => s.skill_id === r.skill_id && s.version === r.version))
    || manifest.tools.some((r) => !input.tools.some((s) => s.tool_id === r.tool_id && s.version === r.version))
    || (manifest.prompts ?? []).some((r) => !(input.prompts ?? []).some((s) => s.prompt_id === r.prompt_id && s.version === r.version));
}

/** Same identities are replaced in place; distinct identities still undergo tool-name collision validation. */
export function mergeBundle(input: SnapshotInput, ref: BundleReference, manifest: BundleManifest): SnapshotInput {
  function merge<T extends { version: string }>(old: T[], added: T[], key: keyof T): T[] {
    const result = new Map(old.map((r) => [r[key], r]));
    for (const r of added) result.set(r[key], r);
    return [...result.values()];
  }
  return {
    model: { catalog_entry_id: input.model.catalog_entry_id },
    parameters: { ...input.parameters, ...manifest.parameters },
    limits: { ...input.limits, ...manifest.limits, ...((input.limits?.python || manifest.limits?.python) ? { python: { ...input.limits?.python, ...manifest.limits?.python } } : {}) },
    tools: merge(input.tools.map(({ tool_id, version }) => ({ tool_id, version })), manifest.tools, "tool_id"),
    skills: merge(input.skills.map(({ skill_id, version }) => ({ skill_id, version })), manifest.skills, "skill_id"),
    prompts: merge((input.prompts ?? []).map(({ prompt_id, version }) => ({ prompt_id, version })), manifest.prompts ?? [], "prompt_id"),
    bundles: merge((input.bundles ?? []).map(({ bundle_id, version }) => ({ bundle_id, version })), [ref], "bundle_id"),
  };
}

/** Numeric semver ordering, independent of publication order (1.10.0 > 1.9.0). */
export function newerVersion(a: string, b: string): boolean {
  const left = a.split(".").map(BigInt);
  const right = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! > right[i]!;
  return false;
}
