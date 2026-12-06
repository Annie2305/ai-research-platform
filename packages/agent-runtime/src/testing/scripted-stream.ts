/**
 * Scripted LLM provider for tests (pi-integration §8, R-25).
 *
 * A `StreamFn` built on pi-ai's `createAssistantMessageEventStream()`. It replays scripted
 * responses with the real `AssistantMessageEvent` vocabulary, honours the request's abort
 * signal the way pi-ai provider adapters do (the response ends with `stopReason: "aborted"`),
 * and never throws (the `StreamFn` contract). No mocking framework is involved (ADR-006).
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";

export type ScriptedBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature?: string; redacted?: boolean }
  /** `argumentsError`: the provider couldn't parse the call's arguments (pi-ai's flag on a tool call). */
  | { type: "toolCall"; id: string; name: string; arguments: JsonObject; argumentsError?: string };

export interface ScriptedResponse {
  /** Content blocks, streamed in order. */
  content: ScriptedBlock[];
  /** Successful stop reason. Default: `toolUse` when the response has a tool call, else `stop`. */
  stopReason?: "stop" | "length" | "toolUse";
  /** When set, the response ends with `stopReason: "error"` and this provider error text. */
  errorMessage?: string;
  usage?: Partial<Omit<Usage, "cost">> & { cost?: Partial<Usage["cost"]> };
  responseId?: string;
}

/** What the scripted provider was asked for. */
export interface ScriptedRequest {
  model: Model<Api>;
  context: TranscriptContext;
  options: SimpleStreamOptions | undefined;
  /** Zero-based index of this request for this stream function. */
  callIndex: number;
}

export type Script = ScriptedResponse[] | ((request: ScriptedRequest) => ScriptedResponse);

export interface ScriptedStreamOptions {
  /** Milliseconds to wait before each streamed event. A function lets tests jitter timing. Default 0. */
  delayMs?: number | (() => number);
  /** Characters per `text_delta` / `thinking_delta`. Default 8. */
  chunkSize?: number;
}

export interface ScriptedStreamFn extends StreamFn {
  /** Every request received, in order. */
  readonly requests: ScriptedRequest[];
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A pi-ai `Model` for the scripted provider. */
export function scriptedModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "scripted-model",
    name: "Scripted model",
    api: "scripted",
    provider: "scripted",
    baseUrl: "",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
    ...overrides,
  };
}

function buildUsage(partial: ScriptedResponse["usage"]): Usage {
  const usage: Usage = {
    ...ZERO_USAGE,
    ...partial,
    cost: { ...ZERO_USAGE.cost, ...partial?.cost },
  };
  if (partial?.totalTokens === undefined) {
    usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  }
  return usage;
}

function chunks(text: string, size: number): string[] {
  const out: string[] = [];
  const chars = Array.from(text); // never split a surrogate pair
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Create a scripted `StreamFn`. An array script is consumed one response per request; a
 * function script computes each response from the request (so concurrent runs can be checked
 * for cross-talk). A request past the end of an array script ends with `stopReason: "error"`.
 */
export function createScriptedStreamFn(script: Script, streamOptions: ScriptedStreamOptions = {}): ScriptedStreamFn {
  const requests: ScriptedRequest[] = [];
  const chunkSize = streamOptions.chunkSize ?? 8;
  const delay = () => {
    const d = streamOptions.delayMs;
    return typeof d === "function" ? d() : (d ?? 0);
  };

  const streamFn = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
    const request: ScriptedRequest = { model, context, options, callIndex: requests.length };
    requests.push(request);
    const stream = createAssistantMessageEventStream();
    void play(stream, request).catch((error: unknown) => {
      // The StreamFn contract forbids throwing; encode unexpected failures in the stream.
      stream.push({ type: "error", reason: "error", error: failure(model, error instanceof Error ? error.message : String(error)) });
    });
    return stream;
  };

  function failure(model: Model<Api>, errorMessage: string): AssistantMessage {
    return {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: buildUsage(undefined),
      stopReason: "error",
      errorMessage,
      timestamp: Date.now(),
    };
  }

  async function play(stream: AssistantMessageEventStream, request: ScriptedRequest): Promise<void> {
    const { model, options } = request;
    const signal = options?.signal;
    let response: ScriptedResponse | undefined;
    if (typeof script === "function") response = script(request);
    else response = script[request.callIndex];

    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: buildUsage(response?.usage),
      stopReason: "pending",
      timestamp: Date.now(),
    };
    if (response?.responseId !== undefined) output.responseId = response.responseId;

    /** Ends the stream as aborted if the signal fired. Returns true when it did. */
    const abortedNow = (): boolean => {
      if (!signal?.aborted) return false;
      output.stopReason = "aborted";
      output.errorMessage = "Request was aborted";
      stream.push({ type: "error", reason: "aborted", error: output });
      return true;
    };
    const step = async (): Promise<boolean> => {
      await wait(delay(), signal);
      return abortedNow();
    };

    if (abortedNow()) return;
    if (!response) {
      output.stopReason = "error";
      output.errorMessage = `Scripted stream exhausted after ${request.callIndex} responses`;
      stream.push({ type: "error", reason: "error", error: output });
      return;
    }

    if (await step()) return;
    stream.push({ type: "start", partial: output });

    for (const block of response.content) {
      const contentIndex = output.content.length;
      if (block.type === "text") {
        output.content.push({ type: "text", text: "" });
        if (await step()) return;
        stream.push({ type: "text_start", contentIndex, partial: output });
        for (const delta of chunks(block.text, chunkSize)) {
          if (await step()) return;
          const current = output.content[contentIndex] as { text: string };
          current.text += delta;
          stream.push({ type: "text_delta", contentIndex, delta, partial: output });
        }
        if (await step()) return;
        stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
      } else if (block.type === "thinking") {
        output.content.push({
          type: "thinking",
          thinking: block.redacted ? block.thinking : "",
          ...(block.signature !== undefined ? { thinkingSignature: block.signature } : {}),
          ...(block.redacted ? { redacted: true } : {}),
        });
        if (await step()) return;
        stream.push({ type: "thinking_start", contentIndex, partial: output });
        if (!block.redacted) {
          for (const delta of chunks(block.thinking, chunkSize)) {
            if (await step()) return;
            const current = output.content[contentIndex] as { thinking: string };
            current.thinking += delta;
            stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
          }
        }
        if (await step()) return;
        stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
      } else {
        const toolCall: { type: "toolCall"; id: string; name: string; arguments: JsonObject; argumentsError?: string } = { type: "toolCall" as const, id: block.id, name: block.name, arguments: {} as JsonObject };
        output.content.push(toolCall);
        if (await step()) return;
        stream.push({ type: "toolcall_start", contentIndex, partial: output });
        if (await step()) return;
        stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(block.arguments), partial: output });
        toolCall.arguments = structuredClone(block.arguments);
        if (block.argumentsError !== undefined) toolCall.argumentsError = block.argumentsError;
        if (await step()) return;
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
      }
    }

    if (await step()) return;
    if (response.errorMessage !== undefined) {
      output.stopReason = "error";
      output.errorMessage = response.errorMessage;
      stream.push({ type: "error", reason: "error", error: output });
      return;
    }
    const hasToolCall = response.content.some((b) => b.type === "toolCall");
    const reason = response.stopReason ?? (hasToolCall ? "toolUse" : "stop");
    output.stopReason = reason;
    stream.push({ type: "done", reason, message: output });
  }

  return Object.assign(streamFn, { requests });
}
