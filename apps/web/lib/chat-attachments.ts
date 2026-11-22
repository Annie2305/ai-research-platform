import type { File as ApiFile } from "@arp/shared-types";
import { ApiRequestError, api } from "./api";
import { chatDraftKey, clearDraft, readDraft, writeDraft } from "./drafts";
import { attemptKey, failedError, replayable, retryNeedsWarning, tooLarge, UPLOAD_LIMIT_BYTES, uploadFailure, uploadStatusText, type AttemptKey, type UploadItem } from "./uploads";

/**
 * File references for the chat composer (MVP 43): files picked with `@` and files dropped or chosen from the desktop.
 *
 * Each workbench + chat session has its own list, held in memory beside the composer text (`chatDraftKey` + ":attachments",
 * stored through `drafts.ts`), so switching chats or workbenches keeps it and a reload clears it, like the text draft.
 * Uploads run here rather than in a component, so they finish (and land on the right chat) even when another chat or
 * workbench is open. Every async result is applied only to the chip and attempt that started it.
 *
 * Desktop files go to the workbench's fixed `/uploads` folder (Product Owner, 2026-11-20), created when first needed, and are
 * always sent create-only (`expected_version=0`). A same-named file answers 409 `version_conflict`, and the user then
 * chooses: a new version of that file (conditional on the version the dialog showed, sent to the file by ID), keep both
 * (the next free `name (n).ext`, also create-only), or cancel. Nothing is ever overwritten silently.
 */

export const MAX_FILE_REFS = 20;
export const UPLOADS_FOLDER = "/uploads";
/** How many numbered names "Keep both" tries before giving up. */
const KEEP_BOTH_TRIES = 50;

export type ChipStatus = "resolving" | "waiting" | "uploading" | "ready" | "failed" | "collision";

/** What an upload sends next: create-only first; after a collision, the user's choice. */
export type UploadMode = { kind: "create" } | { kind: "new-version"; fileId: string; expected: number } | { kind: "keep-both"; next: number };

/** The file already at the destination, as the collision dialog shows it. */
export interface Existing {
  fileId: string;
  path: string;
  version: number;
}

export interface Chip {
  /** Stable within the session's list. */
  key: number;
  source: "mention" | "upload";
  /** The referenced file's name (an upload's final name once committed). */
  name: string;
  /** The referenced file's path, or an upload's destination until it's committed. */
  path: string;
  status: ChipStatus;
  fileId?: string;
  /** The exact committed version this message will reference. */
  versionId?: string;
  version?: number;
  error?: string;
  retryable?: boolean;
  /** Uploads only. */
  file?: Blob;
  mode?: UploadMode;
  existing?: Existing;
  /** Shown in the collision dialog when the decision has to be made again. */
  note?: string;
  /** Bumped each time work starts on the chip; a result from an older attempt is dropped. */
  attempt: number;
  /**
   * Uploads only: one `Idempotency-Key` per distinct request this file sends (create at a path, a new version of a file
   * at a base version), reused when that request is retried (ticket 38).
   */
  idempotencyKeys?: Readonly<Record<string, AttemptKey>>;
  /** The key of the request last sent, so a failure (and a later Retry) knows whether its retry is exact. */
  sentKey?: AttemptKey;
  /** See `UploadItem.staleError` / `warned` (uploads.ts). */
  staleError?: string;
  warned?: boolean;
}

export interface SessionAttachments {
  workbenchId: string;
  chips: readonly Chip[];
  /** The upload keys sent in the current or last pass, in order (for "file 2 of 3"). */
  pass: readonly number[];
  running: boolean;
  /** "/uploads in CoWoS-AP6", for the status line. */
  destination: string;
}

const EMPTY: SessionAttachments = { workbenchId: "", chips: [], pass: [], running: false, destination: UPLOADS_FOLDER };

export const attachmentsKey = (workbenchId: string, sessionId: string) => `${chatDraftKey(workbenchId, sessionId)}:attachments`;

