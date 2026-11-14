import type { IncomingHttpHeaders } from "node:http";
import type pg from "pg";
import { unauthenticated } from "../errors.ts";
import { uuidv7 } from "../ids.ts";

/** The authenticated caller. Authorisation is decided per request by the workbench module, never cached (I-6). */
export interface Principal {
  id: string;
  display_name: string;
  is_platform_admin: boolean;
}

export type Authenticator = (headers: IncomingHttpHeaders) => Promise<Principal>;

/** Dev identities are stored as `identity_provider_id = "dev:<subject>"`. */
export const DEV_IDP_PREFIX = "dev:";
const SUBJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Dev identity provider, local and CI only (AR-13.2). `loadConfig` refuses to start with it anywhere else.
 *
 * The caller names a subject in the `x-dev-user` header, or gets `DEV_AUTH_DEFAULT_USER` when there's no header
 * (that's how the browser signs in locally). Unknown subjects are provisioned on first use, as SSO
 * just-in-time provisioning will be; `x-dev-user-name` sets the display name of a new user.
 * Production SSO (F-29) will issue the `arp_session` cookie instead.
 */
export function createDevAuthenticator(pool: pg.Pool, defaultSubject: string | undefined): Authenticator {
  return async (headers) => {
    const header = headers["x-dev-user"];
    const subject = typeof header === "string" && header !== "" ? header : defaultSubject;
    if (!subject) throw unauthenticated();
    if (!SUBJECT_RE.test(subject)) throw unauthenticated("Invalid dev identity");

    const nameHeader = headers["x-dev-user-name"];
    const trimmed = typeof nameHeader === "string" ? nameHeader.trim() : "";
    const displayName = trimmed.length >= 1 && trimmed.length <= 120 ? trimmed : subject;

    const user = await findOrProvisionUser(pool, DEV_IDP_PREFIX + subject, displayName);
    if (user.status !== "active") throw unauthenticated("This account is disabled");
    return { id: user.id, display_name: user.display_name, is_platform_admin: user.is_platform_admin };
  };
}

interface UserRow {
  id: string;
  display_name: string;
  status: "active" | "disabled";
  is_platform_admin: boolean;
}

async function findOrProvisionUser(pool: pg.Pool, identityProviderId: string, displayName: string): Promise<UserRow> {
  const select = "SELECT id, display_name, status, is_platform_admin FROM users WHERE identity_provider_id = $1";
  const found = await pool.query<UserRow>(select, [identityProviderId]);
  if (found.rows[0]) return found.rows[0];
  const inserted = await pool.query<UserRow>(
    `INSERT INTO users (id, identity_provider_id, display_name) VALUES ($1, $2, $3)
     ON CONFLICT (identity_provider_id) DO NOTHING
     RETURNING id, display_name, status, is_platform_admin`,
    [uuidv7(), identityProviderId, displayName],
  );
  // A concurrent first request may have inserted the same identity; read the winner.
  return inserted.rows[0] ?? (await pool.query<UserRow>(select, [identityProviderId])).rows[0]!;
}
