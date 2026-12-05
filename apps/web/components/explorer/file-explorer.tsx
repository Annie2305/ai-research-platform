"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { File as ApiFile, Folder, FolderListing } from "@arp/shared-types";
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock,
  Copy,
  Ellipsis,
  FileText,
  Folder as FolderIcon,
  FolderInput,
  FolderOpen,
  FolderPlus,
  History,
  LoaderCircle,
  Pencil,
  RotateCcw,
  Share2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Group, Panel, Separator, useDefaultLayout } from "react-resizable-panels";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ApiRequestError, api } from "@/lib/api";
import { safeStorage } from "@/lib/browser-storage";
import { openContextMenuFromKeyboard } from "@/lib/context-menu-key";
import { copyName, fileErrorText as errorText } from "@/lib/file-actions";
import { sharedByText, sharedFromText, withSource, type GrantWithSource } from "@/lib/shared-source";
import { attemptKey, destinationGone, replayable, retryNeedsWarning, tooLarge, UPLOAD_LIMIT_BYTES, uploadFailure, uploadItemText, uploadStatusText, type UploadItem } from "@/lib/uploads";
import { cn } from "@/lib/utils";
import { DeleteDialog } from "./delete-dialog";
import { FileSearchControls, FileSearchResults, useFileSearch } from "./file-search";
import { NameDialog } from "./name-dialog";

/**
 * File Explorer (PR-5.1 to PR-5.6, PR-5.9): the current workbench's logical folder tree, loaded one folder at a time,
 * and a read-only "Shared with this workbench" section. A scoped name/path search with type filters (HC-07) covers the
 * tree with its results while active; the tree stays mounted, so clearing the search returns to it unchanged.
 * Owners and editors upload, create, rename, move (drag and drop or the Move action), copy and delete.
 * Viewers and shared items are read-only. Every write is re-checked by the API.
 */
interface Props {
  workbenchId: string;
  /** Named in upload progress, so the destination is unambiguous. */
  workbenchName?: string;
  canWrite: boolean;
  /** Opens a file in the Result Viewer (Enter or double-click on a file). */
  onOpenFile?: (file: ApiFile) => void;
  /** Opens a file in the Result Viewer with its version picker (the "Version history" action). */
  onOpenVersions?: (file: ApiFile) => void;
  /** Browser-storage key for the own/shared split (per user, PR-6.2). */
  layoutStorageKey: string;
  /** Bumped by the parent when files changed elsewhere (saves in the viewer, agent output). Hook point for PR-5.7. */
  refreshSignal?: number;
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

/** A selected or moving tree item. `parent` is the folder it's listed in. Shared items are read-only. */
interface Entry {
  kind: "file" | "folder";
  id: string;
  name: string;
  path: string;
  parent: Place;
  shared: boolean;
  file?: ApiFile;
}

type DialogState = { kind: "new-folder" } | { kind: "rename" | "copy" | "delete"; entry: Entry } | null;
type Notice = { kind: "status" | "error"; text: string } | null;

/** One set of files chosen or dropped together (HC-05). `pass` is the keys sent in the current or last pass. */
interface UploadBatch {
  id: number;
  into: Place;
  destination: string;
  items: UploadItem[];
  pass: number[];
  running: boolean;
}

export function FileExplorer({ workbenchId, workbenchName, canWrite, onOpenFile, onOpenVersions, layoutStorageKey, refreshSignal = 0 }: Props) {
  const [listings, setListings] = useState<Record<string, FolderListing>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<Entry | null>(null);
  const [moving, setMoving] = useState<Entry | null>(null);
  const [dragging, setDragging] = useState<Entry | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [uploads, setUploads] = useState<UploadBatch | null>(null);
  /** The batch whose updates still apply; bumped when the workbench changes or the Explorer unmounts, which stops it. */
  const uploadBatch = useRef(0);
  const uploadRunning = useRef(false);
  const uploading = !!uploads?.running;
  /** Any write in flight: the move/rename/folder operations' own flag, or the upload batch's state (never shared). */
  const locked = busy || uploading;
  const uploadButton = useRef<HTMLButtonElement>(null);
  /** The live region sits outside the panes (portalled to body), so a hidden compact pane can't silence it. */
  const [liveRoot, setLiveRoot] = useState<HTMLElement | null>(null);
  useEffect(() => setLiveRoot(document.body), []);
  /** The workbench whose listings may still be applied, and the latest request per folder: older responses are dropped. */
  const currentWorkbench = useRef(workbenchId);
  const listingRequest = useRef(new Map<string, number>());
  const [dialog, setDialog] = useState<DialogState>(null);
  const [sharedChildren, setSharedChildren] = useState<Record<string, FolderListing>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const loadedKeys = useRef<Set<string>>(new Set());
  /** Entries rendered in this pass, by ID, so a right-click can find the item it landed on. */
  const entryIndex = useRef(new Map<string, Entry>());
  const split = useDefaultLayout({ id: layoutStorageKey, panelIds: ["own", "shared"], storage: safeStorage });
  /** Bumped when a loaded folder is re-fetched (after a write here, or a change signalled from elsewhere). */
  const [filesRevision, setFilesRevision] = useState(0);
  const [shared, setShared] = useState<FolderListing | null>(null);
  /** The shared listing failed: "nothing shared" is unknown, so the shared scope still searches. */
  const [sharedFailed, setSharedFailed] = useState(false);
  /** A write succeeded: an open search asks again, whether or not the tree's follow-up listing works. */
  const filesChanged = () => setFilesRevision((n) => n + 1);
  const search = useFileSearch({
    workbenchId,
    revision: filesRevision,
    onOpenFile,
    sharedEmpty: !!shared && !sharedFailed && (shared.folders?.length ?? 0) + (shared.files?.length ?? 0) === 0,
  });
  const searchScopeName = workbenchName ?? "this workbench";

  /** Re-fetches one folder of this workbench. */
  const refresh = useCallback(
    async (key: string) => {
      const request = (listingRequest.current.get(key) ?? 0) + 1;
      listingRequest.current.set(key, request);
      // Only the newest response for this folder, in the workbench still shown, may replace the listing. A stale
      // failure is dropped too, so it can't remove a newer listing (refreshLoaded's catch) or report an error.
      const stale = () => currentWorkbench.current !== workbenchId || listingRequest.current.get(key) !== request;
      const refetch = loadedKeys.current.has(key);
      let listing: FolderListing;
      try {
        listing = await api.listFolder(workbenchId, key === ROOT ? undefined : key);
      } catch (e) {
        if (stale()) return;
        throw e;
      }
      if (stale()) return;
      loadedKeys.current.add(key);
      setListings((prev) => ({ ...prev, [key]: listing }));
      // Files may have changed: an open search asks again.
      if (refetch) setFilesRevision((n) => n + 1);
    },
    [workbenchId],
  );

  /**
   * Re-fetches every loaded folder: a move, rename or delete can change several listings and every path below a folder.
   * Folders that no longer exist (deleted) are dropped quietly.
   */
  const refreshLoaded = useCallback(async () => {
    await Promise.all(
      [...loadedKeys.current].map((k) =>
        refresh(k).catch(() => {
          if (currentWorkbench.current !== workbenchId) return;
          loadedKeys.current.delete(k);
          setListings((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== k)));
        }),
      ),
    );
  }, [refresh, workbenchId]);

