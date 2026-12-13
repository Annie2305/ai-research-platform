import { expect, test, type Page } from "@playwright/test";
import { DEV_SEED } from "../../packages/shared-types/src/dev-seed";
import { apiUpload, clearPreferencesEachTest, item, openWorkbench, runAction, seedFile, tree, unique, workbenchIdOf } from "./helpers";

/**
 * HC-06: deleting moves a file or folder to the Trash; the Trash (below the Explorer) lists it with its purge date and
 * restores it with its versions. Backend-agnostic (mock and real suites). The 30-day boundary itself is covered by the
 * API suites (apps/api/test/trash.test.ts on the database clock, apps/mock-api/test/api.test.ts on the mock's clock).
 */

clearPreferencesEachTest();

const W = DEV_SEED.workbenches;
const OUTSIDER = { "x-dev-user": DEV_SEED.users.outsider.subject, "x-mock-user": DEV_SEED.users.outsider.id };

const trashDialog = (page: Page) => page.getByRole("dialog", { name: "Trash" });
const trashRow = (page: Page, name: string) => trashDialog(page).getByRole("listitem", { name, exact: true });
async function openTrash(page: Page) {
  await page.getByRole("button", { name: "Trash", exact: true }).click();
  await expect(trashDialog(page)).toBeVisible();
  await expect(trashDialog(page).getByText("Loading the Trash…")).toHaveCount(0);
}
/** A date as the app shows it, formatted in the browser (its locale and time zone). */
const shown = (page: Page, iso: string) =>
  page.evaluate((d) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(d)), iso);
async function trashEntry(page: Page, workbenchId: string, id: string) {
  const res = await page.request.get(`/api/v1/workbenches/${workbenchId}/trash?limit=200`);
  expect(res.status()).toBe(200);
  return ((await res.json()).items as { id: string; purge_at: string; deleted_at: string }[]).find((i) => i.id === id)!;
}

