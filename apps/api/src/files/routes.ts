import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { attachmentHeaders, parseByteRange, sendFileBytesAsAttachment } from "@arp/shared-types/file-serving";
import { ApiProblem, envelope, validationFailed } from "../errors.ts";
import { Files, MAX_FILE_BYTES, pathSegments, type Guard, type Upload } from "./files.ts";
import type { ContentTokens } from "./content.ts";
import { MAX_NON_FILE_BYTES, multipartBoundary, multipartParts } from "./multipart.ts";
import { idempotencyHeaders, idempotencyKeyHeader, jsonOperation, runIdempotent, sendIdempotent, sendResult, type Idempotency } from "../idempotency/idempotency.ts";

const name = { type: "string", minLength: 1, maxLength: 255 };
const id = { type: "string" };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, properties, required });
const integer = (min: number) => ({ type: "integer", minimum: min });
/** A request body left as the raw stream by the parsers below. */
const isStream = (body: unknown): body is AsyncIterable<Uint8Array> => typeof (body as AsyncIterable<Uint8Array> | null)?.[Symbol.asyncIterator] === "function";
const UPLOAD_FIELDS = ["path", "file", "expected_version"];

/**
 * The raw request body for the upload parsers: one iterator over the request, counting what it has read, that its
 * consumers can't close. A Readable's iterator destroys the request (and its socket) when a loop over it exits early,
 * which would turn a 413 or 422 into a connection reset. `streamedBody` reads what they leave.
 */
class RequestBody implements AsyncIterable<Uint8Array> {
  /** Body bytes read so far. */
  received = 0;
  private iterator?: AsyncIterator<Uint8Array>;
  constructor(private readonly source: AsyncIterable<Uint8Array>) {}
  readonly next = async (): Promise<IteratorResult<Uint8Array>> => {
    this.iterator ??= this.source[Symbol.asyncIterator]();
    const result = await this.iterator.next();
    if (!result.done) this.received += result.value.length;
    return result;
  };
  [Symbol.asyncIterator]() { return { next: this.next }; }
}

/** A declared Content-Length over the limit is refused before the body is read (`streamedBody` then drains it). */
function refuseOversized(req: FastifyRequest, max: number) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw new ApiProblem(413, "payload_too_large", "File is too large");
}

/** How long the drain of a refused upload waits for its next chunk before closing the connection. */
export const DRAIN_IDLE_MS = 5_000;
/** How long the drain of a refused upload may take in all, however steadily its chunks arrive. */
export const DRAIN_DEADLINE_MS = 30_000;
/** The drain's time limits in force; tests shorten them. */
export const drainTiming = { idleMs: DRAIN_IDLE_MS, deadlineMs: DRAIN_DEADLINE_MS };

/**
 * Runs an upload route over its streamed body. A route that answers before reading the whole body (a refusal: 404,
 * 409, 413, 422, 503; or a multipart body whose epilogue is never read) has the rest read and discarded while the
 * answer is sent, so a client still writing its body reads the answer instead of a connection reset (which the web
 * proxy turned into 502; ticket 6-10). Bounded: once the body passes `max` bytes (the upload limit plus multipart
 * overhead), when no chunk arrives for DRAIN_IDLE_MS, or DRAIN_DEADLINE_MS after the drain began, the connection is
 * closed after the answer instead.
 */
async function streamedBody<T>(req: FastifyRequest, reply: FastifyReply, body: RequestBody, max: number, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    if (req.raw.complete) req.raw.resume(); // fully received: discard whatever is still buffered
    else void drain(req, reply, body, max);
  }
}

async function drain(req: FastifyRequest, reply: FastifyReply, body: RequestBody, max: number) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = performance.now() + drainTiming.deadlineMs; // monotonic (conventions › Clocks)
  try {
    while (body.received <= max) {
      const wait = Math.min(drainTiming.idleMs, deadline - performance.now());
      if (wait <= 0) break;
      const chunk = body.next();
      chunk.catch(() => {}); // still pending when the drain gives up; it rejects when the socket closes
      const expired = new Promise<"expired">(resolve => { timer = setTimeout(resolve, wait, "expired"); });
      const result = await Promise.race([chunk, expired]);
      clearTimeout(timer);
      if (result === "expired") break;
      if (result.done) return; // the whole body arrived: the connection stays usable
    }
  } catch {
    return; // the client went away
  } finally {
    clearTimeout(timer);
  }
  const res = reply.raw, close = () => req.raw.socket?.destroy();
  if (!res.headersSent) res.setHeader("connection", "close");
  else if (res.writableFinished) close();
  else res.once("finish", close).once("close", close);
}

