import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";

const api = vi.hoisted(() => ({
  uploadFile: vi.fn(),
  saveContent: vi.fn(),
  getFile: vi.fn(),
  listFolder: vi.fn(),
  listVersions: vi.fn(),
}));
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), api }));

const {
  addMention,
  addUploads,
  attachmentStatusText,
  attachmentsKey,
  chipStateText,
  clearAttachments,
  clearSentAttachments,
  MAX_FILE_REFS,
  mentionAt,
  numberedName,
  pendingReason,
  readAttachments,
  removeChip,
  resolveCollision,
  retryChip,
  sendableRefs,
  subscribeUploads,
} = await import("./chat-attachments");

const conflict = (code: "version_conflict" | "conflict") => new ApiRequestError(409, { code, message: "taken", request_id: "r" });
const version = (id: string, n = 1, fileId = `file-${id}`) => ({ id, file_id: fileId, version: n });
const file = (name: string, content = "x") => new File([content], name);
const settle = () => new Promise((ok) => setTimeout(ok, 0));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await settle();
  expect(check()).toBe(true);
};

let session = 0;
let wb = "";
let sid = "";
const state = () => readAttachments(attachmentsKey(wb, sid));
const chip = (i = 0) => state().chips[i]!;

beforeEach(() => {
  vi.resetAllMocks();
  wb = "wb-1";
  sid = `s-${++session}`;
});

describe("mentionAt", () => {
  it("finds an @ at the start or after whitespace, up to the caret", () => {
    expect(mentionAt("@sam", 4)).toEqual({ start: 0, query: "sam" });
    expect(mentionAt("look at @data/sa please", 16)).toEqual({ start: 8, query: "data/sa" });
    expect(mentionAt("x @", 3)).toEqual({ start: 2, query: "" });
  });
  it("ignores e-mail addresses and finished words", () => {
    expect(mentionAt("me@example.com", 14)).toBeNull();
    expect(mentionAt("@sample.csv and", 15)).toBeNull();
    expect(mentionAt("no at sign", 5)).toBeNull();
  });
});

describe("numberedName", () => {
  it("numbers before the extension, or at the end without one", () => {
    expect(numberedName("data.csv", 2)).toBe("data (2).csv");
    expect(numberedName("archive.tar.gz", 3)).toBe("archive.tar (3).gz");
    expect(numberedName("README", 2)).toBe("README (2)");
    expect(numberedName(".env", 2)).toBe(".env (2)");
  });
});

