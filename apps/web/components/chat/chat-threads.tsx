"use client";

import { MessagesSquare } from "lucide-react";

/**
 * Chat thread (session) list for the current workbench, under the file tree.
 * Sessions are private to their creator (PR-3.2). Ticket 05 (Mock AI Chat) fills this from
 * `GET /api/v1/workbenches/{workbenchId}/sessions` and adds create and reopen; until then it shows the empty state.
 */
export function ChatThreads() {
  return (
    <div className="flex flex-col items-start gap-1 px-3 py-3 text-xs text-muted-foreground">
      <MessagesSquare className="mb-1 size-4" aria-hidden />
      <p className="font-medium text-foreground">No chat threads yet</p>
      <p className="text-pretty">Conversations you start in AI Chat appear here, so you can reopen them later.</p>
    </div>
  );
}
