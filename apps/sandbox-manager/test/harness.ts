/**
 * Runs the Sandbox Manager as Compose configures it (its image, user, read-only root, dropped capabilities, socket
 * and staging mounts, and the environment from `docker compose config`), on a container engine, for the AC-13 suite.
 * Only test-scoped values are overridden: its own staging volume and network, the token verifier, a published
 * loopback port, and limits named by the caller. Like under Compose, the manager finds the staging volume's name and
 * its instance label (here: its container name) from its own container.
 *
 * Needs a container engine with Compose v2 (`docker info`, `docker compose`). Without one the suites skip with the
 * reason; with SANDBOX_TESTS_REQUIRED=1 (CI) they fail instead.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTar, readAll, readTar } from "../src/tar.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function run(cmd: string, args: string[], options: { input?: string; allowFail?: boolean; timeoutMs?: number } = {}) {
  const r = spawnSync(cmd, args, { cwd: REPO, encoding: "utf8", input: options.input, timeout: options.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024 });
  if (!options.allowFail && r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}): ${r.stderr || r.error}`);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
export const docker = (...args: string[]) => run("docker", args).stdout.trim();
export const dockerMaybe = (...args: string[]) => run("docker", args, { allowFail: true });

/** Why the container suites can't run here, or null when they can. */
export function runtimeUnavailable(): string | null {
  const info = run("docker", ["info", "--format", "{{.ServerVersion}}"], { allowFail: true, timeoutMs: 20_000 });
  if (info.status !== 0) return `no container runtime (docker info failed: ${(info.stderr || "docker not found").trim().split("\n")[0]})`;
  const compose = run("docker", ["compose", "version"], { allowFail: true, timeoutMs: 20_000 });
  if (compose.status !== 0) return "docker compose v2 is not available";
  return null;
}

export const SKIP_REASON = runtimeUnavailable();
if (SKIP_REASON && process.env.SANDBOX_TESTS_REQUIRED === "1") {
  throw new Error(`SANDBOX_TESTS_REQUIRED=1 but the sandbox suites can't run: ${SKIP_REASON}`);
}
/** A suite title that carries the skip reason, so it shows in reports too (global-setup.ts prints it as well). */
export const suiteTitle = (title: string) => (SKIP_REASON ? `${title} [skipped: ${SKIP_REASON}]` : title);

interface ComposeService {
  environment?: Record<string, string | null>;
  volumes?: Array<{ type: string; source: string; target: string; read_only?: boolean }>;
  networks?: Record<string, unknown>;
  user?: string;
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  tmpfs?: string[];
  init?: boolean;
  restart?: string;
  ports?: Array<{ host_ip?: string; target: number; published?: string }>;
  healthcheck?: { test?: string[] | string; disable?: boolean };
  privileged?: boolean;
  network_mode?: string;
  image?: string;
}
export interface ComposeConfig {
  services: Record<string, ComposeService>;
  networks: Record<string, { internal?: boolean; name?: string } | null>;
  volumes: Record<string, { name?: string } | null>;
}

let composeCache: ComposeConfig | null = null;
export function composeConfig(): ComposeConfig {
  composeCache ??= JSON.parse(run("docker", ["compose", "-f", "compose.yaml", "config", "--format", "json"]).stdout) as ComposeConfig;
  return composeCache;
}

/** Builds the sandbox and manager images (cached layers make a rebuild quick), unless the caller supplies tags. */
export function ensureImages(): { sandbox: string; manager: string } {
  const sandbox = process.env.SANDBOX_TEST_IMAGE ?? "arp-sandbox:ac13";
  const manager = process.env.SANDBOX_MANAGER_TEST_IMAGE ?? "arp-sandbox-manager:ac13";
  if (!process.env.SANDBOX_TEST_IMAGE) run("docker", ["build", "-q", "-f", "apps/sandbox-image/Dockerfile", "-t", sandbox, "."], { timeoutMs: 1_800_000 });
  if (!process.env.SANDBOX_MANAGER_TEST_IMAGE) run("docker", ["build", "-q", "-f", "apps/sandbox-manager/Dockerfile", "-t", manager, "."], { timeoutMs: 900_000 });
  return { sandbox, manager };
}

