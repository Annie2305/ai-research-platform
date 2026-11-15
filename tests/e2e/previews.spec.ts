import { expect, test, type Page } from "@playwright/test";
import { HOSTILE_HTML, HOSTILE_MARKDOWN, HOSTILE_SVG, SAMPLE_JPEG, XSS_MARKER, makePdf, makePng } from "../../apps/mock-api/src/fixtures";
import { clearPreferencesEachTest, openFile, openWorkbench, unique, apiUpload, contentOrigin as CONTENT_ORIGIN, escapeRegExp } from "./helpers";

/**
 * AC-05 (tickets 04 and 17; PR-4.1, PR-4.3, ADR-010, ADR-017): every hostile fixture is opened in the viewer; no script
 * may run, no API call or external load may happen, and no top-level navigation, form submission or popup may occur.
 * Direct navigation to API content URLs and download links downloads instead of rendering.
 *
 * Backend-agnostic: each test uploads its fixtures into its own folder, so the same suite runs on the mock
 * (`npm run test:e2e`) and on the real API with its content-origin listener (`npm run test:e2e:real`).
 */

clearPreferencesEachTest();

const activePanel = (page: Page) => page.getByTestId("panel-viewer").getByRole("tabpanel").and(page.locator(":not([hidden])"));

/** Records every signal a successful attack would leave. */
function watchForAttacks(page: Page) {
  const seen = { popups: 0, dialogs: [] as string[], hostileRequests: [] as string[], topNavigations: [] as string[], frameApiCalls: [] as string[] };
  page.on("popup", () => seen.popups++);
  page.on("dialog", (d) => (seen.dialogs.push(d.message()), void d.dismiss()));
  const allowed = new Set([new URL(page.url() || "http://localhost:13000").origin, "http://localhost:13000", new URL(CONTENT_ORIGIN).origin]);
  // A completed load the payload asked for: the fixtures' `src="x"` images (the preview CSP blocks them, which surfaces
  // as a failed request, not a response) or anything outside the app and content origins.
  page.context().on("response", (res) => {
    const url = new URL(res.url());
    if (["http:", "https:"].includes(url.protocol) && (!allowed.has(url.origin) || url.pathname.endsWith("/x"))) seen.hostileRequests.push(res.url());
  });
  page.context().on("request", (r) => {
    const url = new URL(r.url());
    // Any attempt at all to reach an external origin.
    if (["http:", "https:"].includes(url.protocol) && !allowed.has(url.origin)) seen.hostileRequests.push(r.url());
    try {
      // An API call made from inside a preview (the fixtures' onerror fetch) would mean script ran there.
      if (r.frame() !== page.mainFrame() && r.url().includes("/api/")) seen.frameApiCalls.push(r.url());
    } catch { /* service-worker requests have no frame */ }
  });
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
  expect(seen.frameApiCalls).toEqual([]);
  expect(page.url()).toBe(appUrl);
  // An escape navigates the top window somewhere else. (Same-URL events, for example right after a reload, aren't escapes.)
  expect(seen.topNavigations.filter((u) => u !== appUrl)).toEqual([]);
}

/** Uploads fixtures into a fresh folder of CoWoS-AP6 and reloads so the tree shows them. */
async function withFixtures(page: Page, files: Record<string, string | Buffer>) {
  await openWorkbench(page, "CoWoS-AP6");
  const dir = unique("ac05");
  const uploaded: Record<string, { file_id: string; id: string }> = {};
  for (const [name, bytes] of Object.entries(files)) uploaded[name] = await apiUpload(page, `/${dir}/${name}`, bytes);
  await page.reload();
  return { dir, uploaded, path: (name: string) => `/${dir}/${name}` };
}

for (const name of ["hostile.html", "hostile.svg"]) {
  test(`previews ${name} statically in a no-allowance sandbox from the content origin`, async ({ page }) => {
    const f = await withFixtures(page, { [name]: name.endsWith(".svg") ? HOSTILE_SVG : HOSTILE_HTML });
    const appUrl = page.url();
    const seen = watchForAttacks(page);
    await openFile(page, f.path(name));

    const frameEl = activePanel(page).getByTestId("isolated-preview");
    await expect(frameEl).toHaveAttribute("sandbox", "");
    await expect(frameEl).toHaveAttribute("src", new RegExp(`^${escapeRegExp(CONTENT_ORIGIN)}/p/`));
    const frame = page.frameLocator('[data-testid="isolated-preview"]');
    await expect(frame.locator(name.endsWith(".svg") ? "svg" : "body")).toBeVisible();

    if (name.endsWith(".html")) {
      await expect(frame.getByRole("heading", { name: "Quarterly underfill report (synthetic)" })).toBeVisible();
      // Try every escape the fixture offers: form submission and a top-navigating link.
      await frame.getByRole("button", { name: "Submit" }).click({ force: true });
      await frame.getByRole("link", { name: "navigate top" }).click({ force: true });
    }
    await expectNoScriptRan(page, seen, appUrl);

    // The frame's own document never got the marker either (the onload handlers didn't run).
    const contentFrame = page.frames().find((fr) => fr.url().startsWith(`${CONTENT_ORIGIN}/p/`));
    expect(contentFrame).toBeTruthy();
    const marker = await contentFrame!.evaluate(() => document.documentElement.dataset.xss ?? document.body?.dataset.xss ?? null);
    expect(marker).toBeNull();
    // The sandboxed (opaque-origin) document can't read app cookies or storage.
    expect(await contentFrame!.evaluate(() => { try { return document.cookie; } catch { return "blocked"; } })).toMatch(/^(|blocked)$/);
    expect(await contentFrame!.evaluate(() => { try { return String(localStorage.length); } catch { return "blocked"; } })).toBe("blocked");
  });
}

