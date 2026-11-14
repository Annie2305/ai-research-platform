/**
 * Provider attribution (pi-integration §4.1, ADR-012, open decision D-01).
 *
 * `AGENT_PROVIDER_ATTRIBUTION` is required and has no implicit default. Pi's agent loop merges
 * `identity` over `DEFAULT_AGENT_IDENTITY = { attribution: PI_ATTRIBUTION }`, so `none` must be
 * sent explicitly as `{ attribution: null }`.
 */
import type { ClientIdentity } from "@earendil-works/pi-ai";

export const PROVIDER_ATTRIBUTION_VALUES = ["none", "pi-default"] as const;
export type ProviderAttribution = (typeof PROVIDER_ATTRIBUTION_VALUES)[number];

export class AgentRuntimeConfigError extends Error {
  override name = "AgentRuntimeConfigError";
}

/** Parse `AGENT_PROVIDER_ATTRIBUTION`. Throws when it is unset or not an allowed value. */
export function parseProviderAttribution(raw: string | undefined): ProviderAttribution {
  if (raw === undefined || raw.trim() === "") {
    throw new AgentRuntimeConfigError(
      `AGENT_PROVIDER_ATTRIBUTION is required (one of: ${PROVIDER_ATTRIBUTION_VALUES.join(", ")}). There is no implicit default.`,
    );
  }
  const value = raw.trim();
  if (!(PROVIDER_ATTRIBUTION_VALUES as readonly string[]).includes(value)) {
    throw new AgentRuntimeConfigError(
      `AGENT_PROVIDER_ATTRIBUTION must be one of: ${PROVIDER_ATTRIBUTION_VALUES.join(", ")} (got "${value}").`,
    );
  }
  return value as ProviderAttribution;
}

/** The `identity` passed to the Pi `Agent` for a given attribution setting. */
export function identityForAttribution(attribution: ProviderAttribution): ClientIdentity | undefined {
  // `pi-default` leaves Pi's own default in place; `none` must override it explicitly.
  return attribution === "none" ? { attribution: null } : undefined;
}
