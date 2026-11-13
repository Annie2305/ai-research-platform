"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import type { File as ApiFile, Folder, FolderListing } from "@arp/shared-types";
import { ChevronDown, ChevronRight, FileText, Folder as FolderIcon, FolderInput, FolderOpen, FolderPlus, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiRequestError, api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { CreateFolderDialog } from "./create-folder-dialog";

/**
 * File Explorer (PR-5.1 to PR-5.3): the current workbench's logical folder tree, loaded one folder at a time.
 * Owners and editors upload, create folders and move items (drag and drop, or the Move button as the
 * keyboard and click alternative). Viewers browse only. Every write is re-checked by the API.
 */
interface Props {
  workbenchId: string;
  canWrite: boolean;
}

/** Listing key for the root folder, whose ID the listing route doesn't need. */
const ROOT = "";
/** dataTransfer type for items dragged inside the tree; anything else carrying "Files" is a desktop upload. */
const DRAG_TYPE = "application/x-arp-tree-item";

/** Generated contract types mark every property optional; the API always sends IDs. */
type Identified<T extends { id?: string }> = T & { id: string };
const hasId = <T extends { id?: string }>(entry: T): entry is Identified<T> => typeof entry.id === "string";

/** A folder as a destination: listing key (ROOT or folder ID) and display path. */
interface Place {
  key: string;
  path: string;
}
const ROOT_PLACE: Place = { key: ROOT, path: "/" };

/** A selected or moving tree item. `parent` is the folder it's listed in. */
interface Entry {
  kind: "file" | "folder";
  id: string;
  name: string;
  path: string;
  parent: Place;
}

type Notice = { kind: "status" | "error"; text: string } | null;

export function FileExplorer({ workbenchId, canWrite }: Props) {
  const [listings, setListings] = useState<Record<string, FolderListing>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<Entry | null>(null);
  const [moving, setMoving] = useState<Entry | null>(null);
  const [dragging, setDragging] = useState<Entry | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const loadedKeys = useRef<Set<string>>(new Set());

  /** Re-fetches one folder. Also the hook point for automatic refresh from the workbench event stream (ticket 02). */
  const refresh = useCallback(
    async (key: string) => {
      const listing = await api.listFolder(workbenchId, key === ROOT ? undefined : key);
      loadedKeys.current.add(key);
      setListings((prev) => ({ ...prev, [key]: listing }));
    },
    [workbenchId],
  );

  /** Re-fetches every loaded folder: a move changes two listings and, for folders, every path below it. */
  const refreshLoaded = useCallback(async () => {
    await Promise.all([...loadedKeys.current].map((k) => refresh(k).catch(() => undefined)));
  }, [refresh]);

  useEffect(() => {
    loadedKeys.current = new Set();
    setListings({});
    setExpanded(new Set());
    setSelected(null);
    setMoving(null);
    setNotice(null);
    setLoadError(null);
    refresh(ROOT).catch((e: unknown) => setLoadError(errorText(e)));
  }, [refresh]);

  // The root folder's real ID (needed to move items to the top level) comes from any root entry.
  const rootListing = listings[ROOT];
  const rootId = rootListing?.folders?.[0]?.parent_id ?? rootListing?.files?.[0]?.folder_id ?? null;

  /** Where uploads, new folders and moves go: the selected folder, or the selected file's folder, or the root. */
  const target: Place = !selected ? ROOT_PLACE : selected.kind === "folder" ? { key: selected.id, path: selected.path } : selected.parent;

  const expand = (key: string) => key !== ROOT && setExpanded((prev) => new Set(prev).add(key));

  const toggleFolder = (entry: Entry) => {
    setSelected(entry);
    const isOpen = expanded.has(entry.id);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (isOpen) next.delete(entry.id);
      else next.add(entry.id);
      return next;
    });
    if (!isOpen && !listings[entry.id]) {
      refresh(entry.id).catch((e: unknown) => setNotice({ kind: "error", text: `Couldn't open ${entry.path}: ${errorText(e)}` }));
    }
  };

  async function uploadFiles(files: readonly globalThis.File[], into: Place) {
    if (files.length === 0) return;
    setBusy(true);
    setNotice(null);
    const done: string[] = [];
    try {
      for (const file of files) {
        const version = await api.uploadFile(workbenchId, joinPath(into.path, file.name), file);
        done.push(`${file.name} (v${version.version})`);
      }
      setNotice({ kind: "status", text: `Uploaded ${done.join(", ")} to ${into.path}.` });
    } catch (e) {
      const prefix = done.length ? `Uploaded ${done.join(", ")}, then the upload stopped: ` : "Upload failed: ";
      setNotice({ kind: "error", text: prefix + errorText(e) });
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = "";
      await refresh(into.key).catch(() => undefined);
      expand(into.key);
    }
  }

  /** Why `entry` can't go into `dest`, or null when the move is allowed. */
  const moveProblem = (entry: Entry, dest: Place): string | null => {
    if (entry.parent.key === dest.key) return `${entry.name} is already in ${dest.path}.`;
    if (entry.kind === "folder" && (dest.key === entry.id || dest.path.startsWith(entry.path + "/"))) {
      return "A folder can't be moved into itself or one of its subfolders.";
    }
    return null;
  };

  async function moveEntry(entry: Entry, dest: Place) {
    const problem = moveProblem(entry, dest);
    if (problem) return setNotice({ kind: "error", text: problem });
    const destId = dest.key === ROOT ? rootId : dest.key;
    if (!destId) return setNotice({ kind: "error", text: "Couldn't find the top-level folder. Reload the page and try again." });
    setBusy(true);
    setNotice(null);
    try {
      if (entry.kind === "file") await api.moveFile(entry.id, destId);
      else await api.moveFolder(entry.id, destId);
      const path = joinPath(dest.path, entry.name);
      setSelected({ ...entry, path, parent: dest });
      setMoving(null);
      setNotice({ kind: "status", text: `Moved ${entry.name} to ${dest.path}.` });
      expand(dest.key);
      if (dest.key !== ROOT && !loadedKeys.current.has(dest.key)) loadedKeys.current.add(dest.key);
    } catch (e) {
      const conflict = e instanceof ApiRequestError && e.error.code === "conflict";
      setNotice({
        kind: "error",
        text: conflict ? `${dest.path} already has an item named “${entry.name}”. Choose another folder.` : `Move failed: ${errorText(e)}`,
      });
    } finally {
      setBusy(false);
      await refreshLoaded();
    }
  }

  // ---------------------------------------------------------------- drag and drop
  const dragHandlers = (entry: Entry) =>
    canWrite
      ? {
          draggable: true,
          onDragStart: (e: DragEvent) => {
            e.stopPropagation();
            e.dataTransfer.setData(DRAG_TYPE, entry.id);
            e.dataTransfer.effectAllowed = "move";
            setDragging(entry);
            setMoving(null);
          },
          onDragEnd: () => {
            setDragging(null);
            setDropKey(null);
          },
        }
      : {};

  /** Drop handlers for a folder (or the root area): accepts tree items it can hold, and files from the desktop. */
  const dropHandlers = (dest: Place) =>
    canWrite
      ? {
          onDragOver: (e: DragEvent) => {
            const internal = e.dataTransfer.types.includes(DRAG_TYPE);
            const external = !internal && e.dataTransfer.types.includes("Files");
            if (internal ? !dragging || moveProblem(dragging, dest) : !external) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = internal ? "move" : "copy";
            if (dropKey !== dest.key) setDropKey(dest.key);
          },
          onDragLeave: (e: DragEvent) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropKey === dest.key) setDropKey(null);
          },
          onDrop: (e: DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setDropKey(null);
            const entry = dragging;
            setDragging(null);
            if (entry) void moveEntry(entry, dest);
            else if (e.dataTransfer.files.length) void uploadFiles(Array.from(e.dataTransfer.files), dest);
          },
        }
      : {};

  // ---------------------------------------------------------------- rendering
  const targetListing = listings[target.key];
  const siblingNames = [...(targetListing?.folders ?? []), ...(targetListing?.files ?? [])]
    .map((entry) => entry.name)
    .filter((name): name is string => typeof name === "string");

  const renderEntries = (place: Place, level: number): ReactNode => {
    const listing = listings[place.key];
    if (!listing) return <TreeNote level={level}>Loading…</TreeNote>;
    const folders = (listing.folders ?? []).filter(hasId);
    const files = (listing.files ?? []).filter(hasId);
    if (folders.length === 0 && files.length === 0) {
      return (
        <TreeNote level={level}>
          {level === 1 ? (canWrite ? "No files yet. Upload a file or drop one here." : "This workbench has no files yet.") : "Empty folder"}
        </TreeNote>
      );
    }
    return (
      <>
        {folders.map((folder) => {
          const entry: Entry = { kind: "folder", id: folder.id, name: folder.name ?? "", path: folder.path ?? "/", parent: place };
          const self: Place = { key: folder.id, path: entry.path };
          return (
            <FolderItem
              key={folder.id}
              name={entry.name}
              level={level}
              open={expanded.has(folder.id)}
              selected={selected?.id === folder.id}
              dimmed={dragging?.id === folder.id || moving?.id === folder.id}
              dropTarget={dropKey === folder.id}
              onToggle={() => toggleFolder(entry)}
              {...dragHandlers(entry)}
              {...dropHandlers(self)}
            >
              {renderEntries(self, level + 1)}
            </FolderItem>
          );
        })}
        {files.map((file) => {
          const entry: Entry = { kind: "file", id: file.id, name: file.name ?? "", path: file.path ?? "", parent: place };
          return (
            <FileItem
              key={file.id}
              file={file}
              level={level}
              selected={selected?.id === file.id}
              dimmed={dragging?.id === file.id || moving?.id === file.id}
              onSelect={() => setSelected(entry)}
              {...dragHandlers(entry)}
            />
          );
        })}
      </>
    );
  };

  const moveHereProblem = moving ? moveProblem(moving, target) : null;

  // Move mode: the Move button disables itself, so focus goes to the instructions, and Escape works from anywhere.
  const movePanel = useRef<HTMLDivElement>(null);
  const isMoving = moving !== null;
  useEffect(() => {
    if (!isMoving) return;
    movePanel.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && setMoving(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMoving]);

  return (
    <div className="flex h-full flex-col text-sm">
      {canWrite && (
        <div className="flex flex-col gap-1 border-b px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-1">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => fileInput.current?.click()}>
              <Upload aria-hidden />
              Upload file
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setFolderDialogOpen(true)}>
              <FolderPlus aria-hidden />
              New folder
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || !selected || !!moving}
              title={selected ? `Move ${selected.name} to another folder` : "Select a file or folder to move"}
              onClick={() => selected && (setMoving(selected), setNotice(null))}
            >
              <FolderInput aria-hidden />
              Move
            </Button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              aria-hidden
              onChange={(e) => e.target.files?.length && void uploadFiles(Array.from(e.target.files), target)}
            />
          </div>
          <div className="flex min-w-0 items-center gap-1 px-1 text-xs text-muted-foreground">
            <span className="truncate" data-testid="explorer-target" title={target.path}>
              Into: {target.path}
            </span>
            {selected && !moving && (
              <Button variant="ghost" size="icon-xs" aria-label="Clear selection" onClick={() => setSelected(null)}>
                <X aria-hidden />
              </Button>
            )}
          </div>
        </div>
      )}

      {moving && (
        <div ref={movePanel} tabIndex={-1} role="region" aria-label="Move item" className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 flex flex-col gap-1.5 border-b bg-muted/60 px-3 py-2 text-xs">
          <p className="min-w-0 break-words">
            Moving <span className="font-medium">{moving.name}</span>. Select a destination folder, then choose Move here.
          </p>
          <div className="flex items-center gap-1">
            <Button size="xs" disabled={busy || !!moveHereProblem} onClick={() => void moveEntry(moving, target)}>
              Move here
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setMoving(null)}>
              Cancel
            </Button>
            <span className={cn("min-w-0 truncate", moveHereProblem ? "text-destructive" : "text-muted-foreground")} title={moveHereProblem ?? target.path}>
              {moveHereProblem ?? `to ${target.path}`}
            </span>
          </div>
        </div>
      )}

      <div aria-live="polite" className="empty:hidden">
        {notice && (
          <p
            role={notice.kind === "error" ? "alert" : "status"}
            className={cn("border-b px-3 py-1.5 text-xs break-words", notice.kind === "error" ? "text-destructive" : "text-muted-foreground")}
          >
            {notice.text}
          </p>
        )}
      </div>

      <div
        data-testid="explorer-root-drop"
        className={cn("min-h-0 flex-1 overflow-auto py-1", dragging && "select-none", dropKey === ROOT && "bg-accent/50 ring-1 ring-inset ring-ring/40")}
        {...dropHandlers(ROOT_PLACE)}
      >
        {loadError ? (
          <p role="alert" className="px-3 py-2 text-xs text-destructive">
            Couldn't load files: {loadError}. Reload the page to try again.
          </p>
        ) : (
          // Bottom padding keeps empty space to drop on, which moves items to the top level.
          <ul role="tree" aria-label="Workbench files" className="pb-8">
            {renderEntries(ROOT_PLACE, 1)}
          </ul>
        )}
      </div>

      {canWrite && (
        <CreateFolderDialog
          open={folderDialogOpen}
          onOpenChange={setFolderDialogOpen}
          parentPath={target.path}
          siblingNames={siblingNames}
          onSubmit={async (name) => {
            const t = target;
            await api.createFolder(workbenchId, t.key === ROOT ? undefined : t.key, name);
            setNotice({ kind: "status", text: `Created folder ${joinPath(t.path, name)}.` });
            await refresh(t.key);
            expand(t.key);
          }}
        />
      )}
    </div>
  );
}

