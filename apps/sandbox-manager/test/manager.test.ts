/**
 * The manager's lifecycle against an engine double (review round 2): engine calls that never settle, ambiguous
 * creates, collection failures and their staging charge, crash-recovery order, exclusive staging directories, and
 * cancels during cleanup. The container suites (ac13-sandbox-security.test.ts) cover the real engine.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { DockerError } from "../src/docker.ts";
import { LABEL, LABEL_EXECUTION, LABEL_INSTANCE, LABEL_ROLE, ManagerError, SandboxManager, type Engine } from "../src/manager.ts";
import { buildTar, readAll, readTar } from "../src/tar.ts";

const never = <T>() => new Promise<T>(() => {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function* once(buf: Buffer) {
  yield buf;
}
function frame(kind: number, text: string) {
  const data = Buffer.from(text);
  const h = Buffer.alloc(8);
  h[0] = kind;
  h.writeUInt32BE(data.length, 4);
  return Buffer.concat([h, data]);
}

interface FakeContainer {
  id: string;
  name: string;
  labels: Record<string, string>;
  running: boolean;
  exitCode: number;
  subpath: string | null;
  waiters: Array<(code: number) => void>;
  /** Killed (or removed) at least once: a `start` answering late doesn't run it again. */
  killed?: boolean;
  finishedAt?: string;
  /** The engine's `StartedAt` (its own clock, skewed like `FinishedAt`). */
  startedAt?: string;
  oomKilled?: boolean;
}

/** An in-memory engine. Hooks make a call hang, throw, or create and then throw (a lost response). */
class FakeEngine {
  containers = new Map<string, FakeContainer>();
  volumes = new Map<string, { Name: string; Labels: Record<string, string> | null; Options: Record<string, string> | null }>();
  outputFiles: Array<{ name: string; data: string }> = [{ name: "output/a.txt", data: "a" }];
  sandboxAutoExit = true;
  /**
   * Added to the wall clock when the engine records `StartedAt` and `FinishedAt`: the engine's clock against the
   * manager's (ticket 50, M2). A negative value is an engine clock behind.
   */
  clockSkewMs = 0;
  /**
   * After a kill takes effect, its reply waits this long (ticket 50, M1): null answers at once, Infinity never.
   */
  killReplyDelayMs: number | null = null;
  /** `inspect` reports no `StartedAt`/`FinishedAt` (ticket 50, m1). */
  blankTimestamps = false;
  calls: Record<string, number> = {};
  hooks: {
    start?: (c: FakeContainer) => Promise<void> | undefined;
    wait?: (c: FakeContainer) => Promise<{ StatusCode: number }> | undefined;
    inspect?: (c: FakeContainer) => Promise<void> | undefined;
    logs?: (c: FakeContainer) => Promise<AsyncIterable<Buffer>> | undefined;
    afterCreate?: (c: FakeContainer) => void;
    outputArchive?: () => Promise<AsyncIterable<Buffer>>;
    kill?: (n: number) => Promise<void> | undefined;
    remove?: (c: FakeContainer) => Promise<void> | undefined;
    inspectImage?: () => Promise<never>;
  } = {};
  constructor(private readonly stagingDir: string) {}

  private count(name: string) {
    return (this.calls[name] = (this.calls[name] ?? 0) + 1);
  }
  private find(id: string) {
    return this.containers.get(id) ?? [...this.containers.values()].find((c) => c.name === id) ?? null;
  }
  private stop(c: FakeContainer, code: number) {
    c.running = false;
    c.finishedAt = new Date(Date.now() + this.clockSkewMs).toISOString();
    c.exitCode = code;
    for (const w of c.waiters.splice(0)) w(code);
  }
  /** A container as if left by an earlier run of a manager. */
  addContainer(labels: Record<string, string>, running = true) {
    const id = randomUUID().replace(/-/g, "").padEnd(64, "0");
    this.containers.set(id, { id, name: `left-${id.slice(0, 8)}`, labels, running, exitCode: 0, subpath: null, waiters: [] });
    return id;
  }

