import { afterAll, beforeAll, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildContentApp } from "../src/app.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * Ticket 17 (ADR-017, AC-05 API part): API-origin bytes are always safe attachments; previews come only from the
 * content-origin listener through tokens re-authorised on every fetch; download links are single use, bound to user
 * and version, and re-authorised at redemption.
 */

const APP_ORIGIN = "http://localhost:13000";
let s: TestServer;
let content: FastifyInstance;
let contentBase: string;
beforeAll(async () => {
  s = await startServer();
  content = buildContentApp({ pool: s.pool, content: { contentOrigin: "http://localhost:8081", appOrigin: APP_ORIGIN } });
  await content.listen({ host: "127.0.0.1", port: 0 });
  contentBase = `http://127.0.0.1:${(content.server.address() as AddressInfo).port}`;
});
afterAll(async () => { await content?.close(); await s?.close(); });

const HTML = '<!doctype html><title>t</title><script>parent.postMessage("ARP_XSS_EXECUTED","*")</script><h1>Synthetic</h1>';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><rect width="4" height="4"/></svg>';
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

async function workbench() {
  const as = unique("content");
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique("content") } });
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
async function upload(w: { as: string; id: string }, path: string, bytes: Buffer | string) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([new Uint8Array(Buffer.from(bytes))], { type: "text/plain" }), "x");
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  return await res.json() as { file_id: string; id: string };
}
const previewToken = (as: string, v: { file_id: string; id: string }) => call(s.base, "POST", `/api/v1/files/${v.file_id}/versions/${v.id}/preview-token`, { as });
const downloadLink = (as: string, v: { file_id: string; id: string }) => call(s.base, "POST", `/api/v1/files/${v.file_id}/versions/${v.id}/download-link`, { as });
const fromContent = (url: string, headers: Record<string, string> = {}) => fetch(`${contentBase}${new URL(url).pathname}`, { headers });
async function addViewer(w: { id: string }) {
  const as = unique("viewer");
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'viewer',$2)", [w.id, me.json.id]);
  return { as, userId: me.json.id as string };
}

