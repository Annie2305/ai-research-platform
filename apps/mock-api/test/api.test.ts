import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiError, FileVersion, Folder, FolderListing, Workbench, WorkbenchPage } from "@arp/shared-types";
import { createApiServer, createContentServer } from "../src/http.ts";
import { seed, type SeedIds } from "../src/seed.ts";
import { Store } from "../src/store.ts";

let api: Server;
let content: Server;
let apiBase: string;
let contentBase: string;
let ids: SeedIds;
const APP_ORIGIN = "http://localhost:3000";

beforeAll(async () => {
  const store = new Store();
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
    expect(root.folders).toEqual([]);

    const up = await upload(ids.methods, "/notes.txt", "x");
    expect(up.status).toBe(403);
    expect(await errorCode(up)).toBe("forbidden");

    const mk = await createFolder({ workbench_id: ids.methods, name: "mine" });
    expect(mk.status).toBe(403);
    expect(await errorCode(mk)).toBe("forbidden");
    expect((await listing(ids.methods)).folders).toEqual([]);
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

    const methodsRoot = (await (await get(`/api/v1/workbenches/${ids.methods}/files`, ids.outsider)).json()) as FolderListing;
    expect(methodsRoot.folders).toEqual([]);
    const outsiderFile = await (async () => {
      const form = new FormData();
      form.set("path", "/shared/doc.txt");
      form.set("file", new Blob(["x"]), "doc.txt");
      return (await (
        await fetch(apiBase + `/api/v1/workbenches/${ids.methods}/files`, { method: "POST", body: form, headers: { "x-mock-user": ids.outsider } })
      ).json()) as FileVersion;
    })();
    const root = (await (await get(`/api/v1/workbenches/${ids.methods}/files`)).json()) as FolderListing;
    const forbidden = await json("PATCH", `/api/v1/files/${outsiderFile.file_id}`, { folder_id: root.folders![0]!.parent_id });
    expect(forbidden.status).toBe(403);
  });
});
