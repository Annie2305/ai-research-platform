import { createHash } from "node:crypto";
import { canonical, resolveContents } from "../agent-config/agent-config.ts";
import { configInvalid } from "../catalog/catalog.ts";
import type { BundleManifest } from "./bundles.ts";
import { uuidv7 } from "../ids.ts";
import { promptContentSha256, renderedBytes, renderSkill, skillContentSha256, SKILL_MAX_RENDERED_BYTES } from "@arp/agent-runtime";
import type pg from "pg";
import { ApiProblem, forbidden, notFound, validationFailed } from "../errors.ts";
import type { Principal } from "../identity/dev-auth.ts";
import { inTransaction } from "../db/pool.ts";
import { authorize } from "../workbench/authorization.ts";
import { loadLibraryCaps, type LibraryCaps } from "./caps.ts";

import { checkPresetSimulatorParameters, presetBase, type PresetDefinition } from "./presets.ts";
import { loadPythonConfig, toolTimeoutS, type PythonConfig } from "../python/config.ts";
import { sha256Text, validateScriptDefinition } from "../python/script.ts";

type Db = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;
type Kind = "skill" | "prompt" | "tool" | "bundle";
export interface ItemInput {
  kind: "skill" | "prompt" | "bundle" | "tool";
  tool_kind?: "preset" | "script";
  /** Script tools (ticket 36): the Python code and the job's wall-clock limit. */
  code_text?: string;
  timeout_s?: number;
  base_tool?: PresetDefinition["base_tool"];
  fixed_arguments?: Record<string, unknown>;
  input_schema?: Record<string, unknown>;
  name: string;
  description: string;
  version: string;
  body_md?: string;
  text_resources?: Record<string, string>;
  allowed_tools?: string[];
  prompt_kind?: "system" | "message";
  body?: string;
  variables?: string[];
  domain?: string;
  manifest?: BundleManifest;
}
interface Identity {
  item_id: string;
  kind: Kind;
  owner_workbench_id: string | null;
  forked_from: { item_id: string; version: string } | null;
}

/** Explicit version reads include withdrawn content for history; only snapshot validation decides usability. */
export class Library {
  constructor(private readonly pool: pg.Pool, private readonly caps: LibraryCaps = loadLibraryCaps(), private readonly python: PythonConfig = loadPythonConfig()) {}

  private async identity(db: Db, p: Principal, itemId: string, mutate = false): Promise<Identity> {
    const row = (await db.query<Identity>("SELECT * FROM library_items WHERE item_id = $1", [itemId])).rows[0];
    if (!row) throw notFound();
    if (row.owner_workbench_id) await authorize(db, p.id, row.owner_workbench_id, mutate ? "library.write" : "workbench.read");
    else if (mutate && !p.is_platform_admin) throw forbidden("Platform Admin only");
    // Old platform skills may have a listed-workbench visibility restriction. Do not expose their identities.
    if (row.kind === "skill" && !row.owner_workbench_id && !p.is_platform_admin) {
      const visible = await db.query(
        `SELECT 1 FROM skills s WHERE s.skill_id=$1 AND (s.visibility='all' OR EXISTS (
           SELECT 1 FROM skill_visibility v JOIN workbench_members m ON m.workbench_id=v.workbench_id
           WHERE v.skill_id=s.skill_id AND m.user_id=$2)) LIMIT 1`, [itemId, p.id],
      );
      if (!visible.rowCount) throw notFound();
    }
    return row;
  }

