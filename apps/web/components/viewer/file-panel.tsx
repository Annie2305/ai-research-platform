"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { File as ApiFile, FileVersion } from "@arp/shared-types";
import { Download, Eye, Pencil, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiRequestError, api } from "@/lib/api";
import { parseCsv, serializeCsv, type CsvDocument } from "@/lib/csv";
import { formatBytes, formatDateTime, provenanceLabel } from "@/lib/format";
import { cn } from "@/lib/utils";
import { EDITABLE_FORMATS, PREVIEW_LIMIT_BYTES, versionContentUrl, viewerFormat, type ViewerFormat } from "@/lib/viewer-formats";
import { CsvGrid } from "./csv-grid";
import { MarkdownView } from "./markdown-view";
import { PreviewBody } from "./preview-body";

interface Props {
  fileId: string;
  workbenchId: string;
  canWrite: boolean;
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
  /** A new version or file was saved: the explorer refreshes. */
  onSaved: () => void;
  /** Opens another file in a new tab (used by "Save my edits as a copy"). */
  onOpenFile: (file: ApiFile) => void;
  /** Keeps the tab title in sync with renames. */
  onMeta: (file: ApiFile) => void;
}

type Load =
  | { kind: "loading" }
  | { kind: "error"; message: string; gone: boolean }
  | { kind: "ready"; file: ApiFile; version: FileVersion; history: FileVersion[]; format: ViewerFormat; tooLarge: boolean };

const TEXT_FORMATS: ReadonlySet<ViewerFormat> = new Set(["csv", "markdown", "txt", "html"]);

