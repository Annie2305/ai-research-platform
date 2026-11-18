import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";

/**
 * The replaceable object-storage adapter (AR-8.13). Only `src/storage` uses it. Keys are physical placement only;
 * nothing outside storage (lineage, API responses, tools) ever sees one (AR-8.15).
 */
export interface ObjectStore {
  put(key: string, bytes: Buffer): Promise<void>;
  /** Whole object, or `length` bytes from `offset` (a ranged GET, AR-8.10). Throws `ObjectNotFound` when missing. */
  get(key: string, range?: { offset: number; length: number }): Promise<Buffer>;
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
  async get(key: string, range?: { offset: number; length: number }) {
    checkKey(key);
    if (range && range.length === 0) return Buffer.alloc(0); // an empty range is not expressible as an HTTP Range
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: key, ...(range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {}) }));
      return Buffer.from(await res.Body!.transformToByteArray());
    } catch (e) {
      if ((e as { name?: string }).name === "NoSuchKey" || (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) throw new ObjectNotFound(key);
      throw e;
    }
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
