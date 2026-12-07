import { expect, test, type Page } from "@playwright/test";
import { DEV_SEED } from "../../packages/shared-types/src/dev-seed";
import { clearPreferencesEachTest, openWorkbench, unique } from "./helpers";

/**
 * Ticket 49: a shared item's source (owner workbench, granter, date) on right-click, long-press and from the keyboard,
 * never in the tree (HC-10: the item menu is its only entry point). Backend-agnostic (mock and real suites): the outsider shares its own uniquely named items from CoWoS-AP3,
 * which the researcher can't open, into CoWoS-AP6 through the grants API, and revokes them at the end.
 */

clearPreferencesEachTest();

const W = DEV_SEED.workbenches;
/** Headers acting as the synthetic outsider on either backend (real: dev auth subject; mock: user ID). */
const OUTSIDER = { "x-dev-user": DEV_SEED.users.outsider.subject, "x-mock-user": DEV_SEED.users.outsider.id };

async function uploadAs(page: Page, path: string): Promise<{ fileId: string; folderId: string }> {
  const res = await page.request.post(`/api/v1/workbenches/${W.ap3.id}/files`, {
    headers: OUTSIDER,
    multipart: { path, file: { name: path.split("/").pop()!, mimeType: "text/plain", buffer: Buffer.from(`contents of ${path}`) } },
  });
  expect(res.status()).toBe(201);
  const fileId = (await res.json()).file_id as string;
  const file = await page.request.get(`/api/v1/files/${fileId}`, { headers: OUTSIDER });
  return { fileId, folderId: (await file.json()).folder_id as string };
}

