import { createHmac } from "node:crypto";
import type pg from "pg";
import { notFound } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "../workbench/authorization.ts";

/**
 * Lineage (AR-10, data-model §7, ADR-020). Edges point effect → cause, are insert-only, and reference stable entity
 * IDs, so renaming, moving, deleting or packing an input never changes lineage.
 *
 * Writers call `recordEdges` inside the transaction that creates the effect (a file version, a run, a tool execution).
 * Readers get a graph in which every node the caller can't read is a redacted reference that is never expanded.
 * Visibility is workbench membership for now; resource grants (ticket 25) extend it.
 */

type Db = Pick<pg.Pool, "query"> | pg.PoolClient;
export type EntityType = "file_version" | "agent_run" | "tool_execution" | "simulation_run" | "sandbox_execution" | "agent_config_version";
export type Relation = "used" | "generated_by" | "derived_from" | "copied_from" | "restored_from" | "invoked" | "executed_in" | "configured_by";
export interface Edge { sourceType: EntityType; sourceId: string; relation: Relation; targetType: EntityType; targetId: string; workbenchId: string }

/** Idempotent: an edge already recorded (a retried read, say) is not duplicated. */
export async function recordEdges(db: Db, edges: Edge[]): Promise<void> {
  if (!edges.length) return;
  await db.query(
    `INSERT INTO lineage_edges(id, source_type, source_id, relation, target_type, target_id, workbench_id)
     SELECT * FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::text[], $5::text[], $6::uuid[], $7::uuid[])
     ON CONFLICT (source_type, source_id, relation, target_type, target_id) DO NOTHING`,
    [edges.map(() => uuidv7()), edges.map(e => e.sourceType), edges.map(e => e.sourceId), edges.map(e => e.relation), edges.map(e => e.targetType), edges.map(e => e.targetId), edges.map(e => e.workbenchId)]);
}

/** Every version an agent run has used so far (reads and attachments): the `derived_from` targets of its writes. */
export async function versionsUsedByRun(db: Db, runId: string): Promise<string[]> {
  return (await db.query<{ target_id: string }>(
    "SELECT target_id FROM lineage_edges WHERE source_type='agent_run' AND source_id=$1 AND relation='used' ORDER BY created_at, id", [runId])).rows.map(r => r.target_id);
}

export interface VisibleNode { node: "visible"; key: string; entity_type: EntityType; id: string; attributes: Record<string, unknown> }
export interface RedactedNode { node: "redacted"; key: string; entity_type: EntityType }
export interface LineageGraph { root: string; nodes: (VisibleNode | RedactedNode)[]; edges: { source: string; relation: Relation; target: string }[]; truncated: boolean }

/** `ownerUserId`: chat sessions are private, so a run and its tool executions are visible only to the run's user. */
interface Entity { workbenchId: string; ownerUserId?: string; attributes: Record<string, unknown> }

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export const MAX_LINEAGE_NODES = 500;

export class Lineage {
  constructor(private readonly pool: pg.Pool, private readonly redactionKey: string) {}

  /** ADR-020: HMAC(key, viewer workbench ‖ type ‖ id), 128 bits, base32. Stable per viewer workbench, not reversible. */
  private redactedKey(viewerWorkbench: string, type: EntityType, id: string) {
    return `rdx_${base32(createHmac("sha256", this.redactionKey).update(`${viewerWorkbench}\u0000${type}\u0000${id}`).digest().subarray(0, 16))}`;
  }

