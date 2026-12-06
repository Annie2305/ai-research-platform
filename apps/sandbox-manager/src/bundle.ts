/**
 * Staging an execution bundle (security-boundaries §4.2). The job-worker sends `POST /v1/executions` a tar:
 *   execution.json   first: { execution_id, workbench_id, timeout_s? }
 *   main.py          the code (≤ SANDBOX_CODE_MAX_BYTES)
 *   args.json        optional: a script tool call's validated arguments (≤ SANDBOX_CODE_MAX_BYTES; ticket 36)
 *   input/<as>       each pinned input, already authorised and hash-verified by the job-worker
 * Only regular files are accepted. Inputs are written to `<staging>/<id>/input/<as>`, the code to
 * `<staging>/<id>/input/.platform/main.py` and the arguments to `.platform/args.json`, files mode 0444; that directory
 * is mounted read-only at /input. `.platform` is reserved: no input may take that name, so only the platform's own
 * files are ever there.
 */
import { createWriteStream } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import type { Limits } from "./config.ts";
import { readAll, readTar, type TarEntry } from "./tar.ts";

export class BundleError extends Error {
  constructor(readonly code: "validation_failed" | "payload_too_large", message: string) {
    super(message);
  }
}

export interface ExecutionSpec {
  executionId: string;
  workbenchId: string;
  timeoutS: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const INPUT_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/** Validates `execution.json`. */
export function parseSpec(raw: Buffer, limits: Limits): ExecutionSpec {
  let doc: unknown;
  try {
    doc = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new BundleError("validation_failed", "execution.json is not valid JSON");
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new BundleError("validation_failed", "execution.json must be an object");
  const o = doc as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!["execution_id", "workbench_id", "timeout_s"].includes(key)) throw new BundleError("validation_failed", `execution.json: unknown field ${key}`);
  }
  if (typeof o.execution_id !== "string" || !UUID.test(o.execution_id)) throw new BundleError("validation_failed", "execution_id must be a lowercase UUID");
  if (typeof o.workbench_id !== "string" || !UUID.test(o.workbench_id)) throw new BundleError("validation_failed", "workbench_id must be a lowercase UUID");
  let timeoutS = limits.defaultTimeoutS;
  if (o.timeout_s !== undefined) {
    if (typeof o.timeout_s !== "number" || !Number.isInteger(o.timeout_s) || o.timeout_s < 1 || o.timeout_s > limits.maxTimeoutS) {
      throw new BundleError("validation_failed", `timeout_s must be an integer from 1 to ${limits.maxTimeoutS}`);
    }
    timeoutS = o.timeout_s;
  }
  return { executionId: o.execution_id, workbenchId: o.workbench_id, timeoutS };
}

/**
 * Reads the bundle's first entry (the spec). The returned iterator continues with the remaining entries, which
 * `stageBundle` writes once the execution is admitted.
 */
export async function openBundle(source: AsyncIterable<Buffer | Uint8Array | string>, limits: Limits) {
  const entries = readTar(source)[Symbol.asyncIterator]();
  const first = await entries.next();
  if (first.done || first.value.entry.name !== "execution.json" || first.value.entry.type !== "file") {
    throw new BundleError("validation_failed", "the bundle must start with execution.json");
  }
  const spec = parseSpec(await readAll(first.value.body, 16 * 1024).catch(() => {
    throw new BundleError("validation_failed", "execution.json is too large");
  }), limits);
  return { spec, rest: entries };
}

function capped(max: number, what: () => string) {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      total += chunk.length;
      if (total > max) cb(new BundleError("payload_too_large", what()));
      else cb(null, chunk);
    },
  });
}

/** Writes main.py and the inputs into `inputDir`, enforcing names, types, counts and sizes. */
export async function stageBundle(rest: AsyncIterator<{ entry: TarEntry; body: AsyncIterable<Buffer> }>, inputDir: string, limits: Limits): Promise<{ inputs: Array<{ name: string; size: number }>; args: boolean }> {
  const platformDir = join(inputDir, ".platform");
  await mkdir(platformDir, { recursive: true, mode: 0o755 });
  const inputs: Array<{ name: string; size: number }> = [];
  const names = new Set<string>();
  let haveCode = false;
  let haveArgs = false;
  let inputBytes = 0;

  for (;;) {
    const next = await rest.next();
    if (next.done) break;
    const { entry, body } = next.value;
    if (entry.type === "directory" && (entry.name === "input" || entry.name === "input/")) continue;
    if (entry.type !== "file") throw new BundleError("validation_failed", `bundle entries must be regular files (${entry.name} is a ${entry.type})`);

    if (entry.name === "main.py") {
      if (haveCode) throw new BundleError("validation_failed", "main.py appears twice");
      if (entry.size > limits.codeMaxBytes) throw new BundleError("payload_too_large", `the code exceeds ${limits.codeMaxBytes} bytes`);
      const target = join(platformDir, "main.py");
      await pipeline(Readable.from(body), capped(limits.codeMaxBytes, () => "the code is too large"), createWriteStream(target, { flags: "wx", mode: 0o444 }));
      await chmod(target, 0o444);
      haveCode = true;
      continue;
    }

    if (entry.name === "args.json") {
      // After main.py and before the inputs, as the job-worker sends it.
      if (!haveCode || haveArgs || names.size) throw new BundleError("validation_failed", "args.json must come once, after main.py and before the inputs");
      if (entry.size > limits.codeMaxBytes) throw new BundleError("payload_too_large", `the arguments exceed ${limits.codeMaxBytes} bytes`);
      const target = join(platformDir, "args.json");
      await pipeline(Readable.from(body), capped(limits.codeMaxBytes, () => "the arguments are too large"), createWriteStream(target, { flags: "wx", mode: 0o444 }));
      await chmod(target, 0o444);
      haveArgs = true;
      continue;
    }

    const name = entry.name.startsWith("input/") ? entry.name.slice("input/".length) : null;
    if (name === null || !INPUT_NAME.test(name) || name === "." || name === ".." || name === ".platform") {
      throw new BundleError("validation_failed", `unexpected bundle entry ${JSON.stringify(entry.name.slice(0, 200))}; inputs are input/<name> with name matching [A-Za-z0-9._-]{1,128}`);
    }
    if (names.has(name)) throw new BundleError("validation_failed", `input ${name} appears twice`);
    names.add(name);
    if (names.size > limits.inputMaxFiles) throw new BundleError("payload_too_large", `at most ${limits.inputMaxFiles} inputs`);
    inputBytes += entry.size;
    if (inputBytes > limits.inputMaxBytes) throw new BundleError("payload_too_large", `inputs exceed ${limits.inputMaxBytes} bytes in total`);
    const target = join(inputDir, name);
    await pipeline(Readable.from(body), createWriteStream(target, { flags: "wx", mode: 0o444 }));
    await chmod(target, 0o444);
    inputs.push({ name, size: entry.size });
  }
  if (!haveCode) throw new BundleError("validation_failed", "the bundle has no main.py");
  // Directories stay root-owned 0755 (the sandbox's UID can't write them, and the mount is read-only anyway).
  return { inputs, args: haveArgs };
}
