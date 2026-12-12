/**
 * Structural validation of a sandbox's /output (security-boundaries §4.3), done by the manager on the tar the engine
 * produces, before anything leaves its host. Only regular files with normalised relative paths (at most 4 segments,
 * each `[A-Za-z0-9._-]{1,128}`) are accepted; symlinks, hard links (both names), devices, FIFOs and anything else are
 * rejected, as are files over the per-file cap. More files than the file cap, or more logical bytes than the output
 * quota, keeps nothing. Content checks (extension allowlist,
 * magic bytes, UTF-8) are the job-worker's (ticket 27).
 */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { readTar, type EntryType } from "./tar.ts";

export const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_DEPTH = 4;

export type RejectReason = "symlink" | "hard_link" | "device" | "fifo" | "unsupported_type" | "invalid_path" | "file_too_large" | "duplicate";

export interface AcceptedOutput {
  path: string;
  size: number;
  sha256: string;
}
export interface RejectedOutput {
  name: string;
  reason: RejectReason;
}
export interface OutputCollection {
  accepted: AcceptedOutput[];
  rejected: RejectedOutput[];
  /** Regular files seen (accepted or not, hard-link names included). */
  fileCount: number;
  /** Logical bytes of the regular files seen (a sparse file counts at its full length). */
  logicalBytes: number;
  /**
   * Set when the output broke a quota: more than `maxFiles` regular files, or more than `maxTotalBytes` of logical
   * content. Collection stops there and keeps nothing (`accepted` is empty); the execution is `output_quota_exceeded`.
   */
  exceeded: "files" | "bytes" | null;
}

/** A relative output path in canonical form, or null. Leading "./" is tolerated; nothing else is normalised. */
export function normaliseOutputPath(raw: string): string | null {
  const trimmed = raw.replace(/^\.\//, "").replace(/\/$/, "");
  if (trimmed === "" || trimmed.startsWith("/")) return null;
  const segments = trimmed.split("/");
  if (segments.length > MAX_DEPTH) return null;
  for (const s of segments) if (!SEGMENT.test(s) || s === "." || s === "..") return null;
  return segments.join("/");
}

const REASONS: Partial<Record<EntryType, RejectReason>> = {
  symlink: "symlink",
  hardlink: "hard_link",
  chardev: "device",
  blockdev: "device",
  fifo: "fifo",
  other: "unsupported_type",
};

/** A printable, bounded form of an entry name for the rejected list (names come from untrusted code). */
export function displayName(name: string): string {
  // Replace C0/C1 control characters with U+FFFD and cap the length.
  const cleaned = Array.from(name, (ch) => (/[\u0000-\u001f\u007f-\u009f]/.test(ch) ? "�" : ch)).join("");
  return cleaned.length > 512 ? cleaned.slice(0, 512) + "…" : cleaned;
}

/**
 * Reads the engine's tar of /output (entries named `output/…`), writes accepted files under `destDir`, and returns the
 * manifest. Every accepted file is hashed while it is written. Reading is bounded: the logical size of every regular
 * file (rejected ones too) counts against `maxTotalBytes` *before* its body is read, so a sparse or oversized file can't
 * make the manager read or write more than the quota; `signal` aborts a collection that takes too long.
 */
export async function collectOutputs(
  source: AsyncIterable<Buffer | Uint8Array | string>,
  destDir: string,
  limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number },
  options: { signal?: AbortSignal; root?: string } = {},
): Promise<OutputCollection> {
  const root = options.root ?? "output";
  const accepted = new Map<string, AcceptedOutput>();
  const rejected: RejectedOutput[] = [];
  const seen = new Set<string>();
  const rejectedPaths = new Set<string>();
  let fileCount = 0;
  let logicalBytes = 0;
  let exceeded: OutputCollection["exceeded"] = null;
  await mkdir(destDir, { recursive: true, mode: 0o700 });

  const unaccept = async (path: string, reason: RejectReason) => {
    if (accepted.delete(path)) await rm(join(destDir, path), { force: true });
    if (!rejectedPaths.has(path)) {
      rejectedPaths.add(path);
      rejected.push({ name: path, reason });
    }
  };

  for await (const { entry, body } of readTar(source)) {
    options.signal?.throwIfAborted();
    let name = entry.name;
    if (name === root || name === `${root}/`) continue;
    if (entry.type === "file" || entry.type === "hardlink") {
      fileCount++;
      logicalBytes += entry.size;
      if (fileCount > limits.maxFiles) exceeded = "files";
      else if (logicalBytes > limits.maxTotalBytes) exceeded = "bytes";
      if (exceeded) break; // stops reading the engine's stream; nothing collected so far is kept
    }
    if (!name.startsWith(`${root}/`)) {
      rejected.push({ name: displayName(name), reason: "invalid_path" });
      continue;
    }
    name = name.slice(root.length + 1);
    if (entry.type === "directory") continue; // only files are outputs; a file below a bad directory fails its own path check
    const path = normaliseOutputPath(name);
    const reported = path ?? displayName(name.replace(/\/$/, ""));

    if (entry.type === "hardlink") {
      // Both names of a hard-linked file are refused: the link entry and the file it points to.
      await unaccept(reported, "hard_link");
      const target = entry.linkname.startsWith(`${root}/`) ? normaliseOutputPath(entry.linkname.slice(root.length + 1)) : null;
      if (target) await unaccept(target, "hard_link");
      continue;
    }
    const typeReason = REASONS[entry.type];
    if (typeReason) {
      rejected.push({ name: reported, reason: typeReason });
      rejectedPaths.add(reported);
      continue;
    }
    if (path === null) {
      rejected.push({ name: reported, reason: "invalid_path" });
      continue;
    }
    // Already refused, e.g. the target of a hard link whose link entry came first: never accept it afterwards.
    if (rejectedPaths.has(path)) continue;
    if (seen.has(path)) {
      await unaccept(path, "duplicate");
      continue;
    }
    seen.add(path);
    if (entry.size > limits.maxFileBytes) {
      // Not written; its body is skipped (already counted against the byte budget, so the skip is bounded).
      rejected.push({ name: path, reason: "file_too_large" });
      rejectedPaths.add(path);
      continue;
    }

    const target = join(destDir, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const hash = createHash("sha256");
    const hasher = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.from(body), hasher, createWriteStream(target, { flags: "wx", mode: 0o600 }), options.signal ? { signal: options.signal } : {});
    accepted.set(path, { path, size: entry.size, sha256: hash.digest("hex") });
  }

  if (exceeded) {
    await rm(destDir, { recursive: true, force: true });
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    return { accepted: [], rejected, fileCount, logicalBytes, exceeded };
  }
  const sorted = [...accepted.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { accepted: sorted, rejected, fileCount, logicalBytes, exceeded };
}
