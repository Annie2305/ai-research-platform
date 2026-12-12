import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildContentApp } from "../src/app.ts";
import { AUDITED_ROUTES } from "../src/audit/audit.ts";
import { BUILTIN_HANDLER_IDS } from "../src/catalog/builtin-tools.ts";
import { ensureDevelopmentConfig, ensureDevelopmentModel } from "../src/catalog/dev-catalog.ts";
import { AUDITED_TOOLS, resolveTool, TOOL_DISPATCHERS } from "../src/catalog/tool-registry.ts";
import { migrateUp } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { Members } from "../src/workbench/members.ts";
import { storeCapabilities } from "../src/simulation/simulations.ts";
import { finishPythonJob, PythonExecutions } from "../src/python/executions.ts";
import { createDatabase, dropDatabase } from "../scripts/local-postgres.ts";
import { call, readSse, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * Ticket 24 (PR-1.4, ADR-007, AR-13.4, AC-01 role matrix): every contract operation and every registered tool handler
 * is exercised as owner, editor and viewer. The tables below must name every operation in the contract and every
 * builtin handler and dispatcher, so a new one without a matrix entry fails here. Each call also checks its audit
 * event: audited operations record their action with the outcome, any other denial records `authorization.denied`,
 * and an allowed non-audited call records nothing.
 *
 * Runs on its own database: it records simulator capabilities and counts audit events by request ID.
 */

type Role = "owner" | "editor" | "viewer";
const ROLES: Role[] = ["owner", "editor", "viewer"];

let s: TestServer;
let content: FastifyInstance;
let contentBase: string;
let pool: pg.Pool;
let serverUrl: string;
const dbName = `arp_test_rolematrix_${process.pid}_${Date.now().toString(36)}`;

beforeAll(async () => {
  const url = new URL(inject("databaseUrl"));
  url.pathname = "";
  serverUrl = url.toString().replace(/\/+$/, "");
  const databaseUrl = await createDatabase(serverUrl, dbName);
  const setupPool = createPool(databaseUrl);
  await migrateUp(setupPool);
  await setupPool.end();
  s = await startServer({ databaseUrl });
  pool = s.pool;
  content = buildContentApp({ pool, content: { contentOrigin: "http://localhost:8081", appOrigin: "http://localhost:3000" } });
  await content.listen({ host: "127.0.0.1", port: 0 });
  contentBase = `http://127.0.0.1:${(content.server.address() as AddressInfo).port}`;
  await storeCapabilities(pool, {
    simulator: "matrix-test", simulator_version: "1.0.0", contract_version: "1.0.2", supports_cancel: true,
    parameters_schema: { type: "object" }, accepted_inputs: [{ name: "layout", media_types: [], required: true }],
  });
}, 60_000);
afterAll(async () => {
  // This file's runs are never executed (no worker owns them): end them, so nothing is left for a sweep even if the
  // database drop below fails. They live in this file's own database, never the shared one.
  await pool?.query("UPDATE agent_runs SET status = 'cancelled', failure_code = NULL, ended_at = now(), lease_until = NULL WHERE status IN ('queued', 'running')").catch(() => undefined);
  await content?.close();
  await s?.close();
  await dropDatabase(serverUrl, dbName).catch((e) => console.error("drop role-matrix test database:", e));
});

// ---------------------------------------------------------------- the contract's operations

interface Operation { id: string; method: string; path: string }
const CONTRACT = readFileSync(new URL("../../../docs/api/platform-api.openapi.yaml", import.meta.url), "utf8");
function contractOperations(): Operation[] {
  const ops: Operation[] = [];
  let path = "";
  let method = "";
  for (const line of CONTRACT.split("\n")) {
    let m: RegExpExecArray | null;
    if ((m = /^ {2}(\/\S*):\s*$/.exec(line))) path = m[1]!;
    else if ((m = /^ {4}(get|post|put|patch|delete):/.exec(line))) method = m[1]!.toUpperCase();
    else if ((m = /^ {6}operationId: (\w+)/.exec(line))) ops.push({ id: m[1]!, method, path });
  }
  return ops;
}
const OPERATIONS = contractOperations();
const fastifyPath = (path: string) => path.replace(/\{(\w+)\}/g, ":$1");

// ---------------------------------------------------------------- fixtures

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
const json = (r: { json: unknown }) => r.json as Record<string, any>;

/** One workbench with an owner, and the actor in `role` (the owner itself for "owner"). Resources are made on demand. */
class Fixture {
  private cache = new Map<string, Promise<unknown>>();
  constructor(readonly role: Role, readonly as: string, readonly userId: string, readonly owner: string, readonly ownerId: string, readonly wb: string) {}

  static async create(role: Role): Promise<Fixture> {
    const owner = unique("mx-owner");
    const ownerId = json(await call(s.base, "GET", "/api/v1/me", { as: owner })).id as string;
    const wb = json(await call(s.base, "POST", "/api/v1/workbenches", { as: owner, body: { name: unique("mx-wb") } })).id as string;
    await ensureDevelopmentConfig(pool, wb, ownerId);
    if (role === "owner") return new Fixture(role, owner, ownerId, owner, ownerId, wb);
    const as = unique(`mx-${role}`);
    const userId = json(await call(s.base, "GET", "/api/v1/me", { as })).id as string;
    await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, $3, $4)", [wb, userId, role, ownerId]);
    return new Fixture(role, as, userId, owner, ownerId, wb);
  }

  private once<T>(key: string, make: () => Promise<T>): Promise<T> {
    if (!this.cache.has(key)) this.cache.set(key, make());
    return this.cache.get(key) as Promise<T>;
  }
  setRole(role: Role) {
    return pool.query("UPDATE workbench_members SET role = $3 WHERE workbench_id = $1 AND user_id = $2", [this.wb, this.userId, role]);
  }
  /** Something only an owner or editor can start (a session, a run) that a viewer then holds: admitted, then demoted. */
  private async admitted<T>(make: () => Promise<T>): Promise<T> {
    if (this.role !== "viewer") return make();
    await this.setRole("editor");
    try { return await make(); } finally { await this.setRole("viewer"); }
  }
  private async upload(path: string, bytes: Buffer | string) {
    const form = new FormData();
    form.set("path", path);
    form.set("file", new Blob([typeof bytes === "string" ? bytes : new Uint8Array(bytes)]), "x");
    const res = await fetch(`${s.base}/api/v1/workbenches/${this.wb}/files`, { method: "POST", headers: { "x-dev-user": this.owner }, body: form });
    expect(res.status).toBe(201);
    return (await res.json()) as { file_id: string; id: string };
  }
  file() { return this.once("file", () => this.upload("/data/a.txt", "a,b\n1,2\n")); }
  png() { return this.once("png", () => this.upload("/data/p.png", PNG)); }
  folder() {
    return this.once("folder", async () => json(await call(s.base, "POST", "/api/v1/folders", { as: this.owner, body: { workbench_id: this.wb, name: unique("folder") } })).id as string);
  }
  session() {
    return this.once("session", () => this.admitted(async () => {
      const r = await call(s.base, "POST", "/api/v1/sessions", { as: this.as, body: { workbench_id: this.wb } });
      expect(r.status).toBe(201);
      return json(r).id as string;
    }));
  }
  /** The actor's queued run and the request ID that admitted it. */
  run() {
    return this.once("run", async () => {
      const session = await this.session();
      const requestId = unique("mx-send");
      return this.admitted(async () => {
        const r = await call(s.base, "POST", `/api/v1/sessions/${session}/messages`, { as: this.as, body: { text: "hello" }, headers: { "x-request-id": requestId } });
        expect(r.status, JSON.stringify(r.json)).toBe(202);
        return { id: json(r).id as string, requestId };
      });
    });
  }
  /** A file and a folder the owner moved to the Trash (HC-06). */
  trashedFile() {
    return this.once("trashed-file", async () => {
      const v = await this.upload(`/trash/${unique("t")}.txt`, "t");
      expect((await call(s.base, "DELETE", `/api/v1/files/${v.file_id}`, { as: this.owner })).status).toBe(204);
      return v.file_id;
    });
  }
  trashedFolder() {
    return this.once("trashed-folder", async () => {
      const id = json(await call(s.base, "POST", "/api/v1/folders", { as: this.owner, body: { workbench_id: this.wb, name: unique("trashed") } })).id as string;
      expect((await call(s.base, "DELETE", `/api/v1/folders/${id}`, { as: this.owner })).status).toBe(204);
      return id;
    });
  }
  /** Another member (a viewer) for the member operations. */
  target() {
    return this.once("target", async () => {
      const as = unique("mx-target");
      const id = json(await call(s.base, "GET", "/api/v1/me", { as })).id as string;
      await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3)", [this.wb, id, this.ownerId]);
      return id;
    });
  }
  /** An active read grant on the file, made by the owner to a new user. */
  grant() {
    return this.once("grant", async () => {
      const grantee = json(await call(s.base, "GET", "/api/v1/me", { as: unique("mx-grantee") })).id as string;
      const r = await call(s.base, "POST", "/api/v1/resource-grants", { as: this.owner, body: { resource_type: "file", resource_id: (await this.file()).file_id, grantee_type: "user", grantee_id: grantee, permission: "read" } });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return json(r).id as string;
    });
  }
  /** A queued simulation the owner submitted. */
  simulation() {
    return this.once("simulation", async () => {
      const input = await this.file();
      const r = await call(s.base, "POST", "/api/v1/simulations", { as: this.owner, body: { workbench_id: this.wb, inputs: [{ version_id: input.id, name: "layout" }], parameters: {} } });
      expect(r.status, JSON.stringify(r.json)).toBe(202);
      return { id: json(r).id as string, jobId: json(r).job_id as string };
    });
  }
  /** A queued Python execution the owner started (ticket 27). */
  pythonExecution() {
    return this.once("python", async () => (await new PythonExecutions(pool).create(this.ownerId, { workbenchId: this.wb, code: "print(1)", inputs: [], timeoutS: 5 })).id);
  }
  libraryItem() {
    return this.once("item", async () => {
      const r = await call(s.base, "POST", `/api/v1/workbenches/${this.wb}/library/items`, { as: this.owner, body: skill() });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return json(r).item_id as string;
    });
  }
  bundle() {
    return this.once("bundle", async () => {
      const body = { kind: "bundle", name: unique("bundle"), description: "Matrix bundle", domain: "fixture", version: "1.0.0", manifest: { skills: [], tools: [], prompts: [] } };
      const r = await call(s.base, "POST", `/api/v1/workbenches/${this.wb}/library/items`, { as: this.owner, body });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return json(r).item_id as string;
    });
  }
  config() {
    return this.once("config", async () => {
      const r = await call(s.base, "GET", `/api/v1/workbenches/${this.wb}/agent-config`, { as: this.owner });
      return { id: json(r).id as string, etag: r.headers.get("etag")! };
    });
  }
}

