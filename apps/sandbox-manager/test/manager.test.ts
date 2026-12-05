/**
 * The manager's lifecycle against an engine double (review round 2): engine calls that never settle, ambiguous
 * creates, collection failures and their staging charge, crash-recovery order, exclusive staging directories, and
 * cancels during cleanup. The container suites (ac13-sandbox-security.test.ts) cover the real engine.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
}

/** An in-memory engine. Hooks make a call hang, throw, or create and then throw (a lost response). */
class FakeEngine {
  containers = new Map<string, FakeContainer>();
  volumes = new Map<string, { Name: string; Labels: Record<string, string> | null; Options: Record<string, string> | null }>();
  outputFiles: Array<{ name: string; data: string }> = [{ name: "output/a.txt", data: "a" }];
  sandboxAutoExit = true;
  calls: Record<string, number> = {};
  hooks: {
    start?: (c: FakeContainer) => Promise<void> | undefined;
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
    return { Id: c.id, Name: `/${c.name}`, State: { Status: c.running ? "running" : "exited", Running: c.running, OOMKilled: false, ExitCode: c.exitCode, StartedAt: "", FinishedAt: "" }, Config: { Labels: c.labels }, Mounts: [] };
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
    const hook = this.hooks.start?.(c);
    if (hook) await hook;
    c.running = true;
    const role = c.labels[LABEL_ROLE];
    if (role === "selfcheck" || (role === "sandbox" && this.sandboxAutoExit)) setImmediate(() => this.stop(c, 0));
  }
  wait(id: string) {
    const c = this.find(id)!;
    if (!c.running) return Promise.resolve({ StatusCode: c.exitCode });
    return new Promise<{ StatusCode: number }>((resolve) => c.waiters.push((code) => resolve({ StatusCode: code })));
  }
  async logs(id: string, _o?: { signal?: AbortSignal }): Promise<AsyncIterable<Buffer>> {
    const c = this.find(id)!;
    if (c.labels[LABEL_ROLE] === "selfcheck") return once(frame(1, await readFile(join(this.stagingDir, c.subpath!, "check"), "utf8")));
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
    if (c?.running) this.stop(c, 137);
  }
  async running(id: string) {
    const c = this.find(id);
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

async function setup(env: Record<string, string> = {}, options: { engineTimeoutMs?: number } = {}) {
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
