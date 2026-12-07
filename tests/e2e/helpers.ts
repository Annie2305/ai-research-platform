import { expect, test, type Page } from "@playwright/test";

/** Shared E2E helpers. The mock store is shared across tests, so every write uses a unique name. */

/** Separate content listener; overridable for concurrent test runs on dedicated ports. */
export const contentOrigin = process.env.E2E_CONTENT_ORIGIN ?? "http://localhost:18081";

export const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export const tree = (page: Page) => page.getByRole("tree", { name: "Workbench files" });
export const item = (page: Page, name: string) => tree(page).getByRole("treeitem", { name, exact: true });

/** Start every test from default browser preferences. */
export function clearPreferencesEachTest() {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      if (!sessionStorage.getItem("arp:e2e-cleared")) {
        localStorage.clear();
        sessionStorage.setItem("arp:e2e-cleared", "1");
      }
    });
  });
}

export async function openWorkbench(page: Page, name: string) {
  await page.goto("/");
  await page.waitForURL(/\/w\/[0-9a-f-]+$/);
  const switcher = page.getByRole("button", { name: /^Workbench: / });
  await expect(switcher).toBeVisible();
  if ((await switcher.getAttribute("aria-label")) !== `Workbench: ${name}`) {
    await switcher.click();
    await page.getByRole("menuitem").filter({ hasText: new RegExp(`^${name}`) }).click();
    await expect(page.getByRole("button", { name: `Workbench: ${name}` })).toBeVisible();
  }
}

export const workbenchIdOf = (page: Page) => new URL(page.url()).pathname.split("/").pop()!;

/** Opens the selected tree item's menu (right-click on its own row, not a child's) and picks an action. */
export async function runAction(page: Page, action: string) {
  await page.locator('[role="treeitem"][aria-selected="true"]').locator("> div").click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: action }).click();
}

/** Uploads `contents` to `path` in the current workbench through the API (same route the UI uses). */
export async function apiUpload(page: Page, path: string, contents: string | Buffer) {
  const name = path.split("/").pop()!;
  const res = await page.request.post(`/api/v1/workbenches/${workbenchIdOf(page)}/files`, {
    multipart: { path, file: { name, mimeType: "application/octet-stream", buffer: Buffer.isBuffer(contents) ? contents : Buffer.from(contents) } },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as { file_id: string; id: string; version: number };
}

/** Opens CoWoS-AP6, uploads a file through the API and reloads so the tree shows it. Returns the workbench ID. */
export async function seedFile(page: Page, path: string, contents: string | Buffer) {
  await openWorkbench(page, "CoWoS-AP6");
  await apiUpload(page, path, contents);
  await page.reload();
  await expect(tree(page)).toBeVisible();
  return workbenchIdOf(page);
}

/** Expands each folder on the way to `path` and opens the file in the Result Viewer. */
export async function openFile(page: Page, path: string) {
  const parts = path.split("/").filter(Boolean);
  const name = parts.pop()!;
  for (const folder of parts) {
    const f = item(page, folder);
    if ((await f.getAttribute("aria-expanded")) !== "true") await f.click();
  }
  await item(page, name).dblclick();
  await expect(page.getByRole("tab", { name: new RegExp(`^${escapeRegExp(name)}`) })).toHaveAttribute("aria-selected", "true");
}

export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