  useEffect(() => {
    currentWorkbench.current = workbenchId;
    listingRequest.current = new Map();
    loadedKeys.current = new Set();
    setListings({});
    setExpanded(new Set());
    setSelected(null);
    setMoving(null);
    setNotice(null);
    setLoadError(null);
    setShared(null);
    setSharedFailed(false);
    setSharedChildren({});
    setUploads(null);
    setBusy(false);
    const current = () => currentWorkbench.current === workbenchId;
    refresh(ROOT).catch((e: unknown) => current() && setLoadError(errorText(e)));
    api.listShared(workbenchId).then(
      (listing) => current() && setShared(listing),
      () => {
        if (!current()) return;
        setShared({ folders: [], files: [], next_cursor: null });
        setSharedFailed(true);
      },
    );
    return () => {
      // Leaving the workbench (or unmounting) stops its upload batch: files not yet sent stay unsent.
      uploadBatch.current++;
      uploadRunning.current = false;
    };
  }, [refresh, workbenchId]);

  // Changes made elsewhere (for example a save in the Result Viewer) show up without a reload.
  const firstSignal = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal !== firstSignal.current) void refreshLoaded();
  }, [refreshSignal, refreshLoaded]);

  // The root folder's real ID (needed to move items to the top level) comes from any root entry.
  const rootListing = listings[ROOT];
  const rootId = rootListing?.folders?.[0]?.parent_id ?? rootListing?.files?.[0]?.folder_id ?? null;

  /** Where uploads, new folders and moves go: the selected folder, or the selected file's folder, or the root. */
  const target: Place =
    !selected || selected.shared ? ROOT_PLACE : selected.kind === "folder" ? { key: selected.id, path: selected.path } : selected.parent;

  const expand = (key: string) => key !== ROOT && setExpanded((prev) => new Set(prev).add(key));

  const toggleFolder = (entry: Entry, load: () => Promise<void>, loaded: boolean) => {
    const isOpen = expanded.has(entry.id);
    setSelected(entry);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (isOpen) next.delete(entry.id);
      else next.add(entry.id);
      return next;
    });
    if (!isOpen && !loaded) load().catch((e: unknown) => setNotice({ kind: "error", text: `Couldn't open ${entry.path}: ${errorText(e)}` }));
  };

  /** Starts uploading files chosen or dropped together. One batch at a time: more files wait until it finishes. */
  function uploadFiles(files: readonly globalThis.File[], into: Place) {
    if (fileInput.current) fileInput.current.value = "";
    if (files.length === 0) return;
    if (uploadRunning.current) {
      setNotice({ kind: "error", text: "An upload is already in progress. Add these files again when it finishes." });
      return;
    }
    const batch: UploadBatch = {
      id: ++uploadBatch.current,
      into,
      destination: destinationText(into),
      items: files.map((file, key) => ({ key, file, name: file.name, status: "waiting" })),
      pass: [],
      running: true,
    };
    void runUploads(batch, batch.items.map((i) => i.key), false);
  }

  const destinationText = (place: Place) => (workbenchName ? `${place.path} in ${workbenchName}` : place.path);

  /**
   * The destination folder as it is now, by ID: a retry must follow a rename or move, never recreate the old path.
   * Null when the folder is unavailable (deleted, or no longer accessible); "unknown" when it exists but its path can't
   * be found from here (moved somewhere not loaded, and empty).
   */
  async function currentPlace(into: Place): Promise<Place | null | "unknown" | "unchecked"> {
    if (into.key === ROOT) return ROOT_PLACE;
    const gone = (e: unknown) => e instanceof ApiRequestError && (e.status === 404 || e.status === 403);
    let own: FolderListing;
    try {
      own = await api.listFolder(workbenchId, into.key);
    } catch (e) {
      return gone(e) ? null : "unchecked";
    }
    // A loaded folder that's gone can't hold the destination; any other failure means the search is incomplete.
    let incomplete = false;
    const loaded = await Promise.all(
      [...loadedKeys.current]
        .filter((k) => k !== into.key)
        .map((k) => api.listFolder(workbenchId, k === ROOT ? undefined : k).catch((e: unknown) => ((incomplete ||= !gone(e)), null))),
    );
    const listed = loaded.flatMap((l) => l?.folders ?? []).find((f) => f.id === into.key)?.path;
    const child = [...(own.folders ?? []), ...(own.files ?? [])].find((c) => c.path && c.name)?.path;
    const path = listed ?? (child ? child.slice(0, -(child.split("/").pop()!.length + 1)) || "/" : undefined);
    return path ? { key: into.key, path } : incomplete ? "unchecked" : "unknown";
  }

  /**
   * Sends the files in `keys` one at a time, continuing past failures; a finished file's folder refreshes at once (not
   * awaited, so the next file starts; `refresh` drops any response older than the newest). A retry re-sends the failed
   * files to where their folder is now, with each file's own Idempotency-Key (ticket 38): a retry after a lost answer
   * gets the version first committed instead of adding one; after the folder moved, the server refuses the changed
   * path (422 `idempotency_key_reused`) and the message says where to look.
   */
  async function runUploads(start: UploadBatch, keys: number[], retry: boolean) {
    const { id } = start;
    let batch = start;
    const live = () => uploadBatch.current === id;
    if (retry) {
      // A file whose exact-retry promise lapsed (its key is past the replay window) is told so before anything is sent;
      // the next Retry sends it with a fresh key (ticket 38).
      const now = Date.now();
      const warn = keys.filter((k) => retryNeedsWarning(start.items.find((i) => i.key === k)!, now));
      if (warn.length) {
        setUploads({ ...start, items: start.items.map((i) => (warn.includes(i.key) ? { ...i, error: i.staleError, warned: true } : i)), running: false });
        return;
      }
    }
    let items = batch.items.map((i): UploadItem => (keys.includes(i.key) ? { ...i, status: "waiting", error: undefined, retryable: undefined, staleError: undefined } : i));
    const publish = (running: boolean) => live() && setUploads({ ...batch, items, pass: keys, running });
    const update = (key: number, change: Partial<UploadItem>) => {
      items = items.map((i) => (i.key === key ? { ...i, ...change } : i));
      publish(true);
    };
    uploadRunning.current = true;
    setNotice(null);
    publish(true);
    if (retry) {
      // Never fall back to the captured path: it may have been renamed, and the API would recreate it.
      const place = await currentPlace(batch.into).catch(() => "unchecked" as const);
      if (!live()) return;
      if (place === null || place === "unknown" || place === "unchecked") {
        const reason = destinationGone(batch.into.path, place === null ? "unavailable" : place === "unknown" ? "moved" : "unchecked");
        for (const key of keys) update(key, { status: "failed", error: reason, retryable: place === "unchecked" });
        keys = [];
      } else if (place.path !== batch.into.path) {
        batch = { ...batch, into: place, destination: destinationText(place) };
        publish(true);
      }
    }
    const { into } = batch;
    for (const key of keys) {
      if (!live()) return;
      const item = items.find((i) => i.key === key)!;
      if (item.file.size > UPLOAD_LIMIT_BYTES) {
        update(key, { status: "failed", error: tooLarge(item.file.size).message, retryable: false });
        continue;
      }
      // One Idempotency-Key per file, reused by its retries while the server can still replay it (ticket 38).
      const sent = attemptKey(item.attemptKey);
      update(key, { status: "uploading", attemptKey: sent });
      try {
        const version = await api.uploadFile(workbenchId, joinPath(into.path, item.name), item.file, undefined, sent.key);
        update(key, { status: "done", version: version.version });
        filesChanged();
        void refresh(into.key).catch(() => undefined);
      } catch (e) {
        const failure = uploadFailure(e, item.name, item.file.size, into.path, replayable(sent));
        update(key, { status: "failed", error: failure.message, retryable: failure.retryable, staleError: failure.stale, warned: false });
      }
    }
    if (!live()) return;
    uploadRunning.current = false;
    publish(false);
    // A retry may have followed a rename or move: re-list everything loaded so the tree shows where the files went.
    await (retry ? refreshLoaded() : refresh(into.key).catch(() => undefined));
    expand(into.key);
  }

  /** Retry and Dismiss disappear when used: focus moves to the Upload file button, which stays in place. */
  const focusUploadButton = () => requestAnimationFrame(() => uploadButton.current?.focus());

  // A later action's message replaces a fully successful upload's results; failures stay until dismissed or retried.
  useEffect(() => {
    if (notice) setUploads((u) => (u && !u.running && u.items.every((i) => i.status === "done") ? null : u));
  }, [notice]);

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
      filesChanged();
      setSelected({ ...entry, path: joinPath(dest.path, entry.name), parent: dest });
      setMoving(null);
      setNotice({ kind: "status", text: `Moved ${entry.name} to ${dest.path}.` });
      expand(dest.key);
      if (dest.key !== ROOT) loadedKeys.current.add(dest.key);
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

  /** Names in `place` other than `except`, for uniqueness checks in dialogs. */
  const namesIn = (place: Place, except?: string) =>
    [...(listings[place.key]?.folders ?? []), ...(listings[place.key]?.files ?? [])]
      .map((e) => e.name)
      .filter((n): n is string => typeof n === "string" && n !== except);

  const writable = (entry: Entry | null): entry is Entry => !!entry && canWrite && !entry.shared;

  /** Keyboard shortcuts on a focused tree item: F2 renames, Delete removes (both with a dialog). */
  const itemKeys = (entry: Entry) => (e: KeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    if (openContextMenuFromKeyboard(e)) return;
    if (!writable(entry)) return;
    if (e.key === "F2") {
      e.preventDefault();
      setSelected(entry);
      setDialog({ kind: "rename", entry });
    } else if (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) {
      e.preventDefault();
      setSelected(entry);
      setDialog({ kind: "delete", entry });
    }
  };

  /** ARIA tree keys on top of each item's own: Up/Down/Home/End move, Left goes to the parent, Right enters an open folder. */
  const onTreeKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.defaultPrevented) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]:not([aria-disabled="true"])')];
    const current = document.activeElement as HTMLElement | null;
    const i = current ? items.indexOf(current) : -1;
    if (i < 0) return;
    let next: HTMLElement | null | undefined;
    if (e.key === "ArrowDown") next = items[i + 1];
    else if (e.key === "ArrowUp") next = items[i - 1];
    else if (e.key === "Home") next = items[0];
    else if (e.key === "End") next = items.at(-1);
    else if (e.key === "ArrowLeft") next = current!.parentElement?.closest<HTMLElement>('[role="treeitem"]');
    else if (e.key === "ArrowRight" && current!.getAttribute("aria-expanded") === "true") next = current!.querySelector<HTMLElement>('[role="treeitem"]');
    if (!next) return;
    e.preventDefault();
    next.focus();
  };

  const openFile = (entry: Entry) => {
    setSelected(entry);
    if (entry.file) onOpenFile?.(entry.file);
  };

  // ---------------------------------------------------------------- drag and drop
  const dragHandlers = (entry: Entry) =>
    writable(entry)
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
  interface ListingOpts {
    shared: boolean;
    emptyText: string;
    childListing: (folder: Identified<Folder>) => FolderListing | undefined;
    load: (folder: Identified<Folder>) => () => Promise<void>;
  }

  const renderListing = (listing: FolderListing | undefined, place: Place, level: number, opts: ListingOpts): ReactNode => {
    if (!listing) return <TreeNote level={level}>Loading…</TreeNote>;
    const folders = (listing.folders ?? []).filter(hasId);
    const files = (listing.files ?? []).filter(hasId);
    if (folders.length === 0 && files.length === 0) return <TreeNote level={level}>{opts.emptyText}</TreeNote>;
    // Roving tabindex: one Tab stop per tree, on the selected item, or on the first item when the selection is elsewhere.
    const selectionHere = !!selected && selected.shared === opts.shared;
    const tabbable = (id: string, index: number) => (selectionHere ? selected!.id === id : level === 1 && index === 0);
    return (
      <>
        {folders.map((folder, index) => {
          const entry: Entry = { kind: "folder", id: folder.id, name: folder.name ?? "", path: folder.path ?? "/", parent: place, shared: opts.shared };
          const self: Place = { key: folder.id, path: entry.path };
          const child = opts.childListing(folder);
          entryIndex.current.set(folder.id, entry);
          return (
            <FolderItem
              key={folder.id}
              name={entry.name}
              entryId={folder.id}
              level={level}
              open={expanded.has(folder.id)}
              selected={selected?.id === folder.id}
              dimmed={dragging?.id === folder.id || moving?.id === folder.id}
              dropTarget={dropKey === folder.id}
              tabbable={tabbable(folder.id, index)}
              onToggle={() => toggleFolder(entry, opts.load(folder), !!child)}
              onKeys={itemKeys(entry)}
              {...dragHandlers(entry)}
              {...(opts.shared ? {} : dropHandlers(self))}
            >
              {renderListing(child, self, level + 1, { ...opts, emptyText: "Empty folder" })}
            </FolderItem>
          );
        })}
        {files.map((file, index) => {
          const entry: Entry = { kind: "file", id: file.id, name: file.name ?? "", path: file.path ?? "", parent: place, shared: opts.shared, file };
          entryIndex.current.set(file.id, entry);
          return (
            <FileItem
              key={file.id}
              file={file}
              entryId={file.id}
              level={level}
              selected={selected?.id === file.id}
              dimmed={dragging?.id === file.id || moving?.id === file.id}
              tabbable={tabbable(file.id, folders.length + index)}
              onSelect={() => setSelected(entry)}
              onOpen={() => openFile(entry)}
              onKeys={itemKeys(entry)}
              {...dragHandlers(entry)}
            />
          );
        })}
      </>
    );
  };

  const moveHereProblem = moving ? moveProblem(moving, target) : null;

  // Move mode: the Move action closes its menu, so focus goes to the instructions, and Escape works from anywhere.
  const movePanel = useRef<HTMLDivElement>(null);
  const isMoving = moving !== null;
  useEffect(() => {
    if (!isMoving) return;
    movePanel.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && setMoving(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMoving]);

  /**
   * Actions for an item (or, with no item, for the folder under the pointer), shared by the toolbar's Actions menu
   * and the right-click menu so both always offer the same thing.
   */
  const actionItems = (entry: Entry | null, kit: MenuKit): ReactNode => {
    const { Item, Separator: Sep, Shortcut } = kit;
    if (!entry) {
      return canWrite ? (
        <>
          <Item disabled={locked} onSelect={() => fileInput.current?.click()}>
            <Upload aria-hidden /> Upload file…
          </Item>
          <Item onSelect={() => setDialog({ kind: "new-folder" })}>
            <FolderPlus aria-hidden /> New folder…
          </Item>
        </>
      ) : (
        <Item disabled>No actions: you can view this workbench</Item>
      );
    }
    const editableEntry = writable(entry);
    const items: ReactNode[] = [];
    if (entry.kind === "file" && entry.file) {
      items.push(
        <Item key="open" onSelect={() => openFile(entry)}>
          <FileText aria-hidden /> Open
          <Shortcut>Enter</Shortcut>
        </Item>,
        <Item key="history" onSelect={() => entry.file && onOpenVersions?.(entry.file)}>
          <History aria-hidden /> Version history
        </Item>,
      );
    }
    if (editableEntry) {
      if (entry.kind === "folder") {
        items.push(
          <Item key="upload" disabled={locked} onSelect={() => fileInput.current?.click()}>
            <Upload aria-hidden /> Upload file here…
          </Item>,
          <Item key="new" onSelect={() => setDialog({ kind: "new-folder" })}>
            <FolderPlus aria-hidden /> New folder here…
          </Item>,
        );
      }
      if (items.length) items.push(<Sep key="sep1" />);
      items.push(
        <Item key="rename" onSelect={() => setDialog({ kind: "rename", entry })}>
          <Pencil aria-hidden /> Rename…
          <Shortcut>F2</Shortcut>
        </Item>,
        <Item key="move" onSelect={() => (setMoving(entry), setNotice(null))}>
          <FolderInput aria-hidden /> Move…
        </Item>,
      );
      if (entry.kind === "file") {
        items.push(
          <Item key="copy" onSelect={() => setDialog({ kind: "copy", entry })}>
            <Copy aria-hidden /> Make a copy…
          </Item>,
        );
      }
      items.push(
        <Sep key="sep2" />,
        <Item key="delete" variant="destructive" onSelect={() => setDialog({ kind: "delete", entry })}>
          <Trash2 aria-hidden /> Delete…
          <Shortcut>Del</Shortcut>
        </Item>,
      );
    }
    // A shared item names its source first (ticket 49): the grants covering it now, asked for when the menu opens.
    if (entry.shared) {
      // Keyed per open and item: a reopen (even while the closing menu is still mounted) asks again from scratch.
      return [<SharedSourceItems key={`source-${entry.id}-${menuOpens}`} workbenchId={workbenchId} itemId={entry.id} Item={Item} />, items.length ? <Sep key="sep-source" /> : null, ...items];
    }
    if (items.length === 0) items.push(<Item key="none" disabled>No actions for this folder</Item>);
    return items;
  };

  /**
   * Right-click, Shift+F10 / the context-menu key, or a touch or pen long-press (which Radix opens without a
   * contextmenu event) selects the item under it as the menu opens.
   */
  const [menuEntry, setMenuEntry] = useState<Entry | null>(null);
  /** Counts menu opens (context menu and Actions), so per-open lookups never reuse an earlier open's answer. */
  const [menuOpens, setMenuOpens] = useState(0);
  const pointedEntry = useRef<Entry | null>(null);
  const contextMenuOpen = useRef(false);
  const entryAt = (target: EventTarget | null) => {
    const li = (target as HTMLElement | null)?.closest<HTMLElement>("[data-entry-id]");
    return li ? (entryIndex.current.get(li.dataset.entryId!) ?? null) : null;
  };
  const targetMenu = (entry: Entry | null) => {
    setMenuEntry(entry);
    setMenuOpens((n) => n + 1);
    if (entry) setSelected(entry);
  };
  // A contextmenu event while the menu is already open (which Radix doesn't report as a new open) retargets it;
  // otherwise the open below targets it, once per open.
  const onContextMenuCapture = (e: React.MouseEvent) => {
    pointedEntry.current = entryAt(e.target);
    if (contextMenuOpen.current) targetMenu(pointedEntry.current);
  };
  const onPointerDownCapture = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") pointedEntry.current = entryAt(e.target);
  };
  // A long-press opens with no contextmenu event: target the item its pointer went down on.
  const onContextMenuOpenChange = (open: boolean) => {
    contextMenuOpen.current = open;
    if (open) targetMenu(pointedEntry.current);
  };

  const hasShared = (shared?.folders?.length ?? 0) + (shared?.files?.length ?? 0) > 0;
  const canEditSelected = writable(selected);
  const showHistory = selected?.kind === "file";
  /** A shared item's actions name its source, so even a shared folder has a menu (ticket 49). */
  const selectedShared = !!selected?.shared;
  entryIndex.current = new Map();

  const ownTree = (
    <div
      data-testid="explorer-root-drop"
      className={cn("min-h-full py-1", dragging && "select-none", dropKey === ROOT && "bg-accent/50 ring-1 ring-inset ring-ring/40")}
      {...dropHandlers(ROOT_PLACE)}
    >
      {loadError ? (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          Couldn't load files: {loadError}. Reload the page to try again.
        </p>
      ) : (
        // Bottom padding keeps empty space to drop on, which moves items to the top level.
        <ul role="tree" aria-label="Workbench files" className="pb-6" onKeyDown={onTreeKeyDown}>
          {renderListing(listings[ROOT], ROOT_PLACE, 1, {
            shared: false,
            emptyText: canWrite ? "No files yet. Upload a file or drop one here." : "This workbench has no files yet.",
            childListing: (f) => listings[f.id],
            load: (f) => () => refresh(f.id),
          })}
        </ul>
      )}
    </div>
  );

  return (
    <div className="flex h-full flex-col text-sm">
      <div className="flex flex-col gap-1 border-b px-2 py-1.5">
        <FileSearchControls search={search} workbenchName={searchScopeName} />
        <div className="flex flex-wrap items-center gap-1">
          {canWrite && (
            <>
              {/* aria-disabled, not disabled, so focus stays on the button while its files upload. */}
              <Button
                ref={uploadButton}
                variant="ghost"
                size="sm"
                aria-disabled={locked || undefined}
                className="aria-disabled:opacity-50"
                onClick={() => !locked && fileInput.current?.click()}
              >
                {uploads?.running ? <LoaderCircle aria-hidden className="animate-spin motion-reduce:animate-none" /> : <Upload aria-hidden />}
                {uploads?.running ? "Uploading…" : "Upload file"}
              </Button>
              <Button variant="ghost" size="sm" disabled={locked} onClick={() => setDialog({ kind: "new-folder" })}>
                <FolderPlus aria-hidden />
                New folder
              </Button>
            </>
          )}
          <DropdownMenu onOpenChange={(open) => open && setMenuOpens((n) => n + 1)}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                disabled={locked || !!moving || (!!selected && !canEditSelected && !showHistory && !selectedShared)}
                aria-disabled={!selected || undefined}
                aria-label={selected ? `Actions for ${selected.name}` : "Actions: select a file or folder first"}
                title={selected ? undefined : "Select a file or folder first"}
                className={cn(!selected && "opacity-50")}
              >
                <Ellipsis aria-hidden />
                Actions
              </Button>
            </DropdownMenuTrigger>
            {selected && (
              <DropdownMenuContent align="start" className="w-52">
                {actionItems(selected, { Item: DropdownMenuItem, Separator: DropdownMenuSeparator, Shortcut: DropdownMenuShortcut })}
              </DropdownMenuContent>
            )}
          </DropdownMenu>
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
        <div className="flex min-h-6 min-w-0 items-center gap-1 px-1 text-xs text-muted-foreground">
          <span className="truncate" data-testid="explorer-target" title={selected?.shared ? selected.path : target.path}>
            {selected?.shared ? `Shared: ${selected.name} (read-only)` : canWrite ? `Into: ${target.path}` : selected ? `Selected: ${selected.path}` : "Select a file or folder"}
          </span>
          {selected && !moving && (
            <Button variant="ghost" size="icon-xs" aria-label="Clear selection" onClick={() => setSelected(null)}>
              <X aria-hidden />
            </Button>
          )}
        </div>
      </div>

      {moving && (
        <div
          ref={movePanel}
          tabIndex={-1}
          role="region"
          aria-label="Move item"
          className="flex flex-col gap-1.5 border-b bg-muted/60 px-3 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        >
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

      <UploadPanel
        batch={uploads}
        liveRoot={liveRoot}
        onRetry={(keys) => {
          if (uploads) void runUploads(uploads, keys, true);
          focusUploadButton();
        }}
        onDismiss={() => {
          setUploads(null);
          focusUploadButton();
        }}
      />

      <div className="empty:hidden">
        {notice && (
          <p
            role={notice.kind === "error" ? "alert" : "status"}
            className={cn("border-b px-3 py-1.5 text-xs break-words", notice.kind === "error" ? "text-destructive" : "text-muted-foreground")}
          >
            {notice.text}
          </p>
        )}
      </div>

      <div className="relative min-h-0 flex-1">
      <ContextMenu onOpenChange={onContextMenuOpenChange}>
        <ContextMenuTrigger asChild>
          {/* Hidden (not unmounted) under search results: expansion, selection and scroll survive a search. */}
          <div className={cn("h-full", search.covering && "invisible")} onContextMenuCapture={onContextMenuCapture} onPointerDownCapture={onPointerDownCapture} data-testid="explorer-body">
            {hasShared ? (
              <Group id="explorer-split" orientation="vertical" className="h-full" defaultLayout={split.defaultLayout} onLayoutChanged={split.onLayoutChanged}>
                <Panel id="own" defaultSize="70%" minSize="20%">
                  <div className="h-full overflow-auto">
                {ownTree}
                  </div>
                </Panel>
                <Separator className="h-px bg-border transition-colors hover:bg-ring data-[separator=active]:bg-ring" aria-label="Resize shared section" />
                <Panel id="shared" defaultSize="30%" minSize="10%">
                  <div className="h-full overflow-auto">
          <section aria-labelledby="shared-heading" className="pt-1.5 pb-2">
            <h3 id="shared-heading" className="flex items-center justify-between px-3 pb-1 text-xs font-medium text-muted-foreground">
              Shared with this workbench
              <span className="font-normal">Read-only</span>
            </h3>
            <ul role="tree" aria-label="Shared with this workbench" onKeyDown={onTreeKeyDown}>
              {renderListing(shared ?? undefined, ROOT_PLACE, 1, {
                shared: true,
                emptyText: "",
                childListing: (f) => sharedChildren[f.id],
                load: (f) => async () => {
                  const listing = await api.listSharedFolder(f.workbench_id ?? "", f.id);
                  setSharedChildren((prev) => ({ ...prev, [f.id]: listing }));
                },
              })}
            </ul>
          </section>
                  </div>
                </Panel>
              </Group>
            ) : (
              <div className="h-full overflow-auto">
                {ownTree}
              </div>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56">
          {actionItems(menuEntry, { Item: ContextMenuItem, Separator: ContextMenuSeparator, Shortcut: ContextMenuShortcut })}
        </ContextMenuContent>
      </ContextMenu>
      <FileSearchResults search={search} workbenchName={searchScopeName} liveRoot={liveRoot} />
      </div>

      {canWrite && (
        <NameDialog
          open={dialog?.kind === "new-folder"}
          onOpenChange={(o) => !o && setDialog(null)}
          noun="folder"
          title="New folder"
          description={`Create a folder in ${target.path}.`}
          submitLabel="Create folder"
          parentPath={target.path}
          siblingNames={namesIn(target)}
          onSubmit={async (name) => {
            const t = target;
            await api.createFolder(workbenchId, t.key === ROOT ? undefined : t.key, name);
            filesChanged();
            setNotice({ kind: "status", text: `Created folder ${joinPath(t.path, name)}.` });
            await refresh(t.key);
            expand(t.key);
          }}
        />
      )}
      {dialog?.kind === "rename" && (
        <NameDialog
          open
          onOpenChange={(o) => !o && setDialog(null)}
          noun={dialog.entry.kind}
          title={`Rename ${dialog.entry.kind}`}
          description={`Renaming keeps the ${dialog.entry.kind === "file" ? "file's versions and history" : "folder's contents"}.`}
          submitLabel="Rename"
          closeIfUnchanged
          initialName={dialog.entry.name}
          parentPath={dialog.entry.parent.path}
          siblingNames={namesIn(dialog.entry.parent, dialog.entry.name)}
          onSubmit={async (name) => {
            const { entry } = dialog;
            if (entry.kind === "file") await api.renameFile(entry.id, name);
            else await api.renameFolder(entry.id, name);
            filesChanged();
            setSelected({ ...entry, name, path: joinPath(entry.parent.path, name) });
            setNotice({ kind: "status", text: `Renamed ${entry.name} to ${name}.` });
            await refreshLoaded();
          }}
        />
      )}
      {dialog?.kind === "copy" && (
        <NameDialog
          open
          onOpenChange={(o) => !o && setDialog(null)}
          noun="file"
          title="Make a copy"
          description={`The copy is a new file in ${dialog.entry.parent.path} with the latest version's contents.`}
          submitLabel="Make copy"
          initialName={copyName(dialog.entry.name, namesIn(dialog.entry.parent))}
          parentPath={dialog.entry.parent.path}
          siblingNames={namesIn(dialog.entry.parent)}
          onSubmit={async (name) => {
            const { entry } = dialog;
            await api.copyFile(entry.id, workbenchId, joinPath(entry.parent.path, name));
            filesChanged();
            setNotice({ kind: "status", text: `Copied ${entry.name} to ${name}.` });
            await refresh(entry.parent.key);
          }}
        />
      )}
      {dialog?.kind === "delete" && (
        <DeleteDialog
          open
          onOpenChange={(o) => !o && setDialog(null)}
          kind={dialog.entry.kind}
          name={dialog.entry.name}
          onConfirm={async () => {
            const { entry } = dialog;
            if (entry.kind === "file") await api.deleteFile(entry.id);
            else await api.deleteFolder(entry.id);
            filesChanged();
            setSelected(null);
            setExpanded((prev) => new Set([...prev].filter((k) => k !== entry.id)));
            setNotice({ kind: "status", text: `Deleted ${entry.name}.` });
            await refreshLoaded();
          }}
        />
      )}

    </div>
  );
}

/**
 * Upload activity and per-file outcomes (HC-05). The status line is a polite live region that stays mounted, so each
 * change (a new file, the summary) is announced once; the per-file list isn't live, and the bar animates in CSS only.
 */
function UploadPanel({
  batch,
  liveRoot,
  onRetry,
  onDismiss,
}: {
  batch: UploadBatch | null;
  liveRoot: HTMLElement | null;
  onRetry: (keys: number[]) => void;
  onDismiss: () => void;
}) {
  const text = batch ? uploadStatusText(batch.items, batch.pass, batch.running, batch.destination) : "";
  const failed = batch?.items.filter((i) => i.status === "failed") ?? [];
  const retryable = failed.filter((i) => i.retryable).map((i) => i.key);
  const showList = !!batch && (batch.items.length > 1 || failed.length > 0);
  return (
    <div data-testid="upload-panel" className={cn(batch ? "flex flex-col gap-1.5 border-b px-3 py-1.5 text-xs" : "contents")}>
      <div className={cn(batch ? "flex min-w-0 items-start gap-1" : "contents")}>
        {/* The visible copy isn't live; the portalled region below announces, so nothing is announced twice. */}
        <p data-upload-status className={cn(batch ? "min-w-0 flex-1 break-words" : "hidden", failed.length && !batch?.running ? "text-destructive" : "text-muted-foreground")}>
          {text}
        </p>
        {liveRoot &&
          createPortal(
            <div role="status" aria-label="Upload status" className="sr-only">
              {text}
            </div>,
            liveRoot,
          )}
        {batch && !batch.running && (
          <Button variant="ghost" size="icon-xs" aria-label="Dismiss upload results" onClick={onDismiss}>
            <X aria-hidden />
          </Button>
        )}
      </div>
      {batch?.running && (
        <div role="progressbar" aria-label="Upload in progress" className="h-1 overflow-hidden rounded-full bg-muted">
          <div className="upload-indeterminate h-full rounded-full bg-primary/70" />
        </div>
      )}
      {showList && (
        <ul aria-label="Upload results" className="flex max-h-32 flex-col gap-0.5 overflow-auto">
          {batch.items.map((i) => (
            <li key={i.key} className="flex min-w-0 items-start gap-1.5">
              <UploadIcon status={i.status} />
              <span className="min-w-0 break-words">
                <span className="font-medium text-foreground">{i.name}</span>
                <span className={i.status === "failed" ? "text-destructive" : "text-muted-foreground"}>: {uploadItemText(i)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {batch && !batch.running && retryable.length > 0 && (
        <div>
          <Button size="xs" variant="outline" onClick={() => onRetry(retryable)}>
            <RotateCcw aria-hidden />
            {retryable.length === 1 ? "Retry failed upload" : `Retry ${retryable.length} failed uploads`}
          </Button>
        </div>
      )}
    </div>
  );
}

function UploadIcon({ status }: { status: UploadItem["status"] }) {
  const common = "mt-px size-3.5 shrink-0";
  if (status === "done") return <CircleCheck aria-hidden className={cn(common, "text-muted-foreground")} />;
  if (status === "failed") return <CircleAlert aria-hidden className={cn(common, "text-destructive")} />;
  if (status === "uploading") return <LoaderCircle aria-hidden className={cn(common, "animate-spin text-muted-foreground motion-reduce:animate-none")} />;
  return <Clock aria-hidden className={cn(common, "text-muted-foreground")} />;
}

/** The pieces of a menu, so one item list renders in both a dropdown and a context menu. */
/**
 * Where a shared item comes from (ticket 49): "Shared from <workbench>", by whom and when, for each grant that covers
 * the item now (on it, or on a folder above it), looked up for this item on the server. Mounted when its menu opens,
 * so every open asks again: a revoked grant, a deleted item or one moved out of the granted folder shows no source.
 * Informational items: selecting one keeps the menu open, but they're focusable so the keyboard and screen readers
 * reach them.
 */
function SharedSourceItems({ workbenchId, itemId, Item }: { workbenchId: string; itemId: string; Item: MenuKit["Item"] }) {
  const [state, setState] = useState<{ grants: GrantWithSource[] } | { error: string } | null>(null);
  useEffect(() => {
    let live = true;
    api.listGrantSources(workbenchId, itemId).then(
      (all) => live && setState({ grants: withSource(all) }),
      (e: unknown) => live && setState({ error: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [workbenchId, itemId]);
  const keepOpen = (e: Event) => e.preventDefault();
  // Always the same list shape with positional keys and line count, so loading → loaded updates the first item in place:
  // an item the keyboard highlighted while the lookup was pending keeps focus when its text changes.
  const lines: { from: string; by?: string }[] = !state
    ? [{ from: "Finding where this comes from…" }]
    : "error" in state
      ? [{ from: `Couldn't load where this comes from: ${state.error}` }]
      : state.grants.length === 0
        ? [{ from: "No longer shared with this workbench" }]
        : state.grants.map((g) => ({ from: sharedFromText(g), by: sharedByText(g) }));
  return lines.map((line, i) => (
    <Item key={`line-${i}`} onSelect={keepOpen} data-testid="shared-source" className="items-start">
      <Share2 aria-hidden className="mt-0.5" />
      <span className="flex min-w-0 flex-col">
        <span className="break-words">{line.from}</span>
        {/* A second line is always there, so the item keeps its height when the answer arrives: no layout shift that
            would move a resting mouse pointer onto another item and take the highlight (and focus) with it. */}
        {line.by ? <span className="text-xs break-words text-muted-foreground">{line.by}</span> : <span aria-hidden className="text-xs">{"\u00a0"}</span>}
      </span>
    </Item>
  ));
}

interface MenuKit {
  Item: typeof DropdownMenuItem | typeof ContextMenuItem;
  Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator;
  Shortcut: typeof DropdownMenuShortcut | typeof ContextMenuShortcut;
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
  cn("flex cursor-pointer items-center gap-1 rounded-md py-1 pr-2 hover:bg-muted", selected && "bg-muted font-medium", dimmed && "opacity-50");

/** Tree rows: the ARIA tree pattern puts focus and keys on the treeitem; the inner row only adds pointer handling. */
const itemClass = "outline-none focus-visible:[&>div]:ring-2 focus-visible:[&>div]:ring-ring/50";

function FolderItem({
  name,
  level,
  open,
  selected,
  dimmed,
  dropTarget,
  tabbable,
  entryId,
  onToggle,
  onKeys,
  children,
  ...drag
}: {
  tabbable: boolean;
  entryId: string;
  name: string;
  level: number;
  open: boolean;
  selected: boolean;
  dimmed: boolean;
  dropTarget: boolean;
  onToggle: () => void;
  onKeys: (e: KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
} & DragProps) {
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    onKeys(e);
    if (e.defaultPrevented || e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " " || (e.key === "ArrowRight" && !open) || (e.key === "ArrowLeft" && open)) {
      e.preventDefault();
      onToggle();
    }
  };
  const Chevron = open ? ChevronDown : ChevronRight;
  const Icon = open ? FolderOpen : FolderIcon;
  return (
    <li role="treeitem" data-entry-id={entryId} aria-label={name} aria-level={level} aria-expanded={open} aria-selected={selected} tabIndex={tabbable ? 0 : -1} onKeyDown={onKeyDown} className={itemClass} {...drag}>
      <div onClick={onToggle} style={indent(level)} className={cn(rowClass(selected, dimmed), dropTarget && "bg-accent ring-1 ring-ring/60")}>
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
  tabbable,
  entryId,
  onSelect,
  onOpen,
  onKeys,
  ...drag
}: {
  tabbable: boolean;
  entryId: string;
  file: ApiFile;
  level: number;
  selected: boolean;
  dimmed: boolean;
  onSelect: () => void;
  onOpen: () => void;
  onKeys: (e: KeyboardEvent<HTMLElement>) => void;
} & DragProps) {
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    onKeys(e);
    if (e.defaultPrevented || e.target !== e.currentTarget) return;
    if (e.key === "Enter") {
      e.preventDefault();
      onOpen();
    } else if (e.key === " ") {
      e.preventDefault();
      onSelect();
    }
  };
  return (
    <li role="treeitem" data-entry-id={entryId} aria-label={file.name} aria-level={level} aria-selected={selected} tabIndex={tabbable ? 0 : -1} onKeyDown={onKeyDown} className={itemClass} {...drag}>
      <div onClick={onSelect} onDoubleClick={onOpen} style={indent(level, 18)} className={rowClass(selected, dimmed)}>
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
    <li role="treeitem" aria-disabled="true" aria-level={level} aria-selected={false} className="px-2 py-1 text-xs text-muted-foreground" style={indent(level)}>
      {children}
    </li>
  );
}

const indent = (level: number, extra = 0) => ({ paddingLeft: `${(level - 1) * 14 + 6 + extra}px` });

const joinPath = (folderPath: string, name: string) => (folderPath === "/" ? "" : folderPath) + "/" + name;
