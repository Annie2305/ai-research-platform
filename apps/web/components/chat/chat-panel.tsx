"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { File as ApiFile, RunEvent, Session, TranscriptEntry } from "@arp/shared-types";
import { AtSign, CircleAlert, CircleCheck, CircleSlash, LoaderCircle, MessageSquare, Paperclip, Plus, Send, Square, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarkdownView } from "@/components/viewer/markdown-view";
import { ApiRequestError, api } from "@/lib/api";
import {
  addMention,
  addUploads,
  attachmentsKey,
  clearSentAttachments,
  markUnavailable,
  mentionAt,
  pendingReason,
  removeChip,
  resolveCollision,
  retryChip,
  sendableRefs,
  subscribeUploads,
  UPLOADS_FOLDER,
  type Chip,
} from "@/lib/chat-attachments";
import { chatDraftKey, clearDraft, readDraft, writeDraft } from "@/lib/drafts";
import { cn } from "@/lib/utils";
import { AttachmentChips, AttachmentStatus, CollisionDialog, MentionList, SentAttachments, useAttachments, type SentAttachment } from "./composer-attachments";
import { PromptPicker } from "./prompt-picker";
import { StopSimulationsDialog } from "./stop-simulations-dialog";
import { useWorkbenchEvents } from "@/lib/workbench-events";

/**
 * Chat (PR-3.1 to PR-3.8), against the mock or the real API (ticket 10): the persisted transcript, a live run streamed over SSE
 * (resuming from the last event cursor after a dropped connection), cancel, and the `run_active` and
 * `context_exceeded` errors. Viewers get no composer (PR-1.4).
 *
 * Unsent composer text is a draft per workbench and session (HC-04), held in `lib/drafts.ts` rather than component state alone,
 * so it survives switching chats, workbench navigation and remounts, and only a successful send of that text clears it.
 *
 * File references (MVP 43): `@` searches the workbench's files; dropping desktop files on the composer, or **Attach files…**,
 * uploads them to /uploads (`lib/chat-attachments.ts`). References are chips beside the text, never part of it, and Send
 * waits until every one is pinned to a committed version, then sends them as `file_refs`.
 *
 * The composer is one surface (HC-09): chips, then the message, then a quiet row with the attachment controls at the lower
 * left and Send at the lower right; status and errors sit above it (`docs/conventions.md` › Chat composer).
 */