test("a deleted file goes to the Trash with its purge date and comes back with its versions", async ({ page }) => {
  const dir = unique("trash");
  const wb = await seedFile(page, `/${dir}/report.txt`, "one");
  const v2 = await apiUpload(page, `/${dir}/report.txt`, "two");
  type V = { id: string; version: number; sha256: string };
  const before = ((await (await page.request.get(`/api/v1/files/${v2.file_id}/versions`)).json()) as V[]).map(({ id, version, sha256 }) => ({ id, version, sha256 }));
  await item(page, dir).click();
  await item(page, "report.txt").press("Space");
  await runAction(page, "Delete…");
  const confirm = page.getByRole("dialog", { name: "Delete file?" });
  await expect(confirm).toContainText("moves to the Trash");
  await confirm.getByRole("button", { name: "Delete file" }).click();
  await expect(item(page, "report.txt")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Moved report.txt to the Trash." })).toBeVisible();

  await openTrash(page);
  const row = trashRow(page, "report.txt");
  await expect(row).toContainText(`From /${dir}/report.txt`);
  const entry = await trashEntry(page, wb, v2.file_id);
  await expect(row).toContainText(`Deleted ${await shown(page, entry.deleted_at)} by ${DEV_SEED.users.researcher.displayName}`);
  await expect(row).toContainText(`Permanently deleted on ${await shown(page, entry.purge_at)}`);
  await expect(trashDialog(page)).toContainText("stay here for 30 days");

  await row.getByRole("button", { name: "Restore report.txt" }).click();
  await expect(trashDialog(page).getByRole("status")).toHaveText(`Restored report.txt to /${dir}.`);
  await expect(trashRow(page, "report.txt")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Trash", exact: true })).toBeFocused();
  await expect(item(page, "report.txt")).toBeVisible();
  // Same file ID, and the same immutable versions (IDs, numbers and checksums), not new copies.
  const after = ((await (await page.request.get(`/api/v1/files/${v2.file_id}/versions`)).json()) as V[]).map(({ id, version, sha256 }) => ({ id, version, sha256 }));
  expect(after.map((v) => v.version)).toEqual([2, 1]);
  expect(after).toEqual(before);
  expect(after[0]!.id).toBe(v2.id);
});

test("a name taken meanwhile is never overwritten: the Trash offers a free name, or one the user types", async ({ page }) => {
  const dir = unique("clash");
  await seedFile(page, `/${dir}/a.txt`, "old");
  const wb = workbenchIdOf(page);
  const old = (await (await page.request.get(`/api/v1/workbenches/${wb}/search?q=${dir}/a.txt`)).json())[0] as { id: string };
  expect((await page.request.delete(`/api/v1/files/${old.id}`)).status()).toBe(204);
  const live = await apiUpload(page, `/${dir}/a.txt`, "new");
  await page.reload();
  await expect(tree(page)).toBeVisible();

  await openTrash(page);
  const row = trashRow(page, "a.txt");
  await row.getByRole("button", { name: "Restore a.txt" }).click();
  await expect(row.getByRole("alert")).toContainText(`already exists in /${dir}. Nothing was overwritten.`);
  const name = row.getByRole("textbox", { name: "New name for a.txt" });
  await expect(name).toHaveValue("a (2).txt");
  await name.fill("a-restored.txt");
  await row.getByRole("button", { name: "Restore with this name" }).click();
  await expect(trashDialog(page).getByRole("status")).toHaveText(`Restored a-restored.txt to /${dir}.`);
  await page.keyboard.press("Escape");
  await item(page, dir).click();
  await expect(item(page, "a.txt")).toBeVisible();
  await expect(item(page, "a-restored.txt")).toBeVisible();
  expect((await (await page.request.get(`/api/v1/files/${live.file_id}`)).json()).latest_version).toBe(1);
});

test("a folder is restored with its contents; loading errors can be retried", async ({ page }) => {
  const dir = unique("tfolder");
  await seedFile(page, `/${dir}/x.txt`, "x");
  await apiUpload(page, `/${dir}/sub/y.txt`, "y");
  await page.reload();
  await item(page, dir).focus();
  await page.keyboard.press("Delete");
  await page.getByRole("dialog", { name: "Delete folder?" }).getByRole("button", { name: "Delete folder" }).click();
  await expect(item(page, dir)).toHaveCount(0);

  // A failed load says so and retries.
  await page.route(/\/trash\?/, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "internal", message: "Service unavailable", request_id: "e2e" }) }));
  await page.getByRole("button", { name: "Trash", exact: true }).click();
  await expect(trashDialog(page).getByRole("alert")).toContainText("Service unavailable");
  await page.unroute(/\/trash\?/);
  await trashDialog(page).getByRole("button", { name: "Try again" }).click();

  const row = trashRow(page, dir);
  await expect(row).toContainText("Folder with 2 files, from /");
  await row.getByRole("button", { name: `Restore ${dir}` }).click();
  await expect(trashDialog(page).getByRole("status")).toHaveText(`Restored ${dir} to /.`);
  await page.keyboard.press("Escape");
  await item(page, dir).click();
  await item(page, "sub").click();
  await expect(item(page, "y.txt")).toBeVisible();
});

test("a viewer sees the Trash but can't restore", async ({ page }) => {
  const name = `${unique("viewer")}.txt`;
  const up = await page.request.post(`/api/v1/workbenches/${W.methods.id}/files`, {
    headers: OUTSIDER,
    multipart: { path: `/${name}`, file: { name, mimeType: "text/plain", buffer: Buffer.from("v") } },
  });
  expect(up.status()).toBe(201);
  expect((await page.request.delete(`/api/v1/files/${(await up.json()).file_id}`, { headers: OUTSIDER })).status()).toBe(204);

  await openWorkbench(page, W.methods.name);
  await openTrash(page);
  await expect(trashRow(page, name)).toContainText(`by ${DEV_SEED.users.outsider.displayName}`);
  await expect(trashDialog(page)).toContainText("Only owners and editors can restore them.");
  await expect(trashDialog(page).getByRole("button", { name: /^Restore/ })).toHaveCount(0);
});

