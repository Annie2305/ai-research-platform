import { DEVELOPMENT_API, validatePiModel, type CatalogPiModel } from "@arp/agent-runtime";
import { ConfigError, DEV_AUTH_ENVIRONMENTS } from "../config.ts";

/**
 * Which model endpoints this deployment may use, and how secret references resolve (PR-2.1, ticket 13).
 *
 * - **Development** (`DEPLOYMENT_ENV` local or ci): the scripted development provider and any public endpoint are
 *   allowed, so the MVP can be tested against external LLM APIs with local credentials.
 * - **Internal-only** (any other environment): `MODEL_ENDPOINT_ALLOWLIST` is required and lists the origins of the
 *   company's approved endpoints (for example an OpenAI-compatible gateway). An entry whose `baseUrl` origin isn't
 *   listed is rejected when registered, when a snapshot is saved, and again when a run resolves it. There is never a
 *   fallback to another provider: a run that can't resolve its model fails with `config_invalid`.
 * - The allowlist can also be set in local or ci to rehearse internal-only behaviour.
 *
 * Secret references: `env:MODEL_SECRET_<NAME>` reads that environment variable of the process that calls the provider
 * (the agent-worker), per request. Only `MODEL_SECRET_*` names are accepted, so an entry can't send another worker
 * variable (DATABASE_URL, ...) to its endpoint. `none` is for keyless internal gateways: a fixed placeholder is sent
 * because pi-ai's adapters require a key. The reference is stored, the value never is.
 */
export interface ModelPolicy {
  development: boolean;
  /** Allowed origins (`https://host[:port]`), or null when unrestricted (development without an allowlist). */
  allowedOrigins: readonly string[] | null;
}

export function loadModelPolicy(env: NodeJS.ProcessEnv = process.env): ModelPolicy {
  const deploymentEnv = env.DEPLOYMENT_ENV?.trim() ?? "";
  const development = (DEV_AUTH_ENVIRONMENTS as readonly string[]).includes(deploymentEnv);
  const raw = env.MODEL_ENDPOINT_ALLOWLIST?.trim();
  if (!raw) {
    if (!development) {
      throw new ConfigError(
        `MODEL_ENDPOINT_ALLOWLIST is required when DEPLOYMENT_ENV is ${JSON.stringify(deploymentEnv || "<unset>")}: list the approved internal model endpoint origins.`,
      );
    }
    return { development, allowedOrigins: null };
  }
  const allowedOrigins = raw.split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      throw new ConfigError(`MODEL_ENDPOINT_ALLOWLIST entry is not a URL: ${s}`);
    }
    if (url.pathname !== "/" || url.search || url.username) throw new ConfigError(`MODEL_ENDPOINT_ALLOWLIST entries must be bare origins: ${s}`);
    return url.origin;
  });
  return { development, allowedOrigins };
}

/** Problems that stop this deployment from using `pi_model` (validation plus endpoint policy). */
export function modelProblems(piModel: unknown, policy: ModelPolicy): string[] {
  const problems = validatePiModel(piModel, { allowDevelopment: policy.development });
  if (problems.length > 0) return problems;
  const model = piModel as CatalogPiModel;
  if (model.api === DEVELOPMENT_API) return [];
  if (policy.allowedOrigins) {
    const origin = new URL(String(model.baseUrl)).origin;
    if (!policy.allowedOrigins.includes(origin)) return [`endpoint ${origin} is not in this deployment's approved endpoints (MODEL_ENDPOINT_ALLOWLIST)`];
  }
  return [];
}

export const SECRET_REF = /^(none|env:MODEL_SECRET_[A-Z0-9_]{1,100})$/;

/** Sent as the key for `secret_ref: none`; it is not a secret. */
export const KEYLESS_PLACEHOLDER = "keyless";

/** Problems with a secret reference for a given provider. */
export function secretRefProblems(ref: string, provider: unknown): string[] {
  if (!SECRET_REF.test(ref)) return ["secret_ref must be `env:MODEL_SECRET_<NAME>` or `none`"];
  // pi-ai's Anthropic adapter falls back to ambient ANTHROPIC_* credentials when given no key: never allow that.
  if (ref === "none" && provider === "anthropic") return ["secret_ref `none` is not allowed for provider anthropic"];
  return [];
}

/**
 * The key for one provider request. Errors never name the reference or the value: they reach logs and run events.
 */
export function resolveSecret(ref: string, env: NodeJS.ProcessEnv = process.env): string {
  if (ref === "none") return KEYLESS_PLACEHOLDER;
  const m = /^env:(MODEL_SECRET_[A-Z0-9_]{1,100})$/.exec(ref);
  if (!m) throw new Error("the model's secret reference is invalid");
  const value = env[m[1]!]?.trim();
  if (!value) throw new Error("the model's secret is not configured in the agent-worker");
  if (value.length < 8) throw new Error("the model's secret is too short to be a real key");
  return value;
}
