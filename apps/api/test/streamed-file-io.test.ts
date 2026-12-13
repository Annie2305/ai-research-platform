import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { parseByteRange } from "@arp/shared-types/file-serving";
import { ContentTokens } from "../src/files/content.ts";
import { Files, MAX_FILE_BYTES } from "../src/files/files.ts";
import { fileTool, type FileToolContext } from "../src/files/tools.ts";
import { DEFAULT_STORAGE_POLICY, standaloneThreshold } from "../src/storage/config.ts";
import { MAX_HEADER_BYTES, MAX_NON_FILE_BYTES, parseParameterized } from "../src/files/multipart.ts";
import { S3_PART_BYTES, S3ObjectStore, type ObjectStore } from "../src/storage/object-store.ts";
import { InjectedFault, Storage } from "../src/storage/storage.ts";
import type { S3Client } from "@aws-sdk/client-s3";
import { call, startServer, testObjectStore, unique, type TestServer } from "./helpers.ts";

/**
 * Ticket 47 (audit #2, #6, #7, #8): file bytes move without whole-file copies, and reads fetch only what was asked
 * for. A recording object store shows what each path fetched; integrity is still verified (ADR-003, AR-8.10, AR-8.16).
 */

type Range = { offset: number; length: number };
/** Passes everything through to the run's store and records each read. */
class RecordingStore implements ObjectStore {
  /** Buffered GETs (whole object when `range` is undefined). */
  gets: { key: string; range?: Range }[] = [];
  /** Streamed GETs (used for verification). */
  streams: { key: string; range?: Range }[] = [];
  putStreams = 0;
  bytesRead = 0;
  constructor(private readonly inner: ObjectStore) {}
  reset() { this.gets = []; this.streams = []; this.putStreams = 0; this.bytesRead = 0; }
  put(key: string, bytes: Buffer) { return this.inner.put(key, bytes); }
  putStream(key: string, source: AsyncIterable<Uint8Array>) { this.putStreams++; return this.inner.putStream(key, source); }
  async get(key: string, range?: Range) {
    this.gets.push({ key, range });
    const bytes = await this.inner.get(key, range);
    this.bytesRead += bytes.length;
    return bytes;
  }
  async getStream(key: string, range?: Range) {
    this.streams.push({ key, range });
    const source = await this.inner.getStream(key, range);
    const self = this;
    return (async function* () { for await (const chunk of source) { self.bytesRead += chunk.length; yield chunk; } })();
  }
  delete(key: string) { return this.inner.delete(key); }
  list(prefix: string) { return this.inner.list(prefix); }
}

const store = testObjectStore();
const recording = new RecordingStore(store);
const THRESHOLD = standaloneThreshold(DEFAULT_STORAGE_POLICY);
let s: TestServer;
/** A second API on the same database whose storage reads through the recording store. */
let r: TestServer;
let storage: Storage;
let files: Files;
beforeAll(async () => {
  s = await startServer();
  storage = new Storage(s.pool, recording, DEFAULT_STORAGE_POLICY);
  files = new Files(s.pool, storage);
  r = await startServer({ storage });
});
afterAll(async () => { await r?.close(); await s?.close(); });

async function workbench() {
  const as = unique("stream");
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique("stream") } });
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
async function* chunked(bytes: Buffer, size = 64 * 1024) { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); }
const objects = async (wb: string) => (await s.pool.query<{ status: string; object_key: string; size: string | null; sha256: string | null }>(
  "SELECT status, object_key, size, sha256 FROM storage_objects WHERE workbench_id=$1 ORDER BY created_at", [wb])).rows;
