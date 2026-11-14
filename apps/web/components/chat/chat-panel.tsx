"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { RunEvent, Session, TranscriptEntry } from "@arp/shared-types";
import { CircleAlert, CircleCheck, CircleSlash, LoaderCircle, MessageSquare, Plus, Send, Square, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarkdownView } from "@/components/viewer/markdown-view";
import { ApiRequestError, api } from "@/lib/api";
import { chatDraftKey, clearDraft, readDraft, writeDraft } from "@/lib/drafts";
import { cn } from "@/lib/utils";
import { PromptPicker } from "./prompt-picker";

/**
 * AI Chat (PR-3.1 to PR-3.8), against the mock or the real API (ticket 10): the persisted transcript, a live run streamed over SSE
 * (resuming from the last event cursor after a dropped connection), cancel, and the `run_active` and
 * `context_exceeded` errors. Viewers get no composer (PR-1.4).
 *
 * Unsent composer text is a draft per workbench and session (HC-04), held in `lib/drafts.ts` rather than component state alone,
 * so it survives switching chats, workbench navigation and remounts, and only a successful send of that text clears it.
 */
interface Props {
  workbenchId: string;
  sessionId: string | null;
  canWrite: boolean;
  onCreate: () => void;
  /** Something about the session changed (title, active run): the thread list refreshes. */
  onSessionChanged: () => void;
  /** Bumped when the session changed elsewhere (renamed in Chat threads): the header refreshes. */
  refreshSignal?: number;
}

/** Live view of a streaming run, built from RunEvents. */
type LiveSegment = { kind: "text"; text: string } | { kind: "tool"; id: string; tool: string; status: "running" | "succeeded" | "failed"; summary?: string };
interface LiveRun {
  runId: string;
  segments: LiveSegment[];
  state: "streaming" | "reconnecting" | "resyncing" | "cancelling";
}

const numberFormat = new Intl.NumberFormat();

