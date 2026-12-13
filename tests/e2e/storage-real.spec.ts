import { expect, test } from "@playwright/test";
import { createPool } from "../../apps/api/src/db/pool";
import { apiUpload, clearPreferencesEachTest, item, openFile, openWorkbench, runAction, seedFile, unique, workbenchIdOf } from "./helpers";

clearPreferencesEachTest();

test("real Explorer uploads, renames, moves, copies, downloads and deletes files", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const dir = unique("storage");
  const wb = workbenchIdOf(page);
  const folder = await page.request.post("/api/v1/folders", { data: { workbench_id: wb, name: dir } });
  expect(folder.status()).toBe(201);
  const destination = unique("destination");
  expect((await page.request.post("/api/v1/folders", { data: { workbench_id: wb, name: destination } })).status()).toBe(201);
  await page.reload();
  await item(page, dir).click();
  const filename = `${unique("uploaded")}.txt`;
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload file", exact: true }).click();
  await (await picker).setFiles({ name: filename, mimeType: "text/html", buffer: Buffer.from("uploaded bytes\r\n研究") });
  await expect(item(page, filename)).toContainText("v1");
  await item(page, filename).click();
  await runAction(page, "Rename");
  const renamed = `${unique("renamed")}.txt`;
  await page.getByLabel("File name", { exact: true }).fill(renamed);
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(item(page, renamed)).toContainText("v1");
  await item(page, renamed).click();
  await runAction(page, "Make a copy");
  await page.getByRole("button", { name: "Make copy", exact: true }).click();
  const copy = renamed.replace(".txt", " copy.txt");
  await expect(item(page, copy)).toContainText("v1");
  await openFile(page, `/${dir}/${copy}`);
  const download = page.waitForEvent("download");
  await page.getByTestId("panel-viewer").getByRole("link", { name: /^Download / }).click();
  expect((await download).suggestedFilename()).toBe(copy);
  const listing = await page.request.get(`/api/v1/workbenches/${wb}/files?folder_id=${(await folder.json()).id}`);
  const file = (await listing.json()).files.find((f: { name: string }) => f.name === copy);
  const bytes = await page.request.get(`/api/v1/files/${file.id}/content`);
  expect(await bytes.text()).toBe("uploaded bytes\r\n研究");
  await item(page, renamed).click();
  await runAction(page, "Move");
  await item(page, destination).click();
  await page.getByRole("button", { name: "Move here", exact: true }).click();
  await expect(item(page, destination).getByRole("treeitem", { name: renamed, exact: true })).toBeVisible();
  await item(page, renamed).click();
  await runAction(page, "Delete");
  await page.getByRole("dialog").getByRole("button", { name: "Delete file", exact: true }).click();
  await expect(item(page, renamed)).toHaveCount(0);
});

test("real Viewer edits CSV, rejects a stale save, and restores immutable history", async ({ page }) => {
  const dir = unique("csv-real");
  await seedFile(page, `/${dir}/data.csv`, '\uFEFFname,value\r\n"quoted ""name""",1\r\n');
  await openFile(page, `/${dir}/data.csv`);
  const panel = page.getByTestId("panel-viewer");
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.getByRole("textbox", { name: "Row 1, value" }).fill("2");
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(item(page, "data.csv")).toContainText("v2");
  const v3 = await apiUpload(page, `/${dir}/data.csv`, "name,value\nconcurrent,3\n");
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.getByRole("textbox", { name: "Row 1, value" }).fill("4");
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText(/newer version/);
  await panel.getByRole("button", { name: "Reload latest", exact: true }).click();
  await expect(panel.getByRole("cell", { name: "concurrent", exact: true })).toBeVisible();
  const versions = await page.request.get(`/api/v1/files/${v3.file_id}/versions`);
  const history = await versions.json();
  const saved = await page.request.get(`/api/v1/files/${v3.file_id}/versions/${history.find((v: { version: number }) => v.version === 2).id}/content`);
  expect(await saved.text()).toBe('\uFEFFname,value\r\n"quoted ""name""",2\r\n');
  await panel.getByRole("button", { name: /^Version: v3/ }).click();
  await page.getByTestId("version-option").last().click();
  await panel.getByRole("button", { name: /Restore/ }).click();
  await expect(item(page, "data.csv")).toContainText("v4");
});

test("real viewer membership permits reads and rejects edits", async ({ page }) => {
  const dir = unique("viewer-real");
  await openWorkbench(page, "CoWoS-AP6");
  // The synthetic outsider owns Shared Methods and can seed a file for the researcher's viewer role.
  const list = await page.request.get("/api/v1/workbenches", { headers: { "x-dev-user": "outsider" } });
  const methods = (await list.json()).items.find((w: { name: string }) => w.name === "Shared Methods");
  const upload = await page.request.post(`/api/v1/workbenches/${methods.id}/files`, { headers: { "x-dev-user": "outsider" }, multipart: { path: `/${dir}.txt`, file: { name: "file.txt", mimeType: "text/plain", buffer: Buffer.from("read only") } } });
  expect(upload.status()).toBe(201);
  const v = await upload.json();
  await openWorkbench(page, "Shared Methods");
  await openFile(page, `/${dir}.txt`);
  await expect(page.getByTestId("text-preview")).toHaveText("read only");
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  expect((await page.request.put(`/api/v1/files/${v.file_id}/content`, { headers: { "content-type": "application/octet-stream", "if-match": "1" }, data: "forbidden" })).status()).toBe(403);
});

