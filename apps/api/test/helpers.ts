import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { inject } from "vitest";
import { buildApp } from "../src/app.ts";
import { createPool } from "../src/db/pool.ts";
import { createDevAuthenticator } from "../src/identity/dev-auth.ts";

/** Each test makes its own uniquely named users and workbenches and never depends on test order. */
export const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export interface TestServer {
  app: FastifyInstance;
  pool: pg.Pool;
  base: string;
  close: () => Promise<void>;
}

/** The real app on a real port against the run's PostgreSQL database. No default dev user. */
export async function startServer(): Promise<TestServer> {
  const pool = createPool(inject("databaseUrl"));
  const app = buildApp({ pool, authenticate: createDevAuthenticator(pool, undefined) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    app,
    pool,
    base,
    close: async () => {
      await app.close();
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
