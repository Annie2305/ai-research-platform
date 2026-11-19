import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { attachmentHeaders, parseByteRange, sendFileBytesAsAttachment } from "@arp/shared-types/file-serving";
import { ApiProblem, envelope, validationFailed } from "../errors.ts";
import { Files, MAX_FILE_BYTES, pathSegments, type Upload } from "./files.ts";
import type { ContentTokens } from "./content.ts";
import { MAX_NON_FILE_BYTES, multipartBoundary, multipartParts } from "./multipart.ts";

const name = { type: "string", minLength: 1, maxLength: 255 };
const id = { type: "string" };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, properties, required });
const integer = (min: number) => ({ type: "integer", minimum: min });
/** A request body left as the raw stream by the parsers below. */
const isStream = (body: unknown): body is AsyncIterable<Uint8Array> => typeof (body as AsyncIterable<Uint8Array> | null)?.[Symbol.asyncIterator] === "function";
const UPLOAD_FIELDS = ["path", "file", "expected_version"];

/**
 * The raw request body for the upload parsers, as an iterable whose consumers can't close it: a Readable's iterator
 * destroys the request (and its socket) when a loop over it exits early, which would turn a 413 or 422 into a
 * connection reset. `streamedBody` closes the connection after the response instead.
 */
function requestBody(body: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  return { [Symbol.asyncIterator]: () => { const it = body[Symbol.asyncIterator](); return { next: () => it.next() }; } };
}
/** A declared Content-Length over the limit is refused before the body is read, closing the connection. */
function refuseOversized(req: FastifyRequest, reply: FastifyReply, max: number) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) {
    reply.raw.setHeader("connection", "close");
    throw new ApiProblem(413, "payload_too_large", "File is too large");
  }
}

/** An upload refused mid-stream (413, an invalid field, a storage error), or a multipart body whose epilogue is never
 * read, leaves the rest of its body unread, which would stall the next request on a keep-alive connection: such a
 * response closes the connection instead. */
async function streamedBody<T>(req: FastifyRequest, reply: FastifyReply, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    if (!req.raw.complete) reply.raw.setHeader("connection", "close");
    else req.raw.resume(); // fully received: discard whatever is still buffered
  }
}

/**
 * Reads a multipart upload (path, file, optional expected_version; 0 = create-only) as it arrives: the file part streams straight into
 * storage (audit #2), so the request is never buffered whole. `path` may come before or after the file; the placed
 * bytes are discarded if the fields turn out invalid.
 */
async function writeMultipart(files: Files, user: string, wb: string, contentType: string | undefined, body: AsyncIterable<Uint8Array>) {
  const fields = new Map<string, string>();
  let upload: Upload | undefined;
  try {
    for await (const part of multipartParts(body, multipartBoundary(contentType))) {
      if (!UPLOAD_FIELDS.includes(part.name) || fields.has(part.name) || (part.name === "file" && upload)) throw validationFailed("Invalid upload fields");
      if ((part.kind === "file") !== (part.name === "file")) throw validationFailed("Provide a path and file");
      if (part.kind === "file") { upload = await files.upload(user, wb, part.content); continue; }
      if (part.name === "path") pathSegments(part.value); // fail before the file is stored when path comes first
      if (part.name === "expected_version" && !/^\d+$/.test(part.value)) throw validationFailed("expected_version must be an integer >= 0");
      fields.set(part.name, part.value);
    }
    const path = fields.get("path"), rawExpected = fields.get("expected_version");
    if (path === undefined || !upload) throw validationFailed("Provide a path and file");
    const expected = rawExpected === undefined ? undefined : Number(rawExpected);
    // 0 is create-only: Files.writeAt refuses an existing file with version_conflict under the workbench lock.
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) throw validationFailed("expected_version must be an integer >= 0");
    const placed = upload;
    upload = undefined; // writeUpload abandons it on failure
    return await files.writeUpload(user, placed, path, expected);
  } catch (e) {
    if (upload) await files.discard(upload);
    throw e;
  }
}

