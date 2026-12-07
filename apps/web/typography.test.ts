import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MONO_FONT_STACK, UI_FONT_STACK } from "./lib/font-stacks";
import { appWeight, cssWeights, mapSvgWeights, mermaidFontConfig, type WeightNode } from "./lib/mermaid-fonts";

/** HC-11: one local UI stack, one local monospace stack, two weights (400 and 600), no font downloads (AP-06). */
const root = fileURLToPath(new URL(".", import.meta.url));
const css = readFileSync(join(root, "app/globals.css"), "utf8");

function stack(token: string): string[] {
  const value = new RegExp(`--${token}:\\s*([^;]+);`).exec(css)?.[1];
  if (!value) throw new Error(`--${token} not found in globals.css`);
  return value.split(",").map((f) => f.trim().replace(/^"|"$/g, ""));
}

/** Every file under `dir`, skipping dependencies, build output and iCloud duplicates. */
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name.startsWith(".next") || name.includes(" 2.")) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}
const everything = walk(root);
// The scan covers all web app source: app/, components/, lib/ and the root config files (next.config.ts, proxy.ts).
const sources = everything.filter((f) => /\.(tsx?|css|mjs)$/.test(f) && !/\.test\.tsx?$/.test(f));

describe("font stacks", () => {
  it("lead the interface with the OS UI font and fall back per OS, Traditional Chinese included", () => {
    const sans = stack("font-sans");
    expect(sans.slice(0, 3)).toEqual(["-apple-system", "BlinkMacSystemFont", "Segoe UI"]);
    // system-ui would let fontconfig (Linux) or a Chinese Windows locale pick the Latin font.
    expect(sans).not.toContain("system-ui");
    expect(sans).not.toContain("Menlo");
    for (const family of ["Noto Sans", "Liberation Sans", "Arial", "PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC"]) {
      expect(sans).toContain(family);
    }
    // Independent of the stack: the Latin UI faces we permit, and the CJK families. No CJK family may come before the
    // last Latin one, or its Latin glyphs would win.
    const LATIN = ["-apple-system", "BlinkMacSystemFont", "Segoe UI", "Noto Sans", "Roboto", "Ubuntu", "Cantarell", "Liberation Sans", "Helvetica Neue", "Arial", "DejaVu Sans"];
    const CJK = ["PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei"];
    const lastLatin = Math.max(...sans.filter((f) => LATIN.includes(f)).map((f) => sans.indexOf(f)));
    expect(sans.slice(0, lastLatin + 1).filter((f) => !LATIN.includes(f))).toEqual([]);
    for (const family of CJK) expect(sans.indexOf(family), family).toBeGreaterThan(lastLatin);
    // Emoji families before the generic family, which would otherwise claim the emoji code points.
    expect(sans.at(-1)).toBe("sans-serif");
    for (const emoji of ["Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"]) {
      expect(sans).toContain(emoji);
      expect(sans.indexOf(emoji), emoji).toBeLessThan(sans.indexOf("sans-serif"));
    }
  });

  it("keep a separate monospace stack: two-cell CJK families first, then OS code fonts, then TC fallbacks", () => {
    const mono = stack("font-mono");
    expect(mono.slice(0, 3)).toEqual(["Sarasa Mono TC", "Noto Sans Mono CJK TC", "WenQuanYi Zen Hei Mono"]);
    for (const family of ["Menlo", "Consolas", "DejaVu Sans Mono", "Liberation Mono", "PingFang TC", "Microsoft JhengHei"]) {
      expect(mono).toContain(family);
    }
    expect(mono.at(-1)).toBe("monospace");
    // Han never reaches the generic monospace (often a Japanese font on Linux): proportional TC families for every OS.
    expect(mono.slice(-7)).toEqual(["PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC", "WenQuanYi Zen Hei", "monospace"]);
    expect(mono.indexOf("Liberation Mono")).toBeLessThan(mono.indexOf("PingFang TC"));
  });

  it("match the authored strings that script code (Mermaid) uses", () => {
    expect(UI_FONT_STACK).toBe(/--font-sans:\s*([^;]+);/.exec(css)?.[1]);
    expect(MONO_FONT_STACK).toBe(/--font-mono:\s*([^;]+);/.exec(css)?.[1]);
  });

  it("never download or bundle fonts (AP-06)", () => {
    expect(everything.filter((f) => /\.(woff2?|ttf|otf|eot)$/i.test(f))).toEqual([]);
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/@font-face|@import\s+url\(|next\/font|fonts\.(googleapis|gstatic)\.com|\.(woff2?|ttf|otf|eot)\b/);
    }
  });
});