/**
 * Reads a multipart upload (path, file, optional expected_version; 0 = create-only) as it arrives: the file part streams straight into
 * storage (audit #2), so the request is never buffered whole. `path` may come before or after the file; the placed
 * bytes are discarded if the fields turn out invalid.
 */
async function writeMultipart(files: Files, user: string, wb: string, contentType: string | undefined, body: AsyncIterable<Uint8Array>, guard?: Guard) {
  const { path, expected, upload } = await readMultipart(files, user, wb, contentType, body);
  const version = await files.writeUpload(user, upload, path, expected, undefined, guard);
  return { version, path, expected };
}

/** The upload's fields with the file placed in storage (not yet a version); the placed bytes are discarded on any failure. */
async function readMultipart(files: Files, user: string, wb: string, contentType: string | undefined, body: AsyncIterable<Uint8Array>) {
  const fields = new Map<string, string>();
  let upload: Upload | undefined;
  try {
    for await (const part of multipartParts(body, multipartBoundary(contentType))) {
      if (!UPLOAD_FIELDS.includes(part.name) || fields.has(part.name) || (part.name === "file" && upload)) throw validationFailed("Invalid upload fields");
      if ((part.kind === "file") !== (part.name === "file")) throw validationFailed("Provide a path and file");
      if (part.kind === "file") { upload = await files.upload(user, wb, part.content); continue; }
      if (part.name === "path") pathSegments(part.value); // fail before the file is stored when path comes first
      if (part.name === "expected_version") expectedVersion(part.value);
      fields.set(part.name, part.value);
    }
    const path = fields.get("path"), rawExpected = fields.get("expected_version");
    if (path === undefined || !upload) throw validationFailed("Provide a path and file");
    // 0 is create-only: Files.writeAt refuses an existing file with version_conflict under the workbench lock.
    const expected = rawExpected === undefined ? undefined : expectedVersion(rawExpected);
    const placed = upload;
    upload = undefined; // writeUpload abandons it on failure
    return { path, expected, upload: placed };
  } catch (e) {
    if (upload) await files.discard(upload);
    throw e;
  }
}

/** A multipart `expected_version`: a safe integer ≥ 0, or 422. Shared by the first request and its repeats. */
function expectedVersion(raw: string): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw validationFailed("expected_version must be an integer >= 0");
  return n;
}

/** SHA-256 of a streamed body, failing with 413 past MAX_FILE_BYTES, like a stored file. Nothing is kept. */
async function bodyDigest(body: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) throw new ApiProblem(413, "payload_too_large", "File is too large");
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/**
 * The fields of a repeated upload, for comparison with the first request (`Idempotency-Key`): the file part is hashed
 * as it streams and stored nowhere. The first request's `file` digest is its committed version's SHA-256, the same hash.
 */
async function multipartFields(contentType: string | undefined, body: AsyncIterable<Uint8Array>) {
  const fields = new Map<string, string>();
  let file: string | undefined;
  for await (const part of multipartParts(body, multipartBoundary(contentType))) {
    if (!UPLOAD_FIELDS.includes(part.name) || fields.has(part.name) || (part.name === "file" && file !== undefined)) throw validationFailed("Invalid upload fields");
    if ((part.kind === "file") !== (part.name === "file")) throw validationFailed("Provide a path and file");
    if (part.kind === "file") { file = await bodyDigest(part.content); continue; }
    // Validated exactly as the first request validates them, so an invalid repeat is 422, never a match.
    if (part.name === "path") pathSegments(part.value);
    if (part.name === "expected_version") expectedVersion(part.value);
    fields.set(part.name, part.value);
  }
  const path = fields.get("path"), expected = fields.get("expected_version");
  if (path === undefined || file === undefined) throw validationFailed("Provide a path and file");
  return { path, expected_version: expected === undefined ? undefined : expectedVersion(expected), file };
}

