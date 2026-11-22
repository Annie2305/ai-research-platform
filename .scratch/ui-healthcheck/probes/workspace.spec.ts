import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { openWorkbench, seedFile, item, runAction, unique } from "../../../tests/e2e/helpers";
import { writeFile } from "node:fs/promises";

// Unresolved findings reproduce audit observations. The fullscreen probe now checks
// the HC-01 fix; the last probe checks the HC-05 (slow upload) and HC-07 (Explorer search field) fixes. No real API or provider is involved.
async function evidence(page: Page, info: TestInfo, data: unknown) {
  await writeFile(info.outputPath("observation.json"), JSON.stringify(data, null, 2));
  await page.screenshot({ path: info.outputPath("screen.png") });
}

test("fullscreen keyboard scope", async ({ page }, info) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
  await page.keyboard.press("Tab");
  const focus = await page.evaluate(() => ({
    name: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
    insideViewer: !!document.activeElement?.closest('[data-testid="panel-viewer"]'),
    backgroundInert: !!document.querySelector('header[inert]'),
  }));
  expect(focus.insideViewer).toBe(true);
  expect(focus.backgroundInert).toBe(true);
  await evidence(page, info, focus);
});

test("compact workspace geometry", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWorkbench(page, "CoWoS-AP6");
  const geometry = await page.evaluate(() => ({
    viewport: innerWidth, documentWidth: document.documentElement.scrollWidth,
    header: [...document.querySelectorAll('header button')].map(button => {
      const rect = button.getBoundingClientRect();
      return { name: button.getAttribute("aria-label") ?? button.textContent, x: rect.x, right: rect.right };
    }),
    panels: [...document.querySelectorAll('[data-testid^="panel-"]')].map(panel => ({ name: panel.getAttribute("data-testid"), width: panel.getBoundingClientRect().width })),
  }));
  // HC-02 fixed: one pane at a time behind Files/Results/Chat tabs; secondary actions sit in a More actions menu.
  expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewport);
  expect(geometry.header.filter(button => button.x < 0 || button.right > geometry.viewport)).toEqual([]);
  await expect(page.getByRole("tablist", { name: "Workspace panes", exact: true })).toBeVisible();
  await evidence(page, info, { ...geometry, compactPanes: true });
});

test("configuration draft dismissal", async ({ page }, info) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const field = page.getByLabel("Instructions", { exact: true });
  await expect(field).toBeVisible();
  await field.fill("Unpublished audit instructions");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  // HC-03 fixed: the unsaved draft is kept in memory and restored on reopen.
  await expect(field).toHaveValue("Unpublished audit instructions");
  await evidence(page, info, { entered: "Unpublished audit instructions", reopened: await field.inputValue(), draftRetained: true });
});

test("chat draft switching", async ({ page }, info) => {
  await openWorkbench(page, "CoWoS-AP6");
  const threads = page.getByRole("region", { name: "Threads", exact: true });
  const created = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/v1/sessions"));
  await threads.getByRole("button", { name: "New chat", exact: true }).click();
  const first = await (await created).json();
  await page.request.patch(`/api/v1/sessions/${first.id}`, { data: { title: "Audit draft source" } });
  const composer = page.getByLabel("Message", { exact: true });
  await composer.fill("Unsent research question");
  await threads.getByRole("button", { name: "New chat", exact: true }).click();
  await threads.getByRole("button", { name: /^Audit draft source/ }).click();
  // HC-04 fixed: the first chat's draft is restored after creating and leaving another chat.
  await expect(composer).toHaveValue("Unsent research question");
  const labels = await threads.getByRole("button").allTextContents();
  await evidence(page, info, { entered: "Unsent research question", composerAfterReturning: await composer.inputValue(), threadButtons: labels, draftPersistenceInCode: true });
});

test("slow upload feedback and delete recovery", async ({ page }, info) => {
  const file = `${unique("audit")}.txt`;
  await seedFile(page, `/${file}`, "Audit synthetic text");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/workbenches/*/files", async route => {
    if (route.request().method() === "POST") await gate;
    await route.fallback();
  });
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload file", exact: true }).click();
  await (await chooserPromise).setFiles({ name: `${unique("pending")}.txt`, mimeType: "text/plain", buffer: Buffer.from("Synthetic pending upload") });
  // HC-05 fixed: the button says "Uploading…", a polite status names the file and destination, and an indeterminate bar shows.
  await expect(page.getByRole("button", { name: "Uploading…", exact: true })).toBeDisabled();
  await expect(page.getByRole("status").filter({ hasText: /^Uploading file 1 of 1 to \/ in CoWoS-AP6: pending-.+\.txt…$/ })).toHaveCount(1);
  const duringUpload = { statusMessages: await page.getByRole("status").allTextContents(), progressIndicators: await page.getByRole("progressbar").count(), label: await page.getByRole("button", { name: "Uploading…", exact: true }).textContent() };
  expect(duringUpload.progressIndicators).toBe(1);
  release();
  await expect(page.getByRole("button", { name: "Upload file", exact: true })).toBeEnabled();
  await item(page, file).click();
  await runAction(page, "Delete…");
  await page.getByRole("dialog", { name: "Delete file?", exact: true }).getByRole("button", { name: "Delete file", exact: true }).click();
  await expect(item(page, file)).toHaveCount(0);
  // HC-07 fixed: the Explorer has one scoped name/path search field.
  const searchFields = page.getByRole("region", { name: "File Explorer", exact: true }).getByRole("combobox", { name: "Search by name or path", exact: true });
  await expect(searchFields).toHaveCount(1); // polls: the closing delete dialog hides the page from the accessibility tree briefly
  const searchFieldsInExplorer = await searchFields.count();
  await evidence(page, info, { duringUpload, undoButtonsAfterDelete: await page.getByRole("button", { name: /undo|trash|recently deleted/i }).count(), searchFieldsInExplorer });
});