  async version() {
    return { Version: "fake", ApiVersion: "1.47", Os: "linux", Arch: "arm64" };
  }
  async inspect(id: string) {
    const c = this.find(id);
    if (!c) throw new DockerError(404, "no such container");
    const hook = this.hooks.inspect?.(c);
    if (hook) await hook;
    const times = this.blankTimestamps ? { StartedAt: "", FinishedAt: "" } : { StartedAt: c.startedAt ?? "", FinishedAt: c.finishedAt ?? "" };
    return { Id: c.id, Name: `/${c.name}`, State: { Status: c.running ? "running" : "exited", Running: c.running, OOMKilled: c.oomKilled ?? false, ExitCode: c.exitCode, ...times }, Config: { Labels: c.labels }, Mounts: [] };
  }
  async inspectImage(_ref: string) {
    if (this.hooks.inspectImage) return this.hooks.inspectImage();
    return { Id: `sha256:${"a".repeat(64)}`, RepoDigests: [], Config: { Env: [] } };
  }
  async createContainer(name: string, spec: Record<string, unknown>) {
    this.count("createContainer");
    if (this.find(name)) throw new DockerError(409, "name in use");
    const id = randomUUID().replace(/-/g, "").padEnd(64, "0");
    const mounts = ((spec.HostConfig as { Mounts?: Array<{ Target: string; VolumeOptions?: { Subpath?: string } }> } | undefined)?.Mounts ?? []);
    const c: FakeContainer = { id, name, labels: (spec.Labels as Record<string, string>) ?? {}, running: false, exitCode: 0, subpath: mounts.find((m) => m.Target === "/input")?.VolumeOptions?.Subpath ?? null, waiters: [] };
    this.containers.set(id, c);
    this.hooks.afterCreate?.(c);
    return id;
  }
  async start(id: string) {
    const c = this.find(id)!;
    c.startedAt ??= new Date(Date.now() + this.clockSkewMs).toISOString();
    const hook = this.hooks.start?.(c);
    if (hook) await hook;
    // Killed, or already ran and exited while `start` was unanswered (ticket 29): the late answer doesn't run it again.
    if (c.killed || c.finishedAt) return;
    c.running = true;
    const role = c.labels[LABEL_ROLE];
    if (role === "selfcheck" || (role === "sandbox" && this.sandboxAutoExit)) setImmediate(() => this.stop(c, 0));
  }
  wait(id: string) {
    const c = this.find(id)!;
    const hook = this.hooks.wait?.(c);
    if (hook) return hook;
    if (!c.running) return Promise.resolve({ StatusCode: c.exitCode });
    return new Promise<{ StatusCode: number }>((resolve) => c.waiters.push((code) => resolve({ StatusCode: code })));
  }
  async logs(id: string, _o?: { signal?: AbortSignal }): Promise<AsyncIterable<Buffer>> {
    const c = this.find(id)!;
    if (c.labels[LABEL_ROLE] === "selfcheck") return once(frame(1, await readFile(join(this.stagingDir, c.subpath!, "check"), "utf8")));
    const hook = this.hooks.logs?.(c);
    if (hook) return hook;
    return once(frame(1, "out\n"));
  }
  async archive(id: string, path: string, _o?: { signal?: AbortSignal }): Promise<AsyncIterable<Buffer>> {
    if (path === "/opt/arp") return once(buildTar([{ name: "arp/package-manifest.txt", data: "numpy==1\n" }, { name: "arp/python-version", data: "3.13.18" }]));
    if (this.hooks.outputArchive) return this.hooks.outputArchive();
    void id;
    return once(buildTar([{ name: "output", type: "directory" }, ...this.outputFiles]));
  }
  async exec() {
    return { exitCode: 0, stdout: "100 100\n" };
  }
  async kill(id: string) {
    const n = this.count("kill");
    const hook = this.hooks.kill?.(n);
    if (hook) await hook;
    const c = this.find(id);
    // Killing a container that isn't running does nothing (the engine answers 409: false); a `start` answering after a
    // kill of the running container doesn't run it again.
    if (c?.running) {
      c.killed = true;
      this.stop(c, 137);
      if (this.killReplyDelayMs !== null) await (Number.isFinite(this.killReplyDelayMs) ? sleep(this.killReplyDelayMs) : never());
      return true;
    }
    return false;
  }
  async running(id: string) {
    const c = this.find(id);
    // Like the real client, a state read is an inspect.
    const hook = c && this.hooks.inspect?.(c);
    if (hook) await hook;
    return c ? c.running : null;
  }
  async remove(id: string) {
    const c = this.find(id);
    if (!c) return;
    const hook = this.hooks.remove?.(c);
    if (hook) await hook;
    if (c.running) this.stop(c, 137);
    this.containers.delete(c.id);
  }
  private matches(labels: Record<string, string> | null, filters: string[]) {
    return filters.every((f) => {
      const [k, v] = f.split("=");
      return labels?.[k!] === v;
    });
  }
  async listContainers(filters: string[]) {
    return [...this.containers.values()].filter((c) => this.matches(c.labels, filters)).map((c) => ({ Id: c.id, Labels: c.labels }));
  }
  async createVolume(name: string, o: { driverOpts: Record<string, string>; labels: Record<string, string> }) {
    const existing = this.volumes.get(name);
    if (existing) return existing;
    const v = { Name: name, Labels: o.labels, Options: o.driverOpts };
    this.volumes.set(name, v);
    return v;
  }
  async inspectVolume(name: string) {
    return this.volumes.get(name) ?? null;
  }
  async removeVolume(name: string) {
    this.volumes.delete(name);
  }
  async listVolumes(filters: string[]) {
    return [...this.volumes.values()].filter((v) => this.matches(v.Labels, filters));
  }
}

const dirs: string[] = [];
const managers: SandboxManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(env: Record<string, string> = {}, options: { engineTimeoutMs?: number; waitPollMs?: number; deadlineInspectMs?: number; killCallMs?: number } = {}) {
  const staging = await mkdtemp(join(tmpdir(), "arp-sbx-mgr-"));
  dirs.push(staging);
  const config = loadConfig({
    DEPLOYMENT_ENV: "ci",
    SANDBOX_MANAGER_TOKEN_SHA256: "a".repeat(64),
    SANDBOX_IMAGE: "arp-sandbox:test",
    SANDBOX_STAGING_VOLUME: "staging-vol",
    SANDBOX_STAGING_DIR: staging,
    SANDBOX_INSTANCE: "test-instance",
    SANDBOX_JANITOR_INTERVAL_S: "3600",
    ...env,
  });
  const engine = new FakeEngine(staging);
  const manager = new SandboxManager(config, engine as unknown as Engine, () => {}, {
    engineTimeoutMs: options.engineTimeoutMs ?? 2_000,
    backoff: { attempts: 4, firstDelayMs: 10, maxDelayMs: 50, attemptTimeoutMs: (options.engineTimeoutMs ?? 2_000) * 3 + 100 },
    ...(options.waitPollMs ? { waitPollMs: options.waitPollMs } : {}),
    ...(options.deadlineInspectMs ? { deadlineInspectMs: options.deadlineInspectMs } : {}),
    ...(options.killCallMs ? { killCallMs: options.killCallMs } : {}),
  });
  managers.push(manager);
  return { staging, engine, manager };
}

const bundle = (id: string, code = "print(1)", timeoutS = 30) =>
  once(buildTar([{ name: "execution.json", data: JSON.stringify({ execution_id: id, workbench_id: randomUUID(), timeout_s: timeoutS }) }, { name: "main.py", data: code }, { name: "input/data.csv", data: "x\n" }]));

async function terminal(manager: SandboxManager, id: string, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = manager.status(manager.get(id));
    if (s.terminal) return s;
    if (Date.now() > deadline) throw new Error(`still ${s.state}`);
    await sleep(20);
  }
}

async function manifestOf(manager: SandboxManager, id: string) {
  const out: Record<string, string> = {};
  for await (const { entry, body } of readTar(manager.outputs(id))) out[entry.name] = (await readAll(body, 1 << 20)).toString();
  return JSON.parse(out["manifest.json"]!) as Record<string, unknown>;
}

const executionLeftovers = (engine: FakeEngine, id: string) => ({
  containers: [...engine.containers.values()].filter((c) => c.labels[LABEL_EXECUTION] === id).length,
  volumes: [...engine.volumes.values()].filter((v) => v.Labels?.[LABEL_EXECUTION] === id).length,
});

