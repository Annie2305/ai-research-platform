import { expect, test, type Locator, type Page } from "@playwright/test";
import { openWorkbench } from "./helpers";

/**
 * HC-08: the Library's draft status and save actions sit in a footer below the scrolling catalogue/review,
 * so they stay visible and keyboard-reachable with a long catalogue, at compact sizes and at 200% zoom.
 */

const common = { scope: "platform", owner_workbench_id: null, status: "approved", forked_from: null, description: "Long catalogue fixture" };
const skills = Array.from({ length: 30 }, (_, i) => ({ ...common, item_id: `skill-long-${i}`, skill_id: `skill-long-${i}`, kind: "skill", name: `Long skill ${String(i).padStart(2, "0")}`, version: "1.0.0", body_md: "Use evidence.", allowed_tools: [], text_resources: {} }));

async function fixture(page: Page, role: "owner" | "editor" | "viewer" = "owner") {
  await page.route("**/api/v1/workbenches/*", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), my_role: role } });
  });
  await page.route("**/api/v1/workbenches/*/library/items", route => route.fulfill({ json: { items: skills } }));
  await page.route("**/api/v1/workbenches/*/agent-config/bundle-updates", route => route.fulfill({ json: { items: [] } }));
  await openWorkbench(page, "CoWoS-AP6");
  // Below 900 px the Library action lives in More actions (HC-02).
  if (page.viewportSize()!.width < 900) {
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Library" }).click();
  } else await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Library", exact: true });
  await expect(dialog.getByRole("article", { name: "Long skill 29 1.0.0", exact: true })).toBeAttached();
  return dialog;
}

const footer = (dialog: Locator) => dialog.locator('footer[aria-label="Configuration save"]');
const saveButton = (dialog: Locator) => footer(dialog).getByRole("button", { name: "Save configuration", exact: true });

/** The element lies fully inside the viewport and inside the dialog. */
async function onScreen(page: Page, dialog: Locator, target: Locator) {
  const [box, frame, viewport] = [await target.boundingBox(), await dialog.boundingBox(), page.viewportSize()!];
  expect(box && frame).toBeTruthy();
  expect(box!.y).toBeGreaterThanOrEqual(Math.max(0, frame!.y) - 0.5);
  expect(box!.y + box!.height).toBeLessThanOrEqual(Math.min(viewport.height, frame!.y + frame!.height) + 0.5);
}

test("owner footer stays visible over a long catalogue and shows each save state", async ({ page }) => {
  const dialog = await fixture(page);
  const state = footer(dialog).locator("#library-save-state");
  await expect(state).toContainText("· No unsaved changes");
  await expect(saveButton(dialog)).toBeDisabled();
  await expect(saveButton(dialog)).toHaveAttribute("aria-describedby", "library-save-state");

  // Scrolling the catalogue to its end never moves the footer off screen.
  const last = dialog.getByLabel("Enable Long skill 29 1.0.0", { exact: true });
  await last.scrollIntoViewIfNeeded();
  await onScreen(page, dialog, saveButton(dialog));
  await last.check();
  await expect(state).toContainText("· Unsaved draft");
  await expect(saveButton(dialog)).toBeEnabled();
  await dialog.getByLabel("Enable Long skill 00 1.0.0", { exact: true }).scrollIntoViewIfNeeded();
  await onScreen(page, dialog, saveButton(dialog));

  // Saving, then a failed save keeps the draft and says so beside the actions.
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let attempt = 0;
  await page.route("**/api/v1/workbenches/*/agent-config", async route => {
    if (route.request().method() !== "PUT") return route.fallback();
    attempt++;
    if (attempt === 1) { await pending; return route.fulfill({ status: 503, json: { code: "service_unavailable", message: "Try again.", request_id: "fixture" } }); }
    // The mock doesn't know the fixture skills, so answer the retry as a successful save of the sent draft.
    const current = await (await route.fetch({ method: "GET", postData: undefined })).json();
    return route.fulfill({ status: 201, json: { ...current, version: current.version + 1, snapshot: { ...current.snapshot, ...route.request().postDataJSON() } } });
  });
  await saveButton(dialog).click();
  await expect(footer(dialog).getByRole("status")).toHaveText("Saving configuration…");
  await expect(state).toContainText("· Saving…");
  await expect(saveButton(dialog)).toBeDisabled();
  release();
  await expect(footer(dialog).getByRole("alert")).toContainText("service_unavailable");
  await expect(state).toContainText("· Unsaved draft · Save failed");
  await expect(last).toBeChecked();

  // Retrying succeeds: explicit save only, success announced, state back to saved.
  await saveButton(dialog).click();
  await expect(footer(dialog).getByRole("status")).toHaveText("Configuration saved.");
  await expect(state).toContainText("· Saved");
  await expect(state).not.toContainText("Unsaved draft");
  await expect(footer(dialog).getByRole("alert")).toHaveCount(0);
  await expect(saveButton(dialog)).toBeDisabled();
  expect(attempt).toBe(2);
});

test("a version conflict disables save and offers reload in the footer", async ({ page }) => {
  const dialog = await fixture(page);
  await page.route("**/api/v1/workbenches/*/agent-config", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 409, json: { code: "version_conflict", message: "Configuration changed. Reload before saving.", request_id: "fixture" } })
    : route.fallback());
  await dialog.getByLabel("Enable Long skill 15 1.0.0", { exact: true }).check();
  await saveButton(dialog).click();
  await expect(footer(dialog).getByRole("alert")).toContainText("version_conflict");
  await expect(footer(dialog).locator("#library-save-state")).toContainText("· Version conflict: reload to continue");
  await expect(saveButton(dialog)).toBeDisabled();
  await footer(dialog).getByRole("button", { name: "Reload Library", exact: true }).click();
  await expect(dialog.getByLabel("Enable Long skill 15 1.0.0", { exact: true })).not.toBeChecked();
  await expect(footer(dialog).locator("#library-save-state")).toContainText("· No unsaved changes");
});

for (const size of [{ width: 390, height: 844 }, { width: 720, height: 450 }]) test(`footer is reachable by keyboard and never covers focus at ${size.width}×${size.height}`, async ({ page }) => {
  await page.setViewportSize(size);
  const dialog = await fixture(page);
  const last = dialog.getByLabel("Enable Long skill 29 1.0.0", { exact: true });
  await last.focus();
  await page.keyboard.press("Space");
  await expect(last).toBeChecked();
  // The focused checkbox is scrolled into view above the footer, not hidden behind it.
  const [focused, bar] = [await last.boundingBox(), await footer(dialog).boundingBox()];
  expect(focused!.y + focused!.height).toBeLessThanOrEqual(bar!.y + 0.5);
  await onScreen(page, dialog, saveButton(dialog));
  // Tab order runs from the catalogue into the footer's actions.
  for (let i = 0; i < 40 && !(await saveButton(dialog).evaluate(el => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(saveButton(dialog)).toBeFocused();
  await onScreen(page, dialog, saveButton(dialog));
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

for (const role of ["editor", "viewer"] as const) test(`${role} footer shows read-only state without save actions`, async ({ page }) => {
  const dialog = await fixture(page, role);
  await expect(footer(dialog)).toContainText(role === "editor" ? "an owner must save the configuration" : "· Read-only");
  await expect(footer(dialog).getByRole("button")).toHaveCount(0);
  await expect(dialog.getByLabel("Enable Long skill 00 1.0.0", { exact: true })).toBeDisabled();
});
