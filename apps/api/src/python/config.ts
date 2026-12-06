import { ConfigError } from "../config.ts";

/**
 * `run_python` settings shared by the agent-worker (the tool), the job-worker and the Sandbox Manager (agent-tools.md
 * › run_python, D-03; deployment.md). Every value is configuration with the documented default, so it can be retuned
 * for the company cluster; give every process the same values.
 */
export interface PythonConfig {
  /** `PYTHON_EXECUTION_ENABLED` (default true): false refuses every call with `tool_disabled` (RA-01 expiry). */
  enabled: boolean;
  /** `PYTHON_DEFAULT_JOB_TIMEOUT_S` (120): the wall-clock limit when neither the call nor the snapshot names one. */
  defaultTimeoutS: number;
  /** `PYTHON_MAX_JOB_TIMEOUT_S` (600): the largest `timeout_s` a call or snapshot may ask for. */
  maxTimeoutS: number;
  /** `PYTHON_QUEUE_WAIT_BUDGET_S` (120): the longest a job may stay queued before it ends with `queue_timeout`. */
  queueBudgetS: number;
  /** `PYTHON_COLLECTION_MARGIN_S` (60): staging, collection, validation and commit. */
  collectionMarginS: number;
  /** `PYTHON_CANCEL_GRACE_S` (10): how long a cancelled tool call waits for the job's terminal state. */
  cancelGraceS: number;
  /** `PYTHON_MAX_CONCURRENT_PER_WORKBENCH` (2): sandboxes per workbench; the job-worker queues the rest. */
  maxConcurrentPerWorkbench: number;
  /**
   * `PYTHON_MAX_CONCURRENT_EXECUTIONS` (4, the manager's platform-wide cap): the job-worker sends no more than this many
   * at once, and holds at most this many staged bundles or downloaded results in memory at once.
   */
  maxConcurrentExecutions: number;
}

export const PYTHON_DEFAULTS: PythonConfig = {
  enabled: true, defaultTimeoutS: 120, maxTimeoutS: 600, queueBudgetS: 120, collectionMarginS: 60, cancelGraceS: 10, maxConcurrentPerWorkbench: 2, maxConcurrentExecutions: 4,
};

/** Code larger than this is refused before anything is recorded (agent-tools.md: ≤ 64 KiB; `SANDBOX_CODE_MAX_BYTES`). */
export const PYTHON_CODE_MAX_BYTES = 64 * 1024;
/** A script tool call's arguments file (`/input/.platform/args.json`): the manager takes it within its code limit. */
export const PYTHON_ARGS_MAX_BYTES = PYTHON_CODE_MAX_BYTES;
/** agent-tools.md input constraints: at most 20 inputs, 256 MiB in total. */
export const PYTHON_MAX_INPUTS = 20;
export const PYTHON_MAX_INPUT_BYTES = 256 * 1024 * 1024;

export function loadPythonConfig(env: NodeJS.ProcessEnv = process.env): PythonConfig {
  const int = (name: string, fallback: number, min = 1) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min) throw new ConfigError(`${name} must be an integer ≥ ${min} (got ${raw}).`);
    return n;
  };
  const flag = env.PYTHON_EXECUTION_ENABLED?.trim().toLowerCase();
  if (flag && !["true", "false"].includes(flag)) throw new ConfigError("PYTHON_EXECUTION_ENABLED must be true or false.");
  const config: PythonConfig = {
    enabled: flag !== "false",
    defaultTimeoutS: int("PYTHON_DEFAULT_JOB_TIMEOUT_S", PYTHON_DEFAULTS.defaultTimeoutS),
    maxTimeoutS: int("PYTHON_MAX_JOB_TIMEOUT_S", PYTHON_DEFAULTS.maxTimeoutS),
    queueBudgetS: int("PYTHON_QUEUE_WAIT_BUDGET_S", PYTHON_DEFAULTS.queueBudgetS),
    collectionMarginS: int("PYTHON_COLLECTION_MARGIN_S", PYTHON_DEFAULTS.collectionMarginS),
    cancelGraceS: int("PYTHON_CANCEL_GRACE_S", PYTHON_DEFAULTS.cancelGraceS, 0),
    maxConcurrentPerWorkbench: int("PYTHON_MAX_CONCURRENT_PER_WORKBENCH", PYTHON_DEFAULTS.maxConcurrentPerWorkbench),
    maxConcurrentExecutions: int("PYTHON_MAX_CONCURRENT_EXECUTIONS", PYTHON_DEFAULTS.maxConcurrentExecutions),
  };
  if (config.defaultTimeoutS > config.maxTimeoutS) throw new ConfigError("PYTHON_DEFAULT_JOB_TIMEOUT_S must not exceed PYTHON_MAX_JOB_TIMEOUT_S.");
  return config;
}

/**
 * agent-tools.md: `tool_timeout` = queue budget + job timeout + collection margin, so it is always strictly greater
 * than the job timeout (both budgets are at least 1 s): the tool returns because the job ended, never because it gave up.
 */
export function toolTimeoutS(config: Pick<PythonConfig, "queueBudgetS" | "collectionMarginS">, jobTimeoutS: number): number {
  return config.queueBudgetS + jobTimeoutS + config.collectionMarginS;
}
