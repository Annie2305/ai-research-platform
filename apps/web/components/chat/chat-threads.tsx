"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { Session } from "@arp/shared-types";
import { MessagesSquare, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiRequestError, api } from "@/lib/api";
import { openContextMenuFromKeyboard } from "@/lib/context-menu-key";
import { clearAttachments } from "@/lib/chat-attachments";
import { chatDraftKey, clearDraft } from "@/lib/drafts";
import { cn } from "@/lib/utils";

interface Props {
  workbenchId: string;
  canWrite: boolean;
  activeSessionId: string | null;
  onSelect: (sessionId: string) => void;
  onCreate: () => void;
  /** A thread was deleted (the page closes it if it was open). */
  onDeleted: (sessionId: string) => void;
  /** A thread was renamed (the open chat refreshes its title). */
  onRenamed: () => void;
  /** Bumped when a session changed (new message, new title, run finished). */
  refreshSignal: number;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

type DialogState = { kind: "rename" | "delete"; session: Session } | null;

/**
 * The caller's chat sessions in this workbench (PR-3.2: private to their creator).
 * Right-click a thread (or press Shift+F10 on it) to rename or delete it; F2 and Delete work on a focused thread.
 */
export function ChatThreads({ workbenchId, canWrite, activeSessionId, onSelect, onCreate, onDeleted, onRenamed, refreshSignal }: Props) {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api.listSessions(workbenchId).then(
      (s) => !cancelled && (setSessions(s), setError(null)),
      (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      cancelled = true;
    };
  }, [workbenchId, refreshSignal, reload]);

  return (
    <div className="flex h-full flex-col text-sm">
      {canWrite && (
        <div className="shrink-0 px-2 pt-1.5 pb-1">
          <Button variant="ghost" size="sm" onClick={onCreate}>
            <Plus aria-hidden /> New chat
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          Couldn&apos;t load chats: {error}. Reload the page to try again.
        </p>
      ) : sessions === null ? (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          Loading chats…
        </p>
      ) : sessions.length === 0 ? (
        <div className="flex flex-col items-start gap-1 px-3 py-2 text-xs text-muted-foreground">
          <MessagesSquare className="mb-1 size-4" aria-hidden />
          <p className="font-semibold text-foreground">No chat threads yet</p>
          <p className="text-pretty">
            {canWrite ? "Start a chat to ask the agent about this workbench's files." : "Viewers can read this workbench's files but can't chat with the agent here."}
          </p>
        </div>
      ) : (
        <ul aria-label="Threads" className="min-h-0 flex-1 overflow-auto px-1 pb-2">
          {sessions.map((s) => (
            <li key={s.id}>
              <ContextMenu>
                <ContextMenuTrigger asChild>
                  <button
                    type="button"
                    aria-current={s.id === activeSessionId ? "true" : undefined}
                    onClick={() => s.id && onSelect(s.id)}
                    onKeyDown={(e) => {
                      if (openContextMenuFromKeyboard(e)) return;
                      if (e.key === "F2") (e.preventDefault(), setDialog({ kind: "rename", session: s }));
                      else if (e.key === "Delete") (e.preventDefault(), setDialog({ kind: "delete", session: s }));
                    }}
                    className={cn(
                      "flex w-full min-w-0 flex-col items-start rounded-md px-2 py-1.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
                      s.id === activeSessionId && "bg-muted",
                    )}
                  >
                    <span className="w-full truncate" title={s.title}>
                      {s.title}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {s.active_run_id ? "Replying…" : s.created_at ? dateFormat.format(new Date(s.created_at)) : ""}
                    </span>
                  </button>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-48">
                  <ContextMenuItem onSelect={() => setDialog({ kind: "rename", session: s })}>
                    <Pencil aria-hidden /> Rename…
                    <ContextMenuShortcut>F2</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem variant="destructive" onSelect={() => setDialog({ kind: "delete", session: s })}>
                    <Trash2 aria-hidden /> Delete…
                    <ContextMenuShortcut>Del</ContextMenuShortcut>
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            </li>
          ))}
        </ul>
      )}

      {dialog?.kind === "rename" && (
        <RenameDialog
          session={dialog.session}
          onClose={() => setDialog(null)}
          onRenamed={() => {
            setDialog(null);
            onRenamed();
          }}
        />
      )}
      {dialog?.kind === "delete" && (
        <DeleteDialog
          session={dialog.session}
          onClose={() => setDialog(null)}
          onDeleted={() => {
            setDialog(null);
            clearDraft(chatDraftKey(workbenchId, dialog.session.id!));
            clearAttachments(workbenchId, dialog.session.id!);
            onDeleted(dialog.session.id!);
            setReload((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}

function RenameDialog({ session, onClose, onRenamed }: { session: Session; onClose: () => void; onRenamed: () => void }) {
  const [title, setTitle] = useState(session.title ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return setError("Enter a name for this chat.");
    if (trimmed.length > 200) return setError("Use 200 characters or fewer.");
    setBusy(true);
    try {
      await api.renameSession(session.id!, trimmed);
      onRenamed();
    } catch (err) {
      setError(err instanceof ApiRequestError ? `${err.message}. Try again.` : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename chat</DialogTitle>
            <DialogDescription>The new name shows in Threads. The conversation doesn&apos;t change.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="chat-title">Chat name</Label>
            <Input
              id="chat-title"
              name="chat-title"
              autoComplete="off"
              value={title}
              maxLength={200}
              autoFocus
              onFocus={(e) => e.target.select()}
              onChange={(e) => setTitle(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "chat-title-error" : undefined}
            />
            {error && (
              <p id="chat-title-error" role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Rename"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({ session, onClose, onDeleted }: { session: Session; onClose: () => void; onDeleted: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await api.deleteSession(session.id!);
      onDeleted();
    } catch (err) {
      setError(
        err instanceof ApiRequestError && err.error.code === "run_active"
          ? "The agent is still replying in this chat. Cancel the reply first, then delete the chat."
          : `Couldn't delete: ${err instanceof Error ? err.message : String(err)}. Try again.`,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete chat?</DialogTitle>
          <DialogDescription className="break-words">
            “{session.title}” disappears from Threads and can&apos;t be continued. Files the agent created stay in the workbench, and the run
            history is kept for traceability.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? "Deleting…" : "Delete chat"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
