import { createHmac } from "node:crypto";
import type pg from "pg";
import { notFound, validationFailed } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "../workbench/authorization.ts";
import { grantedFiles, readableVersions } from "../workbench/grants.ts";

/**
 * Lineage (AR-10, data-model §7, ADR-020). Edges point effect → cause, are insert-only, and reference stable entity
 * IDs, so renaming, moving, deleting or packing an input never changes lineage.
 *
 * Writers call `recordEdges` inside the transaction that creates the effect (a file version, a run, a tool execution).
 * Readers get a graph in which every node the caller can't read is a redacted reference that is never expanded.
 * Visibility is workbench membership, extended by active grants for file versions (ticket 25): a revoked grant's
 * nodes become redacted references again (PR-9.6). Each level of a graph is loaded in bulk (audit #10).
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

/**
 * `ownerUserId`: chat sessions are private, so a run and its tool executions are visible only to the run's user.
 * `liveFileId`: a file version's file while it isn't deleted, through which a grant can make it visible (ticket 25).
 */
interface Entity { workbenchId: string; ownerUserId?: string; liveFileId?: string; attributes: Record<string, unknown> }
interface Ref { type: EntityType; id: string }
const refKey = (r: Ref) => `${r.type}:${r.id}`;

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
/** Most edge rows one bulk query reads (edges into nodes already in the graph don't use the node budget). */
const EDGE_ROWS = 10 * MAX_LINEAGE_NODES;

export class Lineage {
  constructor(private readonly pool: pg.Pool, private readonly redactionKey: string) {}

  /** ADR-020: HMAC(key, viewer workbench ‖ type ‖ id), 128 bits, base32. Stable per viewer workbench, not reversible. */
  private redactedKey(viewerWorkbench: string, type: EntityType, id: string) {
    return `rdx_${base32(createHmac("sha256", this.redactionKey).update(`${viewerWorkbench}\u0000${type}\u0000${id}`).digest().subarray(0, 16))}`;
  }

