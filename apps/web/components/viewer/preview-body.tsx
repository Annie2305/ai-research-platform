"use client";

import { useEffect, useRef, useState } from "react";
import type { File as ApiFile, FileVersion } from "@arp/shared-types";
import { Button } from "@/components/ui/button";
import { ApiRequestError, api } from "@/lib/api";
import type { ViewerFormat } from "@/lib/viewer-formats";

interface Props {
  file: ApiFile;
  version: FileVersion;
  format: ViewerFormat;
  /** HTML source with unsaved edits; the preview always shows the saved version. */
  dirtySource: string | null;
}

/**
 * Previews that must never run with application privileges (PR-4.3, ADR-017):
 * - HTML and SVG: a short-lived content-origin URL in `<iframe sandbox="">` (no allowances at all), never inlined.
 * - PNG and JPEG: a content-origin `<img>`. The server only issues tokens after its magic-byte check.
 * - PDF: PDF.js in the app with document scripting and eval disabled.
 */
export function PreviewBody({ file, version, format, dirtySource }: Props) {
  if (format === "pdf") return <PdfPreview file={file} version={version} />;
  return <ContentOriginPreview file={file} version={version} format={format} dirtySource={dirtySource} />;
}

type TokenState = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; url: string };

function ContentOriginPreview({ file, version, format, dirtySource }: Props) {
  const [state, setState] = useState<TokenState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    api.createPreviewToken(file.id!, version.id!).then(
      (t) => !cancelled && setState({ kind: "ready", url: t.url ?? "" }),
      (e: unknown) =>
        !cancelled &&
        setState({
          kind: "error",
          message:
            e instanceof ApiRequestError && e.error.code === "unsupported_media_type"
              ? "This file can't be previewed safely."
              : `Couldn't load the preview: ${e instanceof Error ? e.message : String(e)}.`,
        }),
    );
    return () => {
      cancelled = true;
    };
  }, [file.id, version.id, attempt]);

  if (state.kind === "loading") return <p className="p-6 text-sm text-muted-foreground" role="status">Loading preview…</p>;
  if (state.kind === "error") {
    return (
      <div role="alert" className="grid justify-items-start gap-2 p-6 text-sm text-destructive">
        <p>{state.message}</p>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
          <Button variant="outline" size="sm" asChild>
            <a href={`/api/v1/files/${encodeURIComponent(file.id!)}/versions/${encodeURIComponent(version.id!)}/content`} download>
              Download instead
            </a>
          </Button>
        </div>
      </div>
    );
  }

  if (format === "image") {
    return (
      <div className="grid min-h-full place-items-center bg-muted/30 p-6">
        {/* eslint-disable-next-line @next/next/no-img-element -- content-origin bytes must not go through the app's image optimiser */}
        <img src={state.url} alt={`${file.name}, version ${version.version}`} referrerPolicy="no-referrer" className="max-h-full max-w-full object-contain shadow-sm" data-testid="image-preview" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {dirtySource !== null && (
        <p className="shrink-0 border-b px-3 py-1.5 text-xs text-muted-foreground">
          The preview shows the saved version (v{version.version}). Save to preview your edits.
        </p>
      )}
      <iframe
        src={state.url}
        // An empty sandbox: no scripts, forms, popups, top navigation or same-origin access.
        sandbox=""
        referrerPolicy="no-referrer"
        title={`Preview of ${file.name}, version ${version.version}`}
        className="min-h-0 w-full flex-1 bg-white"
        data-testid="isolated-preview"
      />
    </div>
  );
}

type PdfState = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; pages: number };