const skill = () => ({ kind: "skill", name: unique("skill"), description: "Matrix skill", version: "1.0.0", body_md: "Check the inputs first.", text_resources: {}, allowed_tools: [] });
const catalogModel = () => {
  const id = unique("mx-model").toLowerCase();
  return {
    provider_id: "company-gateway", model_id: id, secret_ref: "env:MODEL_SECRET_TEST_GATEWAY",
    pi_model: { id, name: "Matrix model", api: "openai-completions", provider: "company-gateway", baseUrl: "http://127.0.0.1:9/v1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8_000, maxTokens: 1_000 },
  };
};

/** Sends a request as `as` (the caller under test); `last` is the latest response it got. */
type Req = ((method: string, path: string, opts?: { body?: unknown; headers?: Record<string, string> }) => Promise<{ status: number; json: any; headers: Headers }>) & { as: string; last?: { status: number; json: any } };

/**
 * `roles`: owner, editor, viewer — A allowed, D denied (403); "any": allowed whatever the role (not workbench-scoped);
 * "admin": Platform Admin only (none of the three is one, PR-1.6). `ok`: statuses that mean "allowed" (default 2xx).
 */
interface Case { roles: "AAA" | "AAD" | "ADD" | "any" | "admin"; ok?: number[]; run: (f: Fixture, req: Req) => Promise<number> }
type Entry = Case | { notBuilt: string };

const status = async (p: Promise<{ status: number }>) => (await p).status;
/** Opens an event stream as the caller; a refusal is read again through `req`, so its body is checked too. */
async function sse(req: Req, path: string): Promise<number> {
  const r = await readSse(`${s.base}${path}`, { as: req.as, timeoutMs: 800 });
  if (r.status !== 200) await req("GET", path, { headers: { accept: "text/event-stream" } });
  return r.status;
}
/** Cases that redeem the actor's own bearer token (no caller identity): a non-member can't mint one (createPreviewToken, createDownloadLink). */
const TOKEN_REDEMPTION = new Set(["redeemDownload", "contentOriginPreview"]);

const CASES: Record<string, Entry> = {
  health: { roles: "any", run: async () => (await fetch(`${s.base}/healthz`)).status },
  getMe: { roles: "any", run: (_f, req) => status(req("GET", "/api/v1/me")) },
  listWorkbenches: { roles: "any", run: (_f, req) => status(req("GET", "/api/v1/workbenches")) },
  createWorkbench: { roles: "any", run: (_f, req) => status(req("POST", "/api/v1/workbenches", { body: { name: unique("mx") } })) },
  deleteWorkbench: { roles: "ADD", run: (f, req) => status(req("DELETE", `/api/v1/workbenches/${f.wb}`)) },
  getWorkbench: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}`)) },
  updateWorkbench: { roles: "ADD", run: (f, req) => status(req("PATCH", `/api/v1/workbenches/${f.wb}`, { body: { name: unique("renamed") } })) },

  listMembers: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/members`)) },
  addMember: {
    roles: "ADD",
    run: async (f, req) => {
      const id = json(await call(s.base, "GET", "/api/v1/me", { as: unique("mx-new") })).id as string;
      return status(req("POST", `/api/v1/workbenches/${f.wb}/members`, { body: { user_id: id, role: "editor" } }));
    },
  },
  changeMemberRole: { roles: "ADD", run: async (f, req) => status(req("PATCH", `/api/v1/workbenches/${f.wb}/members/${await f.target()}`, { body: { role: "editor" } })) },
  removeMember: { roles: "ADD", run: async (f, req) => status(req("DELETE", `/api/v1/workbenches/${f.wb}/members/${await f.target()}`)) },

  // Ticket 25 (PR-1.4 "create and revoke grants": owner only; PR-9.5). Every member can list the workbench's grants.
  listGrants: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/resource-grants?owner_workbench_id=${f.wb}`)) },
  createGrant: {
    roles: "ADD",
    run: async (f, req) => {
      const grantee = json(await call(s.base, "GET", "/api/v1/me", { as: unique("mx-grantee") })).id as string;
      return status(req("POST", "/api/v1/resource-grants", { body: { resource_type: "file", resource_id: (await f.file()).file_id, grantee_type: "user", grantee_id: grantee, permission: "read" } }));
    },
  },
  revokeGrant: { roles: "ADD", run: async (f, req) => status(req("DELETE", `/api/v1/resource-grants/${await f.grant()}`)) },

  listCatalogModels: { roles: "any", run: (_f, req) => status(req("GET", "/api/v1/catalog/models")) },
  registerCatalogModel: { roles: "admin", run: (_f, req) => status(req("POST", "/api/v1/catalog/models", { body: catalogModel() })) },
  updateCatalogModelStatus: { roles: "admin", run: async (_f, req) => status(req("PATCH", `/api/v1/catalog/models/${await ensureDevelopmentModel(pool)}`, { body: { status: "approved" } })) },
  listCatalogTools: { roles: "any", run: (_f, req) => status(req("GET", "/api/v1/catalog/tools")) },
  listCatalogSkills: { roles: "any", run: (_f, req) => status(req("GET", "/api/v1/catalog/skills")) },
  registerSkill: {
    roles: "admin",
    run: async (_f, req) => {
      const boundary = "----mxboundary";
      const body = `--${boundary}\r\nContent-Disposition: form-data; name="bundle"; filename="s.tar.gz"\r\nContent-Type: application/gzip\r\n\r\nnot-an-archive\r\n--${boundary}--\r\n`;
      return status(req("POST", "/api/v1/catalog/skills", { body: undefined, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "x-raw-body": body } }));
    },
  },

  listLibraryItems: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/library/items`)) },
  createWorkbenchLibraryItem: { roles: "AAD", run: (f, req) => status(req("POST", `/api/v1/workbenches/${f.wb}/library/items`, { body: skill() })) },
  registerLibraryItem: { roles: "admin", run: (_f, req) => status(req("POST", "/api/v1/library/items", { body: skill() })) },
  listLibraryItemVersions: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/library/items/${await f.libraryItem()}/versions`)) },
  createLibraryItemVersion: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/library/items/${await f.libraryItem()}/versions`, { body: { ...skill(), version: "1.1.0" } })) },
  getLibraryItemVersion: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/library/items/${await f.libraryItem()}/versions/1.0.0`)) },
  forkLibraryItem: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/workbenches/${f.wb}/library/items/${await f.libraryItem()}/fork`, { body: { version: "1.0.0" } })) },
  withdrawLibraryItemVersion: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/library/items/${await f.libraryItem()}/versions/1.0.0/withdraw`)) },
  applyDomainBundle: { roles: "ADD", run: async (f, req) => status(req("POST", `/api/v1/workbenches/${f.wb}/library/items/${await f.bundle()}/apply`, { body: { version: "1.0.0" } })) },
  getBundleUpdates: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/agent-config/bundle-updates`)) },

  getCurrentAgentConfig: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/agent-config`)) },
  saveAgentConfig: {
    roles: "ADD",
    run: async (f, req) => {
      const { etag } = await f.config();
      const body = { model: { catalog_entry_id: await ensureDevelopmentModel(pool) }, parameters: {}, tools: [], skills: [] };
      return status(req("PUT", `/api/v1/workbenches/${f.wb}/agent-config`, { body, headers: { "if-match": etag } }));
    },
  },
  listAgentConfigVersions: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/agent-config/versions`)) },
  getAgentConfigVersion: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/agent-config-versions/${(await f.config()).id}`)) },

  listFolderContents: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/files`)) },
  uploadFile: {
    roles: "AAD",
    run: async (f, req) => {
      const form = new FormData();
      form.set("path", "/up/x.txt");
      form.set("file", new Blob(["x"]), "x.txt");
      return status(req("POST", `/api/v1/workbenches/${f.wb}/files`, { body: form }));
    },
  },
  listSharedWithWorkbench: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/shared`)) },
  searchFiles: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/search?q=a`)) },
  createFolder: { roles: "AAD", run: (f, req) => status(req("POST", "/api/v1/folders", { body: { workbench_id: f.wb, name: unique("dir") } })) },
  updateFolder: { roles: "AAD", run: async (f, req) => status(req("PATCH", `/api/v1/folders/${await f.folder()}`, { body: { name: unique("dir") } })) },
  deleteFolder: { roles: "AAD", run: async (f, req) => status(req("DELETE", `/api/v1/folders/${await f.folder()}`)) },
  getFile: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/files/${(await f.file()).file_id}`)) },
  renameOrMoveFile: { roles: "AAD", run: async (f, req) => status(req("PATCH", `/api/v1/files/${(await f.file()).file_id}`, { body: { name: "renamed.txt" } })) },
  deleteFile: { roles: "AAD", run: async (f, req) => status(req("DELETE", `/api/v1/files/${(await f.file()).file_id}`)) },
  listTrash: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/trash`)) },
  restoreDeletedFile: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/files/${await f.trashedFile()}/restore`, { body: {} })) },
  restoreDeletedFolder: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/folders/${await f.trashedFolder()}/restore`, { body: {} })) },
  downloadLatestContent: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/files/${(await f.file()).file_id}/content`)) },
  saveContent: { roles: "AAD", run: async (f, req) => status(req("PUT", `/api/v1/files/${(await f.file()).file_id}/content`, { body: "new", headers: { "if-match": "1", "content-type": "application/octet-stream" } })) },
  copyFile: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/files/${(await f.file()).file_id}/copy`, { body: { destination_workbench_id: f.wb, path: "/copies/a.txt" } })) },
  listVersions: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/files/${(await f.file()).file_id}/versions`)) },
  downloadVersionContent: { roles: "AAA", run: async (f, req) => { const v = await f.file(); return status(req("GET", `/api/v1/files/${v.file_id}/versions/${v.id}/content`)); } },
  restoreVersion: { roles: "AAD", run: async (f, req) => { const v = await f.file(); return status(req("POST", `/api/v1/files/${v.file_id}/versions/${v.id}/restore`)); } },
  createPreviewToken: { roles: "AAA", run: async (f, req) => { const v = await f.png(); return status(req("POST", `/api/v1/files/${v.file_id}/versions/${v.id}/preview-token`)); } },
  createDownloadLink: { roles: "AAA", run: async (f, req) => { const v = await f.file(); return status(req("POST", `/api/v1/files/${v.file_id}/versions/${v.id}/download-link`)); } },
  // Token routes: the actor's own token, re-authorised at use (no session; no audit actor).
  redeemDownload: {
    roles: "AAA",
    run: async (f) => {
      const v = await f.file();
      const link = await call(s.base, "POST", `/api/v1/files/${v.file_id}/versions/${v.id}/download-link`, { as: f.as });
      return (await fetch(s.base + json(link).url)).status;
    },
  },
  contentOriginPreview: {
    roles: "AAA",
    run: async (f) => {
      const v = await f.png();
      const token = await call(s.base, "POST", `/api/v1/files/${v.file_id}/versions/${v.id}/preview-token`, { as: f.as });
      return (await fetch(contentBase + new URL(json(token).url).pathname)).status;
    },
  },

  listMySessions: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/sessions`)) },
  createSession: { roles: "AAD", run: (f, req) => status(req("POST", "/api/v1/sessions", { body: { workbench_id: f.wb } })) },
  getSession: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/sessions/${await f.session()}`)) },
  renameSession: { roles: "AAD", run: async (f, req) => status(req("PATCH", `/api/v1/sessions/${await f.session()}`, { body: { title: "Renamed" } })) },
  deleteSession: { roles: "AAD", run: async (f, req) => status(req("DELETE", `/api/v1/sessions/${await f.session()}`)) },
  getTranscript: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/sessions/${await f.session()}/transcript`)) },
  sendMessage: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/sessions/${await f.session()}/messages`, { body: { text: "hi" } })) },
  getAgentRun: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/agent-runs/${(await f.run()).id}`)) },
  streamAgentRunEvents: { roles: "AAA", run: async (f, req) => sse(req, `/api/v1/agent-runs/${(await f.run()).id}/events`) },
  cancelAgentRun: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/agent-runs/${(await f.run()).id}/cancel`)) },

  listJobs: { roles: "AAA", run: (f, req) => status(req("GET", `/api/v1/workbenches/${f.wb}/jobs`)) },
  getJob: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/jobs/${(await f.simulation()).jobId}`)) },
  cancelJob: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/jobs/${(await f.simulation()).jobId}/cancel`)) },
  submitSimulation: { roles: "AAD", run: async (f, req) => status(req("POST", "/api/v1/simulations", { body: { workbench_id: f.wb, inputs: [{ version_id: (await f.file()).id, name: "layout" }], parameters: {} } })) },
  getSimulation: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/simulations/${(await f.simulation()).id}`)) },
  // Readable, but the simulation hasn't succeeded: 409 comes after the access check.
  getSimulationResults: { roles: "AAA", ok: [409], run: async (f, req) => status(req("GET", `/api/v1/simulations/${(await f.simulation()).id}/results`)) },
  cancelSimulation: { roles: "AAD", run: async (f, req) => status(req("POST", `/api/v1/simulations/${(await f.simulation()).id}/cancel`)) },

  getPythonExecution: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/python-executions/${await f.pythonExecution()}`)) },
  getFileVersionLineage: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/lineage/files/${(await f.file()).id}`)) },
  getSimulationLineage: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/lineage/simulations/${(await f.simulation()).id}`)) },
  getAgentRunLineage: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/lineage/agent-runs/${(await f.run()).id}`)) },
  getPythonExecutionLineage: { roles: "AAA", run: async (f, req) => status(req("GET", `/api/v1/lineage/python-executions/${await f.pythonExecution()}`)) },
  streamWorkbenchEvents: { roles: "AAA", run: async (f, req) => sse(req, `/api/v1/workbenches/${f.wb}/events`) },
};