const versionCount = async (wb: string) => Number((await s.pool.query("SELECT count(*) AS n FROM file_versions WHERE workbench_id=$1", [wb])).rows[0].n);
async function multipart(base: string, w: { as: string; id: string }, parts: [string, string | Buffer][]) {
  const form = new FormData();
  for (const [name, value] of parts) {
    if (typeof value === "string") form.append(name, value);
    else form.append(name, new Blob([new Uint8Array(value)]), "upload.bin");
  }
  const res = await fetch(`${base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  return { status: res.status, json: await res.json() as any };
}
const versionContent = (w: { as: string }, v: { file_id: string; id: string }, headers: Record<string, string> = {}, base = s.base) =>
  fetch(`${base}/api/v1/files/${v.file_id}/versions/${v.id}/content`, { headers: { "x-dev-user": w.as, ...headers } });

describe("streamed uploads (audit #2)", () => {
  it("streams a large multipart upload (file before path) and a large save into standalone objects, verified by a streamed read, never a whole-object GET", async () => {
    const w = await workbench();
    const big = randomBytes(S3_PART_BYTES + 12345); // more than one S3 part, so S3 runs exercise the multipart path
    recording.reset();
    const up = await multipart(r.base, w, [["file", big], ["path", "/streamed/big.bin"]]);
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    expect(up.json).toMatchObject({ size: big.length, sha256: sha(big), version: 1 });
    expect(recording.putStreams).toBe(1);
    expect(recording.gets).toEqual([]); // the read-back is streamed and hashed, never buffered whole
    expect(recording.streams).toHaveLength(1);
    expect(recording.bytesRead).toBe(big.length);
    expect((await objects(w.id)).map(o => [o.status, Number(o.size), o.sha256])).toEqual([["verified", big.length, sha(big)]]);

    const next = randomBytes(THRESHOLD + 7);
    recording.reset();
    const saved = await fetch(`${r.base}/api/v1/files/${up.json.file_id}/content`, { method: "PUT", headers: { "x-dev-user": w.as, "content-type": "application/octet-stream", "if-match": "1" }, body: new Uint8Array(next) });
    expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({ size: next.length, sha256: sha(next), version: 2 });
    expect([recording.putStreams, recording.gets.length, recording.streams.length]).toEqual([1, 0, 1]);

    expect(Buffer.from(await (await versionContent(w, up.json)).arrayBuffer())).toEqual(big);
    expect((await files.read(w.userId, up.json.file_id)).bytes).toEqual(next);
  });

  it("keeps small uploads staged without touching the object store, sniffing the media type from the first bytes", async () => {
    const w = await workbench();
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(100)]);
    recording.reset();
    const v = await multipart(r.base, w, [["path", "/tiny.png"], ["file", png]]);
    expect(v.status).toBe(201);
    expect(v.json).toMatchObject({ size: png.length, sha256: sha(png), media_type: "image/png" });
    expect([recording.putStreams, recording.gets.length, recording.streams.length]).toEqual([0, 0, 0]);
    const empty = await fetch(`${r.base}/api/v1/files/${v.json.file_id}/content`, { method: "PUT", headers: { "x-dev-user": w.as, "content-type": "application/octet-stream", "if-match": "1" } });
    expect(empty.status).toBe(201);
    expect(await empty.json()).toMatchObject({ size: 0, sha256: sha(Buffer.alloc(0)), media_type: "application/octet-stream" });
  });

  it("refuses a body over 50 MiB with 413 as it streams: no version commits and the object is abandoned", async () => {
    // Over HTTP: the Content-Length and chunked cases are in "review round 2" (#2), on a raw socket and a stream.
    const w = await workbench();
    const first = await files.write(w.userId, w.id, "/limit.bin", Buffer.from("v1"));
    await expect(files.save(w.userId, first.file_id!, 1, chunked(Buffer.alloc(MAX_FILE_BYTES + 1), 1024 * 1024))).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
    expect(await versionCount(w.id)).toBe(1);
    expect((await objects(w.id)).map(o => o.status)).toEqual(["orphaned"]);
    // Exactly the cap is still accepted.
    const max = await files.save(w.userId, first.file_id!, 1, chunked(Buffer.alloc(MAX_FILE_BYTES, 0x61), 1024 * 1024));
    expect(max.size).toBe(MAX_FILE_BYTES);
  });

  it("a source that fails mid-upload stores nothing under the key and leaves the object abandoned", async () => {
    const w = await workbench();
    async function* failing() { yield* chunked(randomBytes(S3_PART_BYTES + 1024)); throw new Error("client went away"); }
    await expect(files.write(w.userId, w.id, "/broken.bin", failing())).rejects.toThrow("client went away");
    expect(await versionCount(w.id)).toBe(0);
    const [object] = await objects(w.id);
    expect(object).toMatchObject({ status: "orphaned", size: null, sha256: null });
    expect(await store.list(`workbenches/${w.id}/`)).toEqual([]);
  });

  it("validates fields that arrive after the file and discards the placed bytes when they're invalid", async () => {
    const w = await workbench();
    const big = randomBytes(THRESHOLD + 1);
    for (const parts of [
      [["file", big], ["path", "/bad/../x.bin"]],
      [["file", big]],
      [["file", big], ["path", "/x.bin"], ["expected_version", "-1"]],
      [["file", big], ["path", "/x.bin"], ["path", "/y.bin"]],
      [["path", "/x.bin"], ["file", big], ["unexpected", "1"]],
    ] as [string, string | Buffer][][]) {
      const res = await multipart(s.base, w, parts);
      expect(res.status, JSON.stringify(parts.map(p => p[0]))).toBe(422);
      expect(res.json.code).toBe("validation_failed");
    }
    expect(await versionCount(w.id)).toBe(0);
    expect((await objects(w.id)).every(o => o.status === "orphaned")).toBe(true);
    // A path that fails before the file is read never stores anything.
    const before = (await objects(w.id)).length;
    expect((await multipart(s.base, w, [["path", "relative.bin"], ["file", big]])).status).toBe(422);
    expect(await objects(w.id)).toHaveLength(before);
  });

  it("rejects malformed multipart bodies as 422, not 500", async () => {
    const w = await workbench();
    const send = (body: string, type = "multipart/form-data; boundary=XyZ") =>
      call(s.base, "POST", `/api/v1/workbenches/${w.id}/files`, { as: w.as, rawBody: body, headers: { "content-type": type } });
    for (const res of [
      await send("--XyZ\r\ncontent-disposition: form-data; name=\"path\"\r\n\r\n/a.txt"), // never closed
      await send("no delimiter at all"),
      await send("--XyZ\r\n\r\nheaderless\r\n--XyZ--\r\n"),
      await send("--XyZ--\r\n", "multipart/form-data"), // no boundary
      await send("raw", "application/octet-stream"),
    ]) {
      expect(res.status).toBe(422);
      expect(res.json.code).toBe("validation_failed");
    }
    const ok = await send('preamble\r\n--XyZ\r\ncontent-disposition: form-data; name="path"\r\n\r\n/a.txt\r\n--XyZ\r\ncontent-disposition: form-data; name="file"; filename="a.txt"\r\ncontent-type: text/plain\r\n\r\nhello\r\n--XyZ--\r\nepilogue');
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    expect(ok.json).toMatchObject({ size: 5, sha256: sha(Buffer.from("hello")), media_type: "text/plain" });
  });

  it("copies and restores by streaming the verified source, and a damaged source commits nothing", async () => {
    const w = await workbench();
    const big = randomBytes(THRESHOLD + 3);
    const v1 = await files.write(w.userId, w.id, "/src.bin", chunked(big));
    await files.save(w.userId, v1.file_id!, 1, Buffer.from("small"));
    recording.reset();
    const restored = await files.restore(w.userId, v1.file_id!, v1.id!);
    expect(restored).toMatchObject({ version: 3, sha256: sha(big), size: big.length });
    expect(recording.gets).toEqual([]); // streamed out of the source object and into the new one
    const copy = await files.copy(w.userId, v1.file_id!, w.id, "/copy.bin", 1);
    expect((await files.read(w.userId, copy.file_id!)).bytes).toEqual(big);

    const [source] = await objects(w.id);
    const tampered = Buffer.from(big);
    tampered[THRESHOLD]! ^= 0xff;
    await store.put(source!.object_key, tampered);
    const count = await versionCount(w.id);
    await expect(files.copy(w.userId, v1.file_id!, w.id, "/copy2.bin", 1)).rejects.toMatchObject({ status: 500, code: "internal" });
    await expect(files.restore(w.userId, v1.file_id!, v1.id!)).rejects.toMatchObject({ status: 500, code: "internal" });
    expect(await versionCount(w.id)).toBe(count);
  });
});

describe("ranged read_file (audit #6)", () => {
  const readFile = (ctx: FileToolContext, args: Record<string, unknown>) =>
    fileTool("read_file", ctx).execute(args, { toolCallId: unique("call"), signal: undefined }).then(r => ({ ...r, json: JSON.parse(r.text) }));

  it("fetches only the requested range for standalone, packed and staged versions, verifying each version once per run", async () => {
    const w = await workbench();
    const large = Buffer.concat([Buffer.from(Array.from({ length: 30_000 }, (_, i) => `row ${i}\n`).join("")), Buffer.alloc(THRESHOLD, 0x2e)]);
    const standalone = await files.write(w.userId, w.id, "/large.txt", large);
    const small = await files.write(w.userId, w.id, "/packed.txt", Buffer.from("alpha,beta\n".repeat(50)));
    const packer = new Storage(s.pool, store, { ...DEFAULT_STORAGE_POLICY, minObjectBytes: 8, marginBytes: 0 });
    expect(await packer.runPackJobNow(w.id)).toMatchObject({ status: "packed" });
    const staged = await files.write(w.userId, w.id, "/staged.txt", Buffer.from("staged text, still in PostgreSQL"));

    const run: FileToolContext = { files, userId: w.userId, workbenchId: w.id, verifiedVersions: new Set() };
    recording.reset();
    const pages = [];
    for (const offset of [0, 65536, 131072]) pages.push(await readFile(run, { file_id: standalone.file_id, offset }));
    expect(pages.map(p => p.json.content)).toEqual([0, 65536, 131072].map(o => large.subarray(o, o + 65536).toString("utf8")));
    expect(pages.map(p => p.json.next_offset)).toEqual([65536, 131072, 196608]);
    expect(recording.streams).toEqual([{ key: expect.any(String), range: undefined }]); // one full verification
    expect(recording.gets.map(g => g.range)).toEqual([{ offset: 0, length: 65536 }, { offset: 65536, length: 65536 }, { offset: 131072, length: 65536 }]);
    expect(recording.bytesRead).toBe(large.length + 3 * 65536);

    recording.reset();
    for (let i = 0; i < 2; i++) expect((await readFile(run, { path: "/packed.txt", offset: 6, max_bytes: 4 })).json.content).toBe("beta");
    expect(recording.streams.map(x => x.range?.length)).toEqual([small.size]); // the pack entry, verified once
    expect(recording.gets.map(g => g.range?.length)).toEqual([4, 4]); // ranged GETs inside the pack
    expect(recording.bytesRead).toBe(small.size! + 8);

    recording.reset();
    expect((await readFile(run, { file_id: staged.file_id, offset: 7, max_bytes: 4 })).json).toMatchObject({ content: "text", truncated: true, next_offset: 11 });
    expect((await readFile(run, { file_id: staged.file_id, offset: 999 })).json).toMatchObject({ content: "", truncated: false });
    expect([recording.gets.length, recording.streams.length]).toEqual([0, 0]); // staged bytes come from PostgreSQL

    // Without a run's shared set (or in a new run) every read verifies again.
    recording.reset();
    const fresh = () => ({ files, userId: w.userId, workbenchId: w.id });
    await readFile(fresh(), { file_id: standalone.file_id });
    await readFile(fresh(), { file_id: standalone.file_id });
    expect(recording.streams).toHaveLength(2);
  });

  it("finds a damaged version on its first read in a run, and verifies binary versions without fetching their bytes", async () => {
    const w = await workbench();
    const big = Buffer.concat([Buffer.from("text "), Buffer.alloc(THRESHOLD, 0x41)]);
    const v = await files.write(w.userId, w.id, "/damaged.txt", big);
    const bin = await files.write(w.userId, w.id, "/blob.bin", randomBytes(THRESHOLD + 1));
    const run: FileToolContext = { files, userId: w.userId, workbenchId: w.id, verifiedVersions: new Set() };
    recording.reset();
    expect((await readFile(run, { file_id: bin.file_id })).json.content).toMatch(/bytes \(binary\)$/);
    expect([recording.gets.length, recording.streams.length]).toEqual([0, 1]);

    const [object] = (await objects(w.id)).filter(o => o.size === String(big.length));
    const tampered = Buffer.from(big);
    tampered[big.length - 1] = 0x42;
    await store.put(object!.object_key, tampered);
    const out = await readFile({ ...run, verifiedVersions: new Set() }, { file_id: v.file_id, max_bytes: 5 });
    expect(out.isError).toBe(true);
    expect(out.json).toMatchObject({ code: "internal" });
  });
});

describe("preview tokens and download links authorise from metadata (audit #7)", () => {
  const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(THRESHOLD)]);
  const tokens = () => new ContentTokens(s.pool, files, { contentOrigin: "http://content.test", appOrigin: "http://app.test" });

  it("reads only the 8 signature bytes to issue a PNG preview, and no bytes for a download link or an HTML preview", async () => {
    const w = await workbench();
    const png = await files.write(w.userId, w.id, "/figure.png", PNG);
    const html = await files.write(w.userId, w.id, "/page.html", Buffer.concat([Buffer.from("<h1>x</h1>"), Buffer.alloc(THRESHOLD, 0x20)]));
    const csv = await files.write(w.userId, w.id, "/data.csv", Buffer.alloc(THRESHOLD, 0x31));
    recording.reset();
    await tokens().preview(w.userId, png.file_id!, png.id!);
    expect(recording.gets.map(g => g.range)).toEqual([{ offset: 0, length: 8 }]);
    expect([recording.streams.length, recording.bytesRead]).toEqual([0, 8]);

    recording.reset();
    await tokens().downloadLink(w.userId, png.file_id!, png.id!);
    await tokens().preview(w.userId, html.file_id!, html.id!);
    await expect(tokens().preview(w.userId, csv.file_id!, csv.id!)).rejects.toMatchObject({ status: 415 });
    expect([recording.gets.length, recording.streams.length, recording.bytesRead]).toEqual([0, 0, 0]);

    // Authorisation is still checked: a non-member gets 404 and nothing is read.
    const outsider = await workbench();
    await expect(tokens().downloadLink(outsider.userId, png.file_id!, png.id!)).rejects.toMatchObject({ status: 404 });
    await expect(tokens().preview(outsider.userId, png.file_id!, png.id!)).rejects.toMatchObject({ status: 404 });
    expect(recording.bytesRead).toBe(0);
  });
});

describe("Range on version content (audit #8, contract 0.4.11)", () => {
  it("parses single byte ranges and ignores what it can't honour", () => {
    expect(parseByteRange(undefined, 10)).toBeUndefined();
    expect(parseByteRange("bytes=2-5", 10)).toEqual({ start: 2, end: 5 });
    expect(parseByteRange("bytes=7-", 10)).toEqual({ start: 7, end: 9 });
    expect(parseByteRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseByteRange("bytes=-30", 10)).toEqual({ start: 0, end: 9 });
    expect(parseByteRange("bytes=0-999999999999999999999", 10)).toEqual({ start: 0, end: 9 });
    expect(parseByteRange("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=-0", 10)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=0-", 0)).toBe("unsatisfiable");
    for (const ignored of ["bytes=0-1,4-5", "bytes=5-2", "items=0-1", "bytes=-", "bytes=a-b"]) expect(parseByteRange(ignored, 10)).toBeUndefined();
    expect(parseByteRange("bytes=0-1", 10, '"etag"')).toBeUndefined(); // If-Range: no validator here can match
  });

  it("answers one range with a 206 attachment for staged, packed and standalone versions, fetching only that range", async () => {
    const w = await workbench();
    const html = Buffer.from("<script>alert(1)</script>".repeat(40));
    const packedV = await files.write(w.userId, w.id, "/packed.html", html);
    const packer = new Storage(s.pool, store, { ...DEFAULT_STORAGE_POLICY, minObjectBytes: 8, marginBytes: 0 });
    expect(await packer.runPackJobNow(w.id)).toMatchObject({ status: "packed" });
    const stagedV = await files.write(w.userId, w.id, "/staged.html", html);
    const big = randomBytes(THRESHOLD + 100);
    const standaloneV = await files.write(w.userId, w.id, "/big.bin", big);
    for (const [v, bytes] of [[stagedV, html], [packedV, html], [standaloneV, big]] as const) {
      const ref = { file_id: v.file_id!, id: v.id! };
      recording.reset();
      const res = await versionContent(w, ref, { range: "bytes=10-19" }, r.base);
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe(`bytes 10-19/${bytes.length}`);
      expect(res.headers.get("content-length")).toBe("10");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("digest-sha256")).toBe(sha(bytes)); // the whole version's digest
      expect(res.headers.get("content-type")).toBe("application/octet-stream"); // HTML stays inert; .bin has no type
      expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes.subarray(10, 20));
      if (v !== stagedV) {
        expect(recording.gets.map(g => g.range?.length)).toEqual([10]); // only the range is fetched…
        expect(recording.streams).toHaveLength(1); // …after a streamed verification of the version
      }

      const suffix = await versionContent(w, ref, { range: "bytes=-4" });
      expect([suffix.status, suffix.headers.get("content-range")]).toEqual([206, `bytes ${bytes.length - 4}-${bytes.length - 1}/${bytes.length}`]);
      expect(Buffer.from(await suffix.arrayBuffer())).toEqual(bytes.subarray(bytes.length - 4));
      const past = await versionContent(w, ref, { range: `bytes=${bytes.length}-` });
      expect(past.status).toBe(416);
      expect(past.headers.get("content-range")).toBe(`bytes */${bytes.length}`);
      expect((await past.json() as any).code).toBe("range_not_satisfiable");
      for (const headers of [{ range: "bytes=0-1,4-5" }, { range: "bytes=0-1", "if-range": '"x"' }, { range: "nonsense" }, {}] as Record<string, string>[]) {
        const whole = await versionContent(w, ref, headers);
        expect(whole.status).toBe(200);
        expect(whole.headers.get("accept-ranges")).toBe("bytes");
        expect(Buffer.from(await whole.arrayBuffer())).toEqual(bytes);
      }
    }
    // The latest-content route is not ranged (its target changes with each save).
    const latest = await fetch(`${s.base}/api/v1/files/${standaloneV.file_id}/content`, { headers: { "x-dev-user": w.as, range: "bytes=0-1" } });
    expect([latest.status, latest.headers.get("accept-ranges")]).toEqual([200, null]);
    await latest.arrayBuffer();
  });

  it("verifies before it serves a range, and authorises first", async () => {
    const w = await workbench();
    const big = randomBytes(THRESHOLD + 1);
    const v = await files.write(w.userId, w.id, "/r.bin", big);
    const outsider = await workbench();
    expect((await versionContent(outsider, { file_id: v.file_id!, id: v.id! }, { range: "bytes=0-1" })).status).toBe(404);
    expect((await versionContent(outsider, { file_id: v.file_id!, id: v.id! }, { range: "bytes=999999999-" })).status).toBe(404);
    const [object] = await objects(w.id);
    const tampered = Buffer.from(big);
    tampered[big.length - 1]! ^= 1;
    await store.put(object!.object_key, tampered);
    const res = await versionContent(w, { file_id: v.file_id!, id: v.id! }, { range: "bytes=0-1" });
    expect(res.status).toBe(500);
    expect((await res.json() as any).code).toBe("internal");
  });
});

describe("review round 1 (ticket 47)", () => {
  const raw = (w: { as: string; id: string }, body: string | Buffer, type = "multipart/form-data; boundary=XyZ") =>
    fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as, "content-type": type }, body: new Uint8Array(Buffer.from(body)) })
      .then(async res => ({ status: res.status, json: await res.json() as any }));
  const pathPart = (path: string) => `--XyZ\r\ncontent-disposition: form-data; name="path"\r\n\r\n${path}\r\n`;
  const filePart = (content: string, disposition = 'form-data; name="file"; filename="a.txt"') => `--XyZ\r\ncontent-disposition: ${disposition}\r\n\r\n${content}\r\n`;

  it("#1 a closing delimiter followed by anything but padding is malformed, so file content is never truncated", async () => {
    const w = await workbench();
    const res = await raw(w, pathPart("/t.txt") + filePart("real start") + "--XyZ--junk that would have been dropped\r\n--XyZ--\r\n");
    expect(res.status).toBe(422);
    expect(res.json.code).toBe("validation_failed");
    expect([await versionCount(w.id), (await objects(w.id)).length]).toEqual([0, 0]);
    // A real close may carry transport padding, then CRLF or the end of the body.
    expect((await raw(w, pathPart("/p.txt") + filePart("ok") + "--XyZ-- \t\r\nepilogue")).status).toBe(201);
    expect((await raw(w, pathPart("/q.txt") + filePart("ok") + "--XyZ--")).status).toBe(201);
  });

  it("#2 bounds all non-file bytes, rejects an oversized header block in one chunk, and never reads the epilogue", async () => {
    const w = await workbench();
    const body = pathPart("/b.txt") + filePart("ok") + "--XyZ--\r\n";
    for (const bad of [
      "p".repeat(MAX_NON_FILE_BYTES + 1) + "\r\n" + body, // preamble
      pathPart("/" + "x".repeat(MAX_NON_FILE_BYTES)) + filePart("ok") + "--XyZ--\r\n", // a field
      `--XyZ\r\nx-padding: ${"h".repeat(MAX_HEADER_BYTES)}\r\ncontent-disposition: form-data; name="path"\r\n\r\n/h.txt\r\n` + filePart("ok") + "--XyZ--\r\n", // headers, one chunk
    ]) {
      const res = await raw(w, bad);
      expect(res.status).toBe(422);
      expect(res.json.code).toBe("validation_failed");
    }
    expect(await versionCount(w.id)).toBe(0);
    // The epilogue isn't part of the budget because it is never read.
    expect((await raw(w, body + "e".repeat(4 * MAX_NON_FILE_BYTES))).status).toBe(201);
    // File content isn't charged either.
    expect((await raw(w, pathPart("/big.txt") + filePart("f".repeat(4 * MAX_NON_FILE_BYTES)) + "--XyZ--\r\n")).status).toBe(201);
  });

  it("#3 S3 putStream copies a fragmented body into whole parts", async () => {
    const sent: { name: string; input: any; body?: Buffer }[] = [];
    const client = { send: async (cmd: { constructor: { name: string }; input: any }) => {
      const name = cmd.constructor.name;
      sent.push({ name, input: cmd.input, body: cmd.input.Body ? Buffer.from(cmd.input.Body) : undefined });
      if (name === "CreateMultipartUploadCommand") return { UploadId: "u1" };
      if (name === "UploadPartCommand") return { ETag: `"e${cmd.input.PartNumber}"` };
      return {};
    } } as unknown as S3Client;
    const s3 = new S3ObjectStore({ bucket: "b", region: "us-east-1", forcePathStyle: true }, client);
    const data = randomBytes(2 * S3_PART_BYTES + 777);
    const sizes = [1, 1, 3, 7, 4093, 1, 65536];
    async function* fragments() { for (let at = 0, i = 0; at < data.length; i++) { const n = sizes[i % sizes.length]!; yield data.subarray(at, at + n); at += n; } }
    await s3.putStream("workbenches/w/objects/o", fragments());
    const parts = sent.filter(c => c.name === "UploadPartCommand");
    expect(parts.map(p => p.body!.length)).toEqual([S3_PART_BYTES, S3_PART_BYTES, 777]);
    expect(Buffer.concat(parts.map(p => p.body!))).toEqual(data);
    expect(sent.at(-1)!.input.MultipartUpload.Parts.map((p: any) => p.PartNumber)).toEqual([1, 2, 3]);
    // Below one part: a single PUT of exactly the bytes.
    sent.length = 0;
    await s3.putStream("workbenches/w/objects/p", (async function* () { yield data.subarray(0, 5); yield data.subarray(5, 9); })());
    expect(sent.map(c => c.name)).toEqual(["PutObjectCommand"]);
    expect(sent[0]!.body).toEqual(data.subarray(0, 9));
  });

  it("#4 a save must be application/octet-stream; a multipart body is 415 and stores nothing", async () => {
    const w = await workbench();
    const v1 = await files.write(w.userId, w.id, "/s.txt", Buffer.from("v1"));
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(Buffer.from("payload"))]), "x.txt");
    const res = await fetch(`${s.base}/api/v1/files/${v1.file_id}/content`, { method: "PUT", headers: { "x-dev-user": w.as, "if-match": "1" }, body: form });
    expect(res.status).toBe(415);
    expect((await res.json() as any).code).toBe("unsupported_media_type");
    expect(await versionCount(w.id)).toBe(1);
  });

  it("#5 prepare closes a source it doesn't finish (fault, failed put, size cap)", async () => {
    const w = await workbench();
    const tracked = () => {
      const state = { returned: false, served: 0 };
      const iterable: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => ({
        next: async () => { state.served++; return state.served > 200 ? { done: true, value: undefined } : { done: false, value: Buffer.alloc(64 * 1024, 0x61) }; },
        return: async () => { state.returned = true; return { done: true, value: undefined }; },
      }) };
      return { state, iterable };
    };
    const faulty = new Storage(s.pool, store, DEFAULT_STORAGE_POLICY, { faults: p => { if (p === "standalone.after_record") throw new InjectedFault(p); } });
    const a = tracked();
    await expect(faulty.prepare(w.id, a.iterable)).rejects.toBeInstanceOf(InjectedFault);
    expect(a.state.returned).toBe(true);

    const failingPut = new Storage(s.pool, {
      list: p => store.list(p), get: (k, r) => store.get(k, r), getStream: (k, r) => store.getStream(k, r), put: (k, b) => store.put(k, b), delete: k => store.delete(k),
      putStream: async (_k, src) => { for await (const _ of src) throw new Error("S3 refused the part"); },
    }, DEFAULT_STORAGE_POLICY);
    const b = tracked();
    await expect(failingPut.prepare(w.id, b.iterable)).rejects.toThrow("S3 refused the part");
    expect(b.state.returned).toBe(true);

    const c = tracked(); // 200 × 64 KiB passes the threshold but finishes: no close needed
    expect((await storage.prepare(w.id, c.iterable)).kind).toBe("standalone");
    expect(c.state.returned).toBe(false);
  });

  it("#6 HEAD on version content ignores Range", async () => {
    const w = await workbench();
    const v = await files.write(w.userId, w.id, "/h.bin", randomBytes(THRESHOLD + 1));
    recording.reset();
    const head = await fetch(`${r.base}/api/v1/files/${v.file_id}/versions/${v.id}/content`, { method: "HEAD", headers: { "x-dev-user": w.as, range: "bytes=999999999-" } });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-range")).toBeNull();
    expect(recording.gets.filter(g => g.range)).toEqual([]);
  });

  it("#7 Content-Disposition and Content-Type parameters are parsed left to right, quoted values included", async () => {
    expect(parseParameterized('form-data; filename="a; name=path"; name="file"').params).toEqual(new Map([["filename", "a; name=path"], ["name", "file"]]));
    expect(parseParameterized('multipart/form-data; boundary="x;y"; charset=utf-8').params.get("boundary")).toBe("x;y");
    expect(() => parseParameterized('form-data; name="a"; name="b"')).toThrow();
    expect(() => parseParameterized('form-data; name="unterminated')).toThrow();
    const w = await workbench();
    const res = await raw(w, pathPart("/d.txt") + filePart("content", 'form-data; filename="a; name=path"; name="file"') + "--XyZ--\r\n");
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json).toMatchObject({ size: 7 });
    const quoted = await raw(w, pathPart("/e.txt").replaceAll("XyZ", "x;y") + filePart("c").replaceAll("XyZ", "x;y") + "--x;y--\r\n", 'multipart/form-data; boundary="x;y"');
    expect(quoted.status).toBe(201);
  });
});

describe("review round 2 (ticket 47)", () => {
  it("#1 stages and stores the bytes a source yielded even when it reuses its buffer, and handles 1-byte chunks", async () => {
    const w = await workbench();
    const reusing = (chunk: number, count: number) => (async function* () {
      const buf = Buffer.alloc(chunk);
      for (let i = 0; i < count; i++) { buf.fill(i % 251); yield buf; } // mutated after each yield
    })();
    const expected = (chunk: number, count: number) => Buffer.concat(Array.from({ length: count }, (_, i) => Buffer.alloc(chunk, i % 251)));
    for (const [chunk, count] of [[1000, 10], [64 * 1024, 6], [100_000, 3]] as const) { // staged; standalone; crossing the threshold mid-chunk
      const v = await files.write(w.userId, w.id, `/reuse-${chunk}.bin`, reusing(chunk, count));
      const bytes = expected(chunk, count);
      expect(v).toMatchObject({ size: bytes.length, sha256: sha(bytes) });
      expect((await files.read(w.userId, v.file_id!)).bytes).toEqual(bytes);
    }
    for (const size of [1000, THRESHOLD + 10]) {
      const bytes = randomBytes(size);
      const v = await files.write(w.userId, w.id, `/bytewise-${size}.bin`, (async function* () { for (let i = 0; i < bytes.length; i++) { yield bytes.subarray(i, i + 1); if (i % 1000 === 0) yield Buffer.alloc(0); } })());
      expect(v).toMatchObject({ size, sha256: sha(bytes) });
      expect((await files.read(w.userId, v.file_id!)).bytes).toEqual(bytes);
    }
  });

  /** Sends a request head (and a few body bytes) on a raw socket and returns the server's first complete answer. */
  const rawRequest = (head: string) => new Promise<string>((resolve, reject) => {
    const url = new URL(s.base);
    const socket = connect(Number(url.port), url.hostname, () => socket.write(head + "abc"));
    let out = "";
    const done = () => { socket.destroy(); resolve(out); };
    socket.on("data", d => {
      out += d;
      const [headers, body = ""] = out.split("\r\n\r\n");
      const length = /\r\ncontent-length: (\d+)\r\n/i.exec(headers + "\r\n")?.[1];
      if (length !== undefined && Buffer.byteLength(body) >= Number(length)) done();
    });
    socket.on("close", () => resolve(out));
    socket.on("error", reject);
  });

  // Ticket 6-10: the answer no longer carries Connection: close; the rest of the body is drained up to the limit while
  // it is sent (proxy-upload-refusal.test.ts), so a client still writing reads the 413 instead of a reset.
  it("#2 refuses a declared Content-Length over the cap with 413 before reading the body", async () => {
    const w = await workbench();
    const v1 = await files.write(w.userId, w.id, "/cl.bin", Buffer.from("v1"));
    const save = await rawRequest(`PUT /api/v1/files/${v1.file_id}/content HTTP/1.1\r\nhost: x\r\nx-dev-user: ${w.as}\r\ncontent-type: application/octet-stream\r\nif-match: 1\r\ncontent-length: ${MAX_FILE_BYTES + 1}\r\n\r\n`);
    expect(save).toMatch(/^HTTP\/1\.1 413 /);
    expect(save).toContain('"code":"payload_too_large"');
    const upload = await rawRequest(`POST /api/v1/workbenches/${w.id}/files HTTP/1.1\r\nhost: x\r\nx-dev-user: ${w.as}\r\ncontent-type: multipart/form-data; boundary=XyZ\r\ncontent-length: ${MAX_FILE_BYTES + MAX_NON_FILE_BYTES + 1}\r\n\r\n`);
    expect(upload).toMatch(/^HTTP\/1\.1 413 /);
    expect(await versionCount(w.id)).toBe(1);
    expect(await objects(w.id)).toEqual([]); // nothing was read, so nothing was stored
  });

  it("#2 a chunked body that overflows mid-stream still gets a 413 response, not a reset", async () => {
    const w = await workbench();
    const v1 = await files.write(w.userId, w.id, "/chunked.bin", Buffer.from("v1"));
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (sent > MAX_FILE_BYTES + 4 * chunk.length) c.close(); else { sent += chunk.length; c.enqueue(chunk); } } });
    const res = await fetch(`${s.base}/api/v1/files/${v1.file_id}/content`, { method: "PUT", headers: { "x-dev-user": w.as, "content-type": "application/octet-stream", "if-match": "1" }, body, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect((await res.json() as any).code).toBe("payload_too_large");
    expect(await versionCount(w.id)).toBe(1);
    expect((await objects(w.id)).map(o => o.status)).toEqual(["orphaned"]); // refused mid-stream: the object is abandoned
  });

  it("#3 rejects a part with a Content-Transfer-Encoding other than binary, 8bit or 7bit", async () => {
    const w = await workbench();
    const body = (encoding: string) => `--XyZ\r\ncontent-disposition: form-data; name="path"\r\n\r\n/${encoding}.txt\r\n--XyZ\r\ncontent-disposition: form-data; name="file"; filename="a.txt"\r\ncontent-transfer-encoding: ${encoding}\r\n\r\naGVsbG8=\r\n--XyZ--\r\n`;
    const send = (encoding: string) => call(s.base, "POST", `/api/v1/workbenches/${w.id}/files`, { as: w.as, rawBody: body(encoding), headers: { "content-type": "multipart/form-data; boundary=XyZ" } });
    for (const bad of ["base64", "quoted-printable", "x-custom"]) {
      const res = await send(bad);
      expect(res.status).toBe(422);
      expect(res.json.code).toBe("validation_failed");
    }
    expect(await versionCount(w.id)).toBe(0);
    for (const ok of ["binary", "8bit", "7BIT"]) expect((await send(ok)).status).toBe(201);
  });

  it("#4 HEAD on file content answers from metadata, with the GET's headers and no storage read", async () => {
    const w = await workbench();
    const big = randomBytes(THRESHOLD + 5);
    const v = await files.write(w.userId, w.id, "/head.bin", big);
    recording.reset();
    for (const [path, ranged] of [[`/api/v1/files/${v.file_id}/versions/${v.id}/content`, true], [`/api/v1/files/${v.file_id}/content`, false]] as const) {
      const head = await fetch(r.base + path, { method: "HEAD", headers: { "x-dev-user": w.as, range: "bytes=0-1" } });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(big.length));
      expect(head.headers.get("content-disposition")).toMatch(/^attachment/);
      expect(head.headers.get("x-content-type-options")).toBe("nosniff");
      expect(head.headers.get("digest-sha256")).toBe(sha(big));
      expect(head.headers.get("accept-ranges")).toBe(ranged ? "bytes" : null);
    }
    expect([recording.gets.length, recording.streams.length]).toEqual([0, 0]);
    const outsider = await workbench();
    expect((await fetch(`${r.base}/api/v1/files/${v.file_id}/content`, { method: "HEAD", headers: { "x-dev-user": outsider.as } })).status).toBe(404);
  });
});
