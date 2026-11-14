/**
 * Agent construction for one run (pi-integration §4, ADR-012).
 *
 * One `Agent` per run, never shared. The explicit defaults are fixed here so callers cannot
 * drift from them: `toolExecution: "sequential"`, `identity` from the required attribution
 * setting, a caller-supplied `streamFn` (`setDefaultStreamFn` is never called), and no
 * `transformContext` (the context policy is fail-fast, ADR-019).
 */
import { Agent, type AgentMessage, type AgentOptions, type AgentTool, type StreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { identityForAttribution, type ProviderAttribution } from "./attribution.ts";

export interface RunAgentOptions {
  /** The pi-ai model of the snapshot's catalogue entry. */
  model: Model<Api>;
  /** Base prompt, workbench context and rendered skills, already assembled. */
  systemPrompt: string;
  thinkingLevel?: ThinkingLevel;
  /** Tools bound to this run. */
  tools: AgentTool<any>[];
  /** The persisted (and repaired) session transcript. Empty for a new session. */
  messages?: AgentMessage[];
  /** Production: provider `streamSimple`. Tests: the scripted stream function. */
  streamFn: StreamFn;
  /** Parsed `AGENT_PROVIDER_ATTRIBUTION`. */
  attribution: ProviderAttribution;
  /** The platform session ID, forwarded to providers for cache-aware backends. */
  sessionId: string;
  /** Resolves the catalogue entry's secret per request. Never cache the result. */
  getApiKey?: AgentOptions["getApiKey"];
  /** The central authorisation hook (security-boundaries I-2). */
  beforeToolCall?: AgentOptions["beforeToolCall"];
  /** Maps platform custom messages (for example `platform_interruption`) to LLM messages. */
  convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
}

/** Build the Pi `Agent` for one run. */
export function createRunAgent(options: RunAgentOptions): Agent {
  const agentOptions: AgentOptions = {
    initialState: {
      systemPrompt: options.systemPrompt,
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "off",
      tools: options.tools,
      messages: options.messages ?? [],
    },
    streamFn: options.streamFn,
    sessionId: options.sessionId,
    toolExecution: "sequential",
  };
  const identity = identityForAttribution(options.attribution);
  if (identity) agentOptions.identity = identity;
  if (options.getApiKey) agentOptions.getApiKey = options.getApiKey;
  if (options.beforeToolCall) agentOptions.beforeToolCall = options.beforeToolCall;
  if (options.convertToLlm) agentOptions.convertToLlm = options.convertToLlm;
  return new Agent(agentOptions);
}
