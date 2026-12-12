import type { SandboxManagerComponents } from "@arp/shared-types";
import { buildTar, readAll, readTar } from "./tar.ts";

/**
 * The job-worker's client for the Sandbox Manager control API (docs/api/sandbox-manager.openapi.yaml, ADR-016,
 * security-boundaries §4.4). Only the job-worker holds `SANDBOX_MANAGER_TOKEN`; the manager holds its SHA-256. Bundles
 * go in and result archives come out as tars of regular files.
 */

export type ExecutionStatus = SandboxManagerComponents["schemas"]["ExecutionStatus"];
export type OutputManifest = SandboxManagerComponents["schemas"]["OutputManifest"];

/** A refusal or failure from the manager. `status` 0: it couldn't be reached (or answered something unreadable). */
export class SandboxError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryable: boolean) {
    super(message);
  }
}

export interface ExecutionResult {
  manifest: OutputManifest;
  stdout: Buffer;
  stderr: Buffer;
  /** Accepted outputs by their path relative to /output. */
  files: Map<string, Buffer>;
  /** Outputs not read because the ones before them already reached `maxBytes` (or one alone is larger). */
  overLimit: string[];
}

export interface SandboxManagerClient {
  /** `args`: a script tool call's arguments as JSON text, staged at /input/.platform/args.json (ticket 36). */
  create(spec: { execution_id: string; workbench_id: string; timeout_s: number }, code: string, inputs: { name: string; bytes: Buffer }[], args?: string): Promise<{ created: boolean; status: ExecutionStatus }>;
  status(id: string): Promise<ExecutionStatus>;
  cancel(id: string): Promise<ExecutionStatus>;
  /** `timeoutMs`: the whole read, bounded by what remains of the job's collection margin. */
  outputs(id: string, maxBytes: number, timeoutMs?: number): Promise<ExecutionResult>;
  remove(id: string): Promise<void>;
}

export interface HttpSandboxClientOptions {
  baseUrl: string;
  token: string;
  /** Per request (default 30 s); a create with large inputs gets `uploadTimeoutMs`. */
  timeoutMs?: number;
  uploadTimeoutMs?: number;
}

export class HttpSandboxClient implements SandboxManagerClient {
  constructor(private readonly o: HttpSandboxClientOptions) {}

  private async request(method: string, path: string, init: { body?: Buffer; contentType?: string; timeoutMs?: number } = {}): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.o.baseUrl.replace(/\/+$/, "")}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.o.token}`, ...(init.contentType ? { "content-type": init.contentType } : {}) },
        ...(init.body ? { body: new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength) } : {}),
        // A positive integer: AbortSignal.timeout throws ERR_OUT_OF_RANGE on a fraction (timeouts derived from
        // performance.now() are fractional; ticket 50).
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(init.timeoutMs ?? this.o.timeoutMs ?? 30_000))),
      });
    } catch (e) {
      throw new SandboxError(0, "sandbox_unreachable", `The Sandbox Manager couldn't be reached: ${(e as Error).message}`, true);
    }
    if (res.ok) return res;
    let body: { code?: string; message?: string; retryable?: boolean } = {};
    try { body = (await res.json()) as typeof body; } catch { /* not JSON */ }
    const retryable = body.retryable ?? (res.status >= 500 || res.status === 429);
    throw new SandboxError(res.status, body.code ?? `http_${res.status}`, body.message ?? `The Sandbox Manager answered ${res.status}`, retryable);
  }

  private async json<T>(res: Response): Promise<T> {
    try { return (await res.json()) as T; } catch (e) {
      throw new SandboxError(0, "sandbox_unreadable", `The Sandbox Manager's answer couldn't be read: ${(e as Error).message}`, true);
    }
  }

  async create(spec: { execution_id: string; workbench_id: string; timeout_s: number }, code: string, inputs: { name: string; bytes: Buffer }[], args?: string) {
    // Order fixed by the contract: execution.json, main.py, args.json (a script tool call only), then input/<as>.
    const bundle = buildTar([
      { name: "execution.json", data: JSON.stringify(spec) },
      { name: "main.py", data: code },
      ...(args !== undefined ? [{ name: "args.json", data: args }] : []),
      ...inputs.map((i) => ({ name: `input/${i.name}`, data: i.bytes })),
    ]);
    const res = await this.request("POST", "/v1/executions", { body: bundle, contentType: "application/x-tar", timeoutMs: this.o.uploadTimeoutMs ?? 300_000 });
    return { created: res.status === 201, status: await this.json<ExecutionStatus>(res) };
  }

  async status(id: string) {
    return this.json<ExecutionStatus>(await this.request("GET", `/v1/executions/${id}`));
  }

  async cancel(id: string) {
    return this.json<ExecutionStatus>(await this.request("POST", `/v1/executions/${id}/cancel`));
  }

  /**
   * The result archive. Output files are read until they total `maxBytes` (the job-worker buffers a run's outputs until
   * they commit together); any further file is skipped and listed in `overLimit`. The logs are capped by the manager.
   */
  async outputs(id: string, maxBytes: number, timeoutMs = 60_000): Promise<ExecutionResult> {
    const res = await this.request("GET", `/v1/executions/${id}/outputs`, { timeoutMs });
    if (!res.body) throw new SandboxError(0, "sandbox_unreadable", "The result archive was empty", true);
    let manifest: OutputManifest | undefined;
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    const files = new Map<string, Buffer>();
    const overLimit: string[] = [];
    let sawStdout = false, sawStderr = false;
    let total = 0;
    try {
      for await (const { entry, body } of readTar(res.body as unknown as AsyncIterable<Uint8Array>)) {
        if (entry.type !== "file") continue; // the manager sends regular files only
        if (entry.name === "manifest.json") manifest = JSON.parse((await readAll(body, 4 * 1024 * 1024)).toString("utf8")) as OutputManifest;
        else if (entry.name === "stdout.log") { stdout = await readAll(body, 64 * 1024 * 1024); sawStdout = true; }
        else if (entry.name === "stderr.log") { stderr = await readAll(body, 64 * 1024 * 1024); sawStderr = true; }
        else if (entry.name.startsWith("files/")) {
          const name = entry.name.slice("files/".length);
          if (total + entry.size > maxBytes) { overLimit.push(name); continue; } // its body is skipped
          total += entry.size;
          files.set(name, await readAll(body, entry.size));
        }
      }
    } catch (e) {
      if (e instanceof SandboxError) throw e;
      throw new SandboxError(0, "sandbox_unreadable", `The result archive couldn't be read: ${(e as Error).message}`, true);
    }
    // The manager always sends the manifest and both logs first: an archive without them is incomplete (a collection
    // failure, never retried as if it were transient).
    const missing = [!manifest && "manifest.json", !sawStdout && "stdout.log", !sawStderr && "stderr.log"].filter(Boolean);
    if (missing.length || !manifest) throw new SandboxError(502, "archive_incomplete", `The result archive is incomplete (missing ${missing.join(", ")})`, false);
    return { manifest, stdout, stderr, files, overLimit };
  }

  async remove(id: string) {
    await this.request("DELETE", `/v1/executions/${id}`);
  }
}
