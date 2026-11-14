import { randomUUID } from "node:crypto";
import type { AgentRun, Role, RunEvent, Session, TranscriptEntry } from "@arp/shared-types";
import { Conflict, Forbidden, NotFound, ValidationFailed } from "./errors.ts";

/**
 * Chat sessions and a scripted mock agent (ticket 05, PR-3.1 to PR-3.8). Synthetic only: no model is called.
 *
 * - Sessions belong to their creator and are invisible to everyone else (PR-3.2): other users get not_found.
 * - One active run per session (`run_active`, PR-3.3). Admission rejects messages that would overflow the
 *   context window (`context_exceeded`, PR-3.8, no truncation).
 * - Each run emits RunEvents with increasing cursors and keeps them for replay, so a client that reconnects with
 *   `Last-Event-ID` resumes where it left off (ADR-008). An unknown or expired cursor gets `cursor_expired` first.
 * - Closing a stream never cancels a run (PR-3.5a). Cancel stops the script, repairs the interrupted turn and
 *   appends a `platform_interruption` entry (PR-3.6).
 *
 * Script triggers, for exercising the client: a message containing `/drop` makes the server close every open
 * stream once mid-run; `/expire` does the same and also expires the run's cursors.
 */

/** Mock context window, in tokens. Small, so tests can reach it with a long message. */
export const CONTEXT_WINDOW = 8000;
/** Rough token estimate used by the mock's admission check. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

type RunStatus = NonNullable<AgentRun["status"]>;

interface StoredSession {
  id: string;
  workbench_id: string;
  owner_id: string;
  title: string;
  created_at: string;
  active_run_id: string | null;
  last_input_tokens: number;
  deleted: boolean;
}

interface StoredRun {
  id: string;
  session_id: string;
  status: RunStatus;
  failure_code: AgentRun["failure_code"];
  cancel_requested: boolean;
  created_at: string;
  ended_at: string | null;
  /** Buffered events; index + 1 is the event cursor. */
  events: RunEvent[];
  /** Cursors issued before this are expired (the `/expire` trigger). */
  expiredBefore: number;
  timers: NodeJS.Timeout[];
  /** Assistant text streamed so far, for repairing an interrupted turn. */
  partialText: string;
  toolCall: { id: string; started: boolean; finished: boolean };
}

export interface StreamSubscriber {
  send: (cursor: number, event: RunEvent) => void;
  close: () => void;
}

interface Deps {
  roleOf: (userId: string, workbenchId: string) => Role | undefined;
  stepMs: number;
}

export class ChatService {
  hasActiveWorkbenchRun(workbenchId: string): boolean {
    return [...this.sessions.values()].some(session => session.workbench_id === workbenchId && !!session.active_run_id);
  }
  private sessions = new Map<string, StoredSession>();
  private runs = new Map<string, StoredRun>();
  private transcripts = new Map<string, TranscriptEntry[]>();
  private subscribers = new Map<string, Set<StreamSubscriber>>();

  constructor(private deps: Deps) {}

  // ---------------------------------------------------------------- sessions
  listSessions(userId: string, workbenchId: string): Session[] {
    if (!this.deps.roleOf(userId, workbenchId)) throw new NotFound();
    return [...this.sessions.values()]
      .filter((s) => s.workbench_id === workbenchId && s.owner_id === userId && !s.deleted)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((s) => this.toSession(s));
  }

  createSession(userId: string, workbenchId: string, title?: string): Session {
    const role = this.deps.roleOf(userId, workbenchId);
    if (!role) throw new NotFound();
    if (role === "viewer") throw new Forbidden();
    if (title !== undefined && title.length > 200) throw new ValidationFailed("title must be at most 200 characters");
    const s: StoredSession = {
      id: randomUUID(),
      workbench_id: workbenchId,
      owner_id: userId,
      title: title?.trim() || "New chat",
      created_at: new Date().toISOString(),
      active_run_id: null,
      last_input_tokens: 0,
      deleted: false,
    };
    this.sessions.set(s.id, s);
    this.transcripts.set(s.id, []);
    return this.toSession(s);
  }

  getSession(userId: string, sessionId: string): Session {
    return this.toSession(this.ownSession(userId, sessionId));
  }

  transcript(userId: string, sessionId: string): { items: TranscriptEntry[]; next_cursor: null } {
    this.ownSession(userId, sessionId);
    return { items: [...this.transcripts.get(sessionId)!], next_cursor: null };
  }

