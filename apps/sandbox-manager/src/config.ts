/**
 * Sandbox Manager configuration (ticket 26). Every limit comes from the environment with the D-03 defaults
 * (agent-tools.md › run_python), so it can be retuned per runtime; docs/architecture/deployment.md lists them.
 *
 * RA-01 C3: the manager's environment holds only its listen address, the token verifier, the sandbox image and limit
 * configuration. `loadConfig` refuses to start with any variable outside that allowlist.
 */

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export interface Limits {
  /** Wall-clock limit when a request names none (`PYTHON_DEFAULT_JOB_TIMEOUT_S`). */
  defaultTimeoutS: number;
  /** The largest `timeout_s` a request may ask for (`PYTHON_MAX_JOB_TIMEOUT_S`). */
  maxTimeoutS: number;
  cpus: number;
  /** Memory limit; swap is always equal to it (no swap). Tmpfs pages (/work, /output, /dev/shm) count against it. */
  memoryBytes: number;
  pids: number;
  /** One tmpfs for /work and /tmp together (/tmp is a symlink into /work). */
  scratchBytes: number;
  outputQuotaBytes: number;
  outputMaxFiles: number;
  outputMaxFileBytes: number;
  inputMaxFiles: number;
  inputMaxBytes: number;
  codeMaxBytes: number;
  /** Open-file limit (RLIMIT_NOFILE, soft = hard). */
  nofile: number;
  /** /dev/shm size (private IPC namespace). */
  shmBytes: number;
  /** Cap on the container log (stdout and stderr together, json-file max-size). */
  logMaxBytes: number;
  /** Concurrent sandboxes per workbench (`PYTHON_MAX_CONCURRENT_PER_WORKBENCH`). */
  maxConcurrentPerWorkbench: number;
  /** Concurrent sandboxes on this manager (`PYTHON_MAX_CONCURRENT_EXECUTIONS`). */
  maxConcurrent: number;
  /** Optional cpuset reservation for sandboxes (security-boundaries §4.1). */
  cpuset: string | null;
}

export interface Config {
  deploymentEnv: string;
  host: string;
  port: number;
  /** Hex SHA-256 of the job-worker's bearer token. The token itself is never given to the manager. */
  tokenSha256: string;
  socketPath: string;
  /** `name@sha256:…` or `sha256:…`; a tag only in local/ci, resolved to its image ID once at start. */
  image: string;
  stagingDir: string;
  /**
   * The Docker volume mounted at `stagingDir`; input sub-paths of it are mounted into sandboxes. Null: read from the
   * manager's own container at start (Compose names it `<project>_sandbox-staging`).
   */
  stagingVolume: string | null;
  /**
   * Label value scoping this manager's containers, volumes and staging directories, so its janitor reaps only its
   * own. Null: the manager's own container ID, unique per manager (a restart keeps it, so a restarted manager reaps
   * what its previous run left).
   */
  instance: string | null;
  /** Finished executions nobody deletes are destroyed after this long. */
  resultTtlS: number;
  janitorIntervalS: number;
  /**
   * Collecting a finished sandbox's logs and outputs is abandoned after this long (`sandbox_lost`). Default a third of
   * `PYTHON_COLLECTION_MARGIN_S`, at most half of it (see `loadConfig`).
   */
  collectionTimeoutS: number;
  /** Cap on staged inputs plus results kept until DELETE or the TTL; past it, new executions get 503. */
  stagingMaxBytes: number;
  limits: Limits;
}

/** The staging space one execution can use at most: its inputs and code, then its outputs and two logs. */
/** The most one execution can stage: inputs, main.py and a script call's args.json (each ≤ the code limit; ticket 36), outputs and two logs. */
export const reservationBytes = (l: Limits) => l.inputMaxBytes + 2 * l.codeMaxBytes + l.outputQuotaBytes + 2 * l.logMaxBytes;

export const DEFAULT_LIMITS: Limits = {
  defaultTimeoutS: 120,
  maxTimeoutS: 600,
  cpus: 2,
  memoryBytes: 4 * GiB,
  pids: 256,
  scratchBytes: 1 * GiB,
  outputQuotaBytes: 512 * MiB,
  outputMaxFiles: 50,
  outputMaxFileBytes: 100 * MiB,
  inputMaxFiles: 20,
  inputMaxBytes: 256 * MiB,
  codeMaxBytes: 64 * 1024,
  nofile: 1024,
  shmBytes: 64 * MiB,
  logMaxBytes: 1 * MiB,
  maxConcurrentPerWorkbench: 2,
  maxConcurrent: 4,
  cpuset: null,
};