export interface Manager {
  url: string;
  token: string;
  container: string;
  instance: string;
  volume: string;
  network: string;
  env: Record<string, string>;
  restart(): Promise<void>;
  /** Waits for the manager to be healthy again after the engine restarted it (restart policy). */
  reconnect(): Promise<void>;
  stop(): void;
}

/** Limits small enough for a 2 CPU / 4 GiB development VM; relations between them are as in production. */
export const TEST_LIMITS: Record<string, string> = {
  SANDBOX_MEMORY_BYTES: String(768 * 1024 * 1024),
  SANDBOX_SCRATCH_BYTES: String(128 * 1024 * 1024),
  SANDBOX_OUTPUT_QUOTA_BYTES: String(64 * 1024 * 1024),
  SANDBOX_OUTPUT_MAX_FILE_BYTES: String(16 * 1024 * 1024),
  SANDBOX_CPUS: "1",
};

export async function startManager(images: { sandbox: string; manager: string }, overrides: Record<string, string> = {}): Promise<Manager> {
  const svc = composeConfig().services["sandbox-manager"]!;
  const suffix = randomBytes(4).toString("hex");
  const volume = `arp-ac13-${suffix}-staging`;
  const network = `arp-ac13-${suffix}`;
  const container = `arp-ac13-${suffix}-manager`;
  const token = randomBytes(24).toString("hex");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(svc.environment ?? {})) if (v !== null) env[k] = v;
  Object.assign(env, {
    DEPLOYMENT_ENV: "ci",
    SANDBOX_MANAGER_TOKEN_SHA256: createHash("sha256").update(token).digest("hex"),
    SANDBOX_IMAGE: images.sandbox,
    ...overrides,
  });

  docker("volume", "create", "--label", `arp.ac13=${suffix}`, volume);
  // Not internal: the test reaches the manager through a published loopback port. Sandboxes join no network at all.
  docker("network", "create", "--label", `arp.ac13=${suffix}`, network);
  const args = ["run", "-d", "--name", container, "--label", `arp.ac13=${suffix}`, "--network", network, "-p", "127.0.0.1::8080"];
  if (svc.init) args.push("--init");
  if (svc.restart) args.push("--restart", svc.restart);
  if (svc.user) args.push("--user", svc.user);
  if (svc.read_only) args.push("--read-only");
  for (const cap of svc.cap_drop ?? []) args.push("--cap-drop", cap);
  for (const opt of svc.security_opt ?? []) args.push("--security-opt", opt);
  for (const t of svc.tmpfs ?? []) args.push("--tmpfs", t);
  for (const v of svc.volumes ?? []) {
    if (v.type === "bind") args.push("-v", `${v.source}:${v.target}${v.read_only ? ":ro" : ""}`);
    else if (v.target === "/staging") args.push("-v", `${volume}:/staging`);
    else throw new Error(`unexpected sandbox-manager volume ${v.source}:${v.target}`);
  }
  for (const [k, v] of Object.entries(env)) if (v !== "") args.push("-e", `${k}=${v}`);
  args.push(images.manager);
  docker(...args);
  const port = docker("port", container, "8080/tcp").split("\n")[0]!.split(":").pop()!;
  const url = `http://127.0.0.1:${port}`;
  // Like under Compose, the manager's instance is its own container ID (unique per manager, kept across restarts).
  const instance = docker("inspect", "-f", "{{.Id}}", container);

  const manager: Manager = {
    url,
    token,
    container,
    instance,
    volume,
    network,
    env,
    async restart() {
      docker("restart", "-t", "0", container);
      await manager.reconnect();
    },
    async reconnect() {
      const deadline = Date.now() + 60_000;
      let port = "";
      while (!port && Date.now() < deadline) {
        port = dockerMaybe("port", container, "8080/tcp").stdout.trim().split("\n")[0]?.split(":").pop() ?? "";
        if (!port) await new Promise((r) => setTimeout(r, 300));
      }
      manager.url = `http://127.0.0.1:${port}`;
      await waitHealthy(manager.url, container);
    },
    stop() {
      dockerMaybe("rm", "-f", "-v", container);
      // Anything the manager left behind (there should be nothing) goes too, so a failed run leaves no debris.
      for (const id of dockerMaybe("ps", "-aq", "--filter", `label=arp.sandbox.instance=${instance}`).stdout.split("\n").filter(Boolean)) dockerMaybe("rm", "-f", "-v", id);
      for (const v of dockerMaybe("volume", "ls", "-q", "--filter", `label=arp.sandbox.instance=${instance}`).stdout.split("\n").filter(Boolean)) dockerMaybe("volume", "rm", "-f", v);
      dockerMaybe("volume", "rm", "-f", volume);
      dockerMaybe("network", "rm", network);
    },
  };
  try {
    await waitHealthy(url, container);
  } catch (e) {
    manager.stop();
    throw e;
  }
  return manager;
}

