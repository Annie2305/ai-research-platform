/**
 * Spike S-1b (pi-integration §9, ADR-013): `AgentMessage` values (thinking blocks, images,
 * usage, tool calls and results, error and aborted turns, system messages) survive a JSON
 * round trip unchanged, so they can be stored as JSONB transcript entries.
 *
 * "Unchanged" means: deep-equal after the round trip, a second round trip is byte-identical
 * (fixed point), and a new Agent built from the round-tripped transcript sends the provider
 * exactly the same request as one built from the original. The only difference JSON makes is
 * that properties whose value is `undefined` disappear; the test pins down which ones occur.
 */
import { describe, expect, it } from "vitest";
import type { AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { normalizeContext, type ImageContent } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as openaiStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { createRunAgent } from "../src/index.ts";
import { createReplayFetch, createScriptedStreamFn, scriptedModel } from "../src/testing/index.ts";
import { anthropicModel, anthropicTextStream, anthropicToolUseStream, openaiModel, openaiToolCallStream } from "./fixtures/recorded.ts";
import { jsonRoundTrip, seededRandom, undefinedPaths } from "./helpers.ts";

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image: ImageContent = { type: "image", data: PNG_1PX, mimeType: "image/png" };

function listFilesTool(): AgentTool<any> {
  return {
    name: "list_files",
    label: "List files",
    description: "List files in a folder.",
    parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" }, recursive: { type: "boolean" } }, required: ["path"] },
    execute: async (_id, params: { path: string }) => ({
      content: [{ type: "text", text: `3 files in ${params.path}` }, image],
      details: { files: ["a.csv", "b.png", "c.md"], truncated: false, sizeBytes: 12_345, ratio: 0.125, nothing: null },
    }),
  };
}

/**
 * The only undefined-valued key Pi is known to emit: `usage` on a tool-result message. JSON drops it, which is
 * harmless because the field is optional there. The same key on any other role would be a loss.
 */
const KNOWN_UNDEFINED = /^\$\[(\d+)\]\.usage$/;

function expectLosslessRoundTrip(messages: AgentMessage[]): void {
  const once = jsonRoundTrip(messages);
  expect(once).toEqual(messages);
  expect(JSON.stringify(jsonRoundTrip(once))).toBe(JSON.stringify(once));
  for (const path of undefinedPaths(messages)) {
    const match = KNOWN_UNDEFINED.exec(path);
    expect(match, path).not.toBeNull();
    expect(messages[Number(match![1])]!.role, path).toBe("toolResult");
  }
}

/** The provider request produced when a new Agent resumes from `messages`. */
async function resumeRequest(messages: AgentMessage[]): Promise<unknown> {
  const stream = createScriptedStreamFn([{ content: [{ type: "text", text: "resumed" }] }]);
  const agent = createRunAgent({
    model: scriptedModel(),
    systemPrompt: "ignored: the transcript already starts with a system message",
    tools: [listFilesTool()],
    messages,
    streamFn: stream,
    attribution: "none",
    sessionId: "s",
  });
  await agent.prompt({ role: "user", content: "next question", timestamp: 42 });
  return stream.requests[0]!.context.messages;
}

async function expectResumeEquivalent(messages: AgentMessage[]): Promise<void> {
  expect(await resumeRequest(jsonRoundTrip(messages))).toEqual(await resumeRequest(messages));
}

async function scriptedTranscript(): Promise<AgentMessage[]> {
  const agent = createRunAgent({
    model: scriptedModel(),
    systemPrompt: "You are the platform agent. Ünïcødé ✓ 測試 🙂",
    thinkingLevel: "medium",
    tools: [listFilesTool()],
    streamFn: createScriptedStreamFn([
      {
        content: [
          { type: "thinking", thinking: "Check the folder first.", signature: "sig+/==" },
          { type: "thinking", thinking: "opaque", signature: "redacted-payload==", redacted: true },
          { type: "text", text: 'Listing "results/" \\ now 🙂' },
          { type: "toolCall", id: "call-1", name: "list_files", arguments: { path: "results/", limit: 50, recursive: true } },
        ],
        usage: { input: 1234, output: 187, cacheRead: 2048, cacheWrite: 100, reasoning: 64, cost: { input: 0.0037, output: 0.0028, total: 0.0065 } },
        responseId: "resp-1",
      },
      { content: [{ type: "text", text: "There are 3 files." }], usage: { input: 1500, output: 9 } },
      { content: [{ type: "text", text: "partial" }], errorMessage: "prompt is too long: 213456 tokens > 200000 maximum" },
    ]),
    attribution: "none",
    sessionId: "s",
  });
  await agent.prompt("Summarise the results, see the attached plot.", [image]);
  await agent.prompt("And again?");
  return agent.state.messages;
}

async function abortedTranscript(): Promise<AgentMessage[]> {
  const agent = createRunAgent({
    model: scriptedModel(),
    systemPrompt: "p",
    tools: [],
    streamFn: createScriptedStreamFn([{ content: [{ type: "text", text: "x".repeat(400) }] }], { delayMs: 1 }),
    attribution: "none",
    sessionId: "s",
  });
  agent.subscribe((e) => {
    if (e.type === "message_update") agent.abort();
  });
  await agent.prompt("go");
  return agent.state.messages;
}

async function recordedTranscript(): Promise<AgentMessage[]> {
  const fetch = createReplayFetch([anthropicToolUseStream, anthropicTextStream]);
  const streamFn: StreamFn = (model, context, options) => anthropicStreamSimple(model as typeof anthropicModel, context, { ...options, fetch, maxRetries: 0 });
  const agent = createRunAgent({
    model: anthropicModel,
    systemPrompt: "You are the platform agent.",
    thinkingLevel: "medium",
    tools: [listFilesTool()],
    streamFn,
    attribution: "none",
    sessionId: "s",
    getApiKey: () => "test-key",
  });
  await agent.prompt("Summarise the results.");
  expect(fetch.requests).toHaveLength(2);
  return agent.state.messages;
}

describe("S-1b: AgentMessage JSON round trip", () => {
  it("scripted transcript (thinking, redacted thinking, images, usage, tool call and result, error) round-trips unchanged", async () => {
    const messages = await scriptedTranscript();
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult", "assistant", "user", "assistant"]);
    expectLosslessRoundTrip(messages);
    await expectResumeEquivalent(messages);
  });

  it("aborted turn round-trips unchanged", async () => {
    const messages = await abortedTranscript();
    expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
    expectLosslessRoundTrip(messages);
  });

  it("recorded Anthropic output (through pi-ai's real adapter) round-trips unchanged", async () => {
    const messages = await recordedTranscript();
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult", "assistant"]);
    const assistant = messages[2]!;
    expect(assistant).toMatchObject({ role: "assistant", stopReason: "toolUse", responseId: "msg_rec_0001" });
    expect(JSON.stringify(assistant)).toContain("thinkingSignature");
    expectLosslessRoundTrip(messages);
    await expectResumeEquivalent(messages);
  });

  it("recorded OpenAI output (through pi-ai's real adapter) round-trips unchanged", async () => {
    const fetch = createReplayFetch([openaiToolCallStream]);
    const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
    const message = await openaiStreamSimple(openaiModel as never, context, { apiKey: "test-key", fetch, maxRetries: 0 }).result();
    expect(message.stopReason).toBe("toolUse");
    expectLosslessRoundTrip([message]);
  });

  it("property: 500 generated messages round-trip unchanged", () => {
    const random = seededRandom(20261114);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const alphabet = ["a", "Z", " ", "\n", "\t", '"', "\\", "/", "é", "ß", "測", "🙂", "👩‍🔬", " ", " ", "{", "}", "<", "&"];
    const str = () => Array.from({ length: Math.floor(random() * 40) }, () => pick(alphabet)).join("");
    const num = () => pick([0, 1, -1, 3.14159, 1e-9, 123456789, Number.MAX_SAFE_INTEGER, 0.1 + 0.2]);
    const usage = () => ({
      input: Math.floor(random() * 1e6),
      output: Math.floor(random() * 1e5),
      cacheRead: Math.floor(random() * 1e6),
      cacheWrite: Math.floor(random() * 1e4),
      totalTokens: Math.floor(random() * 2e6),
      cost: { input: random(), output: random(), cacheRead: random(), cacheWrite: random(), total: random() * 10 },
    });
    const generated: AgentMessage[] = [];
    for (let i = 0; i < 500; i++) {
      const kind = pick(["user", "assistant", "toolResult", "system"] as const);
      if (kind === "user") generated.push({ role: "user", content: random() < 0.5 ? str() : [{ type: "text", text: str() }, image], timestamp: Date.now() });
      else if (kind === "system") generated.push({ role: "system", content: str(), sections: { skills: str() }, timestamp: Date.now() });
      else if (kind === "toolResult")
        generated.push({
          role: "toolResult",
          toolCallId: `call-${i}`,
          toolName: "list_files",
          content: [{ type: "text", text: str() }],
          details: { n: num(), s: str(), nested: [num(), { deep: str(), flag: random() < 0.5, nil: null }] },
          isError: random() < 0.3,
          timestamp: Date.now(),
          durationMs: Math.floor(random() * 1000),
        });
      else
        generated.push({
          role: "assistant",
          content: [
            { type: "thinking", thinking: str(), thinkingSignature: str() },
            { type: "text", text: str() },
            { type: "toolCall", id: `call-${i}`, name: "list_files", arguments: { path: str(), limit: num(), opts: { r: random() < 0.5 } } },
          ],
          api: "anthropic-messages",
          provider: "anthropic",
          model: "m",
          usage: usage(),
          stopReason: pick(["stop", "toolUse", "length", "error", "aborted"] as const),
          ...(random() < 0.3 ? { errorMessage: str() } : {}),
          timestamp: Date.now(),
          durationMs: Math.floor(random() * 5000),
        });
    }
    expectLosslessRoundTrip(generated);
  });
});
