/**
 * Spike S-1c (pi-integration §9, ADR-019): provider context-overflow errors are detected with
 * pi-ai's `isContextOverflow`.
 *
 * Covered here: the scripted overflow error through a full agent run, and provider-format error
 * responses replayed through pi-ai's real Anthropic and OpenAI adapters. No provider is
 * approved yet, so no live capture exists for any provider; see pi-integration §9 for the list
 * of providers that still need a recorded fixture once approved.
 */
import { describe, expect, it } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { isContextOverflow, normalizeContext, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as openaiStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { createRunAgent, isContextOverflowFailure } from "../src/index.ts";
import { createReplayFetch, createScriptedStreamFn, scriptedModel, type RecordedResponse } from "../src/testing/index.ts";
import {
  anthropicModel,
  anthropicOverflowError,
  anthropicRateLimitError,
  anthropicRequestTooLarge,
  openaiModel,
  openaiOverflowError,
} from "./fixtures/recorded.ts";
import { lastMessage } from "./helpers.ts";

const context = normalizeContext({ systemPrompt: "p", messages: [{ role: "user", content: "hi", timestamp: 1 }] });

async function replay(streamSimple: typeof anthropicStreamSimple, model: Model<Api>, recorded: RecordedResponse): Promise<AssistantMessage> {
  const fetch = createReplayFetch([recorded]);
  const message = await streamSimple(model as never, context, { apiKey: "test-key", fetch, maxRetries: 0 }).result();
  expect(fetch.requests).toHaveLength(1);
  return message;
}

describe("S-1c: context-overflow detection", () => {
  it("detects the scripted overflow error at the end of an agent run", async () => {
    const model = scriptedModel({ contextWindow: 200_000 });
    const agent = createRunAgent({
      model,
      systemPrompt: "p",
      tools: [],
      streamFn: createScriptedStreamFn([{ content: [], errorMessage: "prompt is too long: 213456 tokens > 200000 maximum" }]),
      attribution: "none",
      sessionId: "s",
    });
    await agent.prompt("a very long message");
    const final = lastMessage(agent.state.messages) as AssistantMessage;
    expect(final.stopReason).toBe("error");
    expect(isContextOverflow(final, model.contextWindow)).toBe(true);
    expect(isContextOverflowFailure(final, model.contextWindow)).toBe(true);
  });

  it.each([
    ["Anthropic 400 prompt is too long", anthropicStreamSimple, anthropicModel, anthropicOverflowError],
    ["Anthropic 413 request_too_large", anthropicStreamSimple, anthropicModel, anthropicRequestTooLarge],
    ["OpenAI 400 context window exceeded", openaiStreamSimple, openaiModel, openaiOverflowError],
  ] as const)("detects %s through the real pi-ai adapter", async (_name, streamSimple, model, recorded) => {
    const message = await replay(streamSimple as typeof anthropicStreamSimple, model, recorded);
    expect(message.stopReason).toBe("error");
    expect(isContextOverflowFailure(message, model.contextWindow)).toBe(true);
  });

  it("does not classify a rate-limit error as overflow", async () => {
    const message = await replay(anthropicStreamSimple, anthropicModel, anthropicRateLimitError);
    expect(message.stopReason).toBe("error");
    expect(isContextOverflowFailure(message, anthropicModel.contextWindow)).toBe(false);
  });

  it("ignores pi-ai's silent-overflow signal on a successful message", async () => {
    const model = scriptedModel({ contextWindow: 1_000 });
    const streamFn: StreamFn = createScriptedStreamFn([{ content: [{ type: "text", text: "ok" }], usage: { input: 5_000, output: 3 } }]);
    const message = await (await streamFn(model, context)).result();
    expect(message.stopReason).toBe("stop");
    // pi-ai reports silent overflow here; the platform does not fail a successful run.
    expect(isContextOverflow(message, model.contextWindow)).toBe(true);
    expect(isContextOverflowFailure(message, model.contextWindow)).toBe(false);
  });
});
