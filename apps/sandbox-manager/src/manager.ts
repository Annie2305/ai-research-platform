/**
 * Execution lifecycle (ADR-016, security-boundaries §4). One execution = one sandbox container, one keeper container,
 * one output volume and one staging directory, all labelled with this manager's instance so the janitor can find
 * leftovers.
 *
 * Spike S-3 (ticket 26) settled the Compose mechanism:
 * - inputs: the manager writes them under `<staging>/<id>/input` on the `sandbox-staging` named volume, and the sandbox
 *   mounts that sub-path read-only at /input (volume sub-path mounts, Engine API 1.45+);
 * - outputs: a per-execution `local` volume of type tmpfs, `size=` the output quota, mounted at /output. The kernel
 *   enforces the quota (ENOSPC). A "keeper" container mounts the same volume read-only so the tmpfs outlives the
 *   sandbox; after the sandbox exits, the manager reads /output through the engine's archive API (from the keeper),
 *   validates it structurally within a logical-byte budget and copies accepted files to `<staging>/<id>/result/files`.
 *   Then the sandbox, keeper and volume are removed. The job-worker fetches the result and deletes the execution.
 *
 * Ownership: one manager per staging volume and engine. Its instance is its container ID unless configured; every
 * container and volume it creates carries that instance and the execution ID as labels, and every staging directory an
 * `.owner` marker written before the directory gets its final name. Cleanup removes what carries this execution's
 * labels (so a create whose response was lost is found too), never a resource merely sharing a name. Every engine call
 * is bounded; kills and removals are retried until the engine confirms them; the concurrency slot, the staging charge
 * and completion are released only then.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { INSTANCE, reservationBytes, type Config, type Limits } from "./config.ts";
import { demux, Docker, DockerError, ENGINE_TIMEOUT_MS } from "./docker.ts";
import { collectOutputs, type AcceptedOutput, type RejectedOutput } from "./outputs.ts";
import { BundleError, openBundle, stageBundle } from "./bundle.ts";
import { DEFAULT_BACKOFF, killUntilStopped, retry, withTimeout, type Backoff } from "./retry.ts";
import { END_OF_ARCHIVE, entryHeader, entryPadding, readAll, readTar } from "./tar.ts";
// Type-only (erased at runtime, so the image needs no other workspace): responses match the contract.
import type { components } from "../../../packages/shared-types/src/generated/sandbox-manager.ts";

type ExecutionStatus = components["schemas"]["ExecutionStatus"];
type OutputManifest = components["schemas"]["OutputManifest"];

/** The engine operations the manager uses; `Docker` implements them, and unit tests use a double. */
export type Engine = Pick<
  Docker,
  "version" | "inspect" | "inspectImage" | "createContainer" | "start" | "wait" | "logs" | "archive" | "exec" | "kill" | "running" | "remove" | "listContainers" | "createVolume" | "inspectVolume" | "removeVolume" | "listVolumes"
>;

const MiB = 1024 * 1024;
export const SANDBOX_UID = "65534:65534";
/** The sandbox's whole environment (security-boundaries §4.1). The image adds PATH and LANG only. */
export const SANDBOX_ENV = ["HOME=/work", "MPLBACKEND=Agg", "PYTHONDONTWRITEBYTECODE=1"];
export const LABEL = "arp.sandbox";
export const LABEL_INSTANCE = "arp.sandbox.instance";
export const LABEL_SCOPE = "arp.sandbox.scope";
export const LABEL_EXECUTION = "arp.sandbox.execution";
export const LABEL_ROLE = "arp.sandbox.role";
export const OWNER_MARKER = ".owner";
const TMP_PREFIX = ".tmp-";
/** Fixed internals (deployment.md): the keeper's own limits and the output volume's inode budget. */
const KEEPER = { memoryBytes: 64 * MiB, pids: 16, nanoCpus: 250_000_000 };
const outputInodes = (l: Limits) => l.outputMaxFiles * 4 + 64;
/** A deadline missed by this much (the timer didn't fire, or the kill failed) is enforced by the janitor. */
const DEADLINE_GRACE_MS = 10_000;
/**
 * Allowance for a wall-clock step inside the engine between its `StartedAt` and `FinishedAt` (about 100 ms at a time
 * under Colima) when the engine's run time decides an outcome, which it does only when no kill was sent (ticket 29; one
 * clock per comparison since ticket 50): on time up to this much past what the deadline allowed after `start` answered.
 */
const CLOCK_TOLERANCE_MS = 250;
/**
 * While a sandbox runs, its state is also read this often (fixed internal): a `wait` response that never arrives
 * (a dropped long poll) can't hold the execution, its slot and its result past the sandbox's actual end (ticket 28).
 */
const WAIT_POLL_MS = 5_000;
/** The deadline's state read is given this long; one that doesn't answer kills (fixed internal; ticket 28). */
const DEADLINE_INSPECT_MS = 2_000;
/** While a `start` is unanswered past the deadline, kills are retried with this longest gap (fixed internal). */
const START_KILL_MAX_GAP_MS = 500;
/** A kill, or the state read confirming it, is given this long, not the ordinary engine timeout (fixed internal). */
const KILL_CALL_MS = 2_000;
/** A staging directory under construction (`acquireDir`): the prefix and a UUID. */
const TMP_DIR = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type State = "created" | "running" | "exited" | "killed" | "failed_to_start";
export type KillReason = "timeout" | "cancelled" | "oom" | "internal_error";
export type FailureCode = "nonzero_exit" | "timeout" | "oom" | "output_quota_exceeded" | "cancelled" | "sandbox_lost";

export interface Environment {
  image_digest: string;
  python_version: string;
  package_manifest_sha256: string;
}

export interface ManagerOptions {
  /** Bound on every engine call that isn't `wait` or a collection read (fixed internal ENGINE_TIMEOUT_MS). */
  engineTimeoutMs?: number;
  backoff?: Backoff;
  /** How often a running sandbox's state is read besides the `wait` long poll (default WAIT_POLL_MS). */
  waitPollMs?: number;
  /** Bound on the deadline's state read (default DEADLINE_INSPECT_MS). */
  deadlineInspectMs?: number;
  /** Bound on each kill and its confirming state read (default KILL_CALL_MS). */
  killCallMs?: number;
}

interface Result {
  accepted: AcceptedOutput[];
  rejected: RejectedOutput[];
  stdoutBytes: number;
  stderrBytes: number;
  outputsCollected: boolean;
}

