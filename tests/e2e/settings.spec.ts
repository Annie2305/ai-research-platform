import { test, expect } from "@playwright/test";
import { openWorkbench } from "./helpers";

test("owner saves a configuration, sees history and resolves a conflict", async ({ page, context }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Model", { exact: true })).toBeVisible();
  const second = await context.newPage();
  await second.goto(page.url());
  await second.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(second.getByLabel("Instructions", { exact: true })).toBeVisible();
  await dialog.getByLabel("Instructions", { exact: true }).fill("Research carefully.");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByText("Settings saved.", { exact: true })).toBeVisible();
  await dialog.getByText("Saved changes", { exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Saved changes" })).toContainText("Revision");
  await second.getByLabel("Instructions", { exact: true }).fill("My concurrent edit.");
  await second.getByRole("button", { name: "Save changes" }).click();
  await expect(second.getByRole("button", { name: "Reload settings" })).toBeVisible();
  await second.getByRole("button", { name: "Reload settings" }).click();
  await expect(second.getByLabel("Instructions", { exact: true })).toHaveValue("Research carefully.");
  await second.close();
});

test("viewer settings are read-only", async ({ page }) => {
  await openWorkbench(page, "Shared Methods");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByLabel("Model", { exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Save changes" })).toHaveCount(0);
  const id = new URL(page.url()).pathname.split("/").pop();
  const response = await page.request.put(`/api/v1/workbenches/${id}/agent-config`, { headers: { "if-match": '"1"' }, data: { model: { catalog_entry_id: "01900000-0000-7000-8000-000000000040" }, parameters: {}, tools: [], skills: [] } });
  expect(response.status()).toBe(403);
});

test("invalid token limit shows the model problem beside its field", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByText("Advanced response settings", { exact: true }).click();
  await page.getByLabel("Response limit (tokens)", { exact: true }).fill("999999999");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByLabel("Response limit (tokens)", { exact: true }).locator("..").getByRole("alert")).toContainText("max_output_tokens");
});

test("everyday settings hide technical controls and explain saved revisions without duplicating Library", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(dialog.getByLabel("Instructions", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Response limit (tokens)", { exact: true })).toBeHidden();
  await expect(dialog.getByLabel("Reasoning effort", { exact: true })).toBeHidden();
  await expect(dialog.getByText(/Current version:/)).toHaveCount(0);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("region", { name: "Library configuration" })).toHaveCount(0);
  await dialog.getByText("Saved changes", { exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Saved changes" })).toContainText("Past runs keep the setup they used");
  await dialog.getByText("Advanced response settings", { exact: true }).click();
  await expect(dialog.getByLabel("Response limit (tokens)", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Reasoning effort", { exact: true })).toBeVisible();
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), dark);
    const frames = await dialog.locator("input, textarea, select").evaluateAll(controls => controls.map(control => {
      const style = getComputedStyle(control);
      return { border: style.borderColor, width: style.borderWidth, radius: style.borderRadius, background: style.backgroundColor };
    }));
    expect(frames).toHaveLength(4);
    expect(frames.every(frame => JSON.stringify(frame) === JSON.stringify(frames[0]))).toBe(true);
  }
});

for (const width of [390, 720]) test(`Settings save actions remain visible at ${width}px while content scrolls`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 450 });
  await openWorkbench(page, "CoWoS-AP6");
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByLabel("Instructions", { exact: true }).fill("Use SI units and state assumptions.");
  await dialog.getByText("Advanced response settings", { exact: true }).click();
  const effort = dialog.getByLabel("Reasoning effort", { exact: true });
  await effort.focus();
  const footer = dialog.getByRole("contentinfo", { name: "Settings save", exact: true });
  const save = dialog.getByRole("button", { name: "Save changes", exact: true });
  await expect(save).toBeInViewport();
  const fieldBox = await effort.boundingBox(), footerBox = await footer.boundingBox();
  expect(fieldBox!.y + fieldBox!.height).toBeLessThanOrEqual(footerBox!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  await page.keyboard.press("Tab");
  await expect(dialog.getByText("Saved changes", { exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Discard changes", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(save).toBeFocused();
});