/** AR-13.4's audited actions among the built operations (run_python is a tool: AUDITED_TOOLS; sign-in: SSO). */
const AUDITED_OPERATIONS = [
  "addMember", "changeMemberRole", "removeMember", // member and role changes
  "saveAgentConfig", // configuration snapshots
  "registerCatalogModel", "updateCatalogModelStatus", "registerSkill", // catalogue changes
  "createWorkbenchLibraryItem", "registerLibraryItem", "createLibraryItemVersion", "forkLibraryItem", "withdrawLibraryItemVersion",
  "deleteWorkbench", "deleteFolder", "deleteFile", "deleteSession", "restoreVersion", // delete and restore
  "restoreDeletedFile", "restoreDeletedFolder", // restore from the Trash (HC-06)
  "submitSimulation", // run_simulation through the API (the tool: AUDITED_TOOLS)
  "createPreviewToken", "createDownloadLink", // token creation
  "createGrant", "revokeGrant", // grants (ticket 25)
];

const auditedOperation = (op: Operation) => AUDITED_ROUTES[`${op.method} ${fastifyPath(op.path)}`];
const eventsFor = async (requestId: string) =>
  (await pool.query<{ action: string; outcome: string; actor_user_id: string; actor_kind: string; workbench_id: string | null; resource_type: string | null; resource_id: string | null; details: Record<string, unknown> }>(
    "SELECT action, outcome, actor_user_id, actor_kind, workbench_id, resource_type, resource_id, details FROM audit_events WHERE request_id = $1", [requestId])).rows;