interface Execution {
  id: string;
  workbenchId: string;
  timeoutS: number;
  state: State;
  exitCode: number | null;
  killReason: KillReason | null;
  outputQuotaExceeded: boolean;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  /** Monotonic clock readings (ms); wall-clock steps (NTP after a host sleep) don't distort them. */
  deadlineMono: number | null;
  startedMono: number | null;
  finishedMono: number | null;
  deadlineTimer: NodeJS.Timeout | null;
  /** Counts toward the concurrency caps until its containers and volume are confirmed gone. */
  holdsSlot: boolean;
  /** Its containers, volume and staged inputs are confirmed gone. */
  cleaned: boolean;
  /** A kill asked for before the sandbox was started, and why. */
  cancelRequested: boolean;
  pendingKill: KillReason | null;
  sandboxId: string | null;
  keeperId: string | null;
  /** Staging bytes charged against SANDBOX_STAGING_MAX_BYTES, until the bytes are actually removed. */
  inputBytes: number;
  resultBytes: number;
  error: string | null;
  result: Result | null;
  killing: Promise<boolean> | null;
  releasing: Promise<boolean> | null;
  /** The DELETE in progress: a concurrent DELETE joins it instead of racing it (ticket 28). */
  deleting: Promise<void> | null;
  /** Reads the sandbox's state now instead of at the next poll (set while `waitStopped` runs). */
  wakeWait?: () => void;
  /**
   * A kill was sent to a sandbox that might be running: seen running at its deadline, not readable then, or with its
   * `start` unanswered (ticket 50, M1 and review round 2 H1). Its kill reason is final whatever the kill's reply said, or
   * whether one arrived.
   */
  killSentToLive?: boolean;
  /** The deadline kill's confirmation was logged with its latency (ticket 50, item 1). */
  deadlineKillLogged?: boolean;
  /** The `start` call is sent and unanswered. */
  startPending?: boolean;
  /** The engine's `FinishedAt` showed it stopped by itself by its deadline: a late deadline callback changes nothing. */
  finishedInTime?: boolean;
  /** A kill reached the sandbox while it ran (the engine signalled a running container): its reason is final (ticket 29). */
  killHitRunning?: boolean;
  /** Kills retried while `start` is unanswered past the deadline. */
  startKiller?: Promise<void> | null;
  collectAbort: AbortController | null;
  /** Settles once the execution is terminal and cleaned. */
  done: Promise<void>;
  resolveDone: () => void;
}

export class ManagerError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryable = false) {
    super(message);
  }
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const isTerminal = (s: State) => s === "exited" || s === "killed" || s === "failed_to_start";
const exists = async (path: string) => (await stat(path).catch(() => null)) !== null;

/** Iterates `source` but rejects as soon as `signal` fires, even while a read is pending. */
async function* bounded<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  aborted.catch(() => undefined);
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    void Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
}

export class SandboxManager {
  private readonly executions = new Map<string, Execution>();
  /** Temporary staging directories being created right now (the janitor leaves them alone). */
  private readonly acquiring = new Set<string>();
  private imageId = "";
  environment: Environment | null = null;
  private janitorTimer: NodeJS.Timeout | null = null;
  instance = "";
  private scope = "standalone";
  private stagingVolume = "";
  private readonly limits: Limits;
  private readonly engineTimeoutMs: number;
  private readonly backoff: Backoff;
  private readonly waitPollMs: number;
  private readonly deadlineInspectMs: number;
  private readonly killCallMs: number;

  constructor(
    private readonly config: Config,
    private readonly docker: Engine = new Docker(config.socketPath),
    private readonly log: (msg: string, fields?: Record<string, unknown>) => void = () => {},
    options: ManagerOptions = {},
  ) {
    this.limits = config.limits;
    this.engineTimeoutMs = options.engineTimeoutMs ?? ENGINE_TIMEOUT_MS;
    this.backoff = options.backoff ?? { ...DEFAULT_BACKOFF, attemptTimeoutMs: this.engineTimeoutMs * 3 + 1_000 };
    this.waitPollMs = options.waitPollMs ?? WAIT_POLL_MS;
    this.deadlineInspectMs = options.deadlineInspectMs ?? DEADLINE_INSPECT_MS;
    this.killCallMs = options.killCallMs ?? KILL_CALL_MS;
  }

  /** Every engine call (but `wait` and collection reads) goes through here: a call that never settles fails. */
  private call<T>(what: string, fn: () => Promise<T>): Promise<T> {
    return withTimeout(fn(), this.engineTimeoutMs, `engine call ${what}`);
  }

  private names(id: string) {
    const base = `arp-sbx-${this.instance.slice(0, 12)}-${id}`;
    return { sandbox: base, keeper: `${base}-keeper`, volume: `${base}-output`, dir: join(this.config.stagingDir, id) };
  }

  private labels(id: string, role: string) {
    return { [LABEL]: "1", [LABEL_INSTANCE]: this.instance, [LABEL_SCOPE]: this.scope, [LABEL_EXECUTION]: id, [LABEL_ROLE]: role };
  }

  private executionFilter(id: string) {
    return [`${LABEL_INSTANCE}=${this.instance}`, `${LABEL_EXECUTION}=${id}`];
  }

  /**
   * Creates `<staging>/<name>` exclusively, with its owner marker already inside: the directory is built under a
   * temporary name and renamed into place. A name that already exists is a 409 and is left untouched.
   */
  private async acquireDir(name: string): Promise<string> {
    const target = join(this.config.stagingDir, name);
    if (await exists(target)) throw new ManagerError(409, "conflict", `a staging directory for ${name} already exists`);
    const tmpName = `${TMP_PREFIX}${randomUUID()}`;
    const tmp = join(this.config.stagingDir, tmpName);
    this.acquiring.add(tmpName);
    try {
      await mkdir(tmp, { mode: 0o755 });
      await writeFile(join(tmp, OWNER_MARKER), this.instance, { mode: 0o600 });
      // One manager per staging volume (deployment.md), and the execution ID is reserved in memory, so nothing else
      // creates this name between the check and the rename.
      if (await exists(target)) throw new ManagerError(409, "conflict", `a staging directory for ${name} already exists`);
      await rename(tmp, target);
      return target;
    } catch (e) {
      await rm(tmp, { recursive: true, force: true });
      throw e;
    } finally {
      this.acquiring.delete(tmpName);
    }
  }

  // ---- Start-up ----

  /**
   * Checks the engine and finds this manager's identity; then, before anything that could fail on a full staging
   * volume or a missing image, kills and removes the sandboxes and keepers it (as the same container) left running.
   * Then it pins the image, proves the staging mount, and only then reaps its staging directories.
   */
  async start(): Promise<void> {
    const version = await this.call("version", () => this.docker.version());
    if (Number(version.ApiVersion) < Number("1.45")) throw new Error(`container engine API ${version.ApiVersion} is older than 1.45 (volume sub-path mounts, spike S-3)`);
    await this.discover();
    await this.reapEngine(true);
    await this.pinImage();
    await this.selfCheck();
    await this.reapStaging(true);
    this.janitorTimer = setInterval(() => {
      this.reap().catch((e) => this.log("janitor failed", { error: String(e) }));
    }, this.config.janitorIntervalS * 1000);
    this.janitorTimer.unref();
  }

