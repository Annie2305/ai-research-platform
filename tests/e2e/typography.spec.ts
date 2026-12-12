import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiUpload, clearPreferencesEachTest, item, openFile, openWorkbench, tree, unique } from "./helpers";

/**
 * HC-11: one local UI stack, one local monospace stack, weights 400 and 600, nothing downloaded (AP-06).
 * Runs on both backends. Rendered fonts come from Chromium's DevTools protocol (CSS.getPlatformFontsForNode), so the
 * checks hold on any OS whose fonts are in the stacks; what can't be guaranteed per OS is recorded, not asserted.
 */

clearPreferencesEachTest();

const families = (stack: string) => stack.split(",").map((f) => f.trim().replace(/^["']|["']$/g, ""));
// Names Chromium reports for the macOS system font that -apple-system / BlinkMacSystemFont resolve to.
const MAC_SYSTEM = [".SF NS", ".SF NS Text", ".SF NS Display", "System Font"];
const EMOJI = ["Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"];
const TC = ["PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei"];
// Monospace families whose Han glyphs are exactly two Latin cells.
const TWO_CELL = ["Sarasa Mono TC", "Noto Sans Mono CJK TC", "WenQuanYi Zen Hei Mono"];

async function stacks(page: Page) {
  return page.evaluate(() => {
    const code = document.createElement("code");
    code.className = "font-mono";
    document.body.append(code);
    const mono = getComputedStyle(code).fontFamily;
    code.remove();
    return { sans: getComputedStyle(document.body).fontFamily, mono };
  });
}

/** The fonts that actually drew the element's glyphs. */
async function renderedFonts(page: Page, target: Locator) {
  const id = unique("font-probe");
  await target.evaluate((el, id) => (el.id = id), id);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${id}` });
  const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
  await cdp.detach();
  return [...new Set(fonts.map((f) => f.familyName))];
}

const weightOf = (l: Locator) => l.evaluate((el) => getComputedStyle(el).fontWeight);

test("the stacks are local and in order, and no font is requested from any origin", async ({ page }) => {
  const fontRequests: string[] = [];
  page.on("request", (r) => { if (r.resourceType() === "font") fontRequests.push(r.url()); });
  await openWorkbench(page, "CoWoS-AP6");
  const { sans, mono } = await stacks(page);
  // Chromium serializes BlinkMacSystemFont as system-ui, but matches it only on macOS (Linux ignores it).
  expect(families(sans).slice(0, 3)).toEqual(["-apple-system", expect.stringMatching(/^(BlinkMacSystemFont|system-ui)$/), "Segoe UI"]);
  for (const f of ["Noto Sans", "Liberation Sans", ...TC]) expect(families(sans)).toContain(f);
  expect(families(mono).slice(0, 3)).toEqual(TWO_CELL);
  for (const f of ["Menlo", "Consolas", "DejaVu Sans Mono"]) expect(families(mono)).toContain(f);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  expect(fontRequests).toEqual([]); // the app ships no font files and loads none (AP-06)
});

test("headings and labels are 600; body text and buttons are 400; nothing else is rendered", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  expect(await weightOf(page.getByRole("heading", { name: "File Explorer", exact: true }))).toBe("600");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  expect(await weightOf(dialog.getByRole("heading", { name: "Settings", exact: true }))).toBe("600");
  expect(await weightOf(dialog.getByText("Model", { exact: true }))).toBe("600");
  expect(await weightOf(dialog.getByText("Choose a model and give it guidance for this workbench.", { exact: true }))).toBe("400");
  expect(await weightOf(dialog.getByRole("button", { name: "Save changes", exact: true }))).toBe("400");
  const weights = await page.evaluate(() => [...new Set([...document.querySelectorAll("body *")].filter((e) => e.getClientRects().length).map((e) => getComputedStyle(e).fontWeight))].sort());
  expect(weights).toEqual(["400", "600"]);
});

test("Latin, Traditional Chinese and emoji each render from their part of the UI stack, in the shell and a Markdown preview", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const { sans } = await stacks(page);
  // Independent of the stack: the Latin UI faces we permit (Chromium's names for SF included).
  const latin = new Set([...MAC_SYSTEM, "SF Pro", "SF Pro Text", "Segoe UI", "Noto Sans", "Roboto", "Ubuntu", "Cantarell", "Liberation Sans", "Helvetica Neue", "Arial", "DejaVu Sans"]);
  const check = async (where: string, nodes: Record<"latin" | "han" | "emoji", Locator>) => {
    const fonts = { latin: await renderedFonts(page, nodes.latin), han: await renderedFonts(page, nodes.han), emoji: await renderedFonts(page, nodes.emoji) };
    test.info().annotations.push({ type: `fonts (${where})`, description: JSON.stringify(fonts) });
    expect(fonts.latin.length, where).toBeGreaterThan(0);
    expect(fonts.latin.filter((f) => !latin.has(f)), `${where} Latin`).toEqual([]);
    expect(fonts.han.length, where).toBeGreaterThan(0);
    expect(fonts.han.filter((f) => !TC.includes(f)), `${where} Han`).toEqual([]);
    expect(fonts.emoji.length, where).toBeGreaterThan(0);
    expect(fonts.emoji.filter((f) => !EMOJI.includes(f)), `${where} emoji`).toEqual([]);
  };

  await page.evaluate(() => {
    for (const [id, text] of [["latin", "Warpage report"], ["han", "研究工作台資料夾"], ["emoji", "🔬🧪"]]) {
      const p = document.createElement("p");
      p.dataset.testid = `shell-probe-${id}`;
      p.textContent = text!;
      document.body.append(p);
    }
  });
  await check("shell", { latin: page.getByTestId("shell-probe-latin"), han: page.getByTestId("shell-probe-han"), emoji: page.getByTestId("shell-probe-emoji") });

  const dir = unique("hc11md");
  await apiUpload(page, `/${dir}/probe.md`, "# Probe\n\nLatin probe paragraph\n\n繁體中文段落探針\n\n🔬🧪\n");
  await page.reload();
  await openFile(page, `/${dir}/probe.md`);
  const paragraph = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true });
  await check("Markdown preview", { latin: paragraph("Latin probe paragraph"), han: paragraph("繁體中文段落探針"), emoji: paragraph("🔬🧪") });
});

test("monospace text: Latin is fixed-width; Han is two Latin cells only where a two-cell family is installed", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const { mono } = await stacks(page);
  const dir = unique("hc11mono");
  await apiUpload(page, `/${dir}/align.txt`, "ABCD|\n資料|\niiii|\nWWWW|\n");
  await page.reload();
  await openFile(page, `/${dir}/align.txt`);
  const pre = page.getByTestId("text-preview").filter({ visible: true });
  await expect(pre).toContainText("WWWW|");
  const fonts = await renderedFonts(page, pre);
  expect(fonts.filter((f) => !families(mono).includes(f))).toEqual([]);
  const widths = await pre.evaluate((el) => {
    const text = el.firstChild!;
    const width = (needle: string) => {
      const from = text.textContent!.indexOf(needle);
      const r = document.createRange();
      r.setStart(text, from);
      r.setEnd(text, from + needle.length);
      return r.getBoundingClientRect().width;
    };
    return { abcd: width("ABCD"), han: width("資料"), iiii: width("iiii"), wwww: width("WWWW") };
  });
  test.info().annotations.push({ type: "mono alignment", description: `fonts ${fonts.join(", ")}; ${JSON.stringify(widths)}` });
  expect(Math.abs(widths.iiii - widths.wwww)).toBeLessThan(0.5);
  expect(Math.abs(widths.iiii - widths.abcd)).toBeLessThan(0.5);
  if (fonts.some((f) => TWO_CELL.includes(f))) expect(Math.abs(widths.han - widths.abcd)).toBeLessThan(0.5);
  else expect(widths.han).toBeGreaterThan(0); // e.g. Menlo + PingFang TC on macOS: columns with Han don't line up
});

test("Library: JSON and code fields are monospace; an item's description is set apart from its heading by colour", async ({ page }) => {
  const item = { scope: "workbench", owner_workbench_id: "fixture-wb", status: "approved", forked_from: null, kind: "skill", item_id: "wt_skill_fixture", version: "1.0.0", name: "Warpage skill", description: "Explains warpage measurements", body_md: "Body", allowed_tools: [], resources: {}, created_at: new Date().toISOString() };
  await page.route("**/api/v1/workbenches/*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), my_role: "editor" } });
  });
  await page.route("**/api/v1/workbenches/*/library/items", (route) => route.fulfill({ json: { items: [item] } }));
  await page.route("**/api/v1/workbenches/*/agent-config/bundle-updates", (route) => route.fulfill({ json: { items: [] } }));
  await openWorkbench(page, "CoWoS-AP6");
  const { mono } = await stacks(page);
  await page.getByRole("button", { name: "Library", exact: true }).click();
  const dialog = page.getByRole("dialog");

  const article = dialog.getByRole("article", { name: "Warpage skill 1.0.0" });
  const colour = (l: Locator) => l.evaluate((el) => getComputedStyle(el).color);
  const heading = article.getByRole("heading", { name: "Warpage skill · 1.0.0" });
  const description = article.getByText("Explains warpage measurements", { exact: true });
  expect(await colour(description)).not.toBe(await colour(heading));
  expect(await weightOf(description)).toBe("400");

  const family = (l: Locator) => l.evaluate((el) => getComputedStyle(el).fontFamily);
  const fields: Record<string, string[]> = {
    "Create skill": ["Text resources (JSON)"],
    "Create script tool": ["Python code", "Input schema (JSON)"],
    "Create preset tool": ["Fixed arguments (JSON)", "Input schema (JSON)"],
  };
  for (const [create, labels] of Object.entries(fields)) {
    await dialog.getByRole("button", { name: create, exact: true }).click();
    const form = dialog.getByRole("form", { name: "Author Library item" });
    for (const label of labels) expect(await family(form.getByLabel(label, { exact: true })), label).toBe(mono);
    expect(await family(form.getByLabel("Name", { exact: true }))).not.toBe(mono);
    await form.getByRole("button", { name: "Close form", exact: true }).click();
  }
});

/**
 * In the page: scrolls each user-scrollable ancestor (overflow auto/scroll, never hidden) to bring `rectOf()` into
 * view, then returns how much of it can be seen through every clipping ancestor and the viewport.
 */
const REVEAL = `(el, rectOf) => {
  for (let a = el.parentElement; a; a = a.parentElement) {
    const cs = getComputedStyle(a), r = rectOf(), c = a.getBoundingClientRect();
    if (/auto|scroll/.test(cs.overflowX)) {
      if (r.right > c.left + a.clientWidth) a.scrollLeft += Math.min(r.right - (c.left + a.clientWidth), r.left - c.left) + 1;
      else if (r.left < c.left) a.scrollLeft -= c.left - r.left + 1;
    }
    if (/auto|scroll/.test(cs.overflowY)) {
      if (r.bottom > c.top + a.clientHeight) a.scrollTop += Math.min(r.bottom - (c.top + a.clientHeight), r.top - c.top) + 1;
      else if (r.top < c.top) a.scrollTop -= c.top - r.top + 1;
    }
  }
  const r = rectOf();
  let [l, t, rr, b] = [r.left, r.top, r.right, r.bottom];
  const cut = (c) => { [l, t, rr, b] = [Math.max(l, c.left), Math.max(t, c.top), Math.min(rr, c.right), Math.min(b, c.bottom)]; };
  for (let a = el.parentElement; a; a = a.parentElement) {
    const cs = getComputedStyle(a);
    if (cs.overflowX !== "visible" || cs.overflowY !== "visible") { const c = a.getBoundingClientRect(); cut({ left: c.left, top: c.top, right: c.left + a.clientWidth, bottom: c.top + a.clientHeight }); }
  }
  cut({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
  return { width: r.width, height: r.height, seenWidth: Math.max(0, rr - l), seenHeight: Math.max(0, b - t) };
}`;

/** Labels that are cut off without an ellipsis or can't be brought into view; and a page wider than the viewport. */
async function zoomProblems(page: Page) {
  return page.evaluate((reveal) => {
    const fn = eval(reveal) as (el: Element, rectOf: () => DOMRect) => { width: number; height: number; seenWidth: number; seenHeight: number };
    const out: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth) out.push(`page is ${document.documentElement.scrollWidth - innerWidth}px too wide`);
    for (const el of document.querySelectorAll("button, [role=tab], label, h1, h2, h3, th, [role=treeitem] span[title]")) {
      const box = el.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1 || el.closest(".sr-only, [hidden], [aria-hidden=true]")) continue;
      const name = el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 30);
      const seen = fn(el, () => el.getBoundingClientRect());
      if (seen.seenWidth < Math.min(seen.width, 16) - 0.5 || seen.seenHeight < Math.min(seen.height, 8) - 0.5) out.push(`${name} can't be brought into view`);
      const cs = getComputedStyle(el);
      if (cs.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1 && cs.overflowX === "visible") out.push(`${name} overflows its box by ${el.scrollWidth - el.clientWidth}px`);
    }
    return out;
  }, REVEAL);
}

for (const theme of ["light", "dark"] as const) {
  test.describe(`at 200% zoom (${theme})`, () => {
    test.use({ viewport: { width: 720, height: 450 }, deviceScaleFactor: 2, colorScheme: theme });
    test(`a long mixed-script file name, a wide CSV grid and a code preview stay readable or reachable (${theme})`, async ({ page }) => {
      await openWorkbench(page, "CoWoS-AP6");
      const dir = unique("hc11zoom");
      const csv = `非常長的檔案名稱_with_a_very_long_latin_file_name_for_overflow_checks_${dir}.csv`;
      const header = ["樣品", "溫度 (°C)", "翹曲 (µm)", "量測日期 Measurement date", "回焊條件 Reflow profile", "備註 Notes and observations", "最後一欄 Last column"];
      await apiUpload(page, `/${dir}/${csv}`, `${header.join(",")}\nA-001,25,12.50,2026-12-07,JEDEC J-STD-020,基準 baseline,end\nB-117,260,1048.75,2026-12-07,Peak 260 °C,回焊後 after reflow,end\n`);
      const codeLine = `print(f"{樣品:>8} | {1048.75:10.2f}") # ${"x".repeat(60)}END`;
      await apiUpload(page, `/${dir}/script.txt`, `for 樣品 in ["A-001", "B-117"]:\n    ${codeLine}\n`);
      await page.reload();
      await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
      const pane = (name: string) => page.getByRole("tab", { name, exact: true });
      const reveal = (l: Locator, rect: "element" | "text-end") =>
        l.evaluate((el, [reveal, rect]) => {
          const fn = eval(reveal) as (el: Element, rectOf: () => DOMRect) => { width: number; seenWidth: number };
          if (rect === "element") return fn(el, () => el.getBoundingClientRect());
          const text = el.firstChild!;
          const end = text.textContent!.indexOf("END");
          const range = document.createRange();
          range.setStart(text, end);
          range.setEnd(text, end + 3);
          return fn(el, () => range.getBoundingClientRect());
        }, [REVEAL, rect] as const);

      await pane("Files").click();
      await expect(tree(page)).toBeVisible();
      await openFile(page, `/${dir}/${csv}`);
      await pane("Files").click();
      // The file name is shown (truncated with an ellipsis is fine), not clipped away.
      const name = item(page, csv).locator(`span[title="${csv}"]`);
      const shown = await reveal(name, "element");
      expect(shown.seenWidth, "file name").toBeGreaterThan(Math.min(shown.width, 40));
      expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth || getComputedStyle(el).textOverflow === "ellipsis")).toBe(true);
      expect(await zoomProblems(page), "Explorer").toEqual([]);

      await pane("Results").click();
      const table = page.getByRole("tabpanel").filter({ visible: true }).locator("table");
      await expect(table).toBeVisible();
      // The last column is visible or reachable by scrolling the grid's own container (never the page).
      const last = await reveal(table.locator("thead th").last(), "element");
      expect(last.seenWidth, "last CSV column").toBeGreaterThan(last.width - 1);
      expect(await page.evaluate(() => scrollX)).toBe(0);
      expect(await zoomProblems(page), "CSV grid").toEqual([]);

      await pane("Files").click();
      await openFile(page, `/${dir}/script.txt`);
      await pane("Results").click();
      const pre = page.getByTestId("text-preview").filter({ visible: true });
      await expect(pre).toContainText("1048.75");
      const lineEnd = await reveal(pre, "text-end");
      expect(lineEnd.seenWidth, "end of the code line").toBeGreaterThan(lineEnd.width - 1);
      expect(await zoomProblems(page), "code preview").toEqual([]);
    });
  });
}