function requester(f: Pick<Fixture, "as">, requestId: string): Req {
  const send = async (method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "x-dev-user": f.as, "x-request-id": requestId, ...opts.headers };
    let body: string | FormData | undefined;
    if (headers["x-raw-body"] !== undefined) { body = headers["x-raw-body"]; delete headers["x-raw-body"]; }
    else if (opts.body instanceof FormData) body = opts.body;
    else if (typeof opts.body === "string") body = opts.body;
    else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers["content-type"] ??= "application/json"; }
    const res = await fetch(s.base + path, { method, headers, body });
    const text = await res.text();
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
    req.last = { status: res.status, json: parsed };
    return { status: res.status, json: parsed, headers: res.headers };
  };
  const req: Req = Object.assign(send, { as: f.as, last: undefined as Req["last"] });
  return req;
}

describe("role matrix: every API operation (PR-1.4, AC-01)", () => {
  it("has an entry for exactly the contract's operations, and only unbuilt ones lack a route", async () => {
    expect(Object.keys(CASES).sort()).toEqual(OPERATIONS.map((o) => o.id).sort());
    for (const op of OPERATIONS) {
      const app = op.path.startsWith("/p/") ? content : s.app;
      const built = app.hasRoute({ method: op.method as "GET", url: fastifyPath(op.path) });
      expect(built, `${op.id} (${op.method} ${op.path}) route ${built ? "exists but is marked notBuilt" : "is missing"}`).toBe(!("notBuilt" in CASES[op.id]!));
    }
    expect(Object.values(AUDITED_ROUTES).map((r) => r.operation).sort()).toEqual([...AUDITED_OPERATIONS].sort());
    expect(Object.keys(AUDITED_TOOLS)).toEqual(["run_simulation", "run_python"]);
    // Every audited route is a contract operation with a matrix case.
    for (const [key, route] of Object.entries(AUDITED_ROUTES)) {
      const op = OPERATIONS.find((o) => o.id === route.operation);
      expect(op && `${op.method} ${fastifyPath(op.path)}`, route.operation).toBe(key);
    }
  });

  for (const op of OPERATIONS) {
    const entry = CASES[op.id];
    if (!entry || "notBuilt" in entry) continue;
    for (const [i, role] of ROLES.entries()) {
      const allowed = entry.roles === "any" || (entry.roles !== "admin" && entry.roles[i] === "A");
      it(`${op.id} as ${role}: ${allowed ? "allowed" : "denied"}`, async () => {
        const f = await Fixture.create(role);
        const requestId = unique(`mx-${op.id}`);
        const got = await entry.run(f, requester(f, requestId));
        const audited = auditedOperation(op);
        const events = await eventsFor(requestId);
        if (allowed) {
          expect(entry.ok ?? [200, 201, 202, 204], `${op.id} as ${role}`).toContain(got);
          if (audited) {
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({ action: audited.action, outcome: "success", actor_user_id: f.userId, actor_kind: "user" });
          } else {
            expect(events, `${op.id} as ${role} records no audit event`).toEqual([]);
          }
        } else {
          expect(got, `${op.id} as ${role}`).toBe(403);
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({ action: audited?.action ?? "authorization.denied", outcome: "denied", actor_user_id: f.userId, actor_kind: "user", details: expect.objectContaining({ code: "forbidden" }) });
          if (entry.roles !== "admin") expect(events[0]!.workbench_id).toBe(f.wb);
        }
      });
    }
  }

  // AC-01 (ticket 29): a non-member gets not_found on every workbench-scoped operation, in the plain error envelope with
  // nothing about the resource. The fixture makes the owner's resources as usual; only the request under test comes
  // from a user outside the workbench. TOKEN_REDEMPTION cases are the only ones left out.
  it("every workbench-scoped operation is in the non-member pass except the token redemptions", () => {
    const left = Object.entries(CASES).filter(([, e]) => !("notBuilt" in e) && e.roles !== "any" && e.roles !== "admin").map(([id]) => id);
    expect(left.filter((id) => TOKEN_REDEMPTION.has(id)).sort()).toEqual([...TOKEN_REDEMPTION].sort());
  });
  for (const op of OPERATIONS) {
    const entry = CASES[op.id];
    if (!entry || "notBuilt" in entry || entry.roles === "any" || entry.roles === "admin" || TOKEN_REDEMPTION.has(op.id)) continue;
    it(`${op.id} as a non-member: not_found`, async () => {
      const f = await Fixture.create("owner");
      const requestId = unique(`mx-nm-${op.id}`);
      const req = requester({ as: unique("mx-nonmember") }, requestId);
      const got = await entry.run(f, req);
      expect(got, `${op.id} as a non-member`).toBe(404);
      const body = req.last?.json as Record<string, unknown> | undefined;
      expect(req.last?.status, `${op.id}: the 404 came from the request under test`).toBe(404);
      expect(Object.keys(body ?? {}).sort(), op.id).toEqual(["code", "message", "request_id"]);
      expect(body, op.id).toMatchObject({ code: "not_found", request_id: requestId });
      const text = JSON.stringify(body);
      for (const secret of [f.wb, f.ownerId, f.owner]) expect(text, `${op.id} names a private value`).not.toContain(secret);
    });
  }

  it("a non-member gets not_found, recorded as a denial", async () => {
    const f = await Fixture.create("owner");
    const outsider = unique("mx-outsider");
    const requestId = unique("mx-outsider-req");
    const res = await call(s.base, "GET", `/api/v1/workbenches/${f.wb}/members`, { as: outsider, headers: { "x-request-id": requestId } });
    expect(res.status).toBe(404);
    expect(await eventsFor(requestId)).toMatchObject([{ action: "authorization.denied", outcome: "denied", workbench_id: f.wb, details: { code: "not_found", denied_action: "workbench.read" } }]);
  });
});

