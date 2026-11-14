/**
 * `@arp/agent-runtime`: the only module allowed to import Pi (`@earendil-works/*`), per ADR-012 (enforced by the
 * repository lint rule, `npm run lint`).
 *
 * - Agent construction with the platform's explicit defaults (`createRunAgent`), the required provider-attribution
 *   setting, and runtime overflow detection (ticket 08).
 * - `runAgentTurn`: one agent run against the persisted transcript, reporting to a platform sink (ticket 10).
 * - The model a run uses (`AgentModel`): only the scripted development model so far; ticket 13 resolves catalogue
 *   entries and adds `validateConfigSnapshot`.
 *
 * Messages leave this package as plain JSON (`TranscriptMessage`); Pi types don't.
 */
export {
  AgentRuntimeConfigError,
  identityForAttribution,
  parseProviderAttribution,
  PROVIDER_ATTRIBUTION_VALUES,
  type ProviderAttribution,
} from "./attribution.ts";
export { agentModel, createDevelopmentModel, DEVELOPMENT_MODEL_LIMITS, type AgentModel, type DevelopmentModelOptions } from "./model.ts";
export { isContextOverflowFailure } from "./overflow.ts";
export { createRunAgent, type RunAgentOptions } from "./run-agent.ts";
export {
  runAgentTurn,
  type PlatformTool,
  type PlatformToolResult,
  type ProducedEntryKind,
  type RunAgentTurnInput,
  type RunOutcome,
  type RunSink,
  type RunUsage,
  type ToolCallGate,
  type ToolFinished,
  type ToolStarted,
  type TranscriptMessage,
} from "./run-turn.ts";