describe("chat uploads", () => {
  it("uploads create-only to /uploads and pins the committed version", async () => {
    api.uploadFile.mockResolvedValue(version("v1"));
    addUploads(wb, "AP6", sid, [file("a.txt")]);
    expect(sendableRefs(state())).toBeNull();
    await until(() => chip().status === "ready");
    expect(api.uploadFile).toHaveBeenCalledWith(wb, "/uploads/a.txt", expect.any(File), 0, expect.stringMatching(/^[0-9a-f]{32}$/));
    expect(sendableRefs(state())).toEqual(["v1"]);
    expect(attachmentStatusText(state())).toBe("Uploaded a.txt (v1) to /uploads in AP6.");
  });

  it("asks on a same-named file; Keep both takes the next free numbered name, create-only", async () => {
    api.uploadFile
      .mockRejectedValueOnce(conflict("version_conflict")) // a.txt
      .mockRejectedValueOnce(conflict("version_conflict")) // a (2).txt
      .mockResolvedValueOnce(version("v3", 1)); // a (3).txt
    api.listFolder.mockResolvedValueOnce({ folders: [{ id: "up", name: "uploads" }] }).mockResolvedValueOnce({ files: [{ id: "f1", name: "a.txt", path: "/uploads/a.txt", latest_version: 4 }] });
    addUploads(wb, "AP6", sid, [file("a.txt")]);
    await until(() => chip().status === "collision");
    expect(chip().existing).toEqual({ fileId: "f1", path: "/uploads/a.txt", version: 4 });
    expect(pendingReason(state())).toMatch(/needs a decision/);
    expect(sendableRefs(state())).toBeNull();
    resolveCollision(wb, sid, chip().key, "keep-both");
    await until(() => chip().status === "ready");
    expect(api.uploadFile.mock.calls.map((c) => [c[1], c[3]])).toEqual([["/uploads/a.txt", 0], ["/uploads/a (2).txt", 0], ["/uploads/a (3).txt", 0]]);
    expect(chip()).toMatchObject({ name: "a (3).txt", path: "/uploads/a (3).txt", versionId: "v3" });
    // Each name is a different request, so each has its own Idempotency-Key.
    expect(new Set(api.uploadFile.mock.calls.map((c) => c[4])).size).toBe(3);
  });

  it("New version saves to the existing file by ID, conditional on the version shown, and asks again if it changed", async () => {
    api.uploadFile.mockRejectedValueOnce(conflict("version_conflict"));
    api.listFolder.mockResolvedValueOnce({ folders: [{ id: "up", name: "uploads" }] }).mockResolvedValueOnce({ files: [{ id: "f1", name: "a.txt", path: "/uploads/a.txt", latest_version: 2 }] });
    addUploads(wb, undefined, sid, [file("a.txt")]);
    await until(() => chip().status === "collision");
    api.saveContent.mockRejectedValueOnce(conflict("version_conflict")).mockResolvedValueOnce(version("v4", 4, "f1"));
    api.getFile.mockResolvedValueOnce({ id: "f1", path: "/uploads/a.txt", latest_version: 3 }).mockResolvedValueOnce({ id: "f1", name: "a.txt", path: "/uploads/a.txt" });
    resolveCollision(wb, sid, chip().key, "new-version");
    await until(() => chip().status === "collision" && !!chip().note);
    expect(api.saveContent).toHaveBeenCalledWith("f1", 2, expect.any(File), expect.stringMatching(/^[0-9a-f]{32}$/));
    expect(chip().note).toMatch(/changed while you were deciding: it's now version 3/);
    resolveCollision(wb, sid, chip().key, "new-version");
    await until(() => chip().status === "ready");
    expect(api.saveContent).toHaveBeenLastCalledWith("f1", 3, expect.any(File), expect.stringMatching(/^[0-9a-f]{32}$/));
    expect(chip()).toMatchObject({ versionId: "v4", version: 4 });
    // A new base version is a new request: a new key.
    expect(api.saveContent.mock.calls[1]![3]).not.toBe(api.saveContent.mock.calls[0]![3]);
  });

  it("Cancel removes the file without uploading; a removed chip ignores its late result", async () => {
    api.uploadFile.mockRejectedValueOnce(conflict("version_conflict"));
    api.listFolder.mockResolvedValueOnce({ folders: [{ id: "up", name: "uploads" }] }).mockResolvedValueOnce({ files: [{ id: "f1", name: "a.txt", path: "/uploads/a.txt", latest_version: 1 }] });
    addUploads(wb, undefined, sid, [file("a.txt")]);
    await until(() => chip().status === "collision");
    resolveCollision(wb, sid, chip().key, "cancel");
    expect(state().chips).toHaveLength(0);
    expect(api.uploadFile).toHaveBeenCalledTimes(1);

    let finish!: (v: unknown) => void;
    api.uploadFile.mockReturnValueOnce(new Promise((ok) => (finish = ok)));
    addUploads(wb, undefined, sid, [file("b.txt")]);
    await until(() => chip().status === "uploading");
    const committed: string[] = [];
    const stop = subscribeUploads((w) => committed.push(w));
    removeChip(wb, sid, chip().key);
    finish(version("late"));
    await settle();
    stop();
    expect(state().chips).toHaveLength(0);
    // The file was committed to /uploads anyway: the Explorer is still told to refresh.
    expect(committed).toEqual([wb]);
  });

  it("a Retry more than 23 hours after the first attempt sends a fresh key and warns that the file may be saved", async () => {
    const realNow = Date.now;
    let offset = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    try {
      api.uploadFile.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new TypeError("Failed to fetch"));
      addUploads(wb, undefined, sid, [file("late.txt")]);
      await until(() => chip().status === "failed");
      expect(chip().error).toMatch(/returns that version instead of adding another/);
      offset = 24 * 3600 * 1000;
      // Shown at render once the key is past the window, before any Retry…
      expect(chipStateText(chip())).toMatch(/may already have been saved/);
      // …and the first Retry only says so; nothing is sent until the user retries again.
      retryChip(wb, sid, chip().key);
      expect(api.uploadFile).toHaveBeenCalledTimes(1);
      expect(chip()).toMatchObject({ status: "failed", warned: true });
      expect(chip().error).toMatch(/may already have been saved/);
      retryChip(wb, sid, chip().key);
      await until(() => chip().status === "failed" && api.uploadFile.mock.calls.length === 2);
      const [k1, k2] = api.uploadFile.mock.calls.map((c) => c[4]);
      expect(k2).not.toBe(k1);
      expect(chip().error).toMatch(/may already have been saved: retrying can add another version/);
    } finally {
      clock.mockRestore();
    }
  });

  it("a retry during a running pass keeps its place: no duplicate key, correct “file N of M”", async () => {
    let release!: (v: unknown) => void;
    api.uploadFile
      .mockRejectedValueOnce(new ApiRequestError(503, { code: "staging_capacity_exceeded", message: "busy", request_id: "r" }))
      .mockReturnValueOnce(new Promise((ok) => (release = ok)))
      .mockResolvedValueOnce(version("v1b"));
    addUploads(wb, undefined, sid, [file("one.txt"), file("two.txt")]);
    await until(() => chip(0).status === "failed" && chip(1).status === "uploading");
    retryChip(wb, sid, chip(0).key);
    expect(state().pass).toEqual([chip(0).key, chip(1).key]);
    expect(attachmentStatusText(state())).toBe("Uploading file 2 of 2 to /uploads: two.txt…");
    release(version("v2"));
    await until(() => !state().running);
    expect(state().chips.map((c) => c.status)).toEqual(["ready", "ready"]);
  });

  it("refuses oversized files before sending and maps failures with HC-05 wording; Retry re-sends", async () => {
    const big = file("big.bin");
    Object.defineProperty(big, "size", { value: 51 * 1024 * 1024 });
    api.uploadFile.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(version("v1"));
    addUploads(wb, undefined, sid, [big, file("c.txt")]);
    await until(() => !state().running && state().chips.every((c) => c.status === "failed"));
    expect(chip(0)).toMatchObject({ status: "failed", retryable: false });
    expect(chip(0).error).toMatch(/^Too large/);
    expect(chip(1).error).toMatch(/connection was lost.*returns that version instead of adding another/);
    expect(api.uploadFile).toHaveBeenCalledTimes(1);
    expect(pendingReason(state())).toMatch(/Retry or remove the 2 files that failed/);
    retryChip(wb, sid, chip(1).key);
    await until(() => chip(1).status === "ready");
    expect(api.uploadFile).toHaveBeenLastCalledWith(wb, "/uploads/c.txt", expect.any(File), 0, expect.stringMatching(/^[0-9a-f]{32}$/));
    // The retry is the same request, so it reuses the first attempt's Idempotency-Key (ticket 38).
    const keys = api.uploadFile.mock.calls.map((c) => c[4]);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("caps a message at 20 references and keeps lists per workbench and session", async () => {
    api.uploadFile.mockImplementation(async (_w: string, path: string) => version(path));
    const message = addUploads(wb, undefined, sid, Array.from({ length: 22 }, (_, i) => file(`f${i}.txt`)));
    expect(message).toBe(`A message can reference at most ${MAX_FILE_REFS} files; 2 files weren't added.`);
    expect(state().chips).toHaveLength(20);
    expect(readAttachments(attachmentsKey(wb, "other")).chips).toHaveLength(0);
    expect(readAttachments(attachmentsKey("wb-2", sid)).chips).toHaveLength(0);
    await until(() => !state().running);
    clearAttachments(wb, sid);
    expect(state().chips).toHaveLength(0);
  });
});

describe("after a send", () => {
  it("removes exactly the sent references and keeps one added while the send was pending", async () => {
    api.uploadFile.mockResolvedValueOnce(version("vA")).mockResolvedValueOnce(version("vB"));
    addUploads(wb, undefined, sid, [file("a.txt")]);
    await until(() => chip().status === "ready");
    const sent = state().chips;
    addUploads(wb, undefined, sid, [file("b.txt")]);
    await until(() => !state().running);
    clearSentAttachments(wb, sid, sent);
    expect(state().chips.map((c) => c.name)).toEqual(["b.txt"]);
    expect(sendableRefs(state())).toEqual(["vB"]);
  });
});

describe("@ references", () => {
  it("pins the latest version by file ID and refuses the same file twice", async () => {
    api.getFile.mockResolvedValue({ id: "f9", name: "sample.csv", path: "/data/sample.csv", latest_version: 2 });
    api.listVersions.mockResolvedValue([version("v2", 2, "f9"), version("v1", 1, "f9")]);
    const f = { id: "f9", name: "sample.csv", path: "/data/sample.csv", latest_version: 2 };
    expect(addMention(wb, sid, f)).toBeNull();
    expect(chip().status).toBe("resolving");
    await until(() => chip().status === "ready");
    expect(chip()).toMatchObject({ versionId: "v2", version: 2 });
    expect(addMention(wb, sid, f)).toBe("/data/sample.csv is already referenced in this message.");
  });

  it("marks a file that disappeared as unavailable, not retryable", async () => {
    api.getFile.mockRejectedValue(new ApiRequestError(404, { code: "not_found", message: "Not found", request_id: "r" }));
    api.listVersions.mockRejectedValue(new ApiRequestError(404, { code: "not_found", message: "Not found", request_id: "r" }));
    addMention(wb, sid, { id: "gone", name: "x.txt", path: "/x.txt", latest_version: 1 });
    await until(() => chip().status === "failed");
    expect(chip()).toMatchObject({ retryable: false, error: "/x.txt is unavailable: it was deleted or you no longer have access to it." });
  });
});
