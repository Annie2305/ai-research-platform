import { describe, expect, it } from "vitest";
import { ApiRequestError } from "./api";
import { formatBytes } from "./format";
import { tooLarge, uploadFailure, uploadItemText, uploadStatusText, uploadSummaryText, type UploadItem } from "./uploads";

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
    // 500/502/504 may come after the commit: they carry the same "may already have been saved" warning.
    for (const code of [500, 502, 504]) {
      expect(fail(apiError(code, "internal", "x"))).toEqual({
        message: `The server failed while answering (HTTP ${code}). The file may already have been saved: retrying can add another version, so check its version history first.`,
        retryable: true,
      });
    }
    const lost = fail(new TypeError("Failed to fetch"));
    expect(lost.retryable).toBe(true);
    // No Idempotency-Key yet (ticket 38): the message warns that a retry can add a version.
    expect(lost.message).toBe("The connection was lost before the server answered. The file may already have been saved: retrying can add another version, so check its version history first.");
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
