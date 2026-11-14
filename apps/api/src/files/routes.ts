import type { FastifyInstance, FastifyRequest } from "fastify";
import { sendFileBytesAsAttachment } from "@arp/shared-types/file-serving";
import { ApiProblem, validationFailed } from "../errors.ts";
import { Files, MAX_FILE_BYTES } from "./files.ts";
import type { ContentTokens } from "./content.ts";

const name = { type: "string", minLength: 1, maxLength: 255 };
const id = { type: "string" };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, properties, required });
const integer = (min: number) => ({ type: "integer", minimum: min });

export function registerFileRoutes(v1: FastifyInstance, files: Files, tokens: ContentTokens) {
  v1.register(async scope => {
    scope.addContentTypeParser("multipart/form-data", { parseAs: "buffer", bodyLimit: MAX_FILE_BYTES + 64 * 1024 }, async (req: FastifyRequest, body: string | Buffer) => {
      try {
        return await new Request("http://upload.local", { method: "POST", headers: { "content-type": String(req.headers["content-type"]) }, body: new Uint8Array(body as Buffer) }).formData();
      } catch { throw validationFailed("Malformed multipart upload"); }
    });
    scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MAX_FILE_BYTES }, (_req, body, done) => done(null, body));
    type W = { Params: { workbenchId: string } };
    type F = { Params: { fileId: string } };
    type V = { Params: { fileId: string; versionId: string } };
    type D = { Params: { folderId: string } };
    scope.get<W & { Querystring: { folder_id?: string } }>("/workbenches/:workbenchId/files", async req => files.list(req.principal!.id, req.params.workbenchId, req.query.folder_id));
    scope.get<W>("/workbenches/:workbenchId/shared", async req => files.shared(req.principal!.id, req.params.workbenchId));
    scope.get<W & { Querystring: { q: string; include_shared?: string } }>("/workbenches/:workbenchId/search", { schema: { querystring: object({ q: { type: "string", minLength: 1, maxLength: 200 }, include_shared: { type: "string", enum: ["true", "false"] } }, ["q"]) } }, async req => files.search(req.principal!.id, req.params.workbenchId, req.query.q));
    scope.post<W & { Body: FormData }>("/workbenches/:workbenchId/files", async (req, reply) => {
      if (!(req.body instanceof FormData)) throw validationFailed("Send multipart/form-data with path and file");
      for (const key of req.body.keys()) if (!["path", "file", "expected_version"].includes(key) || req.body.getAll(key).length !== 1) throw validationFailed("Invalid upload fields");
      const path = req.body.get("path"), blob = req.body.get("file"), rawExpected = req.body.get("expected_version");
      if (typeof path !== "string" || !(blob instanceof Blob)) throw validationFailed("Provide a path and file");
      const expected = rawExpected === null ? undefined : Number(rawExpected);
      if (expected !== undefined && (typeof rawExpected !== "string" || !/^\d+$/.test(rawExpected) || !Number.isSafeInteger(expected) || expected < 1)) throw validationFailed("expected_version must be a positive integer");
      return reply.code(201).send(await files.write(req.principal!.id, req.params.workbenchId, path, Buffer.from(await blob.arrayBuffer()), expected));
    });
    scope.post<{ Body: { workbench_id: string; parent_id?: string; name: string } }>("/folders", { schema: { body: object({ workbench_id: id, parent_id: id, name }, ["workbench_id", "name"]) } }, async (req, reply) => reply.code(201).send(await files.createFolder(req.principal!.id, req.body.workbench_id, req.body.parent_id, req.body.name)));
    scope.patch<D & { Body: { name?: string; parent_id?: string } }>("/folders/:folderId", { schema: { body: object({ name, parent_id: id }) } }, async req => files.updateFolder(req.principal!.id, req.params.folderId, req.body));
    scope.delete<D>("/folders/:folderId", async (req, reply) => { await files.deleteFolder(req.principal!.id, req.params.folderId); return reply.code(204).send(); });
    scope.get<F>("/files/:fileId", async req => files.get(req.principal!.id, req.params.fileId));
    scope.patch<F & { Body: { name?: string; folder_id?: string } }>("/files/:fileId", { schema: { body: object({ name, folder_id: id }) } }, async req => files.updateFile(req.principal!.id, req.params.fileId, req.body));
    scope.delete<F>("/files/:fileId", async (req, reply) => { await files.deleteFile(req.principal!.id, req.params.fileId); return reply.code(204).send(); });
    scope.get<F>("/files/:fileId/versions", async req => files.versions(req.principal!.id, req.params.fileId));
    scope.put<F & { Body: Buffer; Headers: { "if-match": string } }>("/files/:fileId/content", { schema: { headers: { type: "object", required: ["if-match"], properties: { "if-match": { type: "string", pattern: '^(?:[1-9][0-9]*|"[1-9][0-9]*")$' } } } } }, async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) throw new ApiProblem(415, "unsupported_media_type", "Send application/octet-stream");
      const expected = Number(req.headers["if-match"].replaceAll('"', ''));
      if (!Number.isSafeInteger(expected)) throw validationFailed("Invalid If-Match");
      return reply.code(201).send(await files.save(req.principal!.id, req.params.fileId, expected, req.body));
    });
    scope.post<F & { Body: { destination_workbench_id: string; path: string; version?: number } }>("/files/:fileId/copy", { schema: { body: object({ destination_workbench_id: id, path: { type: "string", maxLength: 4096 }, version: integer(1) }, ["destination_workbench_id", "path"]) } }, async (req, reply) => reply.code(201).send(await files.copy(req.principal!.id, req.params.fileId, req.body.destination_workbench_id, req.body.path, req.body.version)));
    scope.post<V>("/files/:fileId/versions/:versionId/restore", async (req, reply) => reply.code(201).send(await files.restore(req.principal!.id, req.params.fileId, req.params.versionId)));
    scope.post<V>("/files/:fileId/versions/:versionId/preview-token", async (req, reply) => reply.code(201).send(await tokens.preview(req.principal!.id, req.params.fileId, req.params.versionId)));
    scope.post<V>("/files/:fileId/versions/:versionId/download-link", async (req, reply) => reply.code(201).send(await tokens.downloadLink(req.principal!.id, req.params.fileId, req.params.versionId)));
    for (const path of ["/files/:fileId/content", "/files/:fileId/versions/:versionId/content"]) {
      scope.get<{ Params: { fileId: string; versionId?: string } }>(path, async (req, reply) => {
        const read = await files.read(req.principal!.id, req.params.fileId, req.params.versionId);
        reply.raw.setHeader("x-request-id", req.id);
        reply.hijack();
        sendFileBytesAsAttachment(reply.raw, read.bytes, read.version.media_type!, read.file.name!, read.version.sha256!);
      });
    }
  });
}
