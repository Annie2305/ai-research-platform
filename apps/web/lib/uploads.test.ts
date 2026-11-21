import { describe, expect, it } from "vitest";
import { ApiRequestError } from "./api";
import { formatBytes } from "./format";
import { attemptKey, failedError, newIdempotencyKey, retryNeedsWarning, REPLAY_WINDOW_MS, replayable, tooLarge, uploadFailure, uploadItemText, uploadStatusText, uploadSummaryText, type UploadItem } from "./uploads";

const apiError = (status: number, code: ApiRequestError["error"]["code"], message = "") => new ApiRequestError(status, { code, message, request_id: "r" });
const item = (key: number, name: string, change: Partial<UploadItem> = {}): UploadItem => ({ key, name, file: new Blob(["x"]), status: "waiting", ...change });

describe("uploadFailure", () => {
  const fail = (e: unknown, size = 10) => uploadFailure(e, "a.csv", size, "/data");

  it("names the size limit for 413, including a bare proxy 413 without the API envelope", () => {
    const tooLarge = fail(apiError(413, "payload_too_large", "File is too large"), 60 * 1024 * 1024);
    expect(tooLarge).toEqual({ message: `Too large: ${formatBytes(60 * 1024 * 1024)}. Files can be at most ${formatBytes(50 * 1024 * 1024)}.`, retryable: false });
    expect(fail(apiError(413, "internal", "HTTP 413"), 60 * 1024 * 1024)).toEqual(tooLarge);
    // A 413 for a file under the limit (a proxy's own cap) doesn't claim the file's size is the problem.
    expect(fail(apiError(413, "internal", "HTTP 413"), 10).message).toBe(`The server refused the file as too large. Files can be at most ${formatBytes(50 * 1024 * 1024)}.`);
  });

  it("explains 415 and 422 and doesn't offer a retry that would fail the same way", () => {
    expect(fail(apiError(415, "unsupported_media_type", "x"))).toEqual({ message: "The server doesn't accept this kind of file.", retryable: false });
    expect(fail(apiError(422, "validation_failed", "malformed multipart body"))).toEqual({ message: "The server rejected the upload: Malformed multipart body.", retryable: false });
  });

  it("says a folder blocks the name on 409 conflict, and that it can be retried after clearing it", () => {
    expect(fail(apiError(409, "conflict", "An item with that name already exists"))).toEqual({
      message: "/data already has a folder named “a.csv”. Rename or move that folder, then retry.",
      retryable: true,
    });
  });

  it("treats staging capacity, other 5xx and lost connections as retryable", () => {
    expect(fail(apiError(503, "staging_capacity_exceeded", "Staging is full"))).toEqual({ message: "Storage is busy with other uploads. Wait a moment, then retry.", retryable: true });
    expect(fail(apiError(503, "internal", "HTTP 503")).retryable).toBe(true);
    // 500/502/504 may come after the commit: the retry reuses the upload's Idempotency-Key (ticket 38), so it's exact.
    for (const code of [500, 502, 504]) {
      expect(fail(apiError(code, "internal", "x"))).toEqual({
        message: `The server failed while answering (HTTP ${code}). Retry: if the file was already saved, the server returns that version instead of adding another.`,
        retryable: true,
        stale: `The server failed while answering (HTTP ${code}). The file may already have been saved: retrying can add another version, so check its version history first.`,
      });
    }
    const lost = fail(new TypeError("Failed to fetch"));
    expect(lost.retryable).toBe(true);
    expect(lost.message).toBe("The connection was lost before the server answered. Retry: if the file was already saved, the server returns that version instead of adding another.");
  });

  it("explains the Idempotency-Key answers: still running (retry later) and reused for another place (look there)", () => {
    expect(fail(apiError(409, "idempotency_request_in_progress", "The first request with this Idempotency-Key is still running."))).toEqual({
      message: "The server is still saving an earlier attempt of this upload. Wait a moment, then retry to get its result.",
      retryable: true,
    });
    expect(fail(apiError(422, "idempotency_key_reused", "… (path differs) …"))).toEqual({
      message: "An earlier attempt of this upload went to another place, and may have saved the file there. Check /data and its files' history, then upload the file again if it's missing.",
      retryable: false,
    });
  });

  it("reuses a key within the replay window; past 23 hours it sends a fresh key and stops promising an exact retry", () => {
    expect(REPLAY_WINDOW_MS).toBe(23 * 3600 * 1000);
    const t0 = 1_000_000;
    const first = attemptKey(undefined, t0);
    expect(first).toEqual({ key: expect.stringMatching(/^[0-9a-f]{32}$/), keyAt: t0, firstAt: t0 });
    expect(attemptKey(first, t0 + REPLAY_WINDOW_MS - 1)).toBe(first);
    expect(replayable(first, t0 + REPLAY_WINDOW_MS - 1)).toBe(true);
    const late = attemptKey(first, t0 + REPLAY_WINDOW_MS);
    expect(late.key).not.toBe(first.key);
    expect(late).toMatchObject({ keyAt: t0 + REPLAY_WINDOW_MS, firstAt: t0 });
    // The first attempt may have been saved and won't be recognised any more: never exact again for this file.
    expect(replayable(late, t0 + REPLAY_WINDOW_MS + 1)).toBe(false);
    expect(replayable(undefined)).toBe(false);
    expect(uploadFailure(new TypeError("Failed to fetch"), "a.csv", 10, "/data", false).message).toBe(
      "The connection was lost before the server answered. The file may already have been saved: retrying can add another version, so check its version history first.",
    );
    expect(uploadFailure(apiError(502, "internal", "x"), "a.csv", 10, "/data", false).message).toMatch(/HTTP 502\). The file may already have been saved/);
  });

  it("decides at render and at Retry: past the window the promise turns into the warning, shown before anything is sent", () => {
    const t0 = 5_000_000;
    const k = attemptKey(undefined, t0);
    const f = uploadFailure(new TypeError("Failed to fetch"), "a.csv", 10, "/data");
    expect(f.stale).toMatch(/may already have been saved/);
    const failed = { error: f.message, staleError: f.stale, attemptKey: k, warned: false };
    expect(failedError(failed, t0 + 1000)).toBe(f.message);
    expect(retryNeedsWarning(failed, t0 + 1000)).toBe(false);
    const late = t0 + REPLAY_WINDOW_MS + 1;
    expect(failedError(failed, late)).toBe(f.stale);
    expect(retryNeedsWarning(failed, late)).toBe(true);
    expect(retryNeedsWarning({ ...failed, warned: true }, late)).toBe(false);
    // Failures with a known outcome carry no stale variant.
    expect(uploadFailure(apiError(403, "forbidden"), "a.csv", 10, "/data").stale).toBeUndefined();
    expect(uploadFailure(new TypeError("x"), "a.csv", 10, "/data", false).stale).toBeUndefined();
  });

  it("makes a fresh 32-hex-character Idempotency-Key each time", () => {
    const a = newIdempotencyKey(), b = newIdempotencyKey();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it("reports permission and missing-destination failures without a retry", () => {
    expect(fail(apiError(403, "forbidden", "Not allowed"))).toEqual({ message: "You don't have permission to upload files to this workbench.", retryable: false });
    // 404 also means "no longer a member" (privacy), so it doesn't claim the folder was deleted.
    expect(fail(apiError(404, "not_found", "Not found"))).toEqual({ message: "/data is unavailable: it was deleted or you no longer have access to it.", retryable: false });
  });
});

describe("upload wording", () => {
  it("counts position within the current pass, including 1 of 1, and names the destination", () => {
    const items = [item(0, "a.txt", { status: "done", version: 1 }), item(1, "b.txt", { status: "uploading" }), item(2, "c.txt")];
    expect(uploadStatusText(items, [0, 1, 2], true, "/data in CoWoS-AP6")).toBe("Uploading file 2 of 3 to /data in CoWoS-AP6: b.txt…");
    // A retry sends only the failed files: position and count are within that pass.
    expect(uploadStatusText(items, [1], true, "/data")).toBe("Uploading file 1 of 1 to /data: b.txt…");
  });

  it("says it's preparing while running with no file in flight, and summarises only once finished", () => {
    const items = [item(0, "a.txt", { status: "done", version: 1 }), item(1, "b.txt")];
    expect(uploadStatusText(items, [0, 1], true, "/data")).toBe("Preparing to upload 2 files to /data…");
    expect(uploadStatusText(items, [1], true, "/data")).toBe("Preparing to upload 1 file to /data…");
    expect(uploadStatusText([item(0, "a.txt", { status: "done", version: 1 })], [0], false, "/data")).toBe("Uploaded a.txt (v1) to /data.");
  });

  it("gives exact bytes when rounding would make an oversized file look like the limit", () => {
    const fmt = new Intl.NumberFormat().format;
    expect(tooLarge(50 * 1024 * 1024 + 1).message).toBe(`Too large: ${fmt(52428801)} bytes. Files can be at most ${fmt(52428800)} bytes (${formatBytes(52428800)}).`);
    expect(tooLarge(60 * 1024 * 1024).message).toBe(`Too large: ${formatBytes(60 * 1024 * 1024)}. Files can be at most ${formatBytes(52428800)}.`);
  });

  it("keeps the established all-success summary, and counts partial and full failures", () => {
    expect(uploadSummaryText([item(0, "a.txt", { status: "done", version: 1 }), item(1, "b.txt", { status: "done", version: 3 })], "/data")).toBe("Uploaded a.txt (v1), b.txt (v3) to /data.");
    expect(uploadSummaryText([item(0, "a.txt", { status: "done", version: 1 }), item(1, "b.txt", { status: "failed", error: "Too large." })], "/data")).toBe("Uploaded 1 of 2 files to /data; 1 failed.");
    expect(uploadSummaryText([item(0, "a.txt", { status: "failed", error: "Too large." })], "/data")).toBe("Couldn't upload a.txt to /data. Too large.");
    expect(uploadSummaryText([item(0, "a.txt", { status: "failed" }), item(1, "b.txt", { status: "failed" })], "/data")).toBe("Couldn't upload 2 files to /data.");
  });

  it("describes each file's own outcome", () => {
    expect(uploadItemText(item(0, "a.txt", { status: "done", version: 2 }))).toBe("Uploaded as v2");
    expect(uploadItemText(item(0, "a.txt", { status: "failed", error: "Too large." }))).toBe("Failed: Too large.");
  });
});