  private async readVersion(db: Db, identity: Identity, version: string) {
    const { kind, item_id } = identity;
    const table = kind === "skill" ? "skills" : kind === "prompt" ? "prompts" : kind === "tool" ? "tool_definitions" : "domain_bundles";
    const column = kind === "skill" ? "skill_id" : kind === "prompt" ? "prompt_id" : kind === "tool" ? "tool_id" : "bundle_id";
    const row = (await db.query(`SELECT * FROM ${table} WHERE ${column}=$1 AND version=$2`, [item_id, version])).rows[0];
    if (!row) throw notFound();
    const common = {
      item_id, kind, scope: identity.owner_workbench_id ? "workbench" : "platform",
      owner_workbench_id: identity.owner_workbench_id, forked_from: identity.forked_from,
      version: row.version, name: row.name, description: row.description, status: row.status,
      created_at: row.created_at.toISOString(), content_sha256: row.content_sha256,
    };
    if (kind === "bundle") return { ...common, bundle_id: item_id, domain: row.domain, manifest: row.manifest, manifest_sha256: row.manifest_sha256 };
    if (kind === "skill") return { ...common, skill_id: item_id, body_md: row.body_md, text_resources: row.text_resources, allowed_tools: row.allowed_tools, rendered_bytes: row.rendered_bytes };
    if (kind === "prompt") return { ...common, prompt_id: item_id, prompt_kind: row.kind, body: row.body, variables: row.variables };
    return {
      ...common, tool_id: item_id, tool_kind: row.kind, input_schema: row.input_schema, output_schema: row.output_schema, required_permission: row.required_permission,
      ...(row.kind === "preset" ? { base_tool: { tool_id: row.base_tool_id, version: row.base_tool_version }, fixed_arguments: row.fixed_arguments } : {}),
      ...(row.kind === "script" ? { code_text: row.code_text, code_sha256: row.code_sha256, ...(row.script_timeout_s !== null ? { timeout_s: row.script_timeout_s } : {}) } : {}),
    };
  }

  async get(p: Principal, itemId: string, version: string) {
    const identity = await this.identity(this.pool, p, itemId);
    // Visibility is version-specific for old platform skills, not just identity-specific.
    await this.checkVersionVisibility(this.pool, p, identity, version);
    return this.readVersion(this.pool, identity, version);
  }

  private async checkVersionVisibility(db: Db, p: Principal, identity: Identity, version: string, workbenchId?: string) {
    if (identity.kind !== "skill" || identity.owner_workbench_id || p.is_platform_admin) return;
    const visible = await db.query(
      `SELECT 1 FROM skills s WHERE s.skill_id=$1 AND s.version=$2 AND (s.visibility='all' OR EXISTS (
        SELECT 1 FROM skill_visibility v JOIN workbench_members m ON m.workbench_id=v.workbench_id
        WHERE v.skill_id=s.skill_id AND m.user_id=$3 AND ($4::uuid IS NULL OR v.workbench_id=$4)))`,
      [identity.item_id, version, p.id, workbenchId ?? null],
    );
    if (!visible.rowCount) throw notFound();
  }

  private async versions(db: Db, p: Principal, identity: Identity, workbenchId?: string) {
    const table = identity.kind === "skill" ? "skills" : identity.kind === "prompt" ? "prompts" : identity.kind === "tool" ? "tool_definitions" : "domain_bundles";
    const column = identity.kind === "skill" ? "skill_id" : identity.kind === "prompt" ? "prompt_id" : identity.kind === "tool" ? "tool_id" : "bundle_id";
    const rows = (await db.query<{ version: string }>(`SELECT version FROM ${table} WHERE ${column}=$1 ORDER BY created_at,version`, [identity.item_id])).rows;
    const out = [];
    for (const row of rows) {
      try { await this.checkVersionVisibility(db, p, identity, row.version, workbenchId); }
      catch (e) { if (e instanceof ApiProblem && e.status === 404) continue; throw e; }
      out.push(await this.readVersion(db, identity, row.version));
    }
    return out;
  }

  async list(p: Principal, workbenchId: string) {
    await authorize(this.pool, p.id, workbenchId, "workbench.read");
    const identities = (await this.pool.query<Identity>(
      "SELECT * FROM library_items WHERE owner_workbench_id IS NULL OR owner_workbench_id=$1 ORDER BY kind,item_id", [workbenchId],
    )).rows;
    const items = [];
    for (const identity of identities) items.push(...await this.versions(this.pool, p, identity, workbenchId));
    return { items };
  }