describe("bounded engine calls (round 2, item 1)", () => {
  it("a sandbox `start` that never settles fails the start within the engine timeout and leaves nothing", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 300 });
    await manager.start();
    engine.hooks.start = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    const id = randomUUID();
    const t0 = Date.now();
    const { status } = await manager.create(bundle(id));
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(status.state).toBe("failed_to_start");
    expect(status.error).toMatch(/start sandbox didn't settle/);
    expect(await terminal(manager, id)).toMatchObject({ terminal: true, outputs_ready: false });
    expect(executionLeftovers(engine, id)).toEqual({ containers: 0, volumes: 0 });
  });

  it("the deadline runs from before `start`: a hanging start past the deadline ends as timeout", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 1_800 });
    await manager.start();
    engine.hooks.start = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    const id = randomUUID();
    const { status } = await manager.create(bundle(id, "print(1)", 1));
    expect(status).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
    expect(await terminal(manager, id)).toMatchObject({ terminal: true });
    expect(executionLeftovers(engine, id)).toEqual({ containers: 0, volumes: 0 });
  });

  it("an output archive whose headers never arrive is cut by the collection deadline", async () => {
    const { engine, manager } = await setup({ SANDBOX_COLLECTION_TIMEOUT_S: "1" });
    await manager.start();
    engine.hooks.outputArchive = () => never();
    const id = randomUUID();
    await manager.create(bundle(id));
    const s = await terminal(manager, id);
    expect(s).toMatchObject({ state: "killed", kill_reason: "internal_error", failure_code: "sandbox_lost", outputs_ready: false });
    expect(s.error).toMatch(/SANDBOX_COLLECTION_TIMEOUT_S/);
  });

  it("an output archive body that stalls is cut by the same deadline", async () => {
    const { engine, manager } = await setup({ SANDBOX_COLLECTION_TIMEOUT_S: "1" });
    await manager.start();
    engine.hooks.outputArchive = async () => ({
      async *[Symbol.asyncIterator]() {
        yield buildTar([{ name: "output/a.txt", data: "a" }]).subarray(0, 512);
        await never();
      },
    });
    const id = randomUUID();
    await manager.create(bundle(id));
    expect(await terminal(manager, id)).toMatchObject({ kill_reason: "internal_error", outputs_ready: false });
  });

  it("a kill that never settles times out, and the retry kills the sandbox", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 300 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.kill = (n) => (n === 1 ? never() : undefined);
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    expect(await terminal(manager, id)).toMatchObject({ state: "killed", kill_reason: "timeout" });
    expect(engine.calls.kill).toBeGreaterThanOrEqual(2);
    expect(executionLeftovers(engine, id)).toEqual({ containers: 0, volumes: 0 });
  });
});

describe("staging accounting (round 2, item 2)", () => {
  it("a failing archive stream leaves no partial result and no charge once cleaned", async () => {
    const { engine, manager, staging } = await setup();
    await manager.start();
    engine.hooks.outputArchive = async () => ({
      async *[Symbol.asyncIterator]() {
        yield buildTar([{ name: "output/a.txt", data: "aaaa" }]).subarray(0, 1024);
        throw new Error("engine stream broke");
      },
    });
    const id = randomUUID();
    await manager.create(bundle(id));
    expect(manager.stagingInUse()).toBeGreaterThan(0);
    const s = await terminal(manager, id);
    expect(s).toMatchObject({ kill_reason: "internal_error", outputs_ready: false });
    expect(manager.stagingInUse()).toBe(0);
    expect(await readdir(join(staging, id))).toEqual([".owner"]);
    await manager.destroy(id);
    expect(manager.count()).toBe(0);
    expect(await readdir(staging)).toEqual([]);
  });

  it("a successful run is charged for its result until DELETE", async () => {
    const { manager } = await setup();
    await manager.start();
    const id = randomUUID();
    await manager.create(bundle(id));
    await terminal(manager, id);
    expect(manager.stagingInUse()).toBe(4 + 1); // "out\n" log plus the 1-byte a.txt
    await manager.destroy(id);
    expect(manager.stagingInUse()).toBe(0);
  });
});

describe("ambiguous creates (round 2, item 3)", () => {
  it("a keeper created by the engine whose create call then failed is found by its labels and removed", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    engine.hooks.afterCreate = (c) => {
      if (c.labels[LABEL_ROLE] === "keeper") throw new Error("connection reset after create");
    };
    const id = randomUUID();
    const { status } = await manager.create(bundle(id));
    expect(status.state).toBe("failed_to_start");
    await terminal(manager, id);
    expect(executionLeftovers(engine, id)).toEqual({ containers: 0, volumes: 0 });
  });
});

describe("crash recovery order (round 2, item 4)", () => {
  it("kills the previous run's sandbox even when the image is missing", async () => {
    const { engine, manager } = await setup();
    const old = engine.addContainer({ [LABEL]: "1", [LABEL_INSTANCE]: "test-instance", [LABEL_EXECUTION]: randomUUID(), [LABEL_ROLE]: "sandbox" });
    engine.hooks.inspectImage = () => Promise.reject(new DockerError(404, "no such image"));
    await expect(manager.start()).rejects.toThrow(/not present on the engine/);
    expect(engine.containers.has(old)).toBe(false);
  });

  it("kills the previous run's sandbox even when the staging self-check fails", async () => {
    const { engine, manager } = await setup();
    const old = engine.addContainer({ [LABEL]: "1", [LABEL_INSTANCE]: "test-instance", [LABEL_EXECUTION]: randomUUID(), [LABEL_ROLE]: "keeper" });
    engine.hooks.start = (c) => (c.labels[LABEL_ROLE] === "selfcheck" ? Promise.reject(new Error("no space left on device")) : undefined);
    await expect(manager.start()).rejects.toThrow(/no space left/);
    expect(engine.containers.has(old)).toBe(false);
  });

  it("leaves another manager's sandboxes alone", async () => {
    const { engine, manager } = await setup();
    const foreign = engine.addContainer({ [LABEL]: "1", [LABEL_INSTANCE]: "someone-else", [LABEL_EXECUTION]: randomUUID(), [LABEL_ROLE]: "sandbox" });
    await manager.start();
    expect(engine.containers.has(foreign)).toBe(true);
  });
});

