import { expect, test, type Page } from "@playwright/test";
import { clearPreferencesEachTest, openFile, openWorkbench, unique, apiUpload, contentOrigin as CONTENT_ORIGIN, escapeRegExp } from "./helpers";

/**
 * Ticket 04: isolated previews and PDF (PR-4.1, PR-4.3, ADR-010, ADR-017, AC-05).
 * Every hostile fixture is opened in the viewer; no script may run, and no top-level navigation,
 * form submission or popup may happen.
 */

clearPreferencesEachTest();

const XSS_MARKER = "ARP_XSS_EXECUTED";
const activePanel = (page: Page) => page.getByTestId("panel-viewer").getByRole("tabpanel").and(page.locator(":not([hidden])"));

/** Records every signal a successful attack would leave. */
function watchForAttacks(page: Page) {
  const seen = { popups: 0, dialogs: [] as string[], hostileRequests: [] as string[], topNavigations: [] as string[] };
  page.on("popup", () => seen.popups++);
  page.on("dialog", (d) => (seen.dialogs.push(d.message()), void d.dismiss()));
  page.context().on("request", (r) => r.url().includes("example.invalid") && seen.hostileRequests.push(r.url()));
  page.on("framenavigated", (f) => f === page.mainFrame() && seen.topNavigations.push(f.url()));
  return seen;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __messages: string[] };
    w.__messages = [];
    window.addEventListener("message", (e) => w.__messages.push(String(e.data)));
  });
});

async function expectNoScriptRan(page: Page, seen: ReturnType<typeof watchForAttacks>, appUrl: string) {
  await page.waitForTimeout(500); // give onload handlers, timers and postMessage a chance to fire
  expect(await page.title()).not.toContain(XSS_MARKER);
  expect(await page.evaluate(() => (window as unknown as { __messages: string[] }).__messages)).toEqual([]);
  expect(seen.dialogs).toEqual([]);
  expect(seen.popups).toBe(0);
  expect(seen.hostileRequests).toEqual([]);
  expect(page.url()).toBe(appUrl);
  // An escape navigates the top window somewhere else. (Same-URL events, for example right after a reload, aren't escapes.)
  expect(seen.topNavigations.filter((u) => u !== appUrl)).toEqual([]);
}

for (const fixture of ["/reports/hostile.html", "/figures/hostile.svg"]) {
  test(`previews ${fixture} statically in a no-allowance sandbox from the content origin`, async ({ page }) => {
    await openWorkbench(page, "CoWoS-AP6");
    const appUrl = page.url();
    const seen = watchForAttacks(page);
    await openFile(page, fixture);

    const frameEl = activePanel(page).getByTestId("isolated-preview");
    await expect(frameEl).toHaveAttribute("sandbox", "");
    await expect(frameEl).toHaveAttribute("src", new RegExp(`^${escapeRegExp(CONTENT_ORIGIN)}/p/`));
    const frame = page.frameLocator('[data-testid="isolated-preview"]');
    await expect(frame.locator(fixture.endsWith(".svg") ? "svg" : "body")).toBeVisible();

    if (fixture.endsWith(".html")) {
      await expect(frame.getByRole("heading", { name: "Quarterly underfill report (synthetic)" })).toBeVisible();
      // Try every escape the fixture offers: form submission and a top-navigating link.
      await frame.getByRole("button", { name: "Submit" }).click({ force: true });
      await frame.getByRole("link", { name: "navigate top" }).click({ force: true });
    }
    await expectNoScriptRan(page, seen, appUrl);

    // The frame's own document never got the marker either (the onload handlers didn't run).
    const contentFrame = page.frames().find((f) => f.url().startsWith(`${CONTENT_ORIGIN}/p/`));
    expect(contentFrame).toBeTruthy();
    const marker = await contentFrame!.evaluate(() => document.documentElement.dataset.xss ?? document.body?.dataset.xss ?? null);
    expect(marker).toBeNull();
  });
}

test("refuses to preview HTML disguised as a PNG and offers a download", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const seen = watchForAttacks(page);
  const appUrl = page.url();
  await openFile(page, "/figures/disguised.png");
  await expect(activePanel(page)).toContainText("can be stored and downloaded, but not previewed");
  await expect(activePanel(page).locator("img, iframe")).toHaveCount(0);
  await expectNoScriptRan(page, seen, appUrl);
});

test("previews a real PNG as an image from the content origin", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  await openFile(page, "/figures/chart.png");
  const img = activePanel(page).getByTestId("image-preview");
  await expect(img).toHaveAttribute("src", new RegExp(`^${escapeRegExp(CONTENT_ORIGIN)}/p/`));
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(64);
});

test("renders PDFs with PDF.js, including one whose OpenAction runs JavaScript, without running it", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const seen = watchForAttacks(page);
  const appUrl = page.url();

  await openFile(page, "/reports/summary.pdf");
  await expect(activePanel(page).getByRole("img", { name: "Page 1 of 1" })).toBeVisible();

  await openFile(page, "/reports/hostile.pdf");
  await expect(activePanel(page).getByRole("img", { name: "Page 1 of 1" })).toBeVisible();
  await expectNoScriptRan(page, seen, appUrl);
});

test("navigating straight to API content URLs for the HTML and SVG fixtures downloads instead of rendering", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const seen = watchForAttacks(page);
  const wb = new URL(page.url()).pathname.split("/").pop()!;
  for (const [folder, name] of [["reports", "hostile.html"], ["figures", "hostile.svg"]] as const) {
    const root = await (await page.request.get(`/api/v1/workbenches/${wb}/files`)).json();
    const dir = root.folders.find((f: { name: string }) => f.name === folder);
    const listing = await (await page.request.get(`/api/v1/workbenches/${wb}/files?folder_id=${dir.id}`)).json();
    const file = listing.files.find((f: { name: string }) => f.name === name);

    const [download] = await Promise.all([page.waitForEvent("download"), page.goto(`/api/v1/files/${file.id}/content`).catch(() => null)]);
    expect(download.suggestedFilename()).toBe(name);
  }
  expect(await page.title()).not.toContain(XSS_MARKER);
  expect(seen.dialogs).toEqual([]);
  expect(seen.hostileRequests).toEqual([]);
});

test("edits HTML source and saves a new version; the preview stays static", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const dir = unique("html");
  await apiUpload(page, `/${dir}/page.html`, "<h1>First</h1><script>parent.postMessage('ARP_XSS_EXECUTED','*')</script>");
  await page.reload();
  const seen = watchForAttacks(page);
  const appUrl = page.url();
  await openFile(page, `/${dir}/page.html`);

  const panel = activePanel(page);
  const frame = page.frameLocator('[data-testid="isolated-preview"]');
  await expect(frame.getByRole("heading", { name: "First" })).toBeVisible();
  const firstSrc = await panel.getByTestId("isolated-preview").getAttribute("src");

  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.getByRole("textbox", { name: "Source of page.html" }).fill("<h1>Second</h1><img src=x onerror=\"parent.postMessage('ARP_XSS_EXECUTED','*')\">");
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(panel).toContainText("The preview shows the saved version (v1). Save to preview your edits.");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByRole("status").filter({ hasText: /^Saved/ })).toHaveText("Saved as v2.");

  await expect(frame.getByRole("heading", { name: "Second" })).toBeVisible();
  await expect(panel.getByTestId("isolated-preview")).toHaveAttribute("sandbox", "");
  expect(await panel.getByTestId("isolated-preview").getAttribute("src")).not.toBe(firstSrc);
  await expectNoScriptRan(page, seen, appUrl);
});