  /** The entities of one type, by ID, in one query (audit #10: a graph loads each level in bulk). */
  private async entitiesOf(type: EntityType, ids: string[]): Promise<Map<string, Entity>> {
    const out = new Map<string, Entity>();
    if (!ids.length) return out;
    const q = async (sql: string) => (await this.pool.query(sql, [ids])).rows;
    if (type === "file_version") {
      for (const r of await q(`SELECT v.id, v.workbench_id, v.version, v.sha256, v.size, v.media_type, v.created_at, v.created_by_kind, f.id AS file_id, f.name, f.deleted_at,
                rtrim(folder_path(f.folder_id),'/') || '/' || f.name AS path
         FROM file_versions v JOIN files f ON f.id=v.file_id WHERE v.id = ANY($1::uuid[])`)) {
        out.set(r.id, { workbenchId: r.workbench_id, liveFileId: r.deleted_at ? undefined : r.file_id, attributes: { file_id: r.file_id, name: r.name, path: r.path, version: r.version, sha256: r.sha256, size: r.size, media_type: r.media_type, created_by_kind: r.created_by_kind, created_at: r.created_at.toISOString(), deleted: !!r.deleted_at } });
      }
    } else if (type === "agent_run") {
      for (const r of await q("SELECT id, workbench_id, session_id, user_id, status, failure_code, created_at, ended_at FROM agent_runs WHERE id = ANY($1::uuid[])")) {
        out.set(r.id, { workbenchId: r.workbench_id, ownerUserId: r.user_id, attributes: { session_id: r.session_id, user_id: r.user_id, status: r.status, failure_code: r.failure_code, created_at: r.created_at.toISOString(), ended_at: r.ended_at?.toISOString() ?? null } });
      }
    } else if (type === "agent_config_version") {
      for (const r of await q("SELECT id, workbench_id, version, snapshot_sha256, snapshot->'model' AS model, created_at FROM agent_config_versions WHERE id = ANY($1::uuid[])")) {
        out.set(r.id, { workbenchId: r.workbench_id, attributes: { version: r.version, snapshot_sha256: r.snapshot_sha256, model: r.model ?? null, created_at: r.created_at.toISOString() } });
      }
    } else if (type === "tool_execution") {
      for (const r of await q("SELECT t.id, r.workbench_id, r.user_id, t.tool_id, t.tool_version, t.tool_call_id, t.status, t.started_at FROM tool_executions t JOIN agent_runs r ON r.id=t.agent_run_id WHERE t.id = ANY($1::uuid[])")) {
        out.set(r.id, { workbenchId: r.workbench_id, ownerUserId: r.user_id, attributes: { tool_id: r.tool_id, tool_version: r.tool_version, tool_call_id: r.tool_call_id, status: r.status, started_at: r.started_at.toISOString() } });
      }
    } else if (type === "simulation_run") {
      for (const r of await q(`SELECT s.id, s.workbench_id, s.job_id, s.status, s.simulator_version, s.parameters, s.label, s.output_folder, s.error, s.created_at, s.ended_at,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('name', i.input_name, 'version_id', i.file_version_id, 'sha256', i.sha256) ORDER BY i.input_name)
                          FROM simulation_run_inputs i WHERE i.simulation_run_id = s.id), '[]'::jsonb) AS inputs
         FROM simulation_runs s WHERE s.id = ANY($1::uuid[])`)) {
        out.set(r.id, { workbenchId: r.workbench_id, attributes: { job_id: r.job_id, status: r.status, simulator_version: r.simulator_version, parameters: r.parameters, label: r.label, output_folder: r.output_folder, inputs: r.inputs, error_code: r.error?.code ?? null, created_at: r.created_at.toISOString(), ended_at: r.ended_at?.toISOString() ?? null } });
      }
    } else if (type === "sandbox_execution") {
      // AR-10.4: code hash, environment, limits and job; the code text itself only through getPythonExecution.
      for (const r of await q(`SELECT x.id, x.workbench_id, x.job_id, x.status, x.tool_id, x.tool_version, x.code_sha256, x.image_digest, x.python_version, x.package_manifest_sha256,
                x.limits, x.output_folder, x.exit_code, x.failure_code, x.created_at, x.ended_at,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('name', i.mount_name, 'version_id', i.file_version_id, 'sha256', i.sha256) ORDER BY i.mount_name)
                          FROM sandbox_execution_inputs i WHERE i.sandbox_execution_id = x.id), '[]'::jsonb) AS inputs
         FROM sandbox_executions x WHERE x.id = ANY($1::uuid[])`)) {
        out.set(r.id, { workbenchId: r.workbench_id, attributes: { job_id: r.job_id, status: r.status, tool_id: r.tool_id, tool_version: r.tool_version, code_sha256: r.code_sha256, image_digest: r.image_digest, python_version: r.python_version, package_manifest_sha256: r.package_manifest_sha256, limits: r.limits, output_folder: r.output_folder, exit_code: r.exit_code, failure_code: r.failure_code, inputs: r.inputs, created_at: r.created_at.toISOString(), ended_at: r.ended_at?.toISOString() ?? null } });
      }
    }
    return out;
  }

  /** Every entity of `refs`, with one query per entity type. */
  private async entities(refs: Ref[]): Promise<Map<string, Entity>> {
    const byType = new Map<EntityType, string[]>();
    for (const r of refs) if (isUuid(r.id)) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
    const out = new Map<string, Entity>();
    for (const [type, ids] of byType) for (const [id, e] of await this.entitiesOf(type, [...new Set(ids)])) out.set(refKey({ type, id }), e);
    return out;
  }

