import type { AddressInfo } from "node:net";
import { connect, createServer, type Server, type Socket } from "node:net";
import { Writable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { createAgentRunQueue, createRedis } from "../src/agent/redis.ts";
import { DEVELOPMENT_MODEL_POLICY } from "../src/agent-worker/worker.ts";
import { buildApp, clientGone } from "../src/app.ts";
import { createPool, inTransaction } from "../src/db/pool.ts";
import { findUnavailable, isUnavailable, RETRY_AFTER_SECONDS } from "../src/db/unavailable.ts";
import { ApiProblem } from "../src/errors.ts";
import { createDevAuthenticator } from "../src/identity/dev-auth.ts";
import { DEFAULT_STORAGE_POLICY, standaloneThreshold } from "../src/storage/config.ts";
import { S3ObjectStore } from "../src/storage/object-store.ts";
import { Storage } from "../src/storage/storage.ts";
import { freePort } from "../scripts/local-postgres.ts";
import { unique } from "./helpers.ts";

/**
 * A temporary outage answers 503 `internal` retryable with `Retry-After`, not 500 (ticket 6-09): "Database unavailable"
 * when it is known to be PostgreSQL's, "Service temporarily unavailable" for a socket error any dependency can raise.
 */

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });
function sqlState(code: string, message = "server says no"): pg.DatabaseError {
  const e = new pg.DatabaseError(message, message.length, "error");
  e.code = code;
  return e;
}

/** Every shape that means "a backing service can't serve now". */
const UNAVAILABLE: Array<[string, Error]> = [
  ["ECONNREFUSED", withCode("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")],
  ["ECONNRESET", withCode("read ECONNRESET", "ECONNRESET")],
  ["ETIMEDOUT", withCode("connect ETIMEDOUT 10.0.0.1:5432", "ETIMEDOUT")],
  ["ENOTFOUND", withCode("getaddrinfo ENOTFOUND postgres", "ENOTFOUND")],
  ["EAI_AGAIN", withCode("getaddrinfo EAI_AGAIN postgres", "EAI_AGAIN")],
  ["Connection terminated unexpectedly", new Error("Connection terminated unexpectedly")],
  ["Connection terminated due to connection timeout", new Error("Connection terminated due to connection timeout")],
  ["Connection terminated", new Error("Connection terminated")],
  ["a client that already failed", new Error("Client has encountered a connection error and is not queryable")],
  ["the pool's connect timeout", new Error("timeout exceeded when trying to connect")],
  ["SQLSTATE 08000 connection_exception", sqlState("08000")],
  ["SQLSTATE 08003 connection_does_not_exist", sqlState("08003")],
  ["SQLSTATE 08006 connection_failure", sqlState("08006")],
  ["SQLSTATE 08001 sqlclient_unable_to_establish_sqlconnection", sqlState("08001")],
  ["SQLSTATE 08004 sqlserver_rejected_establishment_of_sqlconnection", sqlState("08004")],
  ["SQLSTATE 08P01 protocol_violation", sqlState("08P01")],
  ["SQLSTATE 57P01 admin_shutdown", sqlState("57P01", "terminating connection due to administrator command")],
  ["SQLSTATE 57P02 crash_shutdown", sqlState("57P02")],
  ["SQLSTATE 57P03 cannot_connect_now", sqlState("57P03", "the database system is starting up")],
  ["SQLSTATE 53300 too_many_connections", sqlState("53300", "sorry, too many clients already")],
  ["an AggregateError of refused addresses (Node's happy eyeballs)", Object.assign(new AggregateError([withCode("connect ECONNREFUSED ::1:5432", "ECONNREFUSED"), withCode("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")], ""), { code: "ECONNREFUSED" })],
  ["an error caused by one", new Error("query failed", { cause: withCode("read ECONNRESET", "ECONNRESET") })],
];

