import { createHash } from "node:crypto";
import { matchRealApiRoute } from "./api-backend";

/**
 * Header and logging rules of the same-origin `/api` proxy (`app/api/[...path]/route.ts`). Server-only.
 */

// Hop-by-hop headers (RFC 9110 §7.6.1) belong to one connection and are never forwarded.
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

/** Removes hop-by-hop headers, including every header the `Connection` header nominates. */
function stripHopByHop(headers: Headers): Headers {
  const nominated = (headers.get("connection") ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  for (const name of [...HOP_BY_HOP, ...nominated]) headers.delete(name);
  return headers;
}

/**
 * Headers sent to the backend. Caller-supplied forwarding headers are dropped, because only this proxy may state
 * them; `host` and `expect` are dropped too (`expect: 100-continue` was answered here, and fetch refuses it).
 */
export function upstreamRequestHeaders(incoming: Headers): Headers {
  const host = incoming.get("host") ?? "";
  const headers = stripHopByHop(new Headers(incoming));
  for (const name of [...headers.keys()]) {
    if (name === "forwarded" || name.startsWith("x-forwarded-")) headers.delete(name);
  }
  headers.delete("host");
  headers.delete("expect");
  headers.set("x-forwarded-host", host);
  // Only encodings fetch decodes: a browser's `zstd` (or anything newer) could otherwise come back undecoded.
  headers.set("accept-encoding", "gzip, deflate, br");
  return headers;
}

/** Headers returned to the browser. fetch has already decoded a compressed body, so its encoding and length go. */
export function downstreamResponseHeaders(upstream: Headers): Headers {
  const headers = stripHopByHop(new Headers(upstream));
  if (headers.has("content-encoding")) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  return headers;
}

const hashed = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

/**
 * A pathname that is safe to log (security-boundaries §7). Paths can carry credentials (`/api/v1/downloads/{token}`),
 * so a known route logs its pattern with the `token` segment replaced by its SHA-256 (the hash the API logs and
 * stores); any other path logs only its hash. Matching uses the same pattern as routing, never the decoded text.
 */
export function loggablePath(pathname: string): string {
  const route = matchRealApiRoute(pathname);
  if (!route) return `[unlisted route ${hashed(pathname)}]`;
  const segments = pathname.split("/");
  return route.split("/").map((part, i) => {
    if (part !== ":token") return part;
    let token = segments[i] ?? "";
    try { token = decodeURIComponent(token); } catch { /* hash the raw segment */ }
    return hashed(token);
  }).join("/");
}

/**
 * A fetch failure, safe to log: the error's name and code (and its cause's code), never its message, which can quote
 * the target URL and so a token.
 */
export function loggableFetchError(error: unknown): string {
  const e = error as { name?: unknown; code?: unknown; cause?: { code?: unknown; errors?: { code?: unknown }[] } } | null;
  const word = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : undefined);
  // A failed connect to every address of a host is an AggregateError whose parts carry the codes.
  const causeCode = word(e?.cause?.code) ?? (Array.isArray(e?.cause?.errors) ? word(e.cause.errors[0]?.code) : undefined);
  const parts = [word(e?.name) ?? "Error", word(e?.code), causeCode].filter(Boolean);
  return parts.join(" ");
}
