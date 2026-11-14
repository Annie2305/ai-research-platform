import { expect, test, type Locator, type Page } from "@playwright/test";
import { unique } from "./helpers";

/**
 * Phase 1 slice 2: three-column layout (PR-6.1, PR-6.2) and Workbench Switcher (PR-1.1, PR-1.4, AC-01).
 * Tests check what a user sees, never component internals.
 */

async function widthShare(page: Page, panel: Locator): Promise<number> {
  const box = await panel.boundingBox();
  const vw = page.viewportSize()!.width;
  return box ? (box.width / vw) * 100 : 0;
}

const explorer = (page: Page) => page.getByTestId("panel-explorer");
const viewer = (page: Page) => page.getByTestId("panel-viewer");
const chat = (page: Page) => page.getByTestId("panel-chat");

async function openFirstWorkbench(page: Page) {
  await page.goto("/");
  await page.waitForURL(/\/w\/[0-9a-f-]+$/);
  await expect(page.getByRole("button", { name: /^Workbench: / })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  // Start every test from default browser preferences.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("arp:e2e-cleared")) {
      localStorage.clear();
      sessionStorage.setItem("arp:e2e-cleared", "1");
    }
  });
});

test.describe("three-column layout", () => {
  test("opens a workbench with Explorer 20% · Viewer 45% · Chat 35%", async ({ page }) => {
    await openFirstWorkbench(page);
    expect(await widthShare(page, explorer(page))).toBeCloseTo(20, 0);
    expect(await widthShare(page, viewer(page))).toBeCloseTo(45, 0);
    expect(await widthShare(page, chat(page))).toBeCloseTo(35, 0);
  });

  test("collapses and restores the File Explorer and AI Chat", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: "Collapse File Explorer" }).click();
    await expect.poll(() => widthShare(page, explorer(page))).toBeLessThan(1);
    await page.getByRole("button", { name: "Show File Explorer" }).click();
    await expect.poll(() => widthShare(page, explorer(page))).toBeGreaterThan(10);

    await page.getByRole("button", { name: "Hide AI Chat" }).click();
    await expect.poll(() => widthShare(page, chat(page))).toBeLessThan(1);
    await page.getByRole("button", { name: "Show AI Chat" }).click();
    await expect.poll(() => widthShare(page, chat(page))).toBeGreaterThan(15);
  });

  test("resizes panels with the keyboard on a separator", async ({ page }) => {
    await openFirstWorkbench(page);
    const before = await widthShare(page, explorer(page));
    await page.getByRole("separator", { name: "Resize File Explorer" }).focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(() => widthShare(page, explorer(page))).toBeGreaterThan(before + 2);
  });

  test("remembers the layout in this browser after a reload (PR-6.2)", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: "Hide AI Chat" }).click();
    await expect.poll(() => widthShare(page, chat(page))).toBeLessThan(1);
    await page.reload();
    await expect(page.getByRole("button", { name: /^Workbench: / })).toBeVisible();
    await expect.poll(() => widthShare(page, chat(page))).toBeLessThan(1);
    await expect(page.getByRole("button", { name: "Show AI Chat" })).toBeVisible();
  });

  test("shows the Result Viewer fullscreen and exits with Escape", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: "Fullscreen" }).click();
    await expect.poll(() => widthShare(page, viewer(page))).toBeGreaterThan(99);
    const box = await viewer(page).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(page.viewportSize()!.height - 1);
    await expect(page.getByRole("dialog", { name: "Result Viewer", exact: true })).toHaveAttribute("aria-modal", "true");
    await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeFocused();
    // With no file open, the exit control is the only tab stop in the viewer.
    for (const key of ["Tab", "Shift+Tab", "Tab"]) {
      await page.keyboard.press(key);
      await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeFocused();
    }
    await expect(page.getByRole("button", { name: /^Workbench: / })).toHaveCount(0);
    await expect(page.getByRole("separator", { name: "Resize AI Chat" })).toHaveCount(0);
    // Even programmatic focus cannot reach the inert background.
    await page.getByRole("separator", { name: "Resize AI Chat", includeHidden: true }).evaluate(el => (el as HTMLElement).focus());
    await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect.poll(() => widthShare(page, viewer(page))).toBeCloseTo(45, 0);
    await expect(page.getByRole("button", { name: "Fullscreen", exact: true })).toBeFocused();
    await expect(page.getByRole("button", { name: /^Workbench: / })).toBeVisible();
    await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
    await page.getByRole("button", { name: "Exit fullscreen" }).click();
    await expect(page.getByRole("button", { name: "Fullscreen", exact: true })).toBeFocused();
  });
});

