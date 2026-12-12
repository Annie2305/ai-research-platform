import { loadModelPolicy, type ModelPolicy } from "../catalog/model-policy.ts";
import { AgentRuntimeConfigError, parseProviderAttribution, type ProviderAttribution } from "@arp/agent-runtime";
import { ConfigError } from "../config.ts";
import { loadPythonConfig, type PythonConfig } from "../python/config.ts";

/**
 * agent-worker configuration, read once at startup. Invalid configuration stops the process (exit 78) before it
 * connects to anything.
 *
 * - `AGENT_PROVIDER_ATTRIBUTION` is required, `none` or `pi-default`, with no implicit default (pi-integration §4.1,
 *   ADR-012, open decision D-01).
 * - Ticket 10 runs only the scripted development model, so the worker refuses to start unless `DEPLOYMENT_ENV` is
 *   `local` or `ci`. Ticket 13 replaces this with models from the approved catalogue.
 */
export interface WorkerConfig {
  deploymentEnv: string;
  databaseUrl: string;
  redisUrl: string;
  attribution: ProviderAttribution;
  /** Runs one worker process executes at once (one Pi `Agent` each; spike S-1a). */
  concurrency: number;
  /** How long a finished run's event stream stays replayable (ADR-008 grace period). */
  eventsRetentionSeconds: number;
  /** A running run's lease; renewed every third of it. An expired lease means worker_lost (ticket 11). */
  leaseSeconds: number;
  /** Delay before each scripted stream event, so tokens visibly stream. */
  devStreamDelayMs: number;
  /** Optional blocking mock-tool delay for cancellation and worker-loss integration tests. */
  devToolDelayMs: number;
  modelPolicy: ModelPolicy;
  /** `run_python` settings (PYTHON_*, shared with the job-worker), checked at startup (ticket 27). */
  python: PythonConfig;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new ConfigError(`${name} must be an integer >= ${min} (got ${raw}).`);
  return n;
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  let attribution: ProviderAttribution;
  try {
    attribution = parseProviderAttribution(env.AGENT_PROVIDER_ATTRIBUTION);
  } catch (e) {
    if (e instanceof AgentRuntimeConfigError) throw new ConfigError(e.message);
    throw e;
  }
  const deploymentEnv = env.DEPLOYMENT_ENV?.trim() ?? "";
  // Outside local and ci this requires MODEL_ENDPOINT_ALLOWLIST (internal endpoints only), and the scripted
  // development model is refused (ticket 13).
  const modelPolicy = loadModelPolicy(env);
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is required.");
  const redisUrl = env.REDIS_URL?.trim();
  if (!redisUrl) throw new ConfigError("REDIS_URL is required.");
  return {
    deploymentEnv,
    databaseUrl,
    redisUrl,
    attribution,
    concurrency: positiveInt(env, "AGENT_WORKER_CONCURRENCY", 4),
    eventsRetentionSeconds: positiveInt(env, "RUN_EVENTS_RETENTION_SECONDS", 3600),
    leaseSeconds: positiveInt(env, "RUN_LEASE_SECONDS", 30, 3),
    devStreamDelayMs: positiveInt(env, "AGENT_DEV_STREAM_DELAY_MS", 25, 0),
    devToolDelayMs: positiveInt(env, "AGENT_DEV_TOOL_DELAY_MS", 0, 0),
    modelPolicy,
    python: loadPythonConfig(env),
  };
}