/** Shapes that are bugs or ordinary refusals: they stay 500. */
const NOT_UNAVAILABLE: Array<[string, unknown]> = [
  ["a thrown Error", new Error("boom")],
  ["a TypeError", new TypeError("Cannot read properties of undefined (reading 'id')")],
  ["SQLSTATE 23505 unique_violation", sqlState("23505")],
  ["SQLSTATE 42P01 undefined_table", sqlState("42P01")],
  ["SQLSTATE 28P01 invalid_password", sqlState("28P01")],
  ["SQLSTATE 57014 query_canceled", sqlState("57014")],
  ["SQLSTATE 53100 disk_full", sqlState("53100")],
  ["a pool used after end", new Error("Cannot use a pool after calling end on the pool")],
  ["an unrelated socket code", withCode("write EPIPE", "EPIPE")],
  ["an ApiProblem", new ApiProblem(500, "internal", "Internal error")],
  ["an Error mentioning a connection later in its message", new Error("bad input: Connection terminated")],
  ["a plain object with a matching code", { code: "ECONNREFUSED", message: "connect ECONNREFUSED" }],
  ["undefined", undefined],
  ["a string", "ECONNREFUSED"],
];

/** Socket codes don't say which service failed; SQLSTATEs and node-postgres messages do. */
const isSocketShape = (name: string) => /^(E[A-Z_]+|an AggregateError|an error caused)/.test(name);

describe("findUnavailable", () => {
  for (const [name, e] of UNAVAILABLE) {
    it(`matches ${name}${isSocketShape(name) ? " (any dependency)" : " (PostgreSQL)"}`, () => {
      expect(isUnavailable(e)).toBe(true);
      expect(findUnavailable(e)?.database).toBe(!isSocketShape(name));
    });
  }
  for (const [name, e] of NOT_UNAVAILABLE) it(`does not match ${name}`, () => expect(isUnavailable(e)).toBe(false));

  it("returns the wrapped error that matched, not the wrapper", () => {
    const refused = withCode("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED");
    expect(findUnavailable(new Error("Could not connect to postgres://u:secret@h/db", { cause: refused }))?.error).toBe(refused);
    const terminated = new Error("Connection terminated unexpectedly");
    expect(findUnavailable(new AggregateError([new Error("other"), terminated], "both failed"))).toEqual({ error: terminated, database: true, log: { reason: "postgres connection terminated" } });
  });

  describe("against real node-postgres failures", () => {
    let server: Server;
    let port: number;
    let mode: "silent" | "reset" = "silent";
    const sockets = new Set<Socket>();
    beforeAll(async () => {
      server = createServer((s) => {
        sockets.add(s);
        s.on("close", () => sockets.delete(s));
        s.on("error", () => undefined);
        if (mode === "reset") s.resetAndDestroy();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as { port: number }).port;
    });
    afterAll(async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    });

    const failureOf = async (pool: pg.Pool) => {
      pool.on("error", () => undefined);
      try {
        return await pool.query("SELECT 1").then(() => undefined, (e: unknown) => e);
      } finally {
        await pool.end().catch(() => undefined);
      }
    };

    it("matches a refused connection", async () => {
      const e = await failureOf(new pg.Pool({ connectionString: `postgres://arp@127.0.0.1:${await freePort()}/none` }));
      expect(isUnavailable(e)).toBe(true);
    });
    it("matches the pool's connect timeout against a server that never answers", async () => {
      mode = "silent";
      const e = await failureOf(new pg.Pool({ connectionString: `postgres://arp@127.0.0.1:${port}/none`, connectionTimeoutMillis: 200 }));
      expect(e).toBeInstanceOf(Error);
      expect(isUnavailable(e)).toBe(true);
    });
    it("matches a connection the server resets", async () => {
      mode = "reset";
      const e = await failureOf(new pg.Pool({ connectionString: `postgres://arp@127.0.0.1:${port}/none` }));
      expect(e).toBeInstanceOf(Error);
      expect(isUnavailable(e)).toBe(true);
    });
  });
});

/** A log sink: Fastify's JSON lines, parsed. */
function captureLogs() {
  const lines: Array<{ level: number; msg?: string } & Record<string, unknown>> = [];
  let raw = "";
  const stream = new Writable({
    write(chunk, _enc, done) {
      raw += String(chunk);
      for (const line of String(chunk).split("\n")) if (line.trim()) lines.push(JSON.parse(line));
      done();
    },
  });
  return { lines, raw: () => raw, logger: { level: "info", stream } };
}

type Injected = { statusCode: number; headers: Record<string, unknown>; json: () => unknown };
const DATABASE = "Database unavailable";
const SERVICE = "Service temporarily unavailable";

function expectUnavailable(res: Injected, message: string) {
  expect(res.statusCode).toBe(503);
  expect(res.headers["retry-after"]).toBe(String(RETRY_AFTER_SECONDS));
  expect(res.json()).toEqual({ code: "internal", message, request_id: res.headers["x-request-id"], retryable: true });
}