test("a selected Explorer row has its own surface, distinct from hover, in both themes", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const dir = unique("hc11rows");
  await apiUpload(page, `/${dir}/selected.txt`, "a");
  await apiUpload(page, `/${dir}/hovered.txt`, "b");
  await page.reload();
  await expect(tree(page)).toBeVisible();
  await item(page, dir).click();
  const row = (name: string) => item(page, name).locator("> div");
  const background = (name: string) => row(name).evaluate((el) => getComputedStyle(el).backgroundColor);
  await row("selected.txt").click();
  await expect(item(page, "selected.txt")).toHaveAttribute("aria-selected", "true");
  for (const theme of ["light", "dark"]) {
    await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
    await row("hovered.txt").hover();
    const hovered = await background("hovered.txt");
    const selected = await background("selected.txt");
    await row("selected.txt").hover();
    const selectedHovered = await background("selected.txt");
    expect(hovered, theme).not.toBe("rgba(0, 0, 0, 0)");
    expect(selected, theme).not.toBe(hovered);
    expect(selectedHovered, theme).toBe(selected);
    expect(await weightOf(row("selected.txt")), theme).toBe("400");
  }
});

async function svgTexts(page: Page, source: string) {
  const dir = unique("hc11mermaid");
  await apiUpload(page, `/${dir}/diagram.md`, `# Diagram\n\n\`\`\`mermaid\n${source}\n\`\`\`\n`);
  await page.reload();
  await openFile(page, `/${dir}/diagram.md`);
  const img = page.getByTestId("mermaid-diagram").filter({ visible: true }).getByRole("img");
  await expect(img).toHaveAttribute("src", /^data:image\/svg\+xml/);
  const src = (await img.getAttribute("src"))!;
  const svg = decodeURIComponent(src.slice(src.indexOf(",") + 1));
  // Lay the SVG text out inline (test only) to read the styles its own CSS gives each text element.
  const texts = await page.evaluate((svg) => {
    const host = document.createElement("div");
    host.innerHTML = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement.outerHTML;
    document.body.append(host);
    const out = [...host.querySelectorAll("text")].map((t) => ({ text: t.textContent ?? "", family: getComputedStyle(t).fontFamily, weight: getComputedStyle(t).fontWeight }));
    host.remove();
    return out;
  }, svg);
  return { svg, texts };
}