describe("exclusive staging directories (round 2, item 5)", () => {
  it("an existing directory with the execution's name is a 409 and stays untouched", async () => {
    const { manager, staging } = await setup();
    await manager.start();
    const id = randomUUID();
    await mkdir(join(staging, id));
    await writeFile(join(staging, id, "someone-elses.txt"), "keep me");
    const err = await manager.create(bundle(id)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ManagerError);
    expect((err as ManagerError).status).toBe(409);
    expect(await readFile(join(staging, id, "someone-elses.txt"), "utf8")).toBe("keep me");
    expect(() => manager.get(id)).toThrow(/no such execution/);
    expect((await readdir(staging)).sort()).toEqual([id]); // no temporary directory left behind
  });

  it("every directory it creates carries the owner marker from its first moment under the final name", async () => {
    const { manager, staging } = await setup();
    await manager.start();
    const id = randomUUID();
    await manager.create(bundle(id));
    expect(await readFile(join(staging, id, ".owner"), "utf8")).toBe("test-instance");
    await terminal(manager, id);
    await manager.destroy(id);
    expect(await stat(join(staging, id)).catch(() => null)).toBeNull();
  });
});

describe("cancel until terminal (round 2, item 6)", () => {
  it("a cancel during cleanup ends the execution cancelled and discards its outputs", async () => {
    const { engine, manager, staging } = await setup();
    await manager.start();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    engine.hooks.remove = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? gate : undefined);
    const id = randomUUID();
    await manager.create(bundle(id));
    // Wait until collection is over and cleanup is stuck on the gate.
    for (let i = 0; i < 200 && manager.status(manager.get(id)).state !== "exited"; i++) await sleep(10);
    expect(manager.status(manager.get(id))).toMatchObject({ state: "exited", terminal: false });
    manager.cancel(id);
    release();
    const s = await terminal(manager, id);
    expect(s).toMatchObject({ state: "killed", kill_reason: "cancelled", failure_code: "cancelled", outputs_ready: true });
    const out: Record<string, unknown> = {};
    for await (const { entry, body } of readTar(manager.outputs(id))) out[entry.name] = (await readAll(body, 1 << 20)).toString();
    expect(JSON.parse(out["manifest.json"] as string)).toMatchObject({ outputs_collected: false, outputs: [] });
    expect(await stat(join(staging, id, "result", "files")).catch(() => null)).toBeNull();
  });

  it("a cancel once terminal changes nothing", async () => {
    const { manager } = await setup();
    await manager.start();
    const id = randomUUID();
    await manager.create(bundle(id));
    const before = await terminal(manager, id);
    expect(manager.cancel(id)).toMatchObject({ state: before.state, failure_code: before.failure_code });
  });
});

