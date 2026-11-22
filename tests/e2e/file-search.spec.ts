import { expect, test, type Page, type Route } from "@playwright/test";
import { DEV_SEED } from "../../packages/shared-types/src/dev-seed";
import { apiUpload, clearPreferencesEachTest, item, openWorkbench, runAction, tree, unique, workbenchIdOf } from "./helpers";

/**
 * HC-07: scoped name/path search and type filters in the Explorer. Backend-agnostic (runs in the mock and real suites):
 * each test uploads its own files under a unique name. Shared resources exist only in the mock until grants (ticket 25),
 * so the shared-result checks run where the workbench has something shared.
 */

clearPreferencesEachTest();

const explorer = (page: Page) => page.getByRole("region", { name: "File Explorer", exact: true });
const searchbox = (page: Page) => explorer(page).getByRole("combobox", { name: "Search by name or path", exact: true });
const typeFilter = (page: Page) => explorer(page).getByRole("combobox", { name: "File type", exact: true });
const results = (page: Page) => explorer(page).getByRole("listbox", { name: "Search results", exact: true });
const options = (page: Page) => results(page).getByRole("option");
/** The result whose path line is exactly `path` (so /a/r.txt never matches /a/r.txt.bak). */
const option = (page: Page, path: string) => options(page).filter({ has: page.getByText(path, { exact: true }) });
const summary = (page: Page) => explorer(page).getByTestId("file-search-summary");
/** The announced copy: portalled to body, so it stays in the accessibility tree when another compact pane shows. */
const status = (page: Page) => page.getByRole("status", { name: "File search status", exact: true });
const button = (page: Page, name: string) => explorer(page).getByRole("button", { name, exact: true });
const radio = (page: Page, name: "This workbench" | "Shared with it") => explorer(page).getByRole("radio", { name, exact: true });
/** The viewer's tab for an open file, by its exact name (report.txt never matches report.txt.bak). */
const viewerTab = (page: Page, name: string) => page.getByRole("tablist", { name: "Open files", exact: true }).getByRole("tab", { name, exact: true });
const isSearch = (url: URL) => url.pathname.endsWith("/search");

/** Headers acting as the synthetic outsider on either backend (real: dev auth subject; mock: user ID). */
const OUTSIDER = { "x-dev-user": DEV_SEED.users.outsider.subject, "x-mock-user": DEV_SEED.users.outsider.id };
async function uploadAs(page: Page, workbenchId: string, path: string, text: string) {
  const res = await page.request.post(`/api/v1/workbenches/${workbenchId}/files`, {
    headers: OUTSIDER,
    multipart: { path, file: { name: path.split("/").pop()!, mimeType: "text/plain", buffer: Buffer.from(text) } },
  });
  expect(res.status()).toBe(201);
}

/** Opens CoWoS-AP6 with `paths` uploaded (text = the path), then reloads so the tree starts with every folder closed. */
async function seed(page: Page, paths: string[]) {
  await openWorkbench(page, "CoWoS-AP6");
  for (const p of paths) await apiUpload(page, p, `contents of ${p}`);
  await page.reload();
  await expect(tree(page)).toBeVisible();
}

