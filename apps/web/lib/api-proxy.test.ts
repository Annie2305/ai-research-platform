import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { downstreamResponseHeaders, loggableFetchError, loggablePath, upstreamRequestHeaders } from "./api-proxy";

const sha = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;

it("logs a download link's route with the token hashed, never the token", () => {
  const token = "live-download-token-123";
  expect(loggablePath(`/api/v1/downloads/${token}`)).toBe(`/api/v1/downloads/${sha(token)}`);
  // Percent-encoding doesn't change the hash: it is the decoded token, as the API hashes it.
  expect(loggablePath("/api/v1/downloads/%6Cive-download-token-123")).toBe(`/api/v1/downloads/${sha(token)}`);
  expect(loggablePath("/api/v1/files/f1/versions/v1/content")).toBe("/api/v1/files/:fileId/versions/:versionId/content");
});

it("logs only a hash for a path that matches no listed route", () => {
  const path = "/api/v1/downloads/secret-token/extra";
  const logged = loggablePath(path);
  expect(logged).toBe(`[unlisted route ${sha(path)}]`);
  expect(logged).not.toContain("secret-token");
});

it("drops hop-by-hop, Connection-nominated and caller-supplied forwarding headers on the request", () => {
  const out = upstreamRequestHeaders(new Headers({
    host: "arp.example",
    connection: "keep-alive, X-Secret-Hop",
    "x-secret-hop": "1",
    "keep-alive": "timeout=5",
    expect: "100-continue",
    forwarded: "for=1.2.3.4",
    "x-forwarded-for": "1.2.3.4",
    "x-forwarded-host": "evil.example",
    "x-forwarded-proto": "https",
    cookie: "arp_session=s",
    "idempotency-key": "key-12345678",
    "accept-encoding": "zstd, br, gzip",
  }));
  for (const name of ["connection", "x-secret-hop", "keep-alive", "expect", "forwarded", "x-forwarded-for", "x-forwarded-proto", "host"]) {
    expect(out.has(name), name).toBe(false);
  }
  expect(out.get("x-forwarded-host")).toBe("arp.example");
  expect(out.get("accept-encoding")).toBe("gzip, deflate, br");
  expect(out.get("cookie")).toBe("arp_session=s");
  expect(out.get("idempotency-key")).toBe("key-12345678");
});

it("drops hop-by-hop and Connection-nominated headers on the response, and a decoded body's encoding", () => {
  const out = downstreamResponseHeaders(new Headers({
    connection: "x-upstream-hop",
    "x-upstream-hop": "1",
    "transfer-encoding": "chunked",
    "content-encoding": "gzip",
    "content-length": "10",
    etag: '"3"',
  }));
  for (const name of ["connection", "x-upstream-hop", "transfer-encoding", "content-encoding", "content-length"]) {
    expect(out.has(name), name).toBe(false);
  }
  expect(out.get("etag")).toBe('"3"');
  expect(downstreamResponseHeaders(new Headers({ "content-length": "10" })).get("content-length")).toBe("10");
});

it("logs a fetch failure by name and codes only, never its message (which can quote the URL and a token)", () => {
  const error = new TypeError("fetch failed: http://api:8080/api/v1/downloads/live-token", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  expect(loggableFetchError(error)).toBe("TypeError ECONNREFUSED");
  expect(loggableFetchError(Object.assign(new Error("x live-token"), { name: "AbortError", code: 20 }))).toBe("AbortError");
  expect(loggableFetchError(new TypeError("fetch failed", { cause: new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" })]) }))).toBe("TypeError ECONNREFUSED");
  expect(loggableFetchError(null)).toBe("Error");
  expect(loggableFetchError({ name: "has space live-token" })).toBe("Error");
});
