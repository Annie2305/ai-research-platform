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
  await expect(second.getByLabel("Workbench prompt", { exact: true })).toBeVisible();
  await dialog.getByLabel("Workbench prompt", { exact: true }).fill("Research carefully.");
  await dialog.getByRole("button", { name: "Save new version" }).click();
  await expect(dialog.getByText("Configuration saved.", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Version history" })).toContainText("Version");
  await second.getByRole("button", { name: "Save new version" }).click();
  await expect(second.getByRole("button", { name: "Reload settings" })).toBeVisible();
  await second.getByRole("button", { name: "Reload settings" }).click();
  await expect(second.getByLabel("Workbench prompt", { exact: true })).toHaveValue("Research carefully.");
  await second.close();
});

test("viewer settings are read-only", async ({ page }) => {
  await openWorkbench(page, "Shared Methods");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByLabel("Model", { exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Save new version" })).toHaveCount(0);
  const id = new URL(page.url()).pathname.split("/").pop();
  const response = await page.request.put(`/api/v1/workbenches/${id}/agent-config`, { headers: { "if-match": '"1"' }, data: { model: { catalog_entry_id: "01900000-0000-7000-8000-000000000040" }, parameters: {}, tools: [], skills: [] } });
  expect(response.status()).toBe(403);
});

test("invalid token limit shows the model problem beside its field", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByLabel("Maximum output tokens", { exact: true }).fill("999999999");
  await page.getByRole("button", { name: "Save new version" }).click();
  await expect(page.getByLabel("Maximum output tokens", { exact: true }).locator("..").getByRole("alert")).toContainText("max_output_tokens");
});