/** Variable name for each limit; deployment.md lists them in this order. */
export const LIMIT_VARIABLES: Record<Exclude<keyof Limits, "cpuset">, string> = {
  defaultTimeoutS: "PYTHON_DEFAULT_JOB_TIMEOUT_S",
  maxTimeoutS: "PYTHON_MAX_JOB_TIMEOUT_S",
  cpus: "SANDBOX_CPUS",
  memoryBytes: "SANDBOX_MEMORY_BYTES",
  pids: "SANDBOX_PIDS_LIMIT",
  scratchBytes: "SANDBOX_SCRATCH_BYTES",
  outputQuotaBytes: "SANDBOX_OUTPUT_QUOTA_BYTES",
  outputMaxFiles: "SANDBOX_OUTPUT_MAX_FILES",
  outputMaxFileBytes: "SANDBOX_OUTPUT_MAX_FILE_BYTES",
  inputMaxFiles: "SANDBOX_INPUT_MAX_FILES",
  inputMaxBytes: "SANDBOX_INPUT_MAX_BYTES",
  codeMaxBytes: "SANDBOX_CODE_MAX_BYTES",
  nofile: "SANDBOX_NOFILE",
  shmBytes: "SANDBOX_SHM_BYTES",
  logMaxBytes: "SANDBOX_LOG_MAX_BYTES",
  maxConcurrentPerWorkbench: "PYTHON_MAX_CONCURRENT_PER_WORKBENCH",
  maxConcurrent: "PYTHON_MAX_CONCURRENT_EXECUTIONS",
};

/** The manager's own settings that aren't limits. */
const MANAGER_VARIABLES = [
  "DEPLOYMENT_ENV",
  "SANDBOX_MANAGER_HOST",
  "SANDBOX_MANAGER_PORT",
  "SANDBOX_MANAGER_TOKEN_SHA256",
  "SANDBOX_RUNTIME_SOCKET",
  "SANDBOX_IMAGE",
  "SANDBOX_STAGING_DIR",
  "SANDBOX_STAGING_VOLUME",
  "SANDBOX_STAGING_MAX_BYTES",
  "SANDBOX_INSTANCE",
  "SANDBOX_RESULT_TTL_S",
  "SANDBOX_JANITOR_INTERVAL_S",
  "SANDBOX_COLLECTION_TIMEOUT_S",
  "SANDBOX_CPUSET",
];
/** `run_python` settings the job-worker and tool also read (agent-tools.md); harmless here, so Compose may pass them. */
const SHARED_PYTHON_VARIABLES = ["PYTHON_QUEUE_WAIT_BUDGET_S", "PYTHON_COLLECTION_MARGIN_S", "PYTHON_CANCEL_GRACE_S", "PYTHON_EXECUTION_ENABLED"];
/** What the Node base image, the container runtime and a terminal set. */
const RUNTIME_VARIABLES = ["PATH", "PWD", "HOSTNAME", "HOME", "NODE_ENV", "NODE_VERSION", "YARN_VERSION", "TERM", "container"];
const ALLOWED_VARIABLES = new Set([...MANAGER_VARIABLES, ...SHARED_PYTHON_VARIABLES, ...RUNTIME_VARIABLES]);

export class ConfigError extends Error {}

/**
 * RA-01 C3 as an allowlist: the variables the manager may hold are its own settings and limits, the shared `run_python`
 * settings and the runtime's own (`PATH`, `HOSTNAME`, …). Anything else (a database URL, a storage key, a model
 * secret, the job-worker's token itself, an unknown `SANDBOX_*` name) is refused.
 */
export function unexpectedVariables(env: NodeJS.ProcessEnv): string[] {
  const allowed = new Set([...ALLOWED_VARIABLES, ...Object.values(LIMIT_VARIABLES)]);
  return Object.keys(env)
    .filter((name) => !allowed.has(name))
    .sort();
}

/**
 * Verifiers of tokens published in this repository (the synthetic Compose default). Accepted only in local/ci, like the
 * Mock Simulator's synthetic token: any other environment must rotate the token and its verifier together.
 */
export const KNOWN_DEV_VERIFIERS = new Set(["a10d5451529a46f7841542fa563c7bbfafcd694c1a70b943a4ed3daa02c393b6"]);