test("finds files in closed, never-opened folders, filters by path and type, opens results by keyboard and returns to the same tree", async ({ page }) => {
  const tag = unique("hc07");
  const inner = `/${tag}/deep/inner/${tag}-notes.txt`;
  const other = `/${tag}/other/${tag}-notes.txt`;
  const table = `/${tag}/deep/inner/${tag}-table.csv`;
  await seed(page, [inner, other, table, `/${tag}/keep/keep.txt`]);

  // Ordinary browsing first: one folder open, a subfolder selected. deep/inner has never been listed.
  await item(page, tag).click();
  await item(page, "keep").click();
  await expect(page.getByTestId("explorer-target")).toHaveText(`Into: /${tag}/keep`);
  await expect(item(page, "deep")).toHaveAttribute("aria-expanded", "false");
  await expect(item(page, "inner")).toHaveCount(0);

  await expect(searchbox(page)).toHaveAttribute("aria-expanded", "false");
  await searchbox(page).fill(tag);
  await expect(summary(page)).toHaveText(`4 matches in CoWoS-AP6 for “${tag}”.`);
  await expect(searchbox(page)).toHaveAttribute("aria-expanded", "true");
  await expect(searchbox(page)).toHaveAttribute("aria-controls", (await results(page).getAttribute("id"))!);
  await expect(status(page)).toHaveText(`4 matches in CoWoS-AP6 for “${tag}”.`);
  await expect(tree(page)).toBeHidden();
  // Same-named files are told apart by their full paths.
  await expect(options(page)).toHaveCount(4);
  await expect(option(page, inner)).toContainText(`${tag}-notes.txt`);
  await expect(option(page, other)).toContainText(`${tag}-notes.txt`);
  await expect(option(page, table)).toBeVisible();

  // Path filter: part of a path narrows to that folder; a type filter narrows by extension.
  await searchbox(page).fill(`${tag}/deep`);
  await expect(summary(page)).toHaveText(`2 matches in CoWoS-AP6 for “${tag}/deep”.`);
  await typeFilter(page).selectOption({ label: "Data (CSV, TSV, JSON, XLSX)" });
  await expect(summary(page)).toHaveText(`1 match in CoWoS-AP6 for “${tag}/deep” (Data (CSV, TSV, JSON, XLSX)).`);
  await expect(options(page)).toHaveText([new RegExp(`${tag}-table\\.csv`)]);
  await typeFilter(page).selectOption({ label: "Text and Markdown" });
  await searchbox(page).fill(`${tag}-notes`);
  await expect(summary(page)).toHaveText(`2 matches in CoWoS-AP6 for “${tag}-notes” (Text and Markdown).`);

  // Keyboard: focus stays in the field; arrows move the active result (aria-activedescendant); Enter opens it.
  await searchbox(page).focus();
  await expect(option(page, inner)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  const second = option(page, other);
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(searchbox(page)).toHaveAttribute("aria-activedescendant", (await second.getAttribute("id"))!);
  await page.keyboard.press("Enter");
  await expect(viewerTab(page, `${tag}-notes.txt`)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("text-preview")).toHaveText(`contents of ${other}`);
  await expect(searchbox(page)).toBeFocused();

  // Escape clears the search and filters: the tree is back as it was, with focus still in the field.
  await page.keyboard.press("Escape");
  await expect(searchbox(page)).toHaveValue("");
  await expect(searchbox(page)).toHaveAttribute("aria-expanded", "false");
  await expect(typeFilter(page)).toHaveValue("all");
  await expect(results(page)).toHaveCount(0);
  await expect(tree(page)).toBeVisible();
  await expect(item(page, "keep")).toBeVisible();
  await expect(page.getByTestId("explorer-target")).toHaveText(`Into: /${tag}/keep`);
  await expect(searchbox(page)).toBeFocused();
});

test("a type filter alone searches the whole workbench by extension; Clear and Reset filters return focus to the field", async ({ page }) => {
  const tag = unique("hc07type");
  const script = `/${tag}/src/${tag}.py`;
  await seed(page, [script, `/${tag}/x.py.d/${tag}-readme.txt`]);

  await typeFilter(page).selectOption({ label: "Code and notebooks" });
  await expect(option(page, script)).toBeVisible();
  // Only names with a code extension; a folder named like one doesn't count.
  await expect(options(page).filter({ hasText: `${tag}-readme.txt` })).toHaveCount(0);
  for (const text of await options(page).allTextContents()) expect(text).toMatch(/\.(py|ipynb|r|m|js|ts|sh|c|cpp|h|ya?ml|toml)\b/i);

  await button(page, "Reset filters").click();
  await expect(typeFilter(page)).toHaveValue("all");
  await expect(button(page, "Reset filters")).toHaveCount(0);
  await expect(searchbox(page)).toBeFocused();
  await expect(tree(page)).toBeVisible();

  await searchbox(page).fill(tag);
  await expect(options(page)).toHaveCount(2);
  await button(page, "Clear search").click();
  await expect(searchbox(page)).toHaveValue("");
  await expect(searchbox(page)).toBeFocused();
  await expect(tree(page)).toBeVisible();
});

test("applies only the newest answer, ignores Enter while a search is pending, and recovers from an error with Try again", async ({ page }) => {
  const tag = unique("hc07race");
  const file = `/${tag}/${tag}-found.txt`;
  await seed(page, [file]);
  const held: Array<() => void> = [];
  let failNext = false;
  await page.route(isSearch, async (route: Route) => {
    const q = new URL(route.request().url()).searchParams.get("q") ?? "";
    if (q.endsWith("-held")) await new Promise<void>((resolve) => held.push(resolve));
    if (q.endsWith("-err") && failNext) {
      failNext = false;
      return route.fulfill({ status: 500, json: { code: "internal", message: "Synthetic search failure", request_id: "e2e" } });
    }
    await route.fallback();
  });

  // A search that hasn't answered: Enter does nothing, and nothing stale is shown.
  await searchbox(page).fill(`${tag}-held`);
  await expect.poll(() => held.length).toBe(1);
  await expect(summary(page)).toHaveText("Searching CoWoS-AP6…");
  await page.keyboard.press("Enter");
  await expect(viewerTab(page, `${tag}-found.txt`)).toHaveCount(0);

  // A newer search answers first; the older answer arriving later is dropped.
  await searchbox(page).fill(`${tag}-found`);
  await expect(summary(page)).toHaveText(`1 match in CoWoS-AP6 for “${tag}-found”.`);
  held.shift()!();
  await page.waitForTimeout(300);
  await expect(summary(page)).toHaveText(`1 match in CoWoS-AP6 for “${tag}-found”.`);
  await expect(option(page, file)).toBeVisible();

  // An error says what happened and what to do; Try again re-asks and keeps focus in the field.
  failNext = true;
  await searchbox(page).fill(`${tag}-err`);
  await expect(summary(page)).toHaveText("Couldn't search CoWoS-AP6: Synthetic search failure. Choose Try again or press Enter.");
  await button(page, "Try again").click();
  await expect(summary(page)).toHaveText(`No matches in CoWoS-AP6 for “${tag}-err”. Check the spelling or try part of a name or path.`);
  await expect(button(page, "Try again")).toHaveCount(0);
  await expect(searchbox(page)).toBeFocused();
});

test("keeps scopes apart: never another workbench's files, shared resources only in the shared scope and read-only, viewers read only", async ({ page }) => {
  const tag = unique("hc07scope");
  await openWorkbench(page, "CoWoS-AP6");
  // The outsider's own workbench (the researcher isn't a member, nothing granted) and Shared Methods (researcher: viewer).
  await uploadAs(page, DEV_SEED.workbenches.ap3.id, `/${tag}/${tag}-secret.txt`, "not for the researcher");
  await uploadAs(page, DEV_SEED.workbenches.methods.id, `/${tag}/${tag}-protocol.txt`, "viewer can read");

  await searchbox(page).fill(tag);
  await expect(summary(page)).toHaveText(`No matches in CoWoS-AP6 for “${tag}”. Check the spelling or try part of a name or path.`);
  const shared = await (await page.request.get(`/api/v1/workbenches/${workbenchIdOf(page)}/shared`)).json();
  const hasShared = (shared.files?.length ?? 0) + (shared.folders?.length ?? 0) > 0;
  await radio(page, "Shared with it").check();
  await expect(searchbox(page)).toHaveAttribute("placeholder", "Search shared with CoWoS-AP6…");
  if (!hasShared) {
    // Real backend until grants (ticket 25): the shared scope says so instead of searching.
    await expect(summary(page)).toHaveText(
      "Nothing is shared with CoWoS-AP6. Files and folders other workbenches share with it appear here, read-only; choose This workbench for its own files.",
    );
  } else {
    await expect(summary(page)).toHaveText(
      `No matches shared with CoWoS-AP6 for “${tag}”. Only resources other workbenches shared with CoWoS-AP6 are searched here; choose This workbench for its own files.`,
    );
    // Mock seed: AP3 grants AP6 /reference/material-properties.csv and the /standards folder.
    await searchbox(page).fill("jedec-notes");
    await expect(summary(page)).toHaveText(`1 match shared with CoWoS-AP6 for “jedec-notes”.`);
    const hit = option(page, "/standards/jedec-notes.txt");
    await expect(hit).toContainText("Shared, read-only");
    await radio(page, "This workbench").check();
    await expect(summary(page)).toHaveText(`No matches in CoWoS-AP6 for “jedec-notes”. Check the spelling or try part of a name or path.`);
    await radio(page, "Shared with it").check();
    await expect(summary(page)).toHaveText(`1 match shared with CoWoS-AP6 for “jedec-notes”.`);
    await searchbox(page).press("Enter");
    await expect(viewerTab(page, "jedec-notes.txt")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("version-info")).toContainText("shared with this workbench (read-only)");
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  }

  // A viewer finds and opens files through the same viewer, which offers no editing.
  await openWorkbench(page, "Shared Methods");
  await searchbox(page).fill(`${tag}-protocol`);
  await expect(summary(page)).toHaveText(`1 match in Shared Methods for “${tag}-protocol”.`);
  await searchbox(page).press("Enter");
  await expect(page.getByTestId("text-preview")).toHaveText("viewer can read");
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);

  // Nothing is shared with Shared Methods on either backend: the shared scope says so and covers the own tree.
  await radio(page, "Shared with it").check();
  await expect(summary(page)).toHaveText(
    "Nothing is shared with Shared Methods. Files and folders other workbenches share with it appear here, read-only; choose This workbench for its own files.",
  );
  await expect(tree(page)).toBeHidden();
  await expect(options(page)).toHaveCount(0);
});

