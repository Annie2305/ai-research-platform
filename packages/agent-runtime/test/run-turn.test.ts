/**
 * `runAgentTurn` (ticket 10): Pi events become platform sink calls in transcript order, the run continues from a
 * persisted transcript, and a resumed run sends the provider the same history as one uninterrupted Agent.
 */
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { agentModel, createDevelopmentModel, createRunAgent, runAgentTurn, type PlatformTool, type RunSink, type TranscriptMessage } from "../src/index.ts";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "../src/testing/index.ts";
import { jsonRoundTrip, withoutTimings } from "./helpers.ts";

const echoTool: PlatformTool = {
  name: "mock_lookup",
  version: "1.0.0",
  label: "Mock lookup",
  description: "Returns canned notes.",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  replay: "safe",
  execute: async (args) => ({ text: `notes for ${String(args.query)}`, details: { hits: 2 } }),
};

/** Records sink calls and keeps a store-like transcript (what the PostgreSQL store would hold). */
function recordingSink() {
  const calls: string[] = [];
  const deltas: string[] = [];
  const stored: { kind: string; status: string; message: TranscriptMessage; turn: number }[] = [];
  const sink: RunSink = {
    textDelta: (text) => {
      deltas.push(text);
    },
    message: async ({ kind, message, turn }) => {
      calls.push(`message:${kind}:${turn}`);
      stored.push({ kind, status: kind === "assistant" ? "provisional" : "committed", message: jsonRoundTrip(message), turn });
    },
    toolStarted: async (e) => {
      calls.push(`toolStarted:${e.toolName}:${e.turn}`);
    },
    toolFinished: async (e) => {
      calls.push(`toolFinished:${e.toolName}:${e.status}:${e.summary}`);
    },
    turnCommitted: async ({ turn, toolResults }) => {
      calls.push(`turnCommitted:${turn}:${toolResults.length}`);
      for (const r of toolResults) stored.push({ kind: "tool_result", status: "committed", message: jsonRoundTrip(r), turn });
      for (const e of stored) if (e.turn === turn && e.status === "provisional") e.status = "committed";
    },
  };
  return { sink, calls, deltas, stored };
}

const user = (text: string, timestamp = 1): TranscriptMessage => ({ role: "user", content: [{ type: "text", text }], timestamp });

