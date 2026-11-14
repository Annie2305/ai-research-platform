import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * Audit 2026-11-14 #8, checked on the real backend (ticket 14): a JSON body that isn't an object, a body that isn't
 * JSON, or an empty JSON body is a client error (4xx with the error envelope), never 500, on every route that takes a body.
 * The caller is a Platform Admin who owns the workbench, so authorisation never hides a handler that would crash.
 */

const ADMIN = unique("platform-admin-t14");
let s: TestServer;
let workbenchId: string;
let sessionId: string;
let itemId: string;

const req = (method: string, path: string, opts?: Parameters<typeof call>[3]) => call(s.base, method, path, opts);

beforeAll(async () => {
  s = await startServer();
  await req("GET", "/api/v1/me", { as: ADMIN });
  await s.pool.query("UPDATE users SET is_platform_admin = true WHERE identity_provider_id = $1", [`dev:${ADMIN}`]);
  const wb = await req("POST", "/api/v1/workbenches", { as: ADMIN, body: { name: unique("WB") } });
  expect(wb.status).toBe(201);
  workbenchId = wb.json.id;
  await ensureDevelopmentConfig(s.pool, workbenchId, null);
  const session = await req("POST", "/api/v1/sessions", { as: ADMIN, body: { workbench_id: workbenchId } });
  expect(session.status).toBe(201);
  sessionId = session.json.id;
  const item = await req("POST", `/api/v1/workbenches/${workbenchId}/library/items`, {
    as: ADMIN,
    body: { kind: "prompt", name: unique("prompt"), description: "probe", version: "1.0.0", prompt_kind: "system", body: "Be brief." },
  });
  expect(item.status, JSON.stringify(item.json)).toBe(201);
  itemId = item.json.item_id;
});
afterAll(async () => {
  await s.close();
});

const routes = (): [method: string, path: string, headers?: Record<string, string>][] => [
  ["POST", "/api/v1/workbenches"],
  ["PATCH", `/api/v1/workbenches/${workbenchId}`],
  ["POST", "/api/v1/sessions"],
  ["PATCH", `/api/v1/sessions/${sessionId}`],
  ["POST", `/api/v1/sessions/${sessionId}/messages`],
  ["POST", "/api/v1/catalog/models"],
  ["PATCH", "/api/v1/catalog/models/00000000-0000-4000-8000-000000000000"],
  ["PUT", `/api/v1/workbenches/${workbenchId}/agent-config`, { "if-match": '"1"' }],
  ["POST", `/api/v1/workbenches/${workbenchId}/library/items`],
  ["POST", "/api/v1/library/items"],
  ["POST", `/api/v1/library/items/${itemId}/versions`],
  ["POST", `/api/v1/workbenches/${workbenchId}/library/items/${itemId}/fork`],
  ["POST", `/api/v1/workbenches/${workbenchId}/library/items/${itemId}/apply`],
];

const bodies: [label: string, raw: string][] = [
  ["null", "null"],
  ["an array", "[]"],
  ["an array of objects", '[{"name":"x"}]'],
  ["a string", '"text"'],
  ["a number", "42"],
  ["malformed JSON", '{"name":'],
  ["an empty body", ""],
];

describe("non-object and malformed JSON bodies (audit #8, real backend)", () => {
  it.each(bodies)("%s is a 4xx with the error envelope on every body-taking route", async (_label, raw) => {
    const failures: string[] = [];
    for (const [method, path, extra] of routes()) {
      const res = await req(method, path, { as: ADMIN, rawBody: raw, headers: { "content-type": "application/json", ...extra } });
      const ok = res.status >= 400 && res.status < 500 && typeof res.json?.code === "string" && res.json.code !== "internal";
      if (!ok) failures.push(`${method} ${path} → ${res.status} ${JSON.stringify(res.json)}`);
    }
    expect(failures).toEqual([]);
  });

  it("a non-JSON content type is 415, not 500", async () => {
    const res = await req("POST", "/api/v1/workbenches", { as: ADMIN, rawBody: "name=x", headers: { "content-type": "text/plain" } });
    expect(res.status).toBe(415);
    expect(res.json.code).toBe("unsupported_media_type");
  });
});
