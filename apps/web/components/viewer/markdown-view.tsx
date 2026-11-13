"use client";

import Markdown, { type Components } from "react-markdown";
import { MermaidDiagram } from "./mermaid-diagram";

/**
 * Markdown preview (PR-4.1, ADR-017): raw HTML is never rendered (react-markdown ignores it unless a raw-HTML
 * plugin is added, and none is), output is React elements only (no innerHTML), remote images are not loaded,
 * and links are limited to http, https and mailto. ```mermaid blocks render as inert diagram images.
 */
const SAFE_URL = /^(https?:|mailto:)/i;

export function safeUrl(url: string): string {
  return SAFE_URL.test(url.trim()) ? url : "";
}

const components: Components = {
  h1: ({ node: _node, ...p }) => <h1 className="mt-6 mb-3 text-2xl font-semibold text-balance first:mt-0" {...p} />,
  h2: ({ node: _node, ...p }) => <h2 className="mt-6 mb-2 text-xl font-semibold text-balance first:mt-0" {...p} />,
  h3: ({ node: _node, ...p }) => <h3 className="mt-5 mb-2 text-base font-semibold first:mt-0" {...p} />,
  p: ({ node: _node, ...p }) => <p className="my-3 leading-relaxed" {...p} />,
  ul: ({ node: _node, ...p }) => <ul className="my-3 list-disc space-y-1 pl-6" {...p} />,
  ol: ({ node: _node, ...p }) => <ol className="my-3 list-decimal space-y-1 pl-6" {...p} />,
  blockquote: ({ node: _node, ...p }) => <blockquote className="my-3 border-l-2 pl-4 text-muted-foreground" {...p} />,
  code: ({ node: _node, ...p }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]" {...p} />,
  pre: ({ node, ...p }) => {
    // ```mermaid fences render as diagrams (ticket 37); everything else stays a code block.
    const code = node?.children[0];
    const classes = code && code.type === "element" ? code.properties.className : undefined;
    if (Array.isArray(classes) && classes.includes("language-mermaid") && code?.type === "element") {
      const source = code.children.map((c) => (c.type === "text" ? c.value : "")).join("");
      return <MermaidDiagram source={source} />;
    }
    return <pre className="my-3 overflow-auto rounded-md bg-muted p-3 text-sm [&_code]:bg-transparent [&_code]:p-0" {...p} />;
  },
  hr: () => <hr className="my-6 border-border" />,
  a: ({ href, children }) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  // No remote (or any) image loads from Markdown: show what it would have been.
  img: ({ alt }) => <span className="text-muted-foreground">[Image not loaded{alt ? `: ${alt}` : ""}]</span>,
};

export function MarkdownView({ source, compact = false }: { source: string; compact?: boolean }) {
  return (
    <article className={compact ? "text-sm [&>*:first-child]:mt-0 [&>*:last-child]:mb-0" : "max-w-[72ch] px-6 py-5 text-sm"} data-testid={compact ? undefined : "markdown-preview"}>
      <Markdown skipHtml urlTransform={safeUrl} components={components}>
        {source}
      </Markdown>
    </article>
  );
}
