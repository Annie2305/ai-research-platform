/**
 * A minimal Docker Engine API client over the runtime socket (RA-01: only the Sandbox Manager holds it). API 1.45 is
 * the first with volume sub-path mounts (spike S-3), so older engines are refused at start.
 */
import { Agent, request, type IncomingMessage } from "node:http";

export const API_VERSION = "1.45";
/**
 * Fixed internal (deployment.md): every engine request that isn't a deliberate long poll (`wait`) or a body the caller
 * bounds with its own signal (`logs`, `archive`) is abandoned after this long, so a stalled engine can't hang a request,
 * a kill or a cleanup.
 */
export const ENGINE_TIMEOUT_MS = 30_000;

export class DockerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ContainerSummary {
  Id: string;
  Labels: Record<string, string>;
}
export interface VolumeSummary {
  Name: string;
  Labels: Record<string, string> | null;
}

export class Docker {
  // Long-poll requests (`wait`) hold a socket each; don't let them queue behind each other.
  private readonly agent = new Agent({ keepAlive: true, maxSockets: Infinity });

  constructor(private readonly socketPath: string) {}

  /** A raw request; resolves with the response once headers arrive. Non-2xx responses reject with the body text. */
  raw(method: string, path: string, options: { body?: unknown; query?: Record<string, string | number | boolean>; versioned?: boolean; signal?: AbortSignal; timeoutMs?: number | null } = {}): Promise<IncomingMessage> {
    const qs = options.query ? "?" + new URLSearchParams(Object.entries(options.query).map(([k, v]): [string, string] => [k, String(v)])).toString() : "";
    const prefix = options.versioned === false ? "" : `/v${API_VERSION}`;
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const timeoutMs = options.timeoutMs === undefined ? ENGINE_TIMEOUT_MS : options.timeoutMs;
    const signals = [options.signal, timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs)].filter((x): x is AbortSignal => x !== undefined);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socketPath,
          agent: this.agent,
          method,
          path: prefix + path + qs,
          headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {},
          ...(signal ? { signal } : {}),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) return resolve(res);
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let message = text;
            try {
              message = (JSON.parse(text) as { message?: string }).message ?? text;
            } catch {
              /* plain text */
            }
            reject(new DockerError(status, `${method} ${path}: ${status} ${message}`.trim()));
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  }

  async json<T>(method: string, path: string, options: Parameters<Docker["raw"]>[2] = {}): Promise<T> {
    const res = await this.raw(method, path, options);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async drain(method: string, path: string, options: Parameters<Docker["raw"]>[2] = {}): Promise<void> {
    const res = await this.raw(method, path, options);
    res.resume();
    await new Promise<void>((resolve, reject) => {
      res.on("end", resolve);
      res.on("error", reject);
    });
  }

  version() {
    return this.json<{ Version: string; ApiVersion: string; Os: string; Arch: string }>("GET", "/version", { versioned: false });
  }

  inspectImage(ref: string) {
    return this.json<{ Id: string; RepoDigests: string[] | null; Config: { Env: string[] | null } }>("GET", `/images/${encodeURIComponent(ref)}/json`);
  }

  async createContainer(name: string, spec: Record<string, unknown>): Promise<string> {
    const created = await this.json<{ Id: string }>("POST", "/containers/create", { body: spec, query: { name } });
    return created.Id;
  }

  start(id: string) {
    return this.drain("POST", `/containers/${id}/start`);
  }

  /** Blocks until the container stops (a long poll: no engine timeout; `signal` abandons it). */
  wait(id: string, signal?: AbortSignal) {
    return this.json<{ StatusCode: number }>("POST", `/containers/${id}/wait`, { query: { condition: "not-running" }, timeoutMs: null, ...(signal ? { signal } : {}) });
  }

  inspect(id: string) {
    return this.json<{
      Id: string;
      Name: string;
      State: { Status: string; Running: boolean; OOMKilled: boolean; ExitCode: number; StartedAt: string; FinishedAt: string };
      Config: { Labels: Record<string, string> | null };
      Mounts: Array<{ Type: string; Name?: string; Destination: string }>;
    }>("GET", `/containers/${encodeURIComponent(id)}/json`);
  }

  /** SIGKILLs a container; true if the engine signalled a running one (ticket 29), false if there was nothing to kill. */
  async kill(id: string): Promise<boolean> {
    try {
      await this.drain("POST", `/containers/${id}/kill`, { query: { signal: "SIGKILL" } });
      return true;
    } catch (e) {
      // 404: already gone; 409: not running. Both mean there is nothing left to kill.
      if (!(e instanceof DockerError && (e.status === 404 || e.status === 409))) throw e;
      return false;
    }
  }

  /** Force-removes a container and its anonymous volumes; a missing container is not an error. */
  async remove(id: string): Promise<void> {
    try {
      await this.drain("DELETE", `/containers/${id}`, { query: { force: true, v: true } });
    } catch (e) {
      if (!(e instanceof DockerError && e.status === 404)) throw e;
    }
  }

  /** The multiplexed stdout/stderr log of a container created without a TTY; `signal` bounds headers and body. */
  logs(id: string, options: { signal?: AbortSignal } = {}): Promise<AsyncIterable<Buffer>> {
    return this.raw("GET", `/containers/${id}/logs`, { query: { stdout: true, stderr: true, follow: false }, timeoutMs: options.signal ? null : ENGINE_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
  }

  /** A tar of `path` inside the container, produced by the engine; `signal` bounds headers and body. */
  archive(id: string, path: string, options: { signal?: AbortSignal } = {}): Promise<AsyncIterable<Buffer>> {
    return this.raw("GET", `/containers/${id}/archive`, { query: { path }, timeoutMs: options.signal ? null : ENGINE_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
  }

  /** Runs a command in a running container and returns its exit code and demultiplexed stdout. */
  async exec(id: string, cmd: string[], user: string): Promise<{ exitCode: number; stdout: string }> {
    const created = await this.json<{ Id: string }>("POST", `/containers/${id}/exec`, { body: { Cmd: cmd, User: user, AttachStdout: true, AttachStderr: true, Tty: false } });
    const res = await this.raw("POST", `/exec/${created.Id}/start`, { body: { Detach: false, Tty: false } });
    const out = await demux(res, 64 * 1024);
    const inspected = await this.json<{ ExitCode: number | null; Running: boolean }>("GET", `/exec/${created.Id}/json`);
    return { exitCode: inspected.ExitCode ?? -1, stdout: out.stdout.toString("utf8") };
  }

  listContainers(labelFilters: string[]) {
    return this.json<ContainerSummary[]>("GET", "/containers/json", { query: { all: true, filters: JSON.stringify({ label: labelFilters }) } });
  }

  /**
   * Creates a volume. The engine answers an existing name with that volume instead of an error, so the caller must
   * compare the returned labels with its own before treating the volume as created by it.
   */
  createVolume(name: string, options: { driverOpts: Record<string, string>; labels: Record<string, string> }) {
    return this.json<{ Name: string; Labels: Record<string, string> | null; Options: Record<string, string> | null }>("POST", "/volumes/create", {
      body: { Name: name, Driver: "local", DriverOpts: options.driverOpts, Labels: options.labels },
    });
  }

  /** The volume, or null when there is none by that name. */
  async inspectVolume(name: string) {
    try {
      return await this.json<{ Name: string; Labels: Record<string, string> | null }>("GET", `/volumes/${encodeURIComponent(name)}`);
    } catch (e) {
      if (e instanceof DockerError && e.status === 404) return null;
      throw e;
    }
  }

  /** The container's state, or null when it is gone. */
  async running(id: string): Promise<boolean | null> {
    try {
      return (await this.inspect(id)).State.Running;
    } catch (e) {
      if (e instanceof DockerError && e.status === 404) return null;
      throw e;
    }
  }

  async removeVolume(name: string): Promise<void> {
    try {
      await this.drain("DELETE", `/volumes/${encodeURIComponent(name)}`, { query: { force: true } });
    } catch (e) {
      if (!(e instanceof DockerError && e.status === 404)) throw e;
    }
  }

  async listVolumes(labelFilters: string[]): Promise<VolumeSummary[]> {
    const res = await this.json<{ Volumes: VolumeSummary[] | null }>("GET", "/volumes", { query: { filters: JSON.stringify({ label: labelFilters }) } });
    return res.Volumes ?? [];
  }
}

/**
 * Splits Docker's multiplexed stream (8-byte frame headers: stream id, 3 zero bytes, big-endian length) into stdout
 * and stderr, keeping at most `max` bytes of each (the newest when `keep` is "tail").
 */
export async function demux(source: AsyncIterable<Buffer | string>, max: number, keep: "head" | "tail" = "head") {
  const streams = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const sizes = { stdout: 0, stderr: 0 };
  const totals = { stdout: 0, stderr: 0 };
  let pending = Buffer.alloc(0);
  const push = (which: "stdout" | "stderr", data: Buffer) => {
    totals[which] += data.length;
    streams[which].push(data);
    sizes[which] += data.length;
    if (keep === "head") {
      while (sizes[which] > max) {
        const last = streams[which].pop()!;
        const over = sizes[which] - max;
        sizes[which] -= last.length;
        if (last.length > over) {
          streams[which].push(last.subarray(0, last.length - over));
          sizes[which] += last.length - over;
        }
      }
    } else {
      while (sizes[which] > max) {
        const first = streams[which].shift()!;
        const over = sizes[which] - max;
        sizes[which] -= first.length;
        if (first.length > over) {
          streams[which].unshift(first.subarray(over));
          sizes[which] += first.length - over;
        }
      }
    }
  };
  for await (const raw of source) {
    pending = pending.length ? Buffer.concat([pending, Buffer.from(raw)]) : Buffer.from(raw);
    while (pending.length >= 8) {
      const length = pending.readUInt32BE(4);
      if (pending.length < 8 + length) break;
      const kind = pending[0];
      const data = pending.subarray(8, 8 + length);
      if (kind === 1) push("stdout", data);
      else if (kind === 2) push("stderr", data);
      pending = pending.subarray(8 + length);
    }
  }
  return { stdout: Buffer.concat(streams.stdout), stderr: Buffer.concat(streams.stderr), stdoutBytes: totals.stdout, stderrBytes: totals.stderr };
}
