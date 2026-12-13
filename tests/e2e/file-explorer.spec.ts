import { expect, test, type Page } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, item, openWorkbench, runAction, seedFile, tree, unique } from "./helpers";

/**
 * Phase 1 slice 3, ticket 01: File Explorer browse, upload and create folder (PR-5.1, PR-5.2, PR-5.6),
 * plus the viewer role case. The mock store is shared across tests, so every write uses a unique name.
 */

clearPreferencesEachTest();

async function uploadInto(page: Page, folder: string, fileName: string, contents: string) {
  await item(page, folder).click();
  await expect(page.getByTestId("explorer-target")).toHaveText(`Into: /${folder}`);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload file", exact: true }).click();
  await (await chooser).setFiles({ name: fileName, mimeType: "text/plain", buffer: Buffer.from(contents) });
}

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
  await expect(page.getByText(/^Click a file in the File Explorer/)).toBeVisible();

  await item(page, "figures").press("Enter");
  await expect(item(page, "chart.png")).toHaveCount(0);
});

test("uploads a file into a folder without a page reload; re-uploading shows the next version", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));
  const name = `${unique("upload")}.csv`;

  await uploadInto(page, "data", name, "a,b\n1,2\n");
  await expect(page.getByRole("status").filter({ hasText: /^Uploaded / })).toHaveText(`Uploaded ${name} (v1) to /data in CoWoS-AP6.`);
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
  // One shared prefix keeps the pair adjacent in a root listing that earlier specs have grown past the pane, so a drag
  // between them never has to scroll one out of view.
  const pair = unique("move");
  const src = `${pair}-src`;
  const dst = `${pair}-dst`;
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
    await expect(page.getByTestId("panel-viewer").getByRole("tab")).toHaveCount(0);
  });

  test("drags a folder to the top level by dropping it on empty tree space", async ({ page }) => {
    const { src, dst } = await seedMoveCase(page);
    await item(page, src).dragTo(item(page, dst).locator("> div"));
    await expect(item(page, src)).toHaveAttribute("aria-level", "2");
    const rootDrop = page.getByTestId("explorer-root-drop");
    // The empty space is at the bottom of the tree. Drag by hand: dragTo would scroll a long tree's drop zone back to its top.
    const start = (await item(page, src).locator("> div").boundingBox())!;
    await page.mouse.move(start.x + 20, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x + 24, start.y + start.height / 2 + 4); // start the drag before scrolling the source away
    const point = await rootDrop.evaluate((el) => {
      el.parentElement!.scrollTop = el.parentElement!.scrollHeight;
      const zone = el.getBoundingClientRect();
      return { x: zone.left + 20, y: Math.min(zone.bottom, el.parentElement!.getBoundingClientRect().bottom) - 8 };
    });
    await page.mouse.move(point.x, point.y, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByRole("status").filter({ hasText: /^Moved / })).toHaveText(`Moved ${src} to /.`);
    await expect(item(page, src)).toHaveAttribute("aria-level", "1");
  });

  test("moves a file with the keyboard and the Move button (no dragging)", async ({ page }) => {
    const { src, dst, file } = await seedMoveCase(page);
    await item(page, src).focus();
    await page.keyboard.press("Enter");
    await item(page, file).focus();
    await page.keyboard.press("Space");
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
    const moved = item(page, dst).getByRole("treeitem", { name: file, exact: true });
    await expect(moved).toBeVisible();
    // Focus follows the item to its new place (HC-10), once the listings have refreshed.
    await expect(moved).toBeFocused();
    await expect(item(page, src).getByRole("treeitem", { name: file, exact: true })).toHaveCount(0);
  });

  test("cancelling a move while search results cover the tree puts focus in the search field, not on the page", async ({ page }) => {
    const { src, file } = await seedMoveCase(page);
    await item(page, src).click();
    await item(page, file).press("Space");
    await runAction(page, "Move…");
    const panel = page.getByRole("region", { name: "Move item" });
    await expect(panel).toBeFocused();
    const searchbox = page.getByRole("combobox", { name: "Search by name or path", exact: true });
    await searchbox.fill(file);
    await expect(page.getByRole("listbox", { name: "Search results" })).toBeVisible();
    await panel.getByRole("button", { name: "Cancel" }).click();
    await expect(panel).toHaveCount(0);
    await expect(searchbox).toBeFocused();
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

  test("a viewer can't move: no Move action and nothing is draggable", async ({ page }) => {
    await openWorkbench(page, "Shared Methods");
    await expect(tree(page).locator("[draggable=true]")).toHaveCount(0);
    await item(page, "protocols").locator("> div").click({ button: "right" });
    await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText(["No actions for this folder"]);
    await expect(page.getByRole("menu").getByRole("menuitem")).toBeDisabled();
  });
});