describe("an API route while a backing service is unavailable", () => {
  const redis = createRedis(inject("redisUrl"), "test-db-unavailable");
  const agentQueue = createAgentRunQueue(redis);
  afterAll(async () => {
    await agentQueue.close();
    redis.disconnect();
  });

  /** The real app on `pool`, with the dev authenticator (which reads the database on every request). */
  async function withApp(pool: pg.Pool, fn: (app: ReturnType<typeof buildApp>, logs: ReturnType<typeof captureLogs>) => Promise<void>, storage?: Storage) {
    const logs = captureLogs();
    const app = buildApp({ pool, redis, agentQueue, authenticate: createDevAuthenticator(pool, undefined), modelPolicy: DEVELOPMENT_MODEL_POLICY, logger: logs.logger, ...(storage ? { storage } : {}) });
    try {
      await fn(app, logs);
    } finally {
      await app.close();
      await pool.end().catch(() => undefined);
    }
  }

  it("answers 503 retryable with Retry-After when PostgreSQL is unreachable, and logs at warn without the connection string", async () => {
    const secret = "s3cret-db-password";
    await withApp(createPool(`postgres://arp:${secret}@127.0.0.1:${await freePort()}/arp_unreachable`), async (app, logs) => {
      // A refused socket doesn't say which service refused, so routes name no service; /healthz asks only PostgreSQL.
      for (const url of ["/api/v1/me", "/api/v1/workbenches"]) expectUnavailable(await app.inject({ method: "GET", url, headers: { "x-dev-user": "outage-user" } }), SERVICE);
      expectUnavailable(await app.inject({ method: "GET", url: "/healthz" }), DATABASE);

      const warnings = logs.lines.filter((l) => l.level === 40);
      expect(warnings.map((l) => l.msg)).toEqual(["dependency unavailable", "dependency unavailable", "health check failed"]);
      expect(warnings[0]).toMatchObject({ unavailable: { code: "ECONNREFUSED" } });
      expect(logs.lines.filter((l) => l.level >= 50)).toEqual([]);
      expect(logs.raw()).not.toContain(secret);
      expect(logs.raw()).not.toContain("arp_unreachable");
    });
  });

  for (const [name, e] of UNAVAILABLE) {
    const message = isSocketShape(name) ? SERVICE : DATABASE;
    it(`answers 503 "${message}" when a query fails with ${name}`, async () => {
      const pool = createPool("postgres://arp@127.0.0.1:1/none");
      vi.spyOn(pool, "query").mockImplementation((() => Promise.reject(e)) as never);
      await withApp(pool, async (app, logs) => {
        expectUnavailable(await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-dev-user": "outage-user" } }), message);
        expectUnavailable(await app.inject({ method: "GET", url: "/healthz" }), DATABASE);
        expect(logs.lines.filter((l) => l.level === 40).map((l) => l.msg)).toEqual([message === DATABASE ? "database unavailable" : "dependency unavailable", "health check failed"]);
        expect(logs.lines.filter((l) => l.level >= 50)).toEqual([]);
      });
    });
  }

  const refused = withCode("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED");
  const wrappers: Array<[string, Error]> = [
    ["a wrapping error's message", new Error("Could not connect to postgres://u:secret@h/db", { cause: refused })],
    ["a wrapper that carries the same code", Object.assign(new Error("Could not connect to postgres://u:secret@h/db", { cause: refused }), { code: "ECONNREFUSED" })],
  ];
  for (const [name, wrapped] of wrappers) {
    it(`logs only the allowlisted code and a fixed description, never ${name}`, async () => {
      const pool = createPool("postgres://arp@127.0.0.1:1/none");
      vi.spyOn(pool, "query").mockImplementation((() => Promise.reject(wrapped)) as never);
      await withApp(pool, async (app, logs) => {
        expectUnavailable(await app.inject({ method: "GET", url: "/api/v1/me", headers: { "x-dev-user": "outage-user" } }), SERVICE);
        expectUnavailable(await app.inject({ method: "GET", url: "/healthz" }), DATABASE);
        expect(logs.lines.filter((l) => l.level === 40).map((l) => l.unavailable)).toEqual([
          { code: "ECONNREFUSED", reason: "connection failed" },
          { code: "ECONNREFUSED", reason: "connection failed" },
        ]);
        expect(logs.raw()).not.toContain("secret");
      });
    });
  }

  it("the pool's own log lines carry no error message either", () => {
    const pool = createPool("postgres://arp@127.0.0.1:1/none");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      pool.emit("error", Object.assign(new Error("Could not connect to postgres://u:secret@h/db"), { code: "ECONNREFUSED" }), undefined as never);
      pool.emit("error", new Error("postgres://u:secret@h/db: something else"), undefined as never);
      expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { level: "error", msg: "postgres pool error", code: "ECONNREFUSED", reason: "connection failed" },
        { level: "error", msg: "postgres pool error", reason: "unclassified error" },
      ]);
    } finally {
      error.mockRestore();
      void pool.end();
    }
  });

  for (const [name, e] of NOT_UNAVAILABLE.filter(([, e]) => e instanceof Error && !(e instanceof ApiProblem))) {
    it(`still answers 500 without retryable when a query fails with ${name}`, async () => {
      const pool = createPool("postgres://arp@127.0.0.1:1/none");
      vi.spyOn(pool, "query").mockImplementation((() => Promise.reject(e)) as never);
      await withApp(pool, async (app, logs) => {
        for (const url of ["/api/v1/me", "/healthz"]) {
          const res = await app.inject({ method: "GET", url, headers: { "x-dev-user": "bug-user" } });
          expect(res.statusCode).toBe(500);
          expect(res.headers["retry-after"]).toBeUndefined();
          expect(res.json()).toEqual({ code: "internal", message: "Internal error", request_id: res.headers["x-request-id"] });
        }
        expect(logs.lines.filter((l) => l.level === 50).map((l) => l.msg)).toEqual(["unhandled error", "unhandled error"]);
      });
    });
  }

  it("still answers 500 without retryable when a route throws an ordinary Error", async () => {
    const pool = createPool("postgres://arp@127.0.0.1:1/none");
    const logs = captureLogs();
    const app = buildApp({ pool, redis, agentQueue, authenticate: async () => ({ id: "u", display_name: "u", is_platform_admin: false }), modelPolicy: DEVELOPMENT_MODEL_POLICY, logger: logs.logger });
    app.get("/api/v1/test-bug", async () => {
      throw new Error("an ordinary bug");
    });
    try {
      const res = await app.inject({ method: "GET", url: "/api/v1/test-bug" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ code: "internal", message: "Internal error", request_id: res.headers["x-request-id"] });
    } finally {
      await app.close();
      await pool.end();
    }
  });

  it("survives a checked-out client losing its connection mid-transaction, and answers 503", async () => {
    const uncaught: unknown[] = [];
    let clientErrored = () => {};
    const onUncaught = (e: unknown) => {
      uncaught.push(e);
      clientErrored(); // without a listener the throw also stops the client from emitting `end`
    };
    process.on("uncaughtException", onUncaught);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const killer = new pg.Client({ connectionString: inject("databaseUrl") });
    await killer.connect();
    const pool = createPool(inject("databaseUrl"));
    try {
      await withApp(pool, async (app) => {
        const lost = new Promise<void>((resolve) => (clientErrored = resolve));
        app.post("/api/v1/test-terminated-transaction", async () => inTransaction(pool, async (client) => {
          // Not an `error` listener of its own, which would hide the crash this test is about: `end` follows `error`.
          client.once("end", () => clientErrored());
          const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          // Killed while idle in the transaction: no query is in flight, so node-postgres emits `error` on the client.
          await killer.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
          await lost;
          if (uncaught.length) throw new Error("the lost connection was an uncaught exception");
          await client.query("SELECT 1");
          return { unreachable: true };
        }));
        const res = await app.inject({ method: "POST", url: "/api/v1/test-terminated-transaction" });
        expect(uncaught).toEqual([]);
        expectUnavailable(res, DATABASE);
        // Give a late `error` event a turn to surface as an uncaught exception.
        await new Promise((resolve) => setTimeout(resolve, 100));
        // The pool still serves after the dead client was discarded.
        expect((await pool.query<{ one: number }>("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
      });
      expect(uncaught).toEqual([]);
      const warnings = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      expect(warnings.map((w) => w.msg)).toContain("postgres client lost its connection");
      // Allowlisted code and fixed description only, never the error's message.
      for (const w of warnings) expect(Object.keys(w).sort()).toEqual(expect.arrayContaining(["level", "msg", "reason"]));
      for (const w of warnings) expect(w).not.toHaveProperty("message");
    } finally {
      process.off("uncaughtException", onUncaught);
      warn.mockRestore();
      await killer.end();
    }
  });

  it("doesn't call a client that aborted its upload an outage", async () => {
    const pool = createPool(inject("databaseUrl"));
    await withApp(pool, async (app, logs) => {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const port = (app.server.address() as AddressInfo).port;
      const as = unique("aborting");
      const wb = await fetch(`http://127.0.0.1:${port}/api/v1/workbenches`, { method: "POST", headers: { "x-dev-user": as, "content-type": "application/json" }, body: JSON.stringify({ name: unique("wb") }) });
      const workbenchId = ((await wb.json()) as { id: string }).id;
      // A multipart upload that announces 1 MiB, sends part of the file, then drops the connection: the body iterator
      // rejects with ECONNRESET ("aborted").
      const boundary = "abort-boundary";
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="path"\r\n\r\n/aborted.bin\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="aborted.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      const socket = connect(port, "127.0.0.1");
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      socket.write(`POST /api/v1/workbenches/${workbenchId}/files HTTP/1.1\r\nHost: 127.0.0.1\r\nx-dev-user: ${as}\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${1024 * 1024}\r\n\r\n${head}`);
      socket.write(Buffer.alloc(64 * 1024));
      await new Promise((resolve) => setTimeout(resolve, 100));
      socket.destroy();
      // The request's failure is handled as before this ticket (500, logged at error), not as a dependency outage.
      for (let i = 0; i < 100 && !logs.lines.some((l) => l.msg === "unhandled error"); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(logs.lines.filter((l) => l.msg === "unhandled error").map((l) => (l.err as { code?: string }).code)).toEqual(["ECONNRESET"]);
      expect(logs.lines.filter((l) => l.level === 40)).toEqual([]);
    });
  });

  it("tells a client that went away from one whose body was read to its end", () => {
    const raw = (fields: { aborted: boolean; destroyed: boolean; socket: { destroyed: boolean } | null }) => ({ raw: fields }) as unknown as Parameters<typeof clientGone>[0];
    expect(clientGone(raw({ aborted: false, destroyed: true, socket: { destroyed: false } }))).toBe(false); // body fully read
    expect(clientGone(raw({ aborted: false, destroyed: false, socket: { destroyed: false } }))).toBe(false);
    expect(clientGone(raw({ aborted: true, destroyed: true, socket: { destroyed: true } }))).toBe(true);
    expect(clientGone(raw({ aborted: false, destroyed: true, socket: { destroyed: true } }))).toBe(true);
  });

  it("names no service when the object store refuses a large upload", async () => {
    const closed = await freePort();
    const s3 = new S3Client({ endpoint: `http://127.0.0.1:${closed}`, region: "us-east-1", forcePathStyle: true, maxAttempts: 1, credentials: { accessKeyId: "test", secretAccessKey: "test" } });
    const pool = createPool(inject("databaseUrl"));
    const store = new S3ObjectStore({ bucket: "refused", region: "us-east-1", endpoint: `http://127.0.0.1:${closed}`, forcePathStyle: true }, s3);
    await withApp(pool, async (app, logs) => {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
      const as = unique("s3-outage");
      const wb = await fetch(`${base}/api/v1/workbenches`, { method: "POST", headers: { "x-dev-user": as, "content-type": "application/json" }, body: JSON.stringify({ name: unique("wb") }) });
      expect(wb.status).toBe(201);
      const form = new FormData();
      form.set("path", "/large.bin");
      // Above the standalone threshold, so the bytes go straight to the object store rather than staging.
      form.set("file", new Blob([new Uint8Array(standaloneThreshold(DEFAULT_STORAGE_POLICY) + 1024)]), "large.bin");
      const res = await fetch(`${base}/api/v1/workbenches/${((await wb.json()) as { id: string }).id}/files`, { method: "POST", headers: { "x-dev-user": as }, body: form });
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe(String(RETRY_AFTER_SECONDS));
      expect(await res.json()).toEqual({ code: "internal", message: SERVICE, request_id: res.headers.get("x-request-id"), retryable: true });
      expect(logs.lines.filter((l) => l.level === 40).map((l) => [l.msg, (l.unavailable as { code?: string }).code])).toEqual([["dependency unavailable", "ECONNREFUSED"]]);
      expect(logs.lines.filter((l) => l.level >= 50)).toEqual([]);
    }, new Storage(pool, store, DEFAULT_STORAGE_POLICY));
    s3.destroy();
  });
});