describe("font weights", () => {
  it("use only regular (font-normal) and one emphasis weight (font-semibold), in classes, CSS and inline styles", () => {
    expect(sources.length).toBeGreaterThan(50);
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/\bfont-(thin|extralight|light|medium|bold|extrabold|black)\b/);
      expect(text, file).not.toMatch(/\bfont-\[/); // arbitrary values, e.g. font-[500]
      for (const [, weight] of text.matchAll(/font-weight:\s*([^;}\s!]+)/g)) expect(["400", "600", "inherit"], file).toContain(weight);
      // No inline weights in components (style={{ fontWeight }} or an SVG fontWeight= prop); config objects may set 400/600.
      if (file.endsWith(".tsx")) expect(text, file).not.toMatch(/\bfontWeight\b|\bfont-weight=/);
      for (const [, weight] of text.matchAll(/[fF]ontWeight["']?\s*:\s*["']?([\w-]+)/g)) expect(["400", "600"], file).toContain(weight);
    }
  });
});

describe("Mermaid fonts", () => {
  const config = mermaidFontConfig();

  it("use the authored interface stack (never a computed system-ui) for every diagram type with its own font default", () => {
    expect(config.fontFamily).toBe(UI_FONT_STACK.replaceAll('"', "'"));
    expect(config.fontFamily).not.toContain("system-ui");
    expect(config.themeVariables.fontFamily).toBe(config.fontFamily);
    expect(config.journey).toEqual({ titleFontFamily: config.fontFamily, taskFontFamily: config.fontFamily });
    expect(config.timeline.taskFontFamily).toBe(config.fontFamily);
    expect(config.sequence).toMatchObject({ actorFontFamily: config.fontFamily, noteFontFamily: config.fontFamily, messageFontFamily: config.fontFamily });
    expect(config.themeCSS).toContain(`text, tspan { font-family: ${config.fontFamily} !important; }`);
    // Weights are not forced to 400: a diagram's own 600 emphasis (Ishikawa head label) must survive.
    expect(config.themeCSS).not.toMatch(/font-weight:\s*400/);
  });

  it("map weight values to 400 or 600, decimals and keywords included", () => {
    for (const [v, want] of [["bold", "600"], ["BOLDER", "600"], ["700", "600"], ["650.5", "600"], ["600", "600"], ["600.0", "600"], ["599.9", "400"],
      ["normal", "400"], ["lighter", "400"], ["300", "400"], [".5", "400"], ["inherit", "inherit"], ["var(--w)", "var(--w)"]]) expect(appWeight(v!), v).toBe(want);
    expect(cssWeights("a{font-weight:650.5;} b{font-weight: bold !important} c{FONT-WEIGHT:300}")).toBe("a{font-weight:600;} b{font-weight: 600 !important} c{FONT-WEIGHT:400}");
  });

  it("map SVG weights in style elements and attributes only, never in text", () => {
    type Fake = WeightNode & { attrs: Record<string, string>; children: Fake[] };
    const el = (tagName: string, attrs: Record<string, string> = {}, children: Fake[] = [], textContent: string | null = null): Fake => ({
      tagName, attrs, children, textContent,
      getAttribute: (n) => attrs[n] ?? null,
      setAttribute: (n, v) => { attrs[n] = v; },
    });
    const title = 'Set font-weight="700" on the title; font-weight: bold stays too';
    const style = el("style", {}, [], "#d .title{font-weight:bold;} #d .head{font-weight: 600;} #d .thin{font-weight:300}");
    const heading = el("text", { "font-weight": "bold", style: "font-size:4ex; font-weight: 800" }, [], title);
    const label = el("text", { "font-weight": "normal" }, [el("tspan", { style: "font-weight:650.5" }, [], "x")], "font-weight: 900");
    const root = el("svg", {}, [style, el("g", {}, [heading, label])]);
    mapSvgWeights(root);
    expect(style.textContent).toBe("#d .title{font-weight:600;} #d .head{font-weight: 600;} #d .thin{font-weight:400}");
    expect(heading.attrs).toEqual({ "font-weight": "600", style: "font-size:4ex; font-weight: 600" });
    expect(heading.textContent).toBe(title);
    expect(label.attrs["font-weight"]).toBe("400");
    expect(label.textContent).toBe("font-weight: 900");
    expect(label.children[0]!.attrs.style).toBe("font-weight:600");
  });
});