type DragProps = Partial<{
  draggable: boolean;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: (e: DragEvent) => void;
  onDragOver: (e: DragEvent) => void;
  onDragLeave: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
}>;

const rowClass = (selected: boolean, dimmed: boolean) =>
  cn(
    "flex cursor-pointer items-center gap-1 rounded-md py-1 pr-2 hover:bg-muted",
    selected && "bg-muted font-medium",
    dimmed && "opacity-50",
  );

/** Tree rows: the ARIA tree pattern puts focus and keys on the treeitem; the inner row only adds pointer handling. */
const itemClass = "outline-none focus-visible:[&>div]:ring-2 focus-visible:[&>div]:ring-ring/50";

function FolderItem({
  name,
  level,
  open,
  selected,
  dimmed,
  dropTarget,
  onToggle,
  children,
  ...drag
}: {
  name: string;
  level: number;
  open: boolean;
  selected: boolean;
  dimmed: boolean;
  dropTarget: boolean;
  onToggle: () => void;
  children: ReactNode;
} & DragProps) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " " || (e.key === "ArrowRight" && !open) || (e.key === "ArrowLeft" && open)) {
      e.preventDefault();
      onToggle();
    }
  };
  const Chevron = open ? ChevronDown : ChevronRight;
  const Icon = open ? FolderOpen : FolderIcon;
  return (
    <li
      role="treeitem"
      aria-label={name}
      aria-level={level}
      aria-expanded={open}
      aria-selected={selected}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={itemClass}
      {...drag}
    >
      <div
        onClick={onToggle}
        style={indent(level)}
        className={cn(rowClass(selected, dimmed), dropTarget && "bg-accent ring-1 ring-ring/60")}
      >
        <Chevron className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate" title={name}>
          {name}
        </span>
      </div>
      {open && <ul role="group">{children}</ul>}
    </li>
  );
}

