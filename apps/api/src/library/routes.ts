import type { AgentConfigs, SnapshotInput } from "../agent-config/agent-config.ts";
import { snapshotInputSchema } from "../agent-config/schema.ts";
import type { FastifyInstance } from "fastify";
import type { Library, ItemInput } from "./library.ts";

const version = { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+$" } as const;
const common = { kind: { type: "string" }, name: { type: "string", minLength: 1, maxLength: 120 }, description: { type: "string", minLength: 1, maxLength: 2000 }, version };
const { skills, tools, prompts, parameters, limits } = snapshotInputSchema.properties;
const manifestProperties = { skills, tools, prompts, parameters, limits };
const manifestSchema = { type: "object", additionalProperties: false, required: ["skills", "tools", "prompts"], properties: manifestProperties } as const;
/** The request body of every Library authoring route; the built-in bundle seed validates its items against it too. */
export const itemInput = {
  oneOf: [
    { type: "object", additionalProperties: false, required: ["kind", "tool_kind", "name", "description", "version", "base_tool", "fixed_arguments", "input_schema"], properties: {
      ...common, kind: { const: "tool" }, tool_kind: { const: "preset" }, name: { type: "string", pattern: "^[a-z][a-z0-9_]{2,47}$" },
      base_tool: { type: "object", additionalProperties: false, required: ["tool_id", "version"], properties: { tool_id: { type: "string" }, version } },
      fixed_arguments: { type: "object", additionalProperties: true }, input_schema: { type: "object", additionalProperties: true },
    } },
    // Script tools (ADR-023, ticket 36): Python code (≤ 64 KiB) plus a closed input schema; `"x-platform-file": true`
    // marks a top-level string property that takes a file version ID. Checked further by `validateScriptDefinition`.
    { type: "object", additionalProperties: false, required: ["kind", "tool_kind", "name", "description", "version", "code_text", "input_schema"], properties: {
      ...common, kind: { const: "tool" }, tool_kind: { const: "script" }, name: { type: "string", pattern: "^[a-z][a-z0-9_]{2,47}$" },
      code_text: { type: "string", minLength: 1, maxLength: 65536 }, input_schema: { type: "object", additionalProperties: true }, timeout_s: { type: "integer", minimum: 1 },
    } },
    { type: "object", additionalProperties: false, required: ["kind", "name", "description", "version", "domain", "manifest"], properties: {
      ...common, kind: { const: "bundle" }, domain: { type: "string", minLength: 1, maxLength: 120 }, manifest: manifestSchema,
    } },
    { type: "object", additionalProperties: false, required: ["kind","name","description","version","body_md"], properties: {
      ...common, kind: { const: "skill" }, body_md: { type: "string", minLength: 1 },
      text_resources: { type: "object", additionalProperties: { type: "string" } },
      allowed_tools: { type: "array", uniqueItems: true, items: { type: "string", pattern: "^[a-z][a-z0-9_]{2,47}$" } },
    } },
    { type: "object", additionalProperties: false, required: ["kind","name","description","version","prompt_kind","body"], properties: {
      ...common, kind: { const: "prompt" }, prompt_kind: { type: "string", enum: ["system","message"] }, body: { type: "string", minLength: 1 },
      variables: { type: "array", uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$" } },
    } },
  ],
} as const;

export function registerLibraryRoutes(v1: FastifyInstance, library: Library, configs: AgentConfigs) {
  v1.post<{ Params: { workbenchId: string; itemId: string }; Body: { version: string; draft?: SnapshotInput } }>(
    "/workbenches/:workbenchId/library/items/:itemId/apply",
    { schema: { body: { type: "object", additionalProperties: false, required: ["version"], properties: { version, draft: snapshotInputSchema } } } },
    async (req) => configs.applyBundle(req.principal!.id, req.params.workbenchId, { bundle_id: req.params.itemId, version: req.body.version }, req.body.draft),
  );
  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId/agent-config/bundle-updates", async (req) => configs.bundleUpdates(req.principal!.id, req.params.workbenchId));
  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId/library/items", async (req) => library.list(req.principal!, req.params.workbenchId));
  v1.post<{ Params: { workbenchId: string }; Body: ItemInput }>("/workbenches/:workbenchId/library/items", { schema: { body: itemInput } }, async (req, reply) => reply.status(201).send(await library.create(req.principal!, req.params.workbenchId, req.body)));
  v1.post<{ Body: ItemInput }>("/library/items", { schema: { body: itemInput } }, async (req, reply) => reply.status(201).send(await library.create(req.principal!, null, req.body)));
  v1.get<{ Params: { itemId: string } }>("/library/items/:itemId/versions", async (req) => library.listVersions(req.principal!, req.params.itemId));
  v1.post<{ Params: { itemId: string }; Body: ItemInput }>("/library/items/:itemId/versions", { schema: { body: itemInput } }, async (req, reply) => reply.status(201).send(await library.createVersion(req.principal!, req.params.itemId, req.body)));
  v1.get<{ Params: { itemId: string; version: string } }>("/library/items/:itemId/versions/:version", async (req) => library.get(req.principal!, req.params.itemId, req.params.version));
  v1.post<{ Params: { workbenchId: string; itemId: string }; Body: { version: string } }>("/workbenches/:workbenchId/library/items/:itemId/fork", { schema: { body: { type: "object", required: ["version"], additionalProperties: false, properties: { version } } } }, async (req, reply) => reply.status(201).send(await library.fork(req.principal!, req.params.workbenchId, req.params.itemId, req.body.version)));
  v1.post<{ Params: { itemId: string; version: string } }>("/library/items/:itemId/versions/:version/withdraw", async (req) => library.withdraw(req.principal!, req.params.itemId, req.params.version));
}
