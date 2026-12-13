import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_FILE_BYTES } from "../src/files/files.ts";
import { MAX_NON_FILE_BYTES } from "../src/files/multipart.ts";
import { call, startServer, unique, type TestServer } from "./helpers.ts";

/**
 * Ticket 6-10: an upload the API refuses before reading its whole body (404 from the access check, 422 from a bad
 * path, 413 from a declared length over the limit) reaches the browser as that refusal through the web app's `/api`
 * proxy (`apps/web/app/api/[...path]/route.ts`, the real module), not as 502. Before the fix the API closed the
 * connection with the body unread, the proxy's fetch failed writing it (EPIPE), and the proxy answered 502.
 *
 * The proxy tests import nothing new from the API, so they also run against the code before the fix (the reproduction).
 * The drain tests load `drainTiming` (added by the fix) when they start.
 */

type Route = (request: Request) => Promise<Response>;
let s: TestServer;
let proxy: Route;
let proxyPut: Route;
let fileId: string;
let as: string;
let workbenchId: string;
const UNKNOWN_WORKBENCH = "00000000-0000-4000-8000-000000000000";
const UPLOAD_BOUND = MAX_FILE_BYTES + MAX_NON_FILE_BYTES;

beforeAll(async () => {
  s = await startServer();
  process.env.PLATFORM_API_URL = s.base;
  // Not a static import: the API's typecheck doesn't resolve the web app's `@/` paths (vitest.config.ts aliases them).
  const route = fileURLToPath(new URL("../../web/app/api/[...path]/route.ts", import.meta.url));
  ({ POST: proxy, PUT: proxyPut } = (await import(/* @vite-ignore */ route)) as { POST: Route; PUT: Route });
  as = unique("t610");
  workbenchId = (await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique("t610") } })).json.id;
  const v1 = await call(s.base, "POST", `/api/v1/workbenches/${workbenchId}/files`, {
    as,
    headers: { "content-type": "multipart/form-data; boundary=XyZ" },
    rawBody: `${head("/v1.bin").toString()}v1${TAIL.toString()}`,
  });
  expect(v1.status).toBe(201);
  fileId = v1.json.file_id;
});
afterAll(async () => {
  delete process.env.PLATFORM_API_URL;
  await s?.close();
});
afterEach(() => { vi.restoreAllMocks(); });

const CHUNK = Buffer.alloc(64 * 1024, 7);
const head = (path: string) => Buffer.from(`--XyZ\r\ncontent-disposition: form-data; name="path"\r\n\r\n${path}\r\n--XyZ\r\ncontent-disposition: form-data; name="file"; filename="a.bin"\r\ncontent-type: application/octet-stream\r\n\r\n`);
const TAIL = Buffer.from("\r\n--XyZ--\r\n");

/**
 * A multipart upload of `size` file bytes, path first, as a browser streams it through Next: the first write carries
 * the fields and 256 KiB of the file, then 64 KiB every `pauseMs` (2 ms). The API refuses at the path or at the file
 * part's start, while the body is still arriving.
 */
function trickledUpload(path: string, size: number, pauseMs = 2) {
  const first = Buffer.concat([head(path), Buffer.alloc(Math.min(size, 256 * 1024), 7)]);
  let sent = first.length - head(path).length, stage = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (stage === 0) { stage = 1; c.enqueue(new Uint8Array(first)); return; }
      if (pauseMs) await delay(pauseMs);
      if (sent < size) { const n = Math.min(CHUNK.length, size - sent); sent += n; c.enqueue(new Uint8Array(CHUNK.subarray(0, n))); return; }
      if (stage === 1) { stage = 2; c.enqueue(new Uint8Array(TAIL)); return; }
      c.close();
    },
  });
  return { stream, length: head(path).length + size + TAIL.length };
}

/**
 * A trickled multipart upload through the proxy: POST to `wb`'s files, or with `put`, to a file's content (whose route
 * takes raw bytes only). `declared`: the Content-Length to send instead of the real one, or "chunked" for none.
 */
async function uploadViaProxy(wb: string, path: string, size: number, declared?: number | "chunked", pauseMs?: number, put?: { fileId: string }) {
  const { stream, length } = trickledUpload(path, size, pauseMs);
  const headers: Record<string, string> = { "x-dev-user": as, "content-type": "multipart/form-data; boundary=XyZ" };
  if (declared !== "chunked") headers["content-length"] = String(declared ?? length);
  if (put) headers["if-match"] = "1";
  const url = put ? `/api/v1/files/${put.fileId}/content` : `/api/v1/workbenches/${wb}/files`;
  const request = new Request(`http://localhost:3000${url}`, { method: put ? "PUT" : "POST", headers, body: stream, duplex: "half" } as RequestInit);
  const res = await (put ? proxyPut : proxy)(request);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as { code: string; message: string; retryable?: boolean } };
}