describe("engine misbehaviour carried from ticket 26 (ticket 28)", () => {
  it("a `wait` response that never arrives doesn't hold the execution: its state is read until it stopped", async () => {
    const { engine, manager } = await setup({}, { waitPollMs: 100 });
    await manager.start();
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    const id = randomUUID();
    await manager.create(bundle(id));
    expect(await terminal(manager, id, 5_000)).toMatchObject({ state: "exited", terminal: true, outputs_ready: true });
    expect(executionLeftovers(engine, id)).toEqual({ containers: 0, volumes: 0 });
  });

  it("a `wait` that fails falls back to reading the state, never to internal_error", async () => {
    const { engine, manager } = await setup({}, { waitPollMs: 100 });
    await manager.start();
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? Promise.reject(new Error("socket hang up")) : undefined);
    const id = randomUUID();
    await manager.create(bundle(id));
    expect(await terminal(manager, id, 5_000)).toMatchObject({ state: "exited", failure_code: null });
  });

  it("a `start` whose answer is late is killed at the deadline, not when the answer arrives", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    let sandbox: FakeContainer | undefined;
    // The engine starts the sandbox at once; its answer takes 2.5 s, past the 1 s deadline.
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] !== "sandbox") return undefined;
      sandbox = c;
      c.running = true;
      return sleep(2_500).then(() => undefined);
    };
    const id = randomUUID();
    const created = manager.create(bundle(id, "while True: pass", 1));
    await sleep(1_700);
    expect(sandbox?.running).toBe(false); // killed while `start` was still unanswered
    expect((await created).status).toMatchObject({ kill_reason: "timeout" });
    expect(await terminal(manager, id)).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
  });

  it("DELETE removes a resource labelled with the execution that appeared after cleanup (a late create)", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    const id = randomUUID();
    await manager.create(bundle(id));
    await terminal(manager, id);
    engine.addContainer({ [LABEL]: "1", [LABEL_INSTANCE]: "test-instance", [LABEL_EXECUTION]: id, [LABEL_ROLE]: "keeper" }, false);
    expect(executionLeftovers(engine, id).containers).toBe(1);
    await manager.destroy(id);
    expect(executionLeftovers(engine, id)).toEqual({ containers: 0, volumes: 0 });
  });

  it("concurrent DELETEs of one execution share one removal", async () => {
    const { manager, staging } = await setup();
    await manager.start();
    const id = randomUUID();
    await manager.create(bundle(id));
    await terminal(manager, id);
    const first = manager.destroy(id);
    const second = manager.destroy(id);
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(await readdir(staging)).toEqual([]);
    expect(() => manager.get(id)).toThrow(/no such execution/);
  });

  it("at start, removes the empty unmarked temporary directory a crash left mid-acquire, and nothing else unmarked", async () => {
    const { manager, staging } = await setup();
    await mkdir(join(staging, `.tmp-${randomUUID()}`)); // crash between mkdir and the marker: removed
    const holding = `.tmp-${randomUUID()}`; // a matching name holding a file: never removed recursively
    await mkdir(join(staging, holding));
    await writeFile(join(staging, holding, "sentinel"), "keep me");
    const regular = `.tmp-${randomUUID()}`; // a regular file with a matching name
    await writeFile(join(staging, regular), "keep me too");
    await mkdir(join(staging, ".tmp-not-a-uuid"));
    await mkdir(join(staging, "someone-elses"));
    await manager.start();
    expect((await readdir(staging)).sort()).toEqual([holding, regular, ".tmp-not-a-uuid", "someone-elses"].sort());
    expect(await readFile(join(staging, holding, "sentinel"), "utf8")).toBe("keep me");
    expect(await readFile(join(staging, regular), "utf8")).toBe("keep me too");
  });

  it("a timed-out run whose log read stalls past the collection deadline stays `timeout`, never internal_error (review #6)", async () => {
    const { engine, manager } = await setup({ SANDBOX_COLLECTION_TIMEOUT_S: "1" });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.logs = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    const s = await terminal(manager, id);
    expect(s).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout", outputs_ready: true });
    const out: Record<string, string> = {};
    for await (const { entry, body } of readTar(manager.outputs(id))) out[entry.name] = (await readAll(body, 1 << 20)).toString();
    expect(JSON.parse(out["manifest.json"]!)).toMatchObject({ failure_code: "timeout", outputs_collected: false, outputs: [] });
    expect(out["stdout.log"]).toBe("");
  });

  it("a timed-out run whose log read fails keeps `timeout` too", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.logs = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? Promise.reject(new DockerError(500, "logs unavailable")) : undefined);
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    expect(await terminal(manager, id)).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout", outputs_ready: true });
  });

  it("a kill sent at the deadline is `timeout` with no outputs even when the wall clock stepped back before it (ticket 29)", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    engine.sandboxAutoExit = false;
    // The host's wall clock steps back 500 ms during the run: the engine records the kill before the wall-clock deadline.
    engine.clockSkewMs = -500;
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    expect(await terminal(manager, id)).toMatchObject({ state: "killed", exit_code: 137, kill_reason: "timeout", failure_code: "timeout", outputs_ready: true });
    expect(engine.calls.kill ?? 0).toBeGreaterThan(0);
    const out: Record<string, string> = {};
    for await (const { entry, body } of readTar(manager.outputs(id))) out[entry.name] = (await readAll(body, 1 << 20)).toString();
    expect(JSON.parse(out["manifest.json"]!)).toMatchObject({ failure_code: "timeout", outputs_collected: false, outputs: [] });
  });

  it("a program the manager saw stop before its monotonic deadline is on time though the wall clock stepped forward 500 ms (ticket 29)", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.clockSkewMs = 500; // FinishedAt about 300 ms past the wall-clock deadline, beyond CLOCK_TOLERANCE_MS
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { if (c.running) { c.running = false; c.exitCode = 0; c.finishedAt = new Date(Date.now() + engine.clockSkewMs).toISOString(); for (const w of c.waiters.splice(0)) w(0); } }, 800);
      return undefined;
    };
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 1));
    expect(await terminal(manager, id, 5_000)).toMatchObject({ state: "exited", exit_code: 0, kill_reason: null, failure_code: null, outputs_ready: true });
    expect(engine.calls.kill ?? 0).toBe(0);
    const out: Record<string, string> = {};
    for await (const { entry, body } of readTar(manager.outputs(id))) out[entry.name] = (await readAll(body, 1 << 20)).toString();
    expect(JSON.parse(out["manifest.json"]!)).toMatchObject({ outputs_collected: true, outputs: [expect.objectContaining({ path: "a.txt" })] });
  });

  it("a stop first seen after the deadline (wait lost) counts as on time when FinishedAt is within the tolerance of it (ticket 29)", async () => {
    const { engine, manager } = await setup({}, { waitPollMs: 10_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.clockSkewMs = 200; // exits at 0.9 s, recorded about 100 ms past the wall-clock deadline
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date(Date.now() + engine.clockSkewMs).toISOString(); }, 900);
      return undefined;
    };
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 1));
    expect(await terminal(manager, id, 5_000)).toMatchObject({ state: "exited", exit_code: 0, kill_reason: null, failure_code: null, outputs_ready: true });
    expect(engine.calls.kill ?? 0).toBe(0);
  });

  // Ticket 29 judged this on time from FinishedAt. Since ticket 50 (M1, Product Owner's orchestrator decision): a kill
  // sent while `start` was unanswered makes the outcome final, because the manager can't tell a kill whose reply was
  // lost from one that found nothing running. The platform couldn't confirm the program ran within its time: `timeout`.
  it("a program whose `start` was unanswered at its deadline is `timeout` with no outputs, even if it had exited by itself (ticket 50, M1)", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    // Deadline 1 s. The engine runs the sandbox at once, it exits by itself at 0.4 s, and `start` answers only at 1.2 s.
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] !== "sandbox") return undefined;
      c.running = true;
      setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date().toISOString(); for (const w of c.waiters.splice(0)) w(0); }, 400);
      return sleep(1_200).then(() => undefined);
    };
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 1));
    expect(await terminal(manager, id, 5_000)).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout", outputs_ready: true });
    expect(engine.calls.kill ?? 0).toBeGreaterThan(0); // the deadline sent kills while `start` was pending
    expect(await manifestOf(manager, id)).toMatchObject({ outputs_collected: false, outputs: [] });
  });

  it("a cancel before the deadline kill keeps `cancelled`: the deadline doesn't replace the reason (ticket 29)", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.kill = () => sleep(1_500).then(() => undefined); // the cancel's kill lands after the deadline
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    await sleep(300);
    await manager.cancel(id);
    expect(await terminal(manager, id, 10_000)).toMatchObject({ state: "killed", kill_reason: "cancelled", failure_code: "cancelled" });
  });

  it("at the deadline the state is read first: a sandbox that exited by itself (its wait lost) keeps its exit code and outputs (review #8)", async () => {
    const { engine, manager } = await setup({}, { waitPollMs: 10_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date().toISOString(); }, 200);
      return undefined;
    };
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 1));
    const s = await terminal(manager, id, 5_000);
    expect(s).toMatchObject({ state: "exited", exit_code: 0, kill_reason: null, failure_code: null, outputs_ready: true });
    expect(engine.calls.kill ?? 0).toBe(0);
  });

  it("a sandbox started late while `start` is unanswered past the deadline is killed within one retry gap (review rounds 1–2, #9/#5)", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    let sandbox: FakeContainer | undefined;
    let startedAt = 0;
    // Deadline 1 s; nothing runs then. The engine starts the sandbox at 1.2 s and answers only at 3 s.
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] !== "sandbox") return undefined;
      sandbox = c;
      setTimeout(() => { if (!c.killed) { c.running = true; startedAt = Date.now(); } }, 1_200);
      return sleep(3_000).then(() => undefined);
    };
    const id = randomUUID();
    const created = manager.create(bundle(id, "while True: pass", 1));
    await sleep(1_200 + 500 + 200); // its start, one retry gap (500 ms), slack
    expect(startedAt).toBeGreaterThan(0);
    expect(sandbox?.running).toBe(false); // killed long before the 3 s answer
    expect((await created).status).toMatchObject({ kill_reason: "timeout" });
    expect(await terminal(manager, id)).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
  });

  it("a program that ends after its deadline while the deadline's state read stalls is `timeout`, its outputs not collected (review round 2, #6)", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000, waitPollMs: 100, deadlineInspectMs: 1_500 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date().toISOString(); }, 1_300);
      return undefined;
    };
    // Every state read of the sandbox begun in the 250 ms from its deadline (the deadline's own among them) stalls 4 s.
    const t0 = Date.now();
    engine.hooks.inspect = (c) => {
      const at = Date.now() - t0;
      if (c.labels[LABEL_ROLE] !== "sandbox" || at < 1_000 || at >= 1_250) return undefined;
      return sleep(4_000).then(() => undefined);
    };
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 1));
    const s = await terminal(manager, id, 10_000);
    expect(s).toMatchObject({ kill_reason: "timeout", failure_code: "timeout" });
    const out: Record<string, string> = {};
    for await (const { entry, body } of readTar(manager.outputs(id))) out[entry.name] = (await readAll(body, 1 << 20)).toString();
    expect(JSON.parse(out["manifest.json"]!)).toMatchObject({ outputs_collected: false, outputs: [] });
  });
});