  private async entity(type: EntityType, id: string): Promise<Entity | undefined> {
    if (type === "file_version") {
      const r = (await this.pool.query(
        `SELECT v.workbench_id, v.version, v.sha256, v.size, v.media_type, v.created_at, v.created_by_kind, f.id AS file_id, f.name, f.deleted_at,
                rtrim(folder_path(f.folder_id),'/') || '/' || f.name AS path
         FROM file_versions v JOIN files f ON f.id=v.file_id WHERE v.id=$1`, [id])).rows[0];
      return r && { workbenchId: r.workbench_id, attributes: { file_id: r.file_id, name: r.name, path: r.path, version: r.version, sha256: r.sha256, size: r.size, media_type: r.media_type, created_by_kind: r.created_by_kind, created_at: r.created_at.toISOString(), deleted: !!r.deleted_at } };
    }
    if (type === "agent_run") {
      const r = (await this.pool.query("SELECT workbench_id, session_id, user_id, status, failure_code, created_at, ended_at FROM agent_runs WHERE id=$1", [id])).rows[0];
      return r && { workbenchId: r.workbench_id, ownerUserId: r.user_id, attributes: { session_id: r.session_id, user_id: r.user_id, status: r.status, failure_code: r.failure_code, created_at: r.created_at.toISOString(), ended_at: r.ended_at?.toISOString() ?? null } };
    }
    if (type === "agent_config_version") {
      const r = (await this.pool.query("SELECT workbench_id, version, snapshot_sha256, snapshot->'model' AS model, created_at FROM agent_config_versions WHERE id=$1", [id])).rows[0];
      return r && { workbenchId: r.workbench_id, attributes: { version: r.version, snapshot_sha256: r.snapshot_sha256, model: r.model ?? null, created_at: r.created_at.toISOString() } };
    }
    if (type === "tool_execution") {
      const r = (await this.pool.query("SELECT r.workbench_id, r.user_id, t.tool_id, t.tool_version, t.tool_call_id, t.status, t.started_at FROM tool_executions t JOIN agent_runs r ON r.id=t.agent_run_id WHERE t.id=$1", [id])).rows[0];
      return r && { workbenchId: r.workbench_id, ownerUserId: r.user_id, attributes: { tool_id: r.tool_id, tool_version: r.tool_version, tool_call_id: r.tool_call_id, status: r.status, started_at: r.started_at.toISOString() } };
    }
    if (type === "simulation_run") {
      const r = (await this.pool.query(
        `SELECT s.workbench_id, s.job_id, s.status, s.simulator_version, s.parameters, s.label, s.output_folder, s.error, s.created_at, s.ended_at,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('name', i.input_name, 'version_id', i.file_version_id, 'sha256', i.sha256) ORDER BY i.input_name)
                          FROM simulation_run_inputs i WHERE i.simulation_run_id = s.id), '[]'::jsonb) AS inputs
         FROM simulation_runs s WHERE s.id=$1`, [id])).rows[0];
      return r && { workbenchId: r.workbench_id, attributes: { job_id: r.job_id, status: r.status, simulator_version: r.simulator_version, parameters: r.parameters, label: r.label, output_folder: r.output_folder, inputs: r.inputs, error_code: r.error?.code ?? null, created_at: r.created_at.toISOString(), ended_at: r.ended_at?.toISOString() ?? null } };
    }
    return undefined; // sandbox_execution nodes arrive with Phase 5
  }