test("restoring a folder updates where an item deleted earlier inside it will go", async ({ page }) => {
  const dir = unique("tdest");
  const childName = `${dir}-child.txt`;
  const wb = await seedFile(page, `/${dir}/keep.txt`, "k");
  const child = await apiUpload(page, `/${dir}/${childName}`, "c");
  const folderId = (await (await page.request.get(`/api/v1/files/${child.file_id}`)).json()).folder_id as string;
  expect((await page.request.delete(`/api/v1/files/${child.file_id}`)).status()).toBe(204);
  expect((await page.request.delete(`/api/v1/folders/${folderId}`)).status()).toBe(204);
  await page.reload();
  await expect(tree(page)).toBeVisible();

  await openTrash(page);
  const childRow = trashRow(page, childName);
  await expect(childRow).toContainText("Its folder is in the Trash too, so it will be restored to the top level (/).");
  await trashRow(page, dir).getByRole("button", { name: `Restore ${dir}` }).click();
  await expect(trashDialog(page).getByRole("status")).toHaveText(`Restored ${dir} to /.`);
  // The list is fetched again: the child now goes back into its (live again) folder.
  await expect(childRow).not.toContainText("restored to the top level");
  expect((await trashEntry(page, wb, child.file_id)) as unknown).toMatchObject({ restore_path: `/${dir}`, original_folder_in_trash: false });
  await childRow.getByRole("button", { name: `Restore ${childName}` }).click();
  await expect(trashDialog(page).getByRole("status")).toHaveText(`Restored ${childName} to /${dir}.`);
  await page.keyboard.press("Escape");
  await item(page, dir).click();
  await expect(item(page, childName)).toBeVisible();
});

test("a grantee loses a shared file when it is deleted and doesn't get it back when it is restored", async ({ page }) => {
  const name = `${unique("granted")}.txt`;
  const up = await page.request.post(`/api/v1/workbenches/${W.ap3.id}/files`, {
    headers: OUTSIDER,
    multipart: { path: `/${name}`, file: { name, mimeType: "text/plain", buffer: Buffer.from("shared") } },
  });
  expect(up.status()).toBe(201);
  const fileId = (await up.json()).file_id as string;
  const grant = await page.request.post("/api/v1/resource-grants", {
    headers: OUTSIDER,
    data: { resource_type: "file", resource_id: fileId, grantee_type: "user", grantee_id: DEV_SEED.users.researcher.id, permission: "read" },
  });
  expect(grant.status()).toBe(201);
  const shared = page.getByRole("tree", { name: "Shared with this workbench" }).getByRole("treeitem", { name, exact: true });

  await openWorkbench(page, W.ap6.name);
  await expect(shared).toBeVisible();
  expect((await page.request.get(`/api/v1/files/${fileId}`)).status()).toBe(200);

  expect((await page.request.delete(`/api/v1/files/${fileId}`, { headers: OUTSIDER })).status()).toBe(204);
  await page.reload();
  await expect(tree(page)).toBeVisible();
  await expect(shared).toHaveCount(0);
  expect((await page.request.get(`/api/v1/files/${fileId}`)).status()).toBe(404);

  expect((await page.request.post(`/api/v1/files/${fileId}/restore`, { headers: OUTSIDER, data: {} })).status()).toBe(200);
  expect((await page.request.get(`/api/v1/files/${fileId}`, { headers: OUTSIDER })).status()).toBe(200);
  await page.reload();
  await expect(tree(page)).toBeVisible();
  await expect(shared).toHaveCount(0);
  expect((await page.request.get(`/api/v1/files/${fileId}`)).status()).toBe(404);
});

