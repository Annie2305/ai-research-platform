import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, item, openFile, seedFile, unique, workbenchIdOf } from "./helpers";

/**
 * HC-02: below 900 px the workspace shows one pane at a time behind Files/Results/Chat tabs, and secondary header
 * actions move into a "More actions" menu. Crossing the breakpoint or switching panes never remounts pane content.
 * 720 px wide is what a 1440 px desktop shows at 200% browser zoom.
 */

clearPreferencesEachTest();

const COMPACT = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const panes = (page: Page) => page.getByRole("tablist", { name: "Workspace panes", exact: true });
const paneTab = (page: Page, name: "Files" | "Results" | "Chat") => panes(page).getByRole("tab", { name, exact: true });
const viewer = (page: Page) => page.getByTestId("panel-viewer");
const activeFile = (page: Page) => viewer(page).getByRole("tabpanel").and(page.locator(":not([hidden])"));
const threads = (page: Page) => page.getByRole("region", { name: "Chat threads", exact: true });
const composer = (page: Page) => page.getByTestId("panel-chat").getByRole("textbox", { name: "Message", exact: true });

async function horizontalOverflow(page: Page) {
  return page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - innerWidth,
    offscreen: [...document.querySelectorAll("header button, [role=tablist][aria-label='Workspace panes'] [role=tab]")]
      .filter(el => { const r = el.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth + 0.5; })
      .map(el => el.getAttribute("aria-label") ?? el.textContent),
  }));
}

for (const size of [COMPACT, { width: 720, height: 450 }]) {
  test(`keeps every control on screen at ${size.width} px with pane tabs and a More actions menu`, async ({ page }) => {
    await page.setViewportSize(size);
    await seedFile(page, `/${unique("compact")}.txt`, "compact");
    expect(await horizontalOverflow(page)).toEqual({ overflow: 0, offscreen: [] });
    await expect(page.getByRole("button", { name: /^Workbench: / })).toBeVisible();
    await expect(page.getByRole("separator", { name: /^Resize (File Explorer|AI Chat|Chat threads)$/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Hide AI Chat" })).toHaveCount(0);

    // Settings and Library move into the overflow menu; closing a dialog returns focus to the menu button.
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "More actions", exact: true })).toBeFocused();
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Library" }).click();
    await expect(page.getByRole("dialog", { name: "Library" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "More actions", exact: true })).toBeFocused();
  });
}

test("pane tabs expose the active pane, support arrow keys and hide inactive panes from focus and screen readers", async ({ page }) => {
  await page.setViewportSize(COMPACT);
  await seedFile(page, `/${unique("panes")}.txt`, "panes");
  await expect(paneTab(page, "Files")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "Files", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Result Viewer", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "AI Chat", exact: true })).toHaveCount(0);

  await paneTab(page, "Files").focus();
  await page.keyboard.press("ArrowRight");
  await expect(paneTab(page, "Results")).toBeFocused();
  await expect(paneTab(page, "Results")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Result Viewer", exact: true })).toBeVisible();
  await expect(page.getByRole("tree", { name: "Workbench files" })).toHaveCount(0);
  await page.keyboard.press("End");
  await expect(paneTab(page, "Chat")).toHaveAttribute("aria-selected", "true");
  await expect(threads(page)).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(paneTab(page, "Files")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(paneTab(page, "Chat")).toBeFocused();

  // One tab stop for the whole tablist; Tab moves into the active pane, never into a hidden one.
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.closest("[role=tabpanel]")?.id)).toBe("pane-chat");
});

test("opening a file shows Results, and pane switches and breakpoint crossings keep edits, drafts and selection", async ({ page }) => {
  await page.setViewportSize(COMPACT);
  const name = `${unique("retained")}.txt`;
  const workbenchId = await seedFile(page, `/${name}`, "original");
  const session = await page.request.post("/api/v1/sessions", { data: { workbench_id: workbenchId } });
  const { id } = await session.json();
  const title = unique("Compact chat");
  await page.request.patch(`/api/v1/sessions/${id}`, { data: { title } });
  await page.reload();
  expect(workbenchIdOf(page)).toBe(workbenchId);

  await openFile(page, `/${name}`);
  await expect(paneTab(page, "Results")).toHaveAttribute("aria-selected", "true");
  await activeFile(page).getByRole("button", { name: "Edit", exact: true }).click();
  const editor = activeFile(page).getByRole("textbox", { name: `Contents of ${name}`, exact: true });
  await editor.fill("unsaved compact edit");

  await paneTab(page, "Chat").click();
  await threads(page).getByRole("button").filter({ has: page.getByText(title, { exact: true }) }).click();
  await composer(page).fill("unsent compact question");

  await paneTab(page, "Files").click();
  await expect(item(page, name)).toHaveAttribute("aria-selected", "true");
  await paneTab(page, "Results").click();
  await expect(editor).toHaveValue("unsaved compact edit");

  await page.setViewportSize(DESKTOP);
  await expect(panes(page)).toHaveCount(0);
  await expect(page.getByRole("separator", { name: "Resize AI Chat" })).toBeVisible();
  await expect(editor).toHaveValue("unsaved compact edit");
  await expect(composer(page)).toHaveValue("unsent compact question");
  await expect(item(page, name)).toHaveAttribute("aria-selected", "true");
  // Desktop shows Settings as a header button again, and closing the dialog returns focus to it.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeFocused();

  await editor.fill("edited on desktop");
  await page.setViewportSize(COMPACT);
  await expect(paneTab(page, "Results")).toHaveAttribute("aria-selected", "true");
  await expect(editor).toHaveValue("edited on desktop");
  await paneTab(page, "Chat").click();
  await expect(composer(page)).toHaveValue("unsent compact question");
});

test("desktop panes keep practical minimum widths while resizing", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await seedFile(page, `/${unique("minimums")}.txt`, "minimums");
  await page.getByRole("separator", { name: "Resize File Explorer" }).focus();
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowRight");
  const viewerWidth = (await viewer(page).boundingBox())!.width;
  expect(viewerWidth).toBeGreaterThanOrEqual(319);
  await page.getByRole("separator", { name: "Resize AI Chat" }).focus();
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowLeft");
  expect((await viewer(page).boundingBox())!.width).toBeGreaterThanOrEqual(319);
  const explorerWidth = (await page.getByTestId("panel-explorer").boundingBox())!.width;
  expect(explorerWidth === 0 || explorerWidth >= 179).toBe(true);
});

test("compact fullscreen keeps focus inside the Result Viewer", async ({ page }) => {
  await page.setViewportSize(COMPACT);
  await seedFile(page, `/${unique("fullscreen")}.txt`, "fullscreen");
  await paneTab(page, "Results").click();
  await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Result Viewer", exact: true })).toHaveAttribute("aria-modal", "true");
  await expect(panes(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(0);
  for (const key of ["Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Fullscreen", exact: true })).toBeFocused();
  await expect(paneTab(page, "Results")).toHaveAttribute("aria-selected", "true");
});