describe("final round (ticket 28)", () => {
  it("#3 a cancel while every state read stalls still kills at once: the kill goes before any read", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 30_000, killCallMs: 300 });
    await manager.start();
    engine.sandboxAutoExit = false;
    let sandbox: FakeContainer | undefined;
    engine.hooks.start = (c) => { if (c.labels[LABEL_ROLE] === "sandbox") sandbox = c; return undefined; };
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 60));
    engine.hooks.inspect = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? sleep(20_000).then(() => undefined) : undefined); // reads stall
    manager.cancel(id);
    await sleep(200);
    expect(sandbox?.running).toBe(false);
    engine.hooks.inspect = undefined;
    expect(await terminal(manager, id)).toMatchObject({ kill_reason: "cancelled", failure_code: "cancelled" });
  });

  it("#3 while `start` is unanswered past the deadline and every state read stalls, a sandbox started late is killed within one retry gap", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 30_000, killCallMs: 300 });
    await manager.start();
    engine.sandboxAutoExit = false;
    let sandbox: FakeContainer | undefined;
    engine.hooks.inspect = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? sleep(20_000).then(() => undefined) : undefined);
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] !== "sandbox") return undefined;
      sandbox = c;
      setTimeout(() => { c.running = true; }, 1_200);
      return sleep(3_000).then(() => undefined);
    };
    const id = randomUUID();
    const created = manager.create(bundle(id, "while True: pass", 1));
    await sleep(1_200 + 500 + 200);
    expect(sandbox?.running).toBe(false);
    engine.hooks.inspect = undefined;
    expect((await created).status).toMatchObject({ kill_reason: "timeout" });
  });

  it("#4 a deadline callback that settles after an on-time finish was recorded changes nothing: exited, with outputs", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000, deadlineInspectMs: 3_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    const t0 = Date.now();
    // Exits at 0.9 s; its wait answers only at 1.1 s; the deadline's state read (1 s) stalls, then fails at 1.3 s, during
    // a collection the log read keeps busy until about 1.7 s.
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date().toISOString(); }, 900);
      return undefined;
    };
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? sleep(1_100 - (Date.now() - t0)).then(() => ({ StatusCode: 0 })) : undefined);
    engine.hooks.inspect = (c) => {
      const at = Date.now() - t0;
      if (c.labels[LABEL_ROLE] !== "sandbox" || at < 950 || at >= 1_050) return undefined;
      return sleep(300).then(() => { throw new DockerError(500, "inspect failed"); });
    };
    engine.hooks.logs = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? sleep(600).then(() => once(frame(1, "out\n"))) : undefined);
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 1));
    const s = await terminal(manager, id, 10_000);
    expect(s).toMatchObject({ state: "exited", exit_code: 0, kill_reason: null, failure_code: null, outputs_ready: true });
    const out: Record<string, string> = {};
    for await (const { entry, body } of readTar(manager.outputs(id))) out[entry.name] = (await readAll(body, 1 << 20)).toString();
    expect(JSON.parse(out["manifest.json"]!)).toMatchObject({ outputs_collected: true, outputs: [expect.objectContaining({ path: "a.txt" })] });
  });
});

