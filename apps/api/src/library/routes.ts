import type { FastifyInstance } from "fastify";
import type { Library, ItemInput } from "./library.ts";

const version = { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+$" } as const;
const common = { kind: { type: "string" }, name: { type: "string", minLength: 1, maxLength: 120 }, description: { type: "string", minLength: 1, maxLength: 2000 }, version };
const itemInput = {
  oneOf: [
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

export function registerLibraryRoutes(v1: FastifyInstance, library: Library) {
  v1.get<{ Params: { workbenchId: string } }>("/workbenches/:workbenchId/library/items", async (req) => library.list(req.principal!, req.params.workbenchId));
  v1.post<{ Params: { workbenchId: string }; Body: ItemInput }>("/workbenches/:workbenchId/library/items", { schema: { body: itemInput } }, async (req, reply) => reply.status(201).send(await library.create(req.principal!, req.params.workbenchId, req.body)));
  v1.post<{ Body: ItemInput }>("/library/items", { schema: { body: itemInput } }, async (req, reply) => reply.status(201).send(await library.create(req.principal!, null, req.body)));
  v1.get<{ Params: { itemId: string } }>("/library/items/:itemId/versions", async (req) => library.listVersions(req.principal!, req.params.itemId));
  v1.post<{ Params: { itemId: string }; Body: ItemInput }>("/library/items/:itemId/versions", { schema: { body: itemInput } }, async (req, reply) => reply.status(201).send(await library.createVersion(req.principal!, req.params.itemId, req.body)));
  v1.get<{ Params: { itemId: string; version: string } }>("/library/items/:itemId/versions/:version", async (req) => library.get(req.principal!, req.params.itemId, req.params.version));
  v1.post<{ Params: { workbenchId: string; itemId: string }; Body: { version: string } }>("/workbenches/:workbenchId/library/items/:itemId/fork", { schema: { body: { type: "object", required: ["version"], additionalProperties: false, properties: { version } } } }, async (req, reply) => reply.status(201).send(await library.fork(req.principal!, req.params.workbenchId, req.params.itemId, req.body.version)));
  v1.post<{ Params: { itemId: string; version: string } }>("/library/items/:itemId/versions/:version/withdraw", async (req) => library.withdraw(req.principal!, req.params.itemId, req.params.version));
}