function PdfPreview({ file, version }: Pick<Props, "file" | "version">) {
  const [state, setState] = useState<PdfState>({ kind: "loading" });
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | undefined;
    (async () => {
      try {
        const pdfjs = await loadPdfJs();
        const res = await fetch(`/api/v1/files/${encodeURIComponent(file.id!)}/versions/${encodeURIComponent(version.id!)}/content`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const task = pdfjs.getDocument({
          data: new Uint8Array(await res.arrayBuffer()),
          enableXfa: false,
          // PDF.js 6 has no eval path. Scripting is off: the PDF.js viewer's scripting sandbox is never loaded, so document JavaScript can't run.
        });
        destroy = () => void task.destroy();
        const doc = await task.promise;
        if (cancelled) return;
        const host = container.current!;
        host.replaceChildren();
        // Audit #6: a canvas at 1.5× and devicePixelRatio costs ~17 MB per page, so pages are sized placeholders until
        // they come near the viewport, and their backing store is released again when they scroll far away.
        const pages: { n: number; canvas: HTMLCanvasElement; task?: { cancel(): void }; drawn: boolean }[] = [];
        for (let n = 1; n <= doc.numPages; n++) {
          const viewport = (await doc.getPage(n)).getViewport({ scale: 1.5 });
          if (cancelled) return;
          const canvas = document.createElement("canvas");
          canvas.width = 0;
          canvas.height = 0;
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
          canvas.className = "mx-auto mb-4 block max-w-full bg-white shadow-sm";
          canvas.setAttribute("role", "img");
          canvas.setAttribute("aria-label", `Page ${n} of ${doc.numPages}`);
          canvas.dataset.page = String(n);
          host.append(canvas);
          pages.push({ n, canvas, drawn: false });
        }
        const draw = async (p: (typeof pages)[number]) => {
          if (p.drawn || cancelled) return;
          p.drawn = true;
          const page = await doc.getPage(p.n);
          const viewport = page.getViewport({ scale: 1.5 });
          p.canvas.width = Math.floor(viewport.width * devicePixelRatio);
          p.canvas.height = Math.floor(viewport.height * devicePixelRatio);
          const task = page.render({ canvas: p.canvas, viewport, transform: devicePixelRatio === 1 ? undefined : [devicePixelRatio, 0, 0, devicePixelRatio, 0, 0] });
          p.task = task;
          await task.promise.catch(() => undefined); // cancelled when scrolled away
          p.canvas.dataset.rendered = p.drawn ? "true" : "false";
        };
        const release = (p: (typeof pages)[number]) => {
          if (!p.drawn) return;
          p.task?.cancel();
          p.drawn = false;
          p.canvas.width = 0;
          p.canvas.height = 0;
          delete p.canvas.dataset.rendered;
        };
        const observer = new IntersectionObserver((entries) => {
          for (const e of entries) {
            const p = pages[Number((e.target as HTMLElement).dataset.page) - 1]!;
            if (e.isIntersecting) void draw(p);
            else release(p);
          }
        }, { rootMargin: "1200px 0px" });
        pages.forEach((p) => observer.observe(p.canvas));
        const destroyDoc = destroy;
        destroy = () => { observer.disconnect(); destroyDoc?.(); };
        if (!cancelled) setState({ kind: "ready", pages: doc.numPages });
      } catch (e) {
        if (!cancelled) setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    })();
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [file.id, version.id]);

  return (
    <div className="min-h-full bg-muted/30 p-6" data-testid="pdf-preview">
      {state.kind === "loading" && <p role="status" className="text-sm text-muted-foreground">Rendering PDF…</p>}
      {state.kind === "error" && (
        <div role="alert" className="grid justify-items-start gap-2 text-sm text-destructive">
          <p>Couldn't render this PDF: {state.message}.</p>
          <Button variant="outline" size="sm" asChild>
            <a href={`/api/v1/files/${encodeURIComponent(file.id!)}/versions/${encodeURIComponent(version.id!)}/content`} download>
              Download instead
            </a>
          </Button>
        </div>
      )}
      <div ref={container} aria-label={`${file.name}, ${state.kind === "ready" ? `${state.pages} pages` : "PDF"}`} role="group" />
    </div>
  );
}

/** Loads PDF.js once, with its worker served from the app's own origin (CSP `script-src 'self'`). */
let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;
function loadPdfJs() {
  pdfjsPromise ??= import("pdfjs-dist").then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerPort = new Worker(new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url), { type: "module" });
    return pdfjs;
  });
  return pdfjsPromise;
}