interface Props {
  workbenchId: string;
  /** Named in upload progress ("/uploads in CoWoS-AP6"). */
  workbenchName?: string;
  /** A chat upload committed a file: the Explorer refreshes. */
  onFilesChanged?: () => void;
  sessionId: string | null;
  canWrite: boolean;
  onCreate: () => void;
  /** Something about the session changed (title, active run): the thread list refreshes. */
  onSessionChanged: () => void;
  /** Bumped when the session changed elsewhere (renamed in Threads): the header refreshes. */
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

export function ChatPanel({ workbenchId, workbenchName, onFilesChanged, sessionId, canWrite, onCreate, onSessionChanged, refreshSignal = 0 }: Props) {
  const [session, setSession] = useState<Session | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveRun | null>(null);
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [askStop, setAskStop] = useState<{ runId: string; active: number | "unknown"; ids: string[] } | null>(null);
  const [cancelNotice, setCancelNotice] = useState<string | null>(null);
  /** Simulations whose stop the simulator hasn't answered yet; a later refusal arrives on the workbench stream. */
  const stopRequested = useRef(new Set<string>());
  useWorkbenchEvents(workbenchId, (signal) => {
    if (signal.type !== "job_status_changed") return;
    const data = (signal.data ?? {}) as { simulation_id?: string; cancel_status?: string; status?: string };
    if (!data.simulation_id || !stopRequested.current.has(data.simulation_id)) return;
    if (data.cancel_status === "rejected") {
      stopRequested.current.delete(data.simulation_id);
      setCancelNotice("A simulation can't be stopped by the simulator and will finish.");
    } else if (data.status === "succeeded" || data.status === "failed" || data.status === "cancelled") {
      stopRequested.current.delete(data.simulation_id);
    }
  });
  const cancelButton = useRef<HTMLButtonElement>(null);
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
  const attachments = useAttachments(sessionId ? attachmentsKey(workbenchId, sessionId) : null);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  /** Collisions the user closed without choosing; their chips offer "Choose…" to reopen the dialog. */
  const [deferred, setDeferred] = useState<ReadonlySet<number>>(new Set());
  const composer = useRef<HTMLTextAreaElement>(null);
  /** Whether the composer can be used: rendered with a size (not a hidden pane or a collapsed Chat) and not inert. */
  const [composerForm, setComposerForm] = useState<HTMLFormElement | null>(null);
  const [composerVisible, setComposerVisible] = useState(true);
  useEffect(() => {
    if (!composerForm) return;
    // Usable means a non-zero box and no inert ancestor (the fullscreen viewer makes the rest of the app inert).
    // Not aria-hidden: the collision dialog itself hides the app that way while it's open.
    const check = () => {
      const box = composerForm.getBoundingClientRect();
      setComposerVisible(box.width > 0 && box.height > 0 && !composerForm.closest("[inert]"));
    };
    check();
    const resized = new ResizeObserver(check);
    resized.observe(composerForm);
    const inert = new MutationObserver(check);
    inert.observe(document.body, { attributes: true, attributeFilter: ["inert"], subtree: true });
    return () => {
      resized.disconnect();
      inert.disconnect();
    };
  }, [composerForm]);
  const fileInput = useRef<HTMLInputElement>(null);
  const listId = useId();
  const statusArea = useRef<HTMLDivElement>(null);
  const chipList = useRef<HTMLUListElement>(null);
  const actionRow = useRef<HTMLDivElement>(null);
  /** Referenced files below the chip list's visible part (shown as "+N", which scrolls to them). */
  const [hiddenChips, setHiddenChips] = useState(0);
  const fit = useCallback(() => {
    const parts = { form: composerForm, status: statusArea.current, chips: chipList.current, row: actionRow.current, message: composer.current };
    if (parts.form && parts.status && parts.row && parts.message) setHiddenChips(fitComposer({ ...parts, form: parts.form, status: parts.status, row: parts.row, message: parts.message }));
  }, [composerForm]);
  // Re-fit after every render (status text, chips, the @ list) and whenever the pane or a part changes size.
  useLayoutEffect(fit);
  useEffect(() => {
    const root = composerForm?.parentElement;
    if (!root) return;
    const resized = new ResizeObserver(() => fit());
    for (const el of [root, statusArea.current, chipList.current, actionRow.current]) if (el) resized.observe(el);
    return () => resized.disconnect();
  }, [composerForm, fit, attachments.chips.length > 0]);
  /** The `@` reference being typed, its search results, and the highlighted option. */
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  /** Results belong to the query they answered: while a newer query is pending they're stale and can't be picked. */
  const [found, setFound] = useState<{ query: string; files: ApiFile[] }>({ query: "", files: [] });
  const [searchState, setSearchState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [active, setActive] = useState(0);
  /** An `@` closed with Escape stays closed until the caret leaves it. */
  const dismissedMention = useRef<number | null>(null);
  /**
   * The `@token` last closed with Escape: from its `@` to the caret when it closed, with the text it was closed in. Any
   * edit or caret move forgets it, so it never describes a draft it wasn't measured on.
   */
  const dismissedToken = useRef<{ start: number; end: number; value: string } | null>(null);
  /** Where the caret was when the message last lost focus (keyboard use of "Reference a workbench file" moves focus first). */
  const lastSelection = useRef<[number, number] | null>(null);
  const searchSeq = useRef(0);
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
    setCancelNotice(null);
    setAskStop(null);
    setSending(false);
    setDraft(sessionId ? readDraft<string>(chatDraftKey(workbenchId, sessionId)) ?? "" : "");
    if (!sessionId) return;
    refresh().then(
      (s) => s?.active_run_id && follow(s.active_run_id),
      (e: unknown) => isCurrent() && setLoadError(e instanceof Error ? e.message : String(e)),
    );
    return stopStream;
  }, [workbenchId, sessionId, refresh, follow, isCurrent]);

  // A chat upload committed a file in this workbench: the Explorer re-lists (it has no event stream yet).
  useEffect(() => subscribeUploads((wb) => { if (wb === workbenchId) onFilesChanged?.(); }), [workbenchId, onFilesChanged]);

  // Each chat has its own `@` state; a search answer for another chat or an older query is dropped.
  useEffect(() => {
    setMention(null);
    setFound({ query: "", files: [] });
    setSearchState("idle");
    setAttachNotice(null);
    setDeferred(new Set());
    dismissedMention.current = null;
    dismissedToken.current = null;
    lastSelection.current = null;
    searchSeq.current++;
  }, [workbenchId, sessionId]);