// ---------------------------------------------------------------- tools

/** Arguments that succeed for an allowed caller (`errorCode`: the expected non-access error, if any). */
const TOOL_CASES: Record<string, { args: (f: Fixture) => Promise<Record<string, unknown>>; errorCode?: string; settle?: (runId: string) => Promise<void> }> = {
  list_files: { args: async () => ({}) },
  read_file: { args: async (f) => ({ file_id: (await f.file()).file_id }) },
  write_file: { args: async () => ({ path: "/agent/out.txt", content: "x" }) },
  search_files: { args: async () => ({ query: "a" }) },
  run_simulation: { args: async (f) => ({ inputs: [{ version_id: (await f.file()).id, name: "layout" }], parameters: {} }) },
  get_simulation_status: { args: async (f) => ({ simulation_id: (await f.simulation()).id }) },
  get_simulation_results: { args: async (f) => ({ simulation_id: (await f.simulation()).id }), errorCode: "validation_failed" },
  mock_lookup: { args: async () => ({ query: "q" }) },
  // No job-worker here: the job is ended as the job-worker would after a non-zero exit (a result, not an error).
  run_python: {
    args: async () => ({ code: "raise SystemExit(1)" }),
    settle: async (runId) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const job = (await pool.query<{ id: string }>("SELECT id FROM jobs WHERE agent_run_id = $1 AND type = 'python_execution'", [runId])).rows[0];
        if (job) { await finishPythonJob(pool, job.id, "failed", { failureCode: "nonzero_exit", exitCode: 1 }); return; }
        if (Date.now() > deadline) throw new Error("no python job");
        await new Promise((r) => setTimeout(r, 50));
      }
    },
  },
};