test("works at 390 px in both themes; opening shows the Results pane and the status stays reachable from other panes", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const tag = unique("hc07compact");
  const file = `/${tag}/a-rather-long-folder-name-for-a-narrow-screen/${tag}-compact.txt`;
  await seed(page, [file]);

  await searchbox(page).fill(tag);
  const hit = option(page, file);
  await expect(hit).toBeInViewport();
  await expect(summary(page)).toBeInViewport();
  await expect(radio(page, "Shared with it")).toBeInViewport();
  await expect(typeFilter(page)).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  const legible = () =>
    hit.evaluate((el) => {
      const color = getComputedStyle(el).color;
      let node: Element | null = el;
      while (node && ["rgba(0, 0, 0, 0)", "transparent"].includes(getComputedStyle(node).backgroundColor)) node = node.parentElement;
      return { color, background: node ? getComputedStyle(node).backgroundColor : "" };
    });
  const light = await legible();
  expect(light.color).not.toBe(light.background);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  const dark = await legible();
  expect(dark.color).not.toBe(dark.background);
  expect(dark).not.toEqual(light);

  await searchbox(page).press("Enter");
  const panes = page.getByRole("tablist", { name: "Workspace panes", exact: true });
  await expect(panes.getByRole("tab", { name: "Results", exact: true })).toHaveAttribute("aria-selected", "true");
  // The field that had focus is now hidden: focus moves to the opened file's tab in the viewer, not to the page.
  await expect(viewerTab(page, `${tag}-compact.txt`)).toBeFocused();
  await expect(page.getByTestId("text-preview")).toHaveText(`contents of ${file}`);
  // With Files hidden, the search status is still in the accessibility tree.
  await expect(explorer(page)).toBeHidden();
  await expect(status(page)).toHaveText(`1 match in CoWoS-AP6 for “${tag}”.`);

  // Back in Files, the search is where it was.
  await panes.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(searchbox(page)).toHaveValue(tag);
  await expect(hit).toBeVisible();
});