  /** The staging volume, instance and scope, from configuration or else from the manager's own container. */
  private async discover() {
    let volume = this.config.stagingVolume;
    let instance = this.config.instance;
    const self = await this.call("inspect self", () => this.docker.inspect(hostname())).catch(() => null);
    if (volume === null || instance === null) {
      if (!self) throw new Error("set SANDBOX_STAGING_VOLUME and SANDBOX_INSTANCE, or run the manager in a container whose hostname is its ID");
      volume ??= self.Mounts.find((m) => m.Type === "volume" && m.Destination === this.config.stagingDir)?.Name ?? null;
      if (volume === null) throw new Error(`no volume is mounted at ${this.config.stagingDir}; mount the staging volume there or set SANDBOX_STAGING_VOLUME`);
      // The container ID: unique per manager, and kept across restarts of the same container.
      instance ??= self.Id;
    }
    if (!INSTANCE.test(instance) && !CONTAINER_ID.test(instance)) throw new Error(`invalid instance ${instance}; set SANDBOX_INSTANCE`);
    this.stagingVolume = volume;
    this.instance = instance;
    this.scope = (self?.Config.Labels?.["com.docker.compose.project"] ?? "standalone").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 63);
    this.log("identity", { volume, instance, scope: this.scope, dir: this.config.stagingDir });
  }

  private async pinImage() {
    const image = await this.call("inspect image", () => this.docker.inspectImage(this.config.image)).catch((e) => {
      throw new Error(`sandbox image ${this.config.image} is not present on the engine (it is pre-pulled, never pulled at execution time): ${String(e)}`);
    });
    this.imageId = image.Id;
    const pinned = /@(sha256:[a-f0-9]{64})$/.exec(this.config.image)?.[1];
    const repoDigest = image.RepoDigests?.[0] ? /@(sha256:[a-f0-9]{64})$/.exec(image.RepoDigests[0])?.[1] : undefined;
    const imageDigest = pinned ?? repoDigest ?? image.Id;

    // Read the image's own record of its Python version and package manifest from a never-started container.
    const name = `arp-sbx-${this.instance.slice(0, 12)}-probe-${randomUUID()}`;
    const id = await this.call("create probe", () =>
      this.docker.createContainer(name, { Image: this.imageId, Cmd: ["true"], NetworkDisabled: true, Labels: this.labels("probe", "probe"), HostConfig: { NetworkMode: "none" } }),
    );
    try {
      const signal = AbortSignal.timeout(this.engineTimeoutMs);
      const res = await this.call("archive probe", () => this.docker.archive(id, "/opt/arp", { signal }));
      const files: Record<string, Buffer> = {};
      for await (const { entry, body } of readTar(bounded(res, signal))) {
        if (entry.type === "file" && (entry.name === "arp/package-manifest.txt" || entry.name === "arp/python-version")) files[entry.name] = await readAll(body, MiB);
      }
      const manifest = files["arp/package-manifest.txt"];
      const python = files["arp/python-version"];
      if (!manifest || !python) throw new Error("the sandbox image has no /opt/arp/package-manifest.txt or /opt/arp/python-version");
      this.environment = {
        image_digest: imageDigest,
        python_version: python.toString("utf8").trim(),
        package_manifest_sha256: createHash("sha256").update(manifest).digest("hex"),
      };
    } finally {
      await this.call("remove probe", () => this.docker.remove(id)).catch(() => undefined);
    }
    this.log("sandbox image pinned", { image: this.config.image, image_id: this.imageId, ...this.environment });
  }

  /**
   * Proves the staging mount before anything in staging is deleted: a throwaway sandbox must read a file this manager
   * just wrote, through SANDBOX_STAGING_VOLUME. A wrong volume or directory fails here, touching nothing else.
   */
  private async selfCheck() {
    const id = `selfcheck-${randomUUID()}`;
    const dir = await this.acquireDir(id);
    const token = randomUUID();
    await mkdir(join(dir, "input"), { mode: 0o755 });
    await writeFile(join(dir, "input", "check"), token, { mode: 0o444 });
    let cid: string | null = null;
    try {
      cid = await this.call("create selfcheck", () =>
        this.docker.createContainer(`arp-sbx-${this.instance.slice(0, 12)}-${id}`, {
          Image: this.imageId,
          Entrypoint: [],
          Cmd: ["cat", "/input/check"],
          User: SANDBOX_UID,
          NetworkDisabled: true,
          Labels: this.labels(id, "selfcheck"),
          HostConfig: {
            ...this.hardening(),
            Memory: KEEPER.memoryBytes,
            MemorySwap: KEEPER.memoryBytes,
            PidsLimit: 8,
            Mounts: [{ Type: "volume", Source: this.stagingVolume, Target: "/input", ReadOnly: true, VolumeOptions: { Subpath: `${id}/input` } }],
            LogConfig: { Type: "json-file", Config: { "max-size": "64k", "max-file": "1" } },
          },
        }),
      );
      await this.call("start selfcheck", () => this.docker.start(cid!));
      const exit = await this.call("wait selfcheck", () => this.docker.wait(cid!));
      const signal = AbortSignal.timeout(this.engineTimeoutMs);
      const out = await demux(bounded(await this.call("logs selfcheck", () => this.docker.logs(cid!, { signal })), signal), 4096);
      if (exit.StatusCode !== 0 || out.stdout.toString("utf8") !== token) {
        throw new Error(`staging self-check failed: a sandbox could not read ${this.config.stagingDir} through volume ${this.stagingVolume}; mount that volume at SANDBOX_STAGING_DIR`);
      }
    } finally {
      if (cid) await this.call("remove selfcheck", () => this.docker.remove(cid!)).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }

  async stop(): Promise<void> {
    if (this.janitorTimer) clearInterval(this.janitorTimer);
    const all = [...this.executions.values()];
    for (const ex of all) this.requestKill(ex, "cancelled");
    await Promise.race([Promise.all(all.map((ex) => ex.done)), sleep(10_000)]);
  }

  // ---- Janitor ----

  /** Whether a labelled resource of another instance in this scope belongs to a manager container that no longer exists. */
  private async orphaned(labels: Record<string, string> | null | undefined, cache: Map<string, boolean>): Promise<boolean> {
    const owner = labels?.[LABEL_INSTANCE];
    if (!owner || owner === this.instance || labels?.[LABEL_SCOPE] !== this.scope || !CONTAINER_ID.test(owner)) return false;
    if (!cache.has(owner)) cache.set(owner, (await this.call("inspect owner", () => this.docker.running(owner))) === null);
    return cache.get(owner)!;
  }

  /**
   * Removes labelled containers and volumes of this instance that belong to no execution still holding resources
   * (all of them with `all`, at start), plus those of managers in this scope that no longer exist.
   */
  async reapEngine(all: boolean): Promise<{ containers: number; volumes: number }> {
    const counts = { containers: 0, volumes: 0 };
    const owned = (id: string | undefined) => !all && id !== undefined && this.executions.get(id)?.cleaned === false;
    const dead = new Map<string, boolean>();
    for (const c of await this.call("list containers", () => this.docker.listContainers([`${LABEL}=1`]))) {
      const mine = c.Labels[LABEL_INSTANCE] === this.instance;
      if (mine ? owned(c.Labels[LABEL_EXECUTION]) : !(await this.orphaned(c.Labels, dead))) continue;
      await this.call("remove container", () => this.docker.remove(c.Id));
      counts.containers++;
    }
    for (const v of await this.call("list volumes", () => this.docker.listVolumes([`${LABEL}=1`]))) {
      const mine = v.Labels?.[LABEL_INSTANCE] === this.instance;
      if (mine ? owned(v.Labels?.[LABEL_EXECUTION]) : !(await this.orphaned(v.Labels, dead))) continue;
      await this.call("remove volume", () => this.docker.removeVolume(v.Name));
      counts.volumes++;
    }
    if (counts.containers + counts.volumes > 0) this.log("reaped engine resources", counts);
    return counts;
  }

  /** Removes staging directories marked as this instance's (or a vanished manager's) that no execution uses. */
  async reapStaging(all: boolean): Promise<number> {
    let dirs = 0;
    const dead = new Map<string, boolean>();
    for (const entry of await readdir(this.config.stagingDir)) {
      if (this.acquiring.has(entry)) continue;
      if (!all && this.executions.has(entry)) continue;
      let markerMissing = false;
      const owner = await readFile(join(this.config.stagingDir, entry, OWNER_MARKER), "utf8").catch((e: NodeJS.ErrnoException) => {
        markerMissing = e.code === "ENOENT";
        return null;
      });
      if (owner === null) {
        // A temporary directory a crash left between its `mkdir` and its marker (ticket 28). Only at start (one manager
        // per staging volume; nothing is being acquired yet), only an empty directory with that name whose marker is
        // confirmed absent, and never recursively: anything else is left in place and logged.
        if (all && TMP_DIR.test(entry)) {
          if (markerMissing && (await this.removeEmptyDir(join(this.config.stagingDir, entry)))) dirs++;
          else this.log("left an unmarked temporary staging entry in place", { entry });
        }
        continue; // otherwise not created by a Sandbox Manager: never deleted
      }
      const ours = owner === this.instance || (await this.orphaned({ [LABEL_INSTANCE]: owner, [LABEL_SCOPE]: this.scope }, dead));
      if (!ours) continue;
      await rm(join(this.config.stagingDir, entry), { recursive: true, force: true });
      dirs++;
    }
    if (dirs > 0) this.log("reaped staging directories", { dirs });
    return dirs;
  }

  /** Removes `path` only if it is a directory (not a link) and empty; false when it isn't, or couldn't be removed. */
  private async removeEmptyDir(path: string): Promise<boolean> {
    try {
      if (!(await lstat(path)).isDirectory()) return false;
      await rmdir(path); // fails on a non-empty directory
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One janitor pass: leftovers on the engine and in staging, missed deadlines (also for executions still being
   * started), failed kills, cleanups the engine hasn't confirmed, and finished executions past SANDBOX_RESULT_TTL_S.
   */
  async reap(): Promise<void> {
    // Each phase on its own (ticket 50, m2): a leftover the engine refuses to remove, or a staging read that fails, must
    // never stop missed deadlines and unconfirmed kills below from being enforced.
    await this.reapEngine(false).catch((e) => this.log("janitor: engine leftovers not reaped", { error: String(e) }));
    await this.reapStaging(false).catch((e) => this.log("janitor: staging leftovers not reaped", { error: String(e) }));
    // Monotonic: a wall-clock step must neither expire results early nor keep them (ticket 50).
    const now = performance.now();
    const cutoff = now - this.config.resultTtlS * 1000;
    for (const ex of [...this.executions.values()]) {
      if (ex.state === "created" || (ex.state === "running" && ex.finishedMono === null)) {
        if (!ex.killReason && ex.deadlineMono !== null && ex.deadlineMono + DEADLINE_GRACE_MS < now) this.onDeadline(ex);
        else if (ex.killReason) this.ensureKilled(ex);
      } else if (isTerminal(ex.state) && !ex.cleaned) {
        void this.release(ex);
      } else if (ex.cleaned && ex.finishedMono !== null && ex.finishedMono < cutoff) {
        await this.destroy(ex.id).catch((e) => this.log("expiry failed", { execution_id: ex.id, error: String(e) }));
      }
    }
  }

  // ---- Operations ----

  /** Staging bytes charged now (staged inputs and kept results, or their reservations). */
  stagingInUse() {
    let total = 0;
    for (const ex of this.executions.values()) total += ex.inputBytes + ex.resultBytes;
    return total;
  }

  /** `POST /v1/executions`: stages the bundle and starts the sandbox. Idempotent on `execution_id`. */
  async create(body: AsyncIterable<Buffer | Uint8Array | string>): Promise<{ created: boolean; status: ExecutionStatus }> {
    const { spec, rest } = await openBundle(body, this.limits);
    const existing = this.executions.get(spec.executionId);
    if (existing) return { created: false, status: this.status(existing) };

    const inFlight = [...this.executions.values()].filter((e) => e.holdsSlot);
    if (inFlight.length >= this.limits.maxConcurrent) {
      throw new ManagerError(429, "capacity_exceeded", `at most ${this.limits.maxConcurrent} concurrent executions (PYTHON_MAX_CONCURRENT_EXECUTIONS)`, true);
    }
    if (inFlight.filter((e) => e.workbenchId === spec.workbenchId).length >= this.limits.maxConcurrentPerWorkbench) {
      throw new ManagerError(429, "capacity_exceeded", `at most ${this.limits.maxConcurrentPerWorkbench} concurrent executions per workbench (PYTHON_MAX_CONCURRENT_PER_WORKBENCH)`, true);
    }
    if (this.stagingInUse() + reservationBytes(this.limits) > this.config.stagingMaxBytes) {
      throw new ManagerError(503, "staging_full", "staging space is in use by unfinished or undeleted executions (SANDBOX_STAGING_MAX_BYTES)", true);
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const ex: Execution = {
      id: spec.executionId,
      workbenchId: spec.workbenchId,
      timeoutS: spec.timeoutS,
      state: "created",
      exitCode: null,
      killReason: null,
      outputQuotaExceeded: false,
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
      deadlineMono: null,
      startedMono: null,
      finishedMono: null,
      deadlineTimer: null,
      holdsSlot: true,
      cleaned: false,
      cancelRequested: false,
      pendingKill: null,
      sandboxId: null,
      keeperId: null,
      inputBytes: this.limits.inputMaxBytes + 2 * this.limits.codeMaxBytes, // inputs, main.py and args.json (reservationBytes)
      resultBytes: this.limits.outputQuotaBytes + 2 * this.limits.logMaxBytes,
      error: null,
      result: null,
      killing: null,
      releasing: null,
      deleting: null,
      collectAbort: null,
      done,
      resolveDone,
    };
    this.executions.set(ex.id, ex);
    let dir: string | null = null;
    try {
      dir = await this.acquireDir(ex.id);
      const staged = await stageBundle(rest, join(dir, "input"), this.limits);
      ex.inputBytes = staged.inputs.reduce((n, i) => n + i.size, 0) + this.limits.codeMaxBytes * (staged.args ? 2 : 1);
    } catch (e) {
      // Nothing exists on the engine yet. Remove only a directory this request created, then forget the execution.
      if (dir) await rm(dir, { recursive: true, force: true });
      if (this.executions.get(ex.id) === ex) this.executions.delete(ex.id);
      ex.resolveDone();
      throw e;
    }
    await this.launch(ex);
    if (ex.state === "running") void this.supervise(ex);
    return { created: true, status: this.status(ex) };
  }

  private hardening() {
    return {
      NetworkMode: "none",
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      IpcMode: "private",
      RestartPolicy: { Name: "no" },
    };
  }

  /** Creates the output volume, the keeper and the sandbox, and starts them. The deadline runs from before `start`. */
  private async launch(ex: Execution): Promise<void> {
    const n = this.names(ex.id);
    const l = this.limits;
    const checkCancel = () => {
      if (ex.cancelRequested) throw new ManagerError(409, "cancelled", "killed before start");
    };
    ex.deadlineMono = performance.now() + ex.timeoutS * 1000;
    ex.deadlineTimer = setTimeout(() => this.onDeadline(ex), ex.timeoutS * 1000);
    try {
      checkCancel();
      const volume = await this.call("create volume", () =>
        this.docker.createVolume(n.volume, {
          driverOpts: {
            type: "tmpfs",
            device: "tmpfs",
            o: `size=${l.outputQuotaBytes},nr_inodes=${outputInodes(l)},uid=65534,gid=65534,mode=0700,nosuid,nodev,noexec`,
          },
          labels: this.labels(ex.id, "output"),
        }),
      );
      // The engine returns an existing volume of the same name instead of failing: only ours if it names us.
      if (volume.Labels?.[LABEL_EXECUTION] !== ex.id || volume.Labels?.[LABEL_INSTANCE] !== this.instance || volume.Options?.type !== "tmpfs") {
        throw new Error(`volume ${n.volume} already exists and isn't this execution's; it is left untouched`);
      }
      checkCancel();
      ex.keeperId = await this.call("create keeper", () =>
        this.docker.createContainer(n.keeper, {
          Image: this.imageId,
          Entrypoint: [],
          Cmd: ["sleep", "infinity"],
          User: SANDBOX_UID,
          Env: [],
          Hostname: "keeper",
          NetworkDisabled: true,
          Labels: this.labels(ex.id, "keeper"),
          HostConfig: {
            ...this.hardening(),
            Memory: KEEPER.memoryBytes,
            MemorySwap: KEEPER.memoryBytes,
            PidsLimit: KEEPER.pids,
            NanoCpus: KEEPER.nanoCpus,
            Mounts: [{ Type: "volume", Source: n.volume, Target: "/output", ReadOnly: true, VolumeOptions: { NoCopy: true } }],
            LogConfig: { Type: "json-file", Config: { "max-size": "64k", "max-file": "1" } },
          },
        }),
      );
      await this.call("start keeper", () => this.docker.start(ex.keeperId!));
      checkCancel();
      ex.sandboxId = await this.call("create sandbox", () =>
        this.docker.createContainer(n.sandbox, {
          Image: this.imageId,
          Entrypoint: [],
          Cmd: ["/opt/arp/run"],
          User: SANDBOX_UID,
          WorkingDir: "/work",
          Env: SANDBOX_ENV,
          Hostname: "sandbox",
          NetworkDisabled: true,
          Labels: this.labels(ex.id, "sandbox"),
          HostConfig: {
            ...this.hardening(),
            Init: true,
            NanoCpus: Math.round(l.cpus * 1e9),
            ...(l.cpuset ? { CpusetCpus: l.cpuset } : {}),
            Memory: l.memoryBytes,
            MemorySwap: l.memoryBytes,
            PidsLimit: l.pids,
            Ulimits: [{ Name: "nofile", Soft: l.nofile, Hard: l.nofile }],
            ShmSize: l.shmBytes,
            Tmpfs: { "/work": `size=${l.scratchBytes},uid=65534,gid=65534,mode=0700,nosuid,nodev,noexec` },
            Mounts: [
              { Type: "volume", Source: this.stagingVolume, Target: "/input", ReadOnly: true, VolumeOptions: { Subpath: `${ex.id}/input` } },
              // NoCopy: the engine would otherwise copy the image's /output (root-owned) into the empty volume and
              // chown its root to match, leaving the sandbox's UID unable to write.
              { Type: "volume", Source: n.volume, Target: "/output", ReadOnly: false, VolumeOptions: { NoCopy: true } },
            ],
            LogConfig: { Type: "json-file", Config: { "max-size": String(l.logMaxBytes), "max-file": "1" } },
          },
        }),
      );
      checkCancel();
      ex.startPending = true;
      try {
        await this.call("start sandbox", () => this.docker.start(ex.sandboxId!));
      } finally {
        ex.startPending = false;
      }
      ex.state = "running";
      ex.startedAt = new Date();
      ex.startedMono = performance.now();
      // The first kill asked for while `start` was pending is the reason, fixed now, before any await: a cancel or a
      // deadline arriving while the kills below settle can't replace it (ticket 50, review round 2 H2).
      if (ex.cancelRequested) ex.killReason ??= ex.pendingKill ?? "cancelled";
      // A kill asked for while `start` was pending (a cancel, or the deadline): the sandbox runs now, so kill it. A kill
      // already sent then may have found it not yet running, so it is sent again once that one settles.
      if (ex.cancelRequested) {
        await ex.startKiller;
        await ex.killing;
        // Whatever a state read said while `start` was unanswered, the sandbox runs now: kill it outright, then until
        // the engine confirms it stopped.
        const sandbox = ex.sandboxId!;
        // Sent to a sandbox that runs now: its reason is final whatever the reply (ticket 50, M1).
        ex.killSentToLive = true;
        if (await this.call("kill after start", () => this.docker.kill(sandbox)).catch(() => false)) ex.killHitRunning = true;
        this.requestKill(ex, ex.pendingKill ?? "cancelled");
      }
    } catch (e) {
      if (ex.deadlineTimer) clearTimeout(ex.deadlineTimer);
      if (ex.cancelRequested) {
        ex.state = "killed";
        ex.killReason = ex.pendingKill ?? "cancelled";
      } else {
        ex.state = "failed_to_start";
        ex.error = e instanceof Error ? e.message : String(e);
        this.log("sandbox failed to start", { execution_id: ex.id, error: ex.error });
      }
      ex.finishedAt = new Date();
      ex.finishedMono = performance.now();
      ex.resultBytes = 0;
      await this.release(ex);
    }
  }

  /**
   * The deadline (ticket 28): a running sandbox whose stop the manager hasn't noticed yet (a lost `wait` between state
   * reads) may already have exited by itself; its state is read first, and only one still running (or unreadable) is
   * killed as `timeout`. One that exited keeps its own exit code, and its wait is woken at once.
   */
  private onDeadline(ex: Execution) {
    if (ex.state !== "running" || !ex.sandboxId) return this.requestKill(ex, "timeout");
    const id = ex.sandboxId;
    // Bounded (DEADLINE_INSPECT_MS): a read that doesn't answer kills. An exit after the deadline is still `timeout`.
    // A callback that settles after supervise() recorded an on-time finish (finishedInTime) changes nothing.
    void withTimeout(this.docker.inspect(id), this.deadlineInspectMs, "inspect at deadline").then(
      (info) => {
        if (ex.finishedInTime) return;
        if (info.State.Running) {
          // Seen running at its deadline: it ran out of time, whatever the kill's reply says (ticket 50, M1).
          ex.killSentToLive = true;
          return this.requestKill(ex, "timeout");
        }
        if (this.engineVerdict(ex, info.State) === "late") ex.killReason ??= "timeout";
        ex.wakeWait?.();
      },
      () => {
        if (ex.finishedInTime) return;
        // Not readable at its deadline: it may be running, so the kill sent now is final like any other (ticket 50,
        // review round 2 H1; engine timestamps can't prove a stop came before a kill). Accepted fail-safe limit (H3): a
        // program that exited by itself on time, whose `wait` was lost and whose deadline read failed, ends `timeout`.
        ex.killSentToLive = true;
        this.requestKill(ex, "timeout");
      },
    );
  }

  /**
   * For a stop no kill was sent towards (a lost `wait`, first seen after the deadline), whether it was on time, judged
   * with one clock per comparison (ticket 50, M2 and review round 2 H4): the engine's run time (`FinishedAt` −
   * `StartedAt`, both the engine's clock, from one inspect) against a span of the manager's monotonic clock, never the
   * engine's clock against the manager's. The engine started the sandbox no later than `start` answered
   * (`startedMono`), so a run time within deadline − `startedMono` (plus CLOCK_TOLERANCE_MS for an engine clock step)
   * proves it stopped by the deadline; anything longer is `timeout`. Null when the engine's timestamps are missing or
   * unreadable (nothing is decided from them).
   */
  private engineVerdict(ex: Execution, state: { StartedAt?: string; FinishedAt?: string }): "on_time" | "late" | null {
    const started = state.StartedAt ? Date.parse(state.StartedAt) : NaN;
    const finished = state.FinishedAt ? Date.parse(state.FinishedAt) : NaN;
    if (!Number.isFinite(started) || !Number.isFinite(finished) || started <= 0 || finished <= 0 || finished < started) return null;
    if (ex.deadlineMono === null || ex.startedMono === null) return null;
    return finished - started <= ex.deadlineMono - ex.startedMono + CLOCK_TOLERANCE_MS ? "on_time" : "late";
  }

  /**
   * A `start` unanswered past the deadline (ticket 28): the engine may start the sandbox at any moment, so "not running"
   * isn't final until `start` settles. A kill is sent again and again (100 ms, then doubling up to START_KILL_MAX_GAP_MS,
   * each bounded by KILL_CALL_MS) until then; after it, `launch` kills outright and until confirmed.
   */
  private killWhileStarting(ex: Execution) {
    if (ex.startKiller || !ex.sandboxId) return;
    const id = ex.sandboxId;
    // Its `start` is unanswered, so it may run now: these kills' reason is final whatever their replies (ticket 50, M1).
    ex.killSentToLive = true;
    ex.startKiller = (async () => {
      let gap = 100;
      while (ex.startPending) {
        // The kill itself, bounded (KILL_CALL_MS): no state read first, which could stall it. A sandbox not running yet
        // answers it harmlessly.
        if (await withTimeout(this.docker.kill(id), this.killCallMs, "kill while starting").catch(() => false)) ex.killHitRunning = true;
        if (!ex.startPending) break;
        await sleep(gap);
        gap = Math.min(gap * 2, START_KILL_MAX_GAP_MS);
      }
    })().finally(() => {
      ex.startKiller = null;
    });
  }

  /** Asks for the sandbox to be killed. Accepted until the execution is `terminal` (see `cancelDuringCleanup`). */
  private requestKill(ex: Execution, reason: KillReason) {
    if (ex.cleaned) return;
    if (ex.state === "created") {
      ex.cancelRequested = true;
      ex.pendingKill ??= reason;
      // `start` was sent and hasn't answered (ticket 28): the engine may already run the sandbox, or start it any moment,
      // so it is killed whenever it is seen running until `start` settles, not when the delayed answer arrives.
      if (ex.sandboxId && ex.startPending) this.killWhileStarting(ex);
      return;
    }
    if (ex.state === "running") {
      ex.killReason ??= reason;
      if (ex.killReason === "cancelled") ex.collectAbort?.abort(new Error("cancelled during collection"));
      this.ensureKilled(ex);
      return;
    }
    if (reason === "cancelled" && ex.state === "exited") void this.cancelDuringCleanup(ex);
  }

  /** A cancel after the sandbox exited but before `terminal`: the execution ends `cancelled` and its outputs go. */
  private async cancelDuringCleanup(ex: Execution) {
    ex.state = "killed";
    ex.killReason = "cancelled";
    ex.outputQuotaExceeded = false;
    if (ex.result) {
      ex.result = { ...ex.result, accepted: [], outputsCollected: false };
      const files = join(this.names(ex.id).dir, "result", "files");
      try {
        await rm(files, { recursive: true, force: true });
        ex.resultBytes = ex.result.stdoutBytes + ex.result.stderrBytes;
      } catch (e) {
        this.log("could not remove discarded outputs; they stay charged until DELETE", { execution_id: ex.id, error: String(e) });
      }
    }
  }

  /** Kills the sandbox until the engine confirms it stopped; a later cancel, DELETE or janitor pass tries again. */
  private ensureKilled(ex: Execution) {
    if (!ex.sandboxId || ex.killing) return;
    const id = ex.sandboxId;
    // Each kill and its confirming read get KILL_CALL_MS, not the ordinary engine timeout (ticket 28).
    const engine = {
      kill: async (c: string) => {
        if (await withTimeout(this.docker.kill(c), this.killCallMs, "kill")) ex.killHitRunning = true;
      },
      running: (c: string) => withTimeout(this.docker.running(c), this.killCallMs, "running after kill"),
    };
    ex.killing = killUntilStopped(engine, id, this.backoff, (e, n) => this.log("kill failed", { execution_id: ex.id, attempt: n, error: String(e) }))
      .then((ok) => {
        if (!ok) this.log("kill not confirmed; the janitor will retry", { execution_id: ex.id });
        else if (ex.killReason === "timeout" && ex.deadlineMono !== null && !ex.deadlineKillLogged) {
          // Kill latency on one clock (ticket 50, item 1): from the monotonic deadline to the engine confirming the stop.
          ex.deadlineKillLogged = true;
          this.log("deadline kill confirmed", { execution_id: ex.id, latency_ms: Math.round(performance.now() - ex.deadlineMono) });
        }
        return ok;
      })
      .finally(() => {
        ex.killing = null;
      });
  }

  /** Waits for the sandbox to stop (or kills it at the deadline), then collects logs and outputs and cleans up. */
  private async supervise(ex: Execution): Promise<void> {
    const n = this.names(ex.id);
    const resultDir = join(n.dir, "result");
    const abort = new AbortController();
    ex.collectAbort = abort;
    let collectTimer: NodeJS.Timeout | null = null;
    let captured: { stdout: Buffer; stderr: Buffer } | null = null;
    try {
      await this.waitStopped(ex);
      // When the manager saw the stop, on the same monotonic clock as the deadline (ticket 29).
      const observedMono = performance.now();
      if (ex.deadlineTimer) clearTimeout(ex.deadlineTimer);
      ex.finishedAt = new Date();
      ex.finishedMono = observedMono;
      // Everything from here (headers included) shares one collection deadline.
      collectTimer = setTimeout(() => abort.abort(new Error(`collection took longer than ${this.config.collectionTimeoutS} s (SANDBOX_COLLECTION_TIMEOUT_S)`)), this.config.collectionTimeoutS * 1000);
      const signal = abort.signal;
      const race = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => (signal.aborted ? reject(signal.reason) : signal.addEventListener("abort", () => reject(signal.reason), { once: true })))]);
      const info = await race(this.call("inspect sandbox", () => this.docker.inspect(ex.sandboxId!)));
      ex.exitCode = info.State.ExitCode;
      // On time or `timeout` (tickets 29 and 50). The deadline is enforced on a monotonic timer; the engine's timestamps
      // are another clock, compared only with each other. The evidence is weighed in this order:
      //  1. A kill was sent to a sandbox that might be running (seen running at its deadline, unreadable then, or its
      //     `start` unanswered; whatever the kill's reply, or none), or a kill's reply said it reached the running
      //     sandbox: its reason stands. A deadline kill is
      //     `timeout` (no outputs, ADR-015), unless a cancel set the reason first (`cancelled`); `killReason` is only
      //     ever set once.
      //  2. The manager saw it stop before its monotonic deadline: it stopped by itself, on time.
      //  3. Otherwise (first seen stopped after the deadline, e.g. a lost `wait`): the engine's run time decides
      //     (`engineVerdict`). Unreadable timestamps decide nothing: a kill reason already set stands.
      // An on-time stop keeps its exit code and outputs, and any deadline callback still pending changes nothing.
      const onTime = (): void => {
        ex.finishedInTime = true;
        if (ex.killReason === "timeout") ex.killReason = null;
      };
      const verdict = ex.killSentToLive || ex.killHitRunning ? null : ex.deadlineMono !== null && observedMono < ex.deadlineMono ? "on_time" : this.engineVerdict(ex, info.State);
      if (ex.killSentToLive || ex.killHitRunning) {
        // the kill's reason (already set) stands
        ex.killReason ??= ex.pendingKill ?? "timeout";
      } else if (verdict === "on_time") {
        onTime();
      } else if (verdict === "late") {
        ex.killReason ??= "timeout";
      }
      if (!ex.killReason && info.State.OOMKilled) ex.killReason = "oom";
      await mkdir(resultDir, { recursive: true, mode: 0o700 });
      const logs = await demux(bounded(await race(this.docker.logs(ex.sandboxId!, { signal })), signal), this.limits.logMaxBytes, "tail");
      captured = logs;
      await writeFile(join(resultDir, "stdout.log"), logs.stdout, { mode: 0o600 });
      await writeFile(join(resultDir, "stderr.log"), logs.stderr, { mode: 0o600 });
      const result: Result = { accepted: [], rejected: [], stdoutBytes: logs.stdout.length, stderrBytes: logs.stderr.length, outputsCollected: false };
      // Outputs are collected only when the program ended by itself; killed executions commit none (ADR-015).
      if (!ex.killReason) {
        const archive = await race(this.docker.archive(ex.keeperId!, "/output", { signal }));
        const collected = await collectOutputs(bounded(archive, signal), join(resultDir, "files"), {
          maxFiles: this.limits.outputMaxFiles,
          maxFileBytes: this.limits.outputMaxFileBytes,
          maxTotalBytes: this.limits.outputQuotaBytes,
        }, { signal });
        result.accepted = collected.accepted;
        result.rejected = collected.rejected;
        result.outputsCollected = collected.exceeded === null;
        // Over the file count or the logical-byte budget, or a failed program that left the output full (it hit
        // ENOSPC on blocks or inodes). A successful program that filled the output exactly is not a failure.
        ex.outputQuotaExceeded = collected.exceeded !== null || (ex.exitCode !== 0 && (await race(this.outputFull(ex.keeperId!))));
      }
      // A kill reason set during collection wins (a cancel, or a deadline callback that settled late): no outputs
      // (ADR-015; ticket 50, m1).
      if (ex.killReason) {
        result.accepted = [];
        result.outputsCollected = false;
        await rm(join(resultDir, "files"), { recursive: true, force: true });
      }
      ex.result = result;
      ex.resultBytes = logs.stdout.length + logs.stderr.length + result.accepted.reduce((s, a) => s + a.size, 0);
      ex.state = ex.killReason ? "killed" : "exited";
    } catch (e) {
      if (ex.deadlineTimer) clearTimeout(ex.deadlineTimer);
      ex.finishedAt ??= new Date();
      ex.finishedMono ??= performance.now();
      ex.state = "killed";
      const message = e instanceof Error ? e.message : String(e);
      // Killed by the platform (timeout, oom, cancel): that stays its outcome even if reading its logs failed or ran
      // past the collection deadline (ticket 28); it keeps the logs read so far. Anything else is the manager's failure.
      const killed = ex.killReason === "timeout" || ex.killReason === "oom" || ex.killReason === "cancelled";
      if (!killed) {
        ex.killReason = "internal_error";
        ex.error = message;
        this.log("execution failed in the manager", { execution_id: ex.id, error: ex.error });
      } else if (ex.killReason !== "cancelled") {
        ex.error = `its logs couldn't be read completely: ${message}`;
        this.log("collection after a kill failed; the kill's outcome stands", { execution_id: ex.id, kill_reason: ex.killReason, error: message });
      }
      // Collection didn't finish: whatever it wrote goes. A killed execution keeps the logs read so far (or empty ones),
      // so its result still answers; any other failure has no result. The charge stays until the bytes are actually gone.
      try {
        await rm(resultDir, { recursive: true, force: true });
        if (killed) {
          const out = captured ?? { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
          await mkdir(resultDir, { recursive: true, mode: 0o700 });
          await writeFile(join(resultDir, "stdout.log"), out.stdout, { mode: 0o600 });
          await writeFile(join(resultDir, "stderr.log"), out.stderr, { mode: 0o600 });
          ex.result = { accepted: [], rejected: [], stdoutBytes: out.stdout.length, stderrBytes: out.stderr.length, outputsCollected: false };
        } else {
          ex.result = null;
        }
        ex.resultBytes = ex.result ? ex.result.stdoutBytes + ex.result.stderrBytes : 0;
      } catch (rmError) {
        ex.result = null;
        this.log("could not remove a partial result; it stays charged until DELETE", { execution_id: ex.id, error: String(rmError) });
      }
    } finally {
      if (collectTimer) clearTimeout(collectTimer);
      ex.collectAbort = null;
      await this.release(ex);
    }
  }

  /**
   * Until the sandbox has stopped: the engine's `wait` long poll, or its state read every `waitPollMs`, whichever
   * tells first. A long poll that fails or never answers (ticket 28) therefore can't hold the execution; a state that
   * can't be read is read again next time.
   */
  private async waitStopped(ex: Execution): Promise<void> {
    const id = ex.sandboxId!;
    const stop = new AbortController();
    const polled = (async () => {
      while (!stop.signal.aborted) {
        await new Promise<void>((r) => {
          // The abort listener goes when the timer fires too, so polls don't pile listeners on the signal (ticket 50, m3).
          const done = () => { clearTimeout(t); stop.signal.removeEventListener("abort", done); r(); };
          const t = setTimeout(done, this.waitPollMs);
          ex.wakeWait = done;
          stop.signal.addEventListener("abort", done, { once: true });
        });
        if (stop.signal.aborted) return;
        const running = await this.call("running", () => this.docker.running(id)).catch(() => true);
        if (running !== true) return;
      }
    })();
    try {
      await Promise.race([this.docker.wait(id, stop.signal).then(() => undefined, () => polled), polled]);
    } finally {
      stop.abort();
      delete ex.wakeWait;
    }
  }

  /** Whether the output tmpfs ran out of blocks or inodes, read by the keeper (the sandbox can't influence it). */
  private async outputFull(keeper: string): Promise<boolean> {
    const r = await this.call("exec statvfs", () => this.docker.exec(keeper, ["python", "-c", "import os; s = os.statvfs('/output'); print(s.f_bavail, s.f_favail)"], SANDBOX_UID));
    const m = /^(\d+) (\d+)\s*$/.exec(r.stdout);
    if (r.exitCode !== 0 || !m) throw new Error(`could not read the output volume's usage: exit ${r.exitCode}`);
    return m[1] === "0" || m[2] === "0";
  }

  /**
   * Removes everything labelled with this execution and this instance (the IDs it got back, and anything whose create
   * response was lost, keeper included) and its staged inputs, retrying until the engine confirms each is gone. Only
   * then are the slot, the input charge and completion released; otherwise the janitor retries.
   */
  private release(ex: Execution): Promise<boolean> {
    if (ex.cleaned) return Promise.resolve(true);
    if (ex.releasing) return ex.releasing;
    ex.releasing = this.removeLabelled(ex)
      .then((ok) => {
        if (ok) {
          ex.cleaned = true;
          ex.holdsSlot = false;
          ex.inputBytes = 0;
          ex.resolveDone();
        } else {
          this.log("cleanup not confirmed; the janitor will retry", { execution_id: ex.id });
        }
        return ok;
      })
      .finally(() => {
        ex.releasing = null;
      });
    return ex.releasing;
  }

  /**
   * Removes the execution's containers (the IDs it got back, and anything labelled with it), its volumes and its staged
   * inputs, retrying until the engine confirms each is gone. False when that couldn't be confirmed.
   */
  private removeLabelled(ex: Execution): Promise<boolean> {
    const n = this.names(ex.id);
    const filter = this.executionFilter(ex.id);
    return retry(
      async () => {
        const containers = new Set([ex.sandboxId, ex.keeperId].filter((x): x is string => x !== null));
        for (const c of await this.call("list execution containers", () => this.docker.listContainers(filter))) containers.add(c.Id);
        for (const id of containers) await this.call("remove container", () => this.docker.remove(id));
        for (const v of await this.call("list execution volumes", () => this.docker.listVolumes(filter))) await this.call("remove volume", () => this.docker.removeVolume(v.Name));
        await rm(join(n.dir, "input"), { recursive: true, force: true });
        if ((await this.call("list execution containers", () => this.docker.listContainers(filter))).length > 0) return false;
        for (const id of containers) if ((await this.call("running", () => this.docker.running(id))) !== null) return false;
        if ((await this.call("list execution volumes", () => this.docker.listVolumes(filter))).length > 0) return false;
        return !(await exists(join(n.dir, "input")));
      },
      this.backoff,
      (e, attempt) => this.log("cleanup attempt failed", { execution_id: ex.id, attempt, error: String(e) }),
    );
  }

  get(id: string): Execution {
    const ex = this.executions.get(id);
    if (!ex) throw new ManagerError(404, "not_found", "no such execution");
    return ex;
  }

  cancel(id: string) {
    const ex = this.get(id);
    this.requestKill(ex, "cancelled");
    return this.status(ex);
  }

  /**
   * `DELETE /v1/executions/{id}`: kills the sandbox if it still runs, waits until its containers and volume are
   * confirmed gone, removes anything labelled with the execution that appeared since (a create whose engine call timed
   * out before the resource existed; ticket 28), wipes its staging directory, and only then forgets it (and only if the
   * ID still names this same execution). Answers 503 (retryable) instead of success while anything remains. A DELETE
   * arriving while another is in progress joins it.
   */
  destroy(id: string, waitMs = 30_000): Promise<void> {
    const ex = this.get(id);
    if (ex.deleting) return ex.deleting;
    ex.deleting = this.destroyOnce(ex, waitMs).finally(() => {
      ex.deleting = null;
    });
    return ex.deleting;
  }

  private async destroyOnce(ex: Execution, waitMs: number): Promise<void> {
    const id = ex.id;
    this.requestKill(ex, "cancelled");
    if (ex.state === "running" && ex.killReason) this.ensureKilled(ex);
    if (isTerminal(ex.state) && !ex.cleaned) void this.release(ex);
    await Promise.race([ex.done, sleep(waitMs)]);
    if (!ex.cleaned) throw new ManagerError(503, "cleanup_pending", "the sandbox's containers or volume aren't confirmed removed yet; retry the DELETE", true);
    if (this.executions.get(id) !== ex) return;
    if (!(await this.removeLabelled(ex))) throw new ManagerError(503, "cleanup_pending", "a resource labelled with this execution isn't confirmed removed yet; retry the DELETE", true);
    const dir = this.names(id).dir;
    await rm(dir, { recursive: true, force: true });
    if (await exists(dir)) throw new ManagerError(503, "cleanup_pending", "the staging directory isn't removed yet; retry the DELETE", true);
    ex.resultBytes = 0;
    if (this.executions.get(id) === ex) this.executions.delete(id);
  }

  failureCode(ex: Execution): FailureCode | null {
    if (ex.state === "failed_to_start") return "sandbox_lost";
    if (ex.state === "killed") return ex.killReason === "internal_error" || !ex.killReason ? "sandbox_lost" : ex.killReason;
    if (ex.state === "exited") {
      if (ex.outputQuotaExceeded) return "output_quota_exceeded";
      if (ex.exitCode !== 0) return "nonzero_exit";
    }
    return null;
  }

  status(ex: Execution): ExecutionStatus {
    const l = this.limits;
    const terminal = isTerminal(ex.state) && ex.cleaned;
    return {
      execution_id: ex.id,
      workbench_id: ex.workbenchId,
      state: ex.state,
      terminal,
      exit_code: ex.exitCode,
      kill_reason: ex.killReason,
      failure_code: this.failureCode(ex),
      error: ex.error,
      timeout_s: ex.timeoutS,
      created_at: iso(ex.createdAt)!,
      started_at: iso(ex.startedAt),
      finished_at: iso(ex.finishedAt),
      duration_ms: ex.startedMono !== null && ex.finishedMono !== null ? Math.round(ex.finishedMono - ex.startedMono) : null,
      outputs_ready: terminal && ex.result !== null,
      limits: {
        cpus: l.cpus,
        memory_bytes: l.memoryBytes,
        swap_bytes: 0,
        pids: l.pids,
        scratch_bytes: l.scratchBytes,
        output_quota_bytes: l.outputQuotaBytes,
        output_max_files: l.outputMaxFiles,
        output_max_file_bytes: l.outputMaxFileBytes,
        nofile: l.nofile,
      },
      environment: this.environment!,
    };
  }

  /** `GET /v1/executions/{id}/outputs`: manifest.json, stdout.log, stderr.log, then files/<path> for accepted outputs. */
  async *outputs(id: string): AsyncGenerator<Buffer> {
    const ex = this.get(id);
    if (!(ex.state === "exited" || ex.state === "killed") || !ex.cleaned || !ex.result) {
      throw new ManagerError(409, "not_finished", isTerminal(ex.state) && ex.cleaned ? "the execution has no result (see failure_code and error)" : "the execution has not finished");
    }
    const r = ex.result;
    const resultDir = join(this.names(id).dir, "result");
    const doc: OutputManifest = {
      execution_id: ex.id,
      state: ex.state,
      exit_code: ex.exitCode,
      kill_reason: ex.killReason,
      failure_code: this.failureCode(ex),
      outputs_collected: r.outputsCollected,
      outputs: r.accepted,
      rejected_outputs: r.rejected,
      stdout_bytes: r.stdoutBytes,
      stderr_bytes: r.stderrBytes,
      environment: this.environment!,
    };
    const manifest = Buffer.from(JSON.stringify(doc));
    yield entryHeader("manifest.json", manifest.length);
    yield manifest;
    yield entryPadding(manifest.length);
    const files: Array<{ name: string; path: string; size: number }> = [
      { name: "stdout.log", path: join(resultDir, "stdout.log"), size: r.stdoutBytes },
      { name: "stderr.log", path: join(resultDir, "stderr.log"), size: r.stderrBytes },
      ...r.accepted.map((a) => ({ name: `files/${a.path}`, path: join(resultDir, "files", a.path), size: a.size })),
    ];
    for (const f of files) {
      yield entryHeader(f.name, f.size);
      let sent = 0;
      for await (const chunk of createReadStream(f.path)) {
        sent += (chunk as Buffer).length;
        if (sent > f.size) throw new Error(`${f.name} changed size while being sent`);
        yield chunk as Buffer;
      }
      if (sent !== f.size) throw new Error(`${f.name} changed size while being sent`);
      yield entryPadding(f.size);
    }
    yield END_OF_ARCHIVE;
  }

  /** For tests and diagnostics. */
  count() {
    return this.executions.size;
  }
}

export { BundleError, DockerError };