/** One open file: loads the latest version, renders it by format, and saves edits as new versions (PR-4.2, PR-4.4). */
export function FilePanel({ fileId, workbenchId, canWrite, active, onDirtyChange, onSaved, onOpenFile, onMeta }: Props) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [text, setText] = useState<string>("");
  const [csv, setCsv] = useState<CsvDocument | null>(null);
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<{ base: number } | null>(null);
  const [notice, setNotice] = useState<{ kind: "status" | "error"; text: string } | null>(null);

  const markDirty = (d: boolean) => {
    setDirty(d);
    onDirtyChange(d);
  };

  const reload = useCallback(async () => {
    setLoad({ kind: "loading" });
    setConflict(null);
    try {
      const [file, history] = await Promise.all([api.getFile(fileId), api.listVersions(fileId)]);
      const version = history[0]!;
      const format = viewerFormat(version.media_type);
      const limit = format === "unsupported" ? 0 : PREVIEW_LIMIT_BYTES[format];
      const tooLarge = format !== "unsupported" && (version.size ?? 0) > limit;
      if (TEXT_FORMATS.has(format) && !tooLarge) {
        const body = await api.readVersionText(fileId, version.id!);
        setText(body);
        setCsv(format === "csv" ? parseCsv(body) : null);
      }
      onMeta(file);
      setLoad({ kind: "ready", file, version, history, format, tooLarge });
      setDirty(false);
      onDirtyChange(false);
    } catch (e) {
      const gone = e instanceof ApiRequestError && e.status === 404;
      setLoad({ kind: "error", gone, message: gone ? "This file was deleted or you no longer have access to it." : errorText(e) });
    }
    // onMeta and onDirtyChange are stable enough for a load; re-running on their identity would refetch on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const ready = load.kind === "ready" ? load : null;
  const editable = !!ready && canWrite && !ready.file.shared && !ready.tooLarge && EDITABLE_FORMATS.has(ready.format);

  const currentBody = () => (ready?.format === "csv" && csv ? serializeCsv(csv) : text);

  async function save() {
    if (!ready || !dirty || saving) return;
    setSaving(true);
    setNotice(null);
    const body = currentBody();
    try {
      const version = await api.saveContent(fileId, ready.version.version!, body);
      setLoad({ ...ready, version, history: [version, ...ready.history] });
      markDirty(false);
      setNotice({ kind: "status", text: `Saved as v${version.version}.` });
      onSaved();
    } catch (e) {
      if (e instanceof ApiRequestError && e.error.code === "version_conflict") setConflict({ base: ready.version.version! });
      else setNotice({ kind: "error", text: `Couldn't save: ${errorText(e)}. Your edits are still here; try again.` });
    } finally {
      setSaving(false);
    }
  }

  async function saveAsCopy() {
    if (!ready) return;
    setSaving(true);
    try {
      const folderPath = (ready.file.path ?? "").replace(/\/[^/]*$/, "") || "/";
      const siblings = await api.listFolder(workbenchId, ready.file.folder_id);
      const taken = [...(siblings.files ?? []), ...(siblings.folders ?? [])].map((e) => e.name ?? "");
      const name = copyName(ready.file.name ?? "file", taken);
      const created = await api.uploadFile(workbenchId, (folderPath === "/" ? "" : folderPath) + "/" + name, new Blob([currentBody()]));
      onSaved();
      // Your edits are safe in the copy, so this tab moves on to the latest version.
      await reload();
      setNotice({ kind: "status", text: `Saved your edits as ${name}. This tab now shows the latest version.` });
      onOpenFile(await api.getFile(created.file_id!));
    } catch (e) {
      setNotice({ kind: "error", text: `Couldn't save a copy: ${errorText(e)}. Try again.` });
    } finally {
      setSaving(false);
    }
  }

  // Cmd/Ctrl+S saves the active tab.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  if (load.kind === "loading") return <Centered><p role="status">Loading file…</p></Centered>;
  if (load.kind === "error") {
    return (
      <Centered>
        <p role="alert">{load.message}</p>
        {!load.gone && (
          <Button variant="outline" size="sm" onClick={() => void reload()}>
            Try again
          </Button>
        )}
      </Centered>
    );
  }

  const { file, version, history, format, tooLarge } = load;
  const hasModes = editable && (format === "markdown" || format === "html");
  const downloadHref = versionContentUrl(file, version.id!);

  let body: ReactNode;
  if (tooLarge) {
    body = (
      <Centered>
        <p>
          This file is {formatBytes(version.size ?? 0)}, above the {formatBytes(PREVIEW_LIMIT_BYTES[format as Exclude<ViewerFormat, "unsupported">])}{" "}
          preview limit for this format.
        </p>
        <DownloadButton href={downloadHref} />
      </Centered>
    );
  } else if (format === "csv" && csv) {
    body = (
      <CsvGrid
        name={file.name ?? ""}
        rows={csv.rows}
        editable={editable}
        onChange={(rows) => {
          setCsv({ ...csv, rows });
          markDirty(true);
        }}
      />
    );
  } else if ((format === "markdown" || format === "html") && editable && mode === "edit") {
    body = <SourceEditor label={`Source of ${file.name}`} value={text} onChange={(v) => (setText(v), markDirty(true))} />;
  } else if (format === "markdown") {
    body = <MarkdownView source={text} />;
  } else if (format === "txt") {
    body = editable ? (
      <SourceEditor label={`Contents of ${file.name}`} value={text} onChange={(v) => (setText(v), markDirty(true))} />
    ) : (
      <pre className="px-6 py-5 font-mono text-sm whitespace-pre-wrap break-words">{text}</pre>
    );
  } else if (format === "unsupported") {
    body = (
      <Centered>
        <p>Files of this type ({version.media_type}) can be stored and downloaded, but not previewed.</p>
        <DownloadButton href={downloadHref} />
      </Centered>
    );
  } else {
    body = <PreviewBody file={file} version={version} format={format} dirtySource={dirty ? text : null} />;
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={file.path}>
            {file.path}
          </p>
          <p className="truncate text-xs text-muted-foreground" data-testid="version-info">
            <span className="tabular-nums">v{version.version}</span>
            {", "}
            {provenanceLabel(version, history)}
            {version.created_at ? `, ${formatDateTime(version.created_at)}` : ""}
            {file.shared ? ", shared with this workbench (read-only)" : ""}
          </p>
        </div>
        <div className="flex items-center gap-1">
          {dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}
          {hasModes && (
            <div role="group" aria-label="View mode" className="flex rounded-md border p-0.5">
              <Button variant={mode === "preview" ? "secondary" : "ghost"} size="xs" aria-pressed={mode === "preview"} onClick={() => setMode("preview")}>
                <Eye aria-hidden /> Preview
              </Button>
              <Button variant={mode === "edit" ? "secondary" : "ghost"} size="xs" aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>
                <Pencil aria-hidden /> Edit source
              </Button>
            </div>
          )}
          {editable && (
            <Button size="xs" disabled={!dirty || saving} onClick={() => void save()} title={`Save as a new version (${isMac() ? "⌘\u00a0S" : "Ctrl+S"})`}>
              <Save aria-hidden />
              {saving ? "Saving…" : "Save"}
            </Button>
          )}
          <Button variant="ghost" size="icon-xs" asChild>
            <a href={downloadHref} download aria-label={`Download ${file.name} v${version.version}`}>
              <Download aria-hidden />
            </a>
          </Button>
        </div>
      </div>

      {conflict && (
        <div role="alert" className="flex shrink-0 flex-col gap-2 border-b bg-destructive/5 px-3 py-2 text-sm">
          <p>
            Someone saved a newer version while you were editing v{conflict.base}. Your edits weren't saved. Reload the latest version (your
            edits are discarded) or save your edits as a separate copy.
          </p>
          <div className="flex gap-2">
            <Button size="xs" variant="outline" disabled={saving} onClick={() => void reload()}>
              Reload latest
            </Button>
            <Button size="xs" disabled={saving} onClick={() => void saveAsCopy()}>
              Save my edits as a copy
            </Button>
          </div>
        </div>
      )}

      <div className="empty:hidden">
        {notice && (
          <p role={notice.kind === "error" ? "alert" : "status"} className={cn("border-b px-3 py-1.5 text-xs", notice.kind === "error" ? "text-destructive" : "text-muted-foreground")}>
            {notice.text}
          </p>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">{body}</div>
    </div>
  );
}

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function SourceEditor({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <textarea
      aria-label={label}
      value={value}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => onChange(e.target.value)}
      className="block h-full min-h-64 w-full resize-none bg-background px-6 py-5 font-mono text-sm leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
    />
  );
}

function DownloadButton({ href }: { href: string }) {
  return (
    <Button variant="outline" size="sm" asChild>
      <a href={href} download>
        <Download aria-hidden /> Download
      </a>
    </Button>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="grid h-full min-h-40 place-content-center justify-items-center gap-3 p-6 text-center text-sm text-muted-foreground">{children}</div>;
}

function copyName(name: string, taken: readonly string[]): string {
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const candidate = `${base} (my edits)${n === 1 ? "" : ` ${n}`}${ext}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

function errorText(e: unknown): string {
  if (e instanceof ApiRequestError) return e.error.code === "forbidden" ? "you don't have permission to change this file" : e.message;
  return e instanceof Error ? e.message : String(e);
}