  const query = mention?.query ?? "";
  useEffect(() => {
    const seq = ++searchSeq.current;
    setActive(0);
    if (!query) {
      setFound({ query: "", files: [] });
      setSearchState("idle");
      return;
    }
    setSearchState("loading");
    const timer = setTimeout(() => {
      api.searchFiles(workbenchId, query).then(
        (files) => {
          if (seq !== searchSeq.current) return;
          setFound({ query, files: files.filter((f) => !f.deleted).slice(0, 50) });
          setActive(0);
          setSearchState("ready");
        },
        () => seq === searchSeq.current && (setFound({ query, files: [] }), setSearchState("error")),
      );
    }, 150);
    return () => clearTimeout(timer);
  }, [query, workbenchId]);

  /** Only results for exactly the query typed now, once its search has answered. */
  const answered = found.query === query && (searchState === "ready" || searchState === "error");
  const pendingSearch = !!query && !answered;
  const results = answered ? found.files : [];

  /** Re-reads the `@` reference at the caret after typing or moving the caret. */
  const trackMention = (el: HTMLTextAreaElement) => {
    const closed = dismissedToken.current;
    if (closed && (el.value !== closed.value || el.selectionStart !== closed.end || el.selectionEnd !== closed.end)) dismissedToken.current = null;
    const found = el.selectionStart === el.selectionEnd ? mentionAt(el.value, el.selectionStart) : null;
    if (!found || found.start !== dismissedMention.current) dismissedMention.current = null;
    setMention(found && found.start !== dismissedMention.current ? found : null);
  };

  /** Replaces the typed `@query` with a chip: the reference never stays in the text. */
  const pickMention = (file: ApiFile) => {
    if (!sessionId || !mention) return;
    const el = composer.current;
    const refused = addMention(workbenchId, sessionId, file);
    setAttachNotice(refused);
    setMention(null);
    if (refused) {
      // Nothing was added (already referenced, or the 20-file limit): the typed text stays, and the alert says why.
      dismissedMention.current = mention.start;
      return;
    }
    const end = mention.start + 1 + mention.query.length;
    // Rendered and the caret placed now, not in a later frame: a deferred caret move would land after keys typed in
    // between and send them to the wrong place (HC-09 follow-up).
    flushSync(() => changeDraft(draft.slice(0, mention.start) + draft.slice(end)));
    el?.focus();
    el?.setSelectionRange(mention.start, mention.start);
  };

  /**
   * The "Reference a workbench file" button. Inside an unfinished `@token` it reopens the list for that token; otherwise
   * it types `@` at the caret (replacing a selection, after a space if needed) and opens the list.
   */
  const startMention = () => {
    const el = composer.current;
    if (!el) return;
    const clamp = (n: number) => Math.min(Math.max(n, 0), draft.length);
    const [from, to] = (document.activeElement === el ? [el.selectionStart, el.selectionEnd] : (lastSelection.current ?? [draft.length, draft.length])).map(clamp) as [number, number];
    dismissedMention.current = null;
    const open = from === to ? mentionAt(draft, from) : null;
    if (open) {
      // The token closed with Escape, unchanged since and with the caret still at its end: exactly its `@` to the caret,
      // never the text that followed it. Otherwise the token is the whole `@word` around the caret. Either way the caret
      // goes to the token's end, so the query is the token and choosing a file replaces exactly that span.
      const closed = dismissedToken.current;
      dismissedToken.current = null;
      const saved = !!closed && closed.value === draft && closed.start === open.start && closed.end === from;
      const end = saved ? from : from + (/^\S*/.exec(draft.slice(from))?.[0].length ?? 0);
      el.focus();
      el.setSelectionRange(end, end);
      trackMention(el);
      return;
    }
    const before = draft.slice(0, from);
    const typed = (before && !/\s$/.test(before) ? " " : "") + "@";
    const caret = from + typed.length;
    // Rendered now, so the caret is placed before the next key arrives (a later frame would let typing land at the end).
    flushSync(() => changeDraft(before + typed + draft.slice(to)));
    el.focus();
    el.setSelectionRange(caret, caret);
    trackMention(el);
  };

  const attachFiles = (files: readonly globalThis.File[]) => {
    if (fileInput.current) fileInput.current.value = "";
    if (!sessionId || files.length === 0) return;
    setAttachNotice(addUploads(workbenchId, workbenchName, sessionId, files));
  };