export function registerFileRoutes(v1: FastifyInstance, files: Files, tokens: ContentTokens, idempotency: Idempotency) {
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
    scope.get<W & { Querystring: { q: string; include_shared?: string } }>("/workbenches/:workbenchId/search", { schema: { querystring: object({ q: { type: "string", minLength: 1, maxLength: 200 }, include_shared: { type: "string", enum: ["true", "false"] } }, ["q"]) } }, async req => files.search(req.principal!.id, req.params.workbenchId, req.query.q, undefined, req.query.include_shared === "true"));
    scope.post<W>("/workbenches/:workbenchId/files", { schema: { headers: idempotencyHeaders } }, async (req, reply) => {
      const wrongType = () => validationFailed("Send multipart/form-data with path and file");
      if (!isStream(req.body)) throw wrongType(); // read whole by another parser: nothing left to drain
      const max = MAX_FILE_BYTES + MAX_NON_FILE_BYTES;
      const body = new RequestBody(req.body), { workbenchId } = req.params, contentType = req.headers["content-type"];
      // Idempotency-Key compares workbenchId, path, expected_version and the file's SHA-256 (ticket 38).
      return sendResult(reply, await streamedBody(req, reply, body, max, () => {
        if (!/^multipart\/form-data\b/i.test(contentType ?? "")) throw wrongType();
        refuseOversized(req, max);
        return runIdempotent(idempotency, req, {
          operation: "uploadFile",
          status: 201,
          run: async ({ guard }) => {
            const { version, path, expected } = await writeMultipart(files, req.principal!.id, workbenchId, contentType, body, guard);
            return { body: version, fields: { workbenchId, path, expected_version: expected, file: version.sha256 } };
          },
          fields: async () => ({ workbenchId, ...(await multipartFields(contentType, body)) }),
          target: { workbenchId },
          streamed: true,
          authorize: (target) => files.authorizeWrite(req.principal!.id, String(target.workbenchId)),
        });
      }));
    });
    scope.post<{ Body: { workbench_id: string; parent_id?: string; name: string } }>("/folders", { schema: { body: object({ workbench_id: id, parent_id: id, name }, ["workbench_id", "name"]) } }, async (req, reply) => reply.code(201).send(await files.createFolder(req.principal!.id, req.body.workbench_id, req.body.parent_id, req.body.name)));
    scope.patch<D & { Body: { name?: string; parent_id?: string } }>("/folders/:folderId", { schema: { body: object({ name, parent_id: id }) } }, async req => files.updateFolder(req.principal!.id, req.params.folderId, req.body));
    scope.delete<D>("/folders/:folderId", async (req, reply) => {
      const { grantsRevoked } = await files.deleteFolder(req.principal!.id, req.params.folderId);
      req.auditDetails = { grants_revoked: grantsRevoked };
      return reply.code(204).send();
    });
    // Trash (HC-06): any member lists it; owners and editors restore an entry (optionally under a new name).
    // The body is optional (no body, or `{}`, keeps the original name), so it is checked here rather than by a schema.
    const restoreName = (body: unknown): string | undefined => {
      if (body === undefined) return undefined; // no body at all; an explicit `null` is not a TrashRestoreInput
      if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some(k => k !== "name")) throw validationFailed("The body may only contain name");
      const n = (body as { name?: unknown }).name;
      if (n !== undefined && typeof n !== "string") throw validationFailed("name must be a string");
      return n;
    };
    scope.get<W & { Querystring: { cursor?: string; limit?: string } }>("/workbenches/:workbenchId/trash", { schema: { querystring: object({ cursor: { type: "string", maxLength: 512 }, limit: { type: "string", pattern: "^[0-9]{1,3}$" } }) } }, async req => files.trash(req.principal!.id, req.params.workbenchId, req.query.cursor, req.query.limit === undefined ? undefined : Number(req.query.limit)));
    scope.post<D & { Body: unknown }>("/folders/:folderId/restore", async req => files.restoreDeletedFolder(req.principal!.id, req.params.folderId, restoreName(req.body)));
    scope.post<F & { Body: unknown }>("/files/:fileId/restore", async req => files.restoreDeletedFile(req.principal!.id, req.params.fileId, restoreName(req.body)));
    scope.get<F>("/files/:fileId", async req => files.get(req.principal!.id, req.params.fileId));
    scope.patch<F & { Body: { name?: string; folder_id?: string } }>("/files/:fileId", { schema: { body: object({ name, folder_id: id }) } }, async req => files.updateFile(req.principal!.id, req.params.fileId, req.body));
    scope.delete<F>("/files/:fileId", async (req, reply) => {
      const { grantsRevoked } = await files.deleteFile(req.principal!.id, req.params.fileId);
      req.auditDetails = { grants_revoked: grantsRevoked };
      return reply.code(204).send();
    });
    scope.get<F>("/files/:fileId/versions", async req => files.versions(req.principal!.id, req.params.fileId));
    scope.put<F & { Body: unknown; Headers: { "if-match": string } }>("/files/:fileId/content", { schema: { headers: { type: "object", required: ["if-match"], properties: { ...idempotencyKeyHeader, "if-match": { type: "string", pattern: '^(?:[1-9][0-9]*|"[1-9][0-9]*")$' } } } } }, async (req, reply) => {
      // Only raw bytes: a multipart body here would be stored as a MIME envelope.
      const wrongType = () => new ApiProblem(415, "unsupported_media_type", "Send application/octet-stream");
      if (!isStream(req.body)) throw wrongType(); // read whole by another parser: nothing left to drain
      const expected = Number(req.headers["if-match"].replaceAll('"', ''));
      const body = new RequestBody(req.body);
      const { fileId } = req.params;
      // Idempotency-Key compares fileId, If-Match and the body's SHA-256 (ticket 38).
      return sendResult(reply, await streamedBody(req, reply, body, MAX_FILE_BYTES, () => {
        if (!/^application\/octet-stream\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw wrongType();
        if (!Number.isSafeInteger(expected)) throw validationFailed("Invalid If-Match");
        refuseOversized(req, MAX_FILE_BYTES);
        return runIdempotent(idempotency, req, {
          operation: "saveContent",
          status: 201,
          run: async ({ guard }) => {
            const version = await files.save(req.principal!.id, fileId, expected, body, guard);
            return { body: version, fields: { fileId, "If-Match": expected, body: version.sha256 } };
          },
          fields: async () => ({ fileId, "If-Match": expected, body: await bodyDigest(body) }),
          target: { fileId },
          streamed: true,
          authorize: (target) => files.authorizeFileWrite(req.principal!.id, String(target.fileId)),
        });
      }));
    });
    scope.post<F & { Body: { destination_workbench_id: string; path: string; version?: number } }>("/files/:fileId/copy", { schema: { headers: idempotencyHeaders, body: object({ destination_workbench_id: id, path: { type: "string", maxLength: 4096 }, version: integer(1) }, ["destination_workbench_id", "path"]) } }, async (req, reply) => {
      const { fileId } = req.params, { destination_workbench_id, path, version } = req.body;
      return sendIdempotent(idempotency, req, reply, jsonOperation("copyFile", 201, { fileId, destination_workbench_id, path, version }, { fileId, destination_workbench_id },
        (target) => files.authorizeCopy(req.principal!.id, String(target.fileId), String(target.destination_workbench_id)),
        ({ guard }) => files.copy(req.principal!.id, fileId, destination_workbench_id, path, version, guard)));
    });
    scope.post<V>("/files/:fileId/versions/:versionId/restore", { schema: { headers: idempotencyHeaders } }, async (req, reply) => {
      const { fileId, versionId } = req.params;
      return sendIdempotent(idempotency, req, reply, jsonOperation("restoreVersion", 201, { fileId, versionId }, { fileId },
        (target) => files.authorizeFileWrite(req.principal!.id, String(target.fileId)),
        ({ guard }) => files.restore(req.principal!.id, fileId, versionId, guard)));
    });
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