test.describe("chat threads area", () => {
  test("sits under the file tree in the left column and collapses to its header", async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    const threads = page.getByRole("region", { name: "Threads" });
    await expect(threads.getByRole("button", { name: /^Viscosity trend check/ })).toBeVisible();
    const treeBox = (await tree(page).boundingBox())!;
    const threadsBox = (await threads.boundingBox())!;
    expect(threadsBox.y).toBeGreaterThan(treeBox.y);
    expect(Math.abs(threadsBox.x - treeBox.x)).toBeLessThan(20);

    await page.getByRole("button", { name: "Collapse Threads" }).click();
    await expect(threads.getByRole("button", { name: /^Viscosity trend check/ })).toHaveCount(0);
    await expect.poll(async () => (await threads.boundingBox())!.height).toBeLessThan(40);
    await page.getByRole("button", { name: "Expand Threads" }).click();
    await expect(threads.getByRole("button", { name: /^Viscosity trend check/ })).toBeVisible();
  });
});

test.describe("managing files (ticket 02)", () => {
  test("renames a file and a folder; F2 opens rename on the focused item", async ({ page }) => {
    const dir = unique("ren");
    await seedFile(page, `/${dir}/before.txt`, "x");
    await item(page, dir).click();
    await item(page, "before.txt").press("Space");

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
    await item(page, "data.csv").press("Space");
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
    await item(page, "gone.txt").press("Space");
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

  test("Version history opens the file in the viewer with its version picker", async ({ page }) => {
    const dir = unique("hist");
    const workbenchId = await seedFile(page, `/${dir}/notes.txt`, "first");
    await page.request.post(`/api/v1/workbenches/${workbenchId}/files`, {
      multipart: { path: `/${dir}/notes.txt`, file: { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("second!") } },
    });
    await page.reload();
    await item(page, dir).click();
    await expect(item(page, "notes.txt")).toContainText(/v2$/);
    await item(page, "notes.txt").press("Space");
    await runAction(page, "Version history");

    const options = page.getByTestId("version-option");
    await expect(options).toHaveCount(2);
    await expect(options.nth(0)).toContainText("v2");
    await expect(options.nth(0)).toContainText("7\u00a0B");
    await expect(options.nth(1)).toContainText("Uploaded or edited");
    await page.keyboard.press("Escape"); // the open picker hides the rest of the page from the accessibility tree
    await expect(page.getByRole("tab", { name: /^notes\.txt/ })).toHaveAttribute("aria-selected", "true");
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
    const viewer = page.getByTestId("panel-viewer");
    await expect(viewer.getByRole("tab", { name: /^material-properties\.csv/ })).toHaveAttribute("aria-selected", "true");
    await expect(viewer.getByTestId("version-info")).toHaveText(/^v1, /);
    await shared.getByRole("treeitem", { name: "material-properties.csv", exact: true }).click({ button: "right" });
    // Its source first (ticket 49), then read actions only.
    await expect(page.getByRole("menuitem")).toHaveText([/^Shared from /, /Open/, /Version history/]);
    await page.getByRole("menuitem", { name: "Version history" }).click();
    await page.getByTestId("version-option").first().click();
    await expect(page.getByTestId("panel-viewer").getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(page.getByTestId("panel-viewer").getByRole("button", { name: "Save" })).toHaveCount(0);
  });

  test("a viewer gets version history only: no rename, move, copy, delete or restore", async ({ page }) => {
    await openWorkbench(page, "Shared Methods");
    await item(page, "protocols").click();
    await item(page, "reflow-profile.md").click({ button: "right" });
    await expect(page.getByRole("menuitem")).toHaveText([/Open/, /Version history/]);
    await page.keyboard.press("Escape");
    await item(page, "reflow-profile.md").focus();
    await page.keyboard.press("F2");
    await page.keyboard.press("Delete");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});

test("navigates the tree with the keyboard: one Tab stop, arrows, Home and End", async ({ page }) => {
  // Shared Methods: no E2E test writes there, so the tree is always /protocols/reflow-profile.md.
  await openWorkbench(page, "Shared Methods");
  await expect(tree(page).locator('[role="treeitem"][tabindex="0"]')).toHaveCount(1);
  await item(page, "protocols").focus();
  await page.keyboard.press("ArrowRight"); // opens the folder
  await expect(item(page, "protocols")).toHaveAttribute("aria-expanded", "true");
  await expect(item(page, "reflow-profile.md")).toBeVisible();
  await page.keyboard.press("ArrowRight"); // steps into it
  await expect(item(page, "reflow-profile.md")).toBeFocused();
  await expect(item(page, "reflow-profile.md")).toHaveAttribute("aria-selected", "true");
  const viewer = page.getByTestId("panel-viewer");
  await expect(viewer.getByRole("tab")).toHaveCount(0);
  await page.keyboard.press("ArrowLeft"); // back to the parent
  await expect(item(page, "protocols")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item(page, "reflow-profile.md")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(item(page, "protocols")).toBeFocused();
  await page.keyboard.press("End");
  await expect(item(page, "reflow-profile.md")).toBeFocused();
  await expect(viewer.getByRole("tab")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(viewer.getByRole("tab", { name: /^reflow-profile\.md/ })).toHaveAttribute("aria-selected", "true");
});

test.describe("right-click menus and the shared split (ticket 37)", () => {
  test("right-clicking a file opens its actions; right-clicking empty space offers upload and new folder", async ({ page }) => {
    const dir = unique("ctx");
    await seedFile(page, `/${dir}/report.txt`, "x");
    await item(page, dir).click();
    await item(page, "report.txt").click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem")).toHaveText([/Open/, /Version history/, /Rename…/, /Move…/, /Make a copy…/, /Delete…/]);
    await expect(page.locator('[data-entry-id][aria-label="report.txt"]')).toHaveAttribute("aria-selected", "true");
    await menu.getByRole("menuitem", { name: /^Rename…/ }).click();
    const name = page.getByLabel("File name", { exact: true });
    await name.click();
    await name.fill("renamed.txt");
    await page.getByRole("button", { name: "Rename" }).click();
    await expect(item(page, "renamed.txt")).toBeVisible();
    await expect(page.getByTestId("panel-viewer").getByRole("tab")).toHaveCount(0);

    await item(page, dir).locator("> div").click({ button: "right" }); // the folder's own row, not its children
    await expect(page.getByRole("menu").getByRole("menuitem", { name: "New folder here…" })).toBeVisible();
    await page.keyboard.press("Escape");

    const body = page.getByTestId("explorer-root-drop");
    await body.evaluate((el) => (el.parentElement!.scrollTop = el.parentElement!.scrollHeight));
    const box = (await body.boundingBox())!;
    await body.click({ button: "right", position: { x: 20, y: box.height - 6 } });
    await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText([/Upload file…/, /New folder…/]);
  });

  test("the keyboard opens the same menu (Shift+F10)", async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    await item(page, "notes").focus();
    await page.keyboard.press("Shift+F10");
    await expect(page.getByRole("menu").getByRole("menuitem", { name: /^Rename…/ })).toBeVisible();
  });

  test("a viewer's right-click menu has read actions only", async ({ page }) => {
    await openWorkbench(page, "Shared Methods");
    await item(page, "protocols").click();
    await item(page, "reflow-profile.md").click({ button: "right" });
    await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText([/Open/, /Version history/]);
  });

  test("the divider between own files and the shared section can be dragged, and is remembered", async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    const shared = page.getByRole("tree", { name: "Shared with this workbench" });
    await expect(shared).toBeVisible();
    const divider = page.getByRole("separator", { name: "Resize shared section" });
    const before = (await shared.boundingBox())!.y;
    await divider.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowUp");
    await expect.poll(async () => (await shared.boundingBox())!.y).toBeLessThan(before - 10);
    const moved = (await shared.boundingBox())!.y;
    await page.reload();
    await expect.poll(async () => Math.abs((await shared.boundingBox())!.y - moved)).toBeLessThan(3);
  });
});

test.describe("the item menu is the only entry point for item actions (HC-10)", () => {
  const menu = (page: Page) => page.getByRole("menu");
  /** Items of the open menu, by text. */
  const menuTexts = (page: Page) => menu(page).getByRole("menuitem").allTextContents();

  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    test(`no File type filter or toolbar Actions at ${size.width} px; search, scope, Upload file and New folder stay in reach`, async ({ page }) => {
      await page.setViewportSize(size);
      await openWorkbench(page, "CoWoS-AP6");
      if (size.width < 900) await page.getByRole("tablist", { name: "Workspace panes", exact: true }).getByRole("tab", { name: "Files", exact: true }).click();
      const explorer = page.getByRole("region", { name: "File Explorer", exact: true });
      await expect(explorer.getByRole("combobox", { name: "File type" })).toHaveCount(0);
      await expect(explorer.getByRole("button", { name: /^Actions/ })).toHaveCount(0);
      for (const control of [
        explorer.getByRole("combobox", { name: "Search by name or path", exact: true }),
        explorer.getByRole("radio", { name: "This workbench", exact: true }),
        explorer.getByRole("radio", { name: "Shared with it", exact: true }),
        explorer.getByRole("button", { name: "Upload file", exact: true }),
        explorer.getByRole("button", { name: "New folder", exact: true }),
      ]) {
        await expect(control).toBeInViewport();
      }
      // The menu is the only place for item actions, so both trees say how to open it.
      await expect(tree(page)).toHaveAccessibleDescription(/Shift\+F10.*right-click.*touch and hold/);
      await expect(page.getByRole("tree", { name: "Shared with this workbench" })).toHaveAccessibleDescription(/Shift\+F10.*right-click.*touch and hold/);
      for (const dark of [false, true]) {
        await page.evaluate((d) => document.documentElement.classList.toggle("dark", d), dark);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
      }
    });
  }

  test("right-click, Shift+F10 and the context-menu key open the same menu for the intended item; closing it returns focus there", async ({ page }) => {
    const dir = unique("hc10");
    await seedFile(page, `/${dir}/a.txt`, "a");
    await item(page, dir).click();
    await expect(item(page, "a.txt")).toBeVisible();
    const fileMenu = [/Open/, /Version history/, /Rename…/, /Move…/, /Make a copy…/, /Delete…/];

    // Focus starts on the folder; right-clicking the file targets the file, and Escape puts focus on the file.
    await item(page, dir).focus();
    await item(page, "a.txt").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem")).toHaveText(fileMenu);
    const viaPointer = await menuTexts(page);
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(item(page, "a.txt")).toBeFocused();
    await expect(item(page, "a.txt")).toHaveAttribute("aria-selected", "true");

    // Shift+F10 on the folder: the folder's menu; Escape returns to the folder.
    await item(page, dir).focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page).getByRole("menuitem", { name: "New folder here…" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(item(page, dir)).toBeFocused();

    // Shift+F10 and the context-menu key on the file: the same menu as the right-click.
    for (const key of ["Shift+F10", "ContextMenu"]) {
      await item(page, "a.txt").focus();
      await page.keyboard.press(key);
      await expect(menu(page).getByRole("menuitem")).toHaveText(fileMenu);
      expect(await menuTexts(page)).toEqual(viaPointer);
      await page.keyboard.press("Escape");
      await expect(item(page, "a.txt")).toBeFocused();
    }

    // A command that moves focus on keeps it there: Move… focuses its instructions, not the item.
    await item(page, "a.txt").press("Shift+F10");
    await menu(page).getByRole("menuitem", { name: /^Move…/ }).click();
    const movePanel = page.getByRole("region", { name: "Move item" });
    await expect(movePanel).toBeFocused();
    await page.waitForTimeout(300); // past the menu's exit animation and its close-focus step
    await expect(movePanel).toBeFocused();
    // Leaving move mode (Escape, or the panel's Cancel) puts focus back on the item that was being moved.
    await page.keyboard.press("Escape");
    await expect(movePanel).toHaveCount(0);
    await expect(item(page, "a.txt")).toBeFocused();
    await page.keyboard.press("Shift+F10");
    await menu(page).getByRole("menuitem", { name: /^Move…/ }).click();
    await expect(movePanel).toBeFocused();
    await movePanel.getByRole("button", { name: "Cancel" }).click();
    await expect(movePanel).toHaveCount(0);
    await expect(item(page, "a.txt")).toBeFocused();

    // Commands keep their confirmations: Delete… asks first, and Cancel keeps the file.
    await item(page, "a.txt").press("Shift+F10");
    await menu(page).getByRole("menuitem", { name: /^Delete…/ }).click();
    const confirm = page.getByRole("dialog", { name: "Delete file?" });
    await expect(confirm).toBeVisible();
    await page.waitForTimeout(300); // the closing menu doesn't take focus back from the dialog
    expect(await confirm.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(item(page, "a.txt")).toBeVisible();
  });

  test("an item dialog returns focus to its item when it closes, or to a neighbour once the item is gone", async ({ page }) => {
    const dir = unique("hc10dlg");
    await seedFile(page, `/${dir}/a.txt`, "a");
    for (const n of ["b.txt", "c.txt"]) await apiUpload(page, `/${dir}/${n}`, n);
    await page.reload();
    await item(page, dir).click();
    await expect(item(page, "c.txt")).toBeVisible();

    // Delete… then Cancel: back on the file, and the tree's arrow keys carry on from it.
    await item(page, "b.txt").focus();
    await page.keyboard.press("Shift+F10");
    await page.getByRole("menu").getByRole("menuitem", { name: /^Delete…/ }).click();
    await page.getByRole("dialog", { name: "Delete file?" }).getByRole("button", { name: "Cancel" }).click();
    await expect(item(page, "b.txt")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(item(page, "c.txt")).toBeFocused();

    // Rename… then Escape, and F2 then Escape: back on the file.
    await item(page, "b.txt").focus();
    await page.keyboard.press("Shift+F10");
    await page.getByRole("menu").getByRole("menuitem", { name: /^Rename…/ }).click();
    await expect(page.getByRole("dialog", { name: "Rename file" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(item(page, "b.txt")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(item(page, "a.txt")).toBeFocused();
    await item(page, "b.txt").focus();
    await page.keyboard.press("F2");
    await page.getByRole("dialog", { name: "Rename file" }).getByRole("button", { name: "Cancel" }).click();
    await expect(item(page, "b.txt")).toBeFocused();

    // Make a copy… then Cancel; then a rename that succeeds keeps focus on the (renamed) item.
    await page.keyboard.press("Shift+F10");
    await page.getByRole("menu").getByRole("menuitem", { name: /^Make a copy…/ }).click();
    await page.getByRole("dialog", { name: "Make a copy" }).getByRole("button", { name: "Cancel" }).click();
    await expect(item(page, "b.txt")).toBeFocused();
    await page.keyboard.press("Shift+F10");
    await page.getByRole("menu").getByRole("menuitem", { name: /^Rename…/ }).click();
    await page.getByLabel("File name", { exact: true }).fill("b2.txt");
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(item(page, "b2.txt")).toBeFocused();

    // A delete that succeeds: the item is gone, so focus goes to the next one.
    await page.keyboard.press("Shift+F10");
    await page.getByRole("menu").getByRole("menuitem", { name: /^Delete…/ }).click();
    await page.getByRole("dialog", { name: "Delete file?" }).getByRole("button", { name: "Delete file" }).click();
    await expect(item(page, "b2.txt")).toHaveCount(0);
    await expect(item(page, "c.txt")).toBeFocused();
  });

  test("the empty-space menu's New folder… and Upload file… go to the workbench root, not the selected folder", async ({ page }) => {
    const dir = unique("hc10sel");
    await seedFile(page, `/${dir}/inside.txt`, "x");
    await item(page, dir).click();
    await expect(page.getByTestId("explorer-target")).toHaveText(`Into: /${dir}`);

    const blank = async () => {
      const body = page.getByTestId("explorer-root-drop");
      await body.evaluate((el) => (el.parentElement!.scrollTop = el.parentElement!.scrollHeight));
      const box = (await body.boundingBox())!;
      await body.click({ button: "right", position: { x: 20, y: box.height - 6 } });
      await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText([/Upload file…/, /New folder…/]);
    };
    await blank();
    await page.getByRole("menu").getByRole("menuitem", { name: /New folder…/ }).click();
    const dialog = page.getByRole("dialog", { name: "New folder" });
    await expect(dialog).toContainText("Create a folder in /.");
    const folder = unique("hc10root");
    await dialog.getByLabel("Folder name", { exact: true }).fill(folder);
    await dialog.getByRole("button", { name: "Create folder" }).click();
    await expect(page.getByRole("status").filter({ hasText: /^Created folder / })).toHaveText(`Created folder /${folder}.`);
    await expect(item(page, folder)).toHaveAttribute("aria-level", "1");
    await expect(item(page, dir).getByRole("treeitem", { name: folder, exact: true })).toHaveCount(0);

    await item(page, dir).locator("> div").click(); // the folder is selected (and closed) again
    await item(page, dir).locator("> div").click();
    await expect(page.getByTestId("explorer-target")).toHaveText(`Into: /${dir}`);
    await blank();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menu").getByRole("menuitem", { name: /Upload file…/ }).click();
    const name = `${unique("hc10up")}.txt`;
    await (await chooser).setFiles({ name, mimeType: "text/plain", buffer: Buffer.from("root") });
    await expect(page.getByRole("status").filter({ hasText: /^Uploaded / })).toHaveText(`Uploaded ${name} (v1) to / in CoWoS-AP6.`);
    await expect(item(page, name)).toHaveAttribute("aria-level", "1");
  });

  test("the toolbar's New folder dialog returns focus to the button when it closes", async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    const upload = page.getByRole("button", { name: "Upload file", exact: true });
    const newFolder = page.getByRole("button", { name: "New folder", exact: true });
    await upload.focus();
    await page.keyboard.press("Tab");
    await expect(newFolder).toBeFocused();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "New folder" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(newFolder).toBeFocused();

    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(newFolder).toBeFocused();

    await page.keyboard.press("Enter");
    await dialog.getByLabel("Folder name", { exact: true }).fill(unique("hc10btn"));
    await dialog.getByRole("button", { name: "Create folder" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(newFolder).toBeFocused();
  });

  test("when the last item is deleted, or a dialog closes over an empty tree, focus rests on the tree itself", async ({ page }) => {
    await page.goto("/");
    const created = await page.request.post("/api/v1/workbenches", { data: { name: unique("hc10empty") } });
    expect(created.status()).toBe(201);
    const workbench = (await created.json()) as { id: string };
    try {
      await page.goto(`/w/${workbench.id}`);
      await apiUpload(page, "/only.txt", "only");
      await page.reload();
      await item(page, "only.txt").focus();
      await page.keyboard.press("Shift+F10");
      await page.getByRole("menu").getByRole("menuitem", { name: /^Delete…/ }).click();
      await page.getByRole("dialog", { name: "Delete file?" }).getByRole("button", { name: "Delete file" }).click();
      await expect(item(page, "only.txt")).toHaveCount(0);
      await expect(tree(page)).toBeFocused();
      await expect(tree(page)).toContainText("No files yet");

      // New folder… from the empty tree's blank space, cancelled: focus is back on the tree.
      await page.getByTestId("explorer-root-drop").click({ button: "right", position: { x: 20, y: 40 } });
      await page.getByRole("menu").getByRole("menuitem", { name: /New folder…/ }).click();
      const dialog = page.getByRole("dialog", { name: "New folder" });
      await expect(dialog).toContainText("Create a folder in /.");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(tree(page)).toBeFocused();
    } finally {
      await page.request.delete(`/api/v1/workbenches/${workbench.id}`);
    }
  });

  test.describe("compact layout, keyboard", () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test("a right-click menu stays fully on screen wherever the pointer is, shortcuts included", async ({ page }) => {
      const dir = unique("hc10edge");
      const name = `${dir}.txt`;
      await seedFile(page, `/${dir}/${name}`, "edge");
      await page.getByRole("tablist", { name: "Workspace panes", exact: true }).getByRole("tab", { name: "Files", exact: true }).click();
      await item(page, dir).click();
      const row = item(page, name).locator("> div");
      for (const x of [20, 195, 370]) {
        await row.scrollIntoViewIfNeeded();
        const box = (await row.boundingBox())!;
        await page.mouse.click(x, box.y + box.height / 2, { button: "right" });
        const menu = page.getByRole("menu");
        await expect(menu.getByRole("menuitem")).toHaveText([/Open/, /Version history/, /Rename…/, /Move…/, /Make a copy…/, /Delete…/]);
        await page.waitForTimeout(200); // past the open animation's zoom
        const m = (await menu.boundingBox())!;
        expect(m.x, `menu left edge, pointer at ${x}`).toBeGreaterThanOrEqual(0);
        expect(m.x + m.width, `menu right edge, pointer at ${x}`).toBeLessThanOrEqual(390);
        for (const shortcut of ["Enter", "F2", "Del"]) {
          const s = menu.getByText(shortcut, { exact: true });
          const b = (await s.boundingBox())!;
          expect(b.x + b.width, `${shortcut}, pointer at ${x}`).toBeLessThanOrEqual(m.x + m.width);
          expect(await s.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        }
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
      }
    });

    for (const command of ["Open", "Version history"]) {
      test(`${command} from the item menu shows Results with focus on the opened file's tab`, async ({ page }) => {
        const dir = unique("hc10open");
        const name = `${dir}.txt`;
        await seedFile(page, `/${dir}/${name}`, "opened");
        const panes = page.getByRole("tablist", { name: "Workspace panes", exact: true });
        await panes.getByRole("tab", { name: "Files", exact: true }).click();
        await item(page, dir).click();
        await item(page, name).focus();
        await page.keyboard.press("Shift+F10");
        await page.getByRole("menu").getByRole("menuitem", { name: new RegExp(`^${command}`) }).press("Enter");
        if (command === "Version history") {
          // Version history opens the viewer's version picker, which has focus (it hides the rest from the
          // accessibility tree while open); Escape closes it onto the viewer.
          const picker = page.getByRole("menu", { name: /^Version: / });
          await expect(picker).toBeVisible();
          await page.waitForTimeout(300); // past the item menu's exit: focus stays in the picker
          expect(await picker.evaluate((el) => el.contains(document.activeElement))).toBe(true);
          await page.keyboard.press("Escape");
          await expect(page.getByRole("menu")).toHaveCount(0);
          expect(await page.getByTestId("panel-viewer").evaluate((el) => el.contains(document.activeElement))).toBe(true);
          await expect(panes.getByRole("tab", { name: "Results", exact: true })).toHaveAttribute("aria-selected", "true");
          return;
        }
        await expect(panes.getByRole("tab", { name: "Results", exact: true })).toHaveAttribute("aria-selected", "true");
        const tab = page.getByRole("tablist", { name: "Open files", exact: true }).getByRole("tab", { name, exact: true });
        await expect(tab).toBeFocused();
        await expect(page.getByRole("menu")).toHaveCount(0);
        await page.waitForTimeout(300); // nothing takes it back once the menu has gone
        await expect(tab).toBeFocused();
      });
    }
  });

  test.describe("touch, compact layout", () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    test("a long-press opens the pressed item's menu, inside the screen; closing it returns focus to the item", async ({ page }) => {
      const dir = unique("hc10touch");
      await seedFile(page, `/${dir}/pressed.txt`, "p");
      await page.getByRole("tablist", { name: "Workspace panes", exact: true }).getByRole("tab", { name: "Files", exact: true }).click();
      await page.touchscreen.tap(...(await centre(item(page, dir).locator("> div"))));
      await expect(item(page, "pressed.txt")).toBeVisible();
      // Another item has focus first, so the menu's own return focus would go to the wrong place.
      await item(page, dir).focus();

      const [x, y] = await centre(item(page, "pressed.txt").locator("> div"));
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await expect(menu(page).getByRole("menuitem")).toHaveText([/Open/, /Version history/, /Rename…/, /Move…/, /Make a copy…/, /Delete…/]);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(menu(page)).toBeVisible();
      await expect(page.locator(`[data-entry-id][aria-label="pressed.txt"]`)).toHaveAttribute("aria-selected", "true");
      const box = (await menu(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

      await page.keyboard.press("Escape");
      await expect(menu(page)).toHaveCount(0);
      await expect(item(page, "pressed.txt")).toBeFocused();
    });
  });
});

async function centre(locator: ReturnType<Page["locator"]>): Promise<[number, number]> {
  await locator.scrollIntoViewIfNeeded();
  const box = (await locator.boundingBox())!;
  return [box.x + Math.min(40, box.width / 2), box.y + box.height / 2];
}

test("single-click and double-click each select a file and open it once", async ({ page }) => {
  const dir = unique("hc12");
  await openWorkbench(page, "CoWoS-AP6");
  const first = await apiUpload(page, `/${dir}/single.txt`, "Opened with a single click");
  const second = await apiUpload(page, `/${dir}/double.txt`, "Opened with a double-click");
  await page.reload();
  await item(page, dir).click();

  const versionsPath = (id: string) => `/api/v1/files/${id}/versions`;
  const versionRequests = new Map<string, number>();
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    versionRequests.set(path, (versionRequests.get(path) ?? 0) + 1);
  });

  const viewer = page.getByTestId("panel-viewer");
  const tab = (name: string) => viewer.getByRole("tab", { name, exact: true });
  const single = item(page, "single.txt");
  await single.click();
  await expect(single).toHaveAttribute("aria-selected", "true");
  await expect(tab("single.txt")).toHaveAttribute("aria-selected", "true");
  await expect(viewer.getByTestId("text-preview").filter({ visible: true })).toHaveText("Opened with a single click");

  const double = item(page, "double.txt");
  // The second click event in a double-click gesture must leave the viewer alone.
  await double.locator("> div").dispatchEvent("click", { detail: 2 });
  await expect(tab("double.txt")).toHaveCount(0);
  await double.dblclick();
  await expect(double).toHaveAttribute("aria-selected", "true");
  await expect(tab("double.txt")).toHaveAttribute("aria-selected", "true");
  await expect(viewer.getByTestId("text-preview").filter({ visible: true })).toHaveText("Opened with a double-click");
  await expect(viewer.getByRole("tab")).toHaveCount(2);
  // React Strict Mode can run the initial load effects twice in development for either gesture.
  const singleClickLoads = versionRequests.get(versionsPath(first.file_id)) ?? 0;
  expect(singleClickLoads).toBeGreaterThan(0);
  expect(versionRequests.get(versionsPath(second.file_id))).toBe(singleClickLoads);
});