test("Mermaid diagrams use the authored UI stack and keep 600 emphasis, mapping bold to 600", async ({ page }) => {
  await openWorkbench(page, "CoWoS-AP6");
  const cases = [
    { source: "journey\n  title 量測流程 Measurement day\n  section 準備 Prepare\n    Load samples: 5: Engineer", emphasis: "Measurement day", plain: "Load samples" },
    // Weight mapping touches styles and attributes only: a title that talks about weights survives verbatim.
    { source: 'journey\n  title Set font-weight="700" on the title\n  section Prepare\n    Load samples: 5: Engineer', emphasis: 'Set font-weight="700" on the title', plain: "Load samples" },
    { source: "ishikawa-beta\n    Warpage 翹曲\n    Material\n        Resin\n    Process\n        Reflow", emphasis: "Warpage 翹曲", plain: "Resin" },
  ];
  for (const c of cases) {
    const { svg, texts } = await svgTexts(page, c.source);
    expect(svg, c.source).not.toMatch(/system-ui|trebuchet|Open Sans/i);
    expect(svg, "title text kept verbatim").toContain(c.emphasis);
    expect(svg.replaceAll(c.emphasis, ""), c.source).not.toMatch(/font-weight\s*[:=]\s*"?(bold|bolder|[7-9]00)/i);
    expect(texts.find((t) => t.text.includes(c.emphasis))?.weight, c.emphasis).toBe("600");
    expect(texts.find((t) => t.text.includes(c.plain))?.weight, c.plain).toBe("400");
    for (const t of texts) {
      expect(["400", "600"], t.text).toContain(t.weight);
      // Computed style: Chromium shows BlinkMacSystemFont as system-ui; the SVG source (checked above) keeps the name.
      expect(families(t.family).slice(0, 3), t.text).toEqual(["-apple-system", expect.stringMatching(/^(BlinkMacSystemFont|system-ui)$/), "Segoe UI"]);
    }
  }
});