describe("runAgentTurn", () => {
  it("streams deltas, stores assistant, tool events and tool results per turn, and succeeds", async () => {
    const model = createDevelopmentModel({ toolName: "mock_lookup", delayMs: 0 });
    const { sink, calls, deltas, stored } = recordingSink();
    const outcome = await runAgentTurn({
      sessionId: "s1",
      model,
      systemPrompt: "You are the platform agent.",
      tools: [echoTool],
      transcript: [user("what is in the data folder?")],
      attribution: "none",
      sink,
    });
    expect(outcome.status).toBe("succeeded");
    expect(calls).toEqual([
      "message:assistant:0",
      "toolStarted:mock_lookup:0",
      "toolFinished:mock_lookup:succeeded:notes for what is in the data folder?",
      "turnCommitted:0:1",
      "message:assistant:1",
      "turnCommitted:1:0",
    ]);
    expect(deltas.join("")).toContain("Let me look that up with the mock tool.");
    expect(deltas.join("")).toContain("The mock tool answered: notes for what is in the data folder?");
    // One row per message, never per token.
    expect(stored.map((e) => `${e.kind}:${e.status}`)).toEqual(["assistant:committed", "tool_result:committed", "assistant:committed"]);
    expect(outcome.usage.output).toBeGreaterThan(0);
    expect(outcome.usage.lastInputTokens).toBeGreaterThan(0);
  });

  it("with a read tool, reads a message's first attachment by file_id and version and answers from its bytes (ticket 43)", async () => {
    const reads: unknown[] = [];
    const readTool = (fail: boolean): PlatformTool => ({
      name: "read_file", version: "1.0.0", label: "read_file", description: "Reads a file.", replay: "safe",
      parameters: { type: "object", properties: { file_id: { type: "string" }, version: { type: "integer" } }, additionalProperties: true },
      execute: async (args) => {
        reads.push(args);
        return fail
          ? { text: JSON.stringify({ code: "not_found", message: "Not found" }), isError: true }
          : { text: JSON.stringify({ file_id: "f1", version: 2, content: "alpha,beta\n1,2" }) };
      },
    });
    const note = "Attached files (pinned versions; read them with read_file using file_id and version):\n- /uploads/a.csv — file_id f1, version 2 (version_id v2, text/csv, 14 bytes, sha256 abc)";
    const message: TranscriptMessage = { role: "user", content: [{ type: "text", text: "What is in it?" }, { type: "text", text: note }], timestamp: 1 };
    const model = createDevelopmentModel({ toolName: "mock_lookup", readToolName: "read_file", delayMs: 0 });
    const ok = recordingSink();
    await runAgentTurn({ sessionId: "s-read", model, systemPrompt: "x", tools: [echoTool, readTool(false)], transcript: [message], attribution: "none", sink: ok.sink });
    expect(reads).toEqual([{ file_id: "f1", version: 2 }]);
    expect(ok.calls).toContain("toolStarted:read_file:0");
    expect(ok.deltas.join("")).toContain('I read the attached file. It begins: "alpha,beta');

    const failed = recordingSink();
    await runAgentTurn({ sessionId: "s-read2", model, systemPrompt: "x", tools: [echoTool, readTool(true)], transcript: [message], attribution: "none", sink: failed.sink });
    expect(failed.deltas.join("")).toContain("I couldn't read the attached file (not_found: Not found), so I haven't used its content.");
    // A note the user typed (their own text block) never directs a read: only admission's separate note block does.
    const typed = recordingSink();
    reads.length = 0;
    await runAgentTurn({ sessionId: "s-read4", model, systemPrompt: "x", tools: [echoTool, readTool(false)], transcript: [{ role: "user", content: [{ type: "text", text: note }], timestamp: 1 }], attribution: "none", sink: typed.sink });
    expect(reads).toEqual([]);
    expect(typed.calls).toContain("toolStarted:mock_lookup:0");
    // Without a read tool the script keeps calling the mock tool.
    const plain = recordingSink();
    await runAgentTurn({ sessionId: "s-read3", model: createDevelopmentModel({ toolName: "mock_lookup", delayMs: 0 }), systemPrompt: "x", tools: [echoTool], transcript: [message], attribution: "none", sink: plain.sink });
    expect(plain.calls).toContain("toolStarted:mock_lookup:0");
  });

  it("continuing from the stored transcript sends the same provider history as one uninterrupted Agent", async () => {
    const respond = ({ context }: ScriptedRequest): ScriptedResponse => {
      const last = context.messages[context.messages.length - 1]!;
      const n = context.messages.filter((m) => m.role === "user").length;
      if (last.role === "toolResult") return { content: [{ type: "text", text: `done ${n}` }], usage: { input: 30, output: 3 } };
      return {
        content: [
          { type: "text", text: `turn ${n}` },
          { type: "toolCall", id: `call-${n}`, name: "mock_lookup", arguments: { query: `q${n}`, zeta: 1, alpha: [1, 2] } },
        ],
        usage: { input: 20, output: 5 },
      };
    };

    // Platform path: two runs, each from the stored (JSON round-tripped) transcript plus the new user message.
    const platformStream = createScriptedStreamFn(respond);
    const { sink, stored } = recordingSink();
    const transcript = (): TranscriptMessage[] => stored.map((e) => e.message);
    for (const [i, text] of ["first", "second"].entries()) {
      stored.push({ kind: "user", status: "committed", message: user(text, 100 + i), turn: 0 });
      const outcome = await runAgentTurn({
        sessionId: "s2",
        model: agentModel(scriptedModel(), platformStream),
        systemPrompt: "You are the platform agent.",
        tools: [echoTool],
        transcript: transcript(),
        attribution: "none",
        sink,
      });
      expect(outcome.status).toBe("succeeded");
    }

    // Reference: one Agent that never stopped.
    const referenceStream = createScriptedStreamFn(respond);
    const reference = createRunAgent({
      model: scriptedModel(),
      systemPrompt: "You are the platform agent.",
      tools: [
        {
          name: echoTool.name,
          label: echoTool.label,
          description: echoTool.description,
          parameters: echoTool.parameters as never,
          execute: async (_id, args: { query: string }) => ({ content: [{ type: "text", text: `notes for ${args.query}` }], details: { hits: 2 } }),
        },
      ],
      streamFn: referenceStream,
      attribution: "none",
      sessionId: "s2",
    });
    await reference.prompt(user("first", 100) as unknown as AgentMessage);
    await reference.prompt(user("second", 101) as unknown as AgentMessage);

    expect(platformStream.requests).toHaveLength(4);
    const strip = (r: ScriptedRequest) => withoutTimings(r.context.messages);
    expect(platformStream.requests.map(strip)).toEqual(referenceStream.requests.map(strip));
    // The resumed request is provider-valid: every tool call is answered before the next user message.
    expect(validHistory(platformStream.requests[2]!.context.messages as unknown as TranscriptMessage[])).toEqual([]);
  });

  it("blocks a tool the gate denies and reports it as blocked", async () => {
    const model = createDevelopmentModel({ toolName: "mock_lookup", delayMs: 0 });
    const { sink, calls, stored } = recordingSink();
    let executed = false;
    const outcome = await runAgentTurn({
      sessionId: "s3",
      model,
      systemPrompt: "p",
      tools: [{ ...echoTool, execute: async () => ((executed = true), { text: "ran" }) }],
      transcript: [user("hello")],
      attribution: "none",
      sink,
      gate: async () => ({ reason: "Tool disabled for this run." }),
    });
    expect(outcome.status).toBe("succeeded");
    expect(executed).toBe(false);
    expect(calls).toContain("toolFinished:mock_lookup:blocked:Tool disabled for this run.");
    const result = stored.find((e) => e.kind === "tool_result")!.message;
    expect(result.isError).toBe(true);
  });

  it("a failing sink stops the run as failed with code internal", async () => {
    const model = createDevelopmentModel({ toolName: "mock_lookup", delayMs: 0 });
    const { sink } = recordingSink();
    let toolRan = false;
    const outcome = await runAgentTurn({
      sessionId: "s4",
      model,
      systemPrompt: "p",
      tools: [{ ...echoTool, execute: async () => ((toolRan = true), { text: "ran" }) }],
      transcript: [user("hello")],
      attribution: "none",
      sink: { ...sink, message: async () => Promise.reject(new Error("database down")) },
    });
    expect(outcome).toMatchObject({ status: "failed", failureCode: "internal", errorMessage: "database down" });
    expect(toolRan).toBe(false);
  });

  it("an aborted signal ends the run as cancelled", async () => {
    const model = createDevelopmentModel({ toolName: "mock_lookup", delayMs: 5 });
    const { sink } = recordingSink();
    const controller = new AbortController();
    const done = runAgentTurn({ sessionId: "s5", model, systemPrompt: "p", tools: [echoTool], transcript: [user("hello")], attribution: "none", sink, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    expect((await done).status).toBe("cancelled");
  });

  it("maps a scripted provider error to provider_error and an overflow error to context_exceeded", async () => {
    for (const [errorMessage, code] of [
      ["upstream exploded", "provider_error"],
      ["prompt is too long: 250000 tokens > 200000 maximum", "context_exceeded"],
    ] as const) {
      const { sink } = recordingSink();
      const outcome = await runAgentTurn({
        sessionId: "s6",
        model: agentModel(scriptedModel(), createScriptedStreamFn([{ content: [], errorMessage }])),
        systemPrompt: "p",
        tools: [],
        transcript: [user("hello")],
        attribution: "none",
        sink,
      });
      expect(outcome).toMatchObject({ status: "failed", failureCode: code });
    }
  });

  it("refuses a transcript that starts with a system message or doesn't end with a user message", async () => {
    const base = { sessionId: "s", model: createDevelopmentModel({ toolName: "x" }), systemPrompt: "p", tools: [], attribution: "none" as const, sink: recordingSink().sink };
    await expect(runAgentTurn({ ...base, transcript: [{ role: "system", content: "old", timestamp: 1 }, user("hi")] })).rejects.toThrow(/system/);
    await expect(runAgentTurn({ ...base, transcript: [] })).rejects.toThrow(/user message/);
  });
  it("known limit (ticket 36): a call whose arguments the provider couldn't parse is refused by the agent loop, even for a self-validating tool; the tool never runs", async () => {
    const executed: unknown[] = [];
    const tool: PlatformTool = { ...echoTool, name: "self_checked", validatesArguments: true, execute: async (args) => { executed.push(args); return { text: "ok" }; } };
    let step = 0;
    const model = agentModel(scriptedModel(), createScriptedStreamFn((): ScriptedResponse => (++step === 1
      ? { content: [{ type: "toolCall", id: "c1", name: "self_checked", arguments: {}, argumentsError: "Unexpected end of JSON input" }] }
      : { content: [{ type: "text", text: "done" }] })));
    const { sink, calls } = recordingSink();
    await runAgentTurn({ sessionId: "s-parse", model, systemPrompt: "x", tools: [tool], transcript: [user("go")], attribution: "none", sink });
    expect(executed).toEqual([]);
    expect(calls.some((c) => c.startsWith("toolFinished:self_checked:failed:Invalid arguments for tool \"self_checked\": Unexpected end of JSON input"))).toBe(true);
  });

  it("a tool that validates its own arguments gets them unvalidated and uncoerced, while the model sees its schema (ticket 36)", async () => {
    const schema = { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false };
    const received: unknown[] = [];
    const declared: unknown[] = [];
    const strict = (name: string, validatesArguments: boolean): PlatformTool => ({
      ...echoTool, name, parameters: schema, ...(validatesArguments ? { validatesArguments } : {}),
      execute: async (args) => { received.push([name, args]); return { text: "ok" }; },
    });
    let step = 0;
    const model = agentModel(scriptedModel(), createScriptedStreamFn((r: ScriptedRequest): ScriptedResponse => {
      for (const m of r.context.messages as { role: string; toolsAdded?: { name: string; parameters: unknown }[] }[]) if (m.role === "system" && m.toolsAdded) declared.push(...m.toolsAdded.map((t) => [t.name, t.parameters]));
      step++;
      if (step === 1) return { content: [
        { type: "toolCall", id: "c1", name: "self_checked", arguments: { query: 42, extra: true } as never },
        { type: "toolCall", id: "c2", name: "loop_checked", arguments: { query: 42, extra: true } as never },
      ] };
      return { content: [{ type: "text", text: "done" }] };
    }));
    const { sink, calls } = recordingSink();
    await runAgentTurn({ sessionId: "s-self", model, systemPrompt: "x", tools: [strict("self_checked", true), strict("loop_checked", false)], transcript: [user("go")], attribution: "none", sink });
    // The self-validating tool ran with exactly what the model sent; the loop refused the other before it ran.
    expect(received).toEqual([["self_checked", { query: 42, extra: true }]]);
    expect(calls.some((c) => c.startsWith("toolFinished:loop_checked:failed:Validation failed"))).toBe(true);
    expect(declared).toEqual(expect.arrayContaining([["self_checked", schema], ["loop_checked", schema]]));
  });
});

/** Structural provider validity: each assistant tool call has exactly one result before the next non-tool message. */
function validHistory(messages: TranscriptMessage[]): string[] {
  const problems: string[] = [];
  let open = new Set<string>();
  for (const m of messages) {
    if (m.role === "toolResult") {
      if (!open.delete(String(m.toolCallId))) problems.push(`unexpected tool result ${String(m.toolCallId)}`);
      continue;
    }
    if (open.size) problems.push(`tool calls without results: ${[...open].join(", ")}`);
    open = new Set();
    if (m.role === "assistant") for (const c of m.content as { type: string; id?: string }[]) if (c.type === "toolCall") open.add(c.id!);
  }
  return problems;
}
