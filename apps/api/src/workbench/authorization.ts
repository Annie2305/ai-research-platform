import type { Role } from "@arp/shared-types";
import type pg from "pg";
import { forbidden, notFound } from "../errors.ts";
import { isUuid } from "../ids.ts";

/**
 * The central authorisation module (AR-13.3, ADR-007, security-boundaries I-2). Every access decision about a
 * workbench goes through `authorize`. Results are never cached across requests (I-6).
 *
 * - A caller who isn't a member gets `not_found`, so a workbench's existence never leaks (AR-11.3).
 * - A member whose role doesn't allow the action gets `forbidden`.
 *
 * Phase 2 enforces membership (ADR-007, F-09); the contract already marks workbench updates owner-only.
 * The full PR-1.4 role matrix grows here action by action.
 */
export type WorkbenchAction = "workbench.read" | "workbench.update" | "workbench.delete" | "session.create" | "agent.run" | "agent_config.write" | "library.write" | "file.write" | "simulation.submit";

const ALLOWED_ROLES: Record<WorkbenchAction, readonly Role[]> = {
  "workbench.read": ["owner", "editor", "viewer"],
  "workbench.update": ["owner"],
  "workbench.delete": ["owner"],
  // Chat (PR-1.4 role matrix, PR-3.2): viewers can read the workbench but not chat with the agent.
  "session.create": ["owner", "editor"],
  "agent.run": ["owner", "editor"],
  // Saving an agent configuration snapshot is owner-only (contract saveAgentConfig, PR-1.4).
  "agent_config.write": ["owner"],
  "library.write": ["owner", "editor"],
  "file.write": ["owner", "editor"],
  // PR-1.4: "Submit and cancel simulations and jobs" is owner and editor; viewers can monitor them.
  "simulation.submit": ["owner", "editor"],
};

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

/** Returns the caller's role, or throws `not_found` / `forbidden`. */
export async function authorize(db: Queryable, userId: string, workbenchId: string, action: WorkbenchAction): Promise<Role> {
  if (!isUuid(workbenchId)) throw notFound();
  const { rows } = await db.query<{ role: Role }>(
    "SELECT m.role FROM workbench_members m JOIN workbenches w ON w.id=m.workbench_id WHERE m.workbench_id = $1 AND m.user_id = $2 AND w.deleted_at IS NULL",
    [workbenchId, userId],
  );
  const role = rows[0]?.role;
  if (!role) throw notFound();
  if (!ALLOWED_ROLES[action].includes(role)) throw forbidden();
  return role;
}
