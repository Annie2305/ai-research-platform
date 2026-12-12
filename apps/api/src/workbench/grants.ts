import type { ResourceGrant } from "@arp/shared-types";
import type pg from "pg";
import { inTransaction } from "../db/pool.ts";
import { AccessDenied, ApiProblem, notFound, validationFailed } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { authorize } from "./authorization.ts";

/**
 * Read-only resource grants (ADR-009, PR-9; ticket 25; `resource_grants`, migration 0017).
 *
 * - Only a `file` or `folder`, only `read`, to a `user` or a `workbench` (PR-9.2, PR-9.3). A folder grant covers
 *   every live file and folder below it, including those added or moved there later: coverage is resolved upward
 *   from the resource at each check, never stored.
 * - Only owners of the resource's workbench grant or revoke (PR-9.5, `grant.manage`).
 * - Nothing is cached: every check reads the active grants, so a revocation applies at the next access check on
 *   every path (API, tools, search, previews, download links, queued jobs; PR-9.7). Revoking deletes nothing.
 * - A grant reaches a user when it is granted to them, or to a live workbench they are a member of. With `from`
 *   (the workbench an agent run or a listing works in), only grants to the user or to that workbench count.
 * - A grant whose owner workbench was deleted reaches no one; deleted files and folders are never shared.
 */

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;
type Row = { id: string; owner_workbench_id: string; resource_type: "file" | "folder"; resource_id: string; grantee_type: "user" | "workbench"; grantee_id: string; permission: "read"; created_at: Date; revoked_at: Date | null };

/**
 * SQL condition: the active grant `g` reaches user `$<user>` (optionally only through workbench `$<from>`). The
 * owner workbench must be live and the user active.
 */
export function reaches(user: string, from?: string): string {
  return `g.revoked_at IS NULL
    AND EXISTS (SELECT 1 FROM workbenches ow WHERE ow.id = g.owner_workbench_id AND ow.deleted_at IS NULL)
    AND EXISTS (SELECT 1 FROM users gu WHERE gu.id = ${user} AND gu.status = 'active')
    AND ((g.grantee_type = 'user' AND g.grantee_id = ${user})
      OR (g.grantee_type = 'workbench'${from ? ` AND g.grantee_id = ${from}` : ""} AND EXISTS (
        SELECT 1 FROM workbench_members gm JOIN workbenches gw ON gw.id = gm.workbench_id
        WHERE gm.workbench_id = g.grantee_id AND gm.user_id = ${user} AND gw.deleted_at IS NULL)))`;
}

/** SQL condition: the resource of grant `g` is a live file or folder (deleted resources are never shared). */
const LIVE_RESOURCE = `(CASE g.resource_type
    WHEN 'file' THEN EXISTS (SELECT 1 FROM files rf WHERE rf.id = g.resource_id AND rf.deleted_at IS NULL)
    ELSE EXISTS (SELECT 1 FROM folders rd WHERE rd.id = g.resource_id AND rd.deleted_at IS NULL) END)`;

/** Whether an active grant reaches `user` for a live file: on the file itself, or on its folder or any ancestor. */
export async function grantReachesFile(db: Queryable, user: string, fileId: string, from?: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `WITH RECURSIVE up(id) AS (
       SELECT f.folder_id FROM files f WHERE f.id = $2 AND f.deleted_at IS NULL
       UNION SELECT p.parent_id FROM folders p JOIN up ON p.id = up.id WHERE p.parent_id IS NOT NULL
     )
     SELECT EXISTS (SELECT 1 FROM resource_grants g WHERE ${reaches("$1", from ? "$3" : undefined)}
       AND EXISTS (SELECT 1 FROM files lf WHERE lf.id = $2 AND lf.deleted_at IS NULL)
       AND ((g.resource_type = 'file' AND g.resource_id = $2) OR (g.resource_type = 'folder' AND g.resource_id IN (SELECT id FROM up)))) AS ok`,
    from ? [user, fileId, from] : [user, fileId]);
  return rows[0]!.ok;
}