describe("deadline outcome review (ticket 50)", () => {
  const timedOut = { state: "killed", kill_reason: "timeout", failure_code: "timeout", outputs_ready: true };
  const noOutputs = { outputs_collected: false, outputs: [] };

  it("M1 (A): a deadline kill that takes effect but whose reply outlasts the kill call bound is `timeout` with no outputs", async () => {
    const { engine, manager } = await setup({}, { killCallMs: 300 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.killReplyDelayMs = 1_000; // the sandbox stops at once; the reply comes after killCallMs, and the retry gets 409
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    expect(await terminal(manager, id, 10_000)).toMatchObject({ ...timedOut, exit_code: 137 });
    expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
  });

  it("M1 (C): a deadline kill whose reply arrives after `wait` saw the stop is `timeout` with no outputs", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.killReplyDelayMs = 100;
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    expect(await terminal(manager, id, 10_000)).toMatchObject(timedOut);
    expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
  });

  it("M1 (E): `start` answered late, the pending-start kill took effect with a late reply and the kill after start got 409: `timeout`", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000, killCallMs: 300 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] !== "sandbox") return undefined;
      c.running = true; // the engine runs it at once; `start` answers at 1.2 s, past the 1 s deadline
      return sleep(1_200).then(() => undefined);
    };
    engine.killReplyDelayMs = 1_000;
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    expect(await terminal(manager, id, 10_000)).toMatchObject(timedOut);
    expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
  });

  for (const skew of [1_000, -1_000]) {
    it(`M2: with the engine's clock ${skew > 0 ? "ahead of" : "behind"} the manager's by 1 s, a stop first seen after the deadline (wait lost) at 0.9 s is on time`, async () => {
      const { engine, manager } = await setup({}, { waitPollMs: 10_000 });
      await manager.start();
      engine.sandboxAutoExit = false;
      engine.clockSkewMs = skew;
      engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
      engine.hooks.start = (c) => {
        if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date(Date.now() + engine.clockSkewMs).toISOString(); }, 900);
        return undefined;
      };
      const id = randomUUID();
      await manager.create(bundle(id, "print(1)", 1));
      expect(await terminal(manager, id, 5_000)).toMatchObject({ state: "exited", exit_code: 0, kill_reason: null, failure_code: null });
      expect(engine.calls.kill ?? 0).toBe(0);
      expect(await manifestOf(manager, id)).toMatchObject({ outputs_collected: true });
    });

    it(`M2: with the engine's clock ${skew > 0 ? "ahead of" : "behind"} the manager's by 1 s, an exit by itself at 1.5 s that no kill caused is \`timeout\``, async () => {
      // The deadline's state read stalls (no kill is sent while it waits); the poll sees the stop at about 1.5 s.
      const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000, waitPollMs: 100, deadlineInspectMs: 2_500 });
      await manager.start();
      engine.sandboxAutoExit = false;
      engine.clockSkewMs = skew;
      engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
      engine.hooks.start = (c) => {
        if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date(Date.now() + engine.clockSkewMs).toISOString(); }, 1_500);
        return undefined;
      };
      const t0 = Date.now();
      engine.hooks.inspect = (c) => {
        const at = Date.now() - t0;
        if (c.labels[LABEL_ROLE] !== "sandbox" || at < 950 || at >= 1_100) return undefined;
        return sleep(4_000).then(() => undefined);
      };
      const id = randomUUID();
      await manager.create(bundle(id, "print(1)", 1));
      expect(await terminal(manager, id, 10_000)).toMatchObject({ kill_reason: "timeout", failure_code: "timeout" });
      expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
    });
  }

  it("m1: unreadable engine timestamps decide nothing, and a deadline kill reason set during collection discards the outputs", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000, deadlineInspectMs: 3_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.blankTimestamps = true;
    const t0 = Date.now();
    // Exits at 1.1 s (after the 1 s deadline), its wait answering then. The deadline's state read (1 s) fails at
    // 1.4 s, while the output archive (started before then) is read until about 1.7 s: that kills as `timeout`.
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date().toISOString(); }, 1_100);
      return undefined;
    };
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? sleep(1_100 - (Date.now() - t0)).then(() => ({ StatusCode: 0 })) : undefined);
    engine.hooks.inspect = (c) => {
      const at = Date.now() - t0;
      if (c.labels[LABEL_ROLE] !== "sandbox" || at < 950 || at >= 1_050) return undefined;
      return sleep(400).then(() => { throw new DockerError(500, "inspect failed"); });
    };
    engine.hooks.outputArchive = () => sleep(600).then(() => once(buildTar([{ name: "output", type: "directory" }, ...engine.outputFiles])));
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 1));
    expect(await terminal(manager, id, 10_000)).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
    expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
  });

  it("m2: a janitor pass whose engine sweep fails still re-kills a sandbox whose deadline kill wasn't confirmed", async () => {
    const { engine, manager } = await setup({}, { killCallMs: 200 });
    await manager.start();
    engine.sandboxAutoExit = false;
    let refuse = true;
    engine.hooks.kill = () => (refuse ? never() : undefined); // every kill attempt stalls: unconfirmed
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    await sleep(1_000 + 2_000); // the deadline, then all four attempts (200 ms each plus backoff) give up
    expect(manager.status(manager.get(id)).terminal).toBe(false);
    refuse = false;
    const list = engine.listContainers.bind(engine);
    engine.listContainers = async () => { throw new DockerError(500, "engine sweep failed"); };
    try { await manager.reap(); } finally { engine.listContainers = list; }
    expect(await terminal(manager, id, 5_000)).toMatchObject(timedOut);
  });

  it("m3: polling a running sandbox's state doesn't pile abort listeners on the wait's signal", async () => {
    const { engine, manager } = await setup({}, { waitPollMs: 20 });
    await manager.start();
    engine.sandboxAutoExit = false;
    let signal: AbortSignal | undefined;
    const wait = engine.wait.bind(engine);
    (engine as unknown as { wait: (id: string, s?: AbortSignal) => Promise<{ StatusCode: number }> }).wait = (cid: string, s?: AbortSignal) => {
      if (engine.containers.get(cid)?.labels[LABEL_ROLE] === "sandbox") signal = s;
      return wait(cid);
    };
    const added: number[] = [];
    const removed: number[] = [];
    const id = randomUUID();
    const origAdd = AbortSignal.prototype.addEventListener;
    const origRemove = AbortSignal.prototype.removeEventListener;
    AbortSignal.prototype.addEventListener = function (this: AbortSignal, ...a: Parameters<AbortSignal["addEventListener"]>) { if (this === signal) added.push(1); return origAdd.apply(this, a); };
    AbortSignal.prototype.removeEventListener = function (this: AbortSignal, ...a: Parameters<AbortSignal["removeEventListener"]>) { if (this === signal) removed.push(1); return origRemove.apply(this, a); };
    try {
      await manager.create(bundle(id, "while True: pass", 30));
      await sleep(500); // about 25 polls
      expect(added.length).toBeGreaterThan(10);
      expect(added.length - removed.length).toBeLessThanOrEqual(1); // only the current poll's listener
    } finally {
      AbortSignal.prototype.addEventListener = origAdd;
      AbortSignal.prototype.removeEventListener = origRemove;
      await manager.cancel(id);
    }
  });

  it("a deadline during the output volume's creation ends `timeout` before anything starts, leaving nothing", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    const create = engine.createVolume.bind(engine);
    const containersBefore = engine.calls.createContainer ?? 0; // the start-up probe and self-check
    engine.createVolume = async (...a: Parameters<FakeEngine["createVolume"]>) => { await sleep(1_200); return create(...a); };
    const id = randomUUID();
    const created = await manager.create(bundle(id, "print(1)", 1));
    expect(created.status).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
    expect(engine.calls.createContainer ?? 0).toBe(containersBefore);
    await terminal(manager, id);
    expect(executionLeftovers(engine, id)).toEqual({ containers: 0, volumes: 0 });
  });

  it("an out-of-memory stop before the deadline is `oom`; an engine reporting OOM after a deadline kill keeps `timeout`", async () => {
    const { engine, manager } = await setup();
    await manager.start();
    engine.sandboxAutoExit = false;
    let sandbox: FakeContainer | undefined;
    engine.hooks.afterCreate = (c) => { if (c.labels[LABEL_ROLE] === "sandbox") sandbox = c; };
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { c.oomKilled = true; c.running = false; c.exitCode = 137; c.finishedAt = new Date().toISOString(); for (const w of c.waiters.splice(0)) w(137); }, 200);
      return undefined;
    };
    const oom = randomUUID();
    await manager.create(bundle(oom, "x = ' ' * 10**12", 5));
    expect(await terminal(manager, oom)).toMatchObject({ state: "killed", kill_reason: "oom", failure_code: "oom" });
    engine.hooks.start = undefined;
    engine.hooks.kill = () => { if (sandbox) sandbox.oomKilled = true; return undefined; };
    const late = randomUUID();
    await manager.create(bundle(late, "while True: pass", 1));
    expect(await terminal(manager, late)).toMatchObject(timedOut);
  });

  it("a cancel and then the deadline, both kills' replies lost, keeps `cancelled` with no outputs", async () => {
    const { engine, manager } = await setup({}, { killCallMs: 2_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.kill = (n) => (n === 1 ? sleep(1_500).then(() => undefined) : undefined); // the cancel's kill lands after the deadline
    engine.killReplyDelayMs = Infinity;
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    await sleep(300);
    await manager.cancel(id);
    expect(await terminal(manager, id, 15_000)).toMatchObject({ state: "killed", kill_reason: "cancelled", failure_code: "cancelled" });
    expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
  });
});

