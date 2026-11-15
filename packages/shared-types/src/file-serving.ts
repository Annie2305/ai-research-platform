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

/**
 * API-origin byte serving (ADR-017, security-boundaries §5.2): always an attachment,
 * nosniff, CSP sandbox, and active types downgraded to application/octet-stream.
 */
export function sendFileBytesAsAttachment(res: ServerResponse, bytes: Buffer, mediaType: string, filename: string, sha256: string) {
  const safeType = ACTIVE_MEDIA_TYPES.has(mediaType) ? "application/octet-stream" : mediaType;
  res.writeHead(200, {
    "content-type": safeType,
    "content-length": String(bytes.length),
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "private, no-store",
    "cross-origin-resource-policy": "same-origin",
    "digest-sha256": sha256,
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
