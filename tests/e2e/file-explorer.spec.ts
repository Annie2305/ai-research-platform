import { expect, test, type Page } from "@playwright/test";

/**
 * Phase 1 slice 3, ticket 01: File Explorer browse, upload and create folder (PR-5.1, PR-5.2, PR-5.6),
 * plus the viewer role case. The mock store is shared across tests, so every write uses a unique name.
 */

const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const tree = (page: Page) => page.getByRole("tree", { name: "Workbench files" });
const item = (page: Page, name: string) => tree(page).getByRole("treeitem", { name, exact: true });

async function openWorkbench(page: Page, name: string) {
  await page.goto("/");
  await page.waitForURL(/\/w\/[0-9a-f-]+$/);
  const switcher = page.getByRole("button", { name: /^Workbench: / });
  await expect(switcher).toBeVisible();
  if ((await switcher.getAttribute("aria-label")) !== `Workbench: ${name}`) {
    await switcher.click();
    await page.getByRole("menuitem").filter({ hasText: new RegExp(`^${name}`) }).click();
    await expect(page.getByRole("button", { name: `Workbench: ${name}` })).toBeVisible();
  }
}

async function uploadInto(page: Page, folder: string, fileName: string, contents: string) {
  await item(page, folder).click();
  await expect(page.getByTestId("explorer-target")).toHaveText(`Into: /${folder}`);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload file", exact: true }).click();
  await (await chooser).setFiles({ name: fileName, mimeType: "text/plain", buffer: Buffer.from(contents) });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("arp:e2e-cleared")) {
      localStorage.clear();
      sessionStorage.setItem("arp:e2e-cleared", "1");
    }
  });
});

test("shows the workbench's root folders, and expands a folder to show its files with versions", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  for (const name of ["data", "figures", "notes", "reports"]) {
    await expect(item(page, name)).toHaveAttribute("aria-expanded", "false");
  }
  await expect(item(page, "chart.png")).toHaveCount(0);

  await item(page, "figures").click();
  await expect(item(page, "figures")).toHaveAttribute("aria-expanded", "true");
  await expect(item(page, "chart.png")).toBeVisible();
  await expect(item(page, "chart.png")).toContainText(/v1$/);
  await expect(item(page, "hostile.svg")).toBeVisible();

  await item(page, "figures").press("Enter");
  await expect(item(page, "chart.png")).toHaveCount(0);
});

test("uploads a file into a folder without a page reload; re-uploading shows the next version", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));
  const name = `${unique("upload")}.csv`;

  await uploadInto(page, "data", name, "a,b\n1,2\n");
  await expect(page.getByRole("status").filter({ hasText: /^Uploaded / })).toHaveText(`Uploaded ${name} (v1) to /data.`);
  await expect(item(page, name)).toBeVisible();
  await expect(item(page, name)).toContainText(/v1$/);
  await expect(item(page, "sample.csv")).toBeVisible(); // siblings still listed

  await uploadInto(page, "data", name, "a,b\n3,4\n");
  await expect(item(page, name)).toContainText(/v2$/);
  await expect(item(page, name)).toHaveCount(1);

  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
});

test("creates a folder in the selected folder and rejects invalid or duplicate names inline", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await item(page, "notes").click();
  const name = unique("batch");

  await page.getByRole("button", { name: "New folder", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New folder" });
  const input = dialog.getByLabel("Folder name", { exact: true });

  await input.fill("   ");
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Enter a folder name.");

  await input.fill("a/b");
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Folder names can't contain / or \\.");

  await input.fill("readme.md");
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("An item named “readme.md” already exists in /notes. Choose another name.");

  await input.fill(name);
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(item(page, name)).toBeVisible();
  await expect(item(page, name)).toHaveAttribute("aria-level", "2");

  // Same name again: the tree already shows it, so the duplicate is caught inline.
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await dialog.getByLabel("Folder name", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(`An item named “${name}” already exists in /notes. Choose another name.`);
});

test("creates a root folder when no folder is selected", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await expect(page.getByTestId("explorer-target")).toHaveText("Into: /");
  const name = unique("root-folder");
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByLabel("Folder name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create folder" }).click();
  await expect(item(page, name)).toHaveAttribute("aria-level", "1");
});