/** Which of these live files an active grant reaches for `user` (bulk `grantReachesFile`; `from` as there). */
export async function grantedFiles(db: Queryable, user: string, fileIds: string[], from?: string): Promise<Set<string>> {
  if (!fileIds.length) return new Set();
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE up(file_id, id) AS (
       SELECT f.id, f.folder_id FROM files f WHERE f.id = ANY($2::uuid[]) AND f.deleted_at IS NULL
       UNION SELECT up.file_id, p.parent_id FROM folders p JOIN up ON p.id = up.id WHERE p.parent_id IS NOT NULL
     )
     SELECT f.id FROM files f WHERE f.id = ANY($2::uuid[]) AND f.deleted_at IS NULL AND EXISTS (
       SELECT 1 FROM resource_grants g WHERE ${reaches("$1", from ? "$3" : undefined)}
         AND ((g.resource_type = 'file' AND g.resource_id = f.id) OR (g.resource_type = 'folder' AND g.resource_id IN (SELECT id FROM up WHERE up.file_id = f.id))))`,
    from ? [user, fileIds, from] : [user, fileIds]);
  return new Set(rows.map((r) => r.id));
}

/**
 * Which of these file versions `user` can read now: as an active member of a live workbench they belong to, or
 * through an active grant on their live file (`from`: only a grant reaching it from that workbench or to the user, as
 * `grantReachesFile`). For provenance references (ticket 25, review round 1) and lineage inputs (ticket 27).
 */
export async function readableVersions(db: Queryable, user: string, versionIds: string[], from?: string): Promise<Set<string>> {
  const ids = [...new Set(versionIds.filter(isUuid).map((id) => id.toLowerCase()))];
  if (!ids.length) return new Set();
  const { rows } = await db.query<{ id: string; file_id: string; deleted: boolean; member: boolean }>(
    `SELECT v.id, v.file_id, f.deleted_at IS NOT NULL AS deleted, EXISTS (
       SELECT 1 FROM workbench_members m JOIN workbenches w ON w.id = m.workbench_id JOIN users u ON u.id = m.user_id
       WHERE m.workbench_id = v.workbench_id AND m.user_id = $1 AND w.deleted_at IS NULL AND u.status = 'active') AS member
     FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.id = ANY($2::uuid[])`, [user, ids]);
  const granted = await grantedFiles(db, user, rows.filter((r) => !r.member && !r.deleted).map((r) => r.file_id), from);
  return new Set(rows.filter((r) => r.member || granted.has(r.file_id)).map((r) => r.id));
}

/**
 * SQL: the IDs of the live-or-not resources of `type` granted, from other workbenches, to workbench `$<wb>` or to
 * user `$<user>` (who must be able to read `$<wb>`). Callers join the live rows (`listSharedWithWorkbench`, search).
 */
export function sharedWith(type: "file" | "folder", user: string, wb: string): string {
  return `SELECT g.resource_id FROM resource_grants g WHERE g.resource_type = '${type}' AND g.owner_workbench_id <> ${wb} AND ${reaches(user, wb)}`;
}

/**
 * For each folder granted (from another workbench) to workbench `wb` or to `user`: the oldest such grant's ID. An agent
 * sees a granted workbench root under `/shared/<grant id>` (agent-tools.md), since its own path "/" is the run's root.
 */
export async function sharedFolderGrants(db: Queryable, user: string, wb: string): Promise<Map<string, string>> {
  const { rows } = await db.query<{ resource_id: string; id: string }>(
    `SELECT g.resource_id, min(g.id::text) AS id FROM resource_grants g WHERE g.resource_type = 'folder' AND g.owner_workbench_id <> $2 AND ${reaches("$1", "$2")} GROUP BY g.resource_id`,
    [user, wb]);
  return new Map(rows.map((r) => [r.resource_id, r.id]));
}

/** The owner workbench of a grant (for audit events), or null. */
export async function grantOwnerWorkbench(db: Queryable, id: string | null): Promise<string | null> {
  if (!id || !isUuid(id)) return null;
  return (await db.query<{ w: string }>("SELECT owner_workbench_id AS w FROM resource_grants WHERE id = $1", [id])).rows[0]?.w ?? null;
}

/** Whether an active grant reaches `user` for a live folder: on the folder itself or any ancestor. */
export async function grantReachesFolder(db: Queryable, user: string, folderId: string, from?: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `WITH RECURSIVE up(id) AS (
       SELECT id FROM folders WHERE id = $2 AND deleted_at IS NULL
       UNION SELECT p.parent_id FROM folders p JOIN up ON p.id = up.id WHERE p.parent_id IS NOT NULL
     )
     SELECT EXISTS (SELECT 1 FROM resource_grants g WHERE ${reaches("$1", from ? "$3" : undefined)}
       AND EXISTS (SELECT 1 FROM folders lf WHERE lf.id = $2 AND lf.deleted_at IS NULL)
       AND g.resource_type = 'folder' AND g.resource_id IN (SELECT id FROM up)) AS ok`,
    from ? [user, folderId, from] : [user, folderId]);
  return rows[0]!.ok;
}

/**
 * Revokes every active grant on these files and folders, as `by` (HC-06): deleting an item ends its own sharing, and
 * restoring it from the Trash never brings a grant back (the owner shares it again if they want to). Runs inside the
 * delete's or restore's transaction. A grant on a live ancestor isn't touched: it covers whatever is live below it.
 */
export async function revokeGrantsOn(db: Queryable, fileIds: string[], folderIds: string[], by: string): Promise<number> {
  if (!fileIds.length && !folderIds.length) return 0;
  const res = await db.query(
    `UPDATE resource_grants SET revoked_at = now(), revoked_by = $3
     WHERE revoked_at IS NULL AND ((resource_type = 'file' AND resource_id = ANY($1::uuid[])) OR (resource_type = 'folder' AND resource_id = ANY($2::uuid[])))`,
    [fileIds, folderIds, by]);
  return res.rowCount ?? 0;
}

/** Whether any active grant from workbench `wb` reaches `user` (they can see something there, read-only). */
export async function grantReachesWorkbench(db: Queryable, user: string, wb: string): Promise<boolean> {
  if (!isUuid(wb)) return false;
  const { rows } = await db.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM resource_grants g WHERE g.owner_workbench_id = $2 AND ${reaches("$1")}) AS ok`, [user, wb]);
  return rows[0]!.ok;
}