/** The actor's run, admitted (running), with the tool resolved as the agent-worker would. */
async function runTool(f: Fixture, toolId: string, args: Record<string, unknown>) {
  const run = await f.run();
  await pool.query("UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued'", [run.id]);
  const tool = await resolveTool(pool, { tool_id: toolId, version: "1.0.0" }, { userId: f.userId, workbenchId: f.wb, runId: run.id });
  const toolCallId = unique("call");
  await pool.query("INSERT INTO tool_executions (id, agent_run_id, tool_call_id, tool_id, tool_version, turn_index, input, status) VALUES (gen_random_uuid(), $1, $2, $3, '1.0.0', 0, '{}'::jsonb, 'started')", [run.id, toolCallId, toolId]);
  return { run, toolCallId, outcome: tool.execute(args, { toolCallId, signal: undefined }) };
}
const toolEvents = async (runId: string, toolCallId: string) =>
  (await pool.query("SELECT action, outcome, actor_kind, actor_user_id, workbench_id, resource_type, resource_id, request_id, details FROM audit_events WHERE details->>'agent_run_id' = $1 AND details->>'tool_call_id' = $2", [runId, toolCallId])).rows;

describe("role matrix: every registered tool (ADR-007)", () => {
  it("has an entry for every builtin handler, and the dispatchers are the closed set", () => {
    expect(Object.keys(TOOL_CASES).sort()).toEqual([...BUILTIN_HANDLER_IDS].sort());
    // The 8 builtin handlers (plus the development mock_lookup, in TOOL_CASES too) and the preset and script dispatchers
    // (I-1). Script tools are checked per call like run_python (`file.write`): script-tools.test.ts.
    expect([...TOOL_DISPATCHERS].sort()).toEqual(["builtin", "preset", "script"]);
  });

  for (const toolId of BUILTIN_HANDLER_IDS) {
    for (const role of ROLES) {
      const allowed = role !== "viewer";
      // The viewer's run was admitted while they were an editor, then they were demoted: the next call is refused.
      it(`${toolId} in a run started by ${role === "viewer" ? "an editor since demoted to viewer" : `an ${role}`}: ${allowed ? "allowed" : "denied"}`, async () => {
        const f = await Fixture.create(role);
        const c = TOOL_CASES[toolId]!;
        const { run, toolCallId, outcome } = await runTool(f, toolId, await c.args(f));
        const audited = AUDITED_TOOLS[toolId];
        if (allowed) {
          if (c.settle) await c.settle(run.id);
          const result = await outcome;
          if (c.errorCode) expect(result.details?.code).toBe(c.errorCode);
          else expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
        } else {
          await expect(outcome).rejects.toMatchObject({ status: 403, code: "forbidden" });
        }
        const events = await toolEvents(run.id, toolCallId);
        if (allowed && !audited) expect(events).toEqual([]);
        else {
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({
            action: audited ?? "authorization.denied", outcome: allowed ? "success" : "denied", actor_kind: "agent_run", actor_user_id: f.userId,
            workbench_id: f.wb, request_id: run.requestId, details: expect.objectContaining({ tool_id: toolId }),
          });
          if (audited && allowed) {
            const python = toolId === "run_python";
            expect(events[0]).toMatchObject({ resource_type: python ? "python_execution" : "simulation", resource_id: expect.any(String) });
            // The tool's job carries the run's request ID, so the job-worker's later records do too.
            const jobOf = python ? "SELECT j.request_id FROM jobs j JOIN sandbox_executions r ON r.job_id = j.id WHERE r.id = $1" : "SELECT j.request_id FROM jobs j JOIN simulation_runs r ON r.job_id = j.id WHERE r.id = $1";
            expect((await pool.query(jobOf, [events[0]!.resource_id])).rows[0]).toEqual({ request_id: run.requestId });
          }
        }
      });
    }
  }

  for (const role of ROLES) {
    it(`a preset tool in a run started by ${role === "viewer" ? "an editor since demoted to viewer" : `an ${role}`} is held to its base tool's permission, before its arguments are validated`, async () => {
      const f = await Fixture.create(role);
      const preset = {
        kind: "tool", tool_kind: "preset", name: `mx_write_${Math.random().toString(36).slice(2, 8)}`, description: "Fixed write", version: "1.0.0",
        base_tool: { tool_id: "write_file", version: "1.0.0" }, fixed_arguments: { path: "/agent/preset.txt" },
        input_schema: { type: "object", properties: { content: { type: "string", maxLength: 100 } }, required: ["content"], additionalProperties: false },
      };
      const created = await call(s.base, "POST", `/api/v1/workbenches/${f.wb}/library/items`, { as: f.owner, body: preset });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      const run = await f.run();
      await pool.query("UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = $1", [run.id]);
      const tool = await resolveTool(pool, { tool_id: json(created).item_id, version: "1.0.0" }, { userId: f.userId, workbenchId: f.wb, runId: run.id });
      const valid = unique("call");
      const invalid = unique("call");
      if (role === "viewer") {
        await expect(tool.execute({ content: "no" }, { toolCallId: valid, signal: undefined })).rejects.toMatchObject({ status: 403 });
        // Invalid arguments are refused as a denial too: access is checked first.
        await expect(tool.execute({ wrong: 1 }, { toolCallId: invalid, signal: undefined })).rejects.toMatchObject({ status: 403 });
        for (const id of [valid, invalid]) expect(await toolEvents(run.id, id)).toMatchObject([{ action: "authorization.denied", outcome: "denied", details: { tool_id: "write_file", code: "forbidden" } }]);
      } else {
        expect((await tool.execute({ content: "ok" }, { toolCallId: valid, signal: undefined })).isError ?? false).toBe(false);
        expect(await tool.execute({ wrong: 1 }, { toolCallId: invalid, signal: undefined })).toMatchObject({ isError: true, details: { code: "validation_failed" } });
        expect(await toolEvents(run.id, valid)).toEqual([]);
      }
    });
  }
});

// ---------------------------------------------------------------- role changes, last owner, audit log

