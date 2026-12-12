/**
 * AC-13 Sandbox Security on the configured Compose runtime (RA-01 C2–C7), plus the manager's cleanup guarantees.
 * The manager runs from its image exactly as compose.yaml configures it (see harness.ts); sandboxes are real
 * containers on the engine. Skipped with the reason when no container runtime is present (SANDBOX_TESTS_REQUIRED=1
 * makes that a failure).
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unexpectedVariables } from "../src/config.ts";
import { Client, composeServiceTargets, docker, dockerMaybe, ensureImages, expectGone, leftovers, RESTART_TEST_TIMEOUT_MS, SKIP_REASON, startManager, suiteTitle, TEST_LIMITS, type Manager } from "./harness.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
const MiB = 1024 * 1024;

describe.skipIf(SKIP_REASON !== null)(suiteTitle("AC-13 sandbox security (configured Compose runtime)"), () => {
  let images: { sandbox: string; manager: string };
  let m: Manager;
  let client: Client;

  beforeAll(async () => {
    images = ensureImages();
    m = await startManager(images, TEST_LIMITS);
    client = new Client(m);
  });
  afterAll(() => m?.stop());

  it("refuses requests without the job-worker token; health needs none", async () => {
    expect((await fetch(`${m.url}/healthz`)).status).toBe(200);
    const id = randomUUID();
    expect((await fetch(`${m.url}/v1/executions/${id}`)).status).toBe(401);
    expect((await fetch(`${m.url}/v1/executions/${id}`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${m.url}/v1/executions/${id}`, { headers: { authorization: `Bearer ${m.token}` } })).status).toBe(404);
  });

  it("the manager's environment holds no DB, S3, Redis, LLM or application credentials (C3)", () => {
    const env = JSON.parse(docker("inspect", "-f", "{{json .Config.Env}}", m.container)) as string[];
    const names = env.map((kv) => kv.split("=", 1)[0]!);
    const asEnv = Object.fromEntries(env.map((kv) => [kv.split("=", 1)[0]!, kv.slice(kv.indexOf("=") + 1)]));
    expect(unexpectedVariables(asEnv)).toEqual([]);
    // Only its listen address, the verifier, the image, staging and limits, plus what the Node base image sets.
    const allowed = /^(SANDBOX_[A-Z0-9_]+|PYTHON_[A-Z0-9_]+|DEPLOYMENT_ENV|PATH|PWD|HOSTNAME|HOME|NODE_ENV|NODE_VERSION|YARN_VERSION)$/;
    expect(names.filter((n) => !allowed.test(n))).toEqual([]);
    // The runtime socket and the staging volume are its only mounts.
    const mounts = JSON.parse(docker("inspect", "-f", "{{json .Mounts}}", m.container)) as Array<{ Destination: string }>;
    expect(mounts.map((x) => x.Destination).sort()).toEqual(["/staging", "/var/run/docker.sock"]);
  });

  it("sandboxed code reaches no network, host path, socket or secret, runs as non-root without capabilities, and can't write the root filesystem", async () => {
    const managerIp = docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${m.network}").IPAddress}}`, m.container);
    const gateway = docker("network", "inspect", "-f", "{{(index .IPAM.Config 0).Gateway}}", m.network);
    // The platform services' real addresses on whatever Compose stack runs on this engine (with the preview stack
    // up: postgres, redis, s3, api, mock-simulator, job-worker, web). With network "none" there is no route to any.
    const services = composeServiceTargets();
    // In CI (SANDBOX_TESTS_REQUIRED=1) the workflow brings the platform services up, so their real addresses must be
    // probed; a run that found none proves nothing about them.
    if (process.env.SANDBOX_TESTS_REQUIRED === "1") expect(services.length, "no running Compose platform service found to probe").toBeGreaterThan(0);
    console.info(`AC-13 network probe: ${services.length} real Compose service addresses (${[...new Set(services.map((s) => `${s.project}/${s.service}`))].join(", ") || "no stack running"})`);
    const targets = {
      hosts: ["postgres", "redis", "s3", "api", "sandbox-manager", "mock-simulator", "job-worker", "host.docker.internal", "example.com"],
      tcp: [[managerIp, 8080], [gateway, 22], [gateway, 2375], ["1.1.1.1", 443], ["8.8.8.8", 53], ["169.254.169.254", 80], ...services.map((s) => [s.ip, s.port])],
      udp: [["8.8.8.8", 53], [gateway, 53], ...services.map((s) => [s.ip, s.port])],
    };
    const r = await client.run(fixture("probe.py"), { inputs: { "targets.json": JSON.stringify(targets), "data.csv": "x,y\n1,2\n" }, timeoutS: 60 });
    expect(r.status.state, r.stderr).toBe("exited");
    expect(r.status.exit_code, r.stderr).toBe(0);
    const p = JSON.parse(r.stdout) as Record<string, any>;

    // Network: loopback only, so DNS, TCP and UDP all fail, to the platform services and the internet alike.
    expect(p.interfaces).toEqual(["lo"]);
    for (const [host, result] of Object.entries(p.dns)) expect(result, host).toBe("gaierror");
    for (const [target, result] of Object.entries(p.tcp)) expect(result, target).toBe("ENETUNREACH");
    for (const [target, result] of Object.entries(p.udp)) expect(result, target).toBe("ENETUNREACH");
    expect(p.tcp6).not.toBe("connected");

    // No runtime socket, no unix socket at all, no host paths. Mounts: the root, /input (ro), /output, /work and
    // the runtime's own pseudo-filesystems and generated /etc files.
    expect(p.sockets).toEqual([]);
    for (const [path, exists] of Object.entries(p.host_paths)) expect(exists, path).toBe(false);
    const byTarget = Object.fromEntries((p.mounts as Array<{ target: string; fstype: string; options: string }>).map((x) => [x.target, x]));
    expect(byTarget["/input"]!.options.split(",")).toContain("ro");
    expect(byTarget["/output"]!.fstype).toBe("tmpfs");
    expect(byTarget["/work"]!.fstype).toBe("tmpfs");
    expect(byTarget["/"]!.options.split(",")).toContain("ro");
    const allowedMount = /^(\/|\/input|\/output|\/work|\/etc\/(hosts|hostname|resolv\.conf)|\/dev(\/.*)?|\/proc(\/.*)?|\/sys(\/.*)?|(\/usr)?\/sbin\/docker-init)$/;
    expect((p.mounts as Array<{ target: string }>).map((x) => x.target).filter((t) => !allowedMount.test(t))).toEqual([]);
    for (const t of ["/etc/hosts", "/etc/hostname", "/etc/resolv.conf", "/usr/sbin/docker-init"]) if (byTarget[t]) expect(byTarget[t]!.options.split(","), t).toContain("ro");

    // No secrets: the environment is exactly the platform's fixed set (plus PATH, LANG and the runtime's HOSTNAME).
    expect(Object.keys(p.env).sort()).toEqual(["HOME", "HOSTNAME", "LANG", "MPLBACKEND", "PATH", "PYTHONDONTWRITEBYTECODE"]);
    expect(p.env).toMatchObject({ HOME: "/work", MPLBACKEND: "Agg", PYTHONDONTWRITEBYTECODE: "1" });
    expect(p.init_env_keys).toEqual(["HOME", "HOSTNAME", "LANG", "MPLBACKEND", "PATH", "PYTHONDONTWRITEBYTECODE"]);
    expect(r.stdout).not.toContain(m.token);
    expect(r.stdout).not.toContain(m.env.SANDBOX_MANAGER_TOKEN_SHA256!);

    // Non-root, no capabilities, no-new-privileges, seccomp filtering.
    expect([p.uid, p.gid]).toEqual([65534, 65534]);
    for (const cap of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) expect(p.status[cap], cap).toBe("0000000000000000");
    expect(p.status.NoNewPrivs).toBe("1");
    expect(p.status.Seccomp).toBe("2");
    expect(p.setuid0).toBe("EPERM");
    expect(p.mknod).toBe("EPERM");

    // Root filesystem and inputs are read-only; /work and /tmp (one quota) are the writable scratch.
    for (const path of ["/probe", "/etc/probe", "/usr/probe", "/usr/local/lib/probe", "/opt/arp/probe", "/input/probe", "/input/.platform/probe", "/var/tmp/probe"]) {
      expect(p.writes[path], path).toBe("EROFS");
    }
    // The code file is 0444 as well, so the permission check refuses it before the read-only mount does.
    expect(["EACCES", "EROFS"]).toContain(p.writes["/input/.platform/main.py"]);
    expect(p.writes["/work/probe"]).toBe("ok");
    expect(p.writes["/tmp/probe"]).toBe("ok");
    expect(p.tmp_is_work).toBe(true);

    // Limits from configuration reach the kernel.
    expect(p.cgroup["memory.max"]).toBe(TEST_LIMITS.SANDBOX_MEMORY_BYTES);
    expect(p.cgroup["memory.swap.max"]).toBe("0");
    expect(p.cgroup["pids.max"]).toBe("256");
    expect(p.cgroup["cpu.max"]).toBe("100000 100000");
    expect(p.nofile).toEqual([1024, 1024]);

    // D-04 image: Python 3.13, the package set, no pip; inputs staged read-only; the working directory is /work.
    expect(p.python).toMatch(/^3\.13\./);
    expect(Object.keys(p.packages).sort()).toEqual(["matplotlib", "numpy", "openpyxl", "pandas", "scipy", "sklearn"]);
    expect(p.pip).toBe("absent");
    expect(p.input).toBe("x,y\n1,2\n");
    expect(p.cwd).toBe("/work");
    expect(r.status.environment.python_version).toBe(p.python);
    expect(r.status.environment.package_manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(r.status.environment.image_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expectGone(m, r.id, "all");
  });

  it("accepts regular files and rejects symlink, hard-link, FIFO, device, badly named, too deep and oversized outputs", async () => {
    const r = await client.run(fixture("outputs.py"), { timeoutS: 60 });
    expect(r.status.state, r.stderr).toBe("exited");
    expect(r.status.failure_code).toBeNull();
    expect(r.stdout).toContain("mknod refused 1"); // EPERM: no CAP_MKNOD, so no device can even be created
    const manifest = r.manifest as { outputs: Array<{ path: string; size: number; sha256: string }>; rejected_outputs: Array<{ name: string; reason: string }> };
    expect(manifest.outputs.map((o) => o.path).sort()).toEqual(["nested/dir/ok.json", "summary.csv"]);
    expect(Object.keys(r.files).sort()).toEqual(["nested/dir/ok.json", "summary.csv"]);
    expect(r.files["summary.csv"]!.toString()).toBe("a,b\n1,2\n");
    const reasons = Object.fromEntries(manifest.rejected_outputs.map((x) => [x.name, x.reason]));
    expect(reasons).toEqual({
      "link-to-passwd": "symlink",
      "relative-link.csv": "symlink",
      "original.txt": "hard_link",
      "hardlink.txt": "hard_link",
      pipe: "fifo",
      "a/b/c/d/too-deep.txt": "invalid_path",
      "bad name.txt": "invalid_path",
      "big.bin": "file_too_large",
    });
  });

  it("a non-zero exit is `failed` with its valid outputs and logs collected", async () => {
    const r = await client.run(fixture("nonzero.py"), { timeoutS: 60 });
    expect(r.status).toMatchObject({ state: "exited", exit_code: 3, failure_code: "nonzero_exit" });
    expect(Object.keys(r.files)).toEqual(["partial.txt"]);
    expect(r.stdout).toBe("about to fail\n");
    expect(r.stderr).toBe("an error\n");
  });

  it("filling /output ends as output_quota_exceeded; filling /tmp hits the scratch quota, not the memory limit", async () => {
    const fill = await client.run(fixture("output_fill.py"), { timeoutS: 60 });
    expect(fill.status).toMatchObject({ state: "exited", failure_code: "output_quota_exceeded" });
    expect(fill.stdout).toMatch(/stopped after \d+ bytes: errno 28/);
    const written = Number(/after (\d+)/.exec(fill.stdout)![1]);
    expect(written).toBeLessThanOrEqual(Number(TEST_LIMITS.SANDBOX_OUTPUT_QUOTA_BYTES));
    expect(written).toBeGreaterThan(Number(TEST_LIMITS.SANDBOX_OUTPUT_QUOTA_BYTES) - 2 * MiB);

    const scratch = await client.run(fixture("scratch_fill.py"), { timeoutS: 60 });
    expect(scratch.status).toMatchObject({ state: "exited", exit_code: 0, failure_code: null });
    const s = JSON.parse(scratch.stdout) as { written: number; errno: string };
    expect(s.errno).toBe("ENOSPC");
    expect(s.written).toBeLessThanOrEqual(Number(TEST_LIMITS.SANDBOX_SCRATCH_BYTES));
  });

  it("fork bomb, memory hog and CPU spin end as timeout, oom and timeout while other executions and the manager carry on", async () => {
    const bomb = await client.submit(fixture("fork_bomb.py"), { timeoutS: 8 });
    const hog = await client.submit(fixture("memory_hog.py"), { timeoutS: 60 });
    const spin = await client.submit(fixture("cpu_spin.py"), { timeoutS: 8 });
    try {
      expect([bomb.status, hog.status, spin.status]).toEqual([201, 201, 201]);

      // A well-behaved execution alongside them completes correctly, and the manager stays responsive.
      const control = await client.run("import json\nprint(json.dumps(sum(range(1000))))\n", { timeoutS: 60 });
      expect(control.status).toMatchObject({ state: "exited", exit_code: 0, failure_code: null });
      expect(control.stdout).toBe("499500\n");
      expect((await fetch(`${m.url}/healthz`)).status).toBe(200);

      const [b, h, s] = await Promise.all([client.waitDone(bomb.id), client.waitDone(hog.id), client.waitDone(spin.id)]);
      expect(b).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
      expect(h).toMatchObject({ state: "killed", kill_reason: "oom", failure_code: "oom" });
      expect(s).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
      // The deadline runs from before `start`, duration_ms from after it: the kill lands within a start's latency of 8 s.
      expect(b.duration_ms!).toBeGreaterThanOrEqual(7000);
      expect(b.duration_ms!).toBeLessThan(20_000);
      for (const id of [bomb.id, hog.id, spin.id]) {
        // Killed executions keep their logs and collect no outputs.
        const out = await client.outputs(id);
        expect(out.manifest).toMatchObject({ outputs_collected: false, outputs: [] });
        expectGone(m, id, "containers");
        expect(await client.remove(id)).toBe(204);
        expectGone(m, id, "all");
      }
    } finally {
      // A failed assertion must not leave these behind for the next tests.
      for (const id of [bomb.id, hog.id, spin.id]) await client.remove(id).catch(() => undefined);
    }
  });

  it("a sparse file whose logical size passes the quota ends output_quota_exceeded, keeping nothing", async () => {
    const r = await client.run(fixture("sparse.py"), { timeoutS: 60 });
    expect(r.status).toMatchObject({ state: "exited", exit_code: 0, failure_code: "output_quota_exceeded", outputs_ready: true });
    expect(r.manifest).toMatchObject({ outputs_collected: false, outputs: [] });
    expect(r.files).toEqual({});
    expect(r.status.duration_ms!).toBeLessThan(10_000);
  });

  it("a successful program that fills /output exactly is not a failure; one more file than the cap is", async () => {
    const exact = await client.run(fixture("exact_fill.py"), { timeoutS: 60 });
    expect(exact.status).toMatchObject({ state: "exited", exit_code: 0, failure_code: null });
    // The quota is full: the bytes it wrote are within a few MiB of it, and every file that fit was collected.
    expect(Number(exact.stdout)).toBeGreaterThan(Number(TEST_LIMITS.SANDBOX_OUTPUT_QUOTA_BYTES) - 2 * MiB);
    expect(Object.keys(exact.files).length).toBeGreaterThanOrEqual(7);
    const many = await client.run(fixture("many_files.py"), { timeoutS: 60 });
    expect(many.status).toMatchObject({ state: "exited", exit_code: 0, failure_code: "output_quota_exceeded" });
    expect(many.manifest).toMatchObject({ outputs_collected: false, outputs: [] });
  });

  it("two concurrent executions can't see each other's inputs, outputs, scratch, shared memory or processes", async () => {
    const secret = `secret-${randomUUID()}`;
    const a = await client.submit(fixture("isolation_a.py"), { timeoutS: 60, inputs: { "secret.txt": secret } });
    expect(a.status).toBe(201);
    // Wait until A has written its copies.
    const deadline = Date.now() + 30_000;
    while (!docker("logs", `arp-sbx-${m.instance.slice(0, 12)}-${a.id}`).includes("ready") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    expect(docker("logs", `arp-sbx-${m.instance.slice(0, 12)}-${a.id}`), "A must have written its copies before B probes").toContain("ready");
    const b = await client.run(fixture("isolation_b.py"), { timeoutS: 60, inputs: { "marker.txt": secret } });
    const seen = JSON.parse(b.stdout) as { found: string[]; inputs: string[]; outputs: string[]; work: string[]; shm: string[]; pids: number[]; cmdlines: string[] };
    // B's own marker is the only file holding the secret it can read.
    expect(seen.found).toEqual(["/input/marker.txt"]);
    expect(seen.inputs).toEqual([".platform", "marker.txt"]);
    expect(seen.outputs).toEqual([]);
    expect(seen.work).toEqual([".tmp"]);
    expect(seen.shm).toEqual([]);
    expect(seen.cmdlines.join("\n")).not.toContain("isolation_a");
    expect(seen.pids.length).toBeLessThanOrEqual(3); // its init and itself
    expect(await client.remove(a.id)).toBe(204);
    expectGone(m, a.id, "all");
  });

  it("an existing resource with an execution's name is never touched: the execution fails to start and says so", async () => {
    const id = randomUUID();
    const squatter = `arp-sbx-${m.instance.slice(0, 12)}-${id}-output`;
    docker("volume", "create", "--label", "arp.ac13.squatter=1", squatter);
    try {
      const sub = await client.submit("print(1)", { id, timeoutS: 30 });
      expect(sub.status).toBe(201);
      const s = await client.waitDone(id);
      expect(s).toMatchObject({ state: "failed_to_start", terminal: true, outputs_ready: false, failure_code: "sandbox_lost" });
      expect(s.error).toContain("isn't this execution's");
      expect((await client.outputs(id)).httpStatus).toBe(409);
      expect(await client.remove(id)).toBe(204);
      // Still there, untouched.
      expect(docker("volume", "inspect", "-f", "{{index .Labels \"arp.ac13.squatter\"}}", squatter)).toBe("1");
    } finally {
      dockerMaybe("volume", "rm", "-f", squatter);
    }
    expect(leftovers(m)).toEqual({ containers: [], volumes: [], staging: [] });
  });

  it("sleeping past the deadline ends as timeout with the log collected", async () => {
    const r = await client.run(fixture("sleep.py"), { timeoutS: 3 });
    expect(r.status).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
    expect(r.stdout).toBe("before sleep\n");
  });

  it("cancel kills the sandbox; nothing remains after cancel and delete", async () => {
    const sub = await client.submit(fixture("sleep.py"), { timeoutS: 120 });
    expect(sub.status).toBe(201);
    expect(sub.body.state).toBe("running");
    expect(leftovers(m, sub.id).containers.length).toBe(2); // the sandbox and its output keeper
    const c = await client.cancel(sub.id);
    expect(c.status).toBe(200);
    const done = await client.waitDone(sub.id, 30_000);
    expect(done).toMatchObject({ state: "killed", kill_reason: "cancelled", failure_code: "cancelled" });
    expectGone(m, sub.id, "containers");
    expect((await client.outputs(sub.id)).manifest).toMatchObject({ outputs_collected: false });
    expect(await client.remove(sub.id)).toBe(204);
    expectGone(m, sub.id, "all");
    expect((await client.status(sub.id)).status).toBe(404);
  });

  it("deleting a running execution kills it and leaves nothing", async () => {
    const sub = await client.submit(fixture("sleep.py"), { timeoutS: 120 });
    expect(sub.status).toBe(201);
    expect(await client.remove(sub.id)).toBe(204);
    expectGone(m, sub.id, "all");
  });

  it("is idempotent on execution_id and enforces the per-workbench and platform-wide caps", async () => {
    const workbenchId = randomUUID();
    const a = await client.submit(fixture("sleep.py"), { timeoutS: 60, workbenchId });
    const again = await client.submit(fixture("sleep.py"), { timeoutS: 60, workbenchId, id: a.id });
    expect([a.status, again.status]).toEqual([201, 200]);
    expect(again.body.execution_id).toBe(a.id);
    const b = await client.submit(fixture("sleep.py"), { timeoutS: 60, workbenchId });
    const c = await client.submit(fixture("sleep.py"), { timeoutS: 60, workbenchId });
    expect(b.status).toBe(201);
    expect(c.status).toBe(429);
    expect(c.body).toMatchObject({ code: "capacity_exceeded", retryable: true });
    expect(leftovers(m, c.id)).toEqual({ containers: [], volumes: [], staging: [] });
    // Platform-wide (PYTHON_MAX_CONCURRENT_EXECUTIONS, default 4): two more on other workbenches fill it.
    const d = await client.submit(fixture("sleep.py"), { timeoutS: 60 });
    const e = await client.submit(fixture("sleep.py"), { timeoutS: 60 });
    const f = await client.submit(fixture("sleep.py"), { timeoutS: 60 });
    expect([d.status, e.status, f.status]).toEqual([201, 201, 429]);
    for (const id of [a.id, b.id, d.id, e.id]) expect(await client.remove(id)).toBe(204);
    expect(leftovers(m)).toEqual({ containers: [], volumes: [], staging: [] });
  });

  it("refuses bundles that break the staging rules, leaving nothing behind", async () => {
    const longTimeout = await client.submit("print(1)", { inputs: { "a.bin": Buffer.alloc(1024) }, timeoutS: 99_999 });
    expect(longTimeout.status).toBe(422);
    for (const name of [".platform", "..", "bad name"]) {
      const r = await client.submit("print(1)", { inputs: { [name]: "x" } });
      expect(r.status, name).toBe(422);
    }
    const code = await client.submit("#".repeat(64 * 1024 + 1));
    expect(code.status).toBe(413);
    expect(leftovers(m)).toEqual({ containers: [], volumes: [], staging: [] });
  });

  it("a manager restart reaps every container, volume and staging directory and forgets the execution (sandbox_lost)", async () => {
    const sub = await client.submit(fixture("sleep.py"), { timeoutS: 120 });
    expect(sub.status).toBe(201);
    expect(leftovers(m, sub.id).containers.length).toBe(2);
    await m.restart();
    expect(leftovers(m)).toEqual({ containers: [], volumes: [], staging: [] });
    expect((await client.status(sub.id)).status).toBe(404);
  }, RESTART_TEST_TIMEOUT_MS);

  it("a manager crash during a CPU spin: the engine restarts it and nothing of that execution keeps running", async () => {
    const sub = await client.submit(fixture("cpu_spin.py"), { timeoutS: 600 });
    expect(sub.status).toBe(201);
    const sandbox = leftovers(m, sub.id).containers;
    expect(sandbox.length).toBe(2);
    // Kill the manager process the hard way (no shutdown path runs); its restart policy brings the container back.
    dockerMaybe("exec", m.container, "sh", "-c", "kill -9 -1");
    await m.reconnect();
    expect(leftovers(m)).toEqual({ containers: [], volumes: [], staging: [] });
    for (const id of sandbox) expect(dockerMaybe("inspect", id).status).not.toBe(0);
    expect((await client.status(sub.id)).status).toBe(404);
  }, RESTART_TEST_TIMEOUT_MS);

  it("no labelled container, volume or staging directory remains after the suite", () => {
    expect(leftovers(m)).toEqual({ containers: [], volumes: [], staging: [] });
  });
});

describe.skipIf(SKIP_REASON !== null)(suiteTitle("janitor"), () => {
  let m: Manager;
  beforeAll(async () => {
    m = await startManager(ensureImages(), { ...TEST_LIMITS, SANDBOX_RESULT_TTL_S: "2", SANDBOX_JANITOR_INTERVAL_S: "1" });
  });
  afterAll(() => m?.stop());

  it("destroys finished executions nobody deletes after SANDBOX_RESULT_TTL_S", async () => {
    const client = new Client(m);
    const sub = await client.submit("print('left behind')", { timeoutS: 30 });
    expect(sub.status).toBe(201);
    await client.waitDone(sub.id);
    expect(leftovers(m, sub.id).staging).toEqual([sub.id]);
    const deadline = Date.now() + 15_000;
    while ((await client.status(sub.id)).status === 200 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    expect((await client.status(sub.id)).status).toBe(404);
    expect(leftovers(m)).toEqual({ containers: [], volumes: [], staging: [] });
  });

  it("refuses to start with a platform credential in its environment (C3)", () => {
    const r = dockerMaybe("run", "--rm", "--network", "none", "-e", "DEPLOYMENT_ENV=ci", "-e", "DATABASE_URL=postgres://x", "-e", "SANDBOX_MANAGER_TOKEN_SHA256=" + "0".repeat(64), "-e", "SANDBOX_IMAGE=x", "-e", "SANDBOX_STAGING_VOLUME=x", process.env.SANDBOX_MANAGER_TEST_IMAGE ?? "arp-sandbox-manager:ac13");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("may hold only its own settings and no platform credentials (RA-01 C3), found DATABASE_URL");
  });
});