  /**
   * Which entities the caller can read, in two queries at most: membership (an active account in a live workbench,
   * as `authorize` decides `workbench.read`) for their workbenches, and active grants for file versions of live
   * files outside them. Runs and tool executions are visible only to their run's user.
   */
  private async readable(user: string, entities: Map<string, Entity>, member: Map<string, boolean>, from?: string): Promise<Set<string>> {
    const unknown = [...new Set([...entities.values()].map(e => e.workbenchId).filter(w => !member.has(w)))];
    if (unknown.length) {
      const { rows } = await this.pool.query<{ workbench_id: string }>(
        `SELECT m.workbench_id FROM workbench_members m JOIN workbenches w ON w.id=m.workbench_id JOIN users u ON u.id=m.user_id
         WHERE m.user_id=$1 AND m.workbench_id = ANY($2::uuid[]) AND w.deleted_at IS NULL AND u.status='active'`, [user, unknown]);
      const found = new Set(rows.map(r => r.workbench_id));
      for (const w of unknown) member.set(w, found.has(w));
    }
    const viaGrant = [...entities.values()].filter(e => !member.get(e.workbenchId) && e.liveFileId).map(e => e.liveFileId!);
    const granted = await grantedFiles(this.pool, user, [...new Set(viaGrant)], from);
    const out = new Set<string>();
    for (const [key, e] of entities) {
      if (e.ownerUserId && e.ownerUserId !== user) continue;
      if (member.get(e.workbenchId) || (e.liveFileId && granted.has(e.liveFileId))) out.add(key);
    }
    return out;
  }