async function share(page: Page, resource: { type: "file" | "folder"; id: string }, grantee: { type: "user" | "workbench"; id: string }) {
  const res = await page.request.post("/api/v1/resource-grants", {
    headers: OUTSIDER,
    data: { resource_type: resource.type, resource_id: resource.id, grantee_type: grantee.type, grantee_id: grantee.id, permission: "read" },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as { id: string; created_at: string };
}

async function moveAs(page: Page, fileId: string, folderId: string) {
  expect((await page.request.patch(`/api/v1/files/${fileId}`, { headers: OUTSIDER, data: { folder_id: folderId } })).status()).toBe(200);
}

async function revoke(page: Page, grantId: string) {
  expect((await page.request.delete(`/api/v1/resource-grants/${grantId}`, { headers: OUTSIDER })).status()).toBe(204);
}

const sharedTree = (page: Page) => page.getByRole("tree", { name: "Shared with this workbench" });
const sharedItem = (page: Page, name: string) => sharedTree(page).getByRole("treeitem", { name, exact: true });
const menu = (page: Page) => page.getByRole("menu");
/** The grant date as the app shows it, formatted in the browser (its locale and time zone). */
const shown = (page: Page, iso: string) =>
  page.evaluate((d) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(d)), iso);

test("right-click and Shift+F10 show where a shared item comes from; items in a shared folder show its grant; revocation removes it", async ({ page }) => {
  const dir = unique("src49");
  const notes = await uploadAs(page, `/${dir}/notes.txt`);
  const folderId = notes.folderId;
  const deep = await uploadAs(page, `/${dir}/inner/deep.txt`);
  const solo = await uploadAs(page, `/${dir}-solo/${dir}-solo.txt`);
  const folderGrant = await share(page, { type: "folder", id: folderId }, { type: "workbench", id: W.ap6.id });
  const fileGrant = await share(page, { type: "file", id: solo.fileId }, { type: "user", id: DEV_SEED.users.researcher.id });
  // A file shared directly *inside* the shared folder as well: its rows show both grants that cover it.
  const notesGrant = await share(page, { type: "file", id: notes.fileId }, { type: "user", id: DEV_SEED.users.researcher.id });
  const by = `by ${DEV_SEED.users.outsider.displayName}, ${await shown(page, folderGrant.created_at)}`;

  try {
    await openWorkbench(page, W.ap6.name);
    // The tree shows only the shared marker (the section), never the source.
    await expect(sharedItem(page, dir)).toBeVisible();
    await expect(sharedTree(page)).not.toContainText(W.ap3.name);

    // Right-click the shared folder's own row: its source, then nothing else to do (read-only).
    await sharedItem(page, dir).locator("> div").click({ button: "right" });
    const folderSource = menu(page).getByTestId("shared-source");
    await expect(folderSource).toHaveCount(1);
    await expect(folderSource).toContainText(`Shared from ${W.ap3.name}`);
    await expect(folderSource).toContainText(by);
    await expect(menu(page).getByRole("menuitem")).toHaveCount(1);
    // Selecting it keeps the menu open (informational).
    await folderSource.click();
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");

    // A file two levels inside the shared folder shows the folder's grant.
    await sharedItem(page, dir).locator("> div").click();
    await sharedItem(page, "inner").locator("> div").click();
    await sharedItem(page, "deep.txt").click({ button: "right" });
    await expect(menu(page).getByTestId("shared-source")).toHaveText(`Shared from ${W.ap3.name}${by}`);
    await expect(menu(page).getByRole("menuitem")).toHaveText([new RegExp(`^Shared from ${W.ap3.name}`), /Open/, /Version history/]);
    await page.keyboard.press("Escape");

    // Overlapping grants: notes.txt inside the folder is covered by the folder's grant and its own, oldest first.
    await sharedItem(page, dir).getByRole("treeitem", { name: "notes.txt", exact: true }).click({ button: "right" });
    await expect(menu(page).getByTestId("shared-source")).toHaveText([
      `Shared from ${W.ap3.name}${by}`,
      `Shared from ${W.ap3.name}by ${DEV_SEED.users.outsider.displayName}, ${await shown(page, notesGrant.created_at)}`,
    ]);
    await page.keyboard.press("Escape");

    // Moved out of the granted folder by its owner: the still-listed row no longer names a source at the next open.
    await moveAs(page, deep.fileId, solo.folderId);
    await sharedItem(page, "deep.txt").click({ button: "right" });
    await expect(menu(page).getByTestId("shared-source")).toHaveText("No longer shared with this workbench");
    await expect(menu(page)).not.toContainText(W.ap3.name);
    await page.keyboard.press("Escape");

    // The keyboard: Shift+F10 on a directly shared file (granted to the user) opens the same menu with focus on its
    // first item, the source. The lookup is held back so that item is still pending when it takes focus; focus must
    // stay on it when its answer arrives (the item updates in place), and ArrowDown then goes on to Open.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route((u) => u.pathname.endsWith("/resource-grants") && u.searchParams.get("covering") === solo.fileId, async (route) => {
      await held;
      await route.continue();
    });
    // Keyboard only: park the mouse away from where the menu opens, so a hover (normal menu behaviour) can't move the
    // highlight while the item's text changes.
    await page.mouse.move(0, 0);
    await sharedItem(page, `${dir}-solo.txt`).focus();
    await page.keyboard.press("Shift+F10");
    const pending = menu(page).getByRole("menuitem", { name: "Finding where this comes from…" });
    await expect(pending).toBeFocused();
    release();
    const fileSource = menu(page).getByRole("menuitem", { name: new RegExp(`^Shared from ${W.ap3.name}`) });
    await expect(fileSource).toContainText(`by ${DEV_SEED.users.outsider.displayName}, ${await shown(page, fileGrant.created_at)}`);
    await expect(fileSource).toBeFocused();
    await page.keyboard.press("ArrowDown"); // and the keyboard carries on from it
    await expect(menu(page).getByRole("menuitem", { name: /^Open/ })).toBeFocused();
    await page.keyboard.press("Escape");
    await page.unrouteAll();

    // Every open asks again, from scratch: reopening right away (the closing menu still mounted) or on another item
    // shows "Finding…" until this item's own answer arrives, never an earlier open's or item's source.
    const soloRow = sharedItem(page, `${dir}-solo.txt`);
    const soloText = `Shared from ${W.ap3.name}by ${DEV_SEED.users.outsider.displayName}, ${await shown(page, fileGrant.created_at)}`;
    let soloLookups = 0;
    await page.route((u) => u.pathname.endsWith("/resource-grants") && u.searchParams.get("covering") === solo.fileId, async (route) => {
      soloLookups++;
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    await sharedItem(page, dir).getByRole("treeitem", { name: "notes.txt", exact: true }).click({ button: "right" });
    await expect(menu(page).getByTestId("shared-source")).toHaveCount(2);
    // Reopen on the solo file from the keyboard at once, while the closing menu is still mounted (its exit animation).
    const soloLi = page.locator(`[data-entry-id="${solo.fileId}"]`);
    await page.keyboard.press("Escape");
    await soloLi.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page).getByTestId("shared-source")).toHaveText("Finding where this comes from…");
    await expect(menu(page).getByTestId("shared-source")).toHaveText(soloText);
    const afterFirst = soloLookups; // dev StrictMode may run the lookup effect twice per mount
    expect(afterFirst).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await soloRow.click({ button: "right" });
    await expect(menu(page).getByTestId("shared-source")).toHaveText("Finding where this comes from…");
    await expect(menu(page).getByTestId("shared-source")).toHaveText(soloText);
    expect(soloLookups).toBeGreaterThan(afterFirst);
    await page.keyboard.press("Escape");
    await page.unrouteAll();

    // A touch long-press (Radix opens it without a contextmenu event) targets the pressed item, not the last one.
    // The last menu was for another item (the folder), so a stale target would show its grant instead.
    await sharedItem(page, dir).locator("> div").click({ button: "right" });
    await expect(menu(page).getByTestId("shared-source")).toHaveText(`Shared from ${W.ap3.name}${by}`);
    await page.keyboard.press("Escape");
    const box = (await soloRow.boundingBox())!;
    await soloRow.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, button: 0, buttons: 1, clientX: box.x + 24, clientY: box.y + box.height / 2, bubbles: true });
    await expect(menu(page).getByTestId("shared-source")).toHaveText(soloText);
    // The open menu hides the tree from the accessibility tree, so check the row by its entry ID.
    await expect(soloLi).toHaveAttribute("aria-selected", "true");
    await expect(menu(page).getByRole("menuitem")).toHaveCount(3); // the file's menu (source, Open, Version history)
    await soloLi.dispatchEvent("pointerup", { pointerType: "touch", isPrimary: true, bubbles: true });
    await page.keyboard.press("Escape");
    // The long-pressed item gets focus back when its menu closes (focus was elsewhere before the press).
    await expect(soloLi).toBeFocused();
    // A shared folder from the keyboard too (HC-10 removed the toolbar's Actions, which used to offer it): Shift+F10
    // opens its menu with its source, and closing the menu returns focus to the folder.
    const folderLi = sharedItem(page, dir);
    await folderLi.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page).getByTestId("shared-source")).toHaveText(`Shared from ${W.ap3.name}${by}`);
    await expect(menu(page).getByRole("menuitem")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(folderLi).toBeFocused();

    // Revocation: the next menu asks again and no longer names the source; a reload drops the item, as before.
    await revoke(page, folderGrant.id);
    await sharedItem(page, dir).locator("> div").click({ button: "right" });
    await expect(menu(page).getByTestId("shared-source")).toHaveText("No longer shared with this workbench");
    await expect(menu(page)).not.toContainText(W.ap3.name);
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(sharedItem(page, `${dir}-solo.txt`)).toBeVisible();
    await expect(sharedItem(page, dir)).toHaveCount(0);
    const sources = await (await page.request.get(`/api/v1/resource-grants?reaching_workbench_id=${W.ap6.id}`)).json();
    expect(sources.map((g: { id: string }) => g.id)).not.toContain(folderGrant.id);
  } finally {
    await revoke(page, folderGrant.id);
    await revoke(page, fileGrant.id);
    await revoke(page, notesGrant.id);
  }
});
