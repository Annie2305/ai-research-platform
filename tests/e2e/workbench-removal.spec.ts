import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, openWorkbench, unique } from "./helpers";

clearPreferencesEachTest();

async function create(page: Page) {
  await page.goto("/");
  const response = await page.request.post("/api/v1/workbenches", { data: { name: unique("研究工作台") } });
  expect(response.status()).toBe(201);
  const workbench = await response.json();
  await page.goto(`/w/${workbench.id}`);
  await page.getByRole("button", { name: `Workbench: ${workbench.name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete current workbench…", exact: true }).click();
  return workbench as { id: string; name: string };
}

test("owner confirms the name, can cancel, and removal navigates to another accessible workbench", async ({ page }) => {
  const workbench = await create(page);
  const dialog = page.getByRole("dialog", { name: "Delete workbench?", exact: true });
  const remove = dialog.getByRole("button", { name: "Delete workbench", exact: true });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Workbench name to confirm deletion", { exact: true }).fill("wrong name");
  await expect(remove).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await page.request.get(`/api/v1/workbenches/${workbench.id}`)).status()).toBe(200);
  await page.getByRole("button", { name: `Workbench: ${workbench.name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete current workbench…", exact: true }).click();
  await dialog.getByLabel("Workbench name to confirm deletion", { exact: true }).fill(workbench.name);
  await remove.click();
  await expect(page).not.toHaveURL(new RegExp(`/w/${workbench.id}$`));
  await expect(page.getByRole("button", { name: /^Workbench: / })).toBeVisible();
  expect((await page.request.get(`/api/v1/workbenches/${workbench.id}`)).status()).toBe(404);
  const listed = await (await page.request.get("/api/v1/workbenches")).json();
  expect(listed.items.some((item: { id: string }) => item.id === workbench.id)).toBe(false);
});

test("viewer has no deletion action and the API rejects direct deletion", async ({ page }) => {
  await openWorkbench(page, "Shared Methods");
  await page.getByRole("button", { name: "Workbench: Shared Methods", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Delete current workbench…", exact: true })).toHaveCount(0);
  const id = new URL(page.url()).pathname.split("/").pop();
  expect((await page.request.delete(`/api/v1/workbenches/${id}`)).status()).toBe(403);
});

test("active-run deletion error keeps the workbench and offers a clear recovery message", async ({ page }) => {
  const workbench = await create(page);
  await page.route(`**/api/v1/workbenches/${workbench.id}`, route => route.request().method() === "DELETE"
    ? route.fulfill({ status: 409, json: { code: "run_active", message: "Wait for active agent runs to finish or cancel them before deleting this workbench", request_id: "fixture" } })
    : route.fallback());
  const dialog = page.getByRole("dialog", { name: "Delete workbench?", exact: true });
  await dialog.getByLabel("Workbench name to confirm deletion", { exact: true }).fill(workbench.name);
  await dialog.getByRole("button", { name: "Delete workbench", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("cancel");
  expect((await page.request.get(`/api/v1/workbenches/${workbench.id}`)).status()).toBe(200);
});

test("removing the final listed workbench leaves a usable create action", async ({ page }) => {
  const workbench = await create(page);
  await page.route("**/api/v1/workbenches", route => route.request().method() === "GET" ? route.fulfill({ json: { items: [], next_cursor: null } }) : route.fallback());
  const dialog = page.getByRole("dialog", { name: "Delete workbench?", exact: true });
  await dialog.getByLabel("Workbench name to confirm deletion", { exact: true }).fill(workbench.name);
  await dialog.getByRole("button", { name: "Delete workbench", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create workbench", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Create workbench", exact: true }).click();
  const name = unique("New study");
  await page.getByRole("dialog", { name: "Create workbench", exact: true }).getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("button", { name: `Workbench: ${name}`, exact: true })).toBeVisible();
});

test("typography prefers Menlo with local CJK and monospace fallbacks without external font requests", async ({ page }) => {
  const fontRequests: string[] = [];
  page.on("request", request => { if (request.resourceType() === "font") fontRequests.push(request.url()); });
  await openWorkbench(page, "CoWoS-AP6");
  const fonts = await page.evaluate(() => {
    const code = document.createElement("code");
    code.className = "font-mono";
    code.textContent = "研究 α = 1.23";
    document.body.append(code);
    const mono = getComputedStyle(code).fontFamily;
    code.remove();
    return { body: getComputedStyle(document.body).fontFamily, mono };
  });
  expect(fonts.body.split(",")[0]?.trim()).toBe("Menlo");
  expect(fonts.mono.split(",")[0]?.trim()).toBe("Menlo");
  expect(fonts.body).toContain("system-ui");
  expect(fonts.body).toContain("Noto Sans CJK TC");
  expect(fonts.mono).toContain("DejaVu Sans Mono");
  expect(fontRequests.every(url => new URL(url).origin === new URL(page.url()).origin)).toBe(true);
});
