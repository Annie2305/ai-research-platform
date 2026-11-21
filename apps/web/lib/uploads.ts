import { ApiRequestError } from "./api";
import { formatBytes } from "./format";

/**
 * Upload wording and outcomes shared by every upload entry point (the File Explorer, HC-05; the chat composer, MVP 43),
 * so the same failure reads the same everywhere. Pure: no React, no requests.
 */

/** The server's per-file upload cap (`MAX_FILE_BYTES` in the API, `MAX_UPLOAD_BYTES` in the mock), for messages only. */
export const UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;

export type UploadStatus = "waiting" | "uploading" | "done" | "failed";

export interface UploadItem {
  /** Stable within a batch: the file's position when it was chosen. */
  key: number;
  file: Blob;
  name: string;
  status: UploadStatus;
  /** The committed version number, once done. */
  version?: number;
  /** Why it failed, in user terms, once failed. */
  error?: string;
  /** Whether sending the same file again can succeed (a busy server, a lost connection, a conflict the user can clear). */
  retryable?: boolean;
  /** Sent as `Idempotency-Key` with this file's upload, and again on every Retry of it (ticket 38). */
  attemptKey?: AttemptKey;
  /** For an unknown outcome (lost answer, 5xx): the message once the key is past the replay window. */
  staleError?: string;
  /** The stale message has been shown in answer to a Retry: the next Retry sends (with a fresh key). */
  warned?: boolean;
}

/** What a failed item says now: past the replay window an exact-retry promise turns into the warning (render time). */
export function failedError(i: Pick<UploadItem, "error" | "staleError" | "attemptKey">, now = Date.now()): string | undefined {
  return i.staleError && !replayable(i.attemptKey, now) ? i.staleError : i.error;
}

/**
 * At Retry: true when the item's message promised an exact retry but its key is past the window and the warning hasn't
 * been given in answer to a Retry yet. Show `staleError` (set `warned`) instead of sending; the next Retry sends.
 */
export function retryNeedsWarning(i: Pick<UploadItem, "staleError" | "attemptKey" | "warned">, now = Date.now()): boolean {
  return !!i.staleError && !replayable(i.attemptKey, now) && !i.warned;
}

/**
 * The server keeps a key's result for 24 hours; past 23 hours from a key's first use the client no longer counts on
 * a replay: a retry then sends a fresh key, and failures warn that the file may already have been saved.
 */
export const REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000;

/** One upload request's Idempotency-Key, when it was first sent, and when this file's first attempt was. */
export interface AttemptKey { key: string; keyAt: number; firstAt: number }

/** The key to send now: the same one while it can still be replayed, otherwise a fresh one (keeping `firstAt`). */
export function attemptKey(previous: AttemptKey | undefined, now = Date.now()): AttemptKey {
  if (!previous) return { key: newIdempotencyKey(), keyAt: now, firstAt: now };
  return now - previous.keyAt < REPLAY_WINDOW_MS ? previous : { key: newIdempotencyKey(), keyAt: now, firstAt: previous.firstAt };
}

/** Whether a retry is exact: every attempt so far is within the replay window. */
export const replayable = (k: AttemptKey | undefined, now = Date.now()) => k !== undefined && now - k.firstAt < REPLAY_WINDOW_MS;

/**
 * A fresh `Idempotency-Key` (32 hex characters) for one upload. One key per file attempt, reused by Retry, so a retry
 * after a lost answer gets the version first committed instead of a second one. getRandomValues works outside secure
 * contexts too, unlike randomUUID.
 */
export function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Uploads carry an Idempotency-Key (ticket 38), so the outcome of a retry is exact. */
const RETRY_IS_SAFE = "Retry: if the file was already saved, the server returns that version instead of adding another.";
/** Past the replay window an earlier attempt may have been saved and won't be recognised. */
const MAY_BE_SAVED = "The file may already have been saved: retrying can add another version, so check its version history first.";

export interface UploadFailure {
  message: string;
  retryable: boolean;
  /** When the outcome is unknown and the retry was promised exact: the message to show once that promise lapses. */
  stale?: string;
}

/**
 * Why one file's upload failed, specific enough to act on. `folderPath` is the destination folder.
 * Statuses come first because a proxy or a closed connection may answer without the API's JSON envelope.
 */
