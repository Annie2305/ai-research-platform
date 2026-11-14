/**
 * Spike S-1d (pi-integration §9): aborting during a tool call delivers the abort signal to
 * `execute` and the run ends with `stopReason: "aborted"`.
 *
 * Finding recorded in pi-integration §9: after the aborted tool returns, Pi's loop makes one
 * more provider request with the already-aborted signal; the `aborted` stop reason comes from
 * the stream function honouring that signal. The second test proves pi-ai's real Anthropic
 * adapter does so.
 */
import { describe, expect, it } from "vitest";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { createRunAgent } from "../src/index.ts";
import { createReplayFetch, createScriptedStreamFn, scriptedModel } from "../src/testing/index.ts";
import { anthropicModel, anthropicToolUseStream } from "./fixtures/recorded.ts";
import { lastMessage, recordEvents } from "./helpers.ts";

interface BlockingProbe {
  tool: AgentTool<any>;
  entered: Promise<void>;
  observed: { signalPassed: boolean; abortEventFired: boolean; abortedWhenReturning: boolean; calls: number };
}

/** A tool that blocks until its abort signal fires, then rejects as an aborted operation would. */
function blockingTool(name: string): BlockingProbe {
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => (markEntered = resolve));
  const observed = { signalPassed: false, abortEventFired: false, abortedWhenReturning: false, calls: 0 };
  const tool: AgentTool<any> = {
    name,
    label: name,
    description: "Blocks until aborted.",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    execute: (_id, _params, signal) => {
      observed.calls += 1;
      observed.signalPassed = signal instanceof AbortSignal;
      markEntered();
      return new Promise((_resolve, reject) => {
        if (!signal) return; // would block forever: the test times out and fails
        signal.addEventListener(
          "abort",
          () => {
            observed.abortEventFired = true;
            observed.abortedWhenReturning = signal.aborted;
            reject(new Error("Tool aborted"));
          },
          { once: true },
        );
      });
    },
  };
  return { tool, entered, observed };
}

async function abortDuringTool(streamFn: StreamFn, model = scriptedModel(), toolName = "block") {
  const probe = blockingTool(toolName);
  const agent = createRunAgent({
    model,
    systemPrompt: "You are the platform agent.",
    tools: [probe.tool],
    streamFn,
    attribution: "none",
    sessionId: "session-abort",
    getApiKey: () => "test-key",
  });
  const events = recordEvents(agent);
  const run = agent.prompt("List the results folder.");
  await probe.entered;
  expect(agent.state.pendingToolCalls.size).toBe(1);
  agent.abort();
  await run;
  await agent.waitForIdle();
  return { agent, events, probe };
}

describe("S-1d: abort during a blocking tool", () => {
  it("delivers the abort signal to the tool and ends with stopReason aborted (scripted provider)", async () => {
    const stream = createScriptedStreamFn([
      { content: [{ type: "text", text: "Listing." }, { type: "toolCall", id: "call-1", name: "block", arguments: { path: "results/" } }] },
      { content: [{ type: "text", text: "never reached" }] },
    ]);
    const { agent, events, probe } = await abortDuringTool(stream);

    expect(probe.observed).toEqual({ signalPassed: true, abortEventFired: true, abortedWhenReturning: true, calls: 1 });

    const messages = agent.state.messages;
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult", "assistant"]);
    const toolResult = messages[3] as ToolResultMessage;
    expect(toolResult).toMatchObject({ toolCallId: "call-1", isError: true, content: [{ type: "text", text: "Tool aborted" }] });
    const final = lastMessage(messages) as AssistantMessage;
    expect(final.stopReason).toBe("aborted");
    expect(final.errorMessage).toBeTruthy();
    expect(agent.state.errorMessage).toBe(final.errorMessage);
    expect(agent.state.isStreaming).toBe(false);
    expect(agent.state.pendingToolCalls.size).toBe(0);

    // The follow-up request happened with the aborted signal; nothing of it was streamed.
    expect(stream.requests).toHaveLength(2);
    expect(stream.requests[1]!.options?.signal?.aborted).toBe(true);

    const types = events.map((e) => e.type);
    expect(types[types.length - 1]).toBe("agent_end");
    expect(types.filter((t) => t === "tool_execution_end")).toHaveLength(1);
    const turnEnds = events.filter((e) => e.type === "turn_end");
    expect(turnEnds).toHaveLength(2);
    expect(turnEnds[0]).toMatchObject({ toolResults: [{ toolCallId: "call-1", isError: true }] });
    expect(turnEnds[1]).toMatchObject({ message: { stopReason: "aborted" }, toolResults: [] });
  });

  it("ends with stopReason aborted through pi-ai's real Anthropic adapter (recorded response)", async () => {
    // Only one recorded response: a second HTTP request would fail the replay.
    const fetch = createReplayFetch([anthropicToolUseStream]);
    const streamFn: StreamFn = (model, context, options) => anthropicStreamSimple(model as typeof anthropicModel, context, { ...options, fetch, maxRetries: 0 });
    const { agent, probe } = await abortDuringTool(streamFn, anthropicModel, "list_files");

    expect(probe.observed).toEqual({ signalPassed: true, abortEventFired: true, abortedWhenReturning: true, calls: 1 });
    expect(fetch.requests).toHaveLength(1);
    const final = lastMessage(agent.state.messages) as AssistantMessage;
    expect(final.role).toBe("assistant");
    expect(final.stopReason).toBe("aborted");
  });

  it("aborting while the model is streaming ends with stopReason aborted and runs no tool", async () => {
    const probe = blockingTool("block");
    let release!: () => void;
    const started = new Promise<void>((r) => (release = r));
    const stream = createScriptedStreamFn(
      [{ content: [{ type: "text", text: "a long answer ".repeat(50) }, { type: "toolCall", id: "c", name: "block", arguments: {} }] }],
      { delayMs: 2 },
    );
    const agent = createRunAgent({
      model: scriptedModel(),
      systemPrompt: "p",
      tools: [probe.tool],
      streamFn: stream,
      attribution: "none",
      sessionId: "s",
    });
    agent.subscribe((e) => {
      if (e.type === "message_update") release();
    });
    const run = agent.prompt("go");
    await started;
    agent.abort();
    await run;
    expect(probe.observed.calls).toBe(0);
    expect((lastMessage(agent.state.messages) as AssistantMessage).stopReason).toBe("aborted");
  });
});