  /**
   * `viewerWorkbench`: the workbench the caller views from, which scopes redacted keys (ADR-020). It must be one the
   * caller can read; it defaults to the root's workbench only when the caller is a member there, so two grantee
   * workbenches viewing the same shared root never share keys (422 `validation_failed` without it).
   */
  private async graph(user: string, rootType: EntityType, rawRootId: string, depth: number, incomingAtRoot: Relation[] = [], viewerWorkbench?: string): Promise<LineageGraph> {
    if (!isUuid(rawRootId)) throw notFound();
    const rootId = rawRootId.toLowerCase(); // the database's spelling, so lookups by ID key and match
    const member = new Map<string, boolean>();
    const rootRef = { type: rootType, id: rootId };
    const rootEntities = await this.entities([rootRef]);
    if (!rootEntities.size) throw notFound();
    const root = rootEntities.get(refKey(rootRef))!;
    // An unreadable root is 404: another workbench's entity without a grant, or someone else's private run.
    if (!(await this.readable(user, rootEntities, member)).size) {
      if (!member.get(root.workbenchId)) await authorize(this.pool, user, root.workbenchId, "workbench.read"); // throws the denial (audited)
      throw notFound();
    }
    let viewer: string;
    if (viewerWorkbench !== undefined) {
      await authorize(this.pool, user, viewerWorkbench, "workbench.read"); // 404 for anything else (also non-UUIDs)
      viewer = viewerWorkbench.toLowerCase();
    } else if (member.get(root.workbenchId)) {
      viewer = root.workbenchId;
    } else {
      throw validationFailed("workbench_id is required when the root is shared with you: name the workbench you view it from", { field: "workbench_id" });
    }
    let truncated = false;
    const nodes = new Map<string, VisibleNode | RedactedNode>();
    const keyOf = new Map<string, string>();
    const budget = () => MAX_LINEAGE_NODES - nodes.size;
    const edges: LineageGraph["edges"] = [];
    const seenEdges = new Set<string>();

    /**
     * A visible simulation run or Python execution lists its pinned inputs; one the caller can't read now (another workbench's version, no
     * active grant) shows its redacted key and no checksum, like the input's own node (review round 1).
     */
    const redactInputs = async (visible: { ref: string; e: Entity }[]) => {
      const runs = visible.filter(v => v.ref.startsWith("simulation_run:") || v.ref.startsWith("sandbox_execution:"));
      const ids = runs.flatMap(v => (v.e.attributes.inputs as { version_id: string | null }[]).flatMap(i => i.version_id ? [i.version_id] : []));
      if (!runs.length) return new Map<string, Record<string, unknown>>();
      const readable = await readableVersions(this.pool, user, ids, viewer); // empty `ids`: no query
      return new Map(runs.map(v => [v.ref, {
        ...v.e.attributes,
        inputs: (v.e.attributes.inputs as { name: string; version_id: string | null; sha256: string }[]).map(i =>
          // A purged input (HC-06) keeps only its name.
          !i.version_id ? { name: i.name, version_id: null, sha256: null }
            : readable.has(i.version_id) ? i : { name: i.name, version_id: this.redactedKey(viewer, "file_version", i.version_id), sha256: null }),
      }]));
    };

    /** Visits refs in order, loading every new one in bulk. `expand`: first seen here, and visible. */
    // Past the root, a node outside the caller's workbenches is visible only through a grant reaching it from the viewer
    // workbench (or to the user), as every read made from a workbench is scoped (ticket 25; ticket 27 review): another
    // workbench's grant doesn't reveal what this one lost.
    const visit = async (refs: Ref[], scoped = true): Promise<{ key: string; expand: boolean }[]> => {
      const seen = new Set<string>();
      const fresh = refs.filter(r => { const k = refKey(r); if (keyOf.has(k) || seen.has(k)) return false; seen.add(k); return true; });
      const loaded = fresh.length === 1 && refKey(fresh[0]!) === refKey(rootRef) ? rootEntities : await this.entities(fresh);
      const visible = await this.readable(user, loaded, member, scoped ? viewer : undefined);
      const attributes = await redactInputs([...visible].map(ref => ({ ref, e: loaded.get(ref)! })));
      const expanding = new Set<string>();
      for (const r of fresh) {
        const ref = refKey(r), e = loaded.get(ref);
        if (e && visible.has(ref)) {
          nodes.set(ref, { node: "visible", key: ref, entity_type: r.type, id: r.id, attributes: attributes.get(ref) ?? e.attributes });
          keyOf.set(ref, ref);
          expanding.add(ref);
        } else {
          const key = this.redactedKey(viewer, r.type, r.id);
          nodes.set(ref, { node: "redacted", key, entity_type: r.type });
          keyOf.set(ref, key); // never expanded past a redacted node
        }
      }
      return refs.map(r => {
        const ref = refKey(r);
        const expand = expanding.delete(ref); // only the first occurrence expands
        return { key: keyOf.get(ref)!, expand };
      });
    };
    /**
     * The rows to follow, in order, while their new nodes fit the budget: edges to nodes already in the graph (or
     * already taken here) always fit, so many edges into a few nodes are never cut short (review round 1).
     */
    const fitting = <T>(rows: T[], refOf: (row: T) => Ref): T[] => {
      const taken: T[] = [];
      const added = new Set<string>();
      for (const row of rows) {
        const k = refKey(refOf(row));
        if (!keyOf.has(k) && !added.has(k)) {
          if (added.size >= budget()) { truncated = true; break; }
          added.add(k);
        }
        taken.push(row);
      }
      return taken;
    };
    /** Rows of one bulk query, capped at EDGE_ROWS (beyond that the graph is truncated). */
    const capped = <T>(rows: T[]) => {
      if (rows.length > EDGE_ROWS) { truncated = true; return rows.slice(0, EDGE_ROWS); }
      return rows;
    };
    const addEdge = (source: string, relation: Relation, target: string) => {
      const k = `${source}|${relation}|${target}`;
      if (!seenEdges.has(k)) { seenEdges.add(k); edges.push({ source, relation, target }); }
    };
    const unnest = (refs: (Ref & { key: string })[]) => [refs.map(r => r.type), refs.map(r => r.id)];

    const rootVisit = (await visit([rootRef], false))[0]!;
    // Access may have changed since the first check (a revocation in between): a root that is no longer readable is
    // 404, never a redacted root.
    if (!rootVisit.expand) throw notFound();
    const rootKey = rootVisit.key;
    // Causes first, breadth first, to `depth` hops, so the snapshot and inputs are never crowded out. Each level is
    // one edge query over the whole frontier (audit #10); the node budget bounds the new nodes it adds.
    let frontier: (Ref & { key: string })[] = [{ ...rootRef, key: rootKey }];
    for (let level = 0; level < depth && frontier.length; level++) {
      const next: typeof frontier = [];
      let batch = frontier;
      while (batch.length) {
        if (budget() <= 0) { truncated = true; break; }
        const out = capped((await this.pool.query<{ source_type: EntityType; source_id: string; relation: Relation; target_type: EntityType; target_id: string; ord: string }>(
          // Frontier order, then configured_by first: the snapshot is the one cause a run always has.
          `SELECT e.source_type, e.source_id, e.relation, e.target_type, e.target_id, fr.ord FROM lineage_edges e
           JOIN unnest($1::text[], $2::uuid[]) WITH ORDINALITY AS fr(t, i, ord) ON e.source_type = fr.t AND e.source_id = fr.i
           ORDER BY fr.ord, (e.relation = 'configured_by') DESC, e.created_at, e.id LIMIT $3`,
          [...unnest(batch), EDGE_ROWS + 1])).rows);
        const taken = fitting(out, e => ({ type: e.target_type, id: e.target_id }));
        const targets = await visit(taken.map(e => ({ type: e.target_type, id: e.target_id })));
        taken.forEach((e, i) => {
          const source = batch[Number(e.ord) - 1]!, t = targets[i]!;
          addEdge(source.key, e.relation, t.key);
          if (t.expand) next.push({ type: e.target_type, id: e.target_id, key: t.key });
        });
        // The tool execution that invoked a simulation (or sandbox) run is one of its causes, though the edge points
        // tool_execution → run. It is part of the run's hop (expanded in this level), so a simulation output reaches
        // its tool execution, agent run and snapshot within the default depth.
        const runs = batch.filter(n => n.type === "simulation_run" || n.type === "sandbox_execution");
        batch = [];
        if (runs.length && budget() > 0) {
          const invokers = capped((await this.pool.query<{ source_type: EntityType; source_id: string; ord: string }>(
            `SELECT e.source_type, e.source_id, fr.ord FROM lineage_edges e
             JOIN unnest($1::text[], $2::uuid[]) WITH ORDINALITY AS fr(t, i, ord) ON e.target_type = fr.t AND e.target_id = fr.i
             WHERE e.relation = 'invoked' ORDER BY fr.ord, e.created_at, e.id LIMIT $3`,
            [...unnest(runs), EDGE_ROWS + 1])).rows);
          const taken = fitting(invokers, e => ({ type: e.source_type, id: e.source_id }));
          const sources = await visit(taken.map(e => ({ type: e.source_type, id: e.source_id })));
          taken.forEach((e, i) => {
            const run = runs[Number(e.ord) - 1]!, t = sources[i]!;
            addEdge(t.key, "invoked", run.key);
            if (t.expand) batch.push({ type: e.source_type, id: e.source_id, key: t.key }); // same level
          });
        }
      }
      frontier = next;
    }
    if (frontier.length && depth > 0 && budget() <= 0) truncated = true;
    // Then the root's own effects, e.g. an agent run's tool executions and outputs (AR-10.1), with what budget is left.
    if (incomingAtRoot.length) {
      const incoming = capped((await this.pool.query<{ source_type: EntityType; source_id: string; relation: Relation }>(
        "SELECT source_type, source_id, relation FROM lineage_edges WHERE target_type=$1 AND target_id=$2 AND relation = ANY($3::text[]) ORDER BY created_at, id LIMIT $4",
        [rootType, rootId, incomingAtRoot, EDGE_ROWS + 1])).rows);
      const taken = fitting(incoming, e => ({ type: e.source_type, id: e.source_id }));
      const sources = await visit(taken.map(e => ({ type: e.source_type, id: e.source_id })));
      taken.forEach((e, i) => addEdge(sources[i]!.key, e.relation, rootKey));
    }
    return { root: rootKey, nodes: [...nodes.values()], edges, truncated };
  }

  fileVersion(user: string, versionId: string, depth = 3, viewer?: string) { return this.graph(user, "file_version", versionId, depth, [], viewer); }
  agentRun(user: string, runId: string, depth = 3, viewer?: string) { return this.graph(user, "agent_run", runId, depth, ["executed_in", "generated_by"], viewer); }
  simulation(user: string, simulationId: string, depth = 3, viewer?: string) { return this.graph(user, "simulation_run", simulationId, depth, ["generated_by"], viewer); }
  pythonExecution(user: string, executionId: string, depth = 3, viewer?: string) { return this.graph(user, "sandbox_execution", executionId, depth, ["generated_by"], viewer); }
}