export function registerFileRoutes(v1: FastifyInstance, files: Files, tokens: ContentTokens) {
  v1.register(async scope => {
    // File bodies stay streams: Files caps them at MAX_FILE_BYTES (413) while they stream into storage (audit #2).
    scope.addContentTypeParser("multipart/form-data", (_req, payload, done) => done(null, payload));
    scope.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));
    type W = { Params: { workbenchId: string } };
    type F = { Params: { fileId: string } };
    type V = { Params: { fileId: string; versionId: string } };
    type D = { Params: { folderId: string } };
    scope.get<W & { Querystring: { folder_id?: string } }>("/workbenches/:workbenchId/files", async req => files.list(req.principal!.id, req.params.workbenchId, req.query.folder_id));
    scope.get<W>("/workbenches/:workbenchId/shared", async req => files.shared(req.principal!.id, req.params.workbenchId));
    scope.get<W & { Querystring: { q: string; include_shared?: string } }>("/workbenches/:workbenchId/search", { schema: { querystring: object({ q: { type: "string", minLength: 1, maxLength: 200 }, include_shared: { type: "string", enum: ["true", "false"] } }, ["q"]) } }, async req => files.search(req.principal!.id, req.params.workbenchId, req.query.q));
    scope.post<W>("/workbenches/:workbenchId/files", async (req, reply) => {
      if (!isStream(req.body) || !/^multipart\/form-data\b/i.test(req.headers["content-type"] ?? "")) throw validationFailed("Send multipart/form-data with path and file");
      refuseOversized(req, reply, MAX_FILE_BYTES + MAX_NON_FILE_BYTES);
      const body = requestBody(req.body);
      return reply.code(201).send(await streamedBody(req, reply, () => writeMultipart(files, req.principal!.id, req.params.workbenchId, req.headers["content-type"], body)));
    });
    scope.post<{ Body: { workbench_id: string; parent_id?: string; name: string } }>("/folders", { schema: { body: object({ workbench_id: id, parent_id: id, name }, ["workbench_id", "name"]) } }, async (req, reply) => reply.code(201).send(await files.createFolder(req.principal!.id, req.body.workbench_id, req.body.parent_id, req.body.name)));
    scope.patch<D & { Body: { name?: string; parent_id?: string } }>("/folders/:folderId", { schema: { body: object({ name, parent_id: id }) } }, async req => files.updateFolder(req.principal!.id, req.params.folderId, req.body));
    scope.delete<D>("/folders/:folderId", async (req, reply) => { await files.deleteFolder(req.principal!.id, req.params.folderId); return reply.code(204).send(); });
    scope.get<F>("/files/:fileId", async req => files.get(req.principal!.id, req.params.fileId));
    scope.patch<F & { Body: { name?: string; folder_id?: string } }>("/files/:fileId", { schema: { body: object({ name, folder_id: id }) } }, async req => files.updateFile(req.principal!.id, req.params.fileId, req.body));
    scope.delete<F>("/files/:fileId", async (req, reply) => { await files.deleteFile(req.principal!.id, req.params.fileId); return reply.code(204).send(); });
    scope.get<F>("/files/:fileId/versions", async req => files.versions(req.principal!.id, req.params.fileId));
    scope.put<F & { Body: unknown; Headers: { "if-match": string } }>("/files/:fileId/content", { schema: { headers: { type: "object", required: ["if-match"], properties: { "if-match": { type: "string", pattern: '^(?:[1-9][0-9]*|"[1-9][0-9]*")$' } } } } }, async (req, reply) => {
      // Only raw bytes: a multipart body here would be stored as a MIME envelope.
      if (!isStream(req.body) || !/^application\/octet-stream\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw new ApiProblem(415, "unsupported_media_type", "Send application/octet-stream");
      const expected = Number(req.headers["if-match"].replaceAll('"', ''));
      if (!Number.isSafeInteger(expected)) throw validationFailed("Invalid If-Match");
      refuseOversized(req, reply, MAX_FILE_BYTES);
      const body = requestBody(req.body);
      return reply.code(201).send(await streamedBody(req, reply, () => files.save(req.principal!.id, req.params.fileId, expected, body)));
    });
    scope.post<F & { Body: { destination_workbench_id: string; path: string; version?: number } }>("/files/:fileId/copy", { schema: { body: object({ destination_workbench_id: id, path: { type: "string", maxLength: 4096 }, version: integer(1) }, ["destination_workbench_id", "path"]) } }, async (req, reply) => reply.code(201).send(await files.copy(req.principal!.id, req.params.fileId, req.body.destination_workbench_id, req.body.path, req.body.version)));
    scope.post<V>("/files/:fileId/versions/:versionId/restore", async (req, reply) => reply.code(201).send(await files.restore(req.principal!.id, req.params.fileId, req.params.versionId)));
    scope.post<V>("/files/:fileId/versions/:versionId/preview-token", async (req, reply) => reply.code(201).send(await tokens.preview(req.principal!.id, req.params.fileId, req.params.versionId)));
    scope.post<V>("/files/:fileId/versions/:versionId/download-link", async (req, reply) => reply.code(201).send(await tokens.downloadLink(req.principal!.id, req.params.fileId, req.params.versionId)));
    for (const path of ["/files/:fileId/content", "/files/:fileId/versions/:versionId/content"]) {
      scope.get<{ Params: { fileId: string; versionId?: string } }>(path, async (req, reply) => {
        const user = req.principal!.id, { fileId, versionId } = req.params;
        if (req.method === "HEAD") {
          // Fastify's automatic HEAD route: the GET's headers from authorised metadata, with no storage read.
          const { file, version } = await files.version(user, fileId, versionId === undefined ? {} : { id: versionId });
          reply.raw.setHeader("x-request-id", req.id);
          reply.hijack();
          reply.raw.writeHead(200, {
            ...attachmentHeaders(version.media_type!, file.name!, version.sha256!),
            ...(versionId !== undefined ? { "accept-ranges": "bytes" } : {}),
            "content-length": String(version.size),
          });
          return reply.raw.end();
        }
        // Range only on an immutable version (contract downloadVersionContent; audit #8): one range, fetched alone.
        if (versionId !== undefined && req.headers.range !== undefined) {
          const { version } = await files.version(user, fileId, { id: versionId });
          const range = parseByteRange(req.headers.range, version.size!, req.headers["if-range"] === undefined ? undefined : String(req.headers["if-range"]));
          if (range === "unsatisfiable") {
            return reply.code(416).header("content-range", `bytes */${version.size}`).send(envelope("range_not_satisfiable", "The requested range is outside the file", req.id));
          }
          if (range) {
            const part = await files.readRange(user, fileId, versionId, range.start, range.end - range.start + 1, true);
            reply.raw.setHeader("x-request-id", req.id);
            reply.hijack();
            return sendFileBytesAsAttachment(reply.raw, part.bytes, part.version.media_type!, part.file.name!, part.version.sha256!, { part: { start: range.start, size: part.version.size! } });
          }
        }
        const read = await files.read(user, fileId, versionId);
        reply.raw.setHeader("x-request-id", req.id);
        reply.hijack();
        sendFileBytesAsAttachment(reply.raw, read.bytes, read.version.media_type!, read.file.name!, read.version.sha256!, { acceptRanges: versionId !== undefined });
      });
    }
  });
}
