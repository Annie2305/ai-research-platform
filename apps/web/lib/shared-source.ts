import type { ResourceGrant } from "@arp/shared-types";
import { formatDateTime } from "./format";

/**
 * Where a shared Explorer item comes from (ticket 49). The menu asks `listGrants` with `reaching_workbench_id` and
 * `covering` (contract 0.4.17) for the item itself each time it opens: the server resolves the item's current place,
 * so a file shared directly inside a shared folder shows both grants, a file moved out of the granted folder or a
 * deleted one shows none, and a revoked grant is never shown from an earlier answer.
 */

export type GrantWithSource = ResourceGrant & { id: string; source: NonNullable<ResourceGrant["source"]>; created_at: string };

/** The active grants with a source, in the API's order (oldest first). Anything else no longer reaches the caller. */
export function withSource(grants: readonly ResourceGrant[]): GrantWithSource[] {
  return grants.filter((g): g is GrantWithSource => !!g.id && !g.revoked_at && !!g.source && !!g.created_at);
}

/** "Shared from <workbench>". */
export const sharedFromText = (g: GrantWithSource) => `Shared from ${g.source.workbench_name}`;

/** "by <user>, <date>". */
export const sharedByText = (g: GrantWithSource) => `by ${g.source.granted_by_name}, ${formatDateTime(g.created_at)}`;
