/**
 * RA-01 C1–C3 and security-boundaries §3 on the Compose topology (AC-12 topology, AC-13 socket presence and manager
 * environment): read from `docker compose config`, so it checks what Compose will actually run. The same properties on
 * the running stack (plus reachability between services and the start-up refusals) are checked by
 * `apps/api/scripts/compose-topology-check.sh` (ticket 29).
 */
import { describe, expect, it } from "vitest";
import { KNOWN_DEV_VERIFIERS, LIMIT_VARIABLES, unexpectedVariables } from "../src/config.ts";
import { composeConfig, SKIP_REASON, suiteTitle } from "./harness.ts";

/** security-boundaries §3, per Compose service (one-shots: the bucket and migrations reach only `app`). */
const SERVICE_NETWORKS: Record<string, string[]> = {
  web: ["edge"],
  api: ["app", "edge"],
  "agent-worker": ["app"],
  "job-worker": ["app", "sandbox-control", "sim"],
  "sandbox-manager": ["sandbox-control"],
  "mock-simulator": ["sim"],
  postgres: ["app"],
  redis: ["app"],
  s3: ["app"],
  "s3-init": ["app"],
  migrate: ["app"],
};

const RUNTIME_SOCKET =/(docker|containerd|podman|crio|cri-dockerd)\.sock$|^\/var\/run$|^\/run$|^\/var\/lib\/docker/;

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

  it("every service is on exactly the networks security-boundaries §3 lists; app, sim and sandbox-control are internal (AC-12, ticket 29)", () => {
    const c = composeConfig();
    const networks = Object.fromEntries(
      Object.entries(c.services)
        .filter(([, s]) => s.network_mode === undefined)
        .map(([name, s]) => [name, Object.keys(s.networks ?? {}).sort()]),
    );
    expect(networks).toEqual(SERVICE_NETWORKS);
    expect(c.services["sandbox-image"]!.network_mode).toBe("none");
    for (const name of ["app", "sim", "sandbox-control"]) expect(c.networks[name]?.internal, name).toBe(true);
    expect(c.networks.edge?.internal ?? false).toBe(false);
  });

  it("sim joins only the job-worker and the Mock Simulator, which publishes no port and holds only the verifier (ADR-024, ticket 29)", () => {
    const c = composeConfig();
    const members = Object.entries(c.services)
      .filter(([, s]) => Object.keys(s.networks ?? {}).includes("sim"))
      .map(([name]) => name)
      .sort();
    expect(members).toEqual(["job-worker", "mock-simulator"]);
    const mock = c.services["mock-simulator"]!;
    expect(mock.ports ?? []).toEqual([]);
    expect(mock.environment).toHaveProperty("SIMULATOR_TOKEN_SHA256");
    expect(mock.environment).not.toHaveProperty("SIMULATOR_TOKEN");
    expect(c.services["job-worker"]!.environment).toHaveProperty("SIMULATOR_TOKEN");
  });

  it("only services on edge publish ports (api and web), and every published port binds 127.0.0.1 (ticket 29)", () => {
    const services = composeConfig().services;
    const publishers = Object.entries(services).filter(([, s]) => (s.ports ?? []).length > 0);
    expect(publishers.map(([name]) => name).sort()).toEqual(["api", "web"]);
    for (const [name, s] of publishers) {
      expect(Object.keys(s.networks ?? {}), name).toContain("edge");
      for (const p of s.ports!) expect(p.host_ip, `${name}:${p.target}`).toBe("127.0.0.1");
    }
  });

  it("every long-running service with an endpoint has a health check; the workers have none by design and one-shots never restart (deployment.md, ticket 29)", () => {
    const services = composeConfig().services;
    const oneShots = Object.entries(services).filter(([, s]) => s.restart === "no").map(([name]) => name).sort();
    expect(oneShots).toEqual(["migrate", "s3-init", "sandbox-image"]);
    const checked = Object.entries(services).filter(([, s]) => s.healthcheck?.test && !s.healthcheck.disable).map(([name]) => name).sort();
    expect(checked).toEqual(["api", "mock-simulator", "postgres", "redis", "s3", "sandbox-manager", "web"]);
    // agent-worker and job-worker have no HTTP endpoint: process liveness and their start-up log line (deployment.md).
    const unchecked = Object.keys(services).filter((name) => !oneShots.includes(name) && !checked.includes(name)).sort();
    expect(unchecked).toEqual(["agent-worker", "job-worker"]);
  });

  it("each service gets exactly the environment variables its role needs: credentials per security-boundaries §3 (ticket 29)", () => {
    const services = composeConfig().services;
    const STORAGE = ["STORAGE_BACKEND", "S3_BUCKET", "S3_ENDPOINT", "S3_REGION", "S3_FORCE_PATH_STYLE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];
    const PYTHON = ["PYTHON_EXECUTION_ENABLED", "PYTHON_DEFAULT_JOB_TIMEOUT_S", "PYTHON_MAX_JOB_TIMEOUT_S", "PYTHON_QUEUE_WAIT_BUDGET_S", "PYTHON_COLLECTION_MARGIN_S", "PYTHON_CANCEL_GRACE_S", "PYTHON_MAX_CONCURRENT_PER_WORKBENCH", "PYTHON_MAX_CONCURRENT_EXECUTIONS"];
    // A new variable on any of these services must be added here on purpose; a credential on the wrong one fails.
    const allowed: Record<string, string[]> = {
      web: ["PLATFORM_API_URL", "MOCK_API_URL", "NEXT_PUBLIC_CONTENT_ORIGIN"],
      api: ["DATABASE_URL", "AUTH_MODE", "DEPLOYMENT_ENV", "DEV_AUTH_DEFAULT_USER", "API_HOST", "API_PORT", "CONTENT_PORT", "CONTENT_ORIGIN", "APP_ORIGIN", "REDIS_URL", ...STORAGE, ...PYTHON],
      "agent-worker": ["DATABASE_URL", "REDIS_URL", "DEPLOYMENT_ENV", "AGENT_PROVIDER_ATTRIBUTION", ...STORAGE, ...PYTHON],
      "job-worker": ["DATABASE_URL", "DEPLOYMENT_ENV", "STORAGE_PACK_INTERVAL_MS", "SIMULATOR_URL", "SIMULATOR_TOKEN", "REDIS_URL", "SANDBOX_MANAGER_URL", "SANDBOX_MANAGER_TOKEN", "PYTHON_JOB_LEASE_SECONDS", "PYTHON_POLL_INTERVAL_MS", ...STORAGE, ...PYTHON],
      "mock-simulator": ["MOCK_SIMULATOR_HOST", "SIMULATOR_TOKEN_SHA256"],
      migrate: ["DATABASE_URL", "DEPLOYMENT_ENV"],
      postgres: ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"],
      redis: [],
      s3: [],
      "s3-init": [],
      "sandbox-image": [],
    };
    for (const [name, s] of Object.entries(services)) {
      const names = Object.keys(s.environment ?? {}).sort();
      if (name === "sandbox-manager") {
        // Its own settings and limits only (the allowlist `loadConfig` enforces, and the test above); never the token.
        expect(names.filter((n) => !/^(SANDBOX_[A-Z0-9_]+|PYTHON_[A-Z0-9_]+|DEPLOYMENT_ENV)$/.test(n) || n === "SANDBOX_MANAGER_TOKEN"), name).toEqual([]);
        continue;
      }
      expect(allowed[name], `${name} has no allowlist here`).toBeDefined();
      expect(names, name).toEqual([...allowed[name]!].sort());
    }
    for (const service of ["api", "agent-worker", "job-worker"]) {
      expect(services[service]!.volumes ?? [], service).toEqual([]);
    }
  });

  it("the API runs dev auth only with DEPLOYMENT_ENV=local, and the agent-worker has an explicit AGENT_PROVIDER_ATTRIBUTION (AC-12, ticket 29)", () => {
    const services = composeConfig().services;
    // The refusals themselves: startup.test.ts and agent-runner.test.ts (processes), compose-topology-check.sh (images).
    expect(services.api!.environment).toMatchObject({ AUTH_MODE: "dev", DEPLOYMENT_ENV: "local" });
    expect(services["agent-worker"]!.environment?.AGENT_PROVIDER_ATTRIBUTION).toBe("none");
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