test("a failed refresh after a restore says so with Try again, and a Show more in flight never comes back", async ({ page }) => {
  const dir = unique("trefresh");
  const childName = `${dir}-child.txt`;
  await seedFile(page, `/${dir}/keep.txt`, "k");
  const child = await apiUpload(page, `/${dir}/${childName}`, "c");
  const folderId = (await (await page.request.get(`/api/v1/files/${child.file_id}`)).json()).folder_id as string;
  expect((await page.request.delete(`/api/v1/files/${child.file_id}`)).status()).toBe(204);
  expect((await page.request.delete(`/api/v1/folders/${folderId}`)).status()).toBe(204);
  await page.reload();
  await expect(tree(page)).toBeVisible();

  // The first page claims there is more (so "Show more" shows), and says nobody is recorded as the child's deleter.
  let firstPages = 0;
  let releaseMore!: () => void;
  const moreHeld = new Promise<void>((r) => (releaseMore = r));
  let stalePage: unknown;
  await page.route(/\/trash\?/, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("cursor")) {
      await moreHeld; // answers only after the restore and its failed refresh, with the pre-restore list
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(stalePage) });
    }
    firstPages++;
    if (firstPages > 1) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "internal", message: "Service unavailable", request_id: "e2e" }) });
    const res = await route.fetch();
    const body = await res.json();
    for (const i of body.items) if (i.name === childName) i.deleted_by = null;
    stalePage = { ...body, next_cursor: null };
    return route.fulfill({ response: res, json: { ...body, next_cursor: "e2e-more" } });
  });

  await openTrash(page);
  const childRow = trashRow(page, childName);
  await expect(childRow).toContainText("(who deleted it wasn't recorded)");
  await trashDialog(page).getByRole("button", { name: "Show more" }).click();
  await expect(trashDialog(page).getByRole("button", { name: "Loading…" })).toBeDisabled();
  await trashRow(page, dir).getByRole("button", { name: `Restore ${dir}` }).click();
  await expect(trashDialog(page).getByRole("status")).toHaveText(`Restored ${dir} to /.`);
  // The refresh failed: the possibly stale list gives way to the error and Try again.
  await expect(trashDialog(page).getByRole("alert")).toContainText("Couldn't refresh the Trash: Service unavailable");
  await expect(childRow).toHaveCount(0);
  releaseMore();
  // The superseded "Show more" answer is dropped: the old list (with the restored folder) doesn't come back.
  await page.waitForTimeout(300);
  await expect(trashRow(page, dir)).toHaveCount(0);
  await expect(trashDialog(page).getByRole("button", { name: "Loading…" })).toHaveCount(0);

  await page.unroute(/\/trash\?/);
  await trashDialog(page).getByRole("button", { name: "Try again" }).click();
  await expect(childRow).toBeVisible();
  await expect(childRow).not.toContainText("restored to the top level");
  await expect(trashRow(page, dir)).toHaveCount(0);
});

test("Show more waits for the refresh after a restore, so the refreshed list always wins", async ({ page }) => {
  const dir = unique("twait");
  const childName = `${dir}-child.txt`;
  await seedFile(page, `/${dir}/keep.txt`, "k");
  const child = await apiUpload(page, `/${dir}/${childName}`, "c");
  const folderId = (await (await page.request.get(`/api/v1/files/${child.file_id}`)).json()).folder_id as string;
  expect((await page.request.delete(`/api/v1/files/${child.file_id}`)).status()).toBe(204);
  expect((await page.request.delete(`/api/v1/folders/${folderId}`)).status()).toBe(204);
  await page.reload();
  await expect(tree(page)).toBeVisible();

  let firstPages = 0;
  let releaseRefresh!: () => void;
  const refreshHeld = new Promise<void>((r) => (releaseRefresh = r));
  let pages = 0;
  await page.route(/\/trash\?/, async (route) => {
    if (new URL(route.request().url()).searchParams.has("cursor")) {
      pages++;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [], retention_days: 30, next_cursor: null }) });
    }
    if (++firstPages > 1) await refreshHeld; // the refresh after the restore is slow
    const res = await route.fetch();
    return route.fulfill({ response: res, json: { ...(await res.json()), next_cursor: "e2e-more" } });
  });

  await openTrash(page);
  const childRow = trashRow(page, childName);
  await expect(childRow).toContainText("restored to the top level");
  await trashRow(page, dir).getByRole("button", { name: `Restore ${dir}` }).click();
  await expect(trashDialog(page).getByRole("status")).toHaveText(`Restored ${dir} to /.`);
  // While the refresh is pending, Show more can't start (it would supersede the refresh and extend the stale list).
  const more = trashDialog(page).getByRole("button", { name: /^(Show more|Loading…)$/ });
  await expect(more).toBeDisabled();
  await more.click({ force: true });
  expect(pages).toBe(0);
  releaseRefresh();
  // The refreshed first page arrives: the child now goes back into its (live again) folder; Show more works again.
  await expect(childRow).not.toContainText("restored to the top level");
  await expect(trashDialog(page).getByRole("button", { name: "Show more" })).toBeEnabled();
  await trashDialog(page).getByRole("button", { name: "Show more" }).click();
  await expect(trashDialog(page).getByRole("button", { name: "Show more" })).toHaveCount(0);
  expect(pages).toBe(1);
  await expect(childRow).toBeVisible();
  await page.unroute(/\/trash\?/);
});