export function ChatPanel({ workbenchId, sessionId, canWrite, onCreate, onSessionChanged, refreshSignal = 0 }: Props) {
  const [session, setSession] = useState<Session | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveRun | null>(null);
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const source = useRef<EventSource | null>(null);
  // Each opening has its own identity, including switching away and back to the same chat.
  const sessionScope = useMemo(() => ({}), [sessionId]);
  const currentSession = useRef<object | null>(null);
  useEffect(() => {
    currentSession.current = sessionScope;
    return () => { currentSession.current = null; };
  }, [sessionScope]);
  const isCurrent = useCallback(() => currentSession.current === sessionScope, [sessionScope]);
  const draftKey = sessionId ? chatDraftKey(workbenchId, sessionId) : null;
  const openDraftKey = useRef(draftKey);
  openDraftKey.current = draftKey;
  /** Edits the open session's draft: component state for rendering, the draft store so it outlives this session view. */
  const changeDraft = (text: string) => {
    setDraft(text);
    if (!draftKey) return;
    if (text) writeDraft(draftKey, text);
    else clearDraft(draftKey);
  };
  const bottom = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  /** Follow new output only while the reader is at the bottom, so scrolling up to read isn't interrupted. */
  const pinned = useRef(true);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    const [s, t] = await Promise.all([api.getSession(sessionId), api.transcript(sessionId)]);
    if (!isCurrent()) return;
    setSession(s);
    setEntries(t.items ?? []);
    return s;
  }, [sessionId, isCurrent]);

  const stopStream = () => {
    source.current?.close();
    source.current = null;
  };

  /** Waits for a run to end using its persisted state (after `cursor_expired`), then shows the saved transcript. */
  const resync = useCallback(
    async (runId: string) => {
      if (!isCurrent()) return;
      setLive((l) => (l ? { ...l, state: "resyncing" } : l));
      for (;;) {
        const run = await api.getRun(runId).catch(() => null);
        if (!isCurrent()) return;
        if (!run || (run.status !== "running" && run.status !== "queued")) break;
        await new Promise((ok) => setTimeout(ok, 400));
        if (!isCurrent()) return;
      }
      setLive(null);
      await refresh();
      if (!isCurrent()) return;
      onSessionChanged();
    },
    [refresh, onSessionChanged, isCurrent],
  );

  /** Follows a run's events. EventSource reconnects by itself and sends Last-Event-ID, so the stream resumes. */
  const follow = useCallback(
    (runId: string) => {
      if (!isCurrent()) return;
      stopStream();
      setLive({ runId, segments: [], state: "streaming" });
      const es = new EventSource(api.runEventsUrl(runId));
      source.current = es;
      // Delivery is at least once (ADR-008): drop an event whose ID was already applied.
      const seen = new Set<string>();
      es.onopen = () => isCurrent() && source.current === es && setLive((l) => (l && l.state === "reconnecting" ? { ...l, state: "streaming" } : l));
      es.onerror = () => {
        if (!isCurrent() || source.current !== es) return;
        if (es.readyState === EventSource.CONNECTING) setLive((l) => (l ? { ...l, state: "reconnecting" } : l));
        else if (es.readyState === EventSource.CLOSED) void resync(runId); // the browser gave up: use persisted state
      };
      es.onmessage = (msg) => {
        if (!isCurrent() || source.current !== es) return;
        const event = JSON.parse(msg.data) as RunEvent;
        // `cursor_expired` carries no ID of its own (EventSource then repeats the previous one), so it's never a duplicate.
        if (event.type !== "cursor_expired" && msg.lastEventId) {
          if (seen.has(msg.lastEventId)) return;
          seen.add(msg.lastEventId);
        }
        const data = (event.data ?? {}) as Record<string, unknown>;
        switch (event.type) {
          case "text_delta":
            setLive((l) => (l ? { ...l, segments: appendText(l.segments, String(data.text ?? "")) } : l));
            break;
          case "tool_call_started":
            setLive((l) =>
              l ? { ...l, segments: [...l.segments, { kind: "tool", id: String(data.tool_call_id), tool: String(data.tool_id ?? "tool"), status: "running" }] } : l,
            );
            break;
          case "tool_call_finished":
            setLive((l) =>
              l
                ? {
                    ...l,
                    segments: l.segments.map((s) =>
                      s.kind === "tool" && s.id === data.tool_call_id
                        ? { ...s, status: data.status === "succeeded" ? "succeeded" : "failed", summary: data.summary ? String(data.summary) : undefined }
                        : s,
                    ),
                  }
                : l,
            );
            break;
          case "run_finished":
          case "run_failed":
          case "run_cancelled":
            stopStream();
            setLive(null);
            void refresh().then(() => { if (isCurrent()) onSessionChanged(); });
            break;
          case "cursor_expired":
            stopStream();
            void resync(runId);
            break;
        }
      };
    },
    [refresh, resync, onSessionChanged, isCurrent],
  );

  // Load the session; reattach to a run that's still active (reopening a session mid-run).
  useEffect(() => {
    stopStream();
    setLive(null);
    setSession(null);
    setEntries([]);
    setLoadError(null);
    setSendError(null);
    setSending(false);
    setDraft(sessionId ? readDraft<string>(chatDraftKey(workbenchId, sessionId)) ?? "" : "");
    if (!sessionId) return;
    refresh().then(
      (s) => s?.active_run_id && follow(s.active_run_id),
      (e: unknown) => isCurrent() && setLoadError(e instanceof Error ? e.message : String(e)),
    );
    return stopStream;
  }, [workbenchId, sessionId, refresh, follow, isCurrent]);

  // Pick up a new title after a rename in Chat threads.
  useEffect(() => {
    if (sessionId && refreshSignal) void api.getSession(sessionId).then((s) => { if (isCurrent()) setSession(s); }, () => undefined);
  }, [refreshSignal, sessionId, isCurrent]);

  useEffect(() => {
    if (pinned.current) bottom.current?.scrollIntoView({ block: "end" });
  }, [entries, live]);
  useEffect(() => {
    pinned.current = true;
  }, [sessionId]);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    const text = draft.trim();
    if (!sessionId || !draftKey || !text || sending) return;
    // The submitted session's own draft, as sent: a late response clears only that, and only if it wasn't edited meanwhile.
    const sentKey = draftKey;
    const sentDraft = draft;
    setSending(true);
    setSendError(null);
    try {
      const run = await api.sendMessage(sessionId, text);
      if (readDraft<string>(sentKey) === sentDraft) clearDraft(sentKey);
      // Also when the reader left and came back to this chat while the send was pending (a newer opening of it).
      if (openDraftKey.current === sentKey) setDraft((current) => (current === sentDraft ? "" : current));
      if (!isCurrent()) return;
      await refresh();
      if (!isCurrent()) return;
      onSessionChanged();
      follow(run.id!);
    } catch (err) {
      if (isCurrent()) setSendError(admissionMessage(err, session));
    } finally {
      if (isCurrent()) setSending(false);
    }
  }

  async function cancel() {
    if (!live) return;
    setLive({ ...live, state: "cancelling" });
    try {
      await api.cancelRun(live.runId);
      if (!isCurrent()) return;
    } catch (err) {
      if (!isCurrent()) return;
      // `run_terminal`: it finished on its own meanwhile; the stream delivers the final state.
      if (!(err instanceof ApiRequestError && err.error.code === "run_terminal")) setSendError(`Couldn't cancel: ${err instanceof Error ? err.message : String(err)}. Try again.`);
    }
  }

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  if (!sessionId) {
    return (
      <div className="grid h-full place-content-center justify-items-center gap-2 p-6 text-center text-sm text-muted-foreground">
        <MessageSquare className="size-5" aria-hidden />
        <p className="font-medium text-foreground">No chat open</p>
        {canWrite ? (
          <>
            <p className="max-w-72 text-pretty">Ask the agent about this workbench&apos;s files. Earlier chats are listed under Chat threads.</p>
            <Button size="sm" onClick={onCreate}>
              <Plus aria-hidden /> New chat
            </Button>
          </>
        ) : (
          <p className="max-w-72 text-pretty">Viewers can read this workbench&apos;s files but can&apos;t chat with the agent here.</p>
        )}
      </div>
    );
  }
  if (loadError) {
    return (
      <p role="alert" className="p-4 text-sm text-destructive">
        Couldn&apos;t open this chat: {loadError}. Choose it again from Chat threads.
      </p>
    );
  }

  const usage = session?.context;
  const usedShare = usage?.context_window ? Math.min(1, (usage.last_input_tokens ?? 0) / usage.context_window) : 0;

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b px-3 py-1.5">
        <p className="min-w-0 flex-1 truncate text-sm font-medium" title={session?.title}>
          {session?.title ?? "Loading…"}
        </p>
        {usage?.context_window ? (
          <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground" data-testid="context-usage">
            <span className="tabular-nums">
              {numberFormat.format(usage.last_input_tokens ?? 0)} of {numberFormat.format(usage.context_window)} tokens
            </span>
            <span className="h-1.5 w-16 overflow-hidden rounded-full bg-muted" aria-hidden>
              <span className={cn("block h-full rounded-full", usedShare > 0.9 ? "bg-destructive" : "bg-foreground/50")} style={{ width: `${usedShare * 100}%` }} />
            </span>
          </div>
        ) : null}
      </div>

      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-auto px-4 py-5"
        aria-label="Conversation"
        role="log"
      >
        {entries.length === 0 && !live && <p className="text-sm text-muted-foreground">No messages yet. Ask the agent something about this workbench.</p>}
        <Transcript entries={entries} />
        {live && <LiveRunView live={live} />}
        <div ref={bottom} />
      </div>
      {/* Connection and cancel state, announced separately from the streaming text. */}
      <p role="status" className="sr-only">
        {live ? liveStateText(live) : ""}
      </p>

      {canWrite ? (
        <form onSubmit={submit} className="shrink-0 border-t border-border/60 bg-card/50 p-3">
          <PromptPicker key={workbenchId} workbenchId={workbenchId} onInsert={text => changeDraft(draft ? `${draft}\n${text}` : text)} />
          {sendError && (
            <p role="alert" className="mb-1.5 flex items-start gap-1.5 text-xs text-destructive">
              <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
              {sendError}
            </p>
          )}
          <div className="flex items-end gap-2">
            <label htmlFor="chat-composer" className="sr-only">
              Message
            </label>
            <textarea
              id="chat-composer"
              name="message"
              value={draft}
              onChange={(e) => changeDraft(e.target.value)}
              onKeyDown={onComposerKeyDown}
              rows={2}
              autoComplete="off"
              placeholder="Ask about this workbench…"
              className="max-h-40 min-h-10 min-w-0 flex-1 resize-y rounded-2xl border border-border/70 bg-background px-3.5 py-2.5 text-sm leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            />
            {live ? (
              <Button type="button" variant="outline" size="sm" onClick={() => void cancel()} disabled={live.state === "cancelling"}>
                <Square aria-hidden />
                {live.state === "cancelling" ? "Cancelling…" : "Cancel"}
              </Button>
            ) : null}
            <Button type="submit" size="sm" disabled={!draft.trim() || sending}>
              <Send aria-hidden /> Send
            </Button>
          </div>
          <p className="mt-1 text-[0.7rem] text-muted-foreground">Enter sends; Shift+Enter adds a line.</p>
        </form>
      ) : null}
    </div>
  );
}