function FileItem({
  file,
  level,
  selected,
  dimmed,
  onSelect,
  ...drag
}: { file: ApiFile; level: number; selected: boolean; dimmed: boolean; onSelect: () => void } & DragProps) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      onSelect();
    }
  };
  return (
    <li
      role="treeitem"
      aria-label={file.name}
      aria-level={level}
      aria-selected={selected}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={itemClass}
      {...drag}
    >
      <div onClick={onSelect} style={indent(level, 18)} className={rowClass(selected, dimmed)}>
        <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate" title={file.name}>
          {file.name}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground" data-testid="file-version">
          v{file.latest_version}
        </span>
      </div>
    </li>
  );
}

function TreeNote({ level, children }: { level: number; children: ReactNode }) {
  return (
    <li role="none" className="px-2 py-1 text-xs text-muted-foreground" style={indent(level)}>
      {children}
    </li>
  );
}

const indent = (level: number, extra = 0) => ({ paddingLeft: `${(level - 1) * 14 + 6 + extra}px` });

const joinPath = (folderPath: string, name: string) => (folderPath === "/" ? "" : folderPath) + "/" + name;

function errorText(e: unknown): string {
  if (e instanceof ApiRequestError) return e.error.code === "forbidden" ? "you don't have permission to do that." : e.message;
  return e instanceof Error ? e.message : String(e);
}
