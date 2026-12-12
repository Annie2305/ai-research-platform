import { hasSignatureOf, sniffMediaType } from "@arp/shared-types/file-serving";

/**
 * The job-worker's content checks on a Python execution's outputs (security-boundaries §4.3; D-05), after the Sandbox
 * Manager's structural ones: the extension must be on the allowlist, PNG/JPEG/PDF must start with their magic bytes,
 * text types must be valid UTF-8. The media type is assigned by the platform (`sniffMediaType` on commit), never taken
 * from the sandbox. Rejected files aren't committed; they're reported with a reason.
 */

/** D-05 (decided 2026-12-02): the output allowlist. */
export const OUTPUT_EXTENSIONS = ["csv", "tsv", "txt", "md", "json", "png", "jpg", "jpeg", "svg", "html", "pdf"] as const;
const TEXT_EXTENSIONS = new Set(["csv", "tsv", "txt", "md", "json", "svg", "html"]);

/** The log's name in the output folder. `.txt`, so it previews as text; an output with the same path is refused. */
export const LOG_NAME = "execution-log.txt";

export type ContentRejection = "extension_not_allowed" | "signature_mismatch" | "invalid_utf8" | "file_too_large" | "reserved_name" | "run_outputs_too_large" | "invalid_path" | "duplicate" | "path_conflict";

const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
/**
 * A manifest path as the platform will commit it, or why it can't be: relative to /output, at most 4 segments of
 * `[A-Za-z0-9._-]{1,128}`, no empty, `.` or `..` segment, no leading slash (security-boundaries §4.3; checked again
 * here, whatever the manager sent). The log's path is reserved, as a file and as a folder (`execution-log.txt/x.csv`).
 */
export function normaliseOutputPath(raw: string): { path: string } | { reason: ContentRejection } {
  if (typeof raw !== "string" || raw.startsWith("/") || raw.includes("\\")) return { reason: "invalid_path" };
  const parts = raw.split("/");
  if (!parts.length || parts.length > 4 || parts.some((p) => !SEGMENT.test(p) || p === "." || p === "..")) return { reason: "invalid_path" };
  if (parts[0] === LOG_NAME) return { reason: "reserved_name" };
  return { path: parts.join("/") };
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Why `path` (relative to /output) can't be committed, or null when it can. */
export function contentRejection(path: string, bytes: Buffer, maxFileBytes: number): ContentRejection | null {
  if (path === LOG_NAME) return "reserved_name";
  const ext = path.toLowerCase().split("/").pop()!.split(".").slice(1).pop() ?? "";
  if (!(OUTPUT_EXTENSIONS as readonly string[]).includes(ext)) return "extension_not_allowed";
  if (bytes.length > maxFileBytes) return "file_too_large";
  if (TEXT_EXTENSIONS.has(ext)) {
    try { utf8.decode(bytes); } catch { return "invalid_utf8"; }
    return null;
  }
  // Binary types prove themselves by their magic bytes (PNG, JPEG, PDF), exactly as the platform will type them.
  const mediaType = sniffMediaType(path, bytes);
  if (mediaType === "application/octet-stream" || !hasSignatureOf(mediaType, bytes)) return "signature_mismatch";
  return null;
}

/** The newest `max` bytes of a log, as text (a cut multi-byte character is replaced). */
export function tail(bytes: Buffer, max = 8 * 1024): string {
  return bytes.subarray(Math.max(0, bytes.length - max)).toString("utf8");
}

export interface LogHeader {
  executionId: string;
  jobId: string;
  status: string;
  failureCode: string | null;
  exitCode: number | null;
  durationMs: number | null;
  environment: { image_digest?: string | null; python_version?: string | null; package_manifest_sha256?: string | null } | null;
  /** Why the run ended, when the manager or the job-worker said so. */
  note?: string | null;
}

/**
 * The execution log committed with the outputs: a header, then the newest kept bytes of stdout and stderr. A cancelled
 * execution's log says so on its first line (agent-tools.md › Cancellation: "committed with a cancelled marker").
 */
export function executionLog(h: LogHeader, stdout: Buffer, stderr: Buffer): Buffer {
  const lines = [
    ...(h.status === "cancelled" ? ["CANCELLED: this execution was cancelled; no outputs were committed."] : []),
    `execution_id: ${h.executionId}`,
    `job_id: ${h.jobId}`,
    `status: ${h.status}`,
    `failure_code: ${h.failureCode ?? "none"}`,
    `exit_code: ${h.exitCode ?? "none"}`,
    `duration_ms: ${h.durationMs ?? "unknown"}`,
    `image_digest: ${h.environment?.image_digest ?? "unknown"}`,
    `python_version: ${h.environment?.python_version ?? "unknown"}`,
    `package_manifest_sha256: ${h.environment?.package_manifest_sha256 ?? "unknown"}`,
    ...(h.note ? [`note: ${h.note}`] : []),
    "",
    `--- stdout (${stdout.length} bytes kept) ---`,
  ];
  return Buffer.concat([Buffer.from(`${lines.join("\n")}\n`), stdout, Buffer.from(`\n--- stderr (${stderr.length} bytes kept) ---\n`), stderr, Buffer.from("\n")]);
}