function admissionMessage(err: unknown, session: Session | null): string {
  if (err instanceof ApiRequestError) {
    if (err.error.code === "run_active") return "The agent is still replying. Wait for it to finish, or cancel the run, then send again.";
    if (err.error.code === "context_exceeded") {
      const window = session?.context?.context_window;
      return `This message doesn't fit in the model's context window${window ? ` (${numberFormat.format(window)} tokens)` : ""}. Shorten it or start a new chat.`;
    }
    if (err.error.code === "forbidden") return "You can't send messages in this workbench.";
    return `Couldn't send: ${err.message}. Try again.`;
  }
  return "Couldn't send. Check your connection and try again.";
}

function appendText(segments: LiveSegment[], text: string): LiveSegment[] {
  const last = segments.at(-1);
  if (last?.kind === "text") return [...segments.slice(0, -1), { kind: "text", text: last.text + text }];
  return [...segments, { kind: "text", text }];
}

// ---------------------------------------------------------------- rendering

interface ContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

const blocksOf = (message: Record<string, unknown> | undefined): ContentBlock[] => (Array.isArray(message?.content) ? (message!.content as ContentBlock[]) : []);
const textOf = (message: Record<string, unknown> | undefined) =>
  blocksOf(message)
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n\n");

function Transcript({ entries }: { entries: TranscriptEntry[] }) {
  // Tool results render inside the call that produced them.
  const results = new Map<string, TranscriptEntry>();
  for (const e of entries) if (e.entry_kind === "tool_result") results.set(String((e.message as Record<string, unknown>)?.toolCallId), e);

  return (
    <ol className="flex flex-col gap-5">
      {entries.map((e) => {
        const message = e.message as Record<string, unknown> | undefined;
        if (e.entry_kind === "user") {
          return (
            <Entry key={e.seq} who="You" testId="entry-user">
              <p className="whitespace-pre-wrap break-words">{textOf(message)}</p>
            </Entry>
          );
        }
        if (e.entry_kind === "assistant") {
          const text = textOf(message);
          const calls = blocksOf(message).filter((b) => b.type === "toolCall");
          return (
            <Entry key={e.seq} who="Agent" testId="entry-assistant" note={e.status === "repaired" ? "Interrupted reply" : undefined}>
              {text && <MarkdownView source={text} compact />}
              {calls.map((c) => {
                const result = results.get(String(c.id));
                const rm = result?.message as Record<string, unknown> | undefined;
                const status = !result ? "running" : rm?.isError ? (result.status === "repaired" ? "interrupted" : "failed") : "succeeded";
                return <ToolCard key={c.id} tool={c.name ?? "tool"} args={c.arguments} status={status} summary={result ? textOf(rm) : undefined} />;
              })}
            </Entry>
          );
        }
        if (e.entry_kind === "platform_interruption") {
          return (
            <li key={e.seq} data-testid="entry-interruption" className="flex items-start gap-2 rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
              <CircleSlash className="mt-px size-3.5 shrink-0" aria-hidden />
              <span>{String(message?.text ?? "This run was interrupted.")}</span>
            </li>
          );
        }
        return null; // tool_result: shown inside its tool call
      })}
    </ol>
  );
}