const listeners = new Set<() => void>();
const uploadListeners = new Set<(workbenchId: string) => void>();
let nextKey = 1;

export function subscribeAttachments(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Called with the workbench ID whenever a chat upload commits a file (the Explorer refreshes). */
export function subscribeUploads(listener: (workbenchId: string) => void): () => void {
  uploadListeners.add(listener);
  return () => uploadListeners.delete(listener);
}

export function readAttachments(key: string | null): SessionAttachments {
  return (key && readDraft<SessionAttachments>(key)) || EMPTY;
}

function write(key: string, next: SessionAttachments) {
  if (next.chips.length === 0 && !next.running) clearDraft(key);
  else writeDraft(key, next);
  listeners.forEach((l) => l());
}

function patch(key: string, change: (a: SessionAttachments) => SessionAttachments) {
  write(key, change(readAttachments(key)));
}

/** Changes one chip, only if it still exists and is on `attempt` (when given). Returns whether it applied. */
function patchChip(key: string, chipKey: number, change: Partial<Chip>, attempt?: number): boolean {
  const current = readAttachments(key).chips.find((c) => c.key === chipKey);
  if (!current || (attempt !== undefined && current.attempt !== attempt)) return false;
  patch(key, (a) => ({ ...a, chips: a.chips.map((c) => (c.key === chipKey ? { ...c, ...change } : c)) }));
  return true;
}

const chipOf = (key: string, chipKey: number) => readAttachments(key).chips.find((c) => c.key === chipKey);

export const fileRefCount = (a: SessionAttachments) => a.chips.length;

/** The version IDs to send, or null while any reference isn't ready (resolving, uploading, failed, undecided). */
export function sendableRefs(a: SessionAttachments): string[] | null {
  if (a.chips.some((c) => c.status !== "ready" || !c.versionId)) return null;
  return [...new Set(a.chips.map((c) => c.versionId!))];
}

/** Why Send is unavailable because of references, or null. */
export function pendingReason(a: SessionAttachments): string | null {
  const count = (s: ChipStatus | ChipStatus[]) => a.chips.filter((c) => ([] as ChipStatus[]).concat(s).includes(c.status)).length;
  const busy = count(["resolving", "waiting", "uploading"]);
  const undecided = count("collision");
  const failed = count("failed");
  if (undecided) return `${files(undecided)} ${undecided === 1 ? "needs" : "need"} a decision: a file with that name already exists in ${UPLOADS_FOLDER}.`;
  if (failed) return `Retry or remove ${failed === 1 ? "the file that failed" : `the ${failed} files that failed`} before sending.`;
  if (busy) return `Waiting for ${files(busy)} to finish uploading before sending.`;
  return null;
}

const files = (n: number) => (n === 1 ? "1 file" : `${n} files`);

/** Room left under the contract's 20 references; a message that would exceed it says so. */
function room(key: string, wanted: number): { take: number; refused: string | null } {
  const left = Math.max(0, MAX_FILE_REFS - readAttachments(key).chips.length);
  if (wanted <= left) return { take: wanted, refused: null };
  return { take: left, refused: `A message can reference at most ${MAX_FILE_REFS} files; ${files(wanted - left)} ${wanted - left === 1 ? "wasn't" : "weren't"} added.` };
}

// ---------------------------------------------------------------- @ references

/**
 * Adds an existing file, pinned to its latest committed version at the moment it's chosen. Returns a message when
 * nothing was added (already referenced, or the 20-reference limit).
 */
export function addMention(workbenchId: string, sessionId: string, file: ApiFile): string | null {
  const key = attachmentsKey(workbenchId, sessionId);
  if (readAttachments(key).chips.some((c) => c.fileId === file.id && c.status !== "failed")) return `${file.path} is already referenced in this message.`;
  const { take, refused } = room(key, 1);
  if (!take) return refused;
  const chip: Chip = { key: nextKey++, source: "mention", name: file.name!, path: file.path!, fileId: file.id!, status: "resolving", attempt: 1 };
  patch(key, (a) => ({ ...a, workbenchId, chips: [...a.chips, chip] }));
  void pin(key, chip.key, chip.attempt);
  return null;
}

/** Looks up the file's latest committed version by ID (never its path, which may have changed). */
async function pin(key: string, chipKey: number, attempt: number) {
  const chip = chipOf(key, chipKey);
  if (!chip?.fileId) return;
  try {
    const [file, versions] = await Promise.all([api.getFile(chip.fileId), api.listVersions(chip.fileId)]);
    const latest = versions.find((v) => v.version === file.latest_version) ?? versions[0];
    if (!latest) throw new Error("no versions");
    patchChip(key, chipKey, { status: "ready", versionId: latest.id, version: latest.version, name: file.name ?? chip.name, path: file.path ?? chip.path, error: undefined }, attempt);
  } catch (e) {
    const gone = e instanceof ApiRequestError && (e.status === 404 || e.status === 403);
    patchChip(key, chipKey, {
      status: "failed",
      error: gone ? `${chip.path} is unavailable: it was deleted or you no longer have access to it.` : `Couldn't look up ${chip.path}'s latest version. Retry.`,
      retryable: !gone,
    }, attempt);
  }
}

// ---------------------------------------------------------------- desktop files

/** Adds dropped or chosen desktop files and starts uploading them to /uploads. Returns a message when some weren't added. */
export function addUploads(workbenchId: string, workbenchName: string | undefined, sessionId: string, picked: readonly globalThis.File[]): string | null {
  const key = attachmentsKey(workbenchId, sessionId);
  const { take, refused } = room(key, picked.length);
  const chips: Chip[] = picked.slice(0, take).map((file) => ({
    key: nextKey++,
    source: "upload",
    name: file.name,
    path: joinUploads(file.name),
    file,
    status: "waiting",
    mode: { kind: "create" },
    attempt: 0,
  }));
  if (chips.length) {
    patch(key, (a) => ({
      ...a,
      workbenchId,
      destination: workbenchName ? `${UPLOADS_FOLDER} in ${workbenchName}` : UPLOADS_FOLDER,
      chips: [...a.chips, ...chips],
      // A running pass grows; otherwise these files start a new one.
      pass: a.running ? [...a.pass, ...chips.map((c) => c.key)] : chips.map((c) => c.key),
    }));
    void runUploads(key, workbenchId);
  }
  return refused;
}

const joinUploads = (name: string) => `${UPLOADS_FOLDER}/${name}`;

/** `data.csv` → `data (2).csv`; `README` → `README (2)`; `.env` → `.env (2)`. */
export function numberedName(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

const running = new Set<string>();

/** Sends the session's waiting uploads one at a time, continuing past failures and collisions. */
async function runUploads(key: string, workbenchId: string) {
  if (running.has(key)) return; // the running loop picks up new files
  running.add(key);
  patch(key, (a) => ({ ...a, running: true }));
  try {
    for (;;) {
      const next = readAttachments(key).chips.find((c) => c.status === "waiting");
      if (!next) break;
      const attempt = next.attempt + 1;
      patchChip(key, next.key, { status: "uploading", attempt, error: undefined, retryable: undefined });
      await uploadOne(key, workbenchId, { ...next, attempt });
    }
  } finally {
    running.delete(key);
    // Cleared meanwhile (chat deleted, message sent): don't recreate the list.
    if (readDraft(key)) patch(key, (a) => ({ ...a, running: false }));
  }
}

/**
 * The chip's Idempotency-Key for one request (`create:<path>`, `save:<file>:<base>`): made the first time it's sent,
 * reused by retries while the server can replay it, then replaced (`attemptKey`). Remembered as the chip's last key,
 * so a failure knows whether its retry is exact.
 */
function idempotencyKeyFor(key: string, chipKey: number, request: string): AttemptKey {
  const k = attemptKey(chipOf(key, chipKey)?.idempotencyKeys?.[request]);
  patch(key, (a) => ({ ...a, chips: a.chips.map((c) => (c.key === chipKey ? { ...c, sentKey: k, idempotencyKeys: { ...c.idempotencyKeys, [request]: k } } : c)) }));
  return k;
}

async function uploadOne(key: string, workbenchId: string, chip: Chip) {
  const { file, mode = { kind: "create" }, attempt } = chip;
  if (!file) return;
  if (file.size > UPLOAD_LIMIT_BYTES) {
    patchChip(key, chip.key, { status: "failed", error: tooLarge(file.size).message, retryable: false }, attempt);
    return;
  }
  const committed = (v: { id?: string; file_id?: string; version?: number }, name: string, path: string) => {
    patchChip(key, chip.key, { status: "ready", versionId: v.id, fileId: v.file_id, version: v.version, name, path, existing: undefined, note: undefined, mode: undefined }, attempt);
    // Committed even if the chip was removed meanwhile: the file is in /uploads, so the Explorer must show it.
    uploadListeners.forEach((l) => l(workbenchId));
  };
  const failed = (e: unknown) => {
    const f = uploadFailure(e, chip.name, file.size, UPLOADS_FOLDER, replayable(chipOf(key, chip.key)?.sentKey));
    patchChip(key, chip.key, { status: "failed", error: f.message, retryable: f.retryable, staleError: f.stale, warned: false }, attempt);
  };
  const isCode = (e: unknown, ...codes: string[]) => e instanceof ApiRequestError && e.status === 409 && codes.includes(e.error.code);

  if (mode.kind === "new-version") {
    // By file ID, conditional on the version the dialog showed: a change since then conflicts instead of being overwritten.
    try {
      const v = await api.saveContent(mode.fileId, mode.expected, file, idempotencyKeyFor(key, chip.key, `save:${mode.fileId}:${mode.expected}`).key);
      const now = await api.getFile(mode.fileId).catch(() => null);
      committed(v, now?.name ?? chip.name, now?.path ?? chip.existing?.path ?? chip.path);
    } catch (e) {
      if (isCode(e, "version_conflict")) {
        const now = await api.getFile(mode.fileId).catch(() => null);
        if (now?.latest_version) {
          patchChip(key, chip.key, {
            status: "collision",
            existing: { fileId: mode.fileId, path: now.path!, version: now.latest_version },
            note: `${now.path} changed while you were deciding: it's now version ${now.latest_version}. Choose again.`,
          }, attempt);
          return;
        }
      }
      if (e instanceof ApiRequestError && e.status === 404) {
        patchChip(key, chip.key, { status: "failed", error: `${chip.existing?.path ?? chip.path} is unavailable: it was deleted or you no longer have access to it. Remove this file and add it again.`, retryable: false }, attempt);
        return;
      }
      failed(e);
    }
    return;
  }

  if (mode.kind === "keep-both") {
    for (let n = mode.next; n < mode.next + KEEP_BOTH_TRIES; n++) {
      if (chipOf(key, chip.key)?.attempt !== attempt) return; // removed or restarted meanwhile
      const name = numberedName(chip.name, n);
      try {
        const v = await api.uploadFile(workbenchId, joinUploads(name), file, 0, idempotencyKeyFor(key, chip.key, `create:${joinUploads(name)}`).key);
        committed(v, name, joinUploads(name));
        return;
      } catch (e) {
        if (isCode(e, "version_conflict", "conflict")) continue; // taken: try the next number
        // Retry continues from this number, never from one already known to be taken.
        if (patchChip(key, chip.key, { mode: { kind: "keep-both", next: n } }, attempt)) failed(e);
        return;
      }
    }
    patchChip(key, chip.key, { status: "failed", error: `Couldn't find a free name for ${chip.name} in ${UPLOADS_FOLDER}. Rename the file, then add it again.`, retryable: false }, attempt);
    return;
  }

  try {
    const v = await api.uploadFile(workbenchId, chip.path, file, 0, idempotencyKeyFor(key, chip.key, `create:${chip.path}`).key);
    committed(v, chip.name, chip.path);
  } catch (e) {
    if (!isCode(e, "version_conflict")) return failed(e);
    const existing = await findExisting(workbenchId, chip.name).catch(() => null);
    // Not found (renamed or deleted since the conflict, or the lookup failed): Retry sends create-only again.
    if (!existing) patchChip(key, chip.key, { status: "failed", error: `${chip.path} already exists, and its details couldn't be loaded. Retry.`, retryable: true }, attempt);
    else patchChip(key, chip.key, { status: "collision", existing, note: undefined }, attempt);
  }
}

/** The live file at /uploads/<name>: looked up through the folder's ID, by name. Null when there's none. */
async function findExisting(workbenchId: string, name: string): Promise<Existing | null> {
  const root = await api.listFolder(workbenchId);
  const folder = root.folders?.find((f) => f.name === UPLOADS_FOLDER.slice(1));
  if (!folder?.id) return null;
  const listing = await api.listFolder(workbenchId, folder.id);
  const file = listing.files?.find((f) => f.name === name && !f.deleted);
  return file?.id && file.latest_version ? { fileId: file.id, path: file.path!, version: file.latest_version } : null;
}

export type CollisionChoice = "new-version" | "keep-both" | "cancel";

/** The user's answer for a same-named file. Cancel removes the chip and uploads nothing. */
export function resolveCollision(workbenchId: string, sessionId: string, chipKey: number, choice: CollisionChoice) {
  const key = attachmentsKey(workbenchId, sessionId);
  const chip = chipOf(key, chipKey);
  if (!chip || chip.status !== "collision" || !chip.existing) return;
  if (choice === "cancel") return removeChip(workbenchId, sessionId, chipKey);
  const mode: UploadMode = choice === "new-version" ? { kind: "new-version", fileId: chip.existing.fileId, expected: chip.existing.version } : { kind: "keep-both", next: 2 };
  patch(key, (a) => ({
    ...a,
    chips: a.chips.map((c) => (c.key === chipKey ? { ...c, status: "waiting", mode, note: undefined } : c)),
    pass: a.running ? (a.pass.includes(chipKey) ? a.pass : [...a.pass, chipKey]) : [chipKey],
  }));
  void runUploads(key, workbenchId);
}

/** Retries a failed chip: an upload re-sends with the same choice; a reference looks up its version again. */
export function retryChip(workbenchId: string, sessionId: string, chipKey: number) {
  const key = attachmentsKey(workbenchId, sessionId);
  const chip = chipOf(key, chipKey);
  if (!chip || chip.status !== "failed" || !chip.retryable) return;
  // Past the replay window the exact-retry promise lapsed: say so first; the next Retry sends with a fresh key (ticket 38).
  if (chip.source === "upload" && retryNeedsWarning({ staleError: chip.staleError, attemptKey: chip.sentKey, warned: chip.warned })) {
    patchChip(key, chipKey, { error: chip.staleError, warned: true });
    return;
  }
  if (chip.source === "mention") {
    const attempt = chip.attempt + 1;
    patchChip(key, chipKey, { status: "resolving", error: undefined, retryable: undefined, attempt });
    void pin(key, chipKey, attempt);
    return;
  }
  patch(key, (a) => ({
    ...a,
    chips: a.chips.map((c) => (c.key === chipKey ? { ...c, status: "waiting", error: undefined, retryable: undefined, staleError: undefined } : c)),
    // A retry during a running pass keeps the file's place in it, so "file N of M" stays right.
    pass: a.running ? (a.pass.includes(chipKey) ? a.pass : [...a.pass, chipKey]) : [chipKey],
  }));
  void runUploads(key, workbenchId);
}

/** Removes a reference from the message. An upload already sent may still commit; it then stays in /uploads, unreferenced. */
export function removeChip(workbenchId: string, sessionId: string, chipKey: number) {
  const key = attachmentsKey(workbenchId, sessionId);
  patch(key, (a) => ({ ...a, chips: a.chips.filter((c) => c.key !== chipKey), pass: a.pass.filter((k) => k !== chipKey) }));
}

/** Marks references the server refused at send time (deleted, or no longer accessible) after checking each by ID. */
export async function markUnavailable(workbenchId: string, sessionId: string): Promise<number> {
  const key = attachmentsKey(workbenchId, sessionId);
  const ready = readAttachments(key).chips.filter((c) => c.status === "ready" && c.fileId);
  let gone = 0;
  await Promise.all(
    ready.map(async (c) => {
      const file = await api.getFile(c.fileId!).catch((e: unknown) => (e instanceof ApiRequestError && (e.status === 404 || e.status === 403) ? null : undefined));
      if (file === null || file?.deleted) {
        gone++;
        patchChip(key, c.key, { status: "failed", error: `${c.path} is unavailable: it was deleted or you no longer have access to it. Remove it to send.`, retryable: false }, c.attempt);
      }
    }),
  );
  return gone;
}

/** After a successful send: removes exactly the references that were sent; ones added while it was pending stay. */
export function clearSentAttachments(workbenchId: string, sessionId: string, sent: readonly Chip[]) {
  const key = attachmentsKey(workbenchId, sessionId);
  const keys = new Set(sent.map((c) => c.key));
  patch(key, (a) => ({ ...a, chips: a.chips.filter((c) => !keys.has(c.key)), pass: a.pass.filter((k) => !keys.has(k)) }));
}

/** Deleting a chat clears its references with its draft. */
export function clearAttachments(workbenchId: string, sessionId: string) {
  clearDraft(attachmentsKey(workbenchId, sessionId));
  listeners.forEach((l) => l());
}

/**
 * The upload status line for the session (HC-05 wording), or "" when nothing has been uploaded. A same-named file
 * waiting for the user's decision is mentioned after the summary instead of counting as done or failed.
 */
export function attachmentStatusText(a: SessionAttachments): string {
  const uploads = a.chips.filter((c) => c.source === "upload" && a.pass.includes(c.key));
  if (uploads.length === 0) return "";
  const items: UploadItem[] = uploads
    .filter((c) => c.status !== "collision")
    .map((c) => ({
      key: c.key,
      file: c.file!,
      name: c.name,
      status: c.status === "ready" ? "done" : c.status === "failed" ? "failed" : c.status === "uploading" ? "uploading" : "waiting",
      version: c.version,
      error: failedError({ error: c.error, staleError: c.staleError, attemptKey: c.sentKey }),
      retryable: c.retryable,
    }));
  const undecided = uploads.filter((c) => c.status === "collision");
  const base = items.length ? uploadStatusText(items, a.running ? a.pass : items.map((i) => i.key), a.running, a.destination) : "";
  const ask = undecided.length
    ? undecided.length === 1
      ? `${undecided[0]!.path} already exists: choose whether to add a version, keep both or cancel.`
      : `${undecided.length} files already exist in ${UPLOADS_FOLDER}: choose what to do with each.`
    : "";
  return [base, ask].filter(Boolean).join(" ");
}

/** One chip's state, for its visible line and its accessible description. */
export function chipStateText(c: Chip): string {
  switch (c.status) {
    case "resolving":
      return "Looking up the latest version…";
    case "waiting":
      return "Waiting to upload";
    case "uploading":
      return "Uploading…";
    case "ready":
      return `v${c.version}`;
    case "collision":
      return "Already exists: choose what to do";
    case "failed":
      return `Failed: ${failedError({ error: c.error, staleError: c.staleError, attemptKey: c.sentKey })}`;
  }
}

// ---------------------------------------------------------------- @ mention parsing

/**
 * The `@` reference being typed at the caret: an `@` at the start or after whitespace, followed by non-space text up to
 * the caret. Null when the caret isn't in one (so `name@example.com` never opens the list).
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1]!)) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query) || query.length > 200) return null;
  return { start: at, query };
}
