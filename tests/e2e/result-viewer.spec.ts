import { expect, test, type Page } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, item, openFile, openWorkbench, seedFile, unique, workbenchIdOf } from "./helpers";

/**
 * Ticket 03: Result Viewer tabs and editable text formats (PR-4.1, PR-4.2, PR-4.4, PR-4.5).
 */

clearPreferencesEachTest();

const XSS_MARKER = "ARP_XSS_EXECUTED";
const viewer = (page: Page) => page.getByTestId("panel-viewer");
const activePanel = (page: Page) => viewer(page).getByRole("tabpanel").and(page.locator(":not([hidden])"));

test("opens several files in tabs and keeps unsaved edits when switching tabs", async ({ page }) => {
  const dir = unique("tabs");
  await seedFile(page, `/${dir}/a.txt`, "alpha");
  await apiUpload(page, `/${dir}/b.txt`, "beta");
  await page.reload();

  await openFile(page, `/${dir}/a.txt`);
  const editorA = activePanel(page).getByRole("textbox", { name: "Contents of a.txt" });
  await expect(editorA).toHaveValue("alpha");
  await editorA.fill("alpha edited");
  await expect(page.getByRole("tab", { name: "a.txt unsaved changes" })).toBeVisible();

  await openFile(page, `/${dir}/b.txt`);
  await expect(activePanel(page).getByRole("textbox", { name: "Contents of b.txt" })).toHaveValue("beta");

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
  await expect(panel.getByRole("textbox", { name: "Row 51, sample_id" })).toHaveValue("S-51");
  await panel.getByRole("button", { name: "Previous page" }).click();

  await panel.getByRole("textbox", { name: "Row 2, temperature_c" }).fill("999");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByRole("status")).toHaveText("Saved as v2.");
  await expect(panel.getByTestId("version-info")).toHaveText(/^v2, /);
  await expect(item(page, "runs.csv")).toContainText(/v2$/); // the explorer refreshed

  const saved = await page.request.get(`/api/v1/files/${await fileIdOf(page, dir, "runs.csv")}/content`);
  expect((await saved.text()).split("\n")[2]).toBe("S-2,999");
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
  await activePanel(page).getByRole("button", { name: "Edit source" }).click();
  await expect(activePanel(page).getByRole("textbox", { name: "Source of readme.md" })).toHaveValue(/<script>/);
  await activePanel(page).getByRole("button", { name: "Preview" }).click();
  await expect(preview.locator("script")).toHaveCount(0);
});

test("a stale save shows a version conflict with reload and save-as-copy", async ({ page }) => {
  const dir = unique("conflict");
  await seedFile(page, `/${dir}/doc.txt`, "base");
  await openFile(page, `/${dir}/doc.txt`);
  const panel = activePanel(page);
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
  await expect(activePanel(page).getByRole("textbox", { name: "Contents of doc (my edits).txt" })).toHaveValue("my edits");

  // The original tab moved on to the latest version.
  await page.getByRole("tab", { name: /^doc\.txt/ }).click();
  await expect(activePanel(page).getByRole("status")).toHaveText("Saved your edits as doc (my edits).txt. This tab now shows the latest version.");
  await expect(activePanel(page).getByRole("textbox", { name: "Contents of doc.txt" })).toHaveValue("their edits");
  await expect(activePanel(page).getByTestId("version-info")).toHaveText(/^v2, /);

  // Reload latest is the other way out of a conflict.
  await activePanel(page).getByRole("textbox", { name: "Contents of doc.txt" }).fill("second try");
  await page.request.put(`/api/v1/files/${fileId}/content`, { data: "v3", headers: { "if-match": "2", "content-type": "application/octet-stream" } });
  await activePanel(page).getByRole("button", { name: "Save" }).click();
  await activePanel(page).getByRole("button", { name: "Reload latest" }).click();
  await expect(activePanel(page).getByRole("textbox", { name: "Contents of doc.txt" })).toHaveValue("v3");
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
  await expect(activePanel(page).getByRole("button", { name: "Edit source" })).toHaveCount(0);
});

async function fileIdOf(page: Page, dir: string, name: string): Promise<string> {
  const root = await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/files`)).json();
  const folder = root.folders.find((f: { name: string }) => f.name === dir);
  const listing = await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/files?folder_id=${folder.id}`)).json();
  return listing.files.find((f: { name: string }) => f.name === name).id;
}
