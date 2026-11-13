"use client";

import Markdown, { type Components } from "react-markdown";

/**
 * Markdown preview (PR-4.1, ADR-017): raw HTML is never rendered (react-markdown ignores it unless a raw-HTML
 * plugin is added, and none is), output is React elements only (no innerHTML), remote images are not loaded,
 * and links are limited to http, https and mailto.
 */
const SAFE_URL = /^(https?:|mailto:)/i;

export function safeUrl(url: string): string {
  return SAFE_URL.test(url.trim()) ? url : "";
}

const components: Components = {
  h1: (p) => <h1 className="mt-6 mb-3 text-2xl font-semibold text-balance first:mt-0" {...p} />,
  h2: (p) => <h2 className="mt-6 mb-2 text-xl font-semibold text-balance first:mt-0" {...p} />,
  h3: (p) => <h3 className="mt-5 mb-2 text-base font-semibold first:mt-0" {...p} />,
  p: (p) => <p className="my-3 leading-relaxed" {...p} />,
  ul: (p) => <ul className="my-3 list-disc space-y-1 pl-6" {...p} />,
  ol: (p) => <ol className="my-3 list-decimal space-y-1 pl-6" {...p} />,
  blockquote: (p) => <blockquote className="my-3 border-l-2 pl-4 text-muted-foreground" {...p} />,
  code: (p) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]" {...p} />,
  pre: (p) => <pre className="my-3 overflow-auto rounded-md bg-muted p-3 text-sm [&_code]:bg-transparent [&_code]:p-0" {...p} />,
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
