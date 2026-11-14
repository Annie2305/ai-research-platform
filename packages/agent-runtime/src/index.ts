/**
 * `@arp/agent-runtime`: the only module allowed to import Pi (`@earendil-works/*`), per ADR-012.
 *
 * Phase 2 step 4 surface: agent construction with the platform's explicit defaults, the
 * required provider-attribution setting, and runtime overflow detection. `runAgentTurn`,
 * `projectTranscript` and `validateConfigSnapshot` (pi-integration §3) arrive with the
 * transcript store and the agent-worker.
 */
export {
  AgentRuntimeConfigError,
  identityForAttribution,
  parseProviderAttribution,
  PROVIDER_ATTRIBUTION_VALUES,
  type ProviderAttribution,
} from "./attribution.ts";
export { isContextOverflowFailure } from "./overflow.ts";
export { createRunAgent, type RunAgentOptions } from "./run-agent.ts";
