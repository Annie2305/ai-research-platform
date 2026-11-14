import { createDevelopmentModel, createProviderModel, DEVELOPMENT_API, renderSystemPrompt, type PlatformTool } from "@arp/agent-runtime";
import type pg from "pg";
import { loadRunConfiguration, RunConfigError } from "../agent-config/agent-config.ts";
import { builtinTool } from "../catalog/builtin-tools.ts";
import { KEYLESS_PLACEHOLDER, resolveSecret, secretRefProblems, type ModelPolicy } from "../catalog/model-policy.ts";
import { MOCK_TOOL_ID } from "./mock-tool.ts";
import type { ResolvedRun, RunResolver } from "./runner.ts";

/** The platform base prompt (AR-5.4): first in every system prompt, before skills and workbench instructions. */
export const PLATFORM_BASE_PROMPT =
  "You are the AI Research Platform agent working inside one research workbench. Use only the tools you are given, " +
  "say when a tool fails or a result is uncertain, and never invent data, files or results.";

export interface SnapshotResolverOptions {
  pool: pg.Pool;
  policy: ModelPolicy;
  /** Where `env:` secret references resolve. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Development model pacing (local and CI). */
  devStreamDelayMs?: number;
  /** Development knob for the mock tool. */
  devToolDelayMs?: number;
}

/**
 * Builds a run from its own snapshot (ADR-014): the catalogue entry it references, bound to one provider, the exact
 * tool versions it enabled, and its skills rendered into the system prompt (ADR-021). Anything that doesn't resolve
 * throws `RunConfigError`, so the run fails with `config_invalid`; nothing ever falls back to another model.
 */
export function snapshotResolver(options: SnapshotResolverOptions): RunResolver {
  const env = options.env ?? process.env;
  return async (run): Promise<ResolvedRun> => {
    const config = await loadRunConfiguration(options.pool, options.policy, run.agent_config_version_id);
    const { snapshot, entry } = config;

    const tools: PlatformTool[] = snapshot.tools.map((t) => {
      const tool = builtinTool(t.tool_id, t.version, { mockDelayMs: options.devToolDelayMs ?? 0 });
      if (!tool) throw new RunConfigError(`tool ${t.tool_id} ${t.version} has no implementation in this worker`);
      return tool;
    });

    const secrets: string[] = [];
    let model;
    if (entry.pi_model.api === DEVELOPMENT_API) {
      model = createDevelopmentModel({ toolName: MOCK_TOOL_ID, delayMs: options.devStreamDelayMs ?? 25 });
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

    const systemPrompt = renderSystemPrompt({
      basePrompt: PLATFORM_BASE_PROMPT,
      skills: config.skills,
      ...(snapshot.parameters.workbench_prompt ? { workbenchPrompt: snapshot.parameters.workbench_prompt } : {}),
    });
    return {
      model,
      tools,
      systemPrompt,
      ...(snapshot.parameters.thinking_level ? { thinkingLevel: snapshot.parameters.thinking_level } : {}),
      secrets,
    };
  };
}
