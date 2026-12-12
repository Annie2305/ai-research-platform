import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentRun, ApiError, FileVersion, Folder, FolderListing, ResourceGrant, RunEvent, Session, TranscriptEntry, Workbench, WorkbenchPage } from "@arp/shared-types";
import { createApiServer, createContentServer } from "../src/http.ts";
import { seed, type SeedIds } from "../src/seed.ts";
import { Store } from "../src/store.ts";
import { Forbidden, NotFound } from "../src/errors.ts";

let api: Server;
let content: Server;
let apiBase: string;
let contentBase: string;
let ids: SeedIds;
let store: Store;
const APP_ORIGIN = "http://localhost:3000";

beforeAll(async () => {
  store = new Store({ runStepMs: 5 });
  ids = seed(store);
  content = createContentServer(store, { appOrigin: APP_ORIGIN, contentOrigin: "pending", defaultUserId: ids.researcher });
  await new Promise<void>((r) => content.listen(0, r));
  contentBase = `http://127.0.0.1:${(content.address() as AddressInfo).port}`;
  api = createApiServer(store, { appOrigin: APP_ORIGIN, contentOrigin: contentBase, defaultUserId: ids.researcher });
  await new Promise<void>((r) => api.listen(0, r));
  apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => {
  api.close();
  content.close();
});

const get = (path: string, user?: string) => fetch(apiBase + path, { headers: user ? { "x-mock-user": user } : {} });

async function findFile(workbenchId: string, folderPath: string, name: string) {
  const root = (await (await get(`/api/v1/workbenches/${workbenchId}/files`)).json()) as FolderListing;
  const folder = root.folders!.find((f) => f.path === folderPath)!;
  const listing = (await (await get(`/api/v1/workbenches/${workbenchId}/files?folder_id=${folder.id}`)).json()) as FolderListing;
  const file = listing.files!.find((f) => f.name === name)!;
  const versions = (await (await get(`/api/v1/files/${file.id}/versions`)).json()) as { id: string; media_type: string }[];
  return { file, version: versions[0]! };
}

describe("workbenches (AC-01)", () => {
  it("failed writes and copies never materialise folders", () => {
    const local = new Store();
    const ids = seed(local);
    const before = local.listFolder(ids.researcher, ids.ap6);
    expect(() => local.writeFile(ids.researcher, ids.ap6, "/ghost/deep/x.txt", Buffer.from("x"), 3)).toThrow();
    expect(local.listFolder(ids.researcher, ids.ap6)).toEqual(before);
    const source = local.writeFile(ids.researcher, ids.ap6, "/source.txt", Buffer.from("x"));
    const withSource = local.listFolder(ids.researcher, ids.ap6);
    expect(() => local.copyFile(ids.researcher, source.file_id!, ids.ap6, "/ghost/../x.txt")).toThrow();
    expect(local.listFolder(ids.researcher, ids.ap6)).toEqual(withSource);
  });
  it("soft deletion is owner-only, blocks active runs and conceals retained files and sessions", () => {
    const local = new Store({ runStepMs: 1000 });
    const users = seed(local);
    const wb = local.createWorkbench(users.researcher, "Disposable study");
    local.addMember(wb.id, users.outsider, "editor");
    expect(() => local.deleteWorkbench(users.outsider, wb.id)).toThrow();
    local.addMember(wb.id, users.outsider, "viewer");
    expect(() => local.deleteWorkbench(users.outsider, wb.id)).toThrow();
    const version = local.writeFile(users.researcher, wb.id, "/retained.txt", Buffer.from("Retained"));
    const session = local.chat.createSession(users.researcher, wb.id);
    const run = local.chat.sendMessage(users.researcher, session.id!, "Synthetic run");
    expect(() => local.deleteWorkbench(users.researcher, wb.id)).toThrow("active agent runs");
    local.chat.cancel(users.researcher, run.id!);
    local.deleteWorkbench(users.researcher, wb.id);
    expect(local.listWorkbenches(users.researcher).some(item => item.id === wb.id)).toBe(false);
    expect(() => local.getWorkbench(users.researcher, wb.id)).toThrow();
    expect(() => local.chat.getSession(users.researcher, session.id!)).toThrow();
    expect(() => local.getFile(users.researcher, version.file_id!)).toThrow();
  });
  it("returns not_found for malformed URL encoding and keeps serving requests", async () => {
    const malformed = await get("/api/v1/files/%E0");
    expect(malformed.status).toBe(404);
    expect(((await malformed.json()) as ApiError).code).toBe("not_found");

    const next = await get("/healthz");
    expect(next.status).toBe(200);
    expect(await next.json()).toEqual({ status: "ok" });
  });

  it("lists only workbenches the caller is a member of", async () => {
    const page = (await (await get("/api/v1/workbenches")).json()) as WorkbenchPage;
    expect(page.items!.map((w) => [w.name, w.my_role])).toEqual([
      ["CoWoS-AP6", "owner"],
      ["Shared Methods", "viewer"],
    ]);
  });

  it("forbids a viewer from renaming (role matrix, PR-1.4)", async () => {
    const res = await fetch(apiBase + `/api/v1/workbenches/${ids.methods}`, { method: "PATCH", body: JSON.stringify({ name: "x" }) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("forbidden");
  });

  it("returns not_found (never forbidden) to non-members on every path", async () => {
    for (const path of [`/api/v1/workbenches/${ids.ap3}`, `/api/v1/workbenches/${ids.ap3}/files`]) {
      const res = await get(path);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe("not_found");
    }
    const outsiderFile = await (async () => {
      const root = (await (await get(`/api/v1/workbenches/${ids.ap3}/files`, ids.outsider)).json()) as FolderListing;
      const data = root.folders!.find((f) => f.name === "data")!;
      const l = (await (await get(`/api/v1/workbenches/${ids.ap3}/files?folder_id=${data.id}`, ids.outsider)).json()) as FolderListing;
      return l.files![0]!;
    })();
    expect((await get(`/api/v1/files/${outsiderFile.id}/content`)).status).toBe(404);
  });

  it("creates and renames a workbench without changing its ID", async () => {
    const created = (await (
      await fetch(apiBase + "/api/v1/workbenches", { method: "POST", body: JSON.stringify({ name: "Custom Research" }) })
    ).json()) as Workbench;
    expect(created.my_role).toBe("owner");
    const renamed = (await (
      await fetch(apiBase + `/api/v1/workbenches/${created.id}`, { method: "PATCH", body: JSON.stringify({ name: "Renamed" }) })
    ).json()) as Workbench;
    expect(renamed.id).toBe(created.id);
    expect(renamed.name).toBe("Renamed");
  });

  it("rejects an empty name with validation_failed", async () => {
    const res = await fetch(apiBase + "/api/v1/workbenches", { method: "POST", body: JSON.stringify({ name: "  " }) });
    expect(res.status).toBe(422);
  });
});

describe("API-origin byte serving (ADR-017, AC-05)", () => {
  it("serves HTML only as a sandboxed octet-stream attachment", async () => {
    const { file } = await findFile(ids.ap6, "/reports", "hostile.html");
    const res = await get(`/api/v1/files/${file.id}/content`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
  });

  it("treats SVG as active content", async () => {
    const { file } = await findFile(ids.ap6, "/figures", "hostile.svg");
    const res = await get(`/api/v1/files/${file.id}/content`);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
  });

  it("does not trust a .png extension on non-PNG bytes", async () => {
    const { version, file } = await findFile(ids.ap6, "/figures", "disguised.png");
    expect(version.media_type).toBe("application/octet-stream");
    const res = await fetch(apiBase + `/api/v1/files/${file.id}/versions/${version.id}/preview-token`, { method: "POST" });
    expect(res.status).toBe(415);
  });

  it("honours one Range on version content with a 206 attachment, and 416 past the end (contract 0.4.11)", async () => {
    const { file, version } = await findFile(ids.ap6, "/reports", "hostile.html");
    const url = `/api/v1/files/${file.id}/versions/${version.id}/content`;
    const whole = Buffer.from(await (await get(url)).arrayBuffer());
    const part = await fetch(apiBase + url, { headers: { range: "bytes=2-5" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 2-5/${whole.length}`);
    expect(part.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(part.headers.get("content-type")).toBe("application/octet-stream");
    expect(Buffer.from(await part.arrayBuffer())).toEqual(whole.subarray(2, 6));
    const past = await fetch(apiBase + url, { headers: { range: `bytes=${whole.length}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe(`bytes */${whole.length}`);
    expect(((await past.json()) as ApiError).code).toBe("range_not_satisfiable");
  });
});

describe("content origin (ADR-017)", () => {
  it("issues preview URLs on the content origin, served with a script-free sandbox CSP", async () => {
    const { file, version } = await findFile(ids.ap6, "/reports", "hostile.html");
    const tokenRes = await fetch(apiBase + `/api/v1/files/${file.id}/versions/${version.id}/preview-token`, { method: "POST" });
    expect(tokenRes.status).toBe(201);
    const { url } = (await tokenRes.json()) as { url: string };
    expect(url.startsWith(contentBase + "/p/")).toBe(true);

    const res = await fetch(url);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy")!;
    expect(csp.startsWith("sandbox;")).toBe(true);
    expect(csp).not.toMatch(/allow-scripts|allow-same-origin|script-src/);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`frame-ancestors ${APP_ORIGIN}`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves a real PNG with its image type", async () => {
    const { file, version } = await findFile(ids.ap6, "/figures", "chart.png");
    const { url } = (await (
      await fetch(apiBase + `/api/v1/files/${file.id}/versions/${version.id}/preview-token`, { method: "POST" })
    ).json()) as { url: string };
    const res = await fetch(url);
    expect(res.headers.get("content-type")).toBe("image/png");
  });

  it("rejects unknown tokens with not_found", async () => {
    expect((await fetch(contentBase + "/p/not-a-token")).status).toBe(404);
  });

  it("refuses preview tokens for formats rendered in the app", async () => {
    const { file, version } = await findFile(ids.ap6, "/data", "sample.csv");
    const res = await fetch(apiBase + `/api/v1/files/${file.id}/versions/${version.id}/preview-token`, { method: "POST" });
    expect(res.status).toBe(415);
  });
});

describe("File Explorer: browse, upload, create folders (ticket 01)", () => {
  const listing = async (workbenchId: string, folderId?: string, user?: string) => {
    const res = await get(`/api/v1/workbenches/${workbenchId}/files${folderId ? `?folder_id=${folderId}` : ""}`, user);
    expect(res.status).toBe(200);
    return (await res.json()) as FolderListing;
  };
  const upload = (workbenchId: string, path: string, bytes: string, opts: { user?: string; type?: string; expected?: number } = {}) => {
    const form = new FormData();
    form.set("path", path);
    form.set("file", new Blob([bytes], opts.type ? { type: opts.type } : {}), path.split("/").pop());
    if (opts.expected !== undefined) form.set("expected_version", String(opts.expected));
    return fetch(apiBase + `/api/v1/workbenches/${workbenchId}/files`, {
      method: "POST",
      body: form,
      headers: opts.user ? { "x-mock-user": opts.user } : {},
    });
  };
  const createFolder = (body: Record<string, unknown>, user?: string) =>
    fetch(apiBase + "/api/v1/folders", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(user ? { "x-mock-user": user } : {}) },
    });
  const errorCode = async (res: Response) => ((await res.json()) as ApiError).code;

  it("lists root folders, then a folder's children", async () => {
    const root = await listing(ids.ap6);
    expect(root.folders!.map((f) => f.path)).toEqual(["/data", "/figures", "/notes", "/reports"]);
    const figures = root.folders!.find((f) => f.name === "figures")!;
    const children = await listing(ids.ap6, figures.id);
    expect(children.files!.map((f) => [f.name, f.latest_version])).toEqual([
      ["chart.png", 1],
      ["disguised.png", 1],
      ["hostile.svg", 1],
    ]);
  });

  it("uploads a new file and assigns the media type on the server, ignoring the client's claim", async () => {
    const res = await upload(ids.ap6, "/data/run-01.csv", "a,b\n1,2\n", { type: "text/html" });
    expect(res.status).toBe(201);
    const v = (await res.json()) as FileVersion;
    expect(v.version).toBe(1);
    expect(v.media_type).toBe("text/csv");
    expect(v.size).toBe(8);
    expect(v.provenance?.kind).toBe("user");

    const data = (await listing(ids.ap6)).folders!.find((f) => f.name === "data")!;
    const file = (await listing(ids.ap6, data.id)).files!.find((f) => f.name === "run-01.csv")!;
    expect(file).toMatchObject({ id: v.file_id, path: "/data/run-01.csv", latest_version: 1, media_type: "text/csv" });
  });

  it("uploading to an existing path creates the next version; a stale expected_version is a version_conflict", async () => {
    expect((await upload(ids.ap6, "/data/versions.txt", "one")).status).toBe(201);
    const second = await upload(ids.ap6, "/data/versions.txt", "two", { expected: 1 });
    expect(second.status).toBe(201);
    expect(((await second.json()) as FileVersion).version).toBe(2);
    const stale = await upload(ids.ap6, "/data/versions.txt", "three", { expected: 1 });
    expect(stale.status).toBe(409);
    expect(await errorCode(stale)).toBe("version_conflict");
  });

  it("does not trust a .png name on non-PNG uploaded bytes", async () => {
    const res = await upload(ids.ap6, "/figures/fake.png", "<html><script>1</script></html>", { type: "image/png" });
    expect(((await res.json()) as FileVersion).media_type).toBe("application/octet-stream");
  });

  it("rejects invalid upload requests with validation_failed", async () => {
    const relative = await upload(ids.ap6, "data/x.txt", "x");
    expect(relative.status).toBe(422);
    const backslash = await upload(ids.ap6, "/data/a\\b.txt", "x");
    expect(backslash.status).toBe(422);
    const json = await fetch(apiBase + `/api/v1/workbenches/${ids.ap6}/files`, { method: "POST", body: JSON.stringify({ path: "/x" }) });
    expect(json.status).toBe(422);
    expect(await errorCode(json)).toBe("validation_failed");
  });

  it("creates a folder at the root and inside a folder", async () => {
    const res = await createFolder({ workbench_id: ids.ap6, name: "experiments" });
    expect(res.status).toBe(201);
    const top = (await res.json()) as Folder;
    expect(top).toMatchObject({ workbench_id: ids.ap6, name: "experiments", path: "/experiments" });

    const nested = (await (await createFolder({ workbench_id: ids.ap6, parent_id: top.id, name: "batch 1" })).json()) as Folder;
    expect(nested).toMatchObject({ parent_id: top.id, path: "/experiments/batch 1" });
    expect((await listing(ids.ap6, top.id)).folders!.map((f) => f.name)).toEqual(["batch 1"]);
  });

  it("validates folder names: non-empty, no slash, unique among siblings (files included)", async () => {
    for (const name of ["", "a/b", "a\\b"]) {
      const res = await createFolder({ workbench_id: ids.ap6, name });
      expect(res.status, JSON.stringify(name)).toBe(422);
      expect(await errorCode(res)).toBe("validation_failed");
    }
    const dupFolder = await createFolder({ workbench_id: ids.ap6, name: "data" });
    expect(dupFolder.status).toBe(409);
    expect(await errorCode(dupFolder)).toBe("conflict");

    const data = (await listing(ids.ap6)).folders!.find((f) => f.name === "data")!;
    const dupFile = await createFolder({ workbench_id: ids.ap6, parent_id: data.id, name: "sample.csv" });
    expect(dupFile.status).toBe(409);
  });

  it("forbids a viewer from uploading or creating folders, while still letting them browse", async () => {
    const root = await listing(ids.methods);
    expect(root.folders!.map((f) => f.name)).toEqual(["protocols"]);

    const up = await upload(ids.methods, "/notes.txt", "x");
    expect(up.status).toBe(403);
    expect(await errorCode(up)).toBe("forbidden");

    const mk = await createFolder({ workbench_id: ids.methods, name: "mine" });
    expect(mk.status).toBe(403);
    expect(await errorCode(mk)).toBe("forbidden");
    expect((await listing(ids.methods)).folders!.map((f) => f.name)).toEqual(["protocols"]);
  });

  it("returns not_found (never forbidden) to non-members for upload and create folder", async () => {
    const up = await upload(ids.ap3, "/data/x.txt", "x");
    expect(up.status).toBe(404);
    const mk = await createFolder({ workbench_id: ids.ap3, name: "x" });
    expect(mk.status).toBe(404);
    const foreignParent = (await listing(ids.ap3, undefined, ids.outsider)).folders![0]!;
    const crossed = await createFolder({ workbench_id: ids.ap6, parent_id: foreignParent.id, name: "x" });
    expect(crossed.status).toBe(404);
  });
});

describe("File Explorer: move files and folders (ticket 02, PR-5.3)", () => {
  const json = (method: string, path: string, body: unknown, user?: string) =>
    fetch(apiBase + path, {
      method,
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(user ? { "x-mock-user": user } : {}) },
    });
  const rootOf = async (workbenchId: string) => (await (await get(`/api/v1/workbenches/${workbenchId}/files`)).json()) as FolderListing;
  const childrenOf = async (workbenchId: string, folderId: string) =>
    (await (await get(`/api/v1/workbenches/${workbenchId}/files?folder_id=${folderId}`)).json()) as FolderListing;
  const newFolder = async (name: string, parent_id?: string) =>
    (await (await json("POST", "/api/v1/folders", { workbench_id: ids.ap6, parent_id, name })).json()) as Folder;
  const newFile = async (path: string) => {
    const form = new FormData();
    form.set("path", path);
    form.set("file", new Blob(["x"]), "x");
    return (await (await fetch(apiBase + `/api/v1/workbenches/${ids.ap6}/files`, { method: "POST", body: form })).json()) as FileVersion;
  };

  it("moves a file to another folder, keeping its ID and versions", async () => {
    const src = await newFolder("move-src");
    const dst = await newFolder("move-dst");
    const v = await newFile("/move-src/report.csv");
    const res = await json("PATCH", `/api/v1/files/${v.file_id}`, { folder_id: dst.id! });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: v.file_id, folder_id: dst.id!, path: "/move-dst/report.csv", latest_version: 1 });
    expect((await childrenOf(ids.ap6, src.id!)).files).toEqual([]);
    const versions = (await (await get(`/api/v1/files/${v.file_id}/versions`)).json()) as FileVersion[];
    expect(versions.map((x) => x.id)).toEqual([v.id]);
  });

  it("moves a folder with its contents; paths follow", async () => {
    const outer = await newFolder("move-outer");
    const inner = await newFolder("move-inner");
    const v = await newFile("/move-inner/a.txt");
    const res = await json("PATCH", `/api/v1/folders/${inner.id!}`, { parent_id: outer.id! });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: inner.id!, path: "/move-outer/move-inner" });
    expect(((await (await get(`/api/v1/files/${v.file_id}`)).json()) as { path: string }).path).toBe("/move-outer/move-inner/a.txt");
  });

  it("refuses moving a folder into itself or a descendant, and name clashes at the destination", async () => {
    const a = await newFolder("cycle-a");
    const b = await newFolder("cycle-b", a.id!);
    expect((await json("PATCH", `/api/v1/folders/${a.id!}`, { parent_id: a.id! })).status).toBe(422);
    expect((await json("PATCH", `/api/v1/folders/${a.id!}`, { parent_id: b.id! })).status).toBe(422);

    const data = (await rootOf(ids.ap6)).folders!.find((f) => f.name === "data")!;
    const clashing = await newFile("/clash-dir/sample.csv");
    const res = await json("PATCH", `/api/v1/files/${clashing.file_id}`, { folder_id: data.id });
    expect(res.status).toBe(409);
    expect(((await res.json()) as ApiError).code).toBe("conflict");
  });

  it("forbids viewers, and hides other workbenches' folders as not_found", async () => {
    const own = await newFile("/viewer-case/x.txt");
    const foreign = (await (await get(`/api/v1/workbenches/${ids.ap3}/files`, ids.outsider)).json()) as FolderListing;
    const res = await json("PATCH", `/api/v1/files/${own.file_id}`, { folder_id: foreign.folders![0]!.id });
    expect(res.status).toBe(404);

    const methodsRoot = (await (await get(`/api/v1/workbenches/${ids.methods}/files`)).json()) as FolderListing;
    const protocols = methodsRoot.folders![0]!;
    const seeded = (await (await get(`/api/v1/workbenches/${ids.methods}/files?folder_id=${protocols.id}`)).json()) as FolderListing;
    const forbidden = await json("PATCH", `/api/v1/files/${seeded.files![0]!.id}`, { folder_id: protocols.parent_id });
    expect(forbidden.status).toBe(403);
  });
});

