"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { File as ApiFile, FileVersion } from "@arp/shared-types";
import { Check, ChevronDown, Download, Eye, History, Pencil, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ApiRequestError, InvalidTextEncodingError, api } from "@/lib/api";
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
  /** Bumped to open the version picker (the explorer's "Version history" action). */
  versionsSignal?: number;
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
  | { kind: "ready"; file: ApiFile; version: FileVersion; history: FileVersion[]; format: ViewerFormat; tooLarge: boolean; downloadOnly: string | null };

/** An older version opened from the version picker: always read-only. */
type Viewed =
  | { kind: "loading"; version: FileVersion }
  | { kind: "ready"; version: FileVersion; format: ViewerFormat; tooLarge: boolean; text: string; csv: CsvDocument | null; downloadOnly: string | null }
  | { kind: "error"; version: FileVersion; message: string };

const TEXT_FORMATS: ReadonlySet<ViewerFormat> = new Set(["csv", "markdown", "txt", "html"]);

const tooLargeFor = (format: ViewerFormat, size: number) => format !== "unsupported" && size > PREVIEW_LIMIT_BYTES[format];

/**
 * One open file (PR-4.2, PR-4.4). Opens in Preview; Edit is an explicit switch so a stray click never changes a file.
 * Edits save as a new version. The version picker opens any older version read-only, with restore for writers.
 */