it("serves every API-origin byte response as a safe attachment, with active types as octet-stream", async () => {
  const w = await workbench();
  for (const [name, bytes] of [["page.html", HTML], ["figure.svg", SVG], ["chart.png", PNG]] as const) {
    const v = await upload(w, `/${name}`, bytes);
    for (const path of [`/api/v1/files/${v.file_id}/content`, `/api/v1/files/${v.file_id}/versions/${v.id}/content`]) {
      const res = await fetch(s.base + path, { headers: { "x-dev-user": w.as } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename\*=UTF-8''/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("content-type")).toBe(name.endsWith(".png") ? "image/png" : "application/octet-stream");
    }
  }
});

it("issues preview URLs only for isolatable types and serves them from the content origin with a script-free sandbox", async () => {
  const w = await workbench();
  const csv = await upload(w, "/data.csv", "a,b\n1,2\n");
  expect((await previewToken(w.as, csv)).json).toMatchObject({ code: "unsupported_media_type" });
  const disguised = await upload(w, "/disguised.png", HTML); // HTML posing as PNG: sniffed as octet-stream
  expect((await previewToken(w.as, disguised)).status).toBe(415);

  for (const [name, bytes, type] of [["page.html", HTML, "text/html"], ["figure.svg", SVG, "image/svg+xml"], ["chart.png", PNG, "image/png"]] as const) {
    const v = await upload(w, `/${name}`, bytes);
    const issued = await previewToken(w.as, v);
    expect(issued.status).toBe(201);
    expect(issued.json.url).toMatch(/^http:\/\/localhost:8081\/p\/[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(issued.json.expires_at) - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000 + 5000);
    // A stray app credential on the content origin changes nothing: the token alone authorises.
    const res = await fromContent(issued.json.url, { cookie: "session=whatever", "x-dev-user": "someone-else" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toBe(`sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; frame-ancestors ${APP_ORIGIN}`);
    expect(csp).not.toMatch(/script-src|allow-scripts/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from(bytes));
    expect((await fromContent(issued.json.url)).status).toBe(200); // multi-use within the TTL
  }
  // The content origin serves nothing else: no API routes, no guessable tokens.
  expect((await fetch(`${contentBase}/api/v1/me`, { headers: { "x-dev-user": w.as } })).status).toBe(404);
  expect((await fetch(`${contentBase}/p/${"A".repeat(43)}`)).status).toBe(404);
});

it("re-authorises a preview token on every fetch, and an expired token stops working", async () => {
  const w = await workbench();
  const viewer = await addViewer(w);
  const v = await upload(w, "/page.html", HTML);
  const issued = await previewToken(viewer.as, v);
  expect((await fromContent(issued.json.url)).status).toBe(200);
  await s.pool.query("DELETE FROM workbench_members WHERE workbench_id=$1 AND user_id=$2", [w.id, viewer.userId]);
  expect((await fromContent(issued.json.url)).status).toBe(404); // access lost after issue
  expect((await previewToken(viewer.as, v)).status).toBe(404);

  const owner = await previewToken(w.as, v);
  await s.pool.query("UPDATE access_tokens SET expires_at = now() - interval '1 second' WHERE expires_at > now() AND user_id=$1", [w.userId]);
  expect((await fromContent(owner.json.url)).status).toBe(404);
});

it("download links are single use, bound to user and version, re-authorised at redemption, and stored only as hashes", async () => {
  const w = await workbench();
  const v1 = await upload(w, "/page.html", HTML);
  const link = await downloadLink(w.as, v1);
  expect(link.status).toBe(201);
  expect(link.json.url).toMatch(/^\/api\/v1\/downloads\/[A-Za-z0-9_-]{43}$/);
  await upload(w, "/page.html", "<h1>v2</h1>"); // a newer version doesn't change what the link serves

  const first = await fetch(s.base + link.json.url); // no credentials: the token is the authority
  expect(first.status).toBe(200);
  expect(first.headers.get("content-disposition")).toMatch(/^attachment; filename\*=UTF-8''page\.html$/);
  expect(first.headers.get("content-type")).toBe("application/octet-stream");
  expect(first.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
  expect(first.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await first.text()).toBe(HTML);
  expect((await fetch(s.base + link.json.url)).status).toBe(404); // single use

  // The SVG fixture's link carries the same headers: active types are octet-stream attachments.
  const svg = await upload(w, "/figure.svg", SVG);
  const svgLink = await fetch(s.base + (await downloadLink(w.as, svg)).json.url);
  expect(svgLink.status).toBe(200);
  expect(svgLink.headers.get("content-disposition")).toMatch(/^attachment; filename\*=UTF-8''figure\.svg$/);
  expect(svgLink.headers.get("content-type")).toBe("application/octet-stream");
  expect(svgLink.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
  expect(svgLink.headers.get("x-content-type-options")).toBe("nosniff");

  // Concurrent redemption of one link: exactly one download.
  const racing = await downloadLink(w.as, v1);
  const statuses = (await Promise.all([1, 2, 3].map(() => fetch(s.base + racing.json.url)))).map(r => r.status).sort();
  expect(statuses).toEqual([200, 404, 404]);

  // Bound to the issuing user: when that user loses access, the link is dead.
  const viewer = await addViewer(w);
  const theirs = await downloadLink(viewer.as, v1);
  await s.pool.query("DELETE FROM workbench_members WHERE workbench_id=$1 AND user_id=$2", [w.id, viewer.userId]);
  expect((await fetch(s.base + theirs.json.url, { headers: { "x-dev-user": w.as } })).status).toBe(404);

  // Only hashes are stored.
  const token = link.json.url.split("/").pop();
  const rows = (await s.pool.query("SELECT * FROM access_tokens WHERE user_id=$1", [w.userId])).rows;
  expect(JSON.stringify(rows)).not.toContain(token);
  expect(rows.every(r => /^[0-9a-f]{64}$/.test(r.token_sha256))).toBe(true);

  // Outsiders can't mint links for files they can't read.
  expect((await downloadLink(unique("outsider"), v1)).status).toBe(404);
});

it("logs preview and download tokens only as their SHA-256, on both listeners (security-boundaries §7)", async () => {
  const lines: string[] = [];
  const stream = { write: (line: string) => { lines.push(line); } };
  const logged = await startServer({ logger: { level: "info", stream } });
  const loggedContent = buildContentApp({ pool: logged.pool, content: { contentOrigin: "http://localhost:8081", appOrigin: APP_ORIGIN }, logger: { level: "info", stream } });
  try {
    const w = await workbench();
    const v = await upload(w, "/logged.png", PNG);
    const preview = new URL((await previewToken(w.as, v)).json.url as string);
    const download = new URL((await downloadLink(w.as, v)).json.url as string, logged.base);
    const previewTokenValue = preview.pathname.split("/").pop()!;
    const downloadTokenValue = download.pathname.split("/").pop()!;
    expect((await loggedContent.inject({ url: preview.pathname })).statusCode).toBe(200);
    expect((await fetch(logged.base + download.pathname)).status).toBe(200);
    expect((await loggedContent.inject({ url: "/p/unknown-synthetic-token?x=1" })).statusCode).toBe(404);
    // Fastify decodes the path before routing, so an encoded prefix still reaches the preview route (Codex review).
    const encodedPrefixToken = (await previewToken(w.as, v)).json.url.split("/").pop() as string;
    expect((await loggedContent.inject({ url: `/%70/${encodedPrefixToken}` })).statusCode).toBe(200);
    expect((await loggedContent.inject({ url: "//p/stray-synthetic-token/extra" })).statusCode).toBe(404);
    expect((await loggedContent.inject({ url: "/%70/bad%zz-synthetic-token" })).statusCode).toBe(400);

    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    const all = lines.join("");
    expect(all).not.toContain(previewTokenValue);
    expect(all).not.toContain(downloadTokenValue);
    expect(all).not.toContain("unknown-synthetic-token");
    expect(all).not.toContain(encodedPrefixToken);
    expect(all).not.toContain("stray-synthetic-token");
    expect(all).not.toContain("bad%zz-synthetic-token");
    const urls = lines.map((l) => JSON.parse(l) as { req?: { url: string } }).flatMap((l) => (l.req ? [l.req.url] : []));
    expect(urls).toContain(`/p/sha256:${sha(previewTokenValue)}`);
    expect(urls).toContain(`/api/v1/downloads/sha256:${sha(downloadTokenValue)}`);
    expect(urls).toContain(`/p/sha256:${sha("unknown-synthetic-token")}?x=1`);
    expect(urls).toContain(`/p/sha256:${sha(encodedPrefixToken)}`);
    expect(urls).toContain(`//p/sha256:${sha("stray-synthetic-token")}/extra`);
  } finally {
    await loggedContent.close();
    await logged.close();
  }
});
