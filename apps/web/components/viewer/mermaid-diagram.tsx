"use client";

import { useEffect, useState } from "react";
import { mapSvgMarkupWeights, mermaidFontConfig } from "@/lib/mermaid-fonts";

/**
 * Mermaid diagrams in Markdown (ticket 37). Untrusted input, so two layers:
 * - Mermaid runs with `securityLevel: "strict"` (no click handlers or links, labels sanitised) and SVG-only labels.
 * - The SVG is shown through `<img src="data:image/svg+xml,…">`. An image document never runs scripts or loads
 *   anything, whatever ends up in the SVG (ADR-017).
 * The library loads only when a page actually contains a diagram.
 */
type State = { kind: "loading" } | { kind: "ready"; src: string; width: number } | { kind: "error"; message: string };

/** Every render gets its own element ID: two renders sharing one (React dev mode runs effects twice) break Mermaid. */
let renderCount = 0;

let mermaidPromise: Promise<typeof import("mermaid").default> | null = null;
function loadMermaid() {
  mermaidPromise ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      theme: "neutral",
      // The interface font stack as authored (HC-11), Traditional Chinese included; weights are mapped after render.
      ...mermaidFontConfig(),
    });
    return mermaid;
  });
  return mermaidPromise;
}

export function MermaidDiagram({ source }: { source: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    const id = `arp-mermaid-${++renderCount}`;
    setState({ kind: "loading" });
    (async () => {
      try {
        const mermaid = await loadMermaid();
        const svg = mapSvgMarkupWeights((await mermaid.render(id, source)).svg);
        if (cancelled) return;
        const width = Number(/viewBox="[\d.-]+ [\d.-]+ ([\d.]+)/.exec(svg)?.[1] ?? 0);
        setState({ kind: "ready", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, width });
      } catch (e) {
        if (!cancelled) setState({ kind: "error", message: e instanceof Error ? e.message.split("\n")[0]! : String(e) });
      } finally {
        document.getElementById(`d${id}`)?.remove(); // Mermaid's scratch element after a failed render
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source]);

  if (state.kind === "loading") {
    return (
      <p role="status" className="my-3 text-xs text-muted-foreground">
        Rendering diagram…
      </p>
    );
  }
  if (state.kind === "error") {
    return (
      <figure className="my-3" data-testid="mermaid-error">
        <figcaption className="mb-1 text-xs text-destructive">Couldn&apos;t render this diagram: {state.message}. Showing its source.</figcaption>
        <pre className="overflow-auto rounded-md bg-muted p-3 font-mono text-xs">{source}</pre>
      </figure>
    );
  }
  return (
    <figure className="my-3 overflow-auto rounded-md border bg-white p-3" data-testid="mermaid-diagram">
      {/* eslint-disable-next-line @next/next/no-img-element -- a data URL; an <img> is what keeps the SVG inert */}
      <img src={state.src} alt={`Diagram: ${diagramSummary(source)}`} style={state.width ? { width: state.width, maxWidth: "100%" } : undefined} className="mx-auto h-auto" />
    </figure>
  );
}

/** A short text alternative: the diagram type and its first labels. */
function diagramSummary(source: string): string {
  const lines = source.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const kind = lines[0]?.split(/\s+/)[0] ?? "diagram";
  return `${kind}, ${lines.length - 1} lines of definition`;
}
