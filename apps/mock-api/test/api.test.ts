import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FolderListing, Workbench, WorkbenchPage } from "@arp/shared-types";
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