test("the active result stays in view while the arrow keys move through a long list", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 520 });
  const tag = unique("hc07long");
  const paths = Array.from({ length: 30 }, (_, i) => `/${tag}/${tag}-${String(i).padStart(2, "0")}.txt`);
  await seed(page, paths);
  await searchbox(page).fill(tag);
  await expect(options(page)).toHaveCount(30);
  const last = option(page, paths.at(-1)!);
  await expect(last).not.toBeInViewport();
  for (let i = 0; i < 29; i++) await searchbox(page).press("ArrowDown");
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(last).toBeInViewport();
  await expect(searchbox(page)).toHaveAttribute("aria-activedescendant", (await last.getAttribute("id"))!);
});

test("an earlier answer is never actionable while the same search is asked again, and a failure replaces it", async ({ page }) => {
  const tag = unique("hc07again");
  const file = `/${tag}/${tag}-again.txt`;
  await seed(page, [file]);
  await searchbox(page).fill(tag);
  await expect(option(page, file)).toBeVisible();

  // Clear, then hold the fresh request for the same text and make it fail.
  await searchbox(page).fill("");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  await page.route(isSearch, async (route: Route) => {
    asked++;
    await gate;
    await route.fulfill({ status: 403, json: { code: "forbidden", message: "Forbidden", request_id: "e2e" } });
  });
  await searchbox(page).fill(tag);
  await expect.poll(() => asked).toBe(1);
  await expect(summary(page)).toHaveText("Searching CoWoS-AP6…");
  await expect(options(page)).toHaveCount(0);
  await expect(searchbox(page)).not.toHaveAttribute("aria-activedescendant", /.+/);
  await searchbox(page).press("Enter");
  await expect(viewerTab(page, `${tag}-again.txt`)).toHaveCount(0);

  release();
  await expect(summary(page)).toHaveText("Couldn't search CoWoS-AP6: you don't have access to this workbench's files. Choose Try again or press Enter.");
  await expect(options(page)).toHaveCount(0);
  await expect(button(page, "Try again")).toBeVisible();
});