test("a viewer sees the tree but no upload or create-folder controls; the API rejects their writes", async ({ page }) => {
  await openWorkbench(page, "Shared Methods");
  await expect(page.getByTestId("current-role")).toHaveText("viewer");
  await expect(tree(page)).toContainText("This workbench has no files yet.");
  await expect(page.getByRole("button", { name: "Upload file", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New folder", exact: true })).toHaveCount(0);

  const workbenchId = new URL(page.url()).pathname.split("/").pop()!;
  const mk = await page.request.post("/api/v1/folders", { data: { workbench_id: workbenchId, name: "mine" } });
  expect(mk.status()).toBe(403);
  expect((await mk.json()).code).toBe("forbidden");
  const up = await page.request.post(`/api/v1/workbenches/${workbenchId}/files`, {
    multipart: { path: "/mine.txt", file: { name: "mine.txt", mimeType: "text/plain", buffer: Buffer.from("x") } },
  });
  expect(up.status()).toBe(403);
  expect((await up.json()).code).toBe("forbidden");
});

/** Sets up a source folder with one file and an empty destination folder through the API, then reloads. */
async function seedMoveCase(page: Page) {
  await openWorkbench(page, "CoWoS-AP6");
  const workbenchId = new URL(page.url()).pathname.split("/").pop()!;
  const src = unique("src");
  const dst = unique("dst");
  const file = `${unique("moved")}.txt`;
  const up = await page.request.post(`/api/v1/workbenches/${workbenchId}/files`, {
    multipart: { path: `/${src}/${file}`, file: { name: file, mimeType: "text/plain", buffer: Buffer.from("x") } },
  });
  expect(up.status()).toBe(201);
  expect((await page.request.post("/api/v1/folders", { data: { workbench_id: workbenchId, name: dst } })).status()).toBe(201);
  await page.reload();
  await expect(item(page, src)).toBeVisible();
  return { src, dst, file };
}

test.describe("moving items (ticket 02, PR-5.3)", () => {
  test("drags a file onto another folder", async ({ page }) => {
    const { src, dst, file } = await seedMoveCase(page);
    await item(page, src).click();
    await item(page, file).dragTo(item(page, dst).locator("> div"));
    await expect(page.getByRole("status").filter({ hasText: /^Moved / })).toHaveText(`Moved ${file} to /${dst}.`);
    await expect(item(page, dst)).toHaveAttribute("aria-expanded", "true");
    await expect(item(page, dst).getByRole("treeitem", { name: file, exact: true })).toBeVisible();
    await expect(item(page, src).getByRole("treeitem", { name: file, exact: true })).toHaveCount(0);
    await expect(item(page, src)).toContainText("Empty folder");
  });

  test("drags a folder to the top level by dropping it on empty tree space", async ({ page }) => {
    const { src, dst } = await seedMoveCase(page);
    await item(page, src).dragTo(item(page, dst).locator("> div"));
    await expect(item(page, src)).toHaveAttribute("aria-level", "2");
    const rootDrop = page.getByTestId("explorer-root-drop");
    const box = (await rootDrop.boundingBox())!;
    await item(page, src).dragTo(rootDrop, { targetPosition: { x: 20, y: box.height - 8 } });
    await expect(page.getByRole("status").filter({ hasText: /^Moved / })).toHaveText(`Moved ${src} to /.`);
    await expect(item(page, src)).toHaveAttribute("aria-level", "1");
  });

  test("moves a file with the keyboard and the Move button (no dragging)", async ({ page }) => {
    const { src, dst, file } = await seedMoveCase(page);
    await item(page, src).focus();
    await page.keyboard.press("Enter");
    await item(page, file).focus();
    await page.keyboard.press("Enter");
    await expect(item(page, file)).toHaveAttribute("aria-selected", "true");

    await page.getByRole("button", { name: "Move", exact: true }).click();
    const panel = page.getByRole("region", { name: "Move item" });
    await expect(panel).toContainText(`Moving ${file}.`);
    await expect(panel.getByRole("button", { name: "Move here" })).toBeDisabled();
    await expect(panel).toContainText(`${file} is already in /${src}.`);

    await item(page, dst).focus();
    await page.keyboard.press("Enter");
    await panel.getByRole("button", { name: "Move here" }).click();
    await expect(panel).toHaveCount(0);
    await expect(item(page, dst).getByRole("treeitem", { name: file, exact: true })).toBeVisible();
  });

  test("won't move a folder into itself, and Escape cancels a move", async ({ page }) => {
    const { src } = await seedMoveCase(page);
    await item(page, src).click();
    await page.getByRole("button", { name: "Move", exact: true }).click();
    const panel = page.getByRole("region", { name: "Move item" });
    await expect(panel.getByRole("button", { name: "Move here" })).toBeDisabled();
    await expect(panel).toContainText("A folder can't be moved into itself or one of its subfolders.");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  });

  test("a viewer can't move: no Move button and nothing is draggable", async ({ page }) => {
    await openWorkbench(page, "Shared Methods");
    await expect(page.getByRole("button", { name: "Move", exact: true })).toHaveCount(0);
    await expect(tree(page).locator("[draggable=true]")).toHaveCount(0);
  });
});

test.describe("chat threads area", () => {
  test("sits under the file tree in the left column, shows its empty state, and collapses to its header", async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    const threads = page.getByRole("region", { name: "Chat threads" });
    await expect(threads).toContainText("No chat threads yet");
    const treeBox = (await tree(page).boundingBox())!;
    const threadsBox = (await threads.boundingBox())!;
    expect(threadsBox.y).toBeGreaterThan(treeBox.y);
    expect(Math.abs(threadsBox.x - treeBox.x)).toBeLessThan(20);

    await page.getByRole("button", { name: "Collapse Chat threads" }).click();
    await expect(threads).not.toContainText("No chat threads yet");
    await expect.poll(async () => (await threads.boundingBox())!.height).toBeLessThan(40);
    await page.getByRole("button", { name: "Expand Chat threads" }).click();
    await expect(threads).toContainText("No chat threads yet");
  });
});
