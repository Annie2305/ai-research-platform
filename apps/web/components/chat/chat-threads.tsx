"use client";

import { useEffect, useState } from "react";
import type { Session } from "@arp/shared-types";
import { MessagesSquare, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

interface Props {
  workbenchId: string;
  canWrite: boolean;
  activeSessionId: string | null;
  onSelect: (sessionId: string) => void;
  onCreate: () => void;
  /** Bumped when a session changed (new message, new title, run finished). */
  refreshSignal: number;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The caller's chat sessions in this workbench (PR-3.2: sessions are private to their creator). */
export function ChatThreads({ workbenchId, canWrite, activeSessionId, onSelect, onCreate, refreshSignal }: Props) {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.listSessions(workbenchId).then(
      (s) => !cancelled && (setSessions(s), setError(null)),
      (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      cancelled = true;
    };
  }, [workbenchId, refreshSignal]);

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
          Couldn't load chats: {error}. Reload the page to try again.
        </p>
      ) : sessions === null ? (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          Loading chats…
        </p>
      ) : sessions.length === 0 ? (
        <div className="flex flex-col items-start gap-1 px-3 py-2 text-xs text-muted-foreground">
          <MessagesSquare className="mb-1 size-4" aria-hidden />
          <p className="font-medium text-foreground">No chat threads yet</p>
          <p className="text-pretty">
            {canWrite ? "Start a chat to ask the agent about this workbench's files." : "Viewers can read this workbench's files but can't chat with the agent here."}
          </p>
        </div>
      ) : (
        <ul aria-label="Chat threads" className="min-h-0 flex-1 overflow-auto px-1 pb-2">
          {sessions.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                aria-current={s.id === activeSessionId ? "true" : undefined}
                onClick={() => s.id && onSelect(s.id)}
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
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