export function uploadFailure(error: unknown, name: string, size: number, folderPath: string, exact = true): UploadFailure {
  const unknownOutcome = exact ? RETRY_IS_SAFE : MAY_BE_SAVED;
  if (!(error instanceof ApiRequestError)) {
    // fetch rejects (TypeError) when the connection fails or is closed before a response arrives. The retry reuses the
    // upload's Idempotency-Key, so a version committed before the loss is returned, never added twice.
    const lost = "The connection was lost before the server answered.";
    return { message: `${lost} ${unknownOutcome}`, retryable: true, ...(exact ? { stale: `${lost} ${MAY_BE_SAVED}` } : {}) };
  }
  const code = error.error.code;
  switch (error.status) {
    case 413:
      return size > UPLOAD_LIMIT_BYTES
        ? tooLarge(size)
        : { message: `The server refused the file as too large. Files can be at most ${formatBytes(UPLOAD_LIMIT_BYTES)}.`, retryable: false };
    case 415:
      return { message: "The server doesn't accept this kind of file.", retryable: false };
    case 422:
      // The key was used before for another request: only after a retry followed a renamed or moved folder (the path
      // differs), and the first attempt may have saved the file at the old path.
      if (code === "idempotency_key_reused") {
        return { message: `An earlier attempt of this upload went to another place, and may have saved the file there. Check ${folderPath} and its files' history, then upload the file again if it's missing.`, retryable: false };
      }
      return { message: `The server rejected the upload: ${sentence(error.message)}`, retryable: false };
    case 409:
      if (code === "idempotency_request_in_progress") return { message: "The server is still saving an earlier attempt of this upload. Wait a moment, then retry to get its result.", retryable: true };
      return code === "conflict"
        ? { message: `${folderPath} already has a folder named “${name}”. Rename or move that folder, then retry.`, retryable: true }
        : { message: `${sentence(error.message)} Retry to upload it again.`, retryable: true };
    case 403:
      return { message: "You don't have permission to upload files to this workbench.", retryable: false };
    case 404:
      return { message: destinationGone(folderPath, "unavailable"), retryable: false };
    case 401:
      return { message: "You're signed out. Sign in again, then retry.", retryable: true };
    case 503:
      return code === "staging_capacity_exceeded"
        ? { message: "Storage is busy with other uploads. Wait a moment, then retry.", retryable: true }
        : { message: "The server is unavailable right now. Wait a moment, then retry.", retryable: true };
    default:
      // A 500/502/504 can come after the commit (a proxy timing out, a crash while answering): the retry's key makes it exact.
      return error.status >= 500
        ? { message: `The server failed while answering (HTTP ${error.status}). ${unknownOutcome}`, retryable: true, ...(exact ? { stale: `The server failed while answering (HTTP ${error.status}). ${MAY_BE_SAVED}` } : {}) }
        : { message: `The upload failed (HTTP ${error.status}): ${sentence(error.message)}`, retryable: false };
  }
}

/**
 * A file over the limit, refused before it's sent: a server that refuses an oversized body before reading it closes the
 * connection, and a browser then reports a reset instead of the 413 (ticket 47), so the client can't rely on seeing it.
 */
export function tooLarge(size: number): UploadFailure {
  const shown = formatBytes(size), limit = formatBytes(UPLOAD_LIMIT_BYTES);
  // Rounded, a file just over the limit would read as the limit itself: give exact bytes then.
  return shown === limit
    ? { message: `Too large: ${byteCount(size)} bytes. Files can be at most ${byteCount(UPLOAD_LIMIT_BYTES)} bytes (${limit}).`, retryable: false }
    : { message: `Too large: ${shown}. Files can be at most ${limit}.`, retryable: false };
}

const byteCount = (n: number) => new Intl.NumberFormat().format(n);

/**
 * The destination folder can't take the file. The API answers 404 for a missing folder and for one the user can no
 * longer reach (privacy), so "unavailable" doesn't claim which; "moved" is a folder that exists somewhere not shown.
 */
export function destinationGone(folderPath: string, why: "unavailable" | "moved" | "unchecked"): string {
  if (why === "unavailable") return `${folderPath} is unavailable: it was deleted or you no longer have access to it.`;
  if (why === "moved") return `${folderPath} was moved and its new location isn't shown here. Select the folder and upload the file again.`;
  return `Couldn't check where ${folderPath} is now, so nothing was sent. Retry.`;
}

/** A server message as a sentence: capitalised, with a full stop. */
function sentence(text: string): string {
  const t = text.trim() || "no reason was given";
  const capital = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

const files = (n: number) => (n === 1 ? "1 file" : `${n} files`);

/**
 * The status line (announced politely once per change, never per animation frame). While the batch runs it says what's
 * happening, or that it's preparing between files; the summary appears only once the batch has finished.
 * `pass` is the keys being sent in this pass, in order: every file at first, only the failed ones on a retry.
 */
export function uploadStatusText(items: readonly UploadItem[], pass: readonly number[], running: boolean, destination: string): string {
  if (!running) return uploadSummaryText(items, destination);
  const current = items.find((i) => i.status === "uploading");
  if (!current) return pass.length === 1 ? `Preparing to upload 1 file to ${destination}…` : `Preparing to upload ${pass.length} files to ${destination}…`;
  return `Uploading file ${pass.indexOf(current.key) + 1} of ${pass.length} to ${destination}: ${current.name}…`;
}

/** The outcome of a finished batch. Keeps the established single-line wording when every file was uploaded. */
export function uploadSummaryText(items: readonly UploadItem[], destination: string): string {
  const done = items.filter((i) => i.status === "done");
  const failed = items.filter((i) => i.status === "failed");
  if (failed.length === 0) return `Uploaded ${done.map(doneLabel).join(", ")} to ${destination}.`;
  if (done.length === 0) return items.length === 1 ? `Couldn't upload ${failed[0]!.name} to ${destination}. ${failedError(failed[0]!)}` : `Couldn't upload ${files(failed.length)} to ${destination}.`;
  return `Uploaded ${done.length} of ${files(items.length)} to ${destination}; ${failed.length} failed.`;
}

export const doneLabel = (i: UploadItem) => `${i.name} (v${i.version})`;

/** A file's own line in the upload list. */
export function uploadItemText(i: UploadItem): string {
  switch (i.status) {
    case "waiting":
      return "Waiting";
    case "uploading":
      return "Uploading…";
    case "done":
      return `Uploaded as v${i.version}`;
    case "failed":
      return `Failed: ${failedError(i)}`;
  }
}