describe("an upload refused early, through the web proxy (ticket 6-10)", () => {
  it.each([
    ["404 for an unknown workbench", () => uploadViaProxy(UNKNOWN_WORKBENCH, "/a.bin", 8 << 20), 404, "not_found"],
    ["422 for a file name the API rejects", () => uploadViaProxy(workbenchId, "/bad\u0000name.bin", 8 << 20), 422, "validation_failed"],
    ["413 for a declared length over the limit", () => uploadViaProxy(workbenchId, "/big.bin", 8 << 20, UPLOAD_BOUND + 1), 413, "payload_too_large"],
    ["415 for a multipart body sent to a file's content (raw bytes only)", () => uploadViaProxy("", "/a.bin", 8 << 20, undefined, 2, { fileId }), 415, "unsupported_media_type"],
  ] as const)("%s answers the API's status and envelope, not 502", async (_label, send, status, code) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await send();
      seen.push(`${res.status} ${res.json.code}`);
    }
    expect(seen).toEqual(Array(5).fill(`${status} ${code}`));
    // Before the fix some were 502, logged as "api proxy: POST /api/v1/workbenches/:workbenchId/files failed: TypeError EPIPE".
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([]);
  });

  // A file one byte over MAX_FILE_BYTES in a small envelope with its true Content-Length: the whole request is within
  // the drain's bound, so the API reads it to the end after refusing and the 413 always arrives.
  it("a file one byte over the limit, with its true length, answers 413 every time", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await uploadViaProxy(workbenchId, `/one-over-${i}.bin`, MAX_FILE_BYTES + 1);
      seen.push(`${res.status} ${res.json.code}`);
    }
    expect(seen).toEqual(Array(5).fill("413 payload_too_large"));
    expect(logged).not.toHaveBeenCalled();
  }, 120_000);

  // A body really over the limit, without a declared length (a browser always declares one, and the Explorer doesn't
  // send files over UPLOAD_LIMIT_BYTES): the API refuses it only once the file passes MAX_FILE_BYTES, so the drain's
  // bound is ~64 KiB away and the connection closes while the client is still writing. Measured on 2026-12-13, the same
  // before and after the fix: sent as fast as possible, 413 (5 of 5); paced at 64 KiB per ms, 502 from the proxy,
  // logged as EPIPE (5 of 5). Either way it ends promptly with an envelope; this pins that it is no worse.
  it.each([0, 1])("a chunked body over the limit (pause %s ms) ends promptly as 413 or the proxy's 502", async (pauseMs) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = Date.now();
    const res = await uploadViaProxy(workbenchId, `/over-${pauseMs}.bin`, MAX_FILE_BYTES + (4 << 20), "chunked", pauseMs);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect([`${res.status} ${res.json.code}`]).toEqual([expect.stringMatching(/^(413 payload_too_large|502 internal)$/)]);
    if (res.status === 502) expect(String(logged.mock.calls[0]?.[0])).toMatch(/^api proxy: POST \/api\/v1\/workbenches\/:workbenchId\/files failed: TypeError (EPIPE|ECONNRESET|UND_ERR_SOCKET)/);
    else expect(logged).not.toHaveBeenCalled();
  });

  it("an unreachable API still answers 502", async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.PLATFORM_API_URL = `http://127.0.0.1:${port}`;
    try {
      const res = await uploadViaProxy(workbenchId, "/a.bin", 1 << 20);
      expect(res.status).toBe(502);
      expect(res.json).toMatchObject({ code: "internal", retryable: true });
      expect(String(logged.mock.calls[0]?.[0])).toBe("api proxy: POST /api/v1/workbenches/:workbenchId/files failed: TypeError ECONNREFUSED");
    } finally {
      process.env.PLATFORM_API_URL = s.base;
    }
  });
});

/** A raw connection to the API, collecting what it answers and when it closes. */
function rawConnection() {
  const url = new URL(s.base);
  const socket: Socket = connect(Number(url.port), url.hostname);
  const state = { out: "", closed: false, written: 0 };
  socket.on("data", (d) => { state.out += d; });
  socket.on("error", () => {}); // a reset after the bound is expected
  const closed = new Promise<void>((r) => socket.on("close", () => { state.closed = true; r(); }));
  const responses = () => state.out.split(/(?=HTTP\/1\.1 )/).filter(Boolean);
  return { socket, state, closed, responses };
}
const uploadHead = (wb: string, framing: string) =>
  `POST /api/v1/workbenches/${wb}/files HTTP/1.1\r\nhost: x\r\nx-dev-user: ${as}\r\ncontent-type: multipart/form-data; boundary=XyZ\r\n${framing}\r\n\r\n`;

