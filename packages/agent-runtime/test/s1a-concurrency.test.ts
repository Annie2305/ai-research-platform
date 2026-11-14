/**
 * Spike S-1a (pi-integration §9): several `Agent` instances run concurrently in one Node
 * process without sharing state. 20 scripted runs with jittered timing, compared against the
 * same 20 runs executed one at a time.
 */
import { describe, expect, it } from "vitest";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { createRunAgent } from "../src/index.ts";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse, type ScriptedStreamFn } from "../src/testing/index.ts";
import { recordEvents, seededRandom, textOf, withoutTimings } from "./helpers.ts";

const RUNS = 20;

/** Provider requests and tool executions of every run, in the order they happened (`request:3`, `tool:3`). */
const activityLog: string[] = [];

/** The response depends only on the request's own transcript, so cross-talk would show. */
function respond({ context }: ScriptedRequest): ScriptedResponse {
  const messages = context.messages;
  const user = messages.find((m) => m.role === "user");
  const runTag = user ? textOf(user as AgentMessage).match(/run-\d+/)?.[0] : undefined;
  const last = messages[messages.length - 1];
  if (!runTag) return { content: [{ type: "text", text: "no run tag" }] };
  activityLog.push(`request:${runTag.slice(4)}`);
  if (last?.role === "toolResult") {
    return { content: [{ type: "text", text: `final ${runTag}: ${textOf(last as AgentMessage)}` }], usage: { input: 20, output: 5 } };
  }
  return {
    content: [
      { type: "thinking", thinking: `planning ${runTag}`, signature: `sig-${runTag}` },
      { type: "text", text: `working on ${runTag}` },
      { type: "toolCall", id: `call-${runTag}`, name: "echo", arguments: { runTag, n: Number(runTag.slice(4)) } },
    ],
    usage: { input: 10, output: 7 },
  };
}

interface RunResult {
  messages: AgentMessage[];
  eventTypes: string[];
  toolArgs: unknown[];
  stream: ScriptedStreamFn;
}

/**
 * Runs whose own activity (first provider request to last provider request) has another run's provider request or
 * tool execution logged in between. A global lock inside Pi that serialised runs would make this zero.
 */
function interleavedRuns(log: string[]): number {
  let count = 0;
  for (let i = 0; i < RUNS; i++) {
    const own = log.flatMap((entry, at) => (entry.endsWith(`:${i}`) ? [at] : []));
    const first = own[0]!;
    const last = own[own.length - 1]!;
    if (log.slice(first + 1, last).some((entry) => !entry.endsWith(`:${i}`))) count++;
  }
  return count;
}

async function runOne(index: number, jitter: boolean): Promise<RunResult> {
  const random = seededRandom(1000 + index);
  const toolArgs: unknown[] = [];
  const echo: AgentTool<any> = {
    name: "echo",
    label: "Echo",
    description: "Echo the run tag.",
    parameters: { type: "object", properties: { runTag: { type: "string" }, n: { type: "number" } }, required: ["runTag", "n"] },
    execute: async (_id, params: { runTag: string; n: number }) => {
      toolArgs.push(params);
      activityLog.push(`tool:${index}`);
      if (jitter) await new Promise((r) => setTimeout(r, Math.floor(random() * 15)));
      return { content: [{ type: "text", text: `echo:${params.runTag}:${params.n * 2}` }], details: { n: params.n } };
    },
  };
  const stream = createScriptedStreamFn(respond, { delayMs: jitter ? () => Math.floor(random() * 4) : 0, chunkSize: 3 });
  const agent = createRunAgent({
    model: scriptedModel(),
    systemPrompt: "You are the platform agent.",
    tools: [echo],
    streamFn: stream,
    attribution: "none",
    sessionId: `session-${index}`,
  });
  const events = recordEvents(agent);
  await agent.prompt(`Please process run-${index}`);
  return { messages: agent.state.messages, eventTypes: events.map((e) => e.type), toolArgs, stream };
}

describe("S-1a: concurrent Agents in one process", () => {
  it("20 concurrent scripted runs produce independent, correct transcripts", async () => {
    activityLog.length = 0;
    const concurrent = await Promise.all(Array.from({ length: RUNS }, (_, i) => runOne(i, true)));

    // The runs really interleaved: each run logs request, tool, request, and for most runs another run's provider
    // request or tool execution happened between two of its own (ticket 08 review follow-up).
    expect(activityLog).toHaveLength(RUNS * 3);
    expect(interleavedRuns(activityLog)).toBeGreaterThanOrEqual(RUNS / 2);

    const sequential: RunResult[] = [];
    for (let i = 0; i < RUNS; i++) sequential.push(await runOne(i, false));

    for (let i = 0; i < RUNS; i++) {
      const run = concurrent[i]!;
      const tag = `run-${i}`;
      expect(run.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult", "assistant"]);
      expect(textOf(run.messages[4]!)).toBe(`final ${tag}: echo:${tag}:${i * 2}`);
      expect(run.toolArgs).toEqual([{ runTag: tag, n: i }]);
      // Every request this run's provider saw carried only this run's conversation and session.
      expect(run.stream.requests).toHaveLength(2);
      for (const request of run.stream.requests) {
        expect(request.options?.sessionId).toBe(`session-${i}`);
        const text = JSON.stringify(request.context.messages);
        for (let j = 0; j < RUNS; j++) if (j !== i) expect(text).not.toContain(`run-${j}"`);
      }
      // Same transcript and event sequence as the same run executed alone.
      expect(withoutTimings(run.messages)).toEqual(withoutTimings(sequential[i]!.messages));
      expect(run.eventTypes).toEqual(sequential[i]!.eventTypes);
    }
  });
});