describe("deadline outcome review, round 2 (ticket 50)", () => {
  const timedOut = { state: "killed", kill_reason: "timeout", failure_code: "timeout", outputs_ready: true };
  const noOutputs = { outputs_collected: false, outputs: [] };
  afterEach(() => { vi.useRealTimers(); });

  it("H1: a deadline kill sent after the deadline's state read failed is final: an engine clock step mid-run and a lost kill reply still end `timeout`", async () => {
    const { engine, manager } = await setup({}, { killCallMs: 300 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.killReplyDelayMs = Infinity; // the kill stops the sandbox; its reply never comes
    const t0 = Date.now();
    engine.hooks.start = (c) => {
      // The engine's clock steps back 500 ms mid-run: StartedAt was taken before, FinishedAt is taken after.
      if (c.labels[LABEL_ROLE] === "sandbox") setTimeout(() => { engine.clockSkewMs = -500; }, 300);
      return undefined;
    };
    // The first state read of the sandbox after 0.8 s (the deadline's, at 1 s) fails.
    let failed = false;
    engine.hooks.inspect = (c) => {
      if (c.labels[LABEL_ROLE] !== "sandbox" || failed || Date.now() - t0 < 800) return undefined;
      failed = true;
      return Promise.reject(new DockerError(500, "inspect failed"));
    };
    const id = randomUUID();
    await manager.create(bundle(id, "while True: pass", 1));
    expect(await terminal(manager, id, 10_000)).toMatchObject(timedOut);
    expect(failed).toBe(true);
    expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
  });

  it("H2: the deadline during `start`, then a cancel while the kills settle after it answers, keeps `timeout`", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.start = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? sleep(1_200).then(() => undefined) : undefined); // deadline 1 s
    engine.hooks.kill = () => sleep(300).then(() => undefined); // each kill takes 300 ms, so the post-start wait lasts
    const id = randomUUID();
    const created = manager.create(bundle(id, "while True: pass", 1));
    await sleep(1_250); // `start` answered at 1.2 s; the pending-start kill is still in flight
    manager.cancel(id);
    await created;
    expect(await terminal(manager, id, 10_000)).toMatchObject(timedOut);
  });

  it("H2: a cancel during `start`, then the deadline while the kills settle after it answers, keeps `cancelled`", async () => {
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000 });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.start = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? sleep(800).then(() => undefined) : undefined);
    engine.hooks.kill = () => sleep(400).then(() => undefined); // the pending-start kills keep the post-start wait past 1 s
    const id = randomUUID();
    const created = manager.create(bundle(id, "while True: pass", 1));
    await sleep(300);
    manager.cancel(id); // `start` still unanswered
    await created;
    expect(await terminal(manager, id, 10_000)).toMatchObject({ state: "killed", kill_reason: "cancelled", failure_code: "cancelled" });
  });

  it("H4: a stop first seen after the deadline is on time only if its run time fits after `start` answered: started late, ran past the deadline → `timeout`", async () => {
    // Deadline 2 s. `start` is answered at 1 s and the engine starts the program then; it exits by itself at 2.6 s
    // (ran 1.6 s, more than the 1 s left after the answer). Its wait is lost and the deadline's state read stalls, so no
    // kill is sent before the poll sees the stop.
    const { engine, manager } = await setup({}, { engineTimeoutMs: 5_000, waitPollMs: 100, deadlineInspectMs: 5_000 /* outlasts the 4 s stall: it answers "not running", no kill */ });
    await manager.start();
    engine.sandboxAutoExit = false;
    engine.hooks.wait = (c) => (c.labels[LABEL_ROLE] === "sandbox" ? never() : undefined);
    engine.hooks.start = (c) => {
      if (c.labels[LABEL_ROLE] !== "sandbox") return undefined;
      setTimeout(() => { c.running = false; c.exitCode = 0; c.finishedAt = new Date().toISOString(); }, 2_600);
      return sleep(1_000).then(() => { c.startedAt = new Date().toISOString(); });
    };
    const t0 = Date.now();
    engine.hooks.inspect = (c) => {
      const at = Date.now() - t0;
      return c.labels[LABEL_ROLE] === "sandbox" && at >= 1_950 && at < 2_100 ? sleep(4_000).then(() => undefined) : undefined;
    };
    const id = randomUUID();
    await manager.create(bundle(id, "print(1)", 2));
    expect(await terminal(manager, id, 15_000)).toMatchObject({ kill_reason: "timeout", failure_code: "timeout" });
    expect(engine.calls.kill ?? 0).toBe(0);
    expect(await manifestOf(manager, id)).toMatchObject(noOutputs);
  });

  it("results expire on the monotonic clock: a wall clock an hour ahead doesn't expire them, the TTL passing does", async () => {
    const { manager } = await setup({ SANDBOX_RESULT_TTL_S: "1" });
    await manager.start();
    const id = randomUUID();
    await manager.create(bundle(id));
    await terminal(manager, id);
    await manager.get(id).done; // cleaned
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 3_600_000);
    await manager.reap();
    expect(manager.status(manager.get(id)).terminal).toBe(true); // still kept
    vi.useRealTimers();
    await sleep(1_100);
    await manager.reap();
    expect(() => manager.get(id)).toThrow(ManagerError);
  });
});