describe("the API drains a refused upload's body up to the bound (ticket 6-10)", () => {
  it("a refused upload sent whole keeps its connection usable", async () => {
    const c = rawConnection();
    const body = Buffer.concat([head("/a.bin"), Buffer.alloc(1 << 20, 7), TAIL]);
    c.socket.write(uploadHead(UNKNOWN_WORKBENCH, `content-length: ${body.length}`));
    c.socket.write(body);
    await vi.waitFor(() => expect(c.responses()).toHaveLength(1));
    expect(c.state.out).toMatch(/^HTTP\/1\.1 404 /);
    expect(c.state.out).not.toMatch(/\r\nconnection: close\r\n/i);
    c.socket.write(`GET /api/v1/me HTTP/1.1\r\nhost: x\r\nx-dev-user: ${as}\r\n\r\n`);
    await vi.waitFor(() => expect(c.responses()).toHaveLength(2));
    expect(c.responses()[1]).toMatch(/^HTTP\/1\.1 200 /);
    c.socket.destroy();
  });

  it("a refused body that keeps streaming past the bound is answered, then closed", async () => {
    const c = rawConnection();
    c.socket.write(uploadHead(UNKNOWN_WORKBENCH, "transfer-encoding: chunked"));
    const chunk = Buffer.concat([Buffer.from(`${CHUNK.length.toString(16)}\r\n`), CHUNK, Buffer.from("\r\n")]);
    const first = head("/a.bin");
    c.socket.write(`${first.length.toString(16)}\r\n`);
    c.socket.write(Buffer.concat([first, Buffer.from("\r\n")]));
    // Never ends: 64 KiB chunks until the API closes the connection, or well past the bound.
    while (!c.state.closed && c.state.written < UPLOAD_BOUND + (32 << 20)) {
      c.state.written += CHUNK.length;
      if (!c.socket.write(chunk)) await Promise.race([new Promise((r) => c.socket.once("drain", r)), c.closed]);
    }
    await c.closed;
    expect(c.state.out).toMatch(/^HTTP\/1\.1 404 /);
    expect(c.state.out).toContain('"code":"not_found"');
    expect(c.state.written).toBeGreaterThan(UPLOAD_BOUND - (8 << 20)); // drained, not closed at once
    expect(c.state.written).toBeLessThan(UPLOAD_BOUND + (32 << 20)); // closed near the bound (socket buffers aside)
  }, 60_000);

  // Short limits, so the timing tests take seconds: the real ones are DRAIN_IDLE_MS (5 s) and DRAIN_DEADLINE_MS (30 s).
  const IDLE_MS = 1_000, DEADLINE_MS = 3_000;
  let timing: { idleMs: number; deadlineMs: number };
  let saved: { idleMs: number; deadlineMs: number };
  beforeAll(async () => {
    ({ drainTiming: timing } = await import("../src/files/routes.ts"));
    saved = { ...timing };
  });
  afterEach(() => { Object.assign(timing, saved); });

  /** Sends a refused upload's head and 1 MiB of its declared 9 MiB file; resolves when the 404 has arrived. */
  async function refusedAndOpen() {
    const c = rawConnection();
    const body = Buffer.concat([head("/a.bin"), Buffer.alloc(1 << 20, 7)]);
    c.socket.write(uploadHead(UNKNOWN_WORKBENCH, `content-length: ${body.length + (8 << 20)}`));
    c.socket.write(body);
    await vi.waitFor(() => expect(c.state.out).toMatch(/^HTTP\/1\.1 404 /));
    return { c, answered: Date.now() };
  }

  it("a refused body that stalls is answered, then closed after the idle limit", async () => {
    Object.assign(timing, { idleMs: IDLE_MS, deadlineMs: 60_000 });
    const { c, answered } = await refusedAndOpen(); // and nothing more
    await c.closed;
    expect(Date.now() - answered).toBeGreaterThanOrEqual(IDLE_MS - 300);
    expect(Date.now() - answered).toBeLessThan(IDLE_MS + 2_000);
  });

  it("a refused body that drips under the idle limit is answered, then closed at the drain deadline", async () => {
    Object.assign(timing, { idleMs: IDLE_MS, deadlineMs: DEADLINE_MS });
    const { c, answered } = await refusedAndOpen();
    // One byte every 200 ms: never idle long enough to close, so only the deadline ends it.
    const drip = setInterval(() => { if (!c.state.closed) c.socket.write("x"); }, 200);
    try {
      await c.closed;
    } finally {
      clearInterval(drip);
    }
    expect(Date.now() - answered).toBeGreaterThanOrEqual(DEADLINE_MS - 500);
    expect(Date.now() - answered).toBeLessThan(DEADLINE_MS + 2_000);
  });
});
