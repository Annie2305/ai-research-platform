/**
 * One agent run (pi-integration §3 `runAgentTurn`, §6.2 write points; ADR-008, ADR-013).
 *
 * The caller (the agent-worker) supplies the persisted transcript, the tools bound to the run and a sink. This module
 * builds the Pi `Agent`, continues the conversation from the transcript (whose last entry is the user message the API
 * stored when it created the run), and turns Pi's events into platform-level calls on the sink:
 *
 * - every `text_delta` → `sink.textDelta` (only the delta string is passed on: Pi's `message_update` partials share
 *   their content arrays with the final message, pi-integration §9.1 finding 8);
 * - `message_end` of an assistant message → `sink.message` (stored as `provisional`);
 * - `message_end` of a system message (Pi declares tool changes this way, §9.1 finding 1) → `sink.message`;
 * - `tool_execution_start` / `tool_execution_end` → `sink.toolStarted` / `sink.toolFinished`;
 * - `turn_end` → `sink.turnCommitted` with the turn's tool results (one transaction in the store).
 *
 * Sink calls are awaited before Pi continues (Pi awaits listeners in order), so persistence and events keep the
 * transcript order. Pi types never leave this package: messages cross the boundary as plain JSON objects.
 */
import type { AgentEvent, AgentMessage, AgentTool, BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ProviderAttribution } from "./attribution.ts";
import type { AgentModel } from "./model.ts";
import { isContextOverflowFailure } from "./overflow.ts";
import { createRunAgent } from "./run-agent.ts";

/** One pi-agent-core `AgentMessage` as plain JSON (what a transcript entry stores). */
export type TranscriptMessage = { role: string } & Record<string, unknown>;
/** Transcript entry kinds this module produces. `platform_interruption` entries come from repair (ticket 11). */
export type ProducedEntryKind = "system" | "user" | "assistant";

/** A platform tool, independent of Pi's `AgentTool` type (built by the tool registry). */
export interface PlatformTool {
  /** Library identity and effective input for platform lineage (presets have a separate exposed name). */
  toolId?: string;
  executionInput?: (args: Record<string, unknown>) => Record<string, unknown>;
  name: string;
  /** Tool version recorded on `tool_executions` (agent-tools.md). */
  version: string;
  label: string;
  description: string;
  /** JSON Schema of the input (agent-tools.md); unknown properties should be rejected by the schema itself. */
  parameters: Record<string, unknown>;
  /** Recovery policy when intent is durable but the outcome is unknown (pi-integration §5). */
  replay: "safe" | "never";
  /**
   * The tool validates its own arguments inside `execute` (script tools, ticket 36). The model is still declared
   * `parameters`, but the agent loop doesn't validate or coerce the arguments first, so a malformed call reaches the
   * tool's access check and audit, and the tool sees exactly what the model sent.
   */
  validatesArguments?: boolean;
  /** Runs the tool. Must honour `signal`. Throwing or returning `isError: true` gives the model an error result. */
  execute(args: Record<string, unknown>, context: { toolCallId: string; signal: AbortSignal | undefined }): Promise<PlatformToolResult>;
}

export interface PlatformToolResult {
  /** Bounded text returned to the model. */
  text: string;
  /** Structured details kept in the transcript and for the UI; not sent to the model. */
  details?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolStarted {
  toolCallId: string;
  toolName: string;
  args: unknown;
  /** Zero-based turn within this run. */
  turn: number;
}

export interface ToolFinished {
  toolCallId: string;
  toolName: string;
  status: "succeeded" | "failed" | "blocked";
  /** The text the model saw, for the UI summary. */
  summary: string;
  details: unknown;
  durationMs: number | undefined;
  turn: number;
}

export interface RunSink {
  textDelta(text: string, turn: number): void | Promise<void>;
  message(entry: { kind: ProducedEntryKind; message: TranscriptMessage; turn: number }): Promise<void>;
  toolStarted(event: ToolStarted): Promise<void>;
  toolFinished(event: ToolFinished): Promise<void>;
  turnCommitted(event: { turn: number; toolResults: TranscriptMessage[] }): Promise<void>;
}

/** Decision of the central authorisation hook (security-boundaries I-2). `undefined` allows the call. */
export type ToolCallGate = (call: { toolName: string; args: unknown; toolCallId: string }) => Promise<{ reason: string } | undefined>;

export interface RunUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  /** Prompt tokens (input + cache read + cache write) of the run's last successful assistant message (PR-3.7). */
  lastInputTokens: number;
}

