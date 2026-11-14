import { expect, test } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, openFile, seedFile, unique } from "./helpers";

clearPreferencesEachTest();

test("dirty viewer tabs require confirmation before workbench switch or creation", async ({ page }) => {
  const dir = unique("dirty-navigation");
  await seedFile(page, `/${dir}/edited.txt`, "original");
  await apiUpload(page, `/${dir}/clean.txt`, "clean");
  await page.reload();
  await openFile(page, `/${dir}/edited.txt`);
  const panel = page.getByRole("tabpanel", { name: /^edited\.txt( unsaved changes)?$/ });
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.getByRole("textbox", { name: "Contents of edited.txt", exact: true }).fill("unsaved draft");
  await openFile(page, `/${dir}/clean.txt`); // inactive dirty tabs also count
  const originalUrl = page.url();
  const confirmation = page.getByRole("dialog", { name: "Discard unsaved changes?", exact: true });
  await page.getByRole("button", { name: "Workbench: CoWoS-AP6", exact: true }).click();
  await page.getByRole("menuitem", { name: "Shared Methods Viewer", exact: true }).click();
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(page).toHaveURL(originalUrl);
  await page.getByRole("tab", { name: "edited.txt unsaved changes", exact: true }).click();
  await expect(panel.getByRole("textbox", { name: "Contents of edited.txt", exact: true })).toHaveValue("unsaved draft");

  const createdName = unique("confirmed-workbench");
  await page.getByRole("button", { name: "Workbench: CoWoS-AP6", exact: true }).click();
  await page.getByRole("menuitem", { name: "Create workbench…", exact: true }).click();
  const create = page.getByRole("dialog", { name: "Create workbench", exact: true });
  await create.getByRole("textbox", { name: "Name", exact: true }).fill(createdName);
  await create.getByRole("button", { name: "Create", exact: true }).click();
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(page).toHaveURL(originalUrl);
  await expect(panel.getByRole("textbox", { name: "Contents of edited.txt", exact: true })).toHaveValue("unsaved draft");
  const workbenches = await (await page.request.get("/api/v1/workbenches")).json();
  expect(workbenches.items.some((w: { name: string }) => w.name === createdName)).toBe(false);

  await page.getByRole("button", { name: "Workbench: CoWoS-AP6", exact: true }).click();
  await page.getByRole("menuitem", { name: "Shared Methods Viewer", exact: true }).click();
  await confirmation.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page.getByRole("button", { name: "Workbench: Shared Methods", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "edited.txt", exact: true })).toHaveCount(0);
});
