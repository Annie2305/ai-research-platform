import { createDevelopmentModel, createProviderModel, DEVELOPMENT_API, type PlatformTool } from "@arp/agent-runtime";
import type pg from "pg";
import type { Redis } from "ioredis";
import { loadPythonConfig, type PythonConfig } from "../python/config.ts";
import { loadRunConfiguration, RunConfigError } from "../agent-config/agent-config.ts";
import { resolveTool } from "../catalog/tool-registry.ts";
import { KEYLESS_PLACEHOLDER, resolveSecret, secretRefProblems, type ModelPolicy } from "../catalog/model-policy.ts";
import { MOCK_TOOL_ID } from "./mock-tool.ts";
import type { ResolvedRun, RunResolver } from "./runner.ts";

export { PLATFORM_BASE_PROMPT } from "@arp/agent-runtime";
import { loadLibraryCaps, type LibraryCaps } from "../library/caps.ts";

export interface SnapshotResolverOptions {
  pool: pg.Pool;
  policy: ModelPolicy;
  /** Where `env:` secret references resolve. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  libraryCaps?: LibraryCaps;
  /** Development model pacing (local and CI). */
  devStreamDelayMs?: number;
  /** Development knob for the mock tool. */
  devToolDelayMs?: number;
  /** `run_python` (ticket 27): Redis for the job-worker's terminal notification, and the shared PYTHON_* settings. */
  redis?: Redis;
  python?: PythonConfig;
}

/**
 * Builds a run from its own snapshot (ADR-014): the catalogue entry it references, bound to one provider, the exact
 * tool versions it enabled, and its skills rendered into the system prompt (ADR-021). Anything that doesn't resolve
 * throws `RunConfigError`, so the run fails with `config_invalid`; nothing ever falls back to another model.
 */
export function snapshotResolver(options: SnapshotResolverOptions): RunResolver {
  const env = options.env ?? process.env;
  return async (run): Promise<ResolvedRun> => {
    const config = await loadRunConfiguration(options.pool, options.policy, run.agent_config_version_id, options.libraryCaps ?? loadLibraryCaps(env));
    const { snapshot, entry } = config;

    // One context per run: its file tools share the versions this run has verified (ticket 47).
    const context = { userId: run.user_id, workbenchId: run.workbench_id, runId: run.id, verifiedVersions: new Set<string>() };
    const python = {
      config: options.python ?? loadPythonConfig(env),
      ...(snapshot.limits?.python?.job_timeout_s !== undefined ? { snapshotTimeoutS: snapshot.limits.python.job_timeout_s } : {}),
      ...(options.redis ? { redis: options.redis } : {}),
    };
    const tools: PlatformTool[] = await Promise.all(snapshot.tools.map((t) => resolveTool(options.pool, t, context, { mockDelayMs: options.devToolDelayMs ?? 0, python })));

    const secrets: string[] = [];
    let model;
    if (entry.pi_model.api === DEVELOPMENT_API) {
      // With read_file enabled, the script reads a message's first attachment instead (ticket 43).
      const readToolName = tools.some((t) => t.name === "read_file") ? "read_file" : undefined;
      // With run_python enabled too, an attached CSV is then analysed with fixed code (ticket 27, AC-15 E2E).
      const pythonToolName = readToolName && tools.some((t) => t.name === "run_python") ? "run_python" : undefined;
      model = createDevelopmentModel({ toolName: MOCK_TOOL_ID, delayMs: options.devStreamDelayMs ?? 25, ...(readToolName ? { readToolName } : {}), ...(pythonToolName ? { pythonToolName } : {}) });
    } else {
      // Resolve once now so a missing secret fails the run up front; the provider call resolves it again per request.
      const refProblems = secretRefProblems(entry.secret_ref, entry.pi_model.provider);
      if (refProblems.length) throw new RunConfigError(refProblems.join("; "));
      let key: string;
      try {
        key = resolveSecret(entry.secret_ref, env);
      } catch (e) {
        throw new RunConfigError((e as Error).message);
      }
      if (key !== KEYLESS_PLACEHOLDER) secrets.push(key);
      const maxOutputTokens = snapshot.parameters.max_output_tokens;
      model = createProviderModel(entry.pi_model, {
        apiKey: () => resolveSecret(entry.secret_ref, env),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
      });
    }

    const systemPrompt = config.systemPrompt;
    return {
      model,
      tools,
      systemPrompt,
      ...(snapshot.parameters.thinking_level ? { thinkingLevel: snapshot.parameters.thinking_level } : {}),
      secrets,
    };
  };
}
