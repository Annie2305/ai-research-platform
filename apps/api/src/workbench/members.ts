import type { Member, Role } from "@arp/shared-types";
import type pg from "pg";
import { inTransaction } from "../db/pool.ts";
import { AccessDenied, ApiProblem, isDenial, notFound, validationFailed } from "../errors.ts";
import { recordAudit } from "../audit/audit.ts";
import { isUuid } from "../ids.ts";
import { authorize } from "./authorization.ts";

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

/** What a membership change did, for its audit event (AR-13.4). */
export interface MemberChange { member: Member | null; previousRole: Role | null }
/** The request a change comes from, for its audit event. */
export interface MemberAudit { requestId: string }
type Op = { operation: "addMember" | "changeMemberRole" | "removeMember"; action: string; memberId: string; role?: Role };

/**
 * Workbench membership (PR-1.1, PR-1.4, PR-1.5; contract tag `members`, ticket 24). Owners manage members; every
 * member can list them. A workbench always keeps at least one owner (`last_owner`, 409).
 *
 * Every change locks the workbench row first and authorises inside that transaction, so two owners demoting or
 * removing each other at once can't both succeed and leave no owner, and an owner demoted concurrently can't act on
 * their stale role. The same row lock serialises message admission and workbench deletion.
 *
 * Audit (AR-13.4): a change and its `success` event commit in the same transaction; a refused change (denied,
 * `last_owner`, invalid) rolls back and its event is written on its own. The API's audit hook skips these routes.
 */
export class Members {
  constructor(private readonly pool: pg.Pool) {}

  async list(userId: string, workbenchId: string): Promise<Member[]> {
    await authorize(this.pool, userId, workbenchId, "workbench.read");
    const { rows } = await this.pool.query<Member>(
      `SELECT m.user_id, u.display_name, m.role FROM workbench_members m JOIN users u ON u.id = m.user_id
       WHERE m.workbench_id = $1 ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.display_name, m.user_id`,
      [workbenchId],
    );
    return rows;
  }

  async add(userId: string, workbenchId: string, memberId: string, role: Role, audit: MemberAudit): Promise<MemberChange> {
    return this.change(userId, workbenchId, { operation: "addMember", action: "member.add", memberId, role }, audit, async (tx) => {
      if (!isUuid(memberId)) throw validationFailed("user_id must be a user ID", { field: "user_id" });
      const user = (await tx.query<{ status: string }>("SELECT status FROM users WHERE id = $1", [memberId])).rows[0];
      if (!user || user.status !== "active") throw validationFailed("No active user has this ID", { field: "user_id" });
      const inserted = await tx.query(
        "INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [workbenchId, memberId, role, userId],
      );
      if (!inserted.rowCount) throw new ApiProblem(409, "conflict", "This user is already a member; change their role instead", { field: "user_id" });
      return { member: await this.read(tx, workbenchId, memberId), previousRole: null };
    });
  }

  async changeRole(userId: string, workbenchId: string, memberId: string, role: Role, audit: MemberAudit): Promise<MemberChange> {
    return this.change(userId, workbenchId, { operation: "changeMemberRole", action: "member.role_change", memberId, role }, audit, async (tx) => {
      const previousRole = await this.currentRole(tx, workbenchId, memberId);
      if (previousRole === "owner" && role !== "owner") await this.keepAnOwner(tx, workbenchId, memberId);
      await tx.query("UPDATE workbench_members SET role = $3 WHERE workbench_id = $1 AND user_id = $2", [workbenchId, memberId, role]);
      return { member: await this.read(tx, workbenchId, memberId), previousRole };
    });
  }

  async remove(userId: string, workbenchId: string, memberId: string, audit: MemberAudit): Promise<MemberChange> {
    return this.change(userId, workbenchId, { operation: "removeMember", action: "member.remove", memberId }, audit, async (tx) => {
      const previousRole = await this.currentRole(tx, workbenchId, memberId);
      if (previousRole === "owner") await this.keepAnOwner(tx, workbenchId, memberId);
      await tx.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [workbenchId, memberId]);
      return { member: null, previousRole };
    });
  }

  private async change(userId: string, workbenchId: string, op: Op, audit: MemberAudit, effect: (tx: pg.PoolClient) => Promise<MemberChange>): Promise<MemberChange> {
    const event = {
      actorUserId: userId, actorKind: "user" as const, action: op.action, workbenchId: isUuid(workbenchId) ? workbenchId : null,
      resourceType: "member", resourceId: isUuid(op.memberId) ? op.memberId : null, requestId: audit.requestId,
    };
    const base = { operation: op.operation, ...(op.role ? { role: op.role } : {}) };
    try {
      if (!isUuid(workbenchId)) throw notFound();
      return await inTransaction(this.pool, async (tx) => {
        await tx.query("SELECT id FROM workbenches WHERE id = $1 FOR UPDATE", [workbenchId]);
        await authorize(tx, userId, workbenchId, "member.manage");
        const change = await effect(tx);
        await recordAudit(tx, { ...event, outcome: "success", details: { ...base, previous_role: change.previousRole } });
        return change;
      });
    } catch (e) {
      const code = e instanceof ApiProblem ? e.code : "internal";
      await recordAudit(this.pool, {
        ...event, outcome: isDenial(e) ? "denied" : "failed",
        details: { ...base, code, ...(e instanceof AccessDenied ? { denied_action: e.action } : {}) },
      }).catch((err: Error) => console.error(JSON.stringify({ msg: "audit event not recorded", action: op.action, request_id: audit.requestId, error: err.message })));
      throw e;
    }
  }

  private async currentRole(db: Queryable, workbenchId: string, memberId: string): Promise<Role> {
    if (!isUuid(memberId)) throw notFound();
    const role = (await db.query<{ role: Role }>("SELECT role FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [workbenchId, memberId])).rows[0]?.role;
    if (!role) throw notFound();
    return role;
  }

  /**
   * PR-1.5: called before an owner is demoted or removed, under the workbench row lock. Only owners with an active
   * account count: a disabled owner can't act (`authorize`), so it must not be what keeps the workbench managed. The
   * change itself is made by an active owner, so at least one active owner always remains; demoting or removing a
   * disabled owner never lowers that count, so it's allowed.
   */
  private async keepAnOwner(db: Queryable, workbenchId: string, memberId: string): Promise<void> {
    const { rows } = await db.query<{ n: number; target_active: boolean }>(
      `SELECT count(*)::int AS n, bool_or(m.user_id = $2) AS target_active
       FROM workbench_members m JOIN users u ON u.id = m.user_id WHERE m.workbench_id = $1 AND m.role = 'owner' AND u.status = 'active'`,
      [workbenchId, memberId],
    );
    if (!rows[0]?.target_active) return;
    if ((rows[0]?.n ?? 0) <= 1) throw new ApiProblem(409, "last_owner", "A workbench must keep at least one owner; make another member an owner first");
  }

  private async read(db: Queryable, workbenchId: string, memberId: string): Promise<Member> {
    const { rows } = await db.query<Member>(
      "SELECT m.user_id, u.display_name, m.role FROM workbench_members m JOIN users u ON u.id = m.user_id WHERE m.workbench_id = $1 AND m.user_id = $2",
      [workbenchId, memberId],
    );
    return rows[0]!;
  }
}
