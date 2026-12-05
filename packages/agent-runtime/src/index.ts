/**
 * `@arp/agent-runtime`: the only module allowed to import Pi (`@earendil-works/*`), per ADR-012 (enforced by the
 * repository lint rule, `npm run lint`).
 *
 * - Agent construction with the platform's explicit defaults (`createRunAgent`), the required provider-attribution
 *   setting, and runtime overflow detection (ticket 08).
 * - `runAgentTurn`: one agent run against the persisted transcript, reporting to a platform sink (ticket 10).
 * - The model a run uses (`AgentModel`): catalogue entries bound to one pi-ai adapter (`createProviderModel`,
 *   `validatePiModel`), or the scripted development model in local and CI (ticket 13).
 * - System prompt assembly and skill rendering with the D-07 caps (`renderSystemPrompt`, ADR-021).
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
export { agentModel, createDevelopmentModel, DEVELOPMENT_ANALYSIS_CODE, DEVELOPMENT_MODEL_LIMITS, type AgentModel, type DevelopmentModelOptions } from "./model.ts";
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
export {
  createProviderModel,
  DEVELOPMENT_API,
  SUPPORTED_PROVIDER_APIS,
  validatePiModel,
  type CatalogPiModel,
  type ProviderModelOptions,
} from "./providers.ts";
export {
  PLATFORM_BASE_PROMPT,
  promptContentSha256,
  renderedBytes,
  renderSkill,
  renderSystemPrompt,
  skillContentSha256,
  SKILL_MAX_RENDERED_BYTES,
  SKILLS_MAX_TOTAL_RENDERED_BYTES,
  type RenderablePrompt,
  type RenderableSkill,
  type SystemPromptParts,
} from "./prompt.ts";
