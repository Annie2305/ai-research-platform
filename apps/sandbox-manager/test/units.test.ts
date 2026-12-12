/** Unit tests: tar reader/writer, structural output validation, bundle staging, configuration and the token check. */
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BundleError, openBundle, stageBundle } from "../src/bundle.ts";
import { ConfigError, DEFAULT_LIMITS, KNOWN_DEV_VERIFIERS, LIMIT_VARIABLES, loadConfig, loadLimits, reservationBytes, unexpectedVariables } from "../src/config.ts";
import { killUntilStopped, retry } from "../src/retry.ts";
import { demux } from "../src/docker.ts";
import { collectOutputs, normaliseOutputPath } from "../src/outputs.ts";
import { authorised } from "../src/server.ts";
import { buildTar, readAll, readTar, TarError } from "../src/tar.ts";

const MiB = 1024 * 1024;
const bundle = (spec: Record<string, unknown>, code: string, inputs: Record<string, string> = {}) =>
  buildTar([{ name: "execution.json", data: JSON.stringify(spec) }, { name: "main.py", data: code }, ...Object.entries(inputs).map(([n, data]) => ({ name: `input/${n}`, data }))]);
const GiB = 1024 * MiB;
async function* chunks(buf: Buffer, size = 700) {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}
const dirs: string[] = [];
async function tempDir() {
  const d = await mkdtemp(join(tmpdir(), "arp-sbx-unit-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("tar", () => {
  it("round-trips files, directories and links, with PAX for long and non-ASCII names, across chunk boundaries", async () => {
    const long = "d".repeat(120) + "/" + "f".repeat(110) + ".csv";
    const tar = buildTar([
      { name: "dir", type: "directory" },
      { name: "dir/a.txt", data: "hello" },
      { name: long, data: Buffer.alloc(1500, 7) },
      { name: "ünïcode.txt", data: "u" },
      { name: "link", type: "symlink", linkname: "/etc/passwd" },
      { name: "hard", type: "hardlink", linkname: "dir/a.txt" },
      { name: "fifo", type: "fifo" },
      { name: "dev", type: "chardev" },
      { name: "empty.txt", data: "" },
    ]);
    const seen: Array<[string, string, number, string, string]> = [];
    for await (const { entry, body } of readTar(chunks(tar, 333))) {
      const data = await readAll(body, MiB);
      seen.push([entry.name, entry.type, entry.size, entry.linkname, createHash("sha256").update(data).digest("hex").slice(0, 8)]);
    }
    const h = (b: Buffer | string) => createHash("sha256").update(b).digest("hex").slice(0, 8);
    expect(seen).toEqual([
      ["dir", "directory", 0, "", h("")],
      ["dir/a.txt", "file", 5, "", h("hello")],
      [long, "file", 1500, "", h(Buffer.alloc(1500, 7))],
      ["ünïcode.txt", "file", 1, "", h("u")],
      ["link", "symlink", 0, "/etc/passwd", h("")],
      ["hard", "hardlink", 0, "dir/a.txt", h("")],
      ["fifo", "fifo", 0, "", h("")],
      ["dev", "chardev", 0, "", h("")],
      ["empty.txt", "file", 0, "", h("")],
    ]);
  });

  it("skips unread bodies and rejects corrupt or truncated archives", async () => {
    const tar = buildTar([{ name: "a", data: "x".repeat(2000) }, { name: "b", data: "y" }]);
    const names: string[] = [];
    for await (const { entry } of readTar(chunks(tar))) names.push(entry.name);
    expect(names).toEqual(["a", "b"]);

    const corrupt = Buffer.from(tar);
    corrupt[10] = corrupt[10]! ^ 0xff;
    await expect(async () => {
      for await (const _ of readTar(chunks(corrupt))) void _;
    }).rejects.toThrow(TarError);
    await expect(async () => {
      for await (const { body } of readTar(chunks(tar.subarray(0, 1024)))) await readAll(body, MiB);
    }).rejects.toThrow(/truncated/);
  });

  it("reads GNU long names and POSIX ustar prefixes", async () => {
    // GNU 'L' record followed by an entry whose own name field is a truncated placeholder.
    const name = "g".repeat(150) + ".txt";
    const gnu = buildTar([{ name: "././@LongLink", data: name + "\0" }, { name: "placeholder", data: "z" }]);
    // Turn the first header into type 'L'.
    gnu[156] = "L".charCodeAt(0);
    let sum = 0;
    gnu.fill(0x20, 148, 156);
    for (let i = 0; i < 512; i++) sum += gnu[i]!;
    gnu.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
    const got: string[] = [];
    for await (const { entry } of readTar(chunks(gnu))) got.push(entry.name);
    expect(got).toEqual([name]);
  });
});

describe("structural output validation (security-boundaries §4.3)", () => {
  it("normalises paths: relative, at most 4 segments of [A-Za-z0-9._-]{1,128}", () => {
    expect(normaliseOutputPath("a/b/c/d.csv")).toBe("a/b/c/d.csv");
    expect(normaliseOutputPath("./x.txt")).toBe("x.txt");
    for (const bad of ["a/b/c/d/e.csv", "/etc/passwd", "../x", "a/../x", "a/./x", "a//b", "sp ace.txt", "ü.txt", "x".repeat(129), "", "a\nb"]) {
      expect(normaliseOutputPath(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("accepts regular files with hashes and rejects links (both hard-link names), devices, FIFOs, bad paths, oversize and excess files", async () => {
    const dest = await tempDir();
    const tar = buildTar([
      { name: "output", type: "directory" },
      { name: "output/ok.csv", data: "1,2\n" },
      { name: "output/sub", type: "directory" },
      { name: "output/sub/ok.json", data: "{}" },
      { name: "output/target.txt", data: "t" },
      { name: "output/alias.txt", type: "hardlink", linkname: "output/target.txt" },
      { name: "output/sym", type: "symlink", linkname: "/etc/shadow" },
      { name: "output/null", type: "chardev" },
      { name: "output/pipe", type: "fifo" },
      { name: "output/a/b/c/d/deep.txt", data: "d" },
      { name: "output/bad name.txt", data: "b" },
      { name: "output/big.bin", data: Buffer.alloc(101) },
      { name: "elsewhere/x.txt", data: "x" },
    ]);
    const r = await collectOutputs(chunks(tar), dest, { maxFiles: 50, maxFileBytes: 100, maxTotalBytes: 1000 });
    expect(r.accepted).toEqual([
      { path: "ok.csv", size: 4, sha256: createHash("sha256").update("1,2\n").digest("hex") },
      { path: "sub/ok.json", size: 2, sha256: createHash("sha256").update("{}").digest("hex") },
    ]);
    expect(Object.fromEntries(r.rejected.map((x) => [x.name, x.reason]))).toEqual({
      "alias.txt": "hard_link",
      "target.txt": "hard_link",
      sym: "symlink",
      null: "device",
      pipe: "fifo",
      "a/b/c/d/deep.txt": "invalid_path",
      "bad name.txt": "invalid_path",
      "big.bin": "file_too_large",
      "elsewhere/x.txt": "invalid_path",
    });
    expect(r.exceeded).toBeNull();
    expect(r.fileCount).toBe(8); // every regular file and hard-link name, rejected ones included

    // Only accepted files are on disk; the hard-link target written before the link was seen is gone again.
    expect((await readdir(dest, { recursive: true })).sort()).toEqual(["ok.csv", "sub", "sub/ok.json"]);
    expect(await readFile(join(dest, "ok.csv"), "utf8")).toBe("1,2\n");
  });

  it("rejects both names of a hard link when the link header comes before its target", async () => {
    const dest = await tempDir();
    const tar = buildTar([
      { name: "output/alias.txt", type: "hardlink", linkname: "output/target.txt" },
      { name: "output/target.txt", data: "t" },
      { name: "output/ok.txt", data: "ok" },
    ]);
    const r = await collectOutputs(chunks(tar), dest, { maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 1000 });
    expect(r.accepted.map((a) => a.path)).toEqual(["ok.txt"]);
    expect(Object.fromEntries(r.rejected.map((x) => [x.name, x.reason]))).toEqual({ "alias.txt": "hard_link", "target.txt": "hard_link" });
    expect(await readdir(dest)).toEqual(["ok.txt"]);
  });

  it("counts every regular file, rejected ones too, against the file cap; over it, nothing is kept", async () => {
    const dest = await tempDir();
    const tar = buildTar([
      { name: "output/a.txt", data: "a" },
      { name: "output/bad name.txt", data: "b" },
      { name: "output/big.bin", data: Buffer.alloc(200) },
    ]);
    const r = await collectOutputs(chunks(tar), dest, { maxFiles: 2, maxFileBytes: 100, maxTotalBytes: 10_000 });
    expect(r.exceeded).toBe("files");
    expect(r.accepted).toEqual([]);
    expect(await readdir(dest)).toEqual([]);
  });

  it("charges logical bytes (rejected and oversized files too) before reading a body, stops at the budget and keeps nothing", async () => {
    const dest = await tempDir();
    let served = 0;
    const tar = buildTar([
      { name: "output/a.txt", data: "x".repeat(40) },
      { name: "output/big.bin", data: Buffer.alloc(5000) }, // over the per-file cap: not written, still charged
      { name: "output/after.txt", data: "never read" },
    ]);
    async function* counting() {
      for await (const c of chunks(tar, 512)) {
        served += c.length;
        yield c;
      }
    }
    const r = await collectOutputs(counting(), dest, { maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 1000 });
    expect(r.exceeded).toBe("bytes");
    expect(r.accepted).toEqual([]);
    expect(r.logicalBytes).toBe(5040);
    expect(await readdir(dest)).toEqual([]);
    // Stopped at big.bin's header: its 5000-byte body was never read.
    expect(served).toBeLessThan(2048);
  });

  it("an aborted collection stops", async () => {
    const dest = await tempDir();
    const ac = new AbortController();
    ac.abort(new Error("collection timed out"));
    const tar = buildTar([{ name: "output/a.txt", data: "a" }]);
    await expect(collectOutputs(chunks(tar), dest, { maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 1000 }, { signal: ac.signal })).rejects.toThrow(/timed out/);
  });

  it("reports untrusted names printably and bounded", async () => {
    const dest = await tempDir();
    const tar = buildTar([{ name: "output/x\u0007\u001b[31m" + "y".repeat(600), type: "symlink", linkname: "z" }]);
    const r = await collectOutputs(chunks(tar), dest, { maxFiles: 5, maxFileBytes: 100, maxTotalBytes: 1000 });
    expect(r.rejected[0]!.name).not.toMatch(/[\u0000-\u001f]/);
    expect(r.rejected[0]!.name.length).toBeLessThanOrEqual(513);
  });
});

describe("bundle staging", () => {
  const limits = { ...DEFAULT_LIMITS, inputMaxFiles: 2, inputMaxBytes: 10, codeMaxBytes: 20 };
  const spec = { execution_id: "11111111-2222-4333-8444-555555555555", workbench_id: "66666666-7777-4888-8999-000000000000" };

  it("stages main.py under .platform and inputs read-only", async () => {
    const dir = join(await tempDir(), "input");
    const { spec: s, rest } = await openBundle(chunks(bundle({ ...spec, timeout_s: 5 }, "print(1)", { "data.csv": "a,b" })), limits);
    expect(s).toEqual({ executionId: spec.execution_id, workbenchId: spec.workbench_id, timeoutS: 5 });
    await stageBundle(rest, dir, limits);
    expect(await readFile(join(dir, ".platform/main.py"), "utf8")).toBe("print(1)");
    expect(await readFile(join(dir, "data.csv"), "utf8")).toBe("a,b");
    expect((await stat(join(dir, "data.csv"))).mode & 0o777).toBe(0o444);
    expect((await stat(join(dir, ".platform/main.py"))).mode & 0o777).toBe(0o444);
  });

  it("stages a script call's args.json under .platform, read-only, and nothing else can land there (ticket 36)", async () => {
    const dir = join(await tempDir(), "input");
    const tar = buildTar([{ name: "execution.json", data: JSON.stringify(spec) }, { name: "main.py", data: "print(1)" }, { name: "args.json", data: '{"a":1}' }, { name: "input/data.csv", data: "a,b" }]);
    const { rest } = await openBundle(chunks(tar), limits);
    expect(await stageBundle(rest, dir, limits)).toEqual({ inputs: [{ name: "data.csv", size: 3 }], args: true });
    expect(await readFile(join(dir, ".platform/args.json"), "utf8")).toBe('{"a":1}');
    expect((await stat(join(dir, ".platform/args.json"))).mode & 0o777).toBe(0o444);
    const refuse = async (entries: Parameters<typeof buildTar>[0], code: string) => {
      const err = await (async () => {
        const { rest: r } = await openBundle(chunks(buildTar([{ name: "execution.json", data: JSON.stringify(spec) }, ...entries])), limits);
        await stageBundle(r, join(await tempDir(), "input"), limits);
      })().catch((e: unknown) => e);
      expect((err as BundleError).code, JSON.stringify(entries.map((e) => e.name))).toBe(code);
    };
    await refuse([{ name: "args.json", data: "{}" }, { name: "main.py", data: "x" }], "validation_failed"); // before main.py
    await refuse([{ name: "main.py", data: "x" }, { name: "args.json", data: "{}" }, { name: "args.json", data: "{}" }], "validation_failed");
    await refuse([{ name: "main.py", data: "x" }, { name: "input/a", data: "1" }, { name: "args.json", data: "{}" }], "validation_failed"); // after an input
    await refuse([{ name: "main.py", data: "x" }, { name: "args.json", data: "x".repeat(21) }], "payload_too_large");
    await refuse([{ name: "main.py", data: "x" }, { name: "input/.platform", data: "{}" }], "validation_failed");
    await refuse([{ name: "main.py", data: "x" }, { name: "input/.platform/args.json", data: "{}" }], "validation_failed");
    await refuse([{ name: "main.py", data: "x" }, { name: ".platform/args.json", data: "{}" }], "validation_failed");
    // Without args.json there is none.
    const plain = join(await tempDir(), "input");
    const { rest: r2 } = await openBundle(chunks(bundle(spec, "print(1)")), limits);
    expect((await stageBundle(r2, plain, limits)).args).toBe(false);
    await expect(stat(join(plain, ".platform/args.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("defaults the timeout and refuses bad specs, names, types, counts and sizes", async () => {
    const { spec: s } = await openBundle(chunks(bundle(spec, "x")), limits);
    expect(s.timeoutS).toBe(120);
    const refuse = async (tar: Buffer, code: string) => {
      const dir = join(await tempDir(), "input");
      const err = await (async () => {
        const { rest } = await openBundle(chunks(tar), limits);
        await stageBundle(rest, dir, limits);
      })().catch((e: unknown) => e);
      expect(err, code).toBeInstanceOf(BundleError);
      expect((err as BundleError).code).toBe(code);
    };
    await refuse(bundle({ ...spec, timeout_s: 601 }, "x"), "validation_failed");
    await refuse(bundle({ ...spec, timeout_s: 0 }, "x"), "validation_failed");
    await refuse(bundle({ ...spec, extra: 1 }, "x"), "validation_failed");
    await refuse(bundle({ ...spec, execution_id: "../../etc" }, "x"), "validation_failed");
    await refuse(buildTar([{ name: "main.py", data: "x" }]), "validation_failed");
    await refuse(bundle(spec, "x".repeat(21)), "payload_too_large");
    await refuse(bundle(spec, "x", { ".platform": "y" }), "validation_failed");
    await refuse(bundle(spec, "x", { "..": "y" }), "validation_failed");
    await refuse(bundle(spec, "x", { "a b": "y" }), "validation_failed");
    await refuse(bundle(spec, "x", { a: "1", b: "2", c: "3" }), "payload_too_large");
    await refuse(bundle(spec, "x", { a: "12345678901" }), "payload_too_large");
    await refuse(buildTar([{ name: "execution.json", data: JSON.stringify(spec) }]), "validation_failed");
    await refuse(buildTar([{ name: "execution.json", data: JSON.stringify(spec) }, { name: "main.py", data: "x" }, { name: "input/l", type: "symlink", linkname: "/etc/passwd" }]), "validation_failed");
    await refuse(buildTar([{ name: "execution.json", data: JSON.stringify(spec) }, { name: "main.py", data: "x" }, { name: "input/sub/x", data: "x" }]), "validation_failed");
  });
});

describe("configuration (D-03 defaults, every limit configurable)", () => {
  const base = { DEPLOYMENT_ENV: "local", SANDBOX_MANAGER_TOKEN_SHA256: "a".repeat(64), SANDBOX_IMAGE: "arp-sandbox:py3.13-1", SANDBOX_STAGING_VOLUME: "arp-sandbox-staging" };

  it("defaults match agent-tools.md › run_python and D-03", () => {
    const c = loadConfig(base);
    expect(c.limits).toMatchObject({
      defaultTimeoutS: 120,
      maxTimeoutS: 600,
      cpus: 2,
      memoryBytes: 4 * GiB,
      pids: 256,
      scratchBytes: 1 * GiB,
      outputQuotaBytes: 512 * MiB,
      outputMaxFiles: 50,
      outputMaxFileBytes: 100 * MiB,
      maxConcurrentPerWorkbench: 2,
      inputMaxFiles: 20,
      inputMaxBytes: 256 * MiB,
      codeMaxBytes: 64 * 1024,
    });
    expect(c).toMatchObject({ host: "127.0.0.1", port: 8080, socketPath: "/var/run/docker.sock", stagingDir: "/staging", stagingVolume: "arp-sandbox-staging", instance: null });
    expect(loadConfig({ ...base, SANDBOX_STAGING_VOLUME: "" }).stagingVolume).toBeNull();
  });

  it("reads every limit from its variable", () => {
    const env: Record<string, string> = { ...base };
    for (const name of Object.values(LIMIT_VARIABLES)) env[name] = "3";
    Object.assign(env, { SANDBOX_MEMORY_BYTES: String(2 * GiB), SANDBOX_SCRATCH_BYTES: String(256 * MiB), SANDBOX_OUTPUT_QUOTA_BYTES: String(128 * MiB), SANDBOX_OUTPUT_MAX_FILE_BYTES: String(MiB), SANDBOX_SHM_BYTES: String(MiB), PYTHON_MAX_JOB_TIMEOUT_S: "900", SANDBOX_CPUS: "0.5", SANDBOX_CPUSET: "2-3" });
    const l = loadLimits(env);
    expect(l).toMatchObject({ defaultTimeoutS: 3, maxTimeoutS: 900, cpus: 0.5, memoryBytes: 2 * GiB, pids: 3, scratchBytes: 256 * MiB, outputQuotaBytes: 128 * MiB, outputMaxFiles: 3, outputMaxFileBytes: MiB, inputMaxFiles: 3, inputMaxBytes: 3, codeMaxBytes: 3, nofile: 3, shmBytes: MiB, logMaxBytes: 3, maxConcurrentPerWorkbench: 3, maxConcurrent: 3, cpuset: "2-3" });
  });

  it("refuses inconsistent or malformed limits", () => {
    expect(() => loadLimits({ SANDBOX_PIDS_LIMIT: "-1" })).toThrow(ConfigError);
    expect(() => loadLimits({ SANDBOX_PIDS_LIMIT: "12abc" })).toThrow(ConfigError);
    expect(() => loadLimits({ PYTHON_DEFAULT_JOB_TIMEOUT_S: "700" })).toThrow(/must not exceed/);
    expect(() => loadLimits({ SANDBOX_MEMORY_BYTES: String(GiB) })).toThrow(/tmpfs pages count against the memory limit/);
    expect(() => loadLimits({ PYTHON_MAX_CONCURRENT_PER_WORKBENCH: "5" })).toThrow(/must not exceed/);
    expect(() => loadLimits({ SANDBOX_CPUSET: "all" })).toThrow(ConfigError);
  });

  it("requires a digest-pinned image outside local/ci", () => {
    const digest = "sha256:" + "b".repeat(64);
    expect(() => loadConfig({ ...base, DEPLOYMENT_ENV: "staging" })).toThrow(/pinned by digest/);
    expect(loadConfig({ ...base, DEPLOYMENT_ENV: "staging", SANDBOX_IMAGE: `registry.example/arp-sandbox@${digest}` }).image).toBe(`registry.example/arp-sandbox@${digest}`);
    expect(loadConfig({ ...base, DEPLOYMENT_ENV: "production", SANDBOX_IMAGE: digest }).image).toBe(digest);
  });

  it("holds only allowlisted variables (RA-01 C3): anything else, credential or not, is refused", () => {
    for (const name of ["DATABASE_URL", "PGPASSWORD", "REDIS_URL", "S3_BUCKET", "AWS_SECRET_ACCESS_KEY", "STORAGE_BACKEND", "MODEL_SECRET_GOOGLE", "LINEAGE_REDACTION_KEY", "SIMULATOR_TOKEN", "SANDBOX_MANAGER_TOKEN", "GOOGLE_API_KEY", "SESSION_SECRET", "SANDBOX_TYPO", "NODE_OPTIONS", "HTTP_PROXY", "FOO"]) {
      expect(() => loadConfig({ ...base, [name]: "x" }), name).toThrow(/may hold only its own settings/);
    }
    const allowed: Record<string, string> = { ...base, PATH: "/bin", HOSTNAME: "h", HOME: "/root", NODE_ENV: "production", NODE_VERSION: "22", YARN_VERSION: "1", SANDBOX_STAGING_MAX_BYTES: String(100 * GiB), SANDBOX_COLLECTION_TIMEOUT_S: "30", PYTHON_QUEUE_WAIT_BUDGET_S: "1" };
    for (const name of Object.values(LIMIT_VARIABLES)) allowed[name] = "";
    expect(unexpectedVariables(allowed)).toEqual([]);
    expect(() => loadConfig({ ...base, SANDBOX_MANAGER_TOKEN_SHA256: "short" })).toThrow(/SANDBOX_MANAGER_TOKEN_SHA256/);
    expect(() => loadConfig({ ...base, SANDBOX_STAGING_VOLUME: "../x" })).toThrow(/SANDBOX_STAGING_VOLUME/);
    expect(() => loadConfig({ ...base, SANDBOX_INSTANCE: "a b" })).toThrow(/SANDBOX_INSTANCE/);
  });

  it("refuses the published development verifier outside local/ci", () => {
    const dev = [...KNOWN_DEV_VERIFIERS][0]!;
    const digest = "sha256:" + "b".repeat(64);
    expect(loadConfig({ ...base, SANDBOX_MANAGER_TOKEN_SHA256: dev }).tokenSha256).toBe(dev);
    expect(loadConfig({ ...base, DEPLOYMENT_ENV: "ci", SANDBOX_MANAGER_TOKEN_SHA256: dev }).tokenSha256).toBe(dev);
    expect(() => loadConfig({ ...base, DEPLOYMENT_ENV: "staging", SANDBOX_IMAGE: digest, SANDBOX_MANAGER_TOKEN_SHA256: dev })).toThrow(/rotate SANDBOX_MANAGER_TOKEN and its verifier together/);
    // The Compose default is exactly that verifier.
    expect(createHash("sha256").update("arp-local-sandbox-manager-only-26").digest("hex")).toBe(dev);
  });

  it("an admission reserves room for args.json too: the largest bundle a script call can stage fits its reservation (ticket 36)", async () => {
    const l = { ...DEFAULT_LIMITS, inputMaxFiles: 1, inputMaxBytes: 10, codeMaxBytes: 20 };
    expect(reservationBytes(l)).toBe(10 + 2 * 20 + l.outputQuotaBytes + 2 * l.logMaxBytes);
    // Every byte staging may write for the largest accepted bundle: inputs, main.py and args.json at their maximums.
    const tar = buildTar([{ name: "execution.json", data: JSON.stringify({ execution_id: "11111111-2222-4333-8444-555555555555", workbench_id: "66666666-7777-4888-8999-000000000000" }) }, { name: "main.py", data: "x".repeat(20) }, { name: "args.json", data: "y".repeat(20) }, { name: "input/a", data: "z".repeat(10) }]);
    const dir = join(await tempDir(), "input");
    const { rest } = await openBundle(chunks(tar), l);
    await stageBundle(rest, dir, l);
    const staged = (await Promise.all([".platform/main.py", ".platform/args.json", "a"].map(async (f) => (await stat(join(dir, f))).size))).reduce((a, b) => a + b, 0);
    expect(staged).toBe(50);
    expect(staged).toBeLessThanOrEqual(reservationBytes(l) - l.outputQuotaBytes - 2 * l.logMaxBytes);
  });

  it("caps aggregate staging: the default holds 16 executions, and at least one must fit", () => {
    const c = loadConfig(base);
    expect(c.stagingMaxBytes).toBe(16 * (256 * MiB + 2 * 64 * 1024 + 512 * MiB + 2 * MiB));
    expect(() => loadConfig({ ...base, SANDBOX_STAGING_MAX_BYTES: String(512 * MiB) })).toThrow(/must hold at least one execution/);
  });

  it("the collection timeout fits inside the job-worker's collection margin (ticket 28): a third by default, at most half", () => {
    expect(loadConfig(base).collectionTimeoutS).toBe(20);
    expect(loadConfig({ ...base, PYTHON_COLLECTION_MARGIN_S: "90" }).collectionTimeoutS).toBe(30);
    expect(loadConfig({ ...base, SANDBOX_COLLECTION_TIMEOUT_S: "30" }).collectionTimeoutS).toBe(30);
    expect(() => loadConfig({ ...base, SANDBOX_COLLECTION_TIMEOUT_S: "31" })).toThrow(/at most half of PYTHON_COLLECTION_MARGIN_S/);
    expect(() => loadConfig({ ...base, PYTHON_COLLECTION_MARGIN_S: "30", SANDBOX_COLLECTION_TIMEOUT_S: "20" })).toThrow(/lower SANDBOX_COLLECTION_TIMEOUT_S to 15 or less \(or unset it to use 10\), or raise PYTHON_COLLECTION_MARGIN_S to 40/);
    expect(loadConfig({ ...base, SANDBOX_COLLECTION_TIMEOUT_S: "" }).collectionTimeoutS).toBe(20); // Compose passes it empty
  });
});

describe("retried kills (a failed kill never stops further attempts)", () => {
  it("kills again after a failed attempt, until the engine reports the container stopped", async () => {
    let running = true;
    let calls = 0;
    const double = {
      async kill() {
        calls++;
        if (calls === 1) throw new Error("engine busy");
        running = false;
      },
      async running() {
        return running;
      },
    };
    const errors: number[] = [];
    const ok = await killUntilStopped(double, "c1", { attempts: 5, firstDelayMs: 1, maxDelayMs: 2, attemptTimeoutMs: 1_000 }, (_e, n) => errors.push(n));
    expect(ok).toBe(true);
    expect(calls).toBe(2);
    expect(errors).toEqual([1]);
  });

  it("a kill that never settles counts as a failed attempt; the next attempt goes ahead", async () => {
    let running = true;
    let calls = 0;
    const double = {
      kill: (): Promise<void> => {
        calls++;
        if (calls === 1) return new Promise(() => {}); // the engine never answers
        running = false;
        return Promise.resolve();
      },
      running: async () => running,
    };
    const ok = await killUntilStopped(double, "c1", { attempts: 3, firstDelayMs: 1, maxDelayMs: 1, attemptTimeoutMs: 50 });
    expect(ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("reports failure after its attempts, and a later call starts over", async () => {
    let calls = 0;
    const stuck = { kill: async () => void calls++, running: async () => true as boolean | null };
    expect(await killUntilStopped(stuck, "c1", { attempts: 3, firstDelayMs: 1, maxDelayMs: 1, attemptTimeoutMs: 1_000 })).toBe(false);
    expect(calls).toBe(3);
    const gone = { kill: async () => void calls++, running: async () => null };
    expect(await killUntilStopped(gone, "c1", { attempts: 3, firstDelayMs: 1, maxDelayMs: 1, attemptTimeoutMs: 1_000 })).toBe(true);
    expect(calls).toBe(4); // the kill goes first (ticket 28); a gone container answers it harmlessly, and one attempt confirms
  });

  it("sends the kill before any state read, so a stalled read can't delay it (ticket 28)", async () => {
    const order: string[] = [];
    const double = { kill: async () => void order.push("kill"), running: () => { order.push("read"); return new Promise<boolean | null>(() => {}); } };
    void killUntilStopped(double, "c1", { attempts: 1, firstDelayMs: 1, maxDelayMs: 1, attemptTimeoutMs: 50 });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["kill", "read"]);
  });
  it("waits the first delay, doubling, capped at the longest delay, between attempts, and none after the last (ticket 50)", async () => {
    const at: number[] = [];
    const ok = await retry(async () => { at.push(performance.now()); return false; }, { attempts: 5, firstDelayMs: 40, maxDelayMs: 100, attemptTimeoutMs: 1_000 });
    const end = performance.now();
    expect(ok).toBe(false);
    expect(at).toHaveLength(5);
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    // 40, 80, then capped at 100 twice. Timers fire no earlier than asked (allow 1 ms rounding), and not much later.
    [40, 80, 100, 100].forEach((want, i) => {
      expect(gaps[i]!).toBeGreaterThanOrEqual(want - 1);
      expect(gaps[i]!).toBeLessThan(want + 60);
    });
    expect(end - at[4]!).toBeLessThan(20); // no sleep after the last attempt
  });
});

describe("token verifier and log demultiplexing", () => {
  it("accepts only the bearer token whose SHA-256 is configured", () => {
    const sha = createHash("sha256").update("secret-token").digest("hex");
    expect(authorised("Bearer secret-token", sha)).toBe(true);
    expect(authorised("bearer secret-token", sha)).toBe(true);
    for (const h of [undefined, "", "Bearer", "Bearer other", "Basic secret-token", "Bearer secret-token extra"]) expect(authorised(h, sha), String(h)).toBe(false);
  });

  it("splits stdout and stderr frames and keeps the newest bytes in tail mode", async () => {
    const frame = (kind: number, text: string) => {
      const data = Buffer.from(text);
      const h = Buffer.alloc(8);
      h[0] = kind;
      h.writeUInt32BE(data.length, 4);
      return Buffer.concat([h, data]);
    };
    const stream = Buffer.concat([frame(1, "out-1 "), frame(2, "err-1 "), frame(1, "out-2"), frame(2, "err-2")]);
    const all = await demux(chunks(stream, 5), 100);
    expect([all.stdout.toString(), all.stderr.toString()]).toEqual(["out-1 out-2", "err-1 err-2"]);
    const tail = await demux(chunks(stream, 3), 4, "tail");
    expect([tail.stdout.toString(), tail.stderr.toString(), tail.stdoutBytes]).toEqual(["ut-2", "rr-2", 11]);
    const head = await demux(chunks(stream, 3), 4, "head");
    expect([head.stdout.toString(), head.stderr.toString()]).toEqual(["out-", "err-"]);
  });
});
