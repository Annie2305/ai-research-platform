import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVELOPMENT_MODEL_POLICY } from "../src/agent-worker/worker.ts";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { inject } from "vitest";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { createAgentRunQueue, createRedis, type AgentRunJob } from "../src/agent/redis.ts";
import { buildApp, type AppDeps } from "../src/app.ts";
import { createPool } from "../src/db/pool.ts";
import { createDevAuthenticator } from "../src/identity/dev-auth.ts";
import { DEFAULT_STORAGE_POLICY } from "../src/storage/config.ts";
import { configureStorage } from "../src/storage/default.ts";
import { FilesystemObjectStore, S3ObjectStore, type ObjectStore } from "../src/storage/object-store.ts";

/** The run's object store (global setup); every test file that uses the helpers stores bytes there. */
export function testObjectStore(): ObjectStore {
  const o = inject("objectStore");
  return o.kind === "s3" ? new S3ObjectStore({ bucket: o.bucket, region: o.region, endpoint: o.endpoint, forcePathStyle: true }) : new FilesystemObjectStore(o.root);
}
/** Environment for spawned processes (workers) so they share the run's object store. */
export function testObjectStoreEnv(): Record<string, string> {
  const o = inject("objectStore");
  return o.kind === "s3"
    ? { STORAGE_BACKEND: "s3", S3_BUCKET: o.bucket, S3_REGION: o.region, S3_ENDPOINT: o.endpoint, S3_FORCE_PATH_STYLE: "true" }
    : { STORAGE_BACKEND: "filesystem", STORAGE_FS_ROOT: o.root };
}
/** A separate store (own directory or bucket) for tests that run a job-worker against their own database. */
export async function isolatedObjectStore(): Promise<{ store: ObjectStore; env: Record<string, string>; cleanup: () => Promise<void> }> {
  const o = inject("objectStore");
  if (o.kind === "s3") {
    const { CreateBucketCommand, S3Client } = await import("@aws-sdk/client-s3");
    const bucket = `${o.bucket}-iso-${Math.random().toString(36).slice(2, 8)}`;
    const client = new S3Client({ endpoint: o.endpoint, region: o.region, forcePathStyle: true });
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    client.destroy();
    return {
      store: new S3ObjectStore({ bucket, region: o.region, endpoint: o.endpoint, forcePathStyle: true }),
      env: { STORAGE_BACKEND: "s3", S3_BUCKET: bucket, S3_REGION: o.region, S3_ENDPOINT: o.endpoint, S3_FORCE_PATH_STYLE: "true" },
      cleanup: async () => {},
    };
  }
  const root = mkdtempSync(join(tmpdir(), "arp-api-test-objects-iso-"));
  return { store: new FilesystemObjectStore(root), env: { STORAGE_BACKEND: "filesystem", STORAGE_FS_ROOT: root }, cleanup: async () => rmSync(root, { recursive: true, force: true }) };
}
configureStorage({ store: testObjectStore(), policy: DEFAULT_STORAGE_POLICY });

/** Each test makes its own uniquely named users and workbenches and never depends on test order. */
export const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export interface TestServer {
  app: FastifyInstance;
  pool: pg.Pool;
  redis: Redis;
  agentQueue: Queue<AgentRunJob>;
  base: string;
  close: () => Promise<void>;
}

/**
 * The real app on a real port against the run's PostgreSQL database (or `databaseUrl`, a test's own migrated one) and
 * Redis. No default dev user.
 */
export async function startServer({ databaseUrl, ...options }: Pick<AppDeps, "libraryCaps" | "storage" | "logger" | "idempotency"> & { databaseUrl?: string } = {}): Promise<TestServer> {
  const pool = createPool(databaseUrl ?? inject("databaseUrl"));
  const redis = createRedis(inject("redisUrl"), "test-api");
  const queueConnection = createRedis(inject("redisUrl"), "test-api-queue");
  const agentQueue = createAgentRunQueue(queueConnection);
  const app = buildApp({ pool, redis, agentQueue, authenticate: createDevAuthenticator(pool, undefined), modelPolicy: DEVELOPMENT_MODEL_POLICY, ...options });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    app,
    pool,
    redis,
    agentQueue,
    base,
    close: async () => {
      await app.close();
      await agentQueue.close();
      queueConnection.disconnect();
      redis.disconnect();
      await pool.end();
    },
  };
}

export interface CallOptions {
  as?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

export async function call(base: string, method: string, path: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.as) headers["x-dev-user"] = opts.as;
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] ??= "application/json";
  } else if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  }
  const res = await fetch(base + path, { method, headers, body });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? (JSON.parse(text) as any) : undefined };
}

export interface SseEvent {
  id: string | null;
  event: { type: string; run_id: string; data?: Record<string, any> };
}

/**
 * Reads an SSE response until the server ends it, `stop` returns true (the client then disconnects), or the timeout.
 * Returns the parsed events and whether the server closed the stream.
 */
export async function readSse(
  url: string,
  opts: { as?: string; lastEventId?: string; stop?: (events: SseEvent[]) => boolean; timeoutMs?: number } = {},
): Promise<{ status: number; headers: Headers; events: SseEvent[]; serverClosed: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15_000);
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (opts.as) headers["x-dev-user"] = opts.as;
  if (opts.lastEventId !== undefined) headers["last-event-id"] = opts.lastEventId;
  const events: SseEvent[] = [];
  let serverClosed = false;
  const res = await fetch(url, { headers, signal: controller.signal });
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    return { status: res.status, headers: res.headers, events, serverClosed: true };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        serverClosed = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      let stopped = false;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let id: string | null = null;
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) id = line.slice(4);
          else if (line.startsWith("data: ")) data.push(line.slice(6));
        }
        if (data.length) events.push({ id, event: JSON.parse(data.join("\n")) });
        if (opts.stop?.(events)) {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
    }
  } catch (e) {
    if (!controller.signal.aborted) throw e;
  } finally {
    clearTimeout(timer);
    controller.abort(); // disconnect (a no-op if the server already ended the response)
  }
  return { status: res.status, headers: res.headers, events, serverClosed };
}

/** Polls `fn` until it returns a truthy value. */
export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}
