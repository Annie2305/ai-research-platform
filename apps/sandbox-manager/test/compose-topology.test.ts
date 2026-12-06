/**
 * RA-01 C1–C3 and security-boundaries §3 on the Compose topology (AC-12 topology, AC-13 socket presence and manager
 * environment): read from `docker compose config`, so it checks what Compose will actually run.
 */
import { describe, expect, it } from "vitest";
import { KNOWN_DEV_VERIFIERS, LIMIT_VARIABLES, unexpectedVariables } from "../src/config.ts";
import { composeConfig, SKIP_REASON, suiteTitle } from "./harness.ts";

const RUNTIME_SOCKET = /(docker|containerd|podman|crio|cri-dockerd)\.sock$|^\/var\/run$|^\/run$|^\/var\/lib\/docker/;

describe.skipIf(SKIP_REASON !== null)(suiteTitle("Compose topology (RA-01 C1–C3)"), () => {
  it("only sandbox-manager mounts a container runtime socket (C2), and it is a dedicated service (C1)", () => {
    const services = composeConfig().services;
    const holders = Object.entries(services)
      .filter(([, s]) => (s.volumes ?? []).some((v) => RUNTIME_SOCKET.test(v.source ?? "") || RUNTIME_SOCKET.test(v.target)))
      .map(([name]) => name);
    expect(holders).toEqual(["sandbox-manager"]);
    expect(Object.keys(services)).toEqual(expect.arrayContaining(["sandbox-manager", "job-worker", "agent-worker", "api"]));
    for (const [name, s] of Object.entries(services)) expect(s.privileged ?? false, name).toBe(false);
  });

  it("sandbox-manager holds no DB, S3, Redis, LLM or application credentials (C3) and runs least-privilege", () => {
    const s = composeConfig().services["sandbox-manager"]!;
    const env = Object.fromEntries(Object.entries(s.environment ?? {}).map(([k, v]) => [k, v ?? ""]));
    expect(unexpectedVariables(env)).toEqual([]);
    expect(Object.keys(env).filter((k) => !/^(SANDBOX_[A-Z0-9_]+|PYTHON_[A-Z0-9_]+|DEPLOYMENT_ENV)$/.test(k))).toEqual([]);
    // The synthetic verifier is the published one, so the manager accepts it only because DEPLOYMENT_ENV is local.
    expect(KNOWN_DEV_VERIFIERS.has(env.SANDBOX_MANAGER_TOKEN_SHA256!)).toBe(true);
    expect(env.DEPLOYMENT_ENV).toBe("local");
    // A crashed manager is restarted and reaps what it left.
    expect(s.restart).toBe("unless-stopped");
    expect(s.cap_drop).toEqual(["ALL"]);
    expect(s.cap_add ?? []).toEqual([]);
    expect(s.security_opt).toContain("no-new-privileges:true");
    expect(s.read_only).toBe(true);
    expect((s.volumes ?? []).map((v) => v.target).sort()).toEqual(["/staging", "/var/run/docker.sock"]);
  });

  it("sandbox-control is internal and joins only the job-worker and sandbox-manager; the manager is on no other network and publishes no port", () => {
    const c = composeConfig();
    expect(c.networks["sandbox-control"]?.internal).toBe(true);
    const members = Object.entries(c.services)
      .filter(([, s]) => Object.keys(s.networks ?? {}).includes("sandbox-control"))
      .map(([name]) => name)
      .sort();
    expect(members).toEqual(["job-worker", "sandbox-manager"]);
    const manager = c.services["sandbox-manager"]!;
    expect(Object.keys(manager.networks ?? {})).toEqual(["sandbox-control"]);
    expect(manager.ports ?? []).toEqual([]);
    // The job-worker holds the token; the manager only its verifier.
    expect(c.services["job-worker"]!.environment).toHaveProperty("SANDBOX_MANAGER_TOKEN");
    expect(manager.environment).not.toHaveProperty("SANDBOX_MANAGER_TOKEN");
    expect(c.services["sandbox-image"]!.network_mode).toBe("none");
  });

  it("forwards every limit and tuning variable, so .env can retune them", () => {
    const env = composeConfig().services["sandbox-manager"]!.environment ?? {};
    const tuning = [...Object.values(LIMIT_VARIABLES), "SANDBOX_CPUSET", "SANDBOX_STAGING_MAX_BYTES", "SANDBOX_RESULT_TTL_S", "SANDBOX_JANITOR_INTERVAL_S", "SANDBOX_COLLECTION_TIMEOUT_S"];
    expect(tuning.filter((name) => !(name in env))).toEqual([]);
  });

  it("forwards the job-worker's Python lease and pass interval, and lets the manager derive its collection timeout (ticket 28)", () => {
    const services = composeConfig().services;
    expect(services["job-worker"]!.environment).toMatchObject({ PYTHON_JOB_LEASE_SECONDS: "30", PYTHON_POLL_INTERVAL_MS: "500" });
    expect(services["sandbox-manager"]!.environment?.SANDBOX_COLLECTION_TIMEOUT_S).toBe("");
  });

  it("forwards every shared run_python setting with the same value to api, agent-worker, job-worker and sandbox-manager (ticket 27)", () => {
    const shared = ["PYTHON_EXECUTION_ENABLED", "PYTHON_DEFAULT_JOB_TIMEOUT_S", "PYTHON_MAX_JOB_TIMEOUT_S", "PYTHON_QUEUE_WAIT_BUDGET_S", "PYTHON_COLLECTION_MARGIN_S", "PYTHON_CANCEL_GRACE_S", "PYTHON_MAX_CONCURRENT_PER_WORKBENCH", "PYTHON_MAX_CONCURRENT_EXECUTIONS"];
    const services = composeConfig().services;
    const expected = { PYTHON_EXECUTION_ENABLED: "true", PYTHON_DEFAULT_JOB_TIMEOUT_S: "120", PYTHON_MAX_JOB_TIMEOUT_S: "600", PYTHON_QUEUE_WAIT_BUDGET_S: "120", PYTHON_COLLECTION_MARGIN_S: "60", PYTHON_CANCEL_GRACE_S: "10", PYTHON_MAX_CONCURRENT_PER_WORKBENCH: "2", PYTHON_MAX_CONCURRENT_EXECUTIONS: "4" };
    for (const name of ["api", "agent-worker", "job-worker", "sandbox-manager"]) {
      const env = services[name]!.environment ?? {};
      expect(Object.fromEntries(shared.map((k) => [k, env[k]])), name).toEqual(expected);
    }
  });

  it("the manager mounts the project's staging volume and finds its name itself, so stacks on one engine stay apart", () => {
    const c = composeConfig();
    const manager = c.services["sandbox-manager"]!;
    expect(manager.volumes?.find((v) => v.target === "/staging")).toMatchObject({ type: "volume", source: "sandbox-staging" });
    expect(c.volumes["sandbox-staging"]?.name).toMatch(/_sandbox-staging$/);
    expect(manager.environment).not.toHaveProperty("SANDBOX_STAGING_VOLUME");
    expect(manager.environment).not.toHaveProperty("SANDBOX_INSTANCE");
  });
});