export interface RunOutcome {
  status: "succeeded" | "failed" | "cancelled";
  /** `identity_mismatch` is set by the platform runner (run-start authorisation), never by a turn. */
  failureCode?: "provider_error" | "context_exceeded" | "config_invalid" | "identity_mismatch" | "internal";
  errorMessage?: string;
  usage: RunUsage;
}

export interface RunAgentTurnInput {
  sessionId: string;
  model: AgentModel;
  /** The run's leading system prompt. Rebuilt from the run's configuration at every run; never read back from the transcript. */
  systemPrompt: string;
  tools: PlatformTool[];
  /** The persisted session transcript (after repair), ending with this run's user message. Must not start with a system message. */
  transcript: TranscriptMessage[];
  attribution: ProviderAttribution;
  sink: RunSink;
  /** Central authorisation hook, called before every tool execution. */
  gate?: ToolCallGate;
  /** Aborting this signal aborts the run (cancellation, ticket 11). */
  signal?: AbortSignal;
  /** From the snapshot parameters; ignored by models without reasoning. Default `off`. */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

/**
 * For a tool that validates its own arguments: an empty schema the agent loop validates against (it accepts any
 * arguments, unchanged), whose JSON form is the real schema. Pi declares tools to the model through their JSON form
 * (`toToolDeclaration`), so the model and the transcript see `schema`.
 */
function declaredOnly(schema: Record<string, unknown>): Record<string, unknown> {
  const accepting: Record<string, unknown> = {};
  Object.defineProperty(accepting, "toJSON", { value: () => schema, enumerable: false });
  return accepting;
}

function toAgentTool(tool: PlatformTool): AgentTool<any> {
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: (tool.validatesArguments ? declaredOnly(tool.parameters) : tool.parameters) as AgentTool<any>["parameters"],
    replay: tool.replay,
    execute: async (toolCallId, params, signal) => {
      const result = await tool.execute(params as Record<string, unknown>, { toolCallId, signal });
      return {
        content: [{ type: "text", text: result.text }],
        details: result.details ?? {},
        ...(result.isError ? { isError: true } : {}),
      } as Awaited<ReturnType<AgentTool<any>["execute"]>>;
    },
  };
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "")).join("") : "";

function emptyUsage(): RunUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, lastInputTokens: 0 };
}