test("refuses to preview HTML disguised as a PNG and offers a download", async ({ page }) => {
  const f = await withFixtures(page, { "disguised.png": HOSTILE_HTML });
  const seen = watchForAttacks(page);
  const appUrl = page.url();
  await openFile(page, f.path("disguised.png"));
  await expect(activePanel(page)).toContainText("can be stored and downloaded, but not previewed");
  await expect(activePanel(page).locator("img, iframe")).toHaveCount(0);
  await expectNoScriptRan(page, seen, appUrl);
});

test("previews a real PNG as an image from the content origin", async ({ page }) => {
  const f = await withFixtures(page, { "chart.png": makePng(64, 40, [79, 124, 172]) });
  await openFile(page, f.path("chart.png"));
  const img = activePanel(page).getByTestId("image-preview");
  await expect(img).toHaveAttribute("src", new RegExp(`^${escapeRegExp(CONTENT_ORIGIN)}/p/`));
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(64);
});

test("previews a real JPEG as an image from the content origin", async ({ page }) => {
  const f = await withFixtures(page, { "photo.jpg": SAMPLE_JPEG });
  await openFile(page, f.path("photo.jpg"));
  const img = activePanel(page).getByTestId("image-preview");
  await expect(img).toHaveAttribute("src", new RegExp(`^${escapeRegExp(CONTENT_ORIGIN)}/p/`));
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(32);
});

test("renders PDFs with PDF.js, including one whose OpenAction runs JavaScript, without running it", async ({ page }) => {
  const f = await withFixtures(page, {
    "summary.pdf": makePdf("Synthetic underfill summary"),
    "hostile.pdf": makePdf("Hostile PDF fixture", `app.alert('${XSS_MARKER}'); this.submitForm('https://example.invalid/steal');`),
  });
  const seen = watchForAttacks(page);
  const appUrl = page.url();

  await openFile(page, f.path("summary.pdf"));
  await expect(activePanel(page).getByRole("img", { name: "Page 1 of 1" })).toBeVisible();

  await openFile(page, f.path("hostile.pdf"));
  await expect(activePanel(page).getByRole("img", { name: "Page 1 of 1" })).toBeVisible();
  await expectNoScriptRan(page, seen, appUrl);
});

test("renders a long PDF incrementally: only pages near the viewport hold a canvas", async ({ page }) => {
  const f = await withFixtures(page, { "long.pdf": makePdf("Synthetic long report", undefined, 60) });
  await openFile(page, f.path("long.pdf"));
  const panel = activePanel(page);
  await expect(panel.getByRole("img", { name: "Page 1 of 60" })).toHaveAttribute("data-rendered", "true");
  const rendered = () => panel.locator("canvas[data-rendered]").count();
  expect(await rendered()).toBeLessThan(30); // audit #6: never all pages up front
  const last = panel.getByRole("img", { name: "Page 60 of 60" });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toHaveAttribute("data-rendered", "true");
  await expect(panel.getByRole("img", { name: "Page 1 of 60" })).not.toHaveAttribute("data-rendered", "true"); // released
  expect(await rendered()).toBeLessThan(30);
});

test("renders Markdown with raw HTML disabled: the fixture's script and onerror never run", async ({ page }) => {
  const f = await withFixtures(page, { "notes.md": HOSTILE_MARKDOWN });
  const seen = watchForAttacks(page);
  const appUrl = page.url();
  await openFile(page, f.path("notes.md"));
  const preview = activePanel(page).getByTestId("markdown-preview");
  await expect(preview).toContainText("Viscosity falls as temperature rises.");
  await expect(preview.locator("script, img, iframe, [onerror]")).toHaveCount(0);
  await expectNoScriptRan(page, seen, appUrl);
});

test("navigating straight to API content URLs and download links for the HTML and SVG fixtures downloads instead of rendering", async ({ page }) => {
  const f = await withFixtures(page, { "hostile.html": HOSTILE_HTML, "hostile.svg": HOSTILE_SVG });
  const seen = watchForAttacks(page);
  for (const name of ["hostile.html", "hostile.svg"]) {
    const { file_id, id } = f.uploaded[name]!;
    const link = await page.request.post(`/api/v1/files/${file_id}/versions/${id}/download-link`);
    expect(link.status()).toBe(201);
    const { url } = await link.json() as { url: string };
    for (const target of [`/api/v1/files/${file_id}/content`, `/api/v1/files/${file_id}/versions/${id}/content`, url]) {
      const headers = target === url ? null : (await page.request.get(target)).headers();
      if (headers) {
        expect(headers["content-disposition"]).toMatch(/^attachment/);
        expect(headers["x-content-type-options"]).toBe("nosniff");
        expect(headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
        expect(headers["content-type"]).toBe("application/octet-stream");
      }
      const [download] = await Promise.all([page.waitForEvent("download"), page.goto(target).catch(() => null)]);
      expect(download.suggestedFilename()).toBe(name);
    }
    // The download link was single use.
    expect((await page.request.get(url)).status()).toBe(404);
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