/**
 * A write refused by `authorize` with 404 becomes 403 `forbidden` when the caller can read the target (or something
 * in the target workbench) through a grant: shared resources are read-only on every path (ADR-009, AC-17).
 */
export async function refuseSharedWrite(e: unknown, workbenchId: string, readable: () => Promise<boolean>): Promise<never> {
  if (e instanceof AccessDenied && e.status === 404 && await readable()) throw new AccessDenied(403, workbenchId, e.action);
  throw e;
}

const toGrant = (r: Row): ResourceGrant => ({
  id: r.id, owner_workbench_id: r.owner_workbench_id, resource_type: r.resource_type, resource_id: r.resource_id, grantee_type: r.grantee_type,
  grantee_id: r.grantee_id, permission: r.permission, created_at: r.created_at.toISOString(), revoked_at: r.revoked_at?.toISOString() ?? null,
});

export interface GrantInput { resource_type: "file" | "folder"; resource_id: string; grantee_type: "user" | "workbench"; grantee_id: string; permission: "read" }

/** The grants API (contract tag `grants`). */
export class Grants {
  constructor(private readonly pool: pg.Pool) {}

  /** The resource's workbench, or 404 when it doesn't exist or is deleted. */
  private async resourceWorkbench(db: Queryable, type: string, id: string): Promise<string> {
    if (!isUuid(id) || (type !== "file" && type !== "folder")) throw notFound();
    const table = type === "file" ? "files" : "folders";
    const wb = (await db.query<{ workbench_id: string }>(`SELECT workbench_id FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [id])).rows[0]?.workbench_id;
    if (!wb) throw notFound();
    return wb;
  }

  /** `grant.manage` on the resource's workbench; a grantee of the resource gets 403 (read-only), anyone else 404. */
  private async authorizeManage(db: Queryable, user: string, wb: string, type: string, id: string) {
    try {
      await authorize(db, user, wb, "grant.manage");
    } catch (e) {
      await refuseSharedWrite(e, wb, () => type === "file" ? grantReachesFile(db, user, id) : grantReachesFolder(db, user, id));
    }
  }

  /** Access check of createGrant without the effect (an Idempotency-Key replay checks it again; ticket 38). */
  async authorizeCreate(user: string, type: string, id: string): Promise<void> {
    const wb = await this.resourceWorkbench(this.pool, type, id);
    await this.authorizeManage(this.pool, user, wb, type, id);
  }

  async create(user: string, input: GrantInput, guard?: (tx: pg.PoolClient) => Promise<void>): Promise<ResourceGrant> {
    // IDs compare as text below (grantee vs owner workbench): one spelling, the database's.
    input = { ...input, resource_id: input.resource_id.toLowerCase(), grantee_id: input.grantee_id.toLowerCase() };
    const wb = await this.resourceWorkbench(this.pool, input.resource_type, input.resource_id);
    await this.authorizeManage(this.pool, user, wb, input.resource_type, input.resource_id);
    return inTransaction(this.pool, async (tx) => {
      // The workbench row lock serialises with demotion, removal and workbench deletion; authorise again under it.
      await tx.query("SELECT id FROM workbenches WHERE id = $1 FOR UPDATE", [wb]);
      await this.authorizeManage(tx, user, wb, input.resource_type, input.resource_id);
      await this.resourceWorkbench(tx, input.resource_type, input.resource_id); // still live
      if (!isUuid(input.grantee_id)) throw validationFailed("grantee_id must be a user or workbench ID", { field: "grantee_id" });
      if (input.grantee_type === "user") {
        const u = (await tx.query<{ status: string }>("SELECT status FROM users WHERE id = $1", [input.grantee_id])).rows[0];
        if (u?.status !== "active") throw validationFailed("No active user has this ID", { field: "grantee_id" });
      } else {
        if (input.grantee_id === wb) throw validationFailed("A resource can't be shared with its own workbench", { field: "grantee_id" });
        const w = (await tx.query("SELECT 1 FROM workbenches WHERE id = $1 AND deleted_at IS NULL", [input.grantee_id])).rowCount;
        if (!w) throw validationFailed("No workbench has this ID", { field: "grantee_id" });
      }
      await guard?.(tx);
      const inserted = await tx.query<Row>(
        `INSERT INTO resource_grants (id, owner_workbench_id, resource_type, resource_id, grantee_type, grantee_id, permission, granted_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'read', $7) ON CONFLICT DO NOTHING RETURNING *`,
        [uuidv7(), wb, input.resource_type, input.resource_id, input.grantee_type, input.grantee_id, user]);
      const row = inserted.rows[0];
      if (!row) {
        const existing = (await tx.query<{ id: string }>(
          "SELECT id FROM resource_grants WHERE resource_type = $1 AND resource_id = $2 AND grantee_type = $3 AND grantee_id = $4 AND revoked_at IS NULL",
          [input.resource_type, input.resource_id, input.grantee_type, input.grantee_id])).rows[0];
        throw new ApiProblem(409, "conflict", "This resource is already shared with this grantee", { grant_id: existing?.id ?? null });
      }
      return toGrant(row);
    });
  }

  /**
   * `grant.manage` on the grant's owner workbench. Its grantee (who can list it) gets 403; anyone else 404, as for a
   * grant that doesn't exist.
   */
  private async authorizeRevoke(db: Queryable, user: string, g: Row) {
    try {
      await authorize(db, user, g.owner_workbench_id, "grant.manage");
    } catch (e) {
      await refuseSharedWrite(e, g.owner_workbench_id, async () => (await db.query(`SELECT 1 FROM resource_grants g WHERE g.id = $2 AND ${reaches("$1")}`, [user, g.id])).rowCount !== 0);
    }
  }

  private async byId(db: Queryable, id: string): Promise<Row> {
    if (!isUuid(id)) throw notFound();
    const row = (await db.query<Row>("SELECT * FROM resource_grants WHERE id = $1", [id])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  /** Revocation applies at the next access check (PR-9.7). Revoking an already revoked grant changes nothing. */
  async revoke(user: string, id: string): Promise<void> {
    const before = await this.byId(this.pool, id);
    await this.authorizeRevoke(this.pool, user, before);
    await inTransaction(this.pool, async (tx) => {
      await tx.query("SELECT id FROM workbenches WHERE id = $1 FOR UPDATE", [before.owner_workbench_id]);
      await this.authorizeRevoke(tx, user, before);
      await tx.query("UPDATE resource_grants SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL", [id, user]);
    });
  }

  /**
   * Grants visible to the caller: those of workbenches they are a member of (any role), and those granted to them or
   * to a workbench they are a member of. A filter naming a workbench the caller can't read is 404.
   *
   * `reaching_workbench_id` keeps only the active grants on live resources from other workbenches that reach the
   * caller from that workbench (the grants behind its shared section, `sharedWith`). With `covering` (a file or folder
   * ID; needs `reaching_workbench_id`), only those that cover that live item now: on the item itself or on a folder
   * above it, resolved upward at this request like `grantReachesFile`/`grantReachesFolder` (ticket 49, so the Explorer
   * looks up one item's source, never matching against the capped list; this answer is bounded by the item's depth, so it
   * has no cap). A grant that reaches the caller now and whose
   * resource is live carries its `source`: the owner workbench's name and the granter's display name, nothing else
   * about a workbench a grantee otherwise can't read (404). It is computed per request, so a revoked grant, a deleted
   * resource or a deleted owner workbench has none at the next one.
   */
  async list(user: string, filter: { owner_workbench_id?: string; grantee_workbench_id?: string; reaching_workbench_id?: string; covering?: string; include_revoked?: boolean } = {}): Promise<ResourceGrant[]> {
    const params: unknown[] = [user];
    const where: string[] = [];
    if (filter.covering !== undefined && filter.reaching_workbench_id === undefined) {
      throw validationFailed("covering needs reaching_workbench_id", { field: "covering" });
    }
    if (filter.reaching_workbench_id !== undefined) {
      await authorize(this.pool, user, filter.reaching_workbench_id, "workbench.read");
      params.push(filter.reaching_workbench_id);
      where.push(`g.owner_workbench_id <> $${params.length} AND ${reaches("$1", `$${params.length}`)} AND ${LIVE_RESOURCE}`);
    }
    if (filter.covering !== undefined && !isUuid(filter.covering)) {
      where.push("false"); // not an item ID: nothing covers it (every named workbench is still authorised first)
    } else if (filter.covering !== undefined) {
      params.push(filter.covering);
      const c = `$${params.length}`;
      where.push(`((g.resource_type = 'file' AND g.resource_id = ${c})
        OR (g.resource_type = 'folder' AND g.resource_id IN (
          WITH RECURSIVE up(id) AS (
            SELECT x.id FROM (SELECT folder_id AS id FROM files WHERE id = ${c} AND deleted_at IS NULL
                              UNION ALL SELECT id FROM folders WHERE id = ${c} AND deleted_at IS NULL) x
            UNION SELECT p.parent_id FROM folders p JOIN up ON p.id = up.id WHERE p.parent_id IS NOT NULL
          ) SELECT id FROM up)))`);
    }
    if (filter.owner_workbench_id !== undefined) {
      await authorize(this.pool, user, filter.owner_workbench_id, "workbench.read");
      params.push(filter.owner_workbench_id);
      where.push(`g.owner_workbench_id = $${params.length}`);
    }
    if (filter.grantee_workbench_id !== undefined) {
      await authorize(this.pool, user, filter.grantee_workbench_id, "workbench.read");
      params.push(filter.grantee_workbench_id);
      where.push(`g.grantee_type = 'workbench' AND g.grantee_id = $${params.length}`);
    }
    if (!filter.include_revoked) where.push("g.revoked_at IS NULL");
    const member = (col: string) => `EXISTS (SELECT 1 FROM workbench_members m JOIN workbenches w ON w.id = m.workbench_id WHERE m.workbench_id = ${col} AND m.user_id = $1 AND w.deleted_at IS NULL)`;
    where.push(`(${member("g.owner_workbench_id")} OR (g.grantee_type = 'user' AND g.grantee_id = $1) OR (g.grantee_type = 'workbench' AND ${member("g.grantee_id")}))`);
    const { rows } = await this.pool.query<Row & { reaches: boolean; workbench_name: string; granted_by_name: string }>(
      `SELECT g.*, (${reaches("$1")} AND ${LIVE_RESOURCE}) AS reaches, ow.name AS workbench_name, gb.display_name AS granted_by_name
       FROM resource_grants g JOIN workbenches ow ON ow.id = g.owner_workbench_id JOIN users gb ON gb.id = g.granted_by
       WHERE ${where.join(" AND ")} ORDER BY g.created_at, g.id ${filter.covering === undefined ? "LIMIT 1000" : ""}`, params);
    return rows.map((r) => ({ ...toGrant(r), source: r.reaches ? { workbench_name: r.workbench_name, granted_by_name: r.granted_by_name } : null }));
  }
}
