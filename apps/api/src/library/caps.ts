import { ConfigError } from "../config.ts";

/** D-09 defaults are deployment settings, shared by API validation and worker resolution. */
export interface LibraryCaps {
  promptMaxBytes: number;
  systemMaxBytes: number;
  toolsMax: number;
  itemsMax: number;
}

export function loadLibraryCaps(env: NodeJS.ProcessEnv = process.env): LibraryCaps {
  const positive = (name: string, fallback: number) => {
    if (env[name] === undefined) return fallback;
    const raw = env[name]!.trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
      throw new ConfigError(`${name} must be a positive safe integer`);
    }
    return value;
  };
  return {
    promptMaxBytes: positive("LIBRARY_PROMPT_MAX_BYTES", 8 * 1024),
    systemMaxBytes: positive("LIBRARY_SYSTEM_MAX_BYTES", 96 * 1024),
    toolsMax: positive("LIBRARY_MAX_TOOLS", 32),
    itemsMax: positive("LIBRARY_MAX_WORKBENCH_ITEMS", 100),
  };
}