  /** Sessions are private: anyone but the creator (still a member) gets not_found. */
  private ownSession(userId: string, sessionId: string): StoredSession {
    const s = this.sessions.get(sessionId);
    if (!s || s.deleted || s.owner_id !== userId || !this.deps.roleOf(userId, s.workbench_id)) throw new NotFound();
    return s;
  }

  /** renameSession (ticket 37): creator only. */
  renameSession(userId: string, sessionId: string, title: string): Session {
    const s = this.ownSession(userId, sessionId);
    const trimmed = title.trim();
    if (!trimmed || trimmed.length > 200) throw new ValidationFailed("title must be 1..200 characters");
    s.title = trimmed;
    return this.toSession(s);
  }

  /** deleteSession (ticket 37): soft delete. Transcript and runs stay for lineage; refused while a run is active. */
  deleteSession(userId: string, sessionId: string): void {
    const s = this.ownSession(userId, sessionId);
    if (s.active_run_id) throw new Conflict("run_active", "cancel the active run before deleting this chat");
    s.deleted = true;
  }

  // ---------------------------------------------------------------- runs
  sendMessage(userId: string, sessionId: string, text: string): AgentRun {
    const s = this.ownSession(userId, sessionId);
    if (this.deps.roleOf(userId, s.workbench_id) === "viewer") throw new Forbidden();
    if (!text.trim() || text.length > 100_000) throw new ValidationFailed("text must be 1..100000 characters");
    if (s.active_run_id) throw new Conflict("run_active", "a run is already active in this session; wait for it or cancel it");
    const history = this.transcripts.get(s.id)!.reduce((n, e) => n + estimateTokens(JSON.stringify(e.message ?? {})), 0);
    const inputTokens = history + estimateTokens(text);
    if (inputTokens > CONTEXT_WINDOW) {
      throw new Conflict("context_exceeded", `this message needs about ${inputTokens} tokens; the context window is ${CONTEXT_WINDOW}`);
    }

    const run: StoredRun = {
      id: randomUUID(),
      session_id: s.id,
      status: "running",
      failure_code: null,
      cancel_requested: false,
      created_at: new Date().toISOString(),
      ended_at: null,
      events: [],
      expiredBefore: 0,
      timers: [],
      partialText: "",
      toolCall: { id: `call_${randomUUID().slice(0, 8)}`, started: false, finished: false },
    };
    this.runs.set(run.id, run);
    s.active_run_id = run.id;
    s.last_input_tokens = inputTokens;
    if (s.title === "New chat") s.title = text.trim().replace(/\s+/g, " ").slice(0, 60);
    const turn = this.nextTurn(s.id);
    this.append(s.id, run.id, turn, "user", "committed", { role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    this.schedule(run, s, turn, text);
    return this.toRun(run);
  }

  cancel(userId: string, runId: string): AgentRun {
    const run = this.ownRun(userId, runId);
    if (run.status === "succeeded" || run.status === "failed") throw new Conflict("run_terminal", "the run has already finished");
    if (run.status === "cancelled") return this.toRun(run); // idempotent
    run.cancel_requested = true;
    run.timers.forEach(clearTimeout);
    const s = this.sessions.get(run.session_id)!;
    const turn = this.nextTurn(s.id) - 1;
    // Repair the interrupted turn: keep what was streamed, mark the open tool call as interrupted (ADR-013).
    if (run.partialText || run.toolCall.started) {
      const content: unknown[] = [];
      if (run.partialText) content.push({ type: "text", text: run.partialText });
      if (run.toolCall.started) content.push({ type: "toolCall", id: run.toolCall.id, name: "list_files", arguments: { path: "/" } });
      this.append(s.id, run.id, turn, "assistant", "repaired", { role: "assistant", content, stopReason: "aborted", timestamp: Date.now() });
      if (run.toolCall.started && !run.toolCall.finished) {
        this.append(s.id, run.id, turn, "tool_result", "repaired", {
          role: "toolResult",
          toolCallId: run.toolCall.id,
          toolName: "list_files",
          content: [{ type: "text", text: "Tool call interrupted: the run was cancelled." }],
          isError: true,
          timestamp: Date.now(),
        });
      }
    }
    this.append(s.id, run.id, turn, "platform_interruption", "committed", {
      role: "platform",
      reason: "cancelled",
      text: "You cancelled this run. Anything saved before cancelling is kept.",
      timestamp: Date.now(),
    });
    this.finish(run, s, "cancelled", { type: "run_cancelled", run_id: run.id, data: {} });
    return this.toRun(run);
  }

  getRun(userId: string, runId: string): AgentRun & { last_event_cursor: string | null; usage: Record<string, unknown> } {
    const run = this.ownRun(userId, runId);
    return {
      ...this.toRun(run),
      last_event_cursor: run.events.length ? String(run.events.length) : null,
      usage: { input_tokens: this.sessions.get(run.session_id)!.last_input_tokens },
    };
  }

  /**
   * Opens a stream: replays events after `cursor`, then follows live ones. Returns a function that detaches
   * the subscriber (a disconnect, which never cancels the run).
   */
  subscribe(userId: string, runId: string, cursor: string | undefined, sub: StreamSubscriber): () => void {
    const run = this.ownRun(userId, runId);
    let from = 0;
    if (cursor !== undefined && cursor !== "") {
      const n = Number(cursor);
      if (!Number.isInteger(n) || n < 0 || n > run.events.length || n < run.expiredBefore) {
        sub.send(0, { type: "cursor_expired", run_id: run.id, data: {} });
        sub.close();
        return () => undefined;
      }
      from = n;
    } else if (run.expiredBefore > 0) {
      // Replaying from the start after expiry isn't possible either: the client must use the persisted state.
      from = run.expiredBefore;
    }
    run.events.slice(from).forEach((e, i) => sub.send(from + i + 1, e));
    if (run.status !== "running") {
      sub.close();
      return () => undefined;
    }
    const set = this.subscribers.get(run.id) ?? new Set();
    set.add(sub);
    this.subscribers.set(run.id, set);
    return () => set.delete(sub);
  }

  private ownRun(userId: string, runId: string): StoredRun {
    const run = this.runs.get(runId);
    if (!run) throw new NotFound();
    this.ownSession(userId, run.session_id);
    return run;
  }

  // ---------------------------------------------------------------- the script
  private schedule(run: StoredRun, s: StoredSession, turn: number, text: string) {
    const steps: (() => void)[] = [];
    const intro = "I'll check what's in this workbench first.";
    const outro = text.includes("context")
      ? "Context usage is shown above the conversation."
      : "The workbench has data, figures, notes and reports folders. The sample data shows viscosity falling as temperature rises, and flow time tracks viscosity. Ask me to look at a specific file for details.";

    steps.push(() => this.emit(run, { type: "run_started", run_id: run.id, data: { turn_index: turn } }));
    for (const chunk of chunks(intro)) steps.push(() => this.delta(run, chunk));
    steps.push(() => {
      run.toolCall.started = true;
      this.emit(run, { type: "tool_call_started", run_id: run.id, data: { tool_call_id: run.toolCall.id, tool_id: "list_files", arguments: { path: "/" } } });
    });
    if (text.includes("/drop") || text.includes("/expire")) {
      const expire = text.includes("/expire");
      steps.push(() => this.dropStreams(run, expire));
    }
    steps.push(() => {
      run.toolCall.finished = true;
      this.emit(run, {
        type: "tool_call_finished",
        run_id: run.id,
        data: { tool_call_id: run.toolCall.id, tool_id: "list_files", status: "succeeded", summary: "4 folders: data, figures, notes, reports" },
      });
    });
    let toolTurnText = "";
    steps.push(() => {
      toolTurnText = run.partialText;
      run.partialText = "";
    });
    for (const chunk of chunks(outro)) steps.push(() => this.delta(run, chunk));
    steps.push(() => {
      const finalText = run.partialText;
      this.append(s.id, run.id, turn, "assistant", "committed", {
        role: "assistant",
        content: [{ type: "text", text: toolTurnText || intro }, { type: "toolCall", id: run.toolCall.id, name: "list_files", arguments: { path: "/" } }],
        stopReason: "toolUse",
        timestamp: Date.now(),
      });
      this.append(s.id, run.id, turn, "tool_result", "committed", {
        role: "toolResult",
        toolCallId: run.toolCall.id,
        toolName: "list_files",
        content: [{ type: "text", text: "4 folders: data, figures, notes, reports" }],
        isError: false,
        timestamp: Date.now(),
      });
      this.append(s.id, run.id, turn, "assistant", "committed", { role: "assistant", content: [{ type: "text", text: finalText }], stopReason: "stop", timestamp: Date.now() });
      this.finish(run, s, "succeeded", { type: "run_finished", run_id: run.id, data: { usage: { input_tokens: s.last_input_tokens, output_tokens: estimateTokens(intro + finalText) } } });
    });
    steps.forEach((step, i) => run.timers.push(setTimeout(step, (i + 1) * this.deps.stepMs)));
  }

  private delta(run: StoredRun, text: string) {
    run.partialText += text;
    this.emit(run, { type: "text_delta", run_id: run.id, data: { text } });
  }

  private emit(run: StoredRun, event: RunEvent) {
    run.events.push(event);
    const cursor = run.events.length;
    for (const sub of this.subscribers.get(run.id) ?? []) sub.send(cursor, event);
  }

  private dropStreams(run: StoredRun, expire: boolean) {
    if (expire) run.expiredBefore = run.events.length + 1;
    const subs = this.subscribers.get(run.id);
    if (!subs) return;
    for (const sub of subs) sub.close();
    subs.clear();
  }

  private finish(run: StoredRun, s: StoredSession, status: RunStatus, event: RunEvent) {
    run.status = status;
    run.ended_at = new Date().toISOString();
    s.active_run_id = null;
    this.emit(run, event);
    for (const sub of this.subscribers.get(run.id) ?? []) sub.close();
    this.subscribers.delete(run.id);
  }

  // ---------------------------------------------------------------- transcript
  private nextTurn(sessionId: string): number {
    const entries = this.transcripts.get(sessionId)!;
    return entries.filter((e) => e.entry_kind === "user").length;
  }

  private append(sessionId: string, runId: string, turn: number, kind: NonNullable<TranscriptEntry["entry_kind"]>, status: NonNullable<TranscriptEntry["status"]>, message: Record<string, unknown>) {
    const entries = this.transcripts.get(sessionId)!;
    entries.push({ seq: entries.length + 1, run_id: runId, turn_index: turn, entry_kind: kind, status, message });
  }

  /** Seeds a finished conversation with every entry kind, for reopening a past session (PR-3.5a). */
  seedPastSession(userId: string, workbenchId: string): string {
    const s = this.createSession(userId, workbenchId, "Viscosity trend check");
    s.created_at = new Date(Date.now() - 86_400_000).toISOString();
    const stored = this.sessions.get(s.id!)!;
    stored.created_at = s.created_at;
    stored.last_input_tokens = 412;
    const runId = randomUUID();
    const callId = "call_seed01";
    this.append(s.id!, runId, 0, "user", "committed", { role: "user", content: [{ type: "text", text: "Does viscosity drop with temperature in sample.csv?" }] });
    this.append(s.id!, runId, 0, "assistant", "committed", {
      role: "assistant",
      content: [{ type: "text", text: "Let me read the file." }, { type: "toolCall", id: callId, name: "read_file", arguments: { path: "/data/sample.csv" } }],
      stopReason: "toolUse",
    });
    this.append(s.id!, runId, 0, "tool_result", "committed", {
      role: "toolResult",
      toolCallId: callId,
      toolName: "read_file",
      content: [{ type: "text", text: "5 rows: 90 °C → 0.42 Pa·s … 110 °C → 0.26 Pa·s" }],
      isError: false,
    });
    this.append(s.id!, runId, 0, "assistant", "committed", {
      role: "assistant",
      content: [{ type: "text", text: "Yes. Viscosity falls from 0.42 to 0.26 Pa·s between 90 and 110 °C." }],
      stopReason: "stop",
    });
    const run2 = randomUUID();
    this.append(s.id!, run2, 1, "user", "committed", { role: "user", content: [{ type: "text", text: "Fit an Arrhenius model to it." }] });
    this.append(s.id!, run2, 1, "assistant", "repaired", { role: "assistant", content: [{ type: "text", text: "Fitting the model now" }], stopReason: "aborted" });
    this.append(s.id!, run2, 1, "platform_interruption", "committed", {
      role: "platform",
      reason: "worker_lost",
      text: "This run stopped because the platform restarted. Anything saved before the interruption is kept.",
    });
    return s.id!;
  }

  // ---------------------------------------------------------------- mapping
  private toSession(s: StoredSession): Session {
    return {
      id: s.id,
      workbench_id: s.workbench_id,
      title: s.title,
      active_run_id: s.active_run_id,
      context: { last_input_tokens: s.last_input_tokens, context_window: CONTEXT_WINDOW },
      created_at: s.created_at,
    };
  }

  private toRun(r: StoredRun): AgentRun {
    return {
      id: r.id,
      session_id: r.session_id,
      status: r.status,
      failure_code: r.failure_code,
      cancel_requested: r.cancel_requested,
      created_at: r.created_at,
      ended_at: r.ended_at,
    };
  }
}

/** Splits text into word-sized deltas, like a model stream. */
function chunks(text: string): string[] {
  return text.match(/\S+\s*/g) ?? [text];
}