describe("File Explorer: rename, copy, delete, history, restore, shared (ticket 02)", () => {
  const send = (method: string, path: string, body?: unknown, user?: string) =>
    fetch(apiBase + path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json", ...(user ? { "x-mock-user": user } : {}) },
    });
  const put = async (path: string, text: string) => {
    const form = new FormData();
    form.set("path", path);
    form.set("file", new Blob([text]), "f");
    const res = await fetch(apiBase + `/api/v1/workbenches/${ids.ap6}/files`, { method: "POST", body: form });
    expect(res.status).toBe(201);
    return (await res.json()) as FileVersion;
  };
  const bytesOf = async (fileId: string, versionId: string) => (await get(`/api/v1/files/${fileId}/versions/${versionId}/content`)).text();

  it("renames a file and a folder without changing IDs or versions", async () => {
    const v = await put("/rename-me/before.txt", "x");
    const file = (await (await send("PATCH", `/api/v1/files/${v.file_id}`, { name: "after.txt" })).json()) as { id: string; path: string; latest_version: number };
    expect(file).toMatchObject({ id: v.file_id, path: "/rename-me/after.txt", latest_version: 1 });

    const folderId = ((await (await get(`/api/v1/files/${v.file_id}`)).json()) as { folder_id: string }).folder_id;
    const folder = (await (await send("PATCH", `/api/v1/folders/${folderId}`, { name: "renamed" })).json()) as Folder;
    expect(folder).toMatchObject({ id: folderId, path: "/renamed" });
    expect(((await (await get(`/api/v1/files/${v.file_id}`)).json()) as { path: string }).path).toBe("/renamed/after.txt");
    expect((await send("PATCH", `/api/v1/files/${v.file_id}`, { name: "a/b" })).status).toBe(422);
  });

  it("copies a file: a new file whose version 1 has the same bytes and a copy provenance edge", async () => {
    const v = await put("/copy-src/data.csv", "a,b\n1,2\n");
    const res = await send("POST", `/api/v1/files/${v.file_id}/copy`, { destination_workbench_id: ids.ap6, path: "/copy-src/data copy.csv" });
    expect(res.status).toBe(201);
    const copy = (await res.json()) as FileVersion;
    expect(copy.file_id).not.toBe(v.file_id);
    expect(copy).toMatchObject({ version: 1, sha256: v.sha256, media_type: "text/csv", provenance: { kind: "copy", ref: v.id } });
    const again = await send("POST", `/api/v1/files/${v.file_id}/copy`, { destination_workbench_id: ids.ap6, path: "/copy-src/data copy.csv" });
    expect(again.status).toBe(409);
    const noAccess = await send("POST", `/api/v1/files/${v.file_id}/copy`, { destination_workbench_id: ids.ap3, path: "/x.csv" });
    expect(noAccess.status).toBe(404);
  });

  it("soft-deletes a file: gone from listings and metadata, versions still readable by version ID", async () => {
    const v = await put("/delete-me/gone.txt", "keep my bytes");
    expect((await send("DELETE", `/api/v1/files/${v.file_id}`)).status).toBe(204);
    expect((await get(`/api/v1/files/${v.file_id}`)).status).toBe(404);
    expect((await get(`/api/v1/files/${v.file_id}/content`)).status).toBe(404);
    expect(await bytesOf(v.file_id!, v.id!)).toBe("keep my bytes");
    expect((await get(`/api/v1/files/${v.file_id}/versions/${v.id}/content`, ids.outsider)).status).toBe(404);
    // The name is free again (unique among non-deleted siblings, PR-5.6).
    expect((await put("/delete-me/gone.txt", "new")).version).toBe(1);
  });

  it("soft-deletes a folder with everything below it", async () => {
    const v = await put("/doomed/inner/deep.txt", "x");
    const root = (await (await get(`/api/v1/workbenches/${ids.ap6}/files`)).json()) as FolderListing;
    const doomed = root.folders!.find((f) => f.name === "doomed")!;
    expect((await send("DELETE", `/api/v1/folders/${doomed.id}`)).status).toBe(204);
    const after = (await (await get(`/api/v1/workbenches/${ids.ap6}/files`)).json()) as FolderListing;
    expect(after.folders!.some((f) => f.name === "doomed")).toBe(false);
    expect((await get(`/api/v1/files/${v.file_id}`)).status).toBe(404);
    expect((await get(`/api/v1/workbenches/${ids.ap6}/files?folder_id=${doomed.id}`)).status).toBe(404);
  });

  it("lists every version newest first with size, time and provenance; restore creates version N+1", async () => {
    const v1 = await put("/history/notes.txt", "first");
    await put("/history/notes.txt", "second!");
    const versions = (await (await get(`/api/v1/files/${v1.file_id}/versions`)).json()) as FileVersion[];
    expect(versions.map((v) => [v.version, v.size, v.provenance?.kind])).toEqual([
      [2, 7, "user"],
      [1, 5, "user"],
    ]);
    expect(Number.isNaN(Date.parse(versions[0]!.created_at!))).toBe(false);

    const res = await send("POST", `/api/v1/files/${v1.file_id}/versions/${v1.id}/restore`);
    expect(res.status).toBe(201);
    const v3 = (await res.json()) as FileVersion;
    expect(v3).toMatchObject({ version: 3, sha256: v1.sha256, provenance: { kind: "restore", ref: v1.id } });
    expect(await bytesOf(v1.file_id!, v3.id!)).toBe("first");
  });

  it("saves content with If-Match; a stale base version is a version_conflict", async () => {
    const v1 = await put("/save/doc.txt", "one");
    const ok = await fetch(apiBase + `/api/v1/files/${v1.file_id}/content`, { method: "PUT", body: "two", headers: { "if-match": "1", "content-type": "application/octet-stream" } });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as FileVersion).version).toBe(2);
    const stale = await fetch(apiBase + `/api/v1/files/${v1.file_id}/content`, { method: "PUT", body: "three", headers: { "if-match": "1", "content-type": "application/octet-stream" } });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as ApiError).code).toBe("version_conflict");
    const missing = await fetch(apiBase + `/api/v1/files/${v1.file_id}/content`, { method: "PUT", body: "x" });
    expect(missing.status).toBe(422);
  });

  it("lists resources shared with the workbench as read-only; writes to them are forbidden", async () => {
    const shared = (await (await get(`/api/v1/workbenches/${ids.ap6}/shared`)).json()) as FolderListing;
    expect(shared.files!.map((f) => [f.name, f.shared])).toEqual([["material-properties.csv", true]]);
    expect(shared.folders!.map((f) => f.path)).toEqual(["/standards"]);

    const inside = (await (await get(`/api/v1/workbenches/${ids.ap3}/files?folder_id=${shared.folders![0]!.id}`)).json()) as FolderListing;
    expect(inside.files!.map((f) => [f.name, f.shared])).toEqual([["jedec-notes.txt", true]]);
    // The grant covers that folder only, not the rest of the owner's workbench.
    expect((await get(`/api/v1/workbenches/${ids.ap3}/files`)).status).toBe(404);

    const file = shared.files![0]!;
    expect((await get(`/api/v1/files/${file.id}/content`)).status).toBe(200);
    for (const res of [
      await send("PATCH", `/api/v1/files/${file.id}`, { name: "mine.csv" }),
      await send("DELETE", `/api/v1/files/${file.id}`),
      await fetch(apiBase + `/api/v1/files/${file.id}/content`, { method: "PUT", body: "x", headers: { "if-match": "1", "content-type": "application/octet-stream" } }),
    ]) {
      expect(res.status).toBe(403);
    }
    // A shared file can be copied into a workbench the caller edits (PR-5.4).
    const copy = await send("POST", `/api/v1/files/${file.id}/copy`, { destination_workbench_id: ids.ap6, path: "/imported/materials.csv" });
    expect(copy.status).toBe(201);
  });

  it("gives each grant reaching the caller its source, only from the workbench it reaches, until revoked (ticket 49)", async () => {
    // The seed: the outsider's CoWoS-AP3 grants AP6 a file and the /standards folder.
    const seeded = (await (await get(`/api/v1/resource-grants?reaching_workbench_id=${ids.ap6}`)).json()) as ResourceGrant[];
    expect(seeded.map((g) => [g.resource_type, g.source])).toEqual([
      ["file", { workbench_name: "CoWoS-AP3", granted_by_name: "Other Team Member" }],
      ["folder", { workbench_name: "CoWoS-AP3", granted_by_name: "Other Team Member" }],
    ]);
    expect((await get(`/api/v1/workbenches/${ids.ap3}`)).status).toBe(404); // the workbench itself stays hidden
    expect((await get(`/api/v1/resource-grants?reaching_workbench_id=${ids.ap3}`)).status).toBe(404);

    // Share and revoke over HTTP, as the E2E spec does.
    const sendAs = (user: string, method: string, path: string, body?: unknown) =>
      fetch(apiBase + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", "x-mock-user": user } });
    const own = (await (await sendAs(ids.outsider, "POST", "/api/v1/folders", { workbench_id: ids.ap3, name: "src-49" })).json()) as Folder;
    const body = { resource_type: "folder", resource_id: own.id, grantee_type: "user", grantee_id: ids.researcher, permission: "read" };
    expect((await sendAs(ids.researcher, "POST", "/api/v1/resource-grants", body)).status).toBe(404); // can't read it
    const created = await sendAs(ids.outsider, "POST", "/api/v1/resource-grants", body);
    expect(created.status).toBe(201);
    const grant = (await created.json()) as ResourceGrant;
    expect(grant).toMatchObject({ owner_workbench_id: ids.ap3, grantee_type: "user", permission: "read", revoked_at: null });
    expect(grant).not.toHaveProperty("source"); // listGrants only, as on the real API
    expect((await sendAs(ids.outsider, "POST", "/api/v1/resource-grants", body)).status).toBe(409);
    expect((await sendAs(ids.researcher, "POST", "/api/v1/resource-grants", { ...body, grantee_id: ids.outsider })).status).toBe(403); // a grantee
    const reaching = async (wb: string) => ((await (await get(`/api/v1/resource-grants?reaching_workbench_id=${wb}`)).json()) as ResourceGrant[]).map((g) => g.id);
    expect(await reaching(ids.ap6)).toContain(grant.id); // a user grant reaches every workbench of the user
    expect(await reaching(ids.methods)).toEqual([grant.id]);
    expect((await sendAs(ids.researcher, "DELETE", `/api/v1/resource-grants/${grant.id}`)).status).toBe(403);
    expect((await sendAs(ids.outsider, "DELETE", `/api/v1/resource-grants/${grant.id}`)).status).toBe(204);
    expect(await reaching(ids.ap6)).not.toContain(grant.id);
    const revoked = (await (await get("/api/v1/resource-grants?include_revoked=true")).json()) as ResourceGrant[];
    expect(revoked.find((g) => g.id === grant.id)).toMatchObject({ revoked_at: expect.any(String), source: null });
  });

  it("covering, mock parity: one item's grants by its current place, deduplicated listings, case-insensitive IDs, strict bodies (ticket 49 review)", async () => {
    const as = (user: string, method: string, path: string, body?: unknown) =>
      fetch(apiBase + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", "x-mock-user": user } });
    const upload = async (path: string) => {
      const form = new FormData();
      form.set("path", path);
      form.set("file", new Blob(["x"]), "x");
      const res = await fetch(`${apiBase}/api/v1/workbenches/${ids.ap3}/files`, { method: "POST", body: form, headers: { "x-mock-user": ids.outsider } });
      expect(res.status).toBe(201);
      const fileId = ((await res.json()) as FileVersion).file_id!;
      return { fileId, folderId: ((await (await get(`/api/v1/files/${fileId}`, ids.outsider)).json()) as { folder_id: string }).folder_id };
    };
    const nested = await upload("/cov49/inner/a.txt");
    const direct = await upload("/cov49/b.txt");
    const away = await upload("/cov49-away/c.txt");
    const share = async (type: string, id: string, granteeType: string, granteeId: string) => {
      const res = await as(ids.outsider, "POST", "/api/v1/resource-grants", { resource_type: type, resource_id: id.toUpperCase(), grantee_type: granteeType, grantee_id: granteeId.toUpperCase(), permission: "read" });
      expect(res.status).toBe(201);
      return (await res.json()) as ResourceGrant;
    };
    const folderGrant = await share("folder", direct.folderId, "workbench", ids.ap6);
    const directGrant = await share("file", direct.fileId, "user", ids.researcher);
    const alsoToWorkbench = await share("file", direct.fileId, "workbench", ids.ap6);
    expect(folderGrant.resource_id).toBe(direct.folderId); // stored in the database's spelling
    const covering = async (item: string) => {
      const res = await get(`/api/v1/resource-grants?reaching_workbench_id=${ids.ap6.toUpperCase()}&covering=${item}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as ResourceGrant[]).map((g) => g.id);
    };
    expect(await covering(direct.fileId.toUpperCase())).toEqual([folderGrant.id, directGrant.id, alsoToWorkbench.id]);
    expect(await covering(nested.fileId)).toEqual([folderGrant.id]);
    expect(await covering(nested.folderId)).toEqual([folderGrant.id]);
    expect(await covering(away.fileId)).toEqual([]);
    expect(await covering("not-an-id")).toEqual([]);

    // Shared both with the workbench and with the caller: listed once.
    const shared = (await (await get(`/api/v1/workbenches/${ids.ap6}/shared`)).json()) as FolderListing;
    expect(shared.files!.filter((f) => f.id === direct.fileId)).toHaveLength(1);

    // Like the real route: duplicates name the existing grant; null bodies, unknown fields and parameters are 422.
    const again = await as(ids.outsider, "POST", "/api/v1/resource-grants", { resource_type: "file", resource_id: direct.fileId, grantee_type: "user", grantee_id: ids.researcher, permission: "read" });
    expect(again.status).toBe(409);
    expect(((await again.json()) as ApiError).details).toEqual({ grant_id: directGrant.id });
    for (const body of [null, [], { resource_type: "file", resource_id: direct.fileId, grantee_type: "user", grantee_id: ids.outsider, permission: "read", note: "x" }]) {
      expect((await as(ids.outsider, "POST", "/api/v1/resource-grants", body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await get(`/api/v1/resource-grants?reaching_workbench_id=${ids.ap6}&shared_by=x`)).status).toBe(422);
    expect((await get(`/api/v1/resource-grants?covering=${direct.fileId}`)).status).toBe(422);

    // Moved out of the granted folder: nothing covers it.
    expect((await as(ids.outsider, "PATCH", `/api/v1/files/${nested.fileId}`, { folder_id: away.folderId })).status).toBe(200);
    expect(await covering(nested.fileId)).toEqual([]);
    // Deleted: no covering grant, not listed as reaching, no source.
    expect((await as(ids.outsider, "DELETE", `/api/v1/files/${direct.fileId}`)).status).toBe(204);
    expect(await covering(direct.fileId)).toEqual([]);
    const reaching = ((await (await get(`/api/v1/resource-grants?reaching_workbench_id=${ids.ap6}`)).json()) as ResourceGrant[]).map((g) => g.id);
    expect(reaching).toContain(folderGrant.id);
    expect(reaching).not.toContain(directGrant.id);
    const all = (await (await get("/api/v1/resource-grants")).json()) as ResourceGrant[];
    // Since HC-06 the delete revokes the grant: the grantee's list no longer has it (no source either way).
    expect(all.find((g) => g.id === directGrant.id)?.source ?? null).toBeNull();
    // Revoke by an uppercase ID; tidy up the folder grant too.
    for (const g of [folderGrant, directGrant, alsoToWorkbench]) expect((await as(ids.outsider, "DELETE", `/api/v1/resource-grants/${g.id!.toUpperCase()}`)).status).toBe(204);
    expect(await covering(nested.folderId)).toEqual([]);
  });

  it("mock parity, round 2: ID-shaped bodies, every unknown or repeated field 422, a grantee's revoke 403 after deletion, no cap on covering", async () => {
    const as = (user: string, method: string, path: string, body?: unknown) =>
      fetch(apiBase + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", "x-mock-user": user } });
    const folder = (await (await as(ids.outsider, "POST", "/api/v1/folders", { workbench_id: ids.ap3, name: "r2-49" })).json()) as Folder;
    const body = { resource_type: "folder", resource_id: folder.id, grantee_type: "workbench", grantee_id: ids.ap6, permission: "read" };
    for (const bad of [{ ...body, resource_id: "not-an-id" }, { ...body, grantee_id: "nope" }, { ...body, "": 1 }]) {
      const res = await as(ids.outsider, "POST", "/api/v1/resource-grants", bad);
      expect(res.status, JSON.stringify(bad)).toBe(422);
    }
    expect((await get(`/api/v1/resource-grants?reaching_workbench_id=${ids.ap6}&reaching_workbench_id=${ids.ap6}`)).status).toBe(422);
    expect((await get(`/api/v1/resource-grants?=x`)).status).toBe(422);
    // Every named workbench is authorised before an empty covering answer.
    expect((await get(`/api/v1/resource-grants?reaching_workbench_id=${ids.ap6}&covering=not-an-id&owner_workbench_id=${ids.ap3}`)).status).toBe(404);

    // The grantee (a member of AP6) revoking a live folder's grant: 403, as on the real API. Since HC-06 deleting the
    // folder revokes the grant, so it no longer reaches the grantee: 404 then, also as on the real API.
    const g = (await (await as(ids.outsider, "POST", "/api/v1/resource-grants", body)).json()) as ResourceGrant;
    expect((await as(ids.researcher, "DELETE", `/api/v1/resource-grants/${g.id}`)).status).toBe(403);
    expect((await as(ids.outsider, "DELETE", `/api/v1/folders/${folder.id}`)).status).toBe(204);
    expect((await as(ids.researcher, "DELETE", `/api/v1/resource-grants/${g.id}`)).status).toBe(404);
    expect((await as(ids.outsider, "DELETE", `/api/v1/resource-grants/${g.id}`)).status).toBe(204);

    // Covering isn't capped: past 1,000 older grants that reach the researcher from AP6, the item's grant is found.
    const local = new Store();
    const u = seed(local);
    for (let n = 0; n < 1001; n++) local.addGrant(u.ap3, { type: "folder", id: local.ensureFolderPath(u.ap3, `bulk-${n}`) }, { type: "user", id: u.researcher }, u.outsider);
    const item = local.writeFile(u.outsider, u.ap3, "/r2-item/x.txt", Buffer.from("x"));
    const itemGrant = local.addGrant(u.ap3, { type: "file", id: item.file_id! }, { type: "workbench", id: u.ap6 }, u.outsider);
    expect(local.listGrants(u.researcher, { reaching_workbench_id: u.ap6 })).toHaveLength(1000);
    expect(local.listGrants(u.researcher, { reaching_workbench_id: u.ap6, covering: item.file_id! }).map((x) => x.id)).toEqual([itemGrant.id]);
  });

  it("forbids viewers from rename, delete, copy-into and restore", async () => {
    const root = (await (await get(`/api/v1/workbenches/${ids.methods}/files`)).json()) as FolderListing;
    const protocols = root.folders![0]!;
    const file = ((await (await get(`/api/v1/workbenches/${ids.methods}/files?folder_id=${protocols.id}`)).json()) as FolderListing).files![0]!;
    const version = ((await (await get(`/api/v1/files/${file.id}/versions`)).json()) as FileVersion[])[0]!;
    for (const res of [
      await send("PATCH", `/api/v1/files/${file.id}`, { name: "x.md" }),
      await send("PATCH", `/api/v1/folders/${protocols.id}`, { name: "x" }),
      await send("DELETE", `/api/v1/files/${file.id}`),
      await send("DELETE", `/api/v1/folders/${protocols.id}`),
      await send("POST", `/api/v1/files/${file.id}/copy`, { destination_workbench_id: ids.methods, path: "/copy.md" }),
      await send("POST", `/api/v1/files/${file.id}/versions/${version.id}/restore`),
    ]) {
      expect(res.status).toBe(403);
    }
  });
});

describe("Mock AI Chat: sessions, streaming, cancel, resume, admission (ticket 05)", () => {
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(apiBase + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  const newSession = async () => (await (await send("POST", "/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
  const message = (sessionId: string, text: string) => send("POST", `/api/v1/sessions/${sessionId}/messages`, { text });
  const runOf = async (runId: string) => (await (await get(`/api/v1/agent-runs/${runId}`)).json()) as AgentRun & { last_event_cursor: string | null };
  const settle = async (runId: string) => {
    for (let i = 0; i < 200; i++) {
      const r = await runOf(runId);
      if (r.status !== "running") return r;
      await new Promise((ok) => setTimeout(ok, 10));
    }
    throw new Error("run never settled");
  };
  /** Reads an SSE stream to its end and returns [cursor, event] pairs. */
  const readStream = async (runId: string, lastEventId?: string) => {
    const r = await fetch(apiBase + `/api/v1/agent-runs/${runId}/events`, { headers: lastEventId ? { "last-event-id": lastEventId } : {} });
    expect(r.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const text = await r.text();
    return text
      .split("\n\n")
      .filter((block) => block.includes("data: "))
      .map((block) => {
        const id = /^id: (.*)$/m.exec(block)?.[1] ?? "";
        return [id, JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as RunEvent] as const;
      });
  };

  it("lists only the caller's own sessions; other members get not_found on them (PR-3.2)", async () => {
    const seeded = (await (await get(`/api/v1/workbenches/${ids.ap6}/sessions`)).json()) as Session[];
    expect(seeded.map((s) => s.title)).toContain("Viscosity trend check");
    const transcript = (await (await get(`/api/v1/sessions/${seeded.at(-1)!.id}/transcript`)).json()) as { items: TranscriptEntry[] };
    expect(new Set(transcript.items.map((e) => e.entry_kind))).toEqual(new Set(["user", "assistant", "tool_result", "platform_interruption"]));
    expect(transcript.items.some((e) => e.status === "repaired")).toBe(true);

    expect((await get(`/api/v1/sessions/${seeded[0]!.id}`, ids.outsider)).status).toBe(404);
    expect((await get(`/api/v1/workbenches/${ids.ap3}/sessions`)).status).toBe(404);
  });

  it("streams a scripted run over SSE and commits the transcript", async () => {
    const s = await newSession();
    const res = await message(s.id!, "What is in this workbench?");
    expect(res.status).toBe(202);
    const run = (await res.json()) as AgentRun;
    expect(run.status).toBe("running");
    const events = await readStream(run.id!);
    const types = events.map(([, e]) => e.type);
    expect(types[0]).toBe("run_started");
    expect(types).toContain("text_delta");
    expect(types).toContain("tool_call_started");
    expect(types).toContain("tool_call_finished");
    expect(types.at(-1)).toBe("run_finished");
    expect(events.map(([id]) => Number(id))).toEqual(events.map((_, i) => i + 1));

    const transcript = (await (await get(`/api/v1/sessions/${s.id}/transcript`)).json()) as { items: TranscriptEntry[] };
    expect(transcript.items.map((e) => e.entry_kind)).toEqual(["user", "assistant", "tool_result", "assistant"]);
    const session = (await (await get(`/api/v1/sessions/${s.id}`)).json()) as Session;
    expect(session.active_run_id).toBeNull();
    expect(session.title).toBe("What is in this workbench?");
    expect(session.context!.context_window).toBe(8000);
    expect(session.context!.last_input_tokens).toBeGreaterThan(0);
  });

  it("resumes from Last-Event-ID; an unknown cursor gets cursor_expired first", async () => {
    const s = await newSession();
    const run = (await (await message(s.id!, "hello")).json()) as AgentRun;
    await settle(run.id!);
    const all = await readStream(run.id!);
    const resumed = await readStream(run.id!, "3");
    expect(resumed.map(([id]) => id)).toEqual(all.slice(3).map(([id]) => id));
    const expired = await readStream(run.id!, "9999");
    expect(expired.map(([, e]) => e.type)).toEqual(["cursor_expired"]);
  });

  it("rejects a second message while a run is active (run_active) and an oversized one (context_exceeded)", async () => {
    const s = await newSession();
    const run = (await (await message(s.id!, "first")).json()) as AgentRun;
    const second = await message(s.id!, "second");
    expect(second.status).toBe(409);
    expect(((await second.json()) as ApiError).code).toBe("run_active");
    await settle(run.id!);

    const big = await message(s.id!, "x".repeat(40_000));
    expect(big.status).toBe(409);
    expect(((await big.json()) as ApiError).code).toBe("context_exceeded");
  });

  it("cancels a run: status cancelled, interrupted turn repaired, interruption entry, idempotent", async () => {
    const s = await newSession();
    const run = (await (await message(s.id!, "please run")).json()) as AgentRun;
    await new Promise((ok) => setTimeout(ok, 30));
    const res = await send("POST", `/api/v1/agent-runs/${run.id}/cancel`);
    expect(res.status).toBe(202);
    expect(((await res.json()) as AgentRun).status).toBe("cancelled");
    expect((await send("POST", `/api/v1/agent-runs/${run.id}/cancel`)).status).toBe(202);
    const events = await readStream(run.id!);
    expect(events.at(-1)![1].type).toBe("run_cancelled");
    const transcript = (await (await get(`/api/v1/sessions/${s.id}/transcript`)).json()) as { items: TranscriptEntry[] };
    expect(transcript.items.at(-1)!.entry_kind).toBe("platform_interruption");
    expect((await message(s.id!, "again")).status).toBe(202); // the session is free again

    const done = (await (await message((await newSession()).id!, "x")).json()) as AgentRun;
    await settle(done.id!);
    const terminal = await send("POST", `/api/v1/agent-runs/${done.id}/cancel`);
    expect(terminal.status).toBe(409);
    expect(((await terminal.json()) as ApiError).code).toBe("run_terminal");
  });

  it("forbids viewers from creating sessions", async () => {
    const res = await send("POST", "/api/v1/sessions", { workbench_id: ids.methods });
    expect(res.status).toBe(403);
  });
});

describe("chat thread rename and delete (ticket 37)", () => {
  const send = (method: string, path: string, body?: unknown, user?: string) =>
    fetch(apiBase + path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json", ...(user ? { "x-mock-user": user } : {}) },
    });

  it("renames a session; validates the title; only the creator can", async () => {
    const s = (await (await send("POST", "/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
    const res = await send("PATCH", `/api/v1/sessions/${s.id}`, { title: "  Reflow study  " });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Session).title).toBe("Reflow study");
    expect((await send("PATCH", `/api/v1/sessions/${s.id}`, { title: " " })).status).toBe(422);
    expect((await send("PATCH", `/api/v1/sessions/${s.id}`, { title: "x" }, ids.outsider)).status).toBe(404);
  });

  it("soft-deletes a session: gone from the list and unreachable; refused while a run is active", async () => {
    const s = (await (await send("POST", "/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
    const run = (await (await send("POST", `/api/v1/sessions/${s.id}/messages`, { text: "hi" })).json()) as AgentRun;
    const busy = await send("DELETE", `/api/v1/sessions/${s.id}`);
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as ApiError).code).toBe("run_active");
    await send("POST", `/api/v1/agent-runs/${run.id}/cancel`);

    expect((await send("DELETE", `/api/v1/sessions/${s.id}`)).status).toBe(204);
    const list = (await (await get(`/api/v1/workbenches/${ids.ap6}/sessions`)).json()) as Session[];
    expect(list.some((x) => x.id === s.id)).toBe(false);
    expect((await get(`/api/v1/sessions/${s.id}`)).status).toBe(404);
    expect((await send("POST", `/api/v1/sessions/${s.id}/messages`, { text: "again" })).status).toBe(404);
  });
});

describe("chat file references: create-only uploads, search, attachments (ticket 43)", () => {
  const post = (path: string, body: unknown, user?: string) => fetch(apiBase + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(user ? { "x-mock-user": user } : {}) } });
  const upload = (path: string, bytes: string, expected?: number | string, workbenchId = ids.ap6) => {
    const form = new FormData();
    form.set("path", path);
    form.set("file", new Blob([bytes]), path.split("/").pop());
    if (expected !== undefined) form.set("expected_version", String(expected));
    return fetch(apiBase + `/api/v1/workbenches/${workbenchId}/files`, { method: "POST", body: form });
  };
  const transcriptOf = async (sessionId: string) => ((await (await get(`/api/v1/sessions/${sessionId}/transcript`)).json()) as { items: TranscriptEntry[] }).items;
  const settled = async (runId: string) => {
    for (let i = 0; i < 300; i++) {
      const r = (await (await get(`/api/v1/agent-runs/${runId}`)).json()) as AgentRun;
      if (r.status !== "running") return r;
      await new Promise((ok) => setTimeout(ok, 10));
    }
    throw new Error("run never settled");
  };
  /** A fresh workbench the researcher owns, so its agent configuration can change without touching CoWoS-AP6. */
  const ownWorkbench = async () => ((await (await post("/api/v1/workbenches", { name: `refs-${Date.now()}-${Math.random()}` })).json()) as Workbench).id!;
  const enableReadFile = async (workbenchId: string) => {
    const current = (await (await get(`/api/v1/workbenches/${workbenchId}/agent-config`)).json()) as { version: number; snapshot: Record<string, unknown> };
    const res = await fetch(apiBase + `/api/v1/workbenches/${workbenchId}/agent-config`, {
      method: "PUT",
      headers: { "content-type": "application/json", "if-match": `"${current.version}"` },
      body: JSON.stringify({ ...current.snapshot, tools: [{ tool_id: "read_file", version: "1.0.0" }] }),
    });
    expect(res.status).toBe(201);
  };

  it("expected_version=0 creates only: an existing path answers version_conflict and keeps its versions", async () => {
    const name = `/uploads/create-only-${Date.now()}.txt`;
    const first = await upload(name, "one", 0);
    expect(first.status).toBe(201);
    const v1 = (await first.json()) as FileVersion;
    const again = await upload(name, "two", 0);
    expect(again.status).toBe(409);
    expect(((await again.json()) as ApiError).code).toBe("version_conflict");
    expect(((await (await get(`/api/v1/files/${v1.file_id}/versions`)).json()) as FileVersion[])).toHaveLength(1);
    expect((await upload(name, "two", 1)).status).toBe(201);
    for (const bad of [-1, "", " ", "1.5"]) expect((await upload(`/uploads/neg.txt`, "x", bad)).status, JSON.stringify(bad)).toBe(422);
  });

  it("answers conflict for a folder at the path before any version check, whatever expected_version says", async () => {
    const dir = `/uploads/dir-${Date.now()}`;
    expect((await upload(`${dir}/inner.txt`, "x", 0)).status).toBe(201);
    for (const expected of [undefined, 0, 1, 7]) {
      const res = await upload(dir, "x", expected);
      expect(res.status, String(expected)).toBe(409);
      expect(((await res.json()) as ApiError).code).toBe("conflict");
    }
  });

  it("searches live files by path, case-insensitively, ordered by path", async () => {
    const res = await get(`/api/v1/workbenches/${ids.ap6}/search?q=SAMPLE`);
    expect(res.status).toBe(200);
    const files = (await res.json()) as { path: string }[];
    expect(files.map((f) => f.path)).toContain("/data/sample.csv");
    expect((await get(`/api/v1/workbenches/${ids.ap6}/search?q=`)).status).toBe(422);
    expect((await get(`/api/v1/workbenches/${ids.ap3}/search?q=a`)).status).toBe(404);
  });

  it("searches resources shared with the workbench only with include_shared, read-only, never the rest of their workbench (HC-07)", async () => {
    const search = async (q: string, shared?: string) =>
      (await (await get(`/api/v1/workbenches/${ids.ap6}/search?q=${q}${shared ? `&include_shared=${shared}` : ""}`)).json()) as { path: string; shared: boolean; workbench_id: string }[];
    // AP3 grants AP6 one file and the /standards folder; its other files stay out of reach.
    // (An earlier test copies the shared CSV into AP6 as /imported/materials.csv: an own file, not this one.)
    expect(await search("material-properties")).toEqual([]);
    expect(await search("material-properties", "false")).toEqual([]);
    const shared = await search("e", "true");
    const sharedPaths = shared.filter((f) => f.shared).map((f) => f.path);
    expect(sharedPaths).toEqual(["/reference/material-properties.csv", "/standards/jedec-notes.txt"]);
    expect(shared.filter((f) => f.shared).every((f) => f.workbench_id === ids.ap3)).toBe(true);
    expect(shared.some((f) => !f.shared && f.path === "/notes/readme.md")).toBe(true);
    expect(await search("confidential", "true")).toEqual([]);
    expect((await get(`/api/v1/workbenches/${ids.ap6}/search?q=a&include_shared=yes`)).status).toBe(422);
    expect((await get(`/api/v1/workbenches/${ids.ap6}/search?q=a&include_shared=true&include_shared=false`)).status).toBe(422);
  });

  it("pins file_refs as message.attachments; with read_file enabled the scripted run reads the exact version", async () => {
    const wb = await ownWorkbench();
    const path = `/uploads/pinned-${Date.now()}.txt`;
    const v1 = (await (await upload(path, "first bytes", 0, wb)).json()) as FileVersion;
    await upload(path, "second bytes", 1, wb);
    const message = async () => {
      const s = (await (await post("/api/v1/sessions", { workbench_id: wb })).json()) as Session;
      const res = await post(`/api/v1/sessions/${s.id}/messages`, { text: "What does it say?", file_refs: [{ version_id: v1.id }] });
      expect(res.status).toBe(202);
      await settled(((await res.json()) as AgentRun).id!);
      return transcriptOf(s.id!);
    };
    // Without read_file in the snapshot the agent doesn't read, like the real worker.
    const unread = await message();
    expect((unread.find((e) => e.entry_kind === "tool_result")!.message as { toolName: string }).toolName).toBe("list_files");
    await enableReadFile(wb);
    const items = await message();
    const user = items[0]!.message as { attachments: { version_id: string; version: number; path: string }[]; content: { text: string }[] };
    expect(user.attachments).toEqual([expect.objectContaining({ version_id: v1.id, version: 1, path })]);
    expect(user.content[1]!.text).toContain(`file_id ${v1.file_id}, version 1`);
    const result = items.find((e) => e.entry_kind === "tool_result")!.message as { toolName: string; content: { text: string }[]; isError: boolean };
    expect(result).toMatchObject({ toolName: "read_file", isError: false });
    expect(result.content[0]!.text).toBe("first bytes");
    expect(JSON.stringify(items.at(-1)!.message)).toContain('It begins: \\"first bytes');
  });

  it("refuses refs from another readable workbench, unknown, deleted, null and more than 20 (422, field file_refs)", async () => {
    const s = (await (await post("/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
    const send = (refs: unknown) => post(`/api/v1/sessions/${s.id}/messages`, { text: "x", file_refs: refs });
    const expectRefused = async (refs: unknown) => {
      const res = await send(refs);
      expect(res.status, JSON.stringify(refs)).toBe(422);
      expect((await res.json()) as ApiError).toMatchObject({ code: "validation_failed", details: { field: "file_refs" } });
    };
    // A version the researcher can read (viewer of Shared Methods), but not of this session's workbench.
    const foreign = await findFile(ids.methods, "/protocols", "reflow-profile.md");
    expect((await get(`/api/v1/files/${foreign.file.id}/versions/${foreign.version.id}/content`)).status).toBe(200);
    await expectRefused([{ version_id: foreign.version.id }]);
    await expectRefused([{ version_id: "00000000-0000-4000-8000-000000000000" }]);
    const v = (await (await upload(`/uploads/gone-${Date.now()}.txt`, "x", 0)).json()) as FileVersion;
    expect((await fetch(apiBase + `/api/v1/files/${v.file_id}`, { method: "DELETE" })).status).toBe(204);
    await expectRefused([{ version_id: v.id }]);
    // Shape errors are schema validation, as in the real API: details.issues, not details.field.
    for (const refs of [null, Array.from({ length: 21 }, () => ({ version_id: v.id })), [{ version_id: v.id, extra: 1 }]]) {
      const res = await send(refs);
      expect(res.status).toBe(422);
      const body = (await res.json()) as ApiError & { details: { issues: { at: string }[]; field?: string } };
      expect(body).toMatchObject({ code: "validation_failed", message: "Request is invalid" });
      expect(body.details.issues[0]!.at).toBe("/file_refs");
      expect(body.details.field).toBeUndefined();
    }
    const viewer = await post("/api/v1/sessions", { workbench_id: ids.methods });
    expect(viewer.status).toBe(403);
  });

  it("refuses a message with file_refs from a member downgraded to viewer in an existing session (403)", async () => {
    const wb = await ownWorkbench();
    const s = (await (await post("/api/v1/sessions", { workbench_id: wb })).json()) as Session;
    const v = (await (await upload(`/uploads/mine.txt`, "x", 0, wb)).json()) as FileVersion;
    store.addMember(wb, ids.researcher, "viewer");
    const res = await post(`/api/v1/sessions/${s.id}/messages`, { text: "read it", file_refs: [{ version_id: v.id }] });
    expect(res.status).toBe(403);
    expect(await transcriptOf(s.id!)).toEqual([]);
  });

  it("counts a sent message's attachments once in later turns (the note, never message.attachments)", async () => {
    const paths = Array.from({ length: 20 }, (_, i) => `/uploads/heavy-${Date.now()}-${i}-${"n".repeat(150)}.txt`);
    const refs = [];
    for (const p of paths) refs.push({ version_id: ((await (await upload(p, "x", 0)).json()) as FileVersion).id! });
    const s = (await (await post("/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
    const first = await post(`/api/v1/sessions/${s.id}/messages`, { text: "heavy", file_refs: refs });
    expect(first.status).toBe(202);
    await settled(((await first.json()) as AgentRun).id!);
    const before = await transcriptOf(s.id!);
    const follow = await post(`/api/v1/sessions/${s.id}/messages`, { text: "and?" });
    expect(follow.status).toBe(202);
    await settled(((await follow.json()) as AgentRun).id!);
    const tokens = (m: unknown) => Math.ceil(JSON.stringify(m).length / 4);
    const stripped = before.reduce((n, e) => { const { attachments: _a, ...m } = e.message as Record<string, unknown>; return n + tokens(m); }, 0) + Math.ceil(4 / 4);
    const doubled = before.reduce((n, e) => n + tokens(e.message), 0) + 1;
    const session = (await (await get(`/api/v1/sessions/${s.id}`)).json()) as Session;
    expect(session.context!.last_input_tokens).toBe(stripped);
    expect(doubled - stripped).toBeGreaterThan(1000);
  });

  it("counts the attachment note toward the context window at admission", async () => {
    const v = (await (await upload(`/uploads/ctx-${Date.now()}.txt`, "x", 0)).json()) as FileVersion;
    const text = "y".repeat(31_900); // ~7,975 tokens: fits alone, not with the note
    const alone = (await (await post("/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
    const withRef = (await (await post("/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
    const refused = await post(`/api/v1/sessions/${withRef.id}/messages`, { text, file_refs: [{ version_id: v.id }] });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as ApiError).code).toBe("context_exceeded");
    const ok = await post(`/api/v1/sessions/${alone.id}/messages`, { text });
    expect(ok.status).toBe(202);
    await settled(((await ok.json()) as AgentRun).id!);
  });
});

describe("scripted run with an attachment that can't be read (ticket 43)", () => {
  it("records a failed read_file and says the content wasn't used", async () => {
    const { ChatService } = await import("../src/chat.ts");
    const { NotFound } = await import("../src/errors.ts");
    const attachment = { version_id: "v", file_id: "f", version: 2, name: "a.txt", path: "/uploads/a.txt", media_type: "text/plain", size: 1, sha256: "x" };
    const chat = new ChatService({ roleOf: () => "owner", stepMs: 1, attachments: () => [attachment], readAttachment: () => { throw new NotFound(); } });
    chat.enabledTools = () => ["read_file"];
    const s = chat.createSession("u", "w");
    const run = chat.sendMessage("u", s.id!, "read it", ["v"]);
    for (let i = 0; i < 200 && chat.getRun("u", run.id!).status === "running"; i++) await new Promise((ok) => setTimeout(ok, 5));
    const items = chat.transcript("u", s.id!).items;
    expect(items.find((e) => e.entry_kind === "tool_result")!.message).toMatchObject({ toolName: "read_file", isError: true });
    expect(JSON.stringify(items.at(-1)!.message)).toContain("I couldn't read /uploads/a.txt (version 2)");
  });
});

describe("Idempotency-Key, like the real API (ticket 38)", () => {
  const send = async (method: string, path: string, key: string, body: RequestInit["body"] | object, extra: Record<string, string> = {}, user?: string) => {
    const json = typeof body === "object" && !(body instanceof FormData) && !(body instanceof ReadableStream);
    const res = await fetch(apiBase + path, {
      method,
      headers: { "idempotency-key": key, ...(json ? { "content-type": "application/json" } : {}), ...(user ? { "x-mock-user": user } : {}), ...extra },
      body: json ? JSON.stringify(body) : (body as RequestInit["body"]),
      duplex: "half",
    } as RequestInit);
    return { status: res.status, text: await res.text() };
  };
  const key = () => `mock-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const form = (path: string, bytes: string) => {
    const f = new FormData();
    f.set("path", path);
    f.set("file", new Blob([bytes]), "x.txt");
    return f;
  };

  it("replays a created workbench; another name is 422 naming it; keys are per user", async () => {
    const k = key();
    const first = await send("POST", "/api/v1/workbenches", k, { name: "Idempotent study" });
    expect(first.status).toBe(201);
    expect(await send("POST", "/api/v1/workbenches", k, { name: "Idempotent study" })).toEqual(first);
    expect(store.listWorkbenches(ids.researcher).filter((w) => w.name === "Idempotent study")).toHaveLength(1);
    const reused = await send("POST", "/api/v1/workbenches", k, { name: "Another study" });
    expect(reused.status).toBe(422);
    expect(JSON.parse(reused.text)).toMatchObject({
      code: "idempotency_key_reused",
      message: "This Idempotency-Key was already used for a different createWorkbench request (name differs). Use a new key for a new request.",
      details: { fields: ["name"] },
    });
    const other = await send("POST", "/api/v1/workbenches", k, { name: "Idempotent study" }, {}, ids.outsider);
    expect(other.status).toBe(201);
    expect(JSON.parse(other.text).id).not.toBe(JSON.parse(first.text).id);
    expect((await send("POST", "/api/v1/workbenches", "short", { name: "x" })).status).toBe(422);
  });

  it("replays an upload's version instead of adding one; other bytes are 422 (file differs)", async () => {
    const k = key(), path = `/idem/${Date.now()}.txt`;
    const first = await send("POST", `/api/v1/workbenches/${ids.ap6}/files`, k, form(path, "one"));
    expect(first.status).toBe(201);
    expect(await send("POST", `/api/v1/workbenches/${ids.ap6}/files`, k, form(path, "one"))).toEqual(first);
    const versions = (await (await get(`/api/v1/files/${JSON.parse(first.text).file_id}/versions`)).json()) as unknown[];
    expect(versions).toHaveLength(1);
    const reused = await send("POST", `/api/v1/workbenches/${ids.ap6}/files`, k, form(path, "two"));
    expect(JSON.parse(reused.text)).toMatchObject({ code: "idempotency_key_reused", details: { fields: ["file"] } });
  });

  it("answers 409 idempotency_request_in_progress while the first request with the key runs; a failure keeps nothing", async () => {
    const path = `/idem/slow-${Date.now()}.txt`;
    const v1 = JSON.parse((await send("POST", `/api/v1/workbenches/${ids.ap6}/files`, key(), form(path, "v1"))).text) as FileVersion;
    const k = key();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const slow = new ReadableStream<Uint8Array>({ async start(c) { c.enqueue(new TextEncoder().encode("v2 ")); await held; c.enqueue(new TextEncoder().encode("bytes")); c.close(); } });
    const headers = { "content-type": "application/octet-stream", "if-match": "1" };
    const first = send("PUT", `/api/v1/files/${v1.file_id}/content`, k, slow, headers);
    await new Promise((ok) => setTimeout(ok, 50));
    const during = await send("PUT", `/api/v1/files/${v1.file_id}/content`, k, "v2 bytes", headers);
    expect(during.status).toBe(409);
    expect(JSON.parse(during.text)).toMatchObject({ code: "idempotency_request_in_progress", retryable: true, message: "The first request with this Idempotency-Key is still running. Retry later to get its result." });
    finish();
    const saved = await first;
    expect(saved.status).toBe(201);
    expect(await send("PUT", `/api/v1/files/${v1.file_id}/content`, k, "v2 bytes", headers)).toEqual(saved);

    // A stale If-Match fails, so the key stays free and the corrected request runs.
    const k2 = key();
    expect((await send("PUT", `/api/v1/files/${v1.file_id}/content`, k2, "v3", headers)).status).toBe(409);
    expect((await send("PUT", `/api/v1/files/${v1.file_id}/content`, k2, "v3", { ...headers, "if-match": "2" })).status).toBe(201);
  });

  it("a replay re-checks access: after losing membership the session replay is 404, after demotion an upload replay is 403", async () => {
    const wb = store.createWorkbench(ids.researcher, `Replay access ${Date.now()}`);
    store.addMember(wb.id!, ids.outsider, "editor");
    const sk = key(), uk = key();
    expect((await send("POST", "/api/v1/sessions", sk, { workbench_id: wb.id }, {}, ids.outsider)).status).toBe(201);
    expect((await send("POST", `/api/v1/workbenches/${wb.id}/files`, uk, form("/r.txt", "r"), {}, ids.outsider)).status).toBe(201);
    store.addMember(wb.id!, ids.outsider, "viewer");
    expect(JSON.parse((await send("POST", `/api/v1/workbenches/${wb.id}/files`, uk, form("/r.txt", "r"), {}, ids.outsider)).text).code).toBe("forbidden");
    store.deleteWorkbench(ids.researcher, wb.id!);
    const gone = await send("POST", "/api/v1/sessions", sk, { workbench_id: wb.id }, {}, ids.outsider);
    expect([gone.status, JSON.parse(gone.text).code]).toEqual([404, "not_found"]);
  });

  it("refuses unknown or repeated upload parts, like the real API", async () => {
    const f = form(`/idem/parts-${Date.now()}.txt`, "p");
    f.append("path", "/elsewhere.txt");
    expect(JSON.parse((await send("POST", `/api/v1/workbenches/${ids.ap6}/files`, key(), f)).text)).toMatchObject({ code: "validation_failed", message: "Invalid upload fields" });
    const g = form(`/idem/parts-${Date.now()}.txt`, "p");
    g.set("extra", "x");
    expect((await send("POST", `/api/v1/workbenches/${ids.ap6}/files`, key(), g)).status).toBe(422);
  });

  it("after losing access to the stored target, a repeat naming another workbench is 404 before any comparison", async () => {
    const a = store.createWorkbench(ids.researcher, `Target A ${Date.now()}`);
    const b = store.createWorkbench(ids.outsider, `Target B ${Date.now()}`);
    store.addMember(a.id!, ids.outsider, "editor");
    const sk = key(), uk = key();
    expect((await send("POST", "/api/v1/sessions", sk, { workbench_id: a.id }, {}, ids.outsider)).status).toBe(201);
    expect((await send("POST", `/api/v1/workbenches/${a.id}/files`, uk, form("/t.txt", "t"), {}, ids.outsider)).status).toBe(201);
    store.deleteWorkbench(ids.researcher, a.id!);
    const session = await send("POST", "/api/v1/sessions", sk, { workbench_id: b.id }, {}, ids.outsider);
    expect([session.status, JSON.parse(session.text).code, JSON.parse(session.text).details]).toEqual([404, "not_found", undefined]);
    const upload = await send("POST", `/api/v1/workbenches/${b.id}/files`, uk, form("/other.txt", "x"), {}, ids.outsider);
    expect([upload.status, JSON.parse(upload.text).code, JSON.parse(upload.text).details]).toEqual([404, "not_found", undefined]);
  });

  it("saveContent takes only application/octet-stream and If-Match n or \"n\", like the real route", async () => {
    const v1 = JSON.parse((await send("POST", `/api/v1/workbenches/${ids.ap6}/files`, key(), form(`/idem/save-${Date.now()}.txt`, "1"))).text) as FileVersion;
    const put = (headers: Record<string, string>) => fetch(apiBase + `/api/v1/files/${v1.file_id}/content`, { method: "PUT", body: "2", headers });
    expect((await put({ "if-match": "1", "content-type": "text/plain" })).status).toBe(415);
    for (const bad of ['W/"1"', "0", "01", '"1', "1.0"]) expect((await put({ "if-match": bad, "content-type": "application/octet-stream" })).status).toBe(422);
    expect((await put({ "if-match": '"1"', "content-type": "application/octet-stream" })).status).toBe(201);
  });

  it("purges expired results on every idempotent request, not only when a key is reused", async () => {
    const { MockIdempotency } = await import("../src/idempotency.ts");
    const idem = new MockIdempotency();
    const req = (k: string) => ({ headers: { "idempotency-key": k } }) as unknown as import("node:http").IncomingMessage;
    const op = { operation: "createWorkbench", status: 201, run: async () => ({ body: {}, fields: {}, target: {} }), fields: async () => ({}), authorize: () => {} };
    await idem.run(req("first-key-1"), "u", op);
    expect(idem.size).toBe(1);
    idem.purge(Date.now() + 25 * 3600 * 1000);
    expect(idem.size).toBe(0);
    await idem.run(req("first-key-2"), "u", op);
    const now = Date.now;
    Date.now = () => now() + 25 * 3600 * 1000;
    try {
      await idem.run(req("other-key-3"), "u", op); // a different key: the expired entry still goes
      expect(idem.size).toBe(1);
    } finally {
      Date.now = now;
    }
  });

  it("replays a sent message's run, so admission never sees the retry", async () => {
    const session = (await (await fetch(apiBase + "/api/v1/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workbench_id: ids.ap6 }) })).json()) as Session;
    const k = key();
    const first = await send("POST", `/api/v1/sessions/${session.id}/messages`, k, { text: "hello" });
    expect(first.status).toBe(202);
    expect(await send("POST", `/api/v1/sessions/${session.id}/messages`, k, { text: "hello" })).toEqual(first);
    expect(JSON.parse((await send("POST", `/api/v1/sessions/${session.id}/messages`, k, { text: "bye" })).text).details.fields).toEqual(["text"]);
    for (let i = 0; i < 400 && store.chat.getRun(ids.researcher, JSON.parse(first.text).id).status === "running"; i++) await new Promise((ok) => setTimeout(ok, 5));
  });
});

describe("simulations and D-06 run cancel (ticket 22)", () => {
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(apiBase + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers } });
  /** An active run with one running simulation it submitted (through the `x-mock-agent-run` test hook). */
  async function runWithSimulation(parameters: Record<string, unknown> = {}) {
    const { version } = await findFile(ids.ap6, "/data", "sample.csv");
    const session = (await (await send("POST", "/api/v1/sessions", { workbench_id: ids.ap6 })).json()) as Session;
    const run = (await (await send("POST", `/api/v1/sessions/${session.id}/messages`, { text: "simulate" })).json()) as AgentRun;
    const sim = await send("POST", "/api/v1/simulations", { workbench_id: ids.ap6, inputs: [{ name: "layout", version_id: version.id }], parameters }, { "x-mock-agent-run": run.id! });
    expect(sim.status).toBe(202);
    return { run, sim: (await sim.json()) as { id: string; job_id: string; status: string; agent_run_id: string } };
  }

  it("keeps a run's simulations running by default and with cancel_simulations=false; they can be cancelled on their own afterwards", async () => {
    const a = await runWithSimulation();
    expect(a.sim).toMatchObject({ status: "running", agent_run_id: a.run.id });
    const res = await send("POST", `/api/v1/agent-runs/${a.run.id}/cancel`);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: "cancelled", simulations: [{ simulation_id: a.sim.id, job_id: a.sim.job_id, outcome: "kept_running" }] });
    expect(((await (await get(`/api/v1/simulations/${a.sim.id}`)).json()) as { status: string }).status).toBe("running");

    const b = await runWithSimulation();
    expect(((await (await send("POST", `/api/v1/agent-runs/${b.run.id}/cancel`, { cancel_simulations: false })).json()) as { simulations: unknown }).simulations).toEqual([{ simulation_id: b.sim.id, job_id: b.sim.job_id, outcome: "kept_running" }]);

    const own = await send("POST", `/api/v1/simulations/${a.sim.id}/cancel`);
    expect(own.status).toBe(202);
    expect(await own.json()).toMatchObject({ status: "cancelled", cancel_status: "accepted" });
    expect((await send("POST", `/api/v1/jobs/${b.sim.job_id}/cancel`)).status).toBe(202);
    expect((await (await send("POST", `/api/v1/simulations/${a.sim.id}/cancel`)).json())).toMatchObject({ code: "run_terminal" });
  });

  it("stops a run's active simulations through the job cancel path with cancel_simulations=true, and reports a refusal", async () => {
    const a = await runWithSimulation();
    expect(((await (await send("POST", `/api/v1/agent-runs/${a.run.id}/cancel`, { cancel_simulations: true })).json()) as { simulations: unknown }).simulations).toEqual([{ simulation_id: a.sim.id, job_id: a.sim.job_id, outcome: "cancelled" }]);
    expect(await (await get(`/api/v1/jobs/${a.sim.job_id}`)).json()).toMatchObject({ status: "cancelled", cancel_status: "accepted", simulation_id: a.sim.id });

    const stubborn = await runWithSimulation({ mock_ignore_cancel: true });
    expect(((await (await send("POST", `/api/v1/agent-runs/${stubborn.run.id}/cancel`, { cancel_simulations: true })).json()) as { simulations: unknown }).simulations).toEqual([{ simulation_id: stubborn.sim.id, job_id: stubborn.sim.job_id, outcome: "not_cancellable" }]);
    expect(((await (await get(`/api/v1/simulations/${stubborn.sim.id}`)).json()) as { status: string }).status).toBe("running");
    expect((await send("POST", `/api/v1/agent-runs/${a.run.id}/cancel`, { cancel_simulations: "yes" })).status).toBe(422);
  });

  it("a simulation with mock_duration_s succeeds, writes its output and publishes it on the workbench event stream", async () => {
    const { version } = await findFile(ids.ap6, "/data", "sample.csv");
    const controller = new AbortController();
    const stream = await fetch(`${apiBase}/api/v1/workbenches/${ids.ap6}/events`, { signal: controller.signal });
    expect(stream.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const reader = stream.body!.getReader();
    const folder = `/sim-${Date.now()}`;
    const sim = (await (await send("POST", "/api/v1/simulations", { workbench_id: ids.ap6, inputs: [{ name: "layout", version_id: version.id }], parameters: { mock_duration_s: 0.05 }, output_folder: folder })).json()) as { id: string };
    let text = "";
    while (!text.includes('"file_version_created"') || !text.includes('"succeeded"')) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    expect(text).toContain(`"path":"${folder}/result.json"`);
    const results = (await (await get(`/api/v1/simulations/${sim.id}/results`)).json()) as { simulation_id: string; outputs: { id: string; file_id: string; path: string; provenance: { kind: string; ref: string } }[] };
    expect(results).toMatchObject({ simulation_id: sim.id, outputs: [{ path: `${folder}/result.json`, provenance: { kind: "simulation_run", ref: sim.id } }] });
    const out = results.outputs[0]!;
    const stored = ((await (await get(`/api/v1/files/${out.file_id}/versions`)).json()) as { id: string; provenance: { kind: string; ref: string } }[]).find((v) => v.id === out.id);
    expect(stored?.provenance).toMatchObject({ kind: "simulation_run", ref: sim.id });
    const jobs = (await (await get(`/api/v1/workbenches/${ids.ap6}/jobs`)).json()) as { id: string }[];
    const next = (await (await get(`/api/v1/workbenches/${ids.ap6}/jobs?cursor=${jobs[0]!.id}`)).json()) as { id: string }[];
    expect(next.map((j) => j.id)).toEqual(jobs.slice(1).map((j) => j.id));
    expect((await get(`/api/v1/workbenches/${ids.ap6}/jobs?cursor=00000000-0000-7000-8000-000000000000`)).status).toBe(422);
    const expired = await (await fetch(`${apiBase}/api/v1/workbenches/${ids.ap6}/events`, { headers: { "last-event-id": "999999" } })).text();
    expect(expired).toContain('"cursor_expired"');
    expect((await get(`/api/v1/workbenches/${ids.ap3}/events`)).status).toBe(404);
  });

  it("a simulation whose output can't be saved fails with a structured error, and the mock keeps serving", async () => {
    const { version } = await findFile(ids.ap6, "/data", "sample.csv");
    // /data/sample.csv is a file, so /data/sample.csv/result.json can't be written.
    const sim = (await (await send("POST", "/api/v1/simulations", { workbench_id: ids.ap6, inputs: [{ name: "layout", version_id: version.id }], parameters: { mock_duration_s: 0.02 }, output_folder: "/data/sample.csv" })).json()) as { id: string };
    let state: { status: string; error?: { category: string; code: string } } = { status: "running" };
    for (let i = 0; i < 100 && state.status === "running"; i++) {
      await new Promise((ok) => setTimeout(ok, 10));
      state = (await (await get(`/api/v1/simulations/${sim.id}`)).json()) as typeof state;
    }
    expect(state).toMatchObject({ status: "failed", error: { category: "input_validation", code: "output_commit_failed" } });
    expect((await get("/healthz")).status).toBe(200);
  });

  it("ends a workbench stream once the reader is no longer a member, and filters jobs by type", async () => {
    const reader = store.addUser("Stream reader");
    store.addMember(ids.ap6, reader, "viewer");
    const stream = await fetch(`${apiBase}/api/v1/workbenches/${ids.ap6}/events`, { headers: { "x-mock-user": reader } });
    store.removeMember(ids.ap6, reader);
    store.events.publish(ids.ap6, "job_status_changed", { status: "running" });
    expect(await stream.text()).not.toContain("job_status_changed"); // the response ended without the event
    expect(await (await get(`/api/v1/workbenches/${ids.ap6}/jobs?type=python_execution`)).json()).toEqual([]);
    expect(((await (await get(`/api/v1/workbenches/${ids.ap6}/jobs?type=simulation`)).json()) as unknown[]).length).toBeGreaterThan(0);
  });

  it("submitSimulation's Idempotency-Key fingerprint includes the run it is linked to", async () => {
    const a = await runWithSimulation();
    const { version } = await findFile(ids.ap6, "/data", "sample.csv");
    const body = { workbench_id: ids.ap6, inputs: [{ name: "layout", version_id: version.id }], parameters: {} };
    const key = { "idempotency-key": `mock-sim-run-${Date.now()}` };
    expect((await send("POST", "/api/v1/simulations", body, { ...key, "x-mock-agent-run": a.run.id! })).status).toBe(202);
    expect((await send("POST", "/api/v1/simulations", body, key)).status).toBe(422);
    await send("POST", `/api/v1/agent-runs/${a.run.id}/cancel`, { cancel_simulations: true });
  });

  it("submitSimulation honours Idempotency-Key and roles", async () => {
    const { version } = await findFile(ids.ap6, "/data", "sample.csv");
    const body = { workbench_id: ids.ap6, inputs: [{ name: "layout", version_id: version.id }], parameters: { detail: "summary" } };
    const key = { "idempotency-key": `mock-sim-${Date.now()}` };
    const first = (await (await send("POST", "/api/v1/simulations", body, key)).json()) as { id: string };
    expect(((await (await send("POST", "/api/v1/simulations", body, key)).json()) as { id: string }).id).toBe(first.id);
    expect((await send("POST", "/api/v1/simulations", { ...body, parameters: { detail: "detailed" } }, key)).status).toBe(422);
    expect((await send("POST", "/api/v1/simulations", { ...body, workbench_id: ids.methods }, { "idempotency-key": `mock-sim-v-${Date.now()}` })).status).toBe(403);
    expect((await send("GET", `/api/v1/simulations/${first.id}/results`)).status).toBe(409);
  });
});

describe("Trash (HC-06)", () => {
  /** A store whose clock the test moves (its own, the only clock the mock compares with). */
  function clocked() {
    let now = Date.UTC(2026, 11, 1);
    const local = new Store({ now: () => now, trashRetentionDays: 30 });
    const ids = seed(local);
    return { local, ids, advance: (ms: number) => { now += ms; } };
  }
  const DAY = 24 * 3600 * 1000;

  it("lists a deleted file with its purge time, restores it with its ID and versions, and purges it after 30 days", () => {
    const { local, ids, advance } = clocked();
    const v1 = local.writeFile(ids.researcher, ids.ap6, "/trash/a.txt", Buffer.from("1"));
    local.writeFile(ids.researcher, ids.ap6, "/trash/a.txt", Buffer.from("2"));
    const history = local.listVersions(ids.researcher, v1.file_id!);
    local.deleteFile(ids.researcher, v1.file_id!);
    const [item] = local.listTrash(ids.researcher, ids.ap6).items!;
    expect(item).toMatchObject({ id: v1.file_id, kind: "file", original_path: "/trash/a.txt", restore_path: "/trash", latest_version: 2 });
    expect(Date.parse(item!.purge_at!) - Date.parse(item!.deleted_at!)).toBe(30 * DAY);
    expect(local.restoreDeletedFile(ids.researcher, v1.file_id!)).toMatchObject({ id: v1.file_id, path: "/trash/a.txt" });
    expect(local.listVersions(ids.researcher, v1.file_id!)).toEqual(history);

    local.deleteFile(ids.researcher, v1.file_id!);
    const root = local.writeFile(ids.researcher, ids.ap6, "/root-r.txt", Buffer.from("r"));
    local.deleteFile(ids.researcher, root.file_id!);
    advance(30 * DAY - 1); // just before: listed and restorable
    expect(local.listTrash(ids.researcher, ids.ap6).items!.map((i) => i.id)).toEqual([root.file_id, v1.file_id]);
    advance(1); // exactly 30 days: past its purge time
    // The first request after expiry is a restore (no listing first): never 200, even with the name free at the root.
    expect(() => local.restoreDeletedFile(ids.researcher, root.file_id!)).toThrow(NotFound);
    expect(() => local.restoreDeletedFile(ids.researcher, v1.file_id!)).toThrow(NotFound);
    expect(local.listTrash(ids.researcher, ids.ap6).items).toEqual([]);
    expect(local.purgeExpiredTrash()).toBe(2);
    expect(() => local.listVersions(ids.researcher, v1.file_id!)).toThrow(NotFound);
    expect(() => local.restoreDeletedFile(ids.researcher, root.file_id!)).toThrow(NotFound);
  });

  it("refuses less than 30 days, keeps each deadline from delete time, and waits for a running simulation", () => {
    expect(() => new Store({ trashRetentionDays: 29 })).toThrow(/≥ 30/);
    const { local, ids, advance } = clocked();
    // A running simulation pins its input: the entry is hidden and unrestorable after 30 days, but not purged.
    const input = local.writeFile(ids.researcher, ids.ap6, "/pin/in.csv", Buffer.from("x"));
    const sim = local.simulations.submit(ids.researcher, { workbench_id: ids.ap6, inputs: [{ name: "layout", version_id: input.id! }], parameters: {} });
    local.deleteFile(ids.researcher, input.file_id!);
    // A folder entry with an entry inside it deleted later (so due later).
    const inner = local.writeFile(ids.researcher, ids.ap6, "/outer/inner.txt", Buffer.from("i"));
    const outer = local.getFile(ids.researcher, inner.file_id!).folder_id!;
    local.deleteFolder(ids.researcher, outer);
    const item = local.listTrash(ids.researcher, ids.ap6).items!.find((i) => i.id === outer)!;
    advance(30 * DAY);
    expect(local.purgeExpiredTrash()).toBe(1); // the folder; the pinned input waits
    expect(() => local.restoreDeletedFile(ids.researcher, input.file_id!)).toThrow(NotFound);
    expect(local.listTrash(ids.researcher, ids.ap6).items).toEqual([]);
    local.simulations.cancel(ids.researcher, sim.id!);
    expect(local.purgeExpiredTrash()).toBe(1);
    expect(item.purge_at).toBe(new Date(Date.UTC(2026, 11, 1) + 30 * DAY).toISOString());

  });

  it("refuses new children in a folder in the Trash, and never purges anything live under an entry", () => {
    const { local, ids, advance } = clocked();
    const f = local.writeFile(ids.researcher, ids.ap6, "/dd/x.txt", Buffer.from("x"));
    const d = local.getFile(ids.researcher, f.file_id!).folder_id!;
    const live = local.writeFile(ids.researcher, ids.ap6, "/keep.txt", Buffer.from("k"));
    local.deleteFolder(ids.researcher, d);
    // D is deleted: no folder C can be created in it, and nothing moves into it (404, as on the API).
    expect(() => local.createFolder(ids.researcher, ids.ap6, d, "C")).toThrow(NotFound);
    expect(() => local.updateFile(ids.researcher, live.file_id!, { folder_id: d })).toThrow(NotFound);
    expect(local.getFile(ids.researcher, live.file_id!).path).toBe("/keep.txt");
    // Even if something live did end up under it, the purge leaves the whole entry alone.
    const internals = local as unknown as { files: Map<string, { folder_id: string }> };
    internals.files.get(live.file_id!)!.folder_id = d;
    advance(30 * DAY);
    const error = console.error;
    console.error = () => {};
    try {
      expect(local.purgeExpiredTrash()).toBe(0);
    } finally {
      console.error = error;
    }
    expect(local.listVersions(ids.researcher, live.file_id!)).toHaveLength(1);
  });

  it("shows a purged simulation input by name only and leaves a purged output out of the results", async () => {
    const { local, ids, advance } = clocked();
    const input = local.writeFile(ids.researcher, ids.ap6, "/sim-in/layout.csv", Buffer.from("x,y\n"));
    const sim = local.simulations.submit(ids.researcher, { workbench_id: ids.ap6, inputs: [{ name: "layout", version_id: input.id! }], parameters: { mock_duration_s: 0 }, output_folder: "/sim-out" });
    await new Promise((r) => setTimeout(r, 20));
    expect(local.simulations.get(ids.researcher, sim.id!)).toMatchObject({ status: "succeeded", inputs: [{ name: "layout", version_id: input.id }] });
    const [out] = local.simulations.results(ids.researcher, sim.id!).outputs;
    local.deleteFile(ids.researcher, input.file_id!);
    local.deleteFile(ids.researcher, out!.file_id!);
    advance(30 * DAY);
    expect(local.purgeExpiredTrash()).toBe(2);
    expect(local.simulations.get(ids.researcher, sim.id!).inputs).toEqual([{ name: "layout", version_id: null, sha256: null }]);
    expect(local.simulations.results(ids.researcher, sim.id!).outputs).toEqual([]);
  });

  it("suggests a valid name even for a 255-character name with a long extension", () => {
    const { local, ids } = clocked();
    const long = `a.${"x".repeat(253)}`;
    const old = local.writeFile(ids.researcher, ids.ap6, `/${long}`, Buffer.from("1"));
    local.deleteFile(ids.researcher, old.file_id!);
    local.writeFile(ids.researcher, ids.ap6, `/${long}`, Buffer.from("2"));
    try {
      local.restoreDeletedFile(ids.researcher, old.file_id!);
      expect.unreachable();
    } catch (e) {
      const suggested = (e as { details: { suggested_name: string } }).details.suggested_name;
      expect(suggested.length).toBeLessThanOrEqual(255);
      expect(suggested).toMatch(/ \(2\)$/);
      expect(local.restoreDeletedFile(ids.researcher, old.file_id!, suggested)).toMatchObject({ id: old.file_id, name: suggested });
    }
  });

  it("restores a folder with its contents; collisions suggest a free name; viewers can't restore", () => {
    const { local, ids, advance } = clocked();
    const a = local.writeFile(ids.researcher, ids.ap6, "/tf/a.txt", Buffer.from("a"));
    const early = local.writeFile(ids.researcher, ids.ap6, "/tf/early.txt", Buffer.from("e"));
    const folder = local.getFile(ids.researcher, a.file_id!).folder_id!;
    local.deleteFile(ids.researcher, early.file_id!);
    advance(1000);
    local.deleteFolder(ids.researcher, folder);
    expect(local.listTrash(ids.researcher, ids.ap6).items!.map((i) => [i.kind, i.file_count, i.restore_path])).toEqual([["folder", 1, "/"], ["file", null, "/"]]);
    local.createFolder(ids.researcher, ids.ap6, undefined, "tf");
    try {
      local.restoreDeletedFolder(ids.researcher, folder);
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ code: "conflict", details: { suggested_name: "tf (2)", destination_path: "/" } });
    }
    expect(local.restoreDeletedFolder(ids.researcher, folder, "tf (2)")).toMatchObject({ id: folder, path: "/tf (2)" });
    expect(local.listTrash(ids.researcher, ids.ap6).items).toMatchObject([{ id: early.file_id, restore_path: "/tf (2)" }]);
    expect(() => local.listTrash(ids.outsider, ids.ap6)).toThrow(NotFound);
    expect(() => local.restoreDeletedFile(ids.outsider, early.file_id!)).toThrow(NotFound);
    // A viewer lists the Trash but can't restore.
    const m = local.writeFile(ids.outsider, ids.methods, "/v.txt", Buffer.from("v"));
    local.deleteFile(ids.outsider, m.file_id!);
    expect(local.listTrash(ids.researcher, ids.methods).items!.map((i) => i.id)).toEqual([m.file_id]);
    expect(() => local.restoreDeletedFile(ids.researcher, m.file_id!)).toThrow(Forbidden);
  });

  it("serves listTrash and the restore routes over HTTP", async () => {
    const w = await (await fetch(`${apiBase}/api/v1/workbenches`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Trash routes" }) })).json() as Workbench;
    const form = new FormData();
    form.set("path", "/r.txt");
    form.set("file", new Blob(["r"]), "r.txt");
    const v = await (await fetch(`${apiBase}/api/v1/workbenches/${w.id}/files`, { method: "POST", body: form })).json() as FileVersion;
    expect((await fetch(`${apiBase}/api/v1/files/${v.file_id}`, { method: "DELETE" })).status).toBe(204);
    const listing = await (await get(`/api/v1/workbenches/${w.id}/trash?limit=10`)).json();
    expect(listing).toMatchObject({ retention_days: 30, next_cursor: null, items: [{ id: v.file_id, name: "r.txt" }] });
    expect((await get(`/api/v1/workbenches/${w.id}/trash?limit=x`)).status).toBe(422);
    const bad = await fetch(`${apiBase}/api/v1/files/${v.file_id}/restore`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ other: 1 }) });
    expect(bad.status).toBe(422);
    // An explicit null (or any non-object) is not a TrashRestoreInput; nothing is restored.
    for (const body of ["null", "\"r.txt\"", "[]"]) {
      expect((await fetch(`${apiBase}/api/v1/files/${v.file_id}/restore`, { method: "POST", headers: { "content-type": "application/json" }, body })).status).toBe(422);
    }
    const cursor = Buffer.from(`2026-02-30|${v.file_id}`, "utf8").toString("base64url");
    expect((await get(`/api/v1/workbenches/${w.id}/trash?cursor=${cursor}`)).status).toBe(422);
    // No body at all is fine.
    const ok = await fetch(`${apiBase}/api/v1/files/${v.file_id}/restore`, { method: "POST" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ id: v.file_id, path: "/r.txt" });
  });
});
