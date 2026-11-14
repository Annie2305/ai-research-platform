/**
 * Catalogue models bound to real providers (pi-integration §4, R-07, ticket 13).
 *
 * A catalogue entry stores a complete pi-ai `Model` (`pi_model`). `createProviderModel` binds it to the `streamSimple`
 * of exactly one pi-ai API adapter, chosen by `pi_model.api`; `setDefaultStreamFn` is never used. The API key is
 * resolved per request through `apiKey()` and never cached here.
 *
 * Provider retries: a request that fails before any output (for example HTTP 500 or 429) is retried by pi-ai up to
 * `maxRetries` times. That is a transport retry of one model request, not a retry of the agent run (AR-6.5a forbids
 * those): nothing has been streamed, executed or persisted for that request yet.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as anthropicMessages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as googleGenerativeAi } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as openaiCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as openaiResponses } from "@earendil-works/pi-ai/api/openai-responses";
import type { AgentModel } from "./model.ts";

type AdapterStream = (model: Model<Api>, context: Parameters<StreamFn>[1], options?: SimpleStreamOptions) => ReturnType<StreamFn>;

/** The pi-ai APIs the platform can bind to. `openai-completions` also covers OpenAI-compatible internal gateways. */
const ADAPTERS: Record<string, AdapterStream> = {
  "anthropic-messages": anthropicMessages as unknown as AdapterStream,
  "google-generative-ai": googleGenerativeAi as unknown as AdapterStream,
  "openai-completions": openaiCompletions as unknown as AdapterStream,
  "openai-responses": openaiResponses as unknown as AdapterStream,
};

export const SUPPORTED_PROVIDER_APIS: readonly string[] = Object.keys(ADAPTERS);

/** The scripted development provider: local and CI only, never a real endpoint. */
export const DEVELOPMENT_API = "scripted";

export interface ProviderModelOptions {
  /** Resolves the catalogue entry's secret for one request (a placeholder for a keyless gateway). */
  apiKey: () => string;
  /** Transport retries before any output; default 3 (some hosted models fail ~40% of first attempts with HTTP 500). */
  maxRetries?: number;
  /** Per-request timeout; default 120 s. */
  timeoutMs?: number;
  /** Output cap from the snapshot (`max_output_tokens`), at most the model's `maxTokens`. */
  maxOutputTokens?: number;
}

/** `pi_model` as stored in the catalogue (plain JSON; Pi types stay inside this package). Validate first. */
export type CatalogPiModel = Record<string, unknown>;

export function createProviderModel(stored: CatalogPiModel, options: ProviderModelOptions): AgentModel {
  const piModel = stored as unknown as Model<Api>;
  const adapter = ADAPTERS[piModel.api];
  if (!adapter) throw new Error(`Unsupported provider API "${piModel.api}"`);
  const model: Model<Api> = {
    ...piModel,
    maxTokens: Math.min(piModel.maxTokens, options.maxOutputTokens ?? piModel.maxTokens),
  };
  const streamFn: StreamFn = (m, context, streamOptions) =>
    adapter(m, context, {
      ...streamOptions,
      apiKey: options.apiKey(),
      maxRetries: options.maxRetries ?? 3,
      timeoutMs: options.timeoutMs ?? 120_000,
    });
  return { model, streamFn, contextWindow: model.contextWindow, id: `${model.provider}/${model.id}` };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const positiveInt = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 0;
const nonNegative = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Checks that a value is a complete pi-ai 1.5.2 `Model` the platform can bind (data-model §3: validated on insert).
 * Returns the problems found; an empty list means valid. `allowDevelopment` admits the scripted provider.
 */
export function validatePiModel(value: unknown, { allowDevelopment = false } = {}): string[] {
  if (!isObject(value)) return ["pi_model must be an object"];
  const problems: string[] = [];
  for (const field of ["id", "name", "api", "provider"] as const) if (!nonEmpty(value[field])) problems.push(`pi_model.${field} is required`);
  const api = value.api;
  const development = api === DEVELOPMENT_API;
  if (development && !allowDevelopment) problems.push("the scripted development provider is allowed only in local and ci");
  if (typeof api === "string" && !development && !ADAPTERS[api]) problems.push(`pi_model.api must be one of ${SUPPORTED_PROVIDER_APIS.join(", ")}`);
  if (!development) {
    if (typeof value.baseUrl !== "string") problems.push("pi_model.baseUrl is required");
    else {
      try {
        const url = new URL(value.baseUrl);
        if (url.protocol !== "https:" && url.protocol !== "http:") problems.push("pi_model.baseUrl must be http(s)");
        if (url.username || url.password) problems.push("pi_model.baseUrl must not contain credentials");
        if (url.search) problems.push("pi_model.baseUrl must not contain a query string (keys belong in the secret store)");
      } catch {
        problems.push("pi_model.baseUrl must be a URL");
      }
    }
  }
  if (typeof value.reasoning !== "boolean") problems.push("pi_model.reasoning must be a boolean");
  if (!Array.isArray(value.input) || value.input.length === 0 || !value.input.every((i) => i === "text" || i === "image")) {
    problems.push('pi_model.input must be a non-empty list of "text" and "image"');
  }
  if (!positiveInt(value.contextWindow)) problems.push("pi_model.contextWindow must be a positive integer");
  if (!positiveInt(value.maxTokens)) problems.push("pi_model.maxTokens must be a positive integer");
  else if (positiveInt(value.contextWindow) && (value.maxTokens as number) >= (value.contextWindow as number)) {
    problems.push("pi_model.maxTokens must be smaller than contextWindow");
  }
  const cost = value.cost;
  if (!isObject(cost) || !["input", "output", "cacheRead", "cacheWrite"].every((k) => nonNegative(cost[k]))) {
    problems.push("pi_model.cost needs non-negative input, output, cacheRead and cacheWrite");
  }
  if (value.headers !== undefined) problems.push("pi_model.headers is not allowed (credentials belong in the secret store)");
  return problems;
}
