import { DEV_SEED } from "@arp/shared-types";
import type pg from "pg";
import { inTransaction } from "./pool.ts";
import { ensureDevelopmentConfig } from "../catalog/dev-catalog.ts";
import { DEV_IDP_PREFIX } from "../identity/dev-auth.ts";

/**
 * Synthetic dev seed for local and CI (v0.2 dev rule 12). Same users and workbenches, with the same IDs, as the
 * mock API's seed (`DEV_SEED`), so the existing E2E tests and the mixed real-plus-mock web setup line up.
 * Idempotent: rows that already exist are left alone.
 */
export async function seedDev(pool: pg.Pool): Promise<void> {
  const { users: U, workbenches: W } = DEV_SEED;
  await inTransaction(pool, async (tx) => {
    for (const u of [U.researcher, U.outsider]) {
      await tx.query("INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
        u.id,
        DEV_IDP_PREFIX + u.subject,
        u.displayName,
      ]);
    }
    const workbench = async (w: { id: string; name: string }, owner: string) => {
      await tx.query("INSERT INTO workbenches (id, name, created_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [w.id, w.name, owner]);
      await tx.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $2) ON CONFLICT DO NOTHING", [w.id, owner]);
    };
    await workbench(W.ap6, U.researcher.id);
    await workbench(W.ap3, U.outsider.id); // the researcher is not a member (AC-01)
    await workbench(W.methods, U.outsider.id);
    await tx.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3) ON CONFLICT DO NOTHING", [
      W.methods.id,
      U.researcher.id,
      U.outsider.id,
    ]);
    // Chat works out of the box: each seeded workbench starts on the scripted development model (ticket 13).
    await ensureDevelopmentConfig(tx, W.ap6.id, U.researcher.id);
    await ensureDevelopmentConfig(tx, W.ap3.id, U.outsider.id);
    await ensureDevelopmentConfig(tx, W.methods.id, U.outsider.id);
    // A Platform Admin for registering catalogue models and skills (not part of the mock's shared seed).
    await tx.query(
      "INSERT INTO users (id, identity_provider_id, display_name, is_platform_admin) VALUES ('00000000-0000-7000-8000-00000000ad01', $1, 'Platform Admin', true) ON CONFLICT DO NOTHING",
      [DEV_IDP_PREFIX + "platform-admin"],
    );
  });
}