test("keys pressed while an input method is composing are left to it", async ({ page }) => {
  const tag = unique("hc07ime");
  const file = `/${tag}/${tag}-ime.txt`;
  await seed(page, [file]);
  await searchbox(page).fill(tag);
  await expect(option(page, file)).toBeVisible();
  const composing = (key: string) =>
    searchbox(page).evaluate((el, k) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, isComposing: true, bubbles: true, cancelable: true })), key);
  // Not handled: dispatchEvent returns true when nothing called preventDefault.
  expect(await composing("Enter")).toBe(true);
  expect(await composing("ArrowDown")).toBe(true);
  expect(await composing("Escape")).toBe(true);
  await expect(viewerTab(page, `${tag}-ime.txt`)).toHaveCount(0);
  await expect(searchbox(page)).toHaveValue(tag);
  // The same key once composition has ended opens the result.
  await searchbox(page).press("Enter");
  await expect(viewerTab(page, `${tag}-ime.txt`)).toHaveAttribute("aria-selected", "true");
});

test("the search status is one live region, mounted and empty before the first search, so its first status is announced", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await expect(status(page)).toHaveCount(1);
  await expect(status(page)).toHaveText("");
  const before = await status(page).elementHandle();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(isSearch, async (route: Route) => {
    await gate;
    await route.fallback();
  });
  await searchbox(page).fill(unique("hc07live"));
  await expect(status(page)).toHaveText("Searching CoWoS-AP6…");
  expect(await status(page).evaluate((el, old) => el === old, before)).toBe(true);
  release();
  await expect(status(page)).toHaveText(/^No matches in CoWoS-AP6/);
  expect(await status(page).evaluate((el, old) => el === old, before)).toBe(true);
});

test("a failed shared listing doesn't claim nothing is shared: the shared scope still searches", async ({ page }) => {
  await page.route((url) => url.pathname.endsWith("/shared"), (route) =>
    route.fulfill({ status: 500, json: { code: "internal", message: "Synthetic listing failure", request_id: "e2e" } }),
  );
  const asked: string[] = [];
  page.on("request", (r) => isSearch(new URL(r.url())) && asked.push(new URL(r.url()).searchParams.get("include_shared") ?? ""));
  await openWorkbench(page, "Shared Methods");
  await radio(page, "Shared with it").check();
  await expect(summary(page)).toHaveText("Type part of a name or path, or choose a type, to search resources shared with Shared Methods.");
  await searchbox(page).fill(unique("hc07nolist"));
  await expect(summary(page)).toHaveText(/^No matches shared with Shared Methods for /);
  expect(asked).toContain("true");
});

test("a successful delete takes the file out of open search results even when the tree's follow-up listing fails", async ({ page }) => {
  const tag = unique("hc07del");
  const file = `/${tag}/${tag}-doomed.txt`;
  await seed(page, [file]);
  await item(page, tag).click();
  await item(page, `${tag}-doomed.txt`).click();
  await searchbox(page).fill(`${tag}-doomed`);
  await expect(option(page, file)).toBeVisible();

  // From here every folder listing fails; the search route still works.
  await page.route((url) => url.pathname.endsWith("/files") && url.searchParams.has("folder_id"), (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 500, json: { code: "internal", message: "Synthetic listing failure", request_id: "e2e" } }) : route.fallback(),
  );
  await page.route((url) => url.pathname.endsWith("/files") && !url.searchParams.has("folder_id"), (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 500, json: { code: "internal", message: "Synthetic listing failure", request_id: "e2e" } }) : route.fallback(),
  );
  await runAction(page, "Delete…");
  await page.getByRole("dialog", { name: "Delete file?", exact: true }).getByRole("button", { name: "Delete file", exact: true }).click();
  await expect(summary(page)).toHaveText(`No matches in CoWoS-AP6 for “${tag}-doomed”. Check the spelling or try part of a name or path.`);
  await expect(options(page)).toHaveCount(0);
});

test("at 390 px a pointer open leaves focus on a control that stays visible", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const tag = unique("hc07ptr");
  const file = `/${tag}/${tag}-pointer.txt`;
  await seed(page, [file]);
  await searchbox(page).fill(tag);
  const more = page.getByRole("button", { name: "More actions", exact: true });
  await more.focus();
  await option(page, file).click();
  const panes = page.getByRole("tablist", { name: "Workspace panes", exact: true });
  await expect(panes.getByRole("tab", { name: "Results", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(viewerTab(page, `${tag}-pointer.txt`)).toHaveAttribute("aria-selected", "true");
  await page.waitForTimeout(100);
  await expect(more).toBeFocused();
});