  async listVersions(p: Principal, itemId: string) {
    const identity = await this.identity(this.pool, p, itemId);
    return { items: await this.versions(this.pool, p, identity) };
  }

  private validate(input: ItemInput) {
    const text = (value: unknown, field: string, blank = false): string => {
      if (typeof value !== "string" || (!blank && !value.trim()) || value.includes("\0") || Buffer.from(value).toString("utf8") !== value) throw validationFailed(`${field} must be valid UTF-8 text without NUL`);
      return value;
    };
    text(input.name, "name"); text(input.description, "description");
    if (!/^\d+\.\d+\.\d+$/.test(input.version)) throw validationFailed("version must be semver");
    if (input.kind === "tool" && input.tool_kind === "script") {
      if (!/^[a-z][a-z0-9_]{2,47}$/.test(input.name) || !input.input_schema || typeof input.code_text !== "string") throw validationFailed("A script tool requires a tool name, code_text and input_schema");
      validateScriptDefinition({ code_text: input.code_text, input_schema: input.input_schema, timeout_s: input.timeout_s }, this.python);
    } else if (input.kind === "tool") {
      if (input.tool_kind !== "preset" || !/^[a-z][a-z0-9_]{2,47}$/.test(input.name) || !input.base_tool || !input.fixed_arguments || !input.input_schema) throw validationFailed("A preset requires a tool name, base_tool, fixed_arguments and input_schema");
    } else if (input.kind === "bundle") {
      text(input.domain, "domain");
      if (!input.manifest || "model" in input.manifest) throw validationFailed("A bundle requires a manifest without a model");
    } else if (input.kind === "skill") {
      text(input.body_md, "body_md");
      for (const [path, value] of Object.entries(input.text_resources ?? {})) {
        if (!path || path.startsWith("/") || path.split("/").includes("..")) throw validationFailed("text_resources must use safe relative paths");
        text(path, "resource path"); text(value, `text_resources.${path}`, true);
      }
    } else {
      text(input.body, "body");
      const bytes = Buffer.byteLength(input.body!, "utf8");
      if (bytes > this.caps.promptMaxBytes) throw new ApiProblem(422, "config_invalid", "Prompt exceeds the Library cap", { used_bytes: bytes, max_bytes: this.caps.promptMaxBytes });
      const vars = input.variables ?? [];
      if (new Set(vars).size !== vars.length) throw validationFailed("variables must be unique");
      if (input.prompt_kind === "system" && vars.length) throw validationFailed("Only message prompts have variables");
      if (input.prompt_kind === "message") {
        const referenced = [...input.body!.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map((m) => m[1]!);
        if (referenced.some((v) => !vars.includes(v)) || vars.some((v) => !referenced.includes(v))) throw validationFailed("variables must match the message template placeholders");
      }
    }
  }

  private async quota(db: Db, workbenchId: string) {
    // All authors of local identities serialize on the workbench, including simultaneous forks.
    await db.query("SELECT id FROM workbenches WHERE id=$1 FOR UPDATE", [workbenchId]);
    const { rows } = await db.query<{ count: string }>("SELECT count(*) FROM library_items WHERE owner_workbench_id=$1", [workbenchId]);
    const count = Number(rows[0]!.count);
    if (count >= this.caps.itemsMax) throw new ApiProblem(422, "config_invalid", "Workbench Library item quota reached", { used_items: count, max_items: this.caps.itemsMax });
  }

  private async insertVersion(db: Db, createdBy: string | null, identity: Identity, input: ItemInput) {
    this.validate(input);
    if (input.kind !== identity.kind) throw validationFailed("A Library Item's kind cannot change");
    try {
      if (input.kind === "tool" && input.tool_kind === "script") {
        // agent-tools.md › script: edit in its own workbench (read on file arguments is checked per call), never
        // replayed, and the tool timeout is run_python's `tool_timeout` for the definition's job limit.
        const jobTimeoutS = input.timeout_s ?? this.python.defaultTimeoutS;
        await db.query(
          `INSERT INTO tool_definitions(tool_id,version,kind,owner_workbench_id,name,description,input_schema,output_schema,required_permission,replay,timeout_ms,status,created_by,code_text,code_sha256,script_timeout_s)
           VALUES($1,$2,'script',$3,$4,$5,$6::jsonb,'{}'::jsonb,'file.write','never',$7,'approved',$8,$9,$10,$11)`,
          [identity.item_id,input.version,identity.owner_workbench_id,input.name,input.description,JSON.stringify(input.input_schema),toolTimeoutS(this.python, jobTimeoutS) * 1000,createdBy,input.code_text,sha256Text(input.code_text!),input.timeout_s ?? null],
        );
      } else if (input.kind === "tool") {
        const base = await presetBase(db, input as PresetDefinition);
        await checkPresetSimulatorParameters(db, input as PresetDefinition);
        await db.query(
          `INSERT INTO tool_definitions(tool_id,version,kind,owner_workbench_id,name,description,input_schema,output_schema,required_permission,replay,timeout_ms,status,created_by,base_tool_id,base_tool_version,fixed_arguments)
           VALUES($1,$2,'preset',$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,'approved',$11,$12,$13,$14::jsonb)`,
          [identity.item_id,input.version,identity.owner_workbench_id,input.name,input.description,JSON.stringify(input.input_schema),JSON.stringify(base.output_schema),base.required_permission,base.replay,base.timeout_ms,createdBy,input.base_tool!.tool_id,input.base_tool!.version,JSON.stringify(input.fixed_arguments)],
        );
      } else if (input.kind === "bundle") {
        const manifest = input.manifest!;
        // Scope is a property of the bundle, not the registering admin's memberships.
        for (const [kind, refs, table, column] of [
          ["skills", manifest.skills, "skills", "skill_id"],
          ["tools", manifest.tools, "tool_definitions", "tool_id"],
          ["prompts", manifest.prompts ?? [], "prompts", "prompt_id"],
        ] as const) {
          for (const ref of refs) {
            const id = (ref as unknown as Record<string, string>)[column];
            const row = (await db.query(`SELECT * FROM ${table} WHERE ${column}=$1 AND version=$2`, [id, ref.version])).rows[0];
            if (!row || row.status !== "approved" || (row.owner_workbench_id !== null && row.owner_workbench_id !== identity.owner_workbench_id)
              || (kind === "skills" && row.owner_workbench_id === null && row.visibility !== "all" && (!identity.owner_workbench_id || !(await db.query("SELECT 1 FROM skill_visibility WHERE skill_id=$1 AND workbench_id=$2", [id, identity.owner_workbench_id])).rowCount))) {
              throw configInvalid("Invalid bundle manifest", [`${kind}: unknown, withdrawn or out-of-scope version ${id} ${ref.version}`]);
            }
          }
        }
        const content = await resolveContents(db, identity.owner_workbench_id ?? "00000000-0000-0000-0000-000000000000", manifest, this.caps);
        if (content.problems.length) throw configInvalid("Invalid bundle manifest", content.problems);
        await db.query(
          `INSERT INTO domain_bundles(bundle_id,version,owner_workbench_id,domain,name,description,manifest,manifest_sha256,status,created_by)
           VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'approved',$9)`,
          [identity.item_id,input.version,identity.owner_workbench_id,input.domain,input.name,input.description,JSON.stringify(manifest),createHash("sha256").update(canonical(manifest)).digest("hex"),createdBy],
        );
      } else if (input.kind === "skill") {
        const skill = { skillId: identity.item_id, version: input.version, body: input.body_md!, resources: input.text_resources ?? {} };
        const bytes = renderedBytes(renderSkill(skill));
        if (bytes > SKILL_MAX_RENDERED_BYTES) throw new ApiProblem(422, "config_invalid", "Skill exceeds the D-07 cap", { used_bytes: bytes, max_bytes: SKILL_MAX_RENDERED_BYTES });
        await db.query(
          `INSERT INTO skills(skill_id,version,owner_workbench_id,name,description,body_md,text_resources,allowed_tools,content_sha256,rendered_bytes,status,created_by)
           VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,'approved',$11)`,
          [identity.item_id,input.version,identity.owner_workbench_id,input.name,input.description,input.body_md,JSON.stringify(input.text_resources ?? {}),input.allowed_tools ?? [],skillContentSha256(skill),bytes,createdBy],
        );
      } else {
        const prompt = { promptId: identity.item_id, version: input.version, kind: input.prompt_kind!, body: input.body!, variables: input.variables ?? [] };
        await db.query(
          `INSERT INTO prompts(prompt_id,version,owner_workbench_id,name,description,kind,body,variables,content_sha256,status,created_by)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'approved',$10)`,
          [identity.item_id,input.version,identity.owner_workbench_id,input.name,input.description,prompt.kind,prompt.body,prompt.variables,promptContentSha256(prompt),createdBy],
        );
      }
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ApiProblem(409, "conflict", "This Library Item version already exists; create a new version");
      throw e;
    }
    return this.readVersion(db, identity, input.version);
  }

  async create(p: Principal, workbenchId: string | null, input: ItemInput) {
    // Authorised before the definition is looked at: a refused author never makes the server compile their schema.
    // The definition is validated once, by insertVersion, inside the transaction (a refusal rolls the identity back).
    if (workbenchId) await authorize(this.pool, p.id, workbenchId, "library.write");
    else if (!p.is_platform_admin) throw forbidden("Platform Admin only");
    return inTransaction(this.pool, async (tx) => {
      if (workbenchId) { await authorize(tx, p.id, workbenchId, "library.write"); await this.quota(tx, workbenchId); }
      const identity: Identity = { item_id: workbenchId ? `${input.kind === "skill" ? "ws" : input.kind === "bundle" ? "wb" : input.kind === "tool" ? "wt" : "wp"}_${uuidv7().replace(/-/g, "")}` : (input.kind === "tool" ? `pt_${uuidv7().replace(/-/g, "")}` : `${input.kind}-${uuidv7()}`), kind: input.kind, owner_workbench_id: workbenchId, forked_from: null };
      await tx.query("INSERT INTO library_items(item_id,kind,owner_workbench_id,created_by) VALUES($1,$2,$3,$4)", [identity.item_id,identity.kind,workbenchId,p.id]);
      return this.insertVersion(tx, p.id, identity, input);
    });
  }

  async createVersion(p: Principal, itemId: string, input: ItemInput) {
    return inTransaction(this.pool, async (tx) => {
      const identity = await this.identity(tx, p, itemId, true);
      return this.insertVersion(tx, p.id, identity, input);
    });
  }

  async fork(p: Principal, workbenchId: string, itemId: string, version: string) {
    await authorize(this.pool, p.id, workbenchId, "library.write");
    return inTransaction(this.pool, async (tx) => {
      await authorize(tx, p.id, workbenchId, "library.write");
      const source = await this.identity(tx, p, itemId);
      // An item owned by a different workbench never enters the target scope, even for a member of both.
      if (source.owner_workbench_id && source.owner_workbench_id !== workbenchId) throw notFound();
      await this.checkVersionVisibility(tx, p, source, version, workbenchId);
      const content = await this.readVersion(tx, source, version);
      if (source.kind !== "skill" && source.kind !== "prompt" && !(source.kind === "tool" && "tool_kind" in content && (content.tool_kind === "preset" || content.tool_kind === "script"))) throw validationFailed("Only skills, prompts, preset and script tools can be forked here");
      if (content.status !== "approved") throw validationFailed("Cannot fork a withdrawn version");
      await this.quota(tx, workbenchId);
      const identity: Identity = { item_id: `${source.kind === "skill" ? "ws" : source.kind === "tool" ? "wt" : "wp"}_${uuidv7().replace(/-/g, "")}`, kind: source.kind, owner_workbench_id: workbenchId, forked_from: { item_id: itemId, version } };
      await tx.query("INSERT INTO library_items(item_id,kind,owner_workbench_id,forked_from,created_by) VALUES($1,$2,$3,$4::jsonb,$5)", [identity.item_id,identity.kind,workbenchId,JSON.stringify(identity.forked_from),p.id]);
      return this.insertVersion(tx, p.id, identity, { ...content, kind: source.kind, version: "1.0.0" } as ItemInput);
    });
  }

  /**
   * Deploy-time seeding of a platform-scope version from version-controlled data (`library/seed.ts`, ticket 34),
   * with the same validation as an admin registration and no creator. An existing version with the same content is
   * left alone (`unchanged`); different content at an existing version is an error, because versions are immutable.
   */
  async seedPlatformVersion(db: Db, itemId: string, input: ItemInput): Promise<"inserted" | "unchanged"> {
    this.validate(input);
    const existing = (await db.query<Identity>("SELECT * FROM library_items WHERE item_id = $1", [itemId])).rows[0];
    if (existing && (existing.kind !== input.kind || existing.owner_workbench_id !== null)) {
      throw new Error(`Library item ${itemId} already exists as a ${existing.owner_workbench_id ? "workbench" : "platform"} ${existing.kind}`);
    }
    const identity: Identity = existing ?? { item_id: itemId, kind: input.kind, owner_workbench_id: null, forked_from: null };
    let current;
    try { current = await this.readVersion(db, identity, input.version); }
    catch (e) { if (!(e instanceof ApiProblem && e.status === 404)) throw e; }
    if (!current) {
      await this.insertVersion(db, null, identity, input);
      return "inserted";
    }
    if (canonical(seedContent(current as unknown as Record<string, unknown>)) !== canonical(seedContent(input as unknown as Record<string, unknown>))) {
      throw new Error(`Library item ${itemId} ${input.version} differs from the seeded data; versions are immutable, so give the change a new version`);
    }
    return "unchanged";
  }

  async withdraw(p: Principal, itemId: string, version: string) {
    return inTransaction(this.pool, async (tx) => {
      const identity = await this.identity(tx, p, itemId, true);
      if (identity.kind === "tool") throw validationFailed("Tool withdrawal is not supported here");
      await this.readVersion(tx, identity, version);
      const table = identity.kind === "skill" ? "skills" : identity.kind === "bundle" ? "domain_bundles" : "prompts";
      const column = identity.kind === "skill" ? "skill_id" : identity.kind === "bundle" ? "bundle_id" : "prompt_id";
      await tx.query(`UPDATE ${table} SET status='withdrawn' WHERE ${column}=$1 AND version=$2`, [itemId,version]);
      return this.readVersion(tx, identity, version);
    });
  }
}

/** The fields a seeded version is compared on, from an `ItemInput` or a stored version (`readVersion`). */
function seedContent(v: Record<string, unknown>) {
  const common = { kind: v.kind, name: v.name, description: v.description, version: v.version };
  if (v.kind === "skill") return { ...common, body_md: v.body_md, text_resources: v.text_resources ?? {}, allowed_tools: v.allowed_tools ?? [] };
  if (v.kind === "prompt") return { ...common, prompt_kind: v.prompt_kind, body: v.body, variables: v.variables ?? [] };
  if (v.kind === "tool" && v.tool_kind === "script") return { ...common, tool_kind: v.tool_kind, code_text: v.code_text, input_schema: v.input_schema, timeout_s: v.timeout_s ?? null };
  if (v.kind === "tool") return { ...common, tool_kind: v.tool_kind, base_tool: v.base_tool, fixed_arguments: v.fixed_arguments, input_schema: v.input_schema };
  return { ...common, domain: v.domain, manifest: v.manifest };
}