const isLocal = (deploymentEnv: string) => deploymentEnv === "local" || deploymentEnv === "ci";

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a positive integer, got "${raw}"`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new ConfigError(`${name} must be a positive integer, got "${raw}"`);
  return value;
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) throw new ConfigError(`${name} must be a positive number, got "${raw}"`);
  return Number(raw);
}

export function loadLimits(env: NodeJS.ProcessEnv): Limits {
  const d = DEFAULT_LIMITS;
  const v = LIMIT_VARIABLES;
  const limits: Limits = {
    defaultTimeoutS: positiveInt(env, v.defaultTimeoutS, d.defaultTimeoutS),
    maxTimeoutS: positiveInt(env, v.maxTimeoutS, d.maxTimeoutS),
    cpus: positiveNumber(env, v.cpus, d.cpus),
    memoryBytes: positiveInt(env, v.memoryBytes, d.memoryBytes),
    pids: positiveInt(env, v.pids, d.pids),
    scratchBytes: positiveInt(env, v.scratchBytes, d.scratchBytes),
    outputQuotaBytes: positiveInt(env, v.outputQuotaBytes, d.outputQuotaBytes),
    outputMaxFiles: positiveInt(env, v.outputMaxFiles, d.outputMaxFiles),
    outputMaxFileBytes: positiveInt(env, v.outputMaxFileBytes, d.outputMaxFileBytes),
    inputMaxFiles: positiveInt(env, v.inputMaxFiles, d.inputMaxFiles),
    inputMaxBytes: positiveInt(env, v.inputMaxBytes, d.inputMaxBytes),
    codeMaxBytes: positiveInt(env, v.codeMaxBytes, d.codeMaxBytes),
    nofile: positiveInt(env, v.nofile, d.nofile),
    shmBytes: positiveInt(env, v.shmBytes, d.shmBytes),
    logMaxBytes: positiveInt(env, v.logMaxBytes, d.logMaxBytes),
    maxConcurrentPerWorkbench: positiveInt(env, v.maxConcurrentPerWorkbench, d.maxConcurrentPerWorkbench),
    maxConcurrent: positiveInt(env, v.maxConcurrent, d.maxConcurrent),
    cpuset: env.SANDBOX_CPUSET ? env.SANDBOX_CPUSET : null,
  };
  if (limits.cpuset !== null && !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(limits.cpuset)) {
    throw new ConfigError(`SANDBOX_CPUSET must be a cpuset list such as "2-3", got "${limits.cpuset}"`);
  }
  if (limits.defaultTimeoutS > limits.maxTimeoutS) {
    throw new ConfigError(`${v.defaultTimeoutS} (${limits.defaultTimeoutS}) must not exceed ${v.maxTimeoutS} (${limits.maxTimeoutS})`);
  }
  if (limits.outputMaxFileBytes > limits.outputQuotaBytes) {
    throw new ConfigError(`${v.outputMaxFileBytes} must not exceed ${v.outputQuotaBytes}`);
  }
  // Tmpfs pages are charged to the sandbox's memory limit. If /work, /output and /dev/shm could together reach it,
  // filling the output would end as `oom` instead of `output_quota_exceeded`, so leave at least 256 MiB for Python.
  const tmpfs = limits.scratchBytes + limits.outputQuotaBytes + limits.shmBytes;
  if (limits.memoryBytes < tmpfs + 256 * MiB) {
    throw new ConfigError(
      `${v.memoryBytes} (${limits.memoryBytes}) must be at least ${v.scratchBytes} + ${v.outputQuotaBytes} + ${v.shmBytes} + 256 MiB (${tmpfs + 256 * MiB}): tmpfs pages count against the memory limit`,
    );
  }
  if (limits.maxConcurrentPerWorkbench > limits.maxConcurrent) {
    throw new ConfigError(`${v.maxConcurrentPerWorkbench} must not exceed ${v.maxConcurrent}`);
  }
  return limits;
}

export const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const DIGEST_REF = /^([a-z0-9][a-z0-9._\/:-]*@)?sha256:[a-f0-9]{64}$/;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const unexpected = unexpectedVariables(env);
  if (unexpected.length > 0) {
    throw new ConfigError(`refusing to start: the Sandbox Manager may hold only its own settings and no platform credentials (RA-01 C3), found ${unexpected.join(", ")}`);
  }
  const deploymentEnv = env.DEPLOYMENT_ENV;
  if (!deploymentEnv) throw new ConfigError("DEPLOYMENT_ENV is required");

  const tokenSha256 = (env.SANDBOX_MANAGER_TOKEN_SHA256 ?? "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(tokenSha256)) throw new ConfigError("SANDBOX_MANAGER_TOKEN_SHA256 must be the hex SHA-256 of the job-worker token");
  if (KNOWN_DEV_VERIFIERS.has(tokenSha256) && !isLocal(deploymentEnv)) {
    throw new ConfigError("SANDBOX_MANAGER_TOKEN_SHA256 is the published development verifier; outside local/ci rotate SANDBOX_MANAGER_TOKEN and its verifier together");
  }

  const image = env.SANDBOX_IMAGE ?? "";
  if (!image) throw new ConfigError("SANDBOX_IMAGE is required");
  if (!DIGEST_REF.test(image) && !isLocal(deploymentEnv)) {
    throw new ConfigError(`SANDBOX_IMAGE must be pinned by digest (name@sha256:… or sha256:…) outside local/ci, got "${image}"`);
  }

  const stagingVolume = env.SANDBOX_STAGING_VOLUME || null;
  if (stagingVolume !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(stagingVolume)) throw new ConfigError("SANDBOX_STAGING_VOLUME must name the Docker volume mounted at SANDBOX_STAGING_DIR");
  const instance = env.SANDBOX_INSTANCE || null;
  if (instance !== null && !INSTANCE.test(instance)) throw new ConfigError("SANDBOX_INSTANCE must match [A-Za-z0-9][A-Za-z0-9_.-]{0,62}");

  const limits = loadLimits(env);
  // Room for 16 executions at their largest (inputs, outputs, logs); finished results count until deleted.
  const stagingMaxBytes = positiveInt(env, "SANDBOX_STAGING_MAX_BYTES", 16 * reservationBytes(DEFAULT_LIMITS));
  if (stagingMaxBytes < reservationBytes(limits)) {
    throw new ConfigError(`SANDBOX_STAGING_MAX_BYTES (${stagingMaxBytes}) must hold at least one execution (${reservationBytes(limits)} bytes: inputs + code + arguments + output quota + logs)`);
  }
  // The job-worker's one collection margin (PYTHON_COLLECTION_MARGIN_S) covers the POST (at most half of it), this
  // collection and its own download and commit (ticket 28, closing ticket 27's timeline overrun): a collection allowed
  // more than half the margin could end the execution after the job's deadline, so it is refused at start.
  const marginS = positiveInt(env, "PYTHON_COLLECTION_MARGIN_S", 60);
  const collectionTimeoutS = positiveInt(env, "SANDBOX_COLLECTION_TIMEOUT_S", Math.max(1, Math.floor(marginS / 3)));
  if (collectionTimeoutS * 2 > marginS) {
    throw new ConfigError(`SANDBOX_COLLECTION_TIMEOUT_S (${collectionTimeoutS}) must be at most half of PYTHON_COLLECTION_MARGIN_S (${marginS}), because that margin also covers the job-worker's upload and its own download and commit: lower SANDBOX_COLLECTION_TIMEOUT_S to ${Math.floor(marginS / 2)} or less (or unset it to use ${Math.max(1, Math.floor(marginS / 3))}), or raise PYTHON_COLLECTION_MARGIN_S to ${collectionTimeoutS * 2} or more on every service`);
  }
  const port = positiveInt(env, "SANDBOX_MANAGER_PORT", 8080);
  if (port > 65535) throw new ConfigError("SANDBOX_MANAGER_PORT must be a TCP port");

  return {
    deploymentEnv,
    host: env.SANDBOX_MANAGER_HOST || "127.0.0.1",
    port,
    tokenSha256,
    socketPath: env.SANDBOX_RUNTIME_SOCKET || "/var/run/docker.sock",
    image,
    stagingDir: env.SANDBOX_STAGING_DIR || "/staging",
    stagingVolume,
    instance,
    resultTtlS: positiveInt(env, "SANDBOX_RESULT_TTL_S", 900),
    janitorIntervalS: positiveInt(env, "SANDBOX_JANITOR_INTERVAL_S", 60),
    collectionTimeoutS,
    stagingMaxBytes,
    limits,
  };
}

export const isDigestPinned = (image: string) => DIGEST_REF.test(image);
