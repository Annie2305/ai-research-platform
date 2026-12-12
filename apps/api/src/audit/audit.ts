import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { AccessDenied, isDenial } from "../errors.ts";
import { isUuid, uuidv7 } from "../ids.ts";
import { grantOwnerWorkbench } from "../workbench/grants.ts";

/**
 * Append-only audit events (AR-13.4, ticket 24; `audit_events`, migration 0016). Audited actions: member and role
 * changes, configuration snapshots, catalogue and Library changes, deletes and restores (including restores from the
 * Trash, HC-06; the job-worker's purge records `file.purge`/`folder.purge` itself, system actor), `run_simulation` (tool and
 * API), `run_python` (`python.execute`, ticket 27), preview and download token creation, grants (creation and
 * revocation, ticket 25), and every authorisation denial. Sign-in (SSO, F-29) adds its own when it's built.
 *
 * Each event carries the request ID that caused it (a tool's: its run's `sendMessage` request) and its outcome:
 * `success`, `denied` (an authorisation denial) or `failed` (any other refusal or error).
 */
export type AuditOutcome = "success" | "denied" | "failed";
export interface AuditEvent {
  actorUserId: string | null;
  actorKind: "user" | "agent_run" | "system";
  action: string;
  outcome: AuditOutcome;
  workbenchId?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  requestId?: string | null;
  details?: Record<string, unknown>;
}

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export async function recordAudit(db: Queryable, e: AuditEvent): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (id, actor_user_id, actor_kind, action, workbench_id, resource_type, resource_id, outcome, request_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [uuidv7(), e.actorUserId, e.actorKind, e.action, e.workbenchId ?? null, e.resourceType ?? null, e.resourceId ?? null, e.outcome, e.requestId ?? null, JSON.stringify(e.details ?? {})],
  );
}

/** The action a denial was for, when the central module refused it. */
export const deniedAction = (e: unknown): string | undefined => (e instanceof AccessDenied ? e.action : undefined);

// ---------------------------------------------------------------- HTTP

type ResourceType = "workbench" | "member" | "file" | "folder" | "file_version" | "session" | "agent_config_version" | "library_item" | "catalog_model" | "skill" | "simulation" | "grant";
interface AuditedRoute {
  /** Contract operationId (for the event's details and the role-matrix test). */
  operation: string;
  action: string;
  resource: ResourceType;
}

/**
 * Audited API operations, by Fastify method and route pattern. Every other operation records an event only when
 * it's denied (`authorization.denied`). `role-matrix.test.ts` checks this table against the contract.
 */
