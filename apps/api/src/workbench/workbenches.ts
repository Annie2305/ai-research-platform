import type { Role, Workbench, WorkbenchPage } from "@arp/shared-types";
import type pg from "pg";
import { inTransaction } from "../db/pool.ts";
import { ApiProblem, notFound, validationFailed } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "./authorization.ts";

/** Workbench operations (PR-1.1, PR-1.2, AC-01). Every read and write is authorised through `authorize`. */

interface Row {
  id: string;
  name: string;
  role: Role;
  current_agent_config_version_id: string | null;
  settings: Record<string, unknown>;
  created_at: Date;
}

const COLUMNS = "w.id, w.name, m.role, w.current_agent_config_version_id, w.settings, w.created_at";

function toWorkbench(r: Row): Workbench {
  return {
    id: r.id,
    name: r.name,
    my_role: r.role,
    current_agent_config_version_id: r.current_agent_config_version_id,
    settings: r.settings,
    created_at: r.created_at.toISOString(),
  };
}

/** Contract `DisplayName`: 1..120 characters after trimming surrounding whitespace. */
export function displayName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 120) throw validationFailed("name must be 1..120 characters", { field: "name" });
  return trimmed;
}

const encodeCursor = (id: string) => Buffer.from(id, "utf8").toString("base64url");
function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, "base64url").toString("utf8");
  if (!isUuid(id)) throw validationFailed("cursor is invalid", { field: "cursor" });
  return id;
}

export class Workbenches {
  constructor(private readonly pool: pg.Pool) {}

  /** Workbenches the caller is a member of, in creation order (IDs are UUIDv7). Keyset-paginated. */
  async list(userId: string, opts: { cursor?: string | undefined; limit: number }): Promise<WorkbenchPage> {
    const after = opts.cursor ? decodeCursor(opts.cursor) : null;
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM workbench_members m JOIN workbenches w ON w.id = m.workbench_id
       WHERE m.user_id = $1 AND w.deleted_at IS NULL AND ($2::uuid IS NULL OR w.id > $2::uuid)
       ORDER BY w.id LIMIT $3`,
      [userId, after, opts.limit + 1],
    );
    const page = rows.slice(0, opts.limit);
    return { items: page.map(toWorkbench), next_cursor: rows.length > opts.limit ? encodeCursor(page.at(-1)!.id) : null };
  }

  /** Creates a workbench; the caller becomes its owner in the same transaction (PR-1.5). */
  /** `guard` runs inside the transaction (an Idempotency-Key claim check, ticket 38). */
  async create(userId: string, name: string, guard: (tx: pg.PoolClient) => Promise<void> = async () => {}): Promise<Workbench> {
    const clean = displayName(name);
    return inTransaction(this.pool, async (tx) => {
      await guard(tx);
      const id = uuidv7();
      await tx.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, $2, $3)", [id, clean, userId]);
      await tx.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2)", [id, userId]);
      return this.read(tx, userId, id);
    });
  }

  async get(userId: string, workbenchId: string): Promise<Workbench> {
    await authorize(this.pool, userId, workbenchId, "workbench.read");
    return this.read(this.pool, userId, workbenchId);
  }

  async remove(userId: string, workbenchId: string): Promise<void> {
    if (!isUuid(workbenchId)) throw notFound();
    await inTransaction(this.pool, async tx => {
      // The same row serializes message admission, so no run can be admitted between this check and deletion.
      await tx.query("SELECT id FROM workbenches WHERE id=$1 FOR UPDATE", [workbenchId]);
      await authorize(tx, userId, workbenchId, "workbench.delete");
      const active = await tx.query("SELECT 1 FROM agent_runs WHERE workbench_id=$1 AND status IN ('queued','running') LIMIT 1", [workbenchId]);
      if (active.rowCount) throw new ApiProblem(409, "run_active", "Wait for active agent runs to finish or cancel them before deleting this workbench");
      await tx.query("UPDATE workbenches SET deleted_at=now(), updated_at=now() WHERE id=$1", [workbenchId]);
    });
  }

  /** Rename or replace settings. Owner only. The ID never changes (PR-1.2). */
  async update(userId: string, workbenchId: string, patch: { name?: string | undefined; settings?: Record<string, unknown> | undefined }): Promise<Workbench> {
    const name = patch.name === undefined ? null : displayName(patch.name);
    const settings = patch.settings === undefined ? null : JSON.stringify(patch.settings);
    if (!isUuid(workbenchId)) throw notFound();
    return inTransaction(this.pool, async (tx) => {
      // Under the workbench row lock membership changes take, so a concurrent demotion can't be overtaken (ticket 24).
      await tx.query("SELECT id FROM workbenches WHERE id=$1 FOR UPDATE", [workbenchId]);
      await authorize(tx, userId, workbenchId, "workbench.update");
      await tx.query(
        `UPDATE workbenches SET name = COALESCE($2, name), settings = COALESCE($3::jsonb, settings), updated_at = now() WHERE id = $1`,
        [workbenchId, name, settings],
      );
      return this.read(tx, userId, workbenchId);
    });
  }

  private async read(db: Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">, userId: string, workbenchId: string): Promise<Workbench> {
    const { rows } = await db.query<Row>(
      `SELECT ${COLUMNS} FROM workbenches w JOIN workbench_members m ON m.workbench_id = w.id AND m.user_id = $2 WHERE w.id = $1 AND w.deleted_at IS NULL`,
      [workbenchId, userId],
    );
    if (!rows[0]) throw notFound(); // membership removed since `authorize` ran
    return toWorkbench(rows[0]);
  }
}
