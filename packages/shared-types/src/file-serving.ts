import type { ServerResponse } from "node:http";

/** Media types that a browser could render actively. Never served inline from the API origin (ADR-017). */
export const ACTIVE_MEDIA_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
]);

/** Types previewed only through the content origin (PR-4.1, ADR-017). */
export const CONTENT_ORIGIN_PREVIEW_TYPES = new Set(["text/html", "image/svg+xml", "image/png", "image/jpeg"]);


const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  pdf: "application/pdf",
};

/** Magic bytes of the media types that must prove themselves before they are served as such (security-boundaries §5.2, §5.4). */
const SIGNATURES: Record<string, Buffer> = {
  "image/png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/jpeg": Buffer.from([0xff, 0xd8, 0xff]),
  "application/pdf": Buffer.from("%PDF-", "latin1"),
};

/** False only when `mediaType` has a known signature (PNG, JPEG, PDF) and `bytes` don't start with it. */
export function hasSignatureOf(mediaType: string, bytes: Buffer): boolean {
  const signature = SIGNATURES[mediaType];
  return !signature || bytes.subarray(0, signature.length).equals(signature);
}

/** Server-assigned media type: extension plus magic-byte check, never the client's claim (security-boundaries §5.4). */
export function sniffMediaType(name: string, bytes: Buffer): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const claimed = EXTENSION_MEDIA_TYPES[ext] ?? "application/octet-stream";
  return hasSignatureOf(claimed, bytes) ? claimed : "application/octet-stream";
}

/** Length of the magic-byte signature `mediaType` must start with (0 when it has none): all a check needs to read. */
export function signatureLength(mediaType: string): number {
  return SIGNATURES[mediaType]?.length ?? 0;
}

/** One satisfiable byte range, inclusive (RFC 9110 §14.1.2). */
export interface ByteRange { start: number; end: number }

/**
 * Reads a `Range` request header against a representation of `size` bytes. Only a single `bytes=` range is honoured:
 * no header, an `If-Range` (no validator here could match it), several ranges or an unreadable value all give
 * `undefined`, meaning "send the whole representation" (a server may ignore Range, RFC 9110 §14.2). A range that
 * starts at or beyond the end is `"unsatisfiable"` (416).
 */
export function parseByteRange(range: string | undefined, size: number, ifRange?: string): ByteRange | "unsatisfiable" | undefined {
  if (range === undefined || ifRange !== undefined) return undefined;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(range);
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== "" && Number(m[2]) < start) return undefined; // invalid: ignored, like any unreadable Range
  if (start >= size) return "unsatisfiable";
  return { start, end: m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1) };
}

/** API-origin attachment headers (ADR-017, security-boundaries §5.2), without the length. */
export function attachmentHeaders(mediaType: string, filename: string, sha256: string): Record<string, string> {
  const safeType = ACTIVE_MEDIA_TYPES.has(mediaType) ? "application/octet-stream" : mediaType;
  return {
    "content-type": safeType,
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "private, no-store",
    "cross-origin-resource-policy": "same-origin",
    "digest-sha256": sha256,
  };
}

/**
 * API-origin byte serving (ADR-017, security-boundaries §5.2): always an attachment,
 * nosniff, CSP sandbox, and active types downgraded to application/octet-stream.
 * `acceptRanges` advertises `Range` support (routes that honour it). With `part`, `bytes` are that slice of a
 * `part.size`-byte version: 206 with `Content-Range`, still an attachment.
 */
export function sendFileBytesAsAttachment(res: ServerResponse, bytes: Buffer, mediaType: string, filename: string, sha256: string, options: { acceptRanges?: boolean; part?: { start: number; size: number } } = {}) {
  const { part } = options;
  res.writeHead(part ? 206 : 200, {
    ...attachmentHeaders(mediaType, filename, sha256),
    ...(options.acceptRanges || part ? { "accept-ranges": "bytes" } : {}),
    "content-length": String(bytes.length),
    ...(part ? { "content-range": `bytes ${part.start}-${part.start + bytes.length - 1}/${part.size}` } : {}),
  });
  res.end(bytes);
}

/** Content-origin preview headers (security-boundaries §5.2). Scripts are never allowed. */
export function contentOriginHeaders(mediaType: string, appOrigin: string): Record<string, string> {
  return {
    "content-type": mediaType,
    "content-security-policy": `sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; frame-ancestors ${appOrigin}`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "private, no-store",
    "cross-origin-resource-policy": "cross-origin",
  };
}