/**
 * A test that restarts or crashes the manager waits in `reconnect()` up to 60 s for the engine to bring it back (its
 * port) and up to 120 s for it to be healthy: give such a test this timeout, well above both (ticket 29).
 */
export const RESTART_TEST_TIMEOUT_MS = 240_000;

async function waitHealthy(url: string, container: string) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.ok) return;
    } catch {
      /* starting */
    }
    const [running, restarting, restarts] = dockerMaybe("inspect", "-f", "{{.State.Running}} {{.State.Restarting}} {{.RestartCount}}", container).stdout.trim().split(" ");
    if ((running === "false" && restarting === "false") || Number(restarts) > 3) throw new Error(`sandbox-manager exited: ${dockerMaybe("logs", container).stderr}${dockerMaybe("logs", container).stdout}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`sandbox-manager did not become healthy: ${dockerMaybe("logs", container).stdout}`);
}

/** Platform services' ports, for the network fixtures. */
const SERVICE_PORTS: Record<string, number> = { postgres: 5432, redis: 6379, s3: 8333, api: 8080, "mock-simulator": 8080, "sandbox-manager": 8080, "job-worker": 8080, web: 3000 };

/**
 * The real addresses of platform services on any running Compose stack on this engine (read-only: it only inspects
 * them). Empty when no stack runs; the sandbox has no route to any of them either way.
 */
export function composeServiceTargets(): Array<{ service: string; project: string; ip: string; port: number }> {
  const ids = docker("ps", "-q", "--filter", "label=com.docker.compose.service").split("\n").filter(Boolean);
  const targets: Array<{ service: string; project: string; ip: string; port: number }> = [];
  for (const id of ids) {
    const info = JSON.parse(docker("inspect", id))[0] as { Config: { Labels: Record<string, string> }; NetworkSettings: { Networks: Record<string, { IPAddress: string }> } };
    const service = info.Config.Labels["com.docker.compose.service"]!;
    const port = SERVICE_PORTS[service];
    if (!port) continue;
    for (const net of Object.values(info.NetworkSettings.Networks)) {
      if (net.IPAddress) targets.push({ service, project: info.Config.Labels["com.docker.compose.project"] ?? "", ip: net.IPAddress, port });
    }
  }
  return targets;
}

// ---- Client (what the job-worker does in ticket 27) ----

export interface Status {
  execution_id: string;
  state: string;
  terminal: boolean;
  exit_code: number | null;
  kill_reason: string | null;
  failure_code: string | null;
  outputs_ready: boolean;
  error: string | null;
  duration_ms: number | null;
  environment: { image_digest: string; python_version: string; package_manifest_sha256: string };
  limits: Record<string, number>;
}

export function bundle(spec: Record<string, unknown>, code: string, inputs: Record<string, string | Buffer> = {}) {
  return buildTar([
    { name: "execution.json", data: JSON.stringify(spec) },
    { name: "main.py", data: code },
    ...Object.entries(inputs).map(([name, data]) => ({ name: `input/${name}`, data })),
  ]);
}

export class Client {
  constructor(private readonly m: Manager) {}

  private headers(extra: Record<string, string> = {}) {
    return { authorization: `Bearer ${this.m.token}`, ...extra };
  }

  async submit(code: string, options: { timeoutS?: number; workbenchId?: string; inputs?: Record<string, string | Buffer>; id?: string } = {}) {
    const id = options.id ?? randomUUID();
    const spec: Record<string, unknown> = { execution_id: id, workbench_id: options.workbenchId ?? randomUUID() };
    if (options.timeoutS) spec.timeout_s = options.timeoutS;
    const res = await fetch(`${this.m.url}/v1/executions`, { method: "POST", headers: this.headers({ "content-type": "application/x-tar" }), body: bundle(spec, code, options.inputs) });
    const body = (await res.json()) as Status & { code?: string; message?: string };
    return { id, status: res.status, body };
  }

  async status(id: string): Promise<{ status: number; body: Status }> {
    const res = await fetch(`${this.m.url}/v1/executions/${id}`, { headers: this.headers() });
    return { status: res.status, body: (await res.json()) as Status };
  }

  async waitDone(id: string, timeoutMs = 120_000): Promise<Status> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { status, body } = await this.status(id);
      if (status !== 200) throw new Error(`status ${status}: ${JSON.stringify(body)}`);
      if (body.terminal) return body;
      if (Date.now() > deadline) throw new Error(`execution ${id} still ${body.state}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async cancel(id: string) {
    const res = await fetch(`${this.m.url}/v1/executions/${id}/cancel`, { method: "POST", headers: this.headers() });
    return { status: res.status, body: (await res.json()) as Status };
  }

  async outputs(id: string) {
    const res = await fetch(`${this.m.url}/v1/executions/${id}/outputs`, { headers: this.headers() });
    if (res.status !== 200) return { httpStatus: res.status, manifest: null, files: {} as Record<string, Buffer>, stdout: "", stderr: "" };
    const files: Record<string, Buffer> = {};
    let manifest: Record<string, unknown> | null = null;
    let stdout = "";
    let stderr = "";
    for await (const { entry, body } of readTar(res.body as unknown as AsyncIterable<Uint8Array>)) {
      const data = await readAll(body, 256 * 1024 * 1024);
      if (entry.name === "manifest.json") manifest = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
      else if (entry.name === "stdout.log") stdout = data.toString("utf8");
      else if (entry.name === "stderr.log") stderr = data.toString("utf8");
      else files[entry.name.replace(/^files\//, "")] = data;
    }
    return { httpStatus: 200, manifest, files, stdout, stderr };
  }

  async remove(id: string) {
    const res = await fetch(`${this.m.url}/v1/executions/${id}`, { method: "DELETE", headers: this.headers() });
    return res.status;
  }

  /** Runs code to the end and returns status, outputs and logs, then deletes the execution. */
  async run(code: string, options: Parameters<Client["submit"]>[1] = {}) {
    const sub = await this.submit(code, options);
    if (sub.status !== 201) throw new Error(`submit ${sub.status}: ${JSON.stringify(sub.body)}`);
    const status = await this.waitDone(sub.id);
    const out = await this.outputs(sub.id);
    expectGone(this.m, sub.id, "containers");
    const deleted = await this.remove(sub.id);
    if (deleted !== 204) throw new Error(`delete ${deleted}`);
    return { id: sub.id, status, ...out };
  }
}

/**
 * What remains of an execution (or of the whole manager) on the engine and in staging. Every Docker command must
 * succeed: a failing command throws instead of reading as "nothing left".
 */
export function leftovers(m: Manager, id?: string) {
  const filters = ["--filter", `label=arp.sandbox.instance=${m.instance}`, ...(id ? ["--filter", `label=arp.sandbox.execution=${id}`] : [])];
  const lines = (out: string) => out.split("\n").filter(Boolean);
  const containers = lines(docker("ps", "-aq", ...filters));
  const volumes = lines(docker("volume", "ls", "-q", ...filters));
  const staging = lines(docker("exec", m.container, "ls", "-A", "/staging"));
  return { containers, volumes, staging: id ? staging.filter((d) => d === id) : staging };
}

export function expectGone(m: Manager, id: string, what: "containers" | "all") {
  const left = leftovers(m, id);
  if (left.containers.length || left.volumes.length || (what === "all" && left.staging.length)) {
    throw new Error(`execution ${id} left ${JSON.stringify(left)}`);
  }
}
