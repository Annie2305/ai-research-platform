import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand, type CompletedPart, type S3ClientConfig,
} from "@aws-sdk/client-s3";

/**
 * The replaceable object-storage adapter (AR-8.13). Only `src/storage` uses it. Keys are physical placement only;
 * nothing outside storage (lineage, API responses, tools) ever sees one (AR-8.15).
 */
export interface ObjectStore {
  put(key: string, bytes: Buffer): Promise<void>;
  /** Stores everything `source` yields without holding it all in memory (at most one part buffer, audit #2).
   * A failing `source` fails the put, and nothing is stored under `key`. */
  putStream(key: string, source: AsyncIterable<Uint8Array>): Promise<void>;
  /** Whole object, or `length` bytes from `offset` (a ranged GET, AR-8.10). Throws `ObjectNotFound` when missing. */
  get(key: string, range?: { offset: number; length: number }): Promise<Buffer>;
  /** Like `get`, as a stream of chunks, so a caller can hash a large object without holding it. */
  getStream(key: string, range?: { offset: number; length: number }): Promise<AsyncIterable<Uint8Array>>;
  /** Idempotent: deleting a missing key succeeds. */
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export class ObjectNotFound extends Error {
  override name = "ObjectNotFound";
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9/._-]*$/;
function checkKey(key: string) {
  if (!KEY.test(key) || key.split("/").some(p => p === "" || p === "." || p === "..")) throw new Error("invalid object key");
}

/** Multipart part size for streamed uploads: S3's minimum is 5 MiB; 8 MiB keeps a 50 MiB file to 7 parts. */
export const S3_PART_BYTES = 8 * 1024 * 1024;
const notFound404 = (e: unknown) => (e as { name?: string }).name === "NoSuchKey" || (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404;

export interface S3StoreConfig { bucket: string; region: string; endpoint?: string; forcePathStyle: boolean }

/** Company S3 or any S3-compatible store (MinIO in Compose). Credentials come from the SDK's default provider chain. */
export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  constructor(private readonly config: S3StoreConfig, client?: S3Client) {
    // Bounded requests: a stalled store must fail the pack (and retry next pass), never hang it.
    const options: S3ClientConfig = { region: config.region, forcePathStyle: config.forcePathStyle, maxAttempts: 3, requestHandler: { connectionTimeout: 5_000, requestTimeout: 60_000 } };
    if (config.endpoint) options.endpoint = config.endpoint;
    this.client = client ?? new S3Client(options);
  }
  async put(key: string, bytes: Buffer) {
    checkKey(key);
    await this.client.send(new PutObjectCommand({ Bucket: this.config.bucket, Key: key, Body: bytes, ContentLength: bytes.length, ContentType: "application/octet-stream" }));
  }
  /** One PUT when the source fits in a part; otherwise a multipart upload, aborted if the source or a part fails.
   * A process killed mid-upload leaves an incomplete multipart upload, which only a bucket lifecycle rule
   * (AbortIncompleteMultipartUpload) removes; it never becomes an object, so orphan GC has nothing to find. */
  async putStream(key: string, source: AsyncIterable<Uint8Array>) {
    checkKey(key);
    const Bucket = this.config.bucket;
    // Chunks are copied into one part buffer, so a fragmented body never pins its many small chunk views.
    let part = Buffer.allocUnsafe(S3_PART_BYTES), size = 0, uploadId: string | undefined;
    const parts: CompletedPart[] = [];
    const flush = async () => {
      const Body = part.subarray(0, size);
      uploadId ??= (await this.client.send(new CreateMultipartUploadCommand({ Bucket, Key: key, ContentType: "application/octet-stream" }))).UploadId!;
      const PartNumber = parts.length + 1;
      const { ETag } = await this.client.send(new UploadPartCommand({ Bucket, Key: key, UploadId: uploadId, PartNumber, Body, ContentLength: Body.length }));
      parts.push({ PartNumber, ETag });
      part = Buffer.allocUnsafe(S3_PART_BYTES); // the sent buffer is the SDK's until the request is done
      size = 0;
    };
    try {
      for await (const chunk of source) {
        for (let at = 0; at < chunk.length;) {
          const n = Math.min(chunk.length - at, S3_PART_BYTES - size);
          part.set(chunk.subarray(at, at + n), size);
          size += n;
          at += n;
          if (size === S3_PART_BYTES) await flush();
        }
      }
      if (!uploadId) return await this.put(key, part.subarray(0, size));
      if (size) await flush();
      await this.client.send(new CompleteMultipartUploadCommand({ Bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts } }));
    } catch (e) {
      if (uploadId) await this.client.send(new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId: uploadId })).catch(() => {});
      throw e;
    }
  }
  private async getObject(key: string, range?: { offset: number; length: number }) {
    checkKey(key);
    try {
      return await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: key, ...(range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {}) }));
    } catch (e) {
      if (notFound404(e)) throw new ObjectNotFound(key);
      throw e;
    }
  }
  async get(key: string, range?: { offset: number; length: number }) {
    if (range && range.length === 0) { checkKey(key); return Buffer.alloc(0); } // an empty range is not expressible as an HTTP Range
    const res = await this.getObject(key, range);
    const bytes = await res.Body!.transformToByteArray();
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  async getStream(key: string, range?: { offset: number; length: number }): Promise<AsyncIterable<Uint8Array>> {
    if (range && range.length === 0) { checkKey(key); return (async function* () {})(); }
    return (await this.getObject(key, range)).Body as Readable;
  }
  async delete(key: string) {
    checkKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
  }
  async list(prefix: string) {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(new ListObjectsV2Command({ Bucket: this.config.bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of res.Contents ?? []) if (o.Key) keys.push(o.Key);
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }
}

/**
 * A directory standing in for S3, for local development and tests without an S3-compatible store. Writes are atomic
 * (temporary file, fsync, rename). Refused outside `local`/`ci` (story 75: no host-path dependencies in production).
 */
export class FilesystemObjectStore implements ObjectStore {
  private readonly root: string;
  constructor(root: string) { this.root = resolve(root); }
  private path(key: string) {
    checkKey(key);
    const p = resolve(this.root, ...key.split("/"));
    if (!p.startsWith(this.root + sep)) throw new Error("invalid object key");
    return p;
  }
  async put(key: string, bytes: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${randomUUID()}.tmp`;
    const fh = await open(tmp, "w");
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally { await fh.close(); }
    await rename(tmp, p);
  }
  async putStream(key: string, source: AsyncIterable<Uint8Array>) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${randomUUID()}.tmp`;
    const fh = await open(tmp, "w");
    try {
      for await (const chunk of source) await fh.write(chunk);
      await fh.sync();
    } catch (e) {
      await fh.close();
      await rm(tmp, { force: true });
      throw e;
    }
    await fh.close();
    await rename(tmp, p);
  }
  async getStream(key: string, range?: { offset: number; length: number }): Promise<AsyncIterable<Uint8Array>> {
    const p = this.path(key);
    if (range && range.length === 0) return (async function* () {})();
    const fh = await open(p, "r").catch((e: NodeJS.ErrnoException) => { throw e.code === "ENOENT" ? new ObjectNotFound(key) : e; });
    return createReadStream("", { fd: fh, ...(range ? { start: range.offset, end: range.offset + range.length - 1 } : {}) });
  }
  async get(key: string, range?: { offset: number; length: number }) {
    const p = this.path(key);
    try {
      if (!range) return await readFile(p);
      const fh = await open(p, "r");
      try {
        const buf = Buffer.alloc(range.length);
        const { bytesRead } = await fh.read(buf, 0, range.length, range.offset);
        return buf.subarray(0, bytesRead);
      } finally { await fh.close(); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ObjectNotFound(key);
      throw e;
    }
  }
  async delete(key: string) { await rm(this.path(key), { force: true }); }
  async list(prefix: string) {
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
        throw e;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (!e.name.endsWith(".tmp")) out.push(relative(this.root, full).split(sep).join("/"));
      }
    };
    await walk(this.root);
    return out.filter(k => k.startsWith(prefix)).sort();
  }
}