describe("membership (PR-1.5) and role changes after admission", () => {
  const members = (f: Fixture, as = f.owner) => call(s.base, "GET", `/api/v1/workbenches/${f.wb}/members`, { as });

  it("a tool in a run is held to its user's current role: demoted, promoted, removed", async () => {
    const f = await Fixture.create("editor");
    const run = await f.run();
    await pool.query("UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = $1", [run.id]);
    const tool = await resolveTool(pool, { tool_id: "write_file", version: "1.0.0" }, { userId: f.userId, workbenchId: f.wb, runId: run.id });
    const write = () => tool.execute({ path: "/agent/x.txt", content: "x" }, { toolCallId: unique("call"), signal: undefined });
    expect((await write()).isError ?? false).toBe(false);
    const change = (role: Role) => call(s.base, "PATCH", `/api/v1/workbenches/${f.wb}/members/${f.userId}`, { as: f.owner, body: { role } });
    expect((await change("viewer")).status).toBe(200);
    await expect(write()).rejects.toMatchObject({ status: 403 });
    expect((await change("editor")).status).toBe(200);
    expect((await write()).isError ?? false).toBe(false);
    expect((await call(s.base, "DELETE", `/api/v1/workbenches/${f.wb}/members/${f.userId}`, { as: f.owner })).status).toBe(204);
    await expect(write()).rejects.toMatchObject({ status: 404 });
  });

  it("a tool in a run whose user is disabled after admission is refused and audited", async () => {
    const f = await Fixture.create("editor");
    const run = await f.run();
    await pool.query("UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = $1", [run.id]);
    const tool = await resolveTool(pool, { tool_id: "write_file", version: "1.0.0" }, { userId: f.userId, workbenchId: f.wb, runId: run.id });
    await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [f.userId]);
    const toolCallId = unique("call");
    await expect(tool.execute({ path: "/agent/x.txt", content: "x" }, { toolCallId, signal: undefined })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(await toolEvents(run.id, toolCallId)).toMatchObject([{ action: "authorization.denied", outcome: "denied", actor_user_id: f.userId, request_id: run.requestId, details: { code: "forbidden", tool_id: "write_file" } }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM files WHERE workbench_id = $1 AND name = 'x.txt'", [f.wb])).rows[0].n).toBe(0);
  });

  it("the last owner can't be demoted or removed; another owner makes it possible", async () => {
    const f = await Fixture.create("owner");
    const self = `/api/v1/workbenches/${f.wb}/members/${f.ownerId}`;
    const requestId = unique("mx-last");
    const demote = await call(s.base, "PATCH", self, { as: f.owner, body: { role: "editor" }, headers: { "x-request-id": requestId } });
    expect(demote.status).toBe(409);
    expect(demote.json.code).toBe("last_owner");
    expect(await eventsFor(requestId)).toMatchObject([{ action: "member.role_change", outcome: "failed", details: { code: "last_owner", role: "editor", operation: "changeMemberRole" } }]);
    const remove = await call(s.base, "DELETE", self, { as: f.owner });
    expect(remove.status).toBe(409);
    expect(remove.json.code).toBe("last_owner");
    expect(json(await members(f))).toEqual([expect.objectContaining({ user_id: f.ownerId, role: "owner" })]);

    const second = unique("mx-second");
    const secondId = json(await call(s.base, "GET", "/api/v1/me", { as: second })).id as string;
    const added = await call(s.base, "POST", `/api/v1/workbenches/${f.wb}/members`, { as: f.owner, body: { user_id: secondId, role: "owner" } });
    expect(added.status).toBe(201);
    expect(added.json).toMatchObject({ user_id: secondId, role: "owner" });
    expect((await call(s.base, "POST", `/api/v1/workbenches/${f.wb}/members`, { as: f.owner, body: { user_id: secondId, role: "viewer" } })).json.code).toBe("conflict");
    expect((await call(s.base, "PATCH", self, { as: f.owner, body: { role: "editor" } })).status).toBe(200);
    // The second owner is now the last one; the demoted first owner can't manage members any more.
    expect((await call(s.base, "PATCH", `/api/v1/workbenches/${f.wb}/members/${secondId}`, { as: second, body: { role: "viewer" } })).json.code).toBe("last_owner");
    expect((await call(s.base, "DELETE", `/api/v1/workbenches/${f.wb}/members/${secondId}`, { as: f.owner })).status).toBe(403);
  });

  it("only owners with an active account count as the last owner", async () => {
    const f = await Fixture.create("owner");
    const other = unique("mx-disabled-owner");
    const otherId = json(await call(s.base, "GET", "/api/v1/me", { as: other })).id as string;
    await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $3)", [f.wb, otherId, f.ownerId]);
    await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [otherId]);
    const self = `/api/v1/workbenches/${f.wb}/members/${f.ownerId}`;
    expect((await call(s.base, "PATCH", self, { as: f.owner, body: { role: "editor" } })).json.code).toBe("last_owner");
    expect((await call(s.base, "DELETE", self, { as: f.owner })).json.code).toBe("last_owner");
    // Demoting the disabled owner leaves the active one, so it's allowed.
    expect((await call(s.base, "PATCH", `/api/v1/workbenches/${f.wb}/members/${otherId}`, { as: f.owner, body: { role: "viewer" } })).status).toBe(200);
  });

  it("two owners demoting each other at once leave one owner", async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const f = await Fixture.create("owner");
      const other = unique("mx-co");
      const otherId = json(await call(s.base, "GET", "/api/v1/me", { as: other })).id as string;
      await pool.query("INSERT INTO workbench_members (workbench_id, user_id, role, added_by) VALUES ($1, $2, 'owner', $3)", [f.wb, otherId, f.ownerId]);
      const results = await Promise.all([
        call(s.base, "PATCH", `/api/v1/workbenches/${f.wb}/members/${otherId}`, { as: f.owner, body: { role: "viewer" } }),
        call(s.base, "DELETE", `/api/v1/workbenches/${f.wb}/members/${f.ownerId}`, { as: other }),
      ]);
      const owners = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM workbench_members WHERE workbench_id = $1 AND role = 'owner'", [f.wb])).rows[0]!.n;
      expect(owners).toBe(1);
      expect(results.map((r) => r.status).sort()).toEqual(results[0]!.status === 200 ? [200, 403] : [204, 404]);
    }
  });

  it("validates member requests", async () => {
    const f = await Fixture.create("owner");
    const base = `/api/v1/workbenches/${f.wb}/members`;
    expect((await call(s.base, "POST", base, { as: f.owner, body: { user_id: "01900000-0000-7000-8000-00000000ffff", role: "editor" } })).status).toBe(422);
    expect((await call(s.base, "POST", base, { as: f.owner, body: { user_id: f.ownerId, role: "admin" } })).status).toBe(422);
    expect((await call(s.base, "PATCH", `${base}/${f.ownerId}`, { as: f.owner, body: { role: "owner", extra: 1 } })).status).toBe(422);
    expect((await call(s.base, "PATCH", `${base}/01900000-0000-7000-8000-00000000ffff`, { as: f.owner, body: { role: "viewer" } })).status).toBe(404);
  });
});

