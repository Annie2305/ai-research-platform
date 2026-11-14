import { expect, test, type Page } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, item, openFile, openWorkbench, seedFile, unique, workbenchIdOf } from "./helpers";

/**
 * Tickets 03 and 37: Result Viewer tabs and editable text formats (PR-4.1, PR-4.2, PR-4.4, PR-4.5),
 * Preview by default with an explicit Edit mode, the in-viewer version picker, and Mermaid diagrams.
 */

clearPreferencesEachTest();

const XSS_MARKER = "ARP_XSS_EXECUTED";
const viewer = (page: Page) => page.getByTestId("panel-viewer");
const activePanel = (page: Page) => viewer(page).getByRole("tabpanel").and(page.locator(":not([hidden])"));
const edit = (page: Page) => activePanel(page).getByRole("button", { name: "Edit", exact: true }).click();

test("fullscreen preserves edits and lets portalled dialogs and menus own focus and Escape", async ({ page }) => {
  const name = `${unique("fullscreen")}.txt`;
  await seedFile(page, `/${name}`, "original");
  await openFile(page, `/${name}`);
  await edit(page);
  const editor = activePanel(page).getByRole("textbox", { name: `Contents of ${name}` });
  await editor.fill("unsaved research");
  await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
  await expect(editor).toHaveValue("unsaved research");
  for (const key of ["Shift+Tab", ...Array<string>(16).fill("Tab")]) {
    await page.keyboard.press(key);
    await expect.poll(() => viewer(page).evaluate(el => el.contains(document.activeElement))).toBe(true);
  }
  await page.getByRole("button", { name: `Close ${name}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Discard unsaved changes?", exact: true });
  await expect(dialog).toBeVisible();
  for (const key of ["Tab", "Shift+Tab", "Tab", "Tab", "Tab"]) {
    await page.keyboard.press(key);
    await expect.poll(() => dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeVisible();
  await expect.poll(() => viewer(page).evaluate(el => el.contains(document.activeElement))).toBe(true);
  await expect(editor).toHaveValue("unsaved research");
  const versions = activePanel(page).getByRole("button", { name: /^Version: v1/ });
  await versions.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => page.getByRole("menu").evaluate(el => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(versions).toBeFocused();
  await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Fullscreen", exact: true })).toBeFocused();
  await expect(editor).toHaveValue("unsaved research");
});

test("opens files in Preview; nothing is editable until Edit is pressed", async ({ page }) => {
  const dir = unique("preview");
  await seedFile(page, `/${dir}/a.txt`, "alpha");
  await apiUpload(page, `/${dir}/b.csv`, "k,v\nx,1\n");
  await page.reload();

  await openFile(page, `/${dir}/a.txt`);
  await expect(activePanel(page).getByTestId("text-preview")).toHaveText("alpha");
  await expect(activePanel(page).getByRole("textbox")).toHaveCount(0);
  await expect(activePanel(page).getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(activePanel(page).getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true");

  await openFile(page, `/${dir}/b.csv`);
  await expect(activePanel(page).getByRole("cell", { name: "x" })).toBeVisible();
  await expect(activePanel(page).getByRole("textbox")).toHaveCount(0);
  await edit(page);
  await expect(activePanel(page).getByRole("textbox", { name: "Row 1, v" })).toHaveValue("1");
});

test("opens several files in tabs and keeps unsaved edits when switching tabs", async ({ page }) => {
  const dir = unique("tabs");
  await seedFile(page, `/${dir}/a.txt`, "alpha");
  await apiUpload(page, `/${dir}/b.txt`, "beta");
  await page.reload();

  await openFile(page, `/${dir}/a.txt`);
  await edit(page);
  const editorA = activePanel(page).getByRole("textbox", { name: "Contents of a.txt" });
  await expect(editorA).toHaveValue("alpha");
  await editorA.fill("alpha edited");
  await expect(page.getByRole("tab", { name: "a.txt unsaved changes" })).toBeVisible();

  await openFile(page, `/${dir}/b.txt`);
  await expect(activePanel(page).getByTestId("text-preview")).toHaveText("beta");

  await page.getByRole("tab", { name: /^a\.txt/ }).click();
  await expect(activePanel(page).getByRole("textbox", { name: "Contents of a.txt" })).toHaveValue("alpha edited");

  // Closing a tab with unsaved edits asks first.
  await page.getByRole("button", { name: "Close a.txt" }).click();
  await page.getByRole("dialog", { name: "Discard unsaved changes?" }).getByRole("button", { name: "Keep editing" }).click();
  await expect(page.getByRole("tab", { name: /^a\.txt/ })).toBeVisible();
  await page.getByRole("button", { name: "Close a.txt" }).click();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("tab", { name: /^a\.txt/ })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /^b\.txt/ })).toHaveAttribute("aria-selected", "true");
});

test("shows a CSV as a paged grid, edits a cell and saves a new version", async ({ page }) => {
  const dir = unique("csv");
  const rows = Array.from({ length: 120 }, (_, i) => `S-${i + 1},${90 + (i % 20)}`).join("\n");
  await seedFile(page, `/${dir}/runs.csv`, `sample_id,temperature_c\n${rows}\n`);
  await openFile(page, `/${dir}/runs.csv`);

  const panel = activePanel(page);
  await expect(panel.getByTestId("version-info")).toHaveText(/^v1, Uploaded or edited, /);
  await expect(panel.getByTestId("csv-range")).toHaveText("Rows 1–50 of 120");
  await expect(panel.getByRole("columnheader", { name: "temperature_c" })).toBeVisible();
  await panel.getByRole("button", { name: "Next page" }).click();
  await expect(panel.getByTestId("csv-range")).toHaveText("Rows 51–100 of 120");
  await expect(panel.getByRole("cell", { name: "S-51", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Previous page" }).click();

  await edit(page);
  await panel.getByRole("textbox", { name: "Row 2, temperature_c" }).fill("999");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByRole("status")).toHaveText("Saved as v2.");
  await expect(panel.getByTestId("version-info")).toHaveText(/^v2, /);
  await expect(panel.getByRole("textbox")).toHaveCount(0); // back in Preview after saving
  await expect(item(page, "runs.csv")).toContainText(/v2$/); // the explorer refreshed

  const saved = await page.request.get(`/api/v1/files/${await fileIdOf(page, dir, "runs.csv")}/content`);
  expect((await saved.text()).split("\n")[2]).toBe("S-2,999");
});

test("views an older version from the version picker and restores it as a new version", async ({ page }) => {
  const dir = unique("versions");
  await seedFile(page, `/${dir}/notes.txt`, "first");
  await apiUpload(page, `/${dir}/notes.txt`, "second!");
  await page.reload();
  await openFile(page, `/${dir}/notes.txt`);
  const panel = activePanel(page);
  await expect(panel.getByTestId("text-preview")).toHaveText("second!");

  await panel.getByRole("button", { name: /^Version: v2 \(latest\)/ }).click();
  const options = page.getByTestId("version-option");
  await expect(options).toHaveCount(2);
  await expect(options.nth(1)).toContainText("5 B");
  await options.nth(1).click();

  await expect(panel.getByTestId("text-preview")).toHaveText("first");
  await expect(panel.getByTestId("version-info")).toHaveText(/^v1, /);
  const banner = panel.getByRole("region", { name: "Older version" });
  await expect(banner).toContainText("You're viewing v1, an older version. It's read-only.");
  await expect(panel.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);

  await banner.getByRole("button", { name: "Back to latest" }).click();
  await expect(panel.getByTestId("text-preview")).toHaveText("second!");

  await panel.getByRole("button", { name: /^Version: v2/ }).click();
  await page.getByTestId("version-option").nth(1).click();
  await panel.getByRole("button", { name: "Restore as v3" }).click();
  await expect(panel.getByRole("status")).toHaveText("Restored v1 as v3.");
  await expect(panel.getByTestId("text-preview")).toHaveText("first");
  await expect(panel.getByTestId("version-info")).toHaveText(/^v3, Restored from v1, /);
  await expect(item(page, "notes.txt")).toContainText(/v3$/);
});

test("renders Markdown with raw HTML disabled: the fixture's script and onerror never run", async ({ page }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => (dialogs.push(d.message()), void d.dismiss()));
  await openWorkbench(page, "CoWoS-AP6");
  await openFile(page, "/notes/readme.md");

  const preview = activePanel(page).getByTestId("markdown-preview");
  await expect(preview.getByRole("heading", { name: "Underfill notes (synthetic)" })).toBeVisible();
  await expect(preview.getByRole("listitem")).toHaveCount(2);
  await expect(preview.locator("script, img, iframe, [onerror]")).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(await page.title()).not.toContain(XSS_MARKER);
  expect(await page.evaluate(() => document.documentElement.outerHTML.includes("<script>document.title"))).toBe(false);
  expect(dialogs).toEqual([]);

  // Editing the source is separate from the preview, which stays sanitised.
  await edit(page);
  await expect(activePanel(page).getByRole("textbox", { name: "Source of readme.md" })).toHaveValue(/<script>/);
  await activePanel(page).getByRole("button", { name: "Preview", exact: true }).click();
  await expect(preview.locator("script")).toHaveCount(0);
});

test("renders Mermaid diagrams as inert images, and shows the source when a diagram is invalid", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await openFile(page, "/notes/process-flow.md");
  const diagram = activePanel(page).getByTestId("mermaid-diagram").getByRole("img");
  await expect(diagram).toHaveAttribute("src", /^data:image\/svg\+xml/);
  await expect.poll(() => diagram.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(50);
  await expect(diagram).toHaveAttribute("alt", /^Diagram: flowchart/);

  const dir = unique("mermaid");
  await apiUpload(
    page,
    `/${dir}/bad.md`,
    "# Diagrams\n\n```mermaid\nflowchart LR\n  A[\"<img src=x onerror=alert(1)> <script>alert(2)</script>\"] --> B[Next]\n  click A href \"javascript:alert(3)\"\n```\n\n```mermaid\nthis is not a diagram\n```\n",
  );
  await page.reload();
  const messages: string[] = [];
  page.on("dialog", (d) => (messages.push(d.message()), void d.dismiss()));
  await page.exposeFunction("__arpMessage", (m: string) => messages.push(m));
  await page.evaluate(() => window.addEventListener("message", (e) => (window as unknown as { __arpMessage: (m: string) => void }).__arpMessage(String(e.data))));
  await openFile(page, `/${dir}/bad.md`);
  await expect(activePanel(page).getByTestId("mermaid-diagram")).toHaveCount(1);
  await expect(activePanel(page).getByTestId("mermaid-error")).toContainText("this is not a diagram");
  await page.waitForTimeout(500);
  expect(messages).toEqual([]);
  expect(await page.title()).not.toContain(XSS_MARKER);
  await expect(activePanel(page).locator("svg [onclick], svg a, img[onerror]")).toHaveCount(0);
});

test("a stale save shows a version conflict with reload and save-as-copy", async ({ page }) => {
  const dir = unique("conflict");
  await seedFile(page, `/${dir}/doc.txt`, "base");
  await openFile(page, `/${dir}/doc.txt`);
  const panel = activePanel(page);
  await edit(page);
  await panel.getByRole("textbox", { name: "Contents of doc.txt" }).fill("my edits");

  // Someone else saves version 2 meanwhile.
  const fileId = await fileIdOf(page, dir, "doc.txt");
  const other = await page.request.put(`/api/v1/files/${fileId}/content`, { data: "their edits", headers: { "if-match": "1", "content-type": "application/octet-stream" } });
  expect(other.status()).toBe(201);

  await panel.getByRole("button", { name: "Save" }).click();
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("Someone saved a newer version while you were editing v1.");
  await alert.getByRole("button", { name: "Save my edits as a copy" }).click();
  await expect(page.getByRole("tab", { name: /^doc \(my edits\)\.txt/ })).toHaveAttribute("aria-selected", "true");
  await expect(activePanel(page).getByTestId("text-preview")).toHaveText("my edits");

  // The original tab moved on to the latest version.
  await page.getByRole("tab", { name: /^doc\.txt/ }).click();
  await expect(activePanel(page).getByRole("status")).toHaveText("Saved your edits as doc (my edits).txt. This tab now shows the latest version.");
  await expect(activePanel(page).getByTestId("text-preview")).toHaveText("their edits");
  await expect(activePanel(page).getByTestId("version-info")).toHaveText(/^v2, /);

  // Reload latest is the other way out of a conflict.
  await edit(page);
  await activePanel(page).getByRole("textbox", { name: "Contents of doc.txt" }).fill("second try");
  await page.request.put(`/api/v1/files/${fileId}/content`, { data: "v3", headers: { "if-match": "2", "content-type": "application/octet-stream" } });
  await activePanel(page).getByRole("button", { name: "Save" }).click();
  await activePanel(page).getByRole("button", { name: "Reload latest" }).click();
  await expect(activePanel(page).getByTestId("text-preview")).toHaveText("v3");
});

test("offers a download instead of a preview above the size limit", async ({ page }) => {
  const dir = unique("big");
  await seedFile(page, `/${dir}/huge.md`, "#".repeat(2 * 1024 * 1024 + 10));
  await openFile(page, `/${dir}/huge.md`);
  await expect(activePanel(page)).toContainText("above the 2 MB preview limit");
  await expect(activePanel(page).getByRole("link", { name: "Download", exact: true })).toHaveAttribute("href", /\/versions\/.+\/content$/);
  await expect(activePanel(page).getByTestId("markdown-preview")).toHaveCount(0);
});

test("a viewer can read but not edit", async ({ page }) => {
  await openWorkbench(page, "Shared Methods");
  await openFile(page, "/protocols/reflow-profile.md");
  await expect(activePanel(page).getByTestId("markdown-preview")).toContainText("Preheat to 150");
  await expect(activePanel(page).getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(activePanel(page).getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
});

async function fileIdOf(page: Page, dir: string, name: string): Promise<string> {
  const root = await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/files`)).json();
  const folder = root.folders.find((f: { name: string }) => f.name === dir);
  const listing = await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/files?folder_id=${folder.id}`)).json();
  return listing.files.find((f: { name: string }) => f.name === name).id;
}