  private async graph(user: string, rootType: EntityType, rootId: string, depth: number, incomingAtRoot: Relation[] = []): Promise<LineageGraph> {
    if (!isUuid(rootId)) throw notFound();
    const root = await this.entity(rootType, rootId);
    if (!root) throw notFound();
    await authorize(this.pool, user, root.workbenchId, "workbench.read"); // an unreadable root is 404
    if (root.ownerUserId && root.ownerUserId !== user) throw notFound(); // someone else's private run
    const viewer = root.workbenchId;
    const readable = new Map<string, boolean>([[viewer, true]]);
    const canSee = async (e: Entity) => {
      if (e.ownerUserId && e.ownerUserId !== user) return false;
      if (!readable.has(e.workbenchId)) readable.set(e.workbenchId, await authorize(this.pool, user, e.workbenchId, "workbench.read").then(() => true, () => false));
      return readable.get(e.workbenchId)!;
    };
    let truncated = false;
    const budget = () => MAX_LINEAGE_NODES - nodes.size;

    const nodes = new Map<string, VisibleNode | RedactedNode>();
    const keyOf = new Map<string, string>();
    const edges: LineageGraph["edges"] = [];
    const seenEdges = new Set<string>();
    const visit = async (type: EntityType, id: string): Promise<{ key: string; expand: boolean }> => {
      const ref = `${type}:${id}`;
      const existing = keyOf.get(ref);
      if (existing) return { key: existing, expand: false };
      const e = type === rootType && id === rootId ? root : await this.entity(type, id);
      if (e && await canSee(e)) {
        nodes.set(ref, { node: "visible", key: ref, entity_type: type, id, attributes: e.attributes });
        keyOf.set(ref, ref);
        return { key: ref, expand: true };
      }
      const key = this.redactedKey(viewer, type, id);
      nodes.set(ref, { node: "redacted", key, entity_type: type });
      keyOf.set(ref, key);
      return { key, expand: false }; // never expanded past a redacted node
    };
    const addEdge = (source: string, relation: Relation, target: string) => {
      const k = `${source}|${relation}|${target}`;
      if (!seenEdges.has(k)) { seenEdges.add(k); edges.push({ source, relation, target }); }
    };

    const rootKey = (await visit(rootType, rootId)).key;
    // Causes first, breadth first, to `depth` hops, so the snapshot and inputs are never crowded out. Every query
    // is bounded by the remaining node budget.
    let frontier: { type: EntityType; id: string; key: string }[] = [{ type: rootType, id: rootId, key: rootKey }];
    for (let level = 0; level < depth && frontier.length; level++) {
      const next: typeof frontier = [];
      for (const n of frontier) {
        if (budget() <= 0) { truncated = true; break; }
        const limit = budget();
        const out = (await this.pool.query<{ relation: Relation; target_type: EntityType; target_id: string }>(
          // configured_by first: the snapshot is the one cause a run always has.
          "SELECT relation, target_type, target_id FROM lineage_edges WHERE source_type=$1 AND source_id=$2 ORDER BY (relation = 'configured_by') DESC, created_at, id LIMIT $3",
          [n.type, n.id, limit + 1])).rows;
        if (out.length > limit) truncated = true;
        for (const e of out.slice(0, limit)) {
          const t = await visit(e.target_type, e.target_id);
          addEdge(n.key, e.relation, t.key);
          if (t.expand) next.push({ type: e.target_type, id: e.target_id, key: t.key });
        }
        // The tool execution that invoked a simulation (or sandbox) run is one of its causes, though the edge points
        // tool_execution → run. It is part of the run's hop (expanded in this level), so a simulation output reaches
        // its tool execution, agent run and snapshot within the default depth.
        if ((n.type === "simulation_run" || n.type === "sandbox_execution") && budget() > 0) {
          const invokers = (await this.pool.query<{ source_type: EntityType; source_id: string }>(
            "SELECT source_type, source_id FROM lineage_edges WHERE target_type=$1 AND target_id=$2 AND relation='invoked' ORDER BY created_at, id LIMIT $3",
            [n.type, n.id, budget() + 1])).rows;
          if (invokers.length > budget()) truncated = true;
          for (const e of invokers.slice(0, budget())) {
            const t = await visit(e.source_type, e.source_id);
            addEdge(t.key, "invoked", n.key);
            if (t.expand) frontier.push({ type: e.source_type, id: e.source_id, key: t.key });
          }
        }
      }
      frontier = next;
    }
    if (frontier.length && depth > 0 && budget() <= 0) truncated = true;
    // Then the root's own effects, e.g. an agent run's tool executions and outputs (AR-10.1), with what budget is left.
    if (incomingAtRoot.length) {
      const limit = Math.max(budget(), 0);
      const incoming = (await this.pool.query<{ source_type: EntityType; source_id: string; relation: Relation }>(
        "SELECT source_type, source_id, relation FROM lineage_edges WHERE target_type=$1 AND target_id=$2 AND relation = ANY($3::text[]) ORDER BY created_at, id LIMIT $4",
        [rootType, rootId, incomingAtRoot, limit + 1])).rows;
      if (incoming.length > limit) truncated = true;
      for (const e of incoming.slice(0, limit)) addEdge((await visit(e.source_type, e.source_id)).key, e.relation, rootKey);
    }
    return { root: rootKey, nodes: [...nodes.values()], edges, truncated };
  }

  fileVersion(user: string, versionId: string, depth = 3) { return this.graph(user, "file_version", versionId, depth); }
  agentRun(user: string, runId: string, depth = 3) { return this.graph(user, "agent_run", runId, depth, ["executed_in", "generated_by"]); }
  simulation(user: string, simulationId: string, depth = 3) { return this.graph(user, "simulation_run", simulationId, depth, ["generated_by"]); }
}