test.describe("workbench switcher", () => {
  test("lists only my workbenches with my role, and switches between them", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: /^Workbench: / }).click();
    const items = page.getByRole("menuitem");
    await expect(items.filter({ hasText: /^CoWoS-AP6/ })).toContainText("Owner");
    await expect(items.filter({ hasText: /^Shared Methods/ })).toContainText("Viewer");
    await expect(items.filter({ hasText: /^CoWoS-AP3/ })).toHaveCount(0); // not a member (AC-01)

    await items.filter({ hasText: /^Shared Methods/ }).click();
    await expect(page.getByRole("button", { name: "Workbench: Shared Methods" })).toBeVisible();
    await expect(page.getByTestId("current-role")).toHaveText("viewer");
  });

  test("creates a workbench and opens it as owner", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: /^Workbench: / }).click();
    await page.getByRole("menuitem", { name: "Create workbench…" }).click();
    const name = unique("E2E Created Workbench");
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("button", { name: `Workbench: ${name}` })).toBeVisible();
    await expect(page.getByTestId("current-role")).toHaveText("owner");
  });

  test("renames the current workbench without changing its URL ID", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: /^Workbench: / }).click();
    await page.getByRole("menuitem", { name: "Create workbench…" }).click();
    const before = unique("Before Rename");
    const after = unique("After Rename");
    await page.getByLabel("Name", { exact: true }).fill(before);
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("button", { name: `Workbench: ${before}` })).toBeVisible();
    const urlBefore = page.url();

    await page.getByRole("button", { name: `Workbench: ${before}` }).click();
    await page.getByRole("menuitem", { name: "Rename current workbench…" }).click();
    await page.getByLabel("Name", { exact: true }).fill(after);
    await page.getByRole("button", { name: "Rename" }).click();
    await expect(page.getByRole("button", { name: `Workbench: ${after}` })).toBeVisible();
    expect(page.url()).toBe(urlBefore);
  });

  test("rejects an empty name inline", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: /^Workbench: / }).click();
    await page.getByRole("menuitem", { name: "Create workbench…" }).click();
    await page.getByLabel("Name", { exact: true }).fill("   ");
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("alert")).toHaveText("Enter a name.");
  });

  test("doesn't offer rename to a viewer (PR-1.4)", async ({ page }) => {
    await openFirstWorkbench(page);
    await page.getByRole("button", { name: /^Workbench: / }).click();
    await page.getByRole("menuitem").filter({ hasText: /^Shared Methods/ }).click();
    await page.getByRole("button", { name: "Workbench: Shared Methods" }).click();
    await expect(page.getByRole("menuitem", { name: "Rename current workbench…" })).toHaveCount(0);
  });

  test("shows not-found for an inaccessible or unknown workbench", async ({ page }) => {
    await page.goto("/w/00000000-0000-0000-0000-000000000000");
    await expect(page.getByRole("heading", { name: "Workbench not found" })).toBeVisible();
  });
});

test("theme covers the explorer and chat and survives reload", async ({ page }) => {
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Dark mode", exact: true });
  await expect(toggle).toBeVisible();
  const colors = () => page.evaluate(() => ["panel-explorer", "panel-chat"].map(id => getComputedStyle(document.querySelector(`[data-testid="${id}"]`)!).color));
  const before = await colors();
  await toggle.click();
  await expect.poll(colors).not.toEqual(before);
  const pressed = await toggle.getAttribute("aria-pressed");
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", pressed!);
});