export const AUDITED_ROUTES: Readonly<Record<string, AuditedRoute>> = Object.freeze({
  "DELETE /api/v1/workbenches/:workbenchId": { operation: "deleteWorkbench", action: "workbench.delete", resource: "workbench" },
  "POST /api/v1/workbenches/:workbenchId/members": { operation: "addMember", action: "member.add", resource: "member" },
  "PATCH /api/v1/workbenches/:workbenchId/members/:userId": { operation: "changeMemberRole", action: "member.role_change", resource: "member" },
  "DELETE /api/v1/workbenches/:workbenchId/members/:userId": { operation: "removeMember", action: "member.remove", resource: "member" },
  "PUT /api/v1/workbenches/:workbenchId/agent-config": { operation: "saveAgentConfig", action: "agent_config.save", resource: "agent_config_version" },
  "POST /api/v1/catalog/models": { operation: "registerCatalogModel", action: "catalog.model_register", resource: "catalog_model" },
  "PATCH /api/v1/catalog/models/:entryId": { operation: "updateCatalogModelStatus", action: "catalog.model_status_change", resource: "catalog_model" },
  "POST /api/v1/catalog/skills": { operation: "registerSkill", action: "catalog.skill_register", resource: "skill" },
  "POST /api/v1/workbenches/:workbenchId/library/items": { operation: "createWorkbenchLibraryItem", action: "library.item_create", resource: "library_item" },
  "POST /api/v1/library/items": { operation: "registerLibraryItem", action: "library.item_create", resource: "library_item" },
  "POST /api/v1/library/items/:itemId/versions": { operation: "createLibraryItemVersion", action: "library.version_create", resource: "library_item" },
  "POST /api/v1/workbenches/:workbenchId/library/items/:itemId/fork": { operation: "forkLibraryItem", action: "library.item_fork", resource: "library_item" },
  "POST /api/v1/library/items/:itemId/versions/:version/withdraw": { operation: "withdrawLibraryItemVersion", action: "library.version_withdraw", resource: "library_item" },
  "DELETE /api/v1/folders/:folderId": { operation: "deleteFolder", action: "folder.delete", resource: "folder" },
  "DELETE /api/v1/files/:fileId": { operation: "deleteFile", action: "file.delete", resource: "file" },
  "POST /api/v1/files/:fileId/restore": { operation: "restoreDeletedFile", action: "file.undelete", resource: "file" },
  "POST /api/v1/folders/:folderId/restore": { operation: "restoreDeletedFolder", action: "folder.undelete", resource: "folder" },
  "POST /api/v1/files/:fileId/versions/:versionId/restore": { operation: "restoreVersion", action: "file.restore", resource: "file_version" },
  "POST /api/v1/files/:fileId/versions/:versionId/preview-token": { operation: "createPreviewToken", action: "token.preview_create", resource: "file_version" },
  "POST /api/v1/files/:fileId/versions/:versionId/download-link": { operation: "createDownloadLink", action: "token.download_create", resource: "file_version" },
  "DELETE /api/v1/sessions/:sessionId": { operation: "deleteSession", action: "session.delete", resource: "session" },
  "POST /api/v1/simulations": { operation: "submitSimulation", action: "simulation.submit", resource: "simulation" },
  "POST /api/v1/resource-grants": { operation: "createGrant", action: "grant.create", resource: "grant" },
  "DELETE /api/v1/resource-grants/:grantId": { operation: "revokeGrant", action: "grant.revoke", resource: "grant" },
});

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the error handler when the request was refused by authorisation. */
    auditDenial: unknown;
    /** Extra details a handler adds to its audit event (codes, roles, IDs; never content). */
    auditDetails: Record<string, unknown> | null;
    /**
     * Set by a handler whose module records the request's audit event itself, its success inside the effect's
     * transaction (member changes, ticket 24). The hook then records nothing; a request refused before the handler
     * (validation) is still recorded by the hook.
     */
    auditRecorded: boolean;
  }
}

type Params = Record<string, string | undefined>;

/** A request value stored only when it has the shape of an ID; never raw request content. */
const uuidOf = (v: unknown): string | null => (typeof v === "string" && isUuid(v) ? v : null);

/**
 * The workbench and resource an event is about. Only UUID-shaped values (or IDs confirmed by a lookup) are stored;
 * lookups use IDs only, and a removed row still names its workbench.
 */
async function subject(db: Queryable, route: AuditedRoute, params: Params, result: Record<string, unknown> | undefined, body: Record<string, unknown>) {
  const byId = async (sql: string, id: string | null) => (id ? (await db.query<{ w: string }>(sql, [id])).rows[0]?.w ?? null : null);
  let workbenchId = uuidOf(params.workbenchId);
  let resourceId: string | null = null;
  const details: Record<string, unknown> = {};
  switch (route.resource) {
    case "workbench": resourceId = workbenchId; break;
    case "member": resourceId = uuidOf(params.userId) ?? uuidOf(body.user_id); break;
    case "folder": resourceId = uuidOf(params.folderId); workbenchId = await byId("SELECT workbench_id AS w FROM folders WHERE id = $1", resourceId); break;
    case "file": resourceId = uuidOf(params.fileId); workbenchId = await byId("SELECT workbench_id AS w FROM files WHERE id = $1", resourceId); break;
    case "file_version": resourceId = uuidOf(params.versionId); workbenchId = await byId("SELECT workbench_id AS w FROM files WHERE id = $1", uuidOf(params.fileId)); break;
    case "session": resourceId = uuidOf(params.sessionId); workbenchId = await byId("SELECT workbench_id AS w FROM chat_sessions WHERE id = $1", resourceId); break;
    case "agent_config_version": resourceId = uuidOf(result?.id); break;
    case "library_item": {
      // Library item IDs aren't UUIDs: a path item ID is kept only when the item exists.
      const item = typeof params.itemId === "string" ? (await db.query<{ item_id: string; w: string | null }>("SELECT item_id, owner_workbench_id AS w FROM library_items WHERE item_id = $1", [params.itemId])).rows[0] : undefined;
      const created = typeof result?.item_id === "string" ? (await db.query<{ item_id: string }>("SELECT item_id FROM library_items WHERE item_id = $1", [result.item_id])).rows[0]?.item_id ?? null : null;
      if (route.operation === "forkLibraryItem") {
        resourceId = created;
        if (item) details.source_item_id = item.item_id;
      } else {
        resourceId = item?.item_id ?? created;
        workbenchId ??= item?.w ?? null;
      }
      break;
    }
    case "catalog_model": resourceId = uuidOf(params.entryId) ?? uuidOf(result?.id); break;
    case "skill": resourceId = typeof result?.skill_id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(result.skill_id) ? result.skill_id : null; break;
    case "simulation": resourceId = uuidOf(result?.id); workbenchId = uuidOf(body.workbench_id); break;
    case "grant": {
      // The grant's owner workbench; for a refused creation, the workbench of the resource it named.
      resourceId = uuidOf(params.grantId) ?? uuidOf(result?.id);
      workbenchId = await grantOwnerWorkbench(db, resourceId);
      if (!workbenchId && body.resource_type === "folder") workbenchId = await byId("SELECT workbench_id AS w FROM folders WHERE id = $1", uuidOf(body.resource_id));
      if (!workbenchId && body.resource_type === "file") workbenchId = await byId("SELECT workbench_id AS w FROM files WHERE id = $1", uuidOf(body.resource_id));
      break;
    }
  }
  return { workbenchId, resourceId, details };
}