function Entry({ who, children, note, testId }: { who: string; children: ReactNode; note?: string; testId: string }) {
  return (
    <li data-testid={testId} className={cn("chat-message flex min-w-0 flex-col gap-1", who === "You" ? "chat-message-user" : "chat-message-agent")}>
      <p className="chat-speaker text-xs font-medium text-muted-foreground">
        {who}
        {note && <span className="ml-2 font-normal">({note})</span>}
      </p>
      <div className="chat-message-body flex min-w-0 flex-col gap-2 text-sm leading-relaxed">{children}</div>
    </li>
  );
}

type ToolStatus = "running" | "succeeded" | "failed" | "interrupted";
const TOOL_STATUS_LABEL: Record<ToolStatus, string> = { running: "Running", succeeded: "Done", failed: "Failed", interrupted: "Interrupted" };

function ToolCard({ tool, args, status, summary }: { tool: string; args?: unknown; status: ToolStatus; summary?: string }) {
  const Icon = status === "running" ? LoaderCircle : status === "succeeded" ? CircleCheck : status === "failed" ? CircleAlert : CircleSlash;
  return (
    <div className="rounded-md border bg-muted/40 px-2.5 py-1.5 text-xs" data-testid="tool-card">
      <div className="flex items-center gap-1.5">
        <Wrench className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="font-mono">{tool}</span>
        {args !== undefined && (
          <span className="min-w-0 truncate font-mono text-muted-foreground" title={JSON.stringify(args, null, 2)}>
            {JSON.stringify(args)}
          </span>
        )}
        <span className={cn("ml-auto flex shrink-0 items-center gap-1", status === "failed" && "text-destructive")}>
          <Icon className={cn("size-3.5", status === "running" && "animate-spin motion-reduce:animate-none")} aria-hidden />
          {TOOL_STATUS_LABEL[status]}
        </span>
      </div>
      {summary && <p className="mt-1 break-words text-muted-foreground">{summary}</p>}
    </div>
  );
}

