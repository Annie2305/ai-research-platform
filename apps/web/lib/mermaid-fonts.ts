import { UI_FONT_STACK } from "./font-stacks";

/**
 * Mermaid font settings (HC-11): diagram text uses the interface font stack at the app's two weights, 400 and 600.
 * Several diagram types carry their own font defaults ("trebuchet ms", "Open Sans"), so the per-diagram settings are
 * set for measurement and `themeCSS` overrides whatever family a renderer writes into the SVG. Weights are left to
 * the diagram (an Ishikawa head label is 600 by class) and capped afterwards by `mapSvgWeights`.
 */
export function mermaidFontConfig(stack: string = UI_FONT_STACK) {
  // Single quotes: the value lands in SVG attributes and style text.
  const fontFamily = stack.replaceAll('"', "'");
  const themeCSS = [`text, tspan { font-family: ${fontFamily} !important; }`, "b, strong { font-weight: 600; }"].join("\n");
  return {
    fontFamily,
    themeVariables: { fontFamily },
    themeCSS,
    journey: { titleFontFamily: fontFamily, taskFontFamily: fontFamily },
    timeline: { taskFontFamily: fontFamily },
    sequence: { actorFontFamily: fontFamily, noteFontFamily: fontFamily, messageFontFamily: fontFamily, actorFontWeight: 400, noteFontWeight: 400, messageFontWeight: 400 },
  };
}

/**
 * One of the app's two weights for a CSS/SVG weight value: bold, bolder and anything from 600 up (decimals included)
 * become 600; normal, lighter and anything below 600 become 400. Other values (inherit, var(...)) stay as they are.
 */
export function appWeight(value: string): string {
  const v = value.trim().toLowerCase();
  if (v === "bold" || v === "bolder") return "600";
  if (v === "normal" || v === "lighter") return "400";
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(v)) return value;
  return Number(v) >= 600 ? "600" : "400";
}

/** Rewrites the value of each font-weight declaration in CSS text. */
export const cssWeights = (css: string) =>
  css.replace(/(font-weight\s*:\s*)([\w.+-]+)/gi, (_, property: string, v: string) => property + appWeight(v));

/** The parts of a DOM element `mapSvgWeights` touches (an SVG element in the browser). */
export interface WeightNode {
  tagName: string;
  textContent: string | null;
  children: ArrayLike<WeightNode>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

/**
 * Maps every font weight under `root` to 400 or 600: the text of `<style>` elements, `style` attributes and
 * `font-weight` attributes. Other text (diagram labels and titles) is never changed, whatever it says.
 */
export function mapSvgWeights(root: WeightNode): void {
  if (root.tagName.toLowerCase() === "style") {
    root.textContent = cssWeights(root.textContent ?? "");
    return;
  }
  const style = root.getAttribute("style");
  if (style !== null) root.setAttribute("style", cssWeights(style));
  const weight = root.getAttribute("font-weight");
  if (weight !== null) root.setAttribute("font-weight", appWeight(weight));
  for (const child of Array.from(root.children)) mapSvgWeights(child);
}

/** `mapSvgWeights` on Mermaid's SVG markup, parsed into an inert template (nothing runs or loads) and serialized back. */
export function mapSvgMarkupWeights(svg: string): string {
  const template = document.createElement("template");
  template.innerHTML = svg;
  const el = template.content.firstElementChild;
  if (!el) return svg;
  mapSvgWeights(el);
  return el.outerHTML;
}