/** Runs one agent run to a terminal state. Never throws for run failures; they come back as the outcome. */
export async function runAgentTurn(input: RunAgentTurnInput): Promise<RunOutcome> {
  if (input.transcript[0]?.role === "system") {
    // A stored leading system message would win over this run's prompt (pi-integration §9.1 finding 1).
    throw new Error("runAgentTurn: the transcript must not start with a system message");
  }
  const last = input.transcript[input.transcript.length - 1];
  if (!last || last.role !== "user") throw new Error("runAgentTurn: the transcript must end with this run's user message");

  const blocked = new Set<string>();
  const toolNames = new Set(input.tools.map((t) => t.name));
  const agent = createRunAgent({
    model: input.model.model,
    ...(input.thinkingLevel && input.model.model.reasoning ? { thinkingLevel: input.thinkingLevel } : {}),
    systemPrompt: input.systemPrompt,
    tools: input.tools.map(toAgentTool),
    messages: input.transcript as unknown as AgentMessage[],
    convertToLlm: (messages) => messages.flatMap((message) => {
      if ((message as { role?: string }).role !== "custom") return [message as Message];
      const custom = message as unknown as { customType?: string; content?: unknown; timestamp?: number };
      if (custom.customType !== "platform_interruption") return [message as Message];
      const content = typeof custom.content === "string" ? custom.content : textOf(custom.content);
      return [{ role: "user" as const, content: [{ type: "text" as const, text: content }], timestamp: custom.timestamp ?? Date.now() }];
    }),
    streamFn: input.model.streamFn,
    attribution: input.attribution,
    sessionId: input.sessionId,
    beforeToolCall: async ({ toolCall, args }): Promise<BeforeToolCallResult | undefined> => {
      let denial: { reason: string } | undefined;
      if (!toolNames.has(toolCall.name)) denial = { reason: `Tool "${toolCall.name}" is not available in this run.` };
      else if (input.gate) denial = await input.gate({ toolName: toolCall.name, args, toolCallId: toolCall.id });
      if (!denial) return undefined;
      blocked.add(toolCall.id);
      return { block: true, reason: denial.reason };
    },
  });

  const usage = emptyUsage();
  let finalAssistant: AssistantMessage | undefined;
  let sinkError: unknown;
  let turn = -1;

  const handle = async (event: AgentEvent): Promise<void> => {
    switch (event.type) {
      case "turn_start":
        turn++;
        return;
      case "message_update": {
        const e = event.assistantMessageEvent;
        if (e.type === "text_delta" && e.delta) await input.sink.textDelta(e.delta, Math.max(turn, 0));
        return;
      }
      case "message_end": {
        const message = event.message as Message;
        if (message.role === "assistant") {
          finalAssistant = message;
          usage.input += message.usage.input;
          usage.output += message.usage.output;
          usage.cacheRead += message.usage.cacheRead;
          usage.cacheWrite += message.usage.cacheWrite;
          usage.totalTokens += message.usage.totalTokens;
          usage.cost += message.usage.cost.total;
          // Context usage (PR-3.7, ADR-019 admission) is the prompt size the provider measured, cached parts included.
          // Errored and aborted messages report 0, which would hide a full context, so they never overwrite it.
          if (message.stopReason !== "error" && message.stopReason !== "aborted") {
            usage.lastInputTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
          }
          await input.sink.message({ kind: "assistant", message: structuredClone(message) as unknown as TranscriptMessage, turn: Math.max(turn, 0) });
        } else if (message.role === "system" || message.role === "user") {
          await input.sink.message({ kind: message.role, message: structuredClone(message) as unknown as TranscriptMessage, turn: Math.max(turn, 0) });
        }
        // Tool results are stored at turn_end, together with the turn commit (pi-integration §6.2).
        return;
      }
      case "tool_execution_start":
        await input.sink.toolStarted({ toolCallId: event.toolCallId, toolName: event.toolName, args: structuredClone(event.args), turn: Math.max(turn, 0) });
        return;
      case "tool_execution_end": {
        const result = event.result as { content?: unknown; details?: unknown } | undefined;
        await input.sink.toolFinished({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          // A tool outside this run's set never reaches beforeToolCall (Pi answers "not found" first); it was
          // still refused before execution, so it is recorded as blocked like a gate denial.
          status: blocked.has(event.toolCallId) || !toolNames.has(event.toolName) ? "blocked" : event.isError ? "failed" : "succeeded",
          summary: textOf(result?.content),
          details: result?.details === undefined ? null : structuredClone(result.details),
          durationMs: event.durationMs,
          turn: Math.max(turn, 0),
        });
        return;
      }
      case "turn_end":
        // Provider errors (including context overflow) must stay provisional so the worker can repair them before
        // the run becomes terminal. A committed failed assistant turn would be provider-valid but would hide the
        // interrupted-turn marker from the next request.
        if (finalAssistant?.stopReason === "error") return;
        await input.sink.turnCommitted({
          turn: Math.max(turn, 0),
          toolResults: event.toolResults.map((r) => structuredClone(r) as unknown as TranscriptMessage),
        });
        return;
      default:
        return;
    }
  };

  agent.subscribe(async (event) => {
    if (sinkError !== undefined) return;
    try {
      await handle(event);
    } catch (error) {
      // Persistence or publishing failed: stop the run rather than continue with an incomplete transcript.
      sinkError = error;
      agent.abort();
    }
  });

  const onAbort = () => agent.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (input.signal?.aborted) {
      return { status: "cancelled", usage };
    }
    await agent.continue();
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
  }

  if (sinkError !== undefined) {
    return { status: "failed", failureCode: "internal", errorMessage: sinkError instanceof Error ? sinkError.message : String(sinkError), usage };
  }
  if (!finalAssistant) return { status: "failed", failureCode: "internal", errorMessage: "the run produced no assistant message", usage };
  if (finalAssistant.stopReason === "aborted") return { status: "cancelled", usage };
  if (finalAssistant.stopReason === "error") {
    const overflow = isContextOverflowFailure(finalAssistant, input.model.model.contextWindow);
    return {
      status: "failed",
      failureCode: overflow ? "context_exceeded" : "provider_error",
      errorMessage: finalAssistant.errorMessage ?? "provider error",
      usage,
    };
  }
  return { status: "succeeded", usage };
}
