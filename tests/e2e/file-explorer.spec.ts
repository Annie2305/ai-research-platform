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

/** Opens the Actions menu for the selected item and picks an action. */
async function runAction(page: Page, action: string) {
  await page.getByRole("button", { name: /^Actions for / }).click();
  await page.getByRole("menuitem", { name: action }).click();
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
  await expect(item(page, "protocols")).toBeVisible();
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

    await runAction(page, "Move…");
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
    await runAction(page, "Move…");
    const panel = page.getByRole("region", { name: "Move item" });
    await expect(panel.getByRole("button", { name: "Move here" })).toBeDisabled();
    await expect(panel).toContainText("A folder can't be moved into itself or one of its subfolders.");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  });

  test("a viewer can't move: no Move button and nothing is draggable", async ({ page }) => {
    await openWorkbench(page, "Shared Methods");
    await item(page, "protocols").click();
    await expect(page.getByRole("button", { name: "Actions for protocols" })).toBeDisabled();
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

/** Uploads `contents` to `path` in CoWoS-AP6 through the API and reloads, returning the workbench ID. */
async function seedFile(page: Page, path: string, contents: string) {
  await openWorkbench(page, "CoWoS-AP6");
  const workbenchId = new URL(page.url()).pathname.split("/").pop()!;
  const name = path.split("/").pop()!;
  const res = await page.request.post(`/api/v1/workbenches/${workbenchId}/files`, {
    multipart: { path, file: { name, mimeType: "text/plain", buffer: Buffer.from(contents) } },
  });
  expect(res.status()).toBe(201);
  await page.reload();
  await expect(tree(page)).toBeVisible();
  return workbenchId;
}

test.describe("managing files (ticket 02)", () => {
  test("renames a file and a folder; F2 opens rename on the focused item", async ({ page }) => {
    const dir = unique("ren");
    await seedFile(page, `/${dir}/before.txt`, "x");
    await item(page, dir).click();
    await item(page, "before.txt").click();

    await runAction(page, "Rename…");
    const dialog = page.getByRole("dialog", { name: "Rename file" });
    await expect(dialog.getByLabel("File name", { exact: true })).toHaveValue("before.txt");
    await dialog.getByLabel("File name", { exact: true }).fill("after.txt");
    await dialog.getByRole("button", { name: "Rename" }).click();
    await expect(item(page, "after.txt")).toBeVisible();
    await expect(item(page, "after.txt")).toContainText(/v1$/);
    await expect(item(page, "before.txt")).toHaveCount(0);

    await item(page, dir).focus();
    await page.keyboard.press("F2");
    const folderDialog = page.getByRole("dialog", { name: "Rename folder" });
    await folderDialog.getByLabel("Folder name", { exact: true }).fill(`${dir}-renamed`);
    await folderDialog.getByRole("button", { name: "Rename" }).click();
    await expect(item(page, `${dir}-renamed`)).toBeVisible();
    await expect(item(page, `${dir}-renamed`).getByRole("treeitem", { name: "after.txt", exact: true })).toBeVisible();
  });

  test("rejects a rename that clashes with a sibling", async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    await item(page, "notes").click();
    await runAction(page, "Rename…");
    await page.getByLabel("Folder name", { exact: true }).fill("data");
    await page.getByRole("button", { name: "Rename" }).click();
    await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("An item named “data” already exists in /. Choose another name.");
  });

  test("makes a copy next to the original with version 1", async ({ page }) => {
    const dir = unique("cp");
    await seedFile(page, `/${dir}/data.csv`, "a\n1\n");
    await item(page, dir).click();
    await item(page, "data.csv").click();
    await runAction(page, "Make a copy…");
    await expect(page.getByLabel("File name", { exact: true })).toHaveValue("data copy.csv");
    await page.getByRole("button", { name: "Make copy" }).click();
    await expect(item(page, "data copy.csv")).toContainText(/v1$/);
    await expect(item(page, "data.csv")).toBeVisible();
  });

  test("deletes a file and a folder after confirmation; Delete key opens the confirmation", async ({ page }) => {
    const dir = unique("del");
    await seedFile(page, `/${dir}/gone.txt`, "x");
    await item(page, dir).click();
    await item(page, "gone.txt").click();
    await runAction(page, "Delete…");
    const confirm = page.getByRole("dialog", { name: "Delete file?" });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(item(page, "gone.txt")).toBeVisible();

    await runAction(page, "Delete…");
    await confirm.getByRole("button", { name: "Delete file" }).click();
    await expect(item(page, "gone.txt")).toHaveCount(0);
    await expect(item(page, dir)).toContainText("Empty folder");

    await item(page, dir).focus();
    await page.keyboard.press("Delete");
    await page.getByRole("dialog", { name: "Delete folder?" }).getByRole("button", { name: "Delete folder" }).click();
    await expect(item(page, dir)).toHaveCount(0);
  });

  test("shows version history with size, time and source, and restores an old version as a new one", async ({ page }) => {
    const dir = unique("hist");
    const workbenchId = await seedFile(page, `/${dir}/notes.txt`, "first");
    await page.request.post(`/api/v1/workbenches/${workbenchId}/files`, {
      multipart: { path: `/${dir}/notes.txt`, file: { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("second!") } },
    });
    await page.reload();
    await item(page, dir).click();
    await expect(item(page, "notes.txt")).toContainText(/v2$/);
    await item(page, "notes.txt").click();
    await runAction(page, "Version history");

    const history = page.getByRole("dialog", { name: "Version history" });
    const rows = history.getByTestId("version-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("v2");
    await expect(rows.nth(0)).toContainText("7 B");
    await expect(rows.nth(1)).toContainText("5 B");
    await expect(rows.nth(1)).toContainText("Uploaded or edited");

    await history.getByRole("button", { name: "Restore v1" }).click();
    await expect(history.getByRole("status")).toHaveText("Restored v1 as v3.");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Restored from v1");
    await page.keyboard.press("Escape");
    await expect(item(page, "notes.txt")).toContainText(/v3$/);
  });

  test("lists shared resources in a separate read-only section", async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    const shared = page.getByRole("tree", { name: "Shared with this workbench" });
    await expect(shared.getByRole("treeitem", { name: "material-properties.csv", exact: true })).toBeVisible();
    await shared.getByRole("treeitem", { name: "standards", exact: true }).click();
    await expect(shared.getByRole("treeitem", { name: "jedec-notes.txt", exact: true })).toBeVisible();
    await expect(shared.locator("[draggable=true]")).toHaveCount(0);

    await shared.getByRole("treeitem", { name: "material-properties.csv", exact: true }).click();
    await expect(page.getByTestId("explorer-target")).toHaveText("Shared: material-properties.csv (read-only)");
    await page.getByRole("button", { name: "Actions for material-properties.csv" }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Version history"]);
    await page.getByRole("menuitem", { name: "Version history" }).click();
    await expect(page.getByRole("dialog", { name: "Version history" }).getByRole("button", { name: /^Restore/ })).toHaveCount(0);
  });

  test("a viewer gets version history only: no rename, move, copy, delete or restore", async ({ page }) => {
    await openWorkbench(page, "Shared Methods");
    await item(page, "protocols").click();
    await item(page, "reflow-profile.md").click();
    await page.getByRole("button", { name: "Actions for reflow-profile.md" }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Version history"]);
    await page.keyboard.press("Escape");
    await item(page, "reflow-profile.md").focus();
    await page.keyboard.press("F2");
    await page.keyboard.press("Delete");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});
