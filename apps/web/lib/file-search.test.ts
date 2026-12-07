import type { File as ApiFile } from "@arp/shared-types";
import { describe, expect, it, vi } from "vitest";
import { isSearching, resultText, runSearch, SEARCH_LIMIT, searchKey, type SearchRequest } from "./file-search";

const file = (path: string, change: Partial<ApiFile> = {}): ApiFile => ({ id: path, name: path.split("/").pop(), path, shared: false, deleted: false, ...change });
const req = (change: Partial<SearchRequest> = {}): SearchRequest => ({ workbenchId: "wb", scope: "workbench", query: "", ...change });

describe("file search", () => {
  it("searches only when there is text", () => {
    expect(isSearching(req())).toBe(false);
    expect(isSearching(req({ query: "a" }))).toBe(true);
  });

  it("keys results by workbench, scope and text, so an answer for another request never applies", () => {
    const keys = new Set([req(), req({ workbenchId: "other" }), req({ scope: "shared" }), req({ query: "a" })].map(searchKey));
    expect(keys.size).toBe(4);
  });

  it("sends typed text once (scope through include_shared), sorted by path, without deleted files", async () => {
    const search = vi.fn(async () => [file("/data/run.md"), file("/data/run.csv"), file("/gone/run.csv", { deleted: true })]);
    const out = await runSearch(search, req({ query: "run" }));
    expect(search).toHaveBeenCalledExactlyOnceWith("wb", "run", false);
    expect(out.files.map((f) => f.path)).toEqual(["/data/run.csv", "/data/run.md"]);
    expect(out.truncated).toBe(false);
    expect(out.key).toBe(searchKey(req({ query: "run" })));
  });

  it("separates scopes: the workbench scope drops shared files; the shared scope keeps only them", async () => {
    const both = async () => [file("/own/a.csv"), file("/ref/a.csv", { id: "s", shared: true, workbench_id: "other" })];
    expect((await runSearch(both, req({ query: "a" }))).files.map((f) => f.id)).toEqual(["/own/a.csv"]);
    const shared = vi.fn(both);
    expect((await runSearch(shared, req({ query: "a", scope: "shared" }))).files.map((f) => f.id)).toEqual(["s"]);
    expect(shared).toHaveBeenCalledWith("wb", "a", true);
  });

  it("reports a request that hit the server limit as truncated, and says so", async () => {
    const many = Array.from({ length: SEARCH_LIMIT }, (_, i) => file(`/m/f-${String(i).padStart(3, "0")}.txt`));
    const out = await runSearch(async () => many, req({ query: "f-" }));
    expect(out.truncated).toBe(true);
    expect(resultText(req({ query: "f-" }), out, "AP6")).toBe(`At least 200 matches in AP6 for “f-”. The search stopped at 200 matches by path; type more of the name or path to narrow it.`);
  });

  it("counts the limit per scope: 200 local matches never truncate or crowd out the shared scope (ticket 25)", async () => {
    const local = Array.from({ length: SEARCH_LIMIT }, (_, i) => file(`/m/f-${String(i).padStart(3, "0")}.txt`));
    const answer = async () => [...local, file("/ref/f-shared.txt", { id: "s", shared: true, workbench_id: "other" })];
    const shared = await runSearch(answer, req({ query: "f-", scope: "shared" }));
    expect(shared.files.map((f) => f.id)).toEqual(["s"]);
    expect(shared.truncated).toBe(false);
    expect((await runSearch(answer, req({ query: "f-" }))).truncated).toBe(true);
  });

  it("names the scope in every summary and says what to do when nothing matches", () => {
    const none = { key: "", files: [], truncated: false };
    expect(resultText(req({ query: "zz" }), none, "AP6")).toBe("No matches in AP6 for “zz”. Check the spelling or try part of a name or path.");
    expect(resultText(req({ query: "zz", scope: "shared" }), none, "AP6")).toBe(
      "No matches shared with AP6 for “zz”. Only resources other workbenches shared with AP6 are searched here; choose This workbench for its own files.",
    );
    expect(resultText(req({ query: "a" }), { key: "", files: [file("/a")], truncated: false }, "AP6")).toBe("1 match in AP6 for “a”.");
  });
});