const jsonObject = (payload: unknown): Record<string, unknown> | undefined => {
  if (typeof payload !== "string") return undefined;
  try {
    const v: unknown = JSON.parse(payload);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch { return undefined; }
};

/**
 * Records the audit event of an authenticated API request before its response is sent: the route's action for an
 * audited operation (whatever the outcome), otherwise `authorization.denied` when authorisation refused it. The event
 * is written after the operation's own transaction (not in it); a failure to record it is logged and the response
 * still reflects what happened (known limit, `docs/conventions.md` › Roles and audit events).
 */
export function registerAuditHook(app: FastifyInstance, pool: pg.Pool): void {
  app.decorateRequest("auditDenial", null);
  app.decorateRequest("auditDetails", null);
  app.decorateRequest("auditRecorded", false);
  app.addHook("onSend", async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    const principal = req.principal;
    if (!principal) return payload; // unauthenticated or token-only routes: no actor to record
    const route = AUDITED_ROUTES[`${req.method} ${req.routeOptions.url ?? ""}`];
    if (req.auditRecorded) return payload;
    const denied = req.auditDenial !== null && isDenial(req.auditDenial);
    if (!route && !denied) return payload;
    try {
      const params = (req.params ?? {}) as Params;
      const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
      const status = reply.statusCode;
      const outcome: AuditOutcome = denied ? "denied" : status < 400 ? "success" : "failed";
      if (route) {
        const { workbenchId, resourceId, details } = await subject(pool, route, params, status < 400 ? jsonObject(payload) : undefined, body);
        await recordAudit(pool, {
          actorUserId: principal.id, actorKind: "user", action: route.action, outcome, workbenchId, resourceType: route.resource, resourceId, requestId: req.id,
          details: { operation: route.operation, status, ...details, ...(req.auditDetails ?? {}), ...(outcome !== "success" ? failure(req.auditDenial ?? jsonObject(payload)) : {}) },
        });
      } else {
        const d = req.auditDenial;
        await recordAudit(pool, {
          actorUserId: principal.id, actorKind: "user", action: "authorization.denied", outcome: "denied",
          workbenchId: d instanceof AccessDenied ? d.workbenchId : uuidOf(params.workbenchId),
          requestId: req.id,
          details: { route: `${req.method} ${req.routeOptions.url ?? ""}`, status, ...failure(d) },
        });
      }
    } catch (e) {
      req.log.error({ err: e }, "audit event not recorded");
    }
    return payload;
  });
}

/** The refusal's code (and the denied action), never its message or request values. */
function failure(e: unknown): Record<string, unknown> {
  if (e instanceof AccessDenied) return { code: e.code, denied_action: e.action };
  if (e && typeof e === "object" && "code" in e && typeof (e as { code: unknown }).code === "string") return { code: (e as { code: string }).code };
  return {};
}