export function FilePanel({ fileId, workbenchId, canWrite, active, versionsSignal = 0, onDirtyChange, onSaved, onOpenFile, onMeta }: Props) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [text, setText] = useState<string>("");
  const [csv, setCsv] = useState<CsvDocument | null>(null);
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<{ base: number } | null>(null);
  const [notice, setNotice] = useState<{ kind: "status" | "error"; text: string } | null>(null);
  const [viewed, setViewed] = useState<Viewed | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const markDirty = (d: boolean) => {
    setDirty(d);
    onDirtyChange(d);
  };

  const reload = useCallback(async () => {
    setLoad({ kind: "loading" });
    setConflict(null);
    setViewed(null);
    setMode("preview");
    try {
      const [file, history] = await Promise.all([api.getFile(fileId), api.listVersions(fileId)]);
      const version = history[0]!;
      const format = viewerFormat(version.media_type);
      const tooLarge = tooLargeFor(format, version.size ?? 0);
      let downloadOnly: string | null = null;
      if (TEXT_FORMATS.has(format) && !tooLarge) {
        try {
          const body = await api.readVersionText(fileId, version.id!);
          setText(body);
          setCsv(format === "csv" ? parseCsv(body) : null);
        } catch (e) {
          if (!(e instanceof InvalidTextEncodingError)) throw e;
          downloadOnly = e.message;
        }
      }
      onMeta(file);
      setLoad({ kind: "ready", file, version, history, format, tooLarge, downloadOnly });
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

  // The explorer's "Version history" action opens the picker, once the file has loaded.
  const handledSignal = useRef(0);
  const isReady = load.kind === "ready";
  useEffect(() => {
    if (isReady && versionsSignal > handledSignal.current) {
      handledSignal.current = versionsSignal;
      setPickerOpen(true);
    }
  }, [versionsSignal, isReady]);

  const ready = load.kind === "ready" ? load : null;
  const writable = !!ready && canWrite && !ready.file.shared;
  const editable = writable && !ready!.tooLarge && !ready!.downloadOnly && EDITABLE_FORMATS.has(ready!.format) && !viewed;
  const editing = editable && mode === "edit";

  const currentBody = () => (ready?.format === "csv" && csv ? serializeCsv(csv) : text);

  async function viewVersion(v: FileVersion) {
    if (!ready) return;
    setNotice(null);
    if (v.id === ready.version.id) return setViewed(null);
    setMode("preview");
    setViewed({ kind: "loading", version: v });
    const format = viewerFormat(v.media_type);
    const tooLarge = tooLargeFor(format, v.size ?? 0);
    try {
      const body = TEXT_FORMATS.has(format) && !tooLarge ? await api.readVersionText(fileId, v.id!) : "";
      setViewed({ kind: "ready", version: v, format, tooLarge, text: body, csv: format === "csv" ? parseCsv(body) : null, downloadOnly: null });
    } catch (e) {
      if (e instanceof InvalidTextEncodingError) setViewed({ kind: "ready", version: v, format, tooLarge, text: "", csv: null, downloadOnly: e.message });
      else setViewed({ kind: "error", version: v, message: errorText(e) });
    }
  }

  async function restore(v: FileVersion) {
    setSaving(true);
    try {
      const created = await api.restoreVersion(fileId, v.id!);
      await reload();
      setNotice({ kind: "status", text: `Restored v${v.version} as v${created.version}.` });
      onSaved();
    } catch (e) {
      setNotice({ kind: "error", text: `Couldn't restore v${v.version}: ${errorText(e)}. Try again.` });
    } finally {
      setSaving(false);
    }
  }

  async function save() {
    if (!ready || !dirty || saving) return;
    setSaving(true);
    setNotice(null);
    const body = currentBody();
    try {
      const version = await api.saveContent(fileId, ready.version.version!, body);
      setLoad({ ...ready, version, history: [version, ...ready.history] });
      markDirty(false);
      setMode("preview");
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

  const { file, version: latest, history } = load;
  const shown = viewed?.version ?? latest;
  const downloadHref = versionContentUrl(file, shown.id!);

  /** Renders one version of the file. Only the latest version, in edit mode, gets editors. */
  const renderBody = (v: FileVersion, format: ViewerFormat, tooLarge: boolean, bodyText: string, bodyCsv: CsvDocument | null, edit: boolean, downloadOnly: string | null): ReactNode => {
    const href = versionContentUrl(file, v.id!);
    if (downloadOnly) return <Centered><p>{downloadOnly}</p><DownloadButton href={href} /></Centered>;
    if (tooLarge) {
      return (
        <Centered>
          <p>
            This file is {formatBytes(v.size ?? 0)}, above the {formatBytes(PREVIEW_LIMIT_BYTES[format as Exclude<ViewerFormat, "unsupported">])} preview limit for
            this format.
          </p>
          <DownloadButton href={href} />
        </Centered>
      );
    }
    if (format === "csv" && bodyCsv) {
      return (
        <CsvGrid
          key={v.id}
          name={file.name ?? ""}
          rows={bodyCsv.rows}
          editable={edit}
          onChange={(rows) => {
            setCsv({ ...bodyCsv, rows });
            markDirty(true);
          }}
        />
      );
    }
    if ((format === "markdown" || format === "html" || format === "txt") && edit) {
      return <SourceEditor label={`${format === "txt" ? "Contents" : "Source"} of ${file.name}`} value={bodyText} onChange={(t) => (setText(t), markDirty(true))} />;
    }
    if (format === "markdown") return <MarkdownView source={bodyText} />;
    if (format === "txt") return <pre className="px-6 py-5 font-mono text-sm whitespace-pre-wrap break-words" data-testid="text-preview">{bodyText}</pre>;
    if (format === "unsupported") {
      return (
        <Centered>
          <p>Files of this type ({v.media_type}) can be stored and downloaded, but not previewed.</p>
          <DownloadButton href={href} />
        </Centered>
      );
    }
    return <PreviewBody file={file} version={v} format={format} dirtySource={dirty && v.id === latest.id ? text : null} />;
  };

  let body: ReactNode;
  if (!viewed) body = renderBody(latest, load.format, load.tooLarge, text, csv, editing, load.downloadOnly);
  else if (viewed.kind === "loading") body = <Centered><p role="status">Loading v{viewed.version.version}…</p></Centered>;
  else if (viewed.kind === "error") body = <Centered><p role="alert">Couldn&apos;t load v{viewed.version.version}: {viewed.message}. Pick it again to retry.</p></Centered>;
  else body = renderBody(viewed.version, viewed.format, viewed.tooLarge, viewed.text, viewed.csv, false, viewed.downloadOnly);

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={file.path}>
            {file.path}
          </p>
          <p className="truncate text-xs text-muted-foreground" data-testid="version-info">
            <span className="tabular-nums">v{shown.version}</span>
            {", "}
            {provenanceLabel(shown, history)}
            {shown.created_at ? `, ${formatDateTime(shown.created_at)}` : ""}
            {file.shared ? ", shared with this workbench (read-only)" : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}

          <DropdownMenu open={pickerOpen} onOpenChange={setPickerOpen}>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="xs" aria-label={`Version: v${shown.version}${viewed ? "" : " (latest)"}. Choose a version`}>
                <History aria-hidden />
                <span className="tabular-nums">v{shown.version}</span>
                <ChevronDown aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 w-72 overflow-auto">
              <DropdownMenuLabel>Versions of {file.name}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {history.map((v) => (
                <DropdownMenuItem key={v.id} onSelect={() => void viewVersion(v)} className="items-start" data-testid="version-option">
                  <Check className={cn("mt-0.5", v.id === shown.id ? "opacity-100" : "opacity-0")} aria-hidden />
                  <span className="flex min-w-0 flex-col">
                    <span className="tabular-nums">
                      v{v.version}
                      {v.id === latest.id && <span className="ml-1.5 text-xs text-muted-foreground">latest</span>}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {provenanceLabel(v, history)}
                      {v.created_at ? `, ${formatDateTime(v.created_at)}` : ""}, {formatBytes(v.size ?? 0)}
                    </span>
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {editable && (
            <div role="group" aria-label="Mode" className="flex rounded-md border p-0.5">
              <Button variant={mode === "preview" ? "secondary" : "ghost"} size="xs" aria-pressed={mode === "preview"} onClick={() => setMode("preview")}>
                <Eye aria-hidden /> Preview
              </Button>
              <Button variant={mode === "edit" ? "secondary" : "ghost"} size="xs" aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>
                <Pencil aria-hidden /> Edit
              </Button>
            </div>
          )}
          {editable && (editing || dirty) && (
            <Button size="xs" disabled={!dirty || saving} onClick={() => void save()} title={`Save as a new version (${isMac() ? "⌘ S" : "Ctrl+S"})`}>
              <Save aria-hidden />
              {saving ? "Saving…" : "Save"}
            </Button>
          )}
          <Button variant="ghost" size="icon-xs" asChild>
            <a href={downloadHref} download aria-label={`Download ${file.name} v${shown.version}`}>
              <Download aria-hidden />
            </a>
          </Button>
        </div>
      </div>

      {viewed && (
        <div role="region" aria-label="Older version" className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/60 px-3 py-1.5 text-xs">
          <p className="min-w-0 flex-1">
            You&apos;re viewing v{viewed.version.version}, an older version. It&apos;s read-only.
            {dirty ? " Your unsaved edits to the latest version are kept." : ""}
          </p>
          <Button size="xs" variant="outline" onClick={() => setViewed(null)}>
            Back to latest
          </Button>
          {writable && (
            <Button
              size="xs"
              disabled={saving || dirty}
              title={dirty ? "Save or discard your edits first" : undefined}
              onClick={() => void restore(viewed.version)}
            >
              Restore as v{(latest.version ?? 0) + 1}
            </Button>
          )}
        </div>
      )}

      {conflict && (
        <div role="alert" className="flex shrink-0 flex-col gap-2 border-b bg-destructive/5 px-3 py-2 text-sm">
          <p>
            Someone saved a newer version while you were editing v{conflict.base}. Your edits weren&apos;t saved. Reload the latest version (your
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
