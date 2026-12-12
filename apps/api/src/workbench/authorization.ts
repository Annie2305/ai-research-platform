import type { Role } from "@arp/shared-types";
import type pg from "pg";
import { AccessDenied, notFound } from "../errors.ts";
import { isUuid } from "../ids.ts";

/**
 * The central authorisation module (AR-13.3, ADR-007, security-boundaries I-2). Every access decision about a
 * workbench goes through `authorize`. Results are never cached across requests (I-6).
 *
 * - A caller who isn't a member gets `not_found`, so a workbench's existence never leaks (AR-11.3).
 * - A member whose role doesn't allow the action gets `forbidden`.
 *
 * Every API operation and agent tool maps to one action here (the PR-1.4 matrix, ticket 24); `role-matrix.test.ts`
 * checks each operation and tool against all three roles. Denials are `AccessDenied`, which the API and the tool
 * registry record as audit events (AR-13.4).
 */
export type WorkbenchAction = "workbench.read" | "workbench.update" | "workbench.delete" | "member.manage" | "session.create" | "session.write" | "agent.run" | "agent_config.write" | "library.write" | "file.write" | "simulation.submit" | "grant.manage";

const ALLOWED_ROLES: Record<WorkbenchAction, readonly Role[]> = {
  "workbench.read": ["owner", "editor", "viewer"],
  "workbench.update": ["owner"],
  "workbench.delete": ["owner"],
  // PR-1.4 "Manage members"; the last owner can't be removed or demoted (PR-1.5, `Members`).
  "member.manage": ["owner"],
  // Chat (PR-1.4 role matrix, PR-3.2): viewers can read the workbench but not chat with the agent.
  "session.create": ["owner", "editor"],
  // Renaming or deleting one's own chat changes chat state, so it follows "Create sessions" (a demoted viewer keeps
  // read access to their history, ticket 24).
  "session.write": ["owner", "editor"],
  // Also required by every agent tool call, on top of the tool's own permission (ADR-007: a tool runs with the
  // permissions of the user who started the run; a viewer can't run the agent).
  "agent.run": ["owner", "editor"],
  // Saving an agent configuration snapshot is owner-only (contract saveAgentConfig, PR-1.4).
  "agent_config.write": ["owner"],
  "library.write": ["owner", "editor"],
  "file.write": ["owner", "editor"],
  // PR-1.4: "Submit and cancel simulations and jobs" is owner and editor; viewers can monitor them.
  "simulation.submit": ["owner", "editor"],
  // PR-1.4 "Create and revoke grants", PR-9.5: owners of the resource's workbench only (ticket 25).
  "grant.manage": ["owner"],
};

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

/** Returns the caller's role, or throws `not_found` / `forbidden`. */
export async function authorize(db: Queryable, userId: string, workbenchId: string, action: WorkbenchAction): Promise<Role> {
  if (!isUuid(workbenchId)) throw notFound(); // not a workbench ID at all: nothing to deny
  const { rows } = await db.query<{ role: Role; status: string }>(
    `SELECT m.role, u.status FROM workbench_members m JOIN workbenches w ON w.id=m.workbench_id JOIN users u ON u.id=m.user_id
     WHERE m.workbench_id = $1 AND m.user_id = $2 AND w.deleted_at IS NULL`,
    [workbenchId, userId],
  );
  const row = rows[0];
  if (!row) throw new AccessDenied(404, workbenchId, action);
  // A disabled account keeps its memberships but may do nothing (I-6). 403, as the simulation job-worker refuses a
  // disabled submitter; the API itself never gets this far for one (dev auth/SSO answer 401), but runs and workers do.
  if (row.status !== "active") throw new AccessDenied(403, workbenchId, action);
  if (!ALLOWED_ROLES[action].includes(row.role)) throw new AccessDenied(403, workbenchId, action);
  const role = row.role;
  return role;
}
