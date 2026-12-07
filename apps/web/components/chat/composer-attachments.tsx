"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { createPortal } from "react-dom";
import type { File as ApiFile } from "@arp/shared-types";
import { CircleAlert, Clock, FileText, LoaderCircle, Paperclip, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  attachmentStatusText,
  chipStateText,
  numberedName,
  readAttachments,
  subscribeAttachments,
  UPLOADS_FOLDER,
  type Chip,
  type CollisionChoice,
  type SessionAttachments,
} from "@/lib/chat-attachments";
import { cn } from "@/lib/utils";

/** The open session's references, kept in step with uploads that finish in the background. */
export function useAttachments(key: string | null): SessionAttachments {
  return useSyncExternalStore(subscribeAttachments, () => readAttachments(key), () => readAttachments(null));
}

/** The folder part of a path, for telling same-named files apart. */
const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/**
 * The message's file references (MVP 43). Each chip names the file, its folder and the version that will be sent, or
 * what is still happening; Remove takes it out of the message, Retry re-sends a failed upload or lookup.
 */
export function AttachmentChips({
  chips,
  listRef,
  onScroll,
  onRemove,
  onRetry,
  onDecide,
}: {
  chips: readonly Chip[];
  /** The composer caps the list's height at a chip boundary (`fitComposer`); it scrolls past that. */
  listRef?: Ref<HTMLUListElement>;
  onScroll?: () => void;
  onRemove: (chip: Chip) => void;
  onRetry: (chip: Chip) => void;
  onDecide: (chip: Chip) => void;
}) {
  if (chips.length === 0) return null;
  return (
    // The padding sits outside the scrolling list, so its visible height is whole chips only.
    <div className="shrink-0 px-2.5 pt-2.5">
      <ul ref={listRef} onScroll={onScroll} aria-label="Referenced files" className="flex snap-y snap-proximity flex-wrap gap-1.5 overflow-y-auto">
        {chips.map((c) => (
          <li
            key={c.key}
            data-testid="file-chip"
            // A chip reached with Tab scrolls fully into view, not just its button.
            onFocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest" })}
            className={cn(
              "flex max-w-full min-w-0 snap-start items-start gap-1.5 rounded-lg border bg-muted/40 px-2 py-1 text-xs",
              c.status === "failed" && "border-destructive/60",
              c.status === "collision" && "border-amber-500/70",
            )}
          >
            <ChipIcon status={c.status} />
            <span className="min-w-0 break-words">
              <span className="font-semibold text-foreground">{c.name}</span>
              <span className="text-muted-foreground"> in {folderOf(c.path)}</span>
              {/* The state follows on the same line; a failure reason gets its own lines so it can wrap in full. */}
              {c.status === "failed" ? (
                <span className="block text-destructive" data-chip-state>
                  {chipStateText(c)}
                </span>
              ) : (
                <span className="text-muted-foreground" data-chip-state>
                  {" · "}
                  {chipStateText(c)}
                </span>
              )}
            </span>
            {c.status === "uploading" && (
              <span role="progressbar" aria-label={`Uploading ${c.name}`} className="mt-1.5 h-1 w-10 shrink-0 overflow-hidden rounded-full bg-muted">
                <span className="upload-indeterminate block h-full rounded-full bg-primary/70" />
              </span>
            )}
            {c.status === "collision" && (
              <Button type="button" size="xs" variant="outline" onClick={() => onDecide(c)}>
                Choose…
              </Button>
            )}
            {c.status === "failed" && c.retryable && (
              <Button type="button" size="xs" variant="outline" aria-label={`Retry ${c.name}`} onClick={() => onRetry(c)}>
                <RotateCcw aria-hidden /> Retry
              </Button>
            )}
            <Button type="button" variant="ghost" size="icon-xs" aria-label={`Remove ${c.path}`} onClick={() => onRemove(c)}>
              <X aria-hidden />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChipIcon({ status }: { status: Chip["status"] }) {
  const common = "mt-px size-3.5 shrink-0";
  if (status === "failed" || status === "collision") return <CircleAlert aria-hidden className={cn(common, status === "failed" ? "text-destructive" : "text-amber-600")} />;
  if (status === "uploading" || status === "resolving") return <LoaderCircle aria-hidden className={cn(common, "animate-spin text-muted-foreground motion-reduce:animate-none")} />;
  if (status === "waiting") return <Clock aria-hidden className={cn(common, "text-muted-foreground")} />;
  return <Paperclip aria-hidden className={cn(common, "text-muted-foreground")} />;
}

/**
 * The polite "Attachment upload status" region, portalled to `document.body` so it still announces when the compact
 * layout shows another pane (HC-05). It changes once per file and summarises when the uploads finish.
 */
export function AttachmentStatus({ attachments }: { attachments: SessionAttachments }) {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  useEffect(() => setRoot(document.body), []);
  const text = attachmentStatusText(attachments);
  return (
    <>
      {text && (
        <p data-attachment-status className="mb-1.5 text-xs break-words text-muted-foreground">
          {text}
        </p>
      )}
      {root &&
        createPortal(
          <div role="status" aria-label="Attachment upload status" className="sr-only">
            {text}
          </div>,
          root,
        )}
    </>
  );
}

/**
 * Asks what to do with a desktop file whose name is already taken in /uploads (Product Owner, 2026-11-20): a new version
 * of the existing file (conditional on the version shown here), keep both under the next free name, or cancel.
 * Escape and Close keep the file waiting for a decision (its chip offers "Choose…").
 *
 * Each file is its own question: when the dialog opens, and whenever it moves on to the next same-named file, focus goes
 * to its title (naming the file), never to a choice, so a repeated Enter can't apply one file's answer to the next unseen.
 */
export function CollisionDialog({
  chip,
  remaining,
  onChoose,
  onDismiss,
  onClosed,
}: {
  chip: Chip | null;
  remaining: number;
  onChoose: (chip: Chip, choice: CollisionChoice) => void;
  onDismiss: () => void;
  /** Focus goes back to a stable control in the composer. */
  onClosed: () => void;
}) {
  const existing = chip?.existing;
  const title = useRef<HTMLHeadingElement>(null);
  const chipKey = chip?.key;
  // Synchronously, before the next key event: a second Enter must reach the title, never the next file's choices.
  useLayoutEffect(() => {
    if (chipKey !== undefined) title.current?.focus();
  }, [chipKey]);
  return (
    <Dialog open={!!chip && !!existing} onOpenChange={(open) => !open && onDismiss()}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
      >
        {chip && existing && (
          <>
            <DialogHeader>
              <DialogTitle ref={title} tabIndex={-1} className="outline-none">
                {chip.name} already exists
              </DialogTitle>
              <DialogDescription className="break-words">
                {existing.path} is at version {existing.version}. Choose what to do with the file you added; nothing is uploaded until you choose.
                {remaining > 1 ? ` ${remaining - 1} more ${remaining - 1 === 1 ? "file needs" : "files need"} a decision after this one.` : ""}
              </DialogDescription>
            </DialogHeader>
            {chip.note && (
              <p role="alert" className="text-sm break-words text-destructive">
                {chip.note}
              </p>
            )}
            <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
              <li>
                <span className="font-semibold text-foreground">Upload as a new version</span>: {existing.path} gets version {existing.version + 1}; if it changes first, you&apos;ll be asked again.
              </li>
              <li>
                <span className="font-semibold text-foreground">Keep both</span>: your file is saved in {UPLOADS_FOLDER} under the next free name, such as {numberedName(chip.name, 2)}.
              </li>
              <li>
                <span className="font-semibold text-foreground">Cancel upload</span>: nothing is uploaded and the file is removed from this message.
              </li>
            </ul>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onChoose(chip, "cancel")}>
                Cancel upload
              </Button>
              <Button type="button" variant="outline" onClick={() => onChoose(chip, "keep-both")}>
                Keep both
              </Button>
              <Button type="button" onClick={() => onChoose(chip, "new-version")}>
                Upload as new version
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The `@` list: workbench files matching what follows `@`, each with its path so same-named files are told apart. */
export function MentionList({
  id,
  query,
  results,
  state,
  active,
  onPick,
  onHover,
}: {
  id: string;
  query: string;
  results: readonly ApiFile[];
  state: "idle" | "loading" | "ready" | "error";
  active: number;
  onPick: (file: ApiFile) => void;
  onHover: (index: number) => void;
}) {
  // The highlighted option stays in view as the arrow keys move through a long list.
  useEffect(() => {
    document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [id, active, results]);
  const hint = !query
    ? "Type part of a file name or path to search this workbench."
    : state === "loading" && results.length === 0
      ? "Searching…"
      : state === "error"
        ? "Couldn't search files. Keep typing to try again."
        : results.length === 0
          ? `No files match “${query}”.`
          : null;
  return (
    <div className="mb-2 rounded-lg border bg-popover text-popover-foreground shadow-sm" data-testid="mention-popup">
      {hint && <p className="px-2.5 py-1.5 text-xs text-muted-foreground">{hint}</p>}
      <ul id={id} role="listbox" aria-label="Files to reference" className={cn("max-h-48 overflow-auto p-1", results.length === 0 && "hidden")}>
        {results.map((f, i) => (
          <li
            key={f.id}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === active}
            // Keep focus (and the caret) in the composer.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(f)}
            onMouseMove={() => i !== active && onHover(i)}
            title={f.path}
            className={cn("flex min-w-0 cursor-default items-center gap-2 rounded-md px-2 py-1 text-xs", i === active && "bg-accent text-accent-foreground")}
          >
            <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            {/* A long name truncates at most to half the row, so the path (and its folder) stays visible. */}
            <span className="max-w-[55%] min-w-0 shrink-0 truncate font-semibold">{f.name}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{f.path}</span>
          </li>
        ))}
      </ul>
      <p className="sr-only" role="status" aria-label="File search results">
        {!query || state === "loading" ? "" : state === "error" ? hint : results.length === 1 ? "1 file matches." : `${results.length} files match.`}
      </p>
    </div>
  );
}

/** A sent message's references, from `message.attachments` (ticket 18): the exact version, name and path at send time. */
export interface SentAttachment {
  version_id: string;
  file_id: string;
  version: number;
  name: string;
  path: string;
}

export function SentAttachments({ attachments }: { attachments: readonly SentAttachment[] }) {
  if (attachments.length === 0) return null;
  return (
    <ul aria-label="Attached files" className="flex flex-wrap gap-1.5">
      {attachments.map((a) => (
        <li key={a.version_id} data-testid="sent-attachment" data-version-id={a.version_id} className="flex min-w-0 items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-0.5 text-xs">
          <Paperclip aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 break-words">
            <span className="font-semibold">{a.name}</span>
            <span className="text-muted-foreground">
              {" "}
              v{a.version} · {a.path}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}
