"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TrashItem } from "@arp/shared-types";
import { FileText, Folder as FolderIcon, LoaderCircle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiRequestError, api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workbenchId: string;
  workbenchName: string;
  /** Owners and editors restore; every member sees the list (HC-06). */
  canWrite: boolean;
  /** Where focus goes when the dialog closes (the Trash button; preventDefault to override Radix). */
  onCloseAutoFocus?: (e: Event) => void;
  /** After a successful restore: refresh the Explorer and announce `text`. */
  onRestored: (text: string, item: TrashItem) => void;
}

/** A row's state after a restore attempt: a name clash offers a name to restore as (the server's free name, editable);
 * anything else can be retried. */
type RowState = { busy: true; draft?: string } | { error: string; draft?: string };

type Load = { status: "loading" } | { status: "error"; error: string } | { status: "ready"; items: TrashItem[]; retentionDays: number; next: string | null; more?: "loading" | string };

/**
 * The workbench's Trash (HC-06): what was deleted, from where, by whom, and when it will be purged permanently
 * (`purge_at`, shown as the server sent it; never compared with this browser's clock). Restoring puts an entry back
 * with its versions; a name clash is answered with the server's suggested name, never by overwriting.
 */
export function TrashDialog({ open, onOpenChange, workbenchId, workbenchName, canWrite, onRestored, onCloseAutoFocus }: Props) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [message, setMessage] = useState<string | null>(null);
  /** A quiet refresh (after a restore) is in flight: "Show more" waits for it, so pagination never supersedes the
   * refreshed first page and appends to the stale one. */
  const [refreshing, setRefreshing] = useState(false);
  const request = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);

  /** Loads the first page. `quiet` keeps the current list on screen meanwhile (after a restore). Every load supersedes
   * any earlier one, including a "Show more" still in flight, so a stale page never comes back. If it fails, the list
   * (now possibly stale: destinations change after a restore) gives way to the error and Try again. */
  const reload = useCallback(async (quiet = false) => {
    const mine = ++request.current;
    if (!quiet) setLoad({ status: "loading" });
    setRefreshing(quiet);
    try {
      const page = await api.listTrash(workbenchId);
      if (mine === request.current) setLoad({ status: "ready", items: page.items, retentionDays: page.retention_days, next: page.next_cursor });
    } catch (e) {
      if (mine === request.current) {
        const why = e instanceof ApiRequestError ? e.message : "Couldn't load the Trash.";
        setLoad({ status: "error", error: quiet ? `Couldn't refresh the Trash: ${why}` : why });
      }
    } finally {
      if (mine === request.current) setRefreshing(false);
    }
  }, [workbenchId]);

  useEffect(() => {
    if (!open) return;
    setRows({});
    setMessage(null);
    void reload();
  }, [open, reload]);

  async function loadMore() {
    if (load.status !== "ready" || !load.next || refreshing) return;
    const mine = ++request.current, base = load;
    setLoad({ ...base, more: "loading" });
    try {
      const page = await api.listTrash(workbenchId, base.next!);
      if (mine === request.current) setLoad({ ...base, items: [...base.items, ...page.items], next: page.next_cursor, more: undefined });
    } catch (e) {
      if (mine === request.current) setLoad({ ...base, more: e instanceof ApiRequestError ? e.message : "Couldn't load more." });
    } finally {
      // Superseded (a newer load owns the list): never leave "Show more" spinning on the list it replaced.
      if (mine !== request.current) setLoad((l) => (l.status === "ready" && l.more === "loading" ? { ...l, more: undefined } : l));
    }
  }

  async function restore(item: TrashItem, name?: string) {
    setRows((r) => ({ ...r, [item.id]: { busy: true, draft: r[item.id]?.draft } }));
    setMessage(null);
    try {
      const restored = await api.restoreDeleted(item.kind, item.id, name);
      setRows(({ [item.id]: _, ...rest }) => rest);
      setLoad((l) => (l.status === "ready" ? { ...l, items: l.items.filter((i) => i.id !== item.id) } : l));
      const path = restored.path ?? "/";
      const text = `Restored ${restored.name} to ${path.slice(0, path.lastIndexOf("/")) || "/"}.`;
      setMessage(text);
      onRestored(text, item);
      // Other entries' destinations may have changed (their folder is live again): fetch the list afresh.
      void reload(true);
    } catch (e) {
      if (e instanceof ApiRequestError && e.error.code === "conflict" && typeof e.error.details?.suggested_name === "string") {
        setRows((r) => ({ ...r, [item.id]: { error: `${e.message}. Nothing was overwritten. Restore it under another name:`, draft: e.error.details!.suggested_name as string } }));
      } else if (e instanceof ApiRequestError && e.status === 404) {
        // Restored elsewhere, or purged meanwhile: the list is stale.
        setMessage(`${item.name} is no longer in the Trash.`);
        void reload();
      } else {
        const text = e instanceof ApiRequestError ? (e.error.code === "forbidden" ? "You don't have permission to restore items." : e.message) : "Something went wrong.";
        setRows((r) => ({ ...r, [item.id]: { error: `${/[.!?]$/.test(text) ? text : `${text}.`} Try again.`, draft: r[item.id]?.draft } }));
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-xl" onCloseAutoFocus={onCloseAutoFocus} onOpenAutoFocus={(e) => { e.preventDefault(); heading.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
            Trash
          </DialogTitle>
          <DialogDescription>
            {load.status === "ready"
              ? `Deleted files and folders of ${workbenchName} stay here for ${load.retentionDays} days, then they and all their versions are permanently deleted.`
              : `Deleted files and folders of ${workbenchName}.`}
            {!canWrite && " Only owners and editors can restore them."}
          </DialogDescription>
        </DialogHeader>
        <p role="status" className="text-sm text-muted-foreground empty:hidden">
          {message}
        </p>
        <div className="min-h-0 flex-1 overflow-auto" data-testid="trash-list">
          {load.status === "loading" && (
            <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> Loading the Trash…
            </p>
          )}
          {load.status === "error" && (
            <div role="alert" className="flex flex-wrap items-center gap-2 py-4 text-sm text-destructive">
              {load.error}
              <Button size="sm" variant="outline" onClick={() => void reload()}>
                Try again
              </Button>
            </div>
          )}
          {load.status === "ready" && load.items.length === 0 && <p className="py-4 text-sm text-muted-foreground">The Trash is empty.</p>}
          {load.status === "ready" && load.items.length > 0 && (
            <ul aria-label="Items in the Trash" className="divide-y">
              {load.items.map((item) => {
                const row = rows[item.id];
                const busy = !!row && "busy" in row;
                const failure = row && "error" in row ? row : undefined;
                const draft = row?.draft;
                return (
                  <li key={item.id} aria-label={item.name} className="flex flex-col gap-1 py-2 text-sm">
                    <div className="flex min-w-0 items-start gap-2">
                      {item.kind === "folder" ? <FolderIcon aria-hidden className="mt-0.5 size-4 shrink-0" /> : <FileText aria-hidden className="mt-0.5 size-4 shrink-0" />}
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold break-words">{item.name}</p>
                        <p className="text-xs break-words text-muted-foreground">
                          {item.kind === "folder" ? `Folder with ${item.file_count} ${item.file_count === 1 ? "file" : "files"}, from ${item.original_path}` : `From ${item.original_path}`}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Deleted {formatDateTime(item.deleted_at)}
                          {item.deleted_by ? ` by ${item.deleted_by.display_name}` : " (who deleted it wasn't recorded)"}
                        </p>
                        <p className="text-xs text-muted-foreground">Permanently deleted on {formatDateTime(item.purge_at)}</p>
                        {item.original_folder_in_trash && canWrite && (
                          <p className="text-xs text-muted-foreground">Its folder is in the Trash too, so it will be restored to the top level (/).</p>
                        )}
                      </div>
                      {canWrite && (
                        <Button size="sm" variant="outline" disabled={busy} aria-label={`Restore ${item.name}`} onClick={() => void restore(item)}>
                          {busy ? <LoaderCircle aria-hidden className="animate-spin motion-reduce:animate-none" /> : <RotateCcw aria-hidden />}
                          {busy ? "Restoring…" : "Restore"}
                        </Button>
                      )}
                    </div>
                    {failure && (
                      <div role="alert" className="flex flex-wrap items-center gap-2 pl-6 text-xs text-destructive">
                        <span className="min-w-0 break-words">{failure.error}</span>
                      </div>
                    )}
                    {draft !== undefined && (
                      <form
                        className="flex flex-wrap items-center gap-2 pl-6"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void restore(item, draft.trim() === "" ? undefined : draft);
                        }}
                      >
                        <Input
                          aria-label={`New name for ${item.name}`}
                          value={draft}
                          maxLength={255}
                          disabled={busy}
                          className="h-7 min-w-0 flex-1 text-xs"
                          onChange={(e) => {
                            const value = e.target.value;
                            setRows((r) => ({ ...r, [item.id]: { ...(r[item.id] ?? { error: "" }), draft: value } as RowState }));
                          }}
                        />
                        <Button type="submit" size="xs" variant="outline" disabled={busy || draft.trim() === ""}>
                          Restore with this name
                        </Button>
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {load.status === "ready" && load.next && (
            <div className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <Button size="sm" variant="ghost" disabled={load.more === "loading" || refreshing} onClick={() => void loadMore()}>
                {load.more === "loading" || refreshing ? "Loading…" : "Show more"}
              </Button>
              {load.more && load.more !== "loading" && <span role="alert" className="text-destructive">{load.more}</span>}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