  /** Only desktop files: the Explorer's own drags carry a tree item, not "Files". */
  const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  // Pick up a new title after a rename in Threads.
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
    // Never while a reference is still uploading, failed or undecided: sending stays an explicit action on ready files.
    const refs = sendableRefs(attachments);
    if (!sessionId || !draftKey || !text || sending || !refs) return;
    // The submitted session's own draft, as sent: a late response clears only that, and only if it wasn't edited meanwhile.
    const sentKey = draftKey;
    const sentDraft = draft;
    const sentChips = attachments.chips;
    const sentSession = sessionId;
    setSending(true);
    setSendError(null);
    try {
      const run = await api.sendMessage(sessionId, text, refs);
      clearSentAttachments(workbenchId, sentSession, sentChips);
      if (readDraft<string>(sentKey) === sentDraft) clearDraft(sentKey);
      // Also when the reader left and came back to this chat while the send was pending (a newer opening of it).
      if (openDraftKey.current === sentKey) setDraft((current) => (current === sentDraft ? "" : current));
      if (!isCurrent()) return;
      await refresh();
      if (!isCurrent()) return;
      onSessionChanged();
      follow(run.id!);
    } catch (err) {
      // A reference the server refused (deleted, or no longer accessible): find which by ID, so the chip says so.
      // Only the reference-specific refusal (422 validation_failed on file_refs); config_invalid and others keep their own message.
      const refused = err instanceof ApiRequestError && err.status === 422 && err.error.code === "validation_failed" && refs.length > 0
        && (err.error.details as { field?: string } | undefined)?.field === "file_refs";
      const gone = refused ? await markUnavailable(workbenchId, sentSession) : 0;
      if (isCurrent()) {
        setSendError(
          refused
            ? gone
              ? `${gone === 1 ? "A referenced file is" : `${gone} referenced files are`} no longer available: deleted, or you no longer have access. Remove ${gone === 1 ? "it" : "them"}, then send again.`
              : `The server refused a file reference: ${err.message}. Remove the reference, then send again.`
            : admissionMessage(err, session),
        );
      }
    } finally {
      if (isCurrent()) setSending(false);
    }
  }

  /**
   * D-06 (ticket 22): a run with active simulations asks first whether to stop them too (default: keep them running);
   * a run without any is cancelled at once. If its jobs can't be listed, it asks anyway ("may have"). Known limit: a
   * simulation the run submits after an empty listing isn't asked about; the server's default keeps it running.
   */
  async function cancel() {
    if (!live) return;
    setCancelNotice(null);
    const runId = live.runId;
    const found = await activeSimulations(runId).catch(() => "unknown" as const);
    if (!isCurrent()) return;
    if (found === "unknown" || found.length > 0) setAskStop({ runId, active: found === "unknown" ? "unknown" : found.length, ids: found === "unknown" ? [] : found });
    else await sendCancel(runId, undefined);
  }
  /** Every page of the run's jobs (newest first, 200 a page), so older finished jobs can't hide an active one. */
  async function activeSimulations(runId: string): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const jobs = await api.runJobs(workbenchId, runId, cursor);
      for (const j of jobs) if (j.type === "simulation" && (j.status === "queued" || j.status === "running") && j.simulation_id) ids.push(j.simulation_id);
      if (jobs.length < 200) return ids;
      cursor = jobs.at(-1)!.id;
    }
    return ids;
  }
  async function chooseStop(stop: boolean | null) {
    const ask = askStop;
    setAskStop(null);
    if (!ask || stop === null) return;
    // Listening before the request is sent: a refusal can arrive on the stream before the cancel's own answer.
    if (stop) for (const id of ask.ids) stopRequested.current.add(id);
    await sendCancel(ask.runId, stop);
  }
  async function sendCancel(runId: string, cancelSimulations: boolean | undefined) {
    setLive((l) => (l && l.runId === runId ? { ...l, state: "cancelling" } : l));
    try {
      const result = await api.cancelRun(runId, cancelSimulations);
      if (!isCurrent()) return;
      for (const s of result.simulations ?? []) if (s.outcome === "cancel_requested") stopRequested.current.add(s.simulation_id);
      const refused = (result.simulations ?? []).filter((s) => s.outcome === "not_cancellable").length;
      const kept = (result.simulations ?? []).filter((s) => s.outcome === "kept_running").length;
      if (refused) setCancelNotice(`${refused === 1 ? "1 simulation" : `${refused} simulations`} can't be stopped by the simulator and will finish.`);
      else if (kept) setCancelNotice(`${kept === 1 ? "1 simulation keeps" : `${kept} simulations keep`} running.`);
    } catch (err) {
      if (!isCurrent()) return;
      // `run_terminal`: it finished on its own meanwhile; the stream delivers the final state.
      if (!(err instanceof ApiRequestError && err.error.code === "run_terminal")) setSendError(`Couldn't cancel: ${err instanceof Error ? err.message : String(err)}. Try again.`);
    }
  }

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && !e.nativeEvent.isComposing) {
      if (e.key === "Escape") {
        e.preventDefault();
        dismissedMention.current = mention.start;
        dismissedToken.current = { start: mention.start, end: mention.start + 1 + mention.query.length, value: draft };
        setMention(null);
        return;
      }
      if (results.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        setActive((i) => (i + (e.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
        return;
      }
      if (results.length && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
        e.preventDefault();
        pickMention(results[Math.min(active, results.length - 1)]!);
        return;
      }
      // The list is open but its answer is still pending: Enter neither picks a stale file nor sends the message.
      if (pendingSearch && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  if (!sessionId) {
    return (
      <div className="grid h-full place-content-center justify-items-center gap-2 p-6 text-center text-sm text-muted-foreground">
        <MessageSquare className="size-5" aria-hidden />
        <p className="font-semibold text-foreground">No chat open</p>
        {canWrite ? (
          <>
            <p className="max-w-72 text-pretty">Ask the agent about this workbench&apos;s files. Earlier chats are listed under Threads.</p>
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
        Couldn&apos;t open this chat: {loadError}. Choose it again from Threads.
      </p>
    );
  }

  const usage = session?.context;
  const waitingFor = pendingReason(attachments);
  const lookupFailures = attachments.chips
    .filter((c) => c.source === "mention" && c.status === "failed")
    .map((c) => c.error)
    .join(" ");
  const collisions = attachments.chips.filter((c) => c.status === "collision");
  // Only over a visible composer: with another pane showing (compact layout, Chat hidden) the chip waits behind "Choose…"
  // and the attachment status announces it; the dialog opens once Chat is showing again.
  const asking = composerVisible ? (collisions.find((c) => !deferred.has(c.key)) ?? null) : null;
  const mentionOpen = !!mention;
  const activeOption = mentionOpen && results.length ? `${listId}-${Math.min(active, results.length - 1)}` : undefined;
  const chipAction = (fn: (wb: string, s: string, k: number) => void) => (c: Chip) => {
    if (!sessionId) return;
    fn(workbenchId, sessionId, c.key);
    // The chip's button disappears with the change: keep focus on the composer.
    requestAnimationFrame(() => composer.current?.focus());
  };
  const usedShare = usage?.context_window ? Math.min(1, (usage.last_input_tokens ?? 0) / usage.context_window) : 0;

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b px-3 py-1.5">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold" title={session?.title}>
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
        className="min-h-0 flex-1 overflow-auto px-4"
        aria-label="Conversation"
        role="log"
      >
        {/* Padding inside, so a very short pane can give the composer all but the form's 80% cap (HC-09). */}
        <div className="py-5">
          {entries.length === 0 && !live && <p className="text-sm text-muted-foreground">No messages yet. Ask the agent something about this workbench.</p>}
          <Transcript entries={entries} />
          {live && <LiveRunView live={live} />}
          <div ref={bottom} />
        </div>
      </div>
      {/* Connection and cancel state, announced separately from the streaming text. */}
      <p role="status" className="sr-only">
        {live ? liveStateText(live) : ""}
      </p>

      {canWrite ? (
        <form
          ref={setComposerForm}
          onSubmit={submit}
          aria-label="Message composer"
          className="relative flex max-h-[80%] min-h-0 shrink flex-col px-3 pt-1 pb-3"
          onDragEnter={(e) => { if (carriesFiles(e)) { e.preventDefault(); setDropping(true); } }}
          onDragOver={(e) => { if (carriesFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } }}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false); }}
          onDrop={(e) => {
            if (!carriesFiles(e)) return;
            e.preventDefault();
            setDropping(false);
            attachFiles(Array.from(e.dataTransfer.files));
          }}
        >
          {/* Status above the input: upload progress, refusals, cancel and send errors, what Send waits for. In a short
              pane `fitComposer` caps this area and the chip list at whole lines and whole chips (they scroll past that);
              the message keeps its minimum height and the action row never moves out of the surface. The upload line itself
              is announced by "Attachment upload status" (portalled), so it sits outside the live regions here. */}
          <div ref={statusArea} className="shrink-0 overflow-y-auto" data-testid="composer-status">
            <AttachmentStatus attachments={attachments} />
            {/* Errors: one persistent assertive region, so each new message is announced. */}
            <div role="alert" aria-label="Message errors">
              {[attachNotice, sendError].filter(Boolean).map((text) => (
                <p key={text} className="mb-1.5 flex items-start gap-1.5 text-xs text-destructive">
                  <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
                  {/* Paths can be long and unbroken: let them wrap anywhere. */}
                  <span className="min-w-0 wrap-anywhere">{text}</span>
                </p>
              ))}
            </div>
            {/* Everything else that changes here: polite. */}
            <div role="status" aria-label="Message status">
              <p className={cn("text-xs text-muted-foreground", cancelNotice ? "mb-1.5" : "sr-only")}>{cancelNotice ?? ""}</p>
              <p id="chat-send-state" className={cn("text-xs", waitingFor ? "mb-1.5 text-muted-foreground" : "sr-only")}>
                {waitingFor ?? ""}
              </p>
              {/* A failed lookup shows on its chip; this names it for screen readers (uploads are announced elsewhere). */}
              <p className="sr-only">{lookupFailures}</p>
            </div>
          </div>
          {mentionOpen && (
            <div className="shrink-0">
              <MentionList id={listId} query={mention.query} results={results} state={pendingSearch ? "loading" : searchState} active={active} onPick={pickMention} onHover={setActive} />
            </div>
          )}
          {/* One surface (HC-09): references, the message, then a quiet row with attachment controls left and Send right. */}
          <div
            data-testid="composer-surface"
            className={cn(
              // Only the message shrinks inside it (to min-h-10, 16 on desktop); chips and the action row keep their height.
              "@container relative flex min-h-0 shrink flex-col rounded-2xl border border-input bg-background shadow-xs transition-[border-color,box-shadow] dark:bg-input/30",
              "has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-3 has-[textarea:focus-visible]:ring-ring/50",
              dropping && "border-primary ring-3 ring-primary/40",
            )}
          >
            {dropping && (
              <p className="pointer-events-none absolute inset-0 z-10 grid place-content-center rounded-2xl bg-background/95 p-3 text-center text-sm font-semibold" aria-hidden>
                Drop files to upload them to {UPLOADS_FOLDER} and reference them
              </p>
            )}
            <AttachmentChips
              chips={attachments.chips}
              listRef={chipList}
              onScroll={fit}
              onRemove={chipAction(removeChip)}
              onRetry={chipAction(retryChip)}
              onDecide={(c) => setDeferred((d) => { const next = new Set(d); next.delete(c.key); return next; })}
            />
            <label htmlFor="chat-composer" className="sr-only">
              Message
            </label>
            <textarea
              ref={composer}
              id="chat-composer"
              name="message"
              value={draft}
              onChange={(e) => { changeDraft(e.target.value); trackMention(e.target); }}
              onSelect={(e) => trackMention(e.currentTarget)}
              onBlur={(e) => {
                setMention(null);
                // Keyboard use of "Reference a workbench file" moves focus first: it inserts where the caret was.
                lastSelection.current = [e.currentTarget.selectionStart, e.currentTarget.selectionEnd];
              }}
              onKeyDown={onComposerKeyDown}
              aria-autocomplete="list"
              aria-controls={mentionOpen && results.length ? listId : undefined}
              aria-activedescendant={activeOption}
              aria-describedby="chat-composer-hint"
              rows={2}
              autoComplete="off"
              placeholder="Ask about this workbench…"
              className="field-sizing-content max-h-48 min-h-10 w-full shrink-[4] min-[900px]:min-h-16 min-w-0 resize-none overflow-y-auto bg-transparent px-3.5 pt-3 pb-1 text-sm leading-relaxed outline-none placeholder:text-muted-foreground"
            />
            <p id="chat-composer-hint" className="sr-only">
              Enter sends; Shift+Enter adds a line. Type @ to reference a file, or drop files here.
            </p>
            {/* Left group and Send group; if the surface is ever too narrow the Send group wraps to its own line, never off it. */}
            <div ref={actionRow} data-testid="composer-actions" className="flex shrink-0 flex-wrap items-center justify-between gap-1 px-2 pb-2">
              <div className="flex items-center gap-1">
                <Button type="button" variant="ghost" size="icon-sm" aria-label="Attach files…" title={`Upload files to ${UPLOADS_FOLDER} and reference them`} onClick={() => fileInput.current?.click()}>
                  <Paperclip aria-hidden />
                </Button>
                <input ref={fileInput} type="file" multiple hidden tabIndex={-1} aria-hidden onChange={(e) => e.target.files?.length && attachFiles(Array.from(e.target.files))} />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Reference a workbench file"
                  title="Reference a workbench file (or type @)"
                  // Keep focus (and the caret) in the message when clicked.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={startMention}
                >
                  <AtSign aria-hidden />
                </Button>
                <PromptPicker key={workbenchId} workbenchId={workbenchId} onInsert={text => changeDraft(draft ? `${draft}\n${text}` : text)} />
                {hiddenChips > 0 && (
                  // The chip list shows whole chips only; this says more are below and scrolls to the next one.
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-muted-foreground tabular-nums"
                    aria-label={`Show ${hiddenChips} more referenced ${hiddenChips === 1 ? "file" : "files"}`}
                    title="More referenced files: scroll the list"
                    onClick={() => {
                      const list = chipList.current;
                      if (!list) return;
                      const bottom = list.getBoundingClientRect().bottom;
                      const next = Array.from(list.children).find((li) => li.getBoundingClientRect().bottom > bottom + 0.5);
                      if (next) list.scrollTop += next.getBoundingClientRect().top - list.getBoundingClientRect().top;
                    }}
                  >
                    +{hiddenChips}
                  </Button>
                )}
              </div>
              <div className="ml-auto flex items-center gap-1">
                {live ? (
                  // A fixed name and width: "Cancelling…" shows in the reply and is announced; here the icon spins.
                  // The label hides on a narrow surface (the name stays "Cancel").
                  <Button
                    ref={cancelButton}
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label="Cancel"
                    title="Cancel the reply"
                    onClick={() => void cancel()}
                    disabled={live.state === "cancelling" || askStop !== null}
                  >
                    {live.state === "cancelling" ? <LoaderCircle aria-hidden className="animate-spin motion-reduce:animate-none" /> : <Square aria-hidden />}
                    <span className="hidden @min-[18rem]:inline">Cancel</span>
                  </Button>
                ) : null}
                {/* Disabled stays readable (the default 50% opacity is too faint on the dark surface). */}
                <Button type="submit" size="sm" className="disabled:opacity-75" disabled={!draft.trim() || sending || !!waitingFor} aria-describedby="chat-send-state">
                  <Send aria-hidden /> Send
                </Button>
              </div>
            </div>
          </div>
          <StopSimulationsDialog
            active={askStop?.active ?? null}
            onChoose={(stop) => void chooseStop(stop)}
            onClosed={(event) => {
              event.preventDefault();
              (cancelButton.current?.isConnected ? cancelButton.current : composer.current)?.focus();
            }}
          />
          <CollisionDialog
            chip={asking}
            remaining={collisions.filter((c) => !deferred.has(c.key)).length}
            onChoose={(c, choice) => sessionId && resolveCollision(workbenchId, sessionId, c.key, choice)}
            onDismiss={() => asking && setDeferred((d) => new Set(d).add(asking.key))}
            onClosed={() => composer.current?.focus()}
          />
        </form>
      ) : null}
    </div>
  );
}

/**
 * Fits the composer into at most 80% of the Chat panel (its `max-h`) without clipping anything mid-line (HC-09). The
 * action row and the message's minimum height always fit; the status area keeps whole text lines and the chip list whole
 * chips, scrolling past that. The status area keeps all its lines while the chips can give way; the chip list takes at
 * most 40% of the panel. Returns how many chips are below the visible part of the list.
 */
function fitComposer({ form, status, chips, row, message }: { form: HTMLFormElement; status: HTMLElement; chips: HTMLElement | null; row: HTMLElement; message: HTMLElement }): number {
  const root = form.parentElement;
  if (!root || root.clientHeight === 0) return 0;
  const px = (v: string) => parseFloat(v) || 0;
  const formStyle = getComputedStyle(form);
  const surface = row.parentElement!;
  const surfaceStyle = getComputedStyle(surface);
  // Everything in the form besides the status area, the chips and the message's text beyond its minimum.
  const others = Array.from(form.children).filter((el) => el !== status && el !== surface && el instanceof HTMLElement && getComputedStyle(el).position !== "fixed");
  const fixed =
    px(formStyle.paddingTop) + px(formStyle.paddingBottom) + px(surfaceStyle.borderTopWidth) + px(surfaceStyle.borderBottomWidth) +
    row.offsetHeight + px(getComputedStyle(message).minHeight) + others.reduce((sum, el) => sum + (el as HTMLElement).offsetHeight, 0) +
    (chips?.parentElement ? px(getComputedStyle(chips.parentElement).paddingTop) : 0);
  const budget = Math.max(0, root.clientHeight * 0.8 - fixed);

  /** Bottoms of whole units (text lines in the status area, chips in the list), measured from the area's top edge. */
  const units = (area: HTMLElement, kind: "lines" | "chips") => {
    const top = area.getBoundingClientRect().top - area.scrollTop;
    const boxes: { top: number; bottom: number }[] = [];
    if (kind === "chips") for (const li of Array.from(area.children)) { const r = li.getBoundingClientRect(); boxes.push({ top: r.top - top, bottom: r.bottom - top }); }
    else {
      const range = document.createRange();
      for (const p of Array.from(area.querySelectorAll("p"))) {
        if (p.getBoundingClientRect().width <= 1) continue; // sr-only
        range.selectNodeContents(p);
        for (const r of Array.from(range.getClientRects())) if (r.height > 0) boxes.push({ top: r.top - top, bottom: r.bottom - top });
      }
    }
    return boxes;
  };
  /** Heights that end at a unit boundary and cut no unit, smallest first. */
  const cuts = (area: HTMLElement, kind: "lines" | "chips") => {
    const boxes = units(area, kind);
    return boxes
      .map((b) => b.bottom)
      .filter((h) => !boxes.some((o) => o.top < h - 0.5 && o.bottom > h + 0.5))
      .sort((a, b) => a - b)
      .map((h) => Math.ceil(h));
  };
  /** The tallest whole-unit height ≤ `avail` (0 when none fits). */
  const fitTo = (area: HTMLElement, kind: "lines" | "chips", avail: number) => cuts(area, kind).filter((h) => h <= avail + 0.5).at(-1) ?? 0;

  status.style.maxHeight = "";
  if (chips) chips.style.maxHeight = "";
  const statusFull = status.scrollHeight;
  const chipsFull = chips?.scrollHeight ?? 0;
  const chipsLimit = Math.min(root.clientHeight * 0.4, Math.max(0, budget - statusFull));
  let chipsCap = chips && chipsFull > chipsLimit + 0.5 ? fitTo(chips, "chips", chipsLimit) : null;
  let statusCap: number | null = null;
  if (chips && chipsCap === 0) {
    // Not even one chip fits beside the full status: show one chip and fewer status lines instead.
    const firstChip = cuts(chips, "chips")[0] ?? 0;
    if (budget - firstChip > 0) {
      chipsCap = firstChip;
      statusCap = fitTo(status, "lines", budget - chipsCap);
    }
  }
  if (statusCap === null && statusFull > budget + 0.5) statusCap = fitTo(status, "lines", budget);
  status.style.maxHeight = statusCap === null ? "" : `${statusCap}px`;
  if (!chips) return 0;
  chips.style.maxHeight = chipsCap === null ? "" : `${chipsCap}px`;
  const visibleBottom = chips.getBoundingClientRect().bottom;
  return Array.from(chips.children).filter((li) => li.getBoundingClientRect().bottom > visibleBottom + 0.5).length;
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
          // The first text block is what the user typed; the attachment note for the model is shown as chips instead.
          const typed = blocksOf(message).find((b) => b.type === "text")?.text ?? "";
          const attached = Array.isArray(message?.attachments) ? (message.attachments as SentAttachment[]) : [];
          return (
            <Entry key={e.seq} who="You" testId="entry-user">
              <p className="whitespace-pre-wrap break-words">{attached.length ? typed : textOf(message)}</p>
              <SentAttachments attachments={attached} />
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
      <p className="chat-speaker text-xs font-semibold text-muted-foreground">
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
      <p className="chat-speaker text-xs font-semibold text-muted-foreground">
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