describe("audit events (AR-13.4)", () => {
  it("record the request ID, actor, workbench, resource and outcome of a member change", async () => {
    const f = await Fixture.create("owner");
    const target = await f.target();
    const requestId = unique("mx-audit");
    expect((await call(s.base, "PATCH", `/api/v1/workbenches/${f.wb}/members/${target}`, { as: f.owner, body: { role: "editor" }, headers: { "x-request-id": requestId } })).status).toBe(200);
    expect(await eventsFor(requestId)).toEqual([{
      action: "member.role_change", outcome: "success", actor_user_id: f.ownerId, actor_kind: "user", workbench_id: f.wb, resource_type: "member", resource_id: target,
      details: { operation: "changeMemberRole", role: "editor", previous_role: "viewer" },
    }]);
  });

  it("are append-only in the database", async () => {
    const f = await Fixture.create("owner");
    const requestId = unique("mx-append");
    await call(s.base, "DELETE", `/api/v1/workbenches/${f.wb}/members/${await f.target()}`, { as: f.owner, headers: { "x-request-id": requestId } });
    expect(await eventsFor(requestId)).toHaveLength(1);
    await expect(pool.query("UPDATE audit_events SET outcome = 'failed' WHERE request_id = $1", [requestId])).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM audit_events WHERE request_id = $1", [requestId])).rejects.toThrow(/append-only/);
    await expect(pool.query("TRUNCATE audit_events")).rejects.toThrow(/append-only/);
    expect(await eventsFor(requestId)).toHaveLength(1);
  });

  it("record a run_simulation tool call that fails validation as failed", async () => {
    const f = await Fixture.create("editor");
    const { run, toolCallId, outcome } = await runTool(f, "run_simulation", { inputs: [{ version_id: (await f.file()).id, name: "unknown" }], parameters: {} });
    expect((await outcome).isError).toBe(true);
    expect(await toolEvents(run.id, toolCallId)).toMatchObject([{ action: "simulation.submit", outcome: "failed", request_id: run.requestId, details: { code: "validation_failed" } }]);
  });

  it("a member change and its event commit together: if the event can't be written, the change rolls back", async () => {
    const f = await Fixture.create("owner");
    const target = await f.target();
    // A pool whose transactions fail on the audit insert.
    const failing = new Proxy(pool, {
      get(p, key) {
        const value = Reflect.get(p, key, p) as unknown;
        if (key !== "connect") return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(p) : value;
        return async () => {
          const client = await p.connect();
          return new Proxy(client, {
            get(c, k) {
              const value = Reflect.get(c, k, c) as unknown;
              if (k !== "query") return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(c) : value;
              return (sql: unknown, ...rest: unknown[]) => (typeof sql === "string" && sql.includes("INSERT INTO audit_events") ? Promise.reject(new Error("audit store down")) : c.query(sql as string, ...(rest as [])));
            },
          });
        };
      },
    });
    await expect(new Members(failing).changeRole(f.ownerId, f.wb, target, "editor", { requestId: unique("mx-atomic") })).rejects.toThrow(/audit store down/);
    expect((await pool.query("SELECT role FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [f.wb, target])).rows[0].role).toBe("viewer");
  });

  it("store only ID-shaped request values", async () => {
    const f = await Fixture.create("owner");
    const added = unique("mx-raw");
    expect((await call(s.base, "POST", `/api/v1/workbenches/${f.wb}/members`, { as: f.owner, body: { user_id: "<b>not-an-id</b>", role: "viewer" }, headers: { "x-request-id": added } })).status).toBe(422);
    expect(await eventsFor(added)).toMatchObject([{ action: "member.add", outcome: "failed", resource_id: null, details: { code: "validation_failed" } }]);
    const deleted = unique("mx-raw");
    expect((await call(s.base, "DELETE", "/api/v1/files/not-a-file-id", { as: f.owner, headers: { "x-request-id": deleted } })).status).toBe(404);
    expect(await eventsFor(deleted)).toMatchObject([{ action: "file.delete", outcome: "failed", resource_id: null, workbench_id: null }]);
  });

  it("a fork records the new item as its resource and the source in details", async () => {
    const f = await Fixture.create("owner");
    const source = await f.libraryItem();
    const requestId = unique("mx-fork");
    const fork = await call(s.base, "POST", `/api/v1/workbenches/${f.wb}/library/items/${source}/fork`, { as: f.owner, body: { version: "1.0.0" }, headers: { "x-request-id": requestId } });
    expect(fork.status).toBe(201);
    expect(await eventsFor(requestId)).toMatchObject([{ action: "library.item_fork", outcome: "success", resource_id: fork.json.item_id, workbench_id: f.wb, details: { source_item_id: source } }]);
    expect(fork.json.item_id).not.toBe(source);
  });

  it("a token whose owner was disabled is not found (never 403) on /downloads and /p, and the refusal is recorded", async () => {
    const f = await Fixture.create("editor");
    const file = await f.file();
    const png = await f.png();
    const link = json(await call(s.base, "POST", `/api/v1/files/${file.file_id}/versions/${file.id}/download-link`, { as: f.as })).url as string;
    const preview = json(await call(s.base, "POST", `/api/v1/files/${png.file_id}/versions/${png.id}/preview-token`, { as: f.as })).url as string;
    await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [f.userId]);
    for (const res of [await fetch(s.base + link), await fetch(contentBase + new URL(preview).pathname)]) {
      expect(res.status).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe("not_found");
      expect(await eventsFor(res.headers.get("x-request-id") ?? "missing")).toMatchObject([{ action: "authorization.denied", outcome: "denied", actor_user_id: f.userId, details: { code: "forbidden", denied_action: "workbench.read" } }]);
    }
  });

  it("record a token redemption refused because its owner lost access, for the token's owner", async () => {
    const f = await Fixture.create("viewer");
    const file = await f.file();
    const png = await f.png();
    const link = json(await call(s.base, "POST", `/api/v1/files/${file.file_id}/versions/${file.id}/download-link`, { as: f.as })).url as string;
    const preview = json(await call(s.base, "POST", `/api/v1/files/${png.file_id}/versions/${png.id}/preview-token`, { as: f.as })).url as string;
    await pool.query("DELETE FROM workbench_members WHERE workbench_id = $1 AND user_id = $2", [f.wb, f.userId]);
    for (const res of [await fetch(s.base + link), await fetch(contentBase + new URL(preview).pathname)]) {
      expect(res.status).toBe(404);
      expect(await eventsFor(res.headers.get("x-request-id") ?? "missing")).toMatchObject([{ action: "authorization.denied", outcome: "denied", actor_user_id: f.userId, workbench_id: f.wb, details: { code: "not_found", denied_action: "workbench.read" } }]);
    }
  });
});
