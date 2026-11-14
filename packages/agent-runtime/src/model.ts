/**
 * The model a run talks to: a pi-ai `Model` plus the `StreamFn` bound to its provider (pi-integration §4).
 *
 * Ticket 10 has only the development model below: the scripted provider (pi-integration §8) with a fixed script that
 * calls the run's mock tool. **Ticket 13 plugs in here:** resolve the catalogue entry referenced by the run's
 * configuration snapshot into a `Model` and a `streamSimple` bound to that one provider (never `setDefaultStreamFn`),
 * and validate it in `validateConfigSnapshot`.
 */
import { randomUUID } from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
// The scripted provider lives in the package's test support; the development model is its only non-test user.
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "./testing/scripted-stream.ts";

/** Opaque to other packages: they pass it from a factory here to `runAgentTurn`. */
export interface AgentModel {
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
  /** For the session's context-usage display (PR-3.7). */
  readonly contextWindow: number;
  /** Catalogue-style identifier, recorded with runs until snapshots exist (ticket 13). */
  readonly id: string;
}

/** Shared development-model limits used by API admission and the worker until ticket 13 adds snapshots. */
const developmentModelLimits = scriptedModel({ id: "scripted-dev", name: "Scripted development model", reasoning: false, input: ["text"] });
export const DEVELOPMENT_MODEL_LIMITS = Object.freeze({ contextWindow: developmentModelLimits.contextWindow, maxOutputTokens: developmentModelLimits.maxTokens });

export interface DevelopmentModelOptions {
  /** Name of the tool the script calls once per user message. */
  toolName: string;
  /** Milliseconds before each streamed event, so a browser sees tokens arrive. Default 25. */
  delayMs?: number;
  /** Characters per text delta. Default 6. */
  chunkSize?: number;
}

const textOf = (message: Message | undefined): string => {
  if (!message || !("content" in message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  return content.map((c) => ("text" in c ? c.text : "")).join("");
};

/** Rough token estimate for scripted usage figures: UTF-8 bytes ÷ 3 (pi-integration §6.4). */
const estimate = (value: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") / 3);

/**
 * The development model (local and CI only). For each user message it says one sentence, calls `toolName` with the
 * message as `query`, then answers using the tool result and the conversation so far, so a resumed session visibly
 * continues from its history.
 */
export function createDevelopmentModel(options: DevelopmentModelOptions): AgentModel {
  const model = scriptedModel({ id: "scripted-dev", name: "Scripted development model", reasoning: false, input: ["text"] });
  const respond = ({ context }: ScriptedRequest): ScriptedResponse => {
    const messages = context.messages;
    const last = messages[messages.length - 1];
    const users = messages.filter((m) => m.role === "user");
    const input = estimate(messages);
    if (last?.role === "toolResult") {
      const question = textOf(users[users.length - 1]);
      const first = textOf(users[0]);
      const history =
        users.length > 1
          ? `This is message ${users.length} in this chat; your first message was "${first.slice(0, 80)}".`
          : "This is the first message in this chat.";
      const text = `The mock tool answered: ${textOf(last)} You asked: "${question.slice(0, 120)}". ${history}`;
      return { content: [{ type: "text", text }], usage: { input, output: estimate(text) } };
    }
    const query = textOf(last).trim().replace(/\s+/g, " ").slice(0, 200) || "(empty)";
    const intro = "Let me look that up with the mock tool.";
    return {
      content: [
        { type: "text", text: intro },
        { type: "toolCall", id: `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`, name: options.toolName, arguments: { query } },
      ],
      usage: { input, output: estimate(intro) + estimate(query) },
    };
  };
  const streamFn = createScriptedStreamFn(respond, {
    delayMs: options.delayMs ?? 25,
    chunkSize: options.chunkSize ?? 6,
  });
  return { model, streamFn, contextWindow: model.contextWindow, id: `${model.provider}/${model.id}` };
}

/** Wraps any pi-ai model and stream function (tests: a custom scripted provider). */
export function agentModel(model: Model<Api>, streamFn: StreamFn): AgentModel {
  return { model, streamFn, contextWindow: model.contextWindow, id: `${model.provider}/${model.id}` };
}
