/**
 * Recorded provider responses, replayed through pi-ai's real adapters with `createReplayFetch`.
 *
 * Provenance: these are **wire-format fixtures written from the providers' published streaming
 * and error formats**, not captures from live accounts (the ticket forbids network calls to
 * real providers, and no provider is approved yet). They exercise the real pi-ai adapter code
 * paths (SSE parsing, block assembly, usage and cost, error mapping). When a provider is
 * approved, a capture from that provider is added next to these (see pi-integration §9, S-1c).
 */
import type { Model } from "@earendil-works/pi-ai";
import { sseBody, type RecordedResponse } from "../../src/testing/index.ts";

export const anthropicModel: Model<"anthropic-messages"> = {
  id: "claude-sonnet-4-5",
  name: "Claude Sonnet 4.5",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 200_000,
  maxTokens: 64_000,
};

export const openaiModel: Model<"openai-completions"> = {
  id: "gpt-4.1",
  name: "GPT-4.1",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  contextWindow: 1_047_576,
  maxTokens: 32_768,
};

/** Anthropic Messages stream: thinking (signed), redacted thinking, text, and a tool call. */
export const anthropicToolUseStream: RecordedResponse = {
  status: 200,
  headers: { "request-id": "req_rec_0001" },
  body: sseBody([
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_rec_0001",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1234, cache_creation_input_tokens: 100, cache_read_input_tokens: 2048, output_tokens: 1 },
        },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "The user wants the CoWoS " } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "warpage summary — check files first. ✓ 測試" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQBCkYIBxgCKkBrecordedSignature+/==" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "EmwKAhgBEgy3recordedRedactedPayload==" } }],
    ["content_block_stop", { type: "content_block_stop", index: 1 }],
    ["content_block_start", { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "I'll list the files " } }],
    ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "in `results/` first.\n\"quoted\" \\ backslash 🙂" } }],
    ["content_block_stop", { type: "content_block_stop", index: 2 }],
    [
      "content_block_start",
      { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "toolu_rec_0001", name: "list_files", input: {} } },
    ],
    ["content_block_delta", { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"path": "res' } }],
    ["content_block_delta", { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: 'ults/", "limit": 50, "recursive": true}' } }],
    ["content_block_stop", { type: "content_block_stop", index: 3 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 187 } }],
    ["message_stop", { type: "message_stop" }],
  ]),
};

/** Anthropic Messages stream: a plain text answer. */
export const anthropicTextStream: RecordedResponse = {
  status: 200,
  body: sseBody([
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_rec_0002",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1500, cache_creation_input_tokens: 0, cache_read_input_tokens: 3000, output_tokens: 1 },
        },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "There are 3 result files." } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } }],
    ["message_stop", { type: "message_stop" }],
  ]),
};

/** OpenAI Chat Completions stream: text and a tool call, with usage in the final chunk. */
export const openaiToolCallStream: RecordedResponse = {
  status: 200,
  body: sseBody([
    [null, { id: "chatcmpl-rec1", object: "chat.completion.chunk", created: 1763100000, model: "gpt-4.1-2025-04-14", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }],
    [null, { id: "chatcmpl-rec1", object: "chat.completion.chunk", created: 1763100000, model: "gpt-4.1-2025-04-14", choices: [{ index: 0, delta: { content: "Checking the folder… " }, finish_reason: null }] }],
    [
      null,
      {
        id: "chatcmpl-rec1",
        object: "chat.completion.chunk",
        created: 1763100000,
        model: "gpt-4.1-2025-04-14",
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_rec_0001", type: "function", function: { name: "list_files", arguments: "" } }] }, finish_reason: null }],
      },
    ],
    [
      null,
      {
        id: "chatcmpl-rec1",
        object: "chat.completion.chunk",
        created: 1763100000,
        model: "gpt-4.1-2025-04-14",
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"results/","limit":50}' } }] }, finish_reason: null }],
      },
    ],
    [null, { id: "chatcmpl-rec1", object: "chat.completion.chunk", created: 1763100000, model: "gpt-4.1-2025-04-14", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }],
    [
      null,
      {
        id: "chatcmpl-rec1",
        object: "chat.completion.chunk",
        created: 1763100000,
        model: "gpt-4.1-2025-04-14",
        choices: [],
        usage: { prompt_tokens: 2100, completion_tokens: 42, total_tokens: 2142, prompt_tokens_details: { cached_tokens: 1024 } },
      },
    ],
    [null, "[DONE]"],
  ]),
};

/**
 * Provider context-overflow error responses (HTTP status and body) in each provider's
 * documented error envelope, with the message text pi-ai's overflow patterns name for it.
 */
export const anthropicOverflowError: RecordedResponse = {
  status: 400,
  headers: { "request-id": "req_rec_overflow" },
  body: JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "prompt is too long: 213456 tokens > 200000 maximum" },
  }),
};

export const anthropicRequestTooLarge: RecordedResponse = {
  status: 413,
  body: JSON.stringify({ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum allowed number of bytes." } }),
};

export const openaiOverflowError: RecordedResponse = {
  status: 400,
  body: JSON.stringify({
    error: {
      message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
      type: "invalid_request_error",
      param: "input",
      code: "context_length_exceeded",
    },
  }),
};

/** A non-overflow failure that must not be classified as overflow. */
export const anthropicRateLimitError: RecordedResponse = {
  status: 429,
  headers: { "retry-after": "1" },
  body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your per-minute rate limit" } }),
};
