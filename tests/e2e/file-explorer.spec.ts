import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, item, openWorkbench, runAction, seedFile, tree, unique } from "./helpers";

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

  test("Version history opens the file in the viewer with its version picker", async ({ page }) => {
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
    await page.getByRole("button", { name: "Actions for material-properties.csv" }).click();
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
    await item(page, "reflow-profile.md").click();
    await page.getByRole("button", { name: "Actions for reflow-profile.md" }).click();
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
  await page.keyboard.press("ArrowLeft"); // back to the parent
  await expect(item(page, "protocols")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item(page, "reflow-profile.md")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(item(page, "protocols")).toBeFocused();
  await page.keyboard.press("End");
  await expect(item(page, "reflow-profile.md")).toBeFocused();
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
    await page.getByLabel("File name", { exact: true }).fill("renamed.txt");
    await page.getByRole("button", { name: "Rename" }).click();
    await expect(item(page, "renamed.txt")).toBeVisible();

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