function liveStateText(live: LiveRun): string | null {
  return live.state === "reconnecting"
    ? "Connection lost. Reconnecting…"
    : live.state === "resyncing"
      ? "Reconnected. Loading the saved conversation…"
      : live.state === "cancelling"
        ? "Cancelling…"
        : null;
}

function LiveRunView({ live }: { live: LiveRun }) {
  const stateText = liveStateText(live);
  return (
    <div className="chat-message chat-message-agent mt-5 flex min-w-0 flex-col gap-1" data-testid="live-run">
      <p className="chat-speaker text-xs font-medium text-muted-foreground">
        Agent <span className="font-normal">(replying)</span>
      </p>
      <div className="chat-message-body flex min-w-0 flex-col gap-2 text-sm leading-relaxed">
        {live.segments.map((s, i) =>
          s.kind === "text" ? (
            <p key={i} className="whitespace-pre-wrap break-words" data-testid="live-text">
              {s.text}
            </p>
          ) : (
            <ToolCard key={s.id} tool={s.tool} status={s.status} summary={s.summary} />
          ),
        )}
        {live.segments.length === 0 && !stateText && <p className="text-muted-foreground">Thinking…</p>}
        {stateText && (
          <p className="text-xs text-muted-foreground" data-testid="live-state">
            {stateText}
          </p>
        )}
      </div>
    </div>
  );
}