test("files stay readable, previewable and downloadable after the job-worker packs or places them standalone (Phase 3 exit)", async ({ page }) => {
  // The real-backend config runs the job-worker with a 4 KiB object minimum (playwright.real-backend.config.ts).
  const pool = createPool(process.env.E2E_DATABASE_URL!);
  try {
    // Its own workbench, so other tests' staged files never change what packs together.
    await openWorkbench(page, "CoWoS-AP6");
    const created = await page.request.post("/api/v1/workbenches", { data: { name: unique("Packing exit") } });
    expect(created.status()).toBe(201);
    await page.goto(`/w/${(await created.json()).id}`);
    await expect(page.getByRole("button", { name: /^Workbench: Packing exit/ })).toBeVisible();
    const dir = unique("packed");
    const rows = (n: number, seed: string) => ["sample,value", ...Array.from({ length: n }, (_, i) => `${seed}-${String(i).padStart(4, "0")},${(i * 37) % 100}`)].join("\n");
    // Sizes chosen so the whole backlog packs exactly: [report + 3 parts] and [4 parts], each ≥ 4 KiB.
    const html = "<h1>Packed report (synthetic)</h1><script>parent.postMessage('ARP_XSS_EXECUTED','*')</script>";
    const report = await apiUpload(page, `/${dir}/report.html`, html);
    const small = [] as { file_id: string; id: string; name: string; text: string }[];
    for (let i = 0; i < 8; i++) {
      const text = rows(120, `S${i}`);
      small.push({ ...(await apiUpload(page, `/${dir}/part-${i}.csv`, text)), name: `part-${i}.csv`, text });
    }
    const bigText = rows(600, "L"); // > 4 KiB: uploaded and verified as a standalone object before commit
    const big = await apiUpload(page, `/${dir}/large.csv`, bigText);

    const stateOf = async (id: string) => (await pool.query("SELECT storage_state FROM file_versions WHERE id=$1", [id])).rows[0].storage_state;
    expect(await stateOf(big.id)).toBe("standalone");
    await expect.poll(async () => Promise.all([...small.map(f => stateOf(f.id)), stateOf(report.id)]), { timeout: 30_000 })
      .toEqual(Array(9).fill("packed"));

    await page.reload();
    // A packed CSV opens in the viewer (ranged read, verified).
    await openFile(page, `/${dir}/part-2.csv`);
    await expect(page.getByTestId("panel-viewer").getByRole("cell", { name: "S2-0000", exact: true })).toBeVisible();
    // A packed HTML file still previews only from the content origin, statically.
    await openFile(page, `/${dir}/report.html`);
    await expect(page.frameLocator('[data-testid="isolated-preview"]').getByRole("heading", { name: "Packed report (synthetic)" })).toBeVisible();
    // Downloads return the original bytes whatever the placement.
    for (const f of [...small, { ...big, text: bigText }]) {
      expect(await (await page.request.get(`/api/v1/files/${f.file_id}/versions/${f.id}/content`)).text()).toBe(f.text);
    }
    expect(await page.title()).not.toContain("ARP_XSS_EXECUTED");
  } finally {
    await pool.end();
  }
});

test("the web proxy routes file-version and agent-run lineage to the real API (audit #9)", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const v = await apiUpload(page, `/${unique("lineage")}.txt`, "synthetic lineage check");
  const file = await page.request.get(`/api/v1/lineage/files/${v.id}?depth=1`);
  expect(file.status()).toBe(200);
  expect(await file.json()).toMatchObject({ root: expect.any(String), nodes: expect.any(Array), edges: expect.any(Array) });

  const session = await page.request.post("/api/v1/sessions", { data: { workbench_id: workbenchIdOf(page) } });
  expect(session.status()).toBe(201);
  const run = await page.request.post(`/api/v1/sessions/${(await session.json()).id}/messages`, { data: { text: "Synthetic lineage probe" } });
  expect(run.status()).toBe(202);
  const graph = await page.request.get(`/api/v1/lineage/agent-runs/${(await run.json()).id}?depth=1`);
  expect(graph.status()).toBe(200);
  expect(await graph.json()).toMatchObject({ root: expect.any(String), nodes: expect.any(Array), edges: expect.any(Array) });
});

// Ticket 6-10: the API refuses this upload at its path field, long before the 8 MiB body has arrived. It drains the
// rest while answering, so the browser sees the API's 422 through the web proxy, not a 502 or a reset.
test("an upload the real API refuses early shows the API's reason, not a proxy error", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const dir = unique("refused");
  const folder = await page.request.post("/api/v1/folders", { data: { workbench_id: workbenchIdOf(page), name: dir } });
  expect(folder.status()).toBe(201);
  await page.reload();
  await item(page, dir).click();
  const name = `${"n".repeat(252)}.bin`; // 256 characters: the API allows 255
  const answered = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/files"));
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload file", exact: true }).click();
  await (await picker).setFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.alloc(8 * 1024 * 1024, 0x61) });
  expect((await answered).status()).toBe(422);
  await expect(page.getByRole("list", { name: "Upload results", exact: true }).getByRole("listitem"))
    .toHaveText(`${name}: Failed: The server rejected the upload: Name must be 1–255 characters, without slash, backslash, NUL, . or ..`);
  await expect(page.getByRole("button", { name: /^Retry \d* ?failed uploads?$/ })).toHaveCount(0);
});
