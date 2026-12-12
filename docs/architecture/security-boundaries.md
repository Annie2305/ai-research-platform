# Security Boundaries

| | |
|---|---|
| **Spec** | [v0.4](../specs/ai-research-platform-spec.md) |
| **Status** | Phase 0 deliverable. Accepted with spec v0.4 (signed off 2026-11-13). Changes go through an ADR. |
| **Date** | 2026-11-13 |
| **Resolves** | Review findings R-14, R-15, R-16, R-17, R-18 (see [review resolution](./review-resolution.md)) |
| **Related ADRs** | ADR-007, ADR-009, ADR-010, ADR-016, ADR-017, ADR-018, ADR-020, ADR-023, ADR-024 |

This document states the trust model, the boundaries that enforce it, and the one risk that has been knowingly accepted (**RA-01**). If anything in another document contradicts it, this document takes precedence until the conflict is resolved by ADR.

---

## 1. Trust model

| Principal / input | Trust | Why |
|---|---|---|
| Authenticated user | Trusted to act **only within their roles and grants** | AP-03, ADR-007 |
| **LLM output** (assistant text, tool-call names and arguments) | **Untrusted input** | Prompt injection through file content is expected, not hypothetical: the agent reads arbitrary CSV, Markdown and HTML files |
| File content (uploads, agent writes, Python outputs, simulator outputs) | **Untrusted** | Any file may be adversarial |
| Python code passed to `run_python` | **Untrusted** | It's written by the LLM and may be shaped by injected content |
| `script` tool code (ADR-023) | **Untrusted** | It's written by a user. It runs only in the CPU sandbox, like `run_python` code. |
| Workbench-scope skill, prompt and tool-description text (ADR-023) | Trusted **only within its own workbench** | Authored by that workbench's owners and editors, and enabled only by an owner's snapshot save. It never reaches another workbench's agent. |
| Simulator Service responses | Semi-trusted | It's an authenticated internal service. The job-worker's client casts JSON responses to the generated types without a runtime schema check (the AC-14 suite validates the mock's responses in CI). At run time it checks artefact sizes from the manifest (per artefact and per run) before downloading, stops reading past the declared size, and verifies each artefact's SHA-256 |
| Platform services (API, agent-worker, job-worker) | Trusted | They hold credentials, so they must never execute untrusted code |
| Sandbox Manager | Trusted to control the container runtime; holds **no** application credentials | ADR-016, RA-01 |

## 2. Invariants

These are non-negotiable. A change that would break one needs a superseding ADR and a security review.

**I-1. The tool surface is the agent's security boundary.**
- The agent can only affect the world through platform-registered tools ([agent-tools.md](../api/agent-tools.md)).
- No tool may expose the worker's filesystem, shell, process environment, network, credentials, or the internal APIs of any platform service.
- Pi's built-in coding tools are never loaded. Only `pi-agent-core` is used ([pi-integration.md](./pi-integration.md)), and it has none.
- A regression test asserts that the registered **handler** set equals the approved allowlist: the 8 builtin handlers, the `preset` dispatcher and the `script` dispatcher (ADR-023).
- Library-defined tools are data. A `preset` can only narrow a builtin tool, and a `script` can only run code in the CPU sandbox. Neither adds a capability the builtin tools don't have.

**I-2. Every tool call is authorised twice, independently of the LLM.**
1. Pi's `beforeToolCall` hook (verified in `pi-agent-core` 1.5.2: `{ block: true }` prevents execution) calls the central authorisation module. It checks:
   - the run's config snapshot enables the tool at that version,
   - the acting user's role allows the action,
   - cancellation hasn't been requested.
2. The tool implementation then authorises every resource it touches through the same module, and validates input against its own schema.

**I-3. The agent acts on behalf of a user.**
- The user identity in the agent-run job payload is checked against `chat_sessions.user_id` and the run record when the run starts. A mismatch fails the run with `identity_mismatch`. The run's user is also re-authorised then (`agent.run`: an active account and an owner or editor role); a user removed, demoted or disabled while the run was queued fails it with `identity_mismatch` too, and the refusal is an audit event (ticket 24).
- The agent has no standing identity or permissions of its own.

**I-4. Untrusted code runs only in the CPU sandbox.**
- Platform processes never `eval`, `exec` or import code from files, LLM output, skills or tool arguments.
- The only place untrusted code runs is a sandbox container created by the Sandbox Manager.

**I-5. Active content never executes with application privileges.**
- HTML, SVG and any other content a browser could render actively are rendered only from the **content origin**, with scripts disabled.
- The API origin always serves file bytes as downloads (§5).

**I-6. Authorisation is never cached across requests.**
- Every access is re-authorised: API calls, tool calls, content-origin fetches, download redemption and job start.
- This is what makes revocation take effect at the next access check (ADR-009).

**I-7. No secret ever reaches a browser, the LLM, a sandbox or a simulator.**
- Provider keys are resolved per request through Pi's `getApiKey(provider)`, from the secret store.
- They're never placed in the system prompt, tool results or job payloads.

**I-8. Internal transports aren't reachable by end users or by the sandbox.**
- PostgreSQL, Redis, object storage, the Sandbox Manager control API and the Simulator Service sit only on internal networks.
- Redis stream keys and job IDs are never accepted from clients as authority for anything.

---

## 3. Network and process boundaries

Each process holds only the credentials it needs, and each network carries only the traffic listed.

| Process | Networks (Compose) | Holds credentials for | Must **not** hold |
|---|---|---|---|
| web | `edge` | — | anything |
| api (app and content-origin listeners) | `edge`, `app` | PostgreSQL, Redis, object storage, lineage redaction key, session signing key | LLM keys, Sandbox Manager token, Simulator token |
| agent-worker | `app` | PostgreSQL, Redis, LLM provider keys (via secret store) | object-storage write keys beyond the storage adapter's needs, Sandbox Manager token, runtime socket |
| job-worker | `app`, `sim`, `sandbox-control` | PostgreSQL, Redis, object storage, Simulator Service token (the Mock Simulator's; punderfill uses NetworkPolicy, ADR-024), Sandbox Manager token | LLM keys, runtime socket |
| **sandbox-manager** | `sandbox-control` **only** | **Verifier** for the job-worker token, and the container runtime socket (RA-01) | **DB, S3, Redis, LLM or any application credential** |
| sandbox container | **none** (`network_mode: none`) | nothing | everything |
| mock-simulator | `sim` | Verifier for the job-worker token | platform credentials |
| postgres, redis, object storage | `app` | — | — |

**Compose network rules:**
- `sandbox-control`, `sim` and `app` are declared `internal: true`, so they have no external connectivity.
- Only `edge` publishes host ports.
- The Phase 6 Kubernetes NetworkPolicies must preserve these platform access boundaries. The punderfill hop follows §6. The Helm chart's policies (`networkPolicy` values, `deploy/helm/arp/README.md` › NetworkPolicies) do: web only from the ingress controller, api 8080 only from web, api 8081 only from the ingress controller, nothing into the workers, and egress only to DNS and the configured dependencies.

## 4. CPU sandbox boundary (ADR-016)

### 4.1 Sandbox container requirements

| Control | Requirement |
|---|---|
| Placement | **CPU pool only.** In Compose, this is the single host with an optional `SANDBOX_CPUSET` reservation. In Phase 6, it's a dedicated CPU node pool with taints. Never on the GPU pool. |
| Network | **None.** No ingress or egress (`network_mode: none`). No DNS. No allowlist mechanism exists in the MVP. |
| Filesystem | Read-only root filesystem.<br>`/input` is read-only and holds the staged input versions plus the code file.<br>`/output` is writable with an enforced size quota.<br>`/work` and `/tmp` are size-limited tmpfs: one tmpfs at `/work` (`nosuid,nodev,noexec`), with `/tmp` a symlink to `/work/.tmp` in the image, so both share one quota (ticket 26).<br>No other mounts, besides the runtime's own: `/proc`, `/sys`, `/dev` (with a private 64 MiB `/dev/shm`), read-only generated `/etc/hosts`, `/etc/hostname`, `/etc/resolv.conf`, and the read-only init binary. |
| Identity | Non-root UID/GID (65534). `no-new-privileges`. All Linux capabilities dropped. Default seccomp profile. Not privileged. No device mounts. |
| Resources | CPU quota, memory limit with swap equal to memory (no swap), PID limit, open-file limit, and a wall-clock timeout enforced by the Sandbox Manager (kill on expiry). Every value comes from the manager's configuration ([deployment.md](./deployment.md#sandbox-manager)). Tmpfs pages (`/work`, `/output`, `/dev/shm`) count against the memory limit, so the manager refuses a configuration where they could reach it. |
| Environment | A fixed, platform-defined set of variables only (`HOME=/work`, `MPLBACKEND=Agg`, `PYTHONDONTWRITEBYTECODE=1`). No secrets, no tokens, no service addresses. |
| Image | Referenced **by digest**, built and pre-pulled by the platform. No registry pulls at execution time. No package installation at runtime, and with no network none is possible. |
| Runtime socket | **Never** mounted into sandbox containers. |
| Lifetime | Ephemeral: one container per execution. It's destroyed after collection, on cancellation or on timeout. A janitor reaps labelled leftovers at Sandbox Manager start and periodically. |

Default limit values are in [agent-tools.md](../api/agent-tools.md) (`run_python`).

### 4.2 Trusted staging and collection (no sandbox network)

Files move in and out of the sandbox through **filesystem mounts controlled by the Sandbox Manager**, never through a network the sandbox can reach.

```mermaid
sequenceDiagram
    autonumber
    participant AW as agent-worker (run_python tool)
    participant JW as job-worker (trusted, DB/S3 creds)
    participant SM as sandbox-manager (runtime socket, no app creds)
    participant SB as sandbox container (network: none)
    AW->>JW: enqueue python_execution job (pinned input version IDs, code)
    JW->>JW: re-authorise inputs (ADR-009), read bytes via storage adapter, verify SHA-256
    JW->>SM: POST /v1/executions (bundle: manifest, code, inputs), over sandbox-control, with bearer token
    SM->>SM: write inputs to per-execution staging dir (inputs/, outputs/)
    SM->>SB: create container: /input ro mount, /output quota mount, network none, limits
    SB->>SB: python /input/.platform/main.py (a script tool's arguments in /input/.platform/args.json, writes only to /output, /work, /tmp)
    SB-->>SM: exit (or killed: timeout, OOM, cancel)
    SM->>SM: structural validation of /output (§4.3)
    JW->>SM: GET /v1/executions/{id}/outputs
    SM-->>JW: tar of accepted outputs, manifest (path, size, sha256), rejected list, stdout/stderr
    JW->>JW: content validation (§4.3), commit outputs, log and lineage in one transaction
    JW->>SM: DELETE /v1/executions/{id}
    SM->>SB: remove container, wipe staging dir
    JW-->>AW: job terminal state (DB, plus Redis notification)
```

**Compose mechanism (spike S-3, settled 2026-12-03, ticket 26).** Verified on Docker Engine 29.5 (API 1.54, cgroup v2) under Colima; the manager refuses engines older than API 1.45.
- **Inputs:** the Sandbox Manager mounts a dedicated named volume, `sandbox-staging`, at `/staging`, and reads the volume's engine name from its own container at start. For each execution it writes the code and inputs under `/<execution-id>/input` (files 0444, directories root-owned 0755) and mounts that **volume sub-path** read-only at `/input`. At start it proves the mount with a throwaway sandbox that reads a staged file.
- **Outputs:** not on the staging volume, because a directory there can't carry a quota (no project quotas on the Compose host's filesystem). Each execution gets its own `local` volume of type **tmpfs** with `size=` the output quota and `nr_inodes=` 4 × the file cap + 64, owned by UID 65534, mode 0700, `nosuid,nodev,noexec`. The kernel enforces the quota on blocks: a write past it fails with `ENOSPC`. A **keeper** container (same image, `sleep`, no network, read-only, no capabilities, 64 MiB) mounts the volume read-only so the tmpfs outlives the sandbox. After the sandbox exits, the manager reads `/output` through the engine's archive API from the keeper (a tar produced by the engine, not by anything in the sandbox), validates it (§4.3) and copies accepted files to `/<execution-id>/result/files`. Collection is bounded: every regular file's **logical** size (a sparse file counts at its full length, rejected and oversized files too) is charged against the output quota before its body is read, every regular file counts toward the file cap, and the whole collection is abandoned after `SANDBOX_COLLECTION_TIMEOUT_S`. Over the byte budget or the file cap, collection stops and keeps nothing: `output_quota_exceeded`. A program that exits non-zero with the volume out of blocks or inodes (it hit `ENOSPC`, read by the keeper) is `output_quota_exceeded` too; a successful program that filled the volume exactly is not. The sandbox, keeper and volume are then removed.
- **Lifecycle:** an execution reports `terminal` only once the engine confirms its containers and volume are gone; only `/<execution-id>/result` remains, until the job-worker deletes the execution or `SANDBOX_RESULT_TTL_S` passes, within the aggregate `SANDBOX_STAGING_MAX_BYTES`. Killed executions (timeout, OOM, cancel, a cancel during collection) keep their logs but collect no outputs. Kills and removals are retried until confirmed; DELETE answers success only then.
- **Ownership:** one manager per staging volume and engine (a shared volume or a duplicated `SANDBOX_INSTANCE` is unsupported). Its instance is its own container ID, kept across its restarts. It labels every container and volume with the instance and the execution ID, and creates every staging directory exclusively, with its `.owner` marker written before the directory gets its final name (an existing name is a 409 and is left untouched). Cleanup removes what carries the execution's labels, including a container whose create response was lost, never a resource that merely shares a name. At start it first kills and removes its own previous sandboxes and keepers, before the image pin and the staging self-check, and only after the self-check reaps its staging directories. Every engine call is bounded (30 s, or the collection deadline).
- **Deadlines across a manager crash:** Compose restarts the manager (`restart: unless-stopped`); as the same container it reaps every sandbox it started before serving again, so no sandbox outlives its manager's deadline enforcement by more than the restart.
- **Evidence:** AC-13 (`apps/sandbox-manager/test/ac13-sandbox-security.test.ts`): filling `/output` ends `output_quota_exceeded` after writing just under the quota; a sparse file 10× the quota ends `output_quota_exceeded` with nothing kept; an exactly full successful run is not a failure; 51 files is `output_quota_exceeded`; filling `/tmp` gets `ENOSPC` from the scratch quota, not the OOM killer; a concurrent execution completes normally; a manager killed mid-execution comes back and leaves nothing running. The spike is kept as that regression test (spec: spikes are tests).

**Phase 6 mechanism.** No-network staging on Kubernetes isn't designed yet. It's a Phase 6 ADR, and it must keep the same properties: no sandbox network, inputs read-only, outputs quota-limited, and no credentials inside the sandbox pod.

### 4.3 Output validation (outside the sandbox)

**Structural checks**, done by the Sandbox Manager before anything leaves its host:
- Only regular files under `/output` are accepted. Symlinks, hard links, devices, FIFOs, sockets and entries escaping `/output` are rejected.
- Normalised relative paths only, at most 4 levels deep, each name segment matching `[A-Za-z0-9._-]{1,128}`.
- File count and per-file and total size caps are enforced.

**Content checks**, done by the job-worker before commit:
- The extension must be on the allowlist: `csv tsv txt md json png jpg jpeg svg html pdf`.
- PNG, JPEG and PDF must match their magic bytes.
- Text types must be valid UTF-8.
- The media type is assigned by the platform, never taken from the sandbox.
- SVG and HTML are accepted, but they're previewable only through the content origin (§5).

Rejected files aren't committed. They're reported in the tool result as `rejected_outputs` with a reason.

### 4.4 Sandbox Manager control API

The API is internal only, on the `sandbox-control` network:

| Operation | Purpose |
|---|---|
| `POST /v1/executions` | Create and start. Idempotent on `execution_id`. |
| `GET /v1/executions/{id}` | `created \| running \| exited \| killed \| failed_to_start`, exit code, kill reason, timings |
| `POST /v1/executions/{id}/cancel` | Kill the container |
| `GET /v1/executions/{id}/outputs` | Validated outputs as a tar, plus a manifest |
| `DELETE /v1/executions/{id}` | Destroy the container and wipe staging |
| `GET /healthz` | Liveness |

**Authentication.** A bearer token is issued to the job-worker. The Sandbox Manager stores only its hash.

**State.** The Sandbox Manager keeps no durable state. On restart it reaps every labelled container and wipes staging. The job-worker treats a lost execution as the terminal failure `sandbox_lost`, which isn't retried automatically.

---

## 5. Browser content boundary (ADR-017, resolves R-14)

### 5.1 Origins

| Origin | Serves | Cookies or credentials |
|---|---|---|
| **App origin** | The web UI | Session cookie (`HttpOnly`, `Secure` in production, `SameSite=Lax`) |
| **API origin** | `/api/v1` (may be same-origin with the app through a reverse-proxy path) | The same session |
| **Content origin** | Preview bytes only, at `GET /p/{token}` | **None.** It authenticates only through the short-lived preview token in the URL, and re-authorises the token's user against the version on every fetch (I-6). |

**Rules for the content origin:**
- It must differ from the app and API origins in scheme, host or port.
- In production it must be a **separate registrable domain** [P]. It must not be a subdomain of the app domain, because a subdomain can share cookies and same-site context.
- In Compose it's a different port on `localhost`. That's acceptable only because content responses are CSP-sandboxed (opaque origin) and the content listener never reads cookies. Browsers don't isolate cookies by port.
- The content origin is a **second listener of the `api` deployable**, not a new service.

### 5.2 Response headers

| Response | Mandatory headers |
|---|---|
| **Any file bytes from the API origin**: version content, `GET /files/{id}/content`, download redemption | `Content-Disposition: attachment; filename*=…`<br>`X-Content-Type-Options: nosniff`<br>`Content-Security-Policy: sandbox; default-src 'none'`<br>`Cache-Control: private, no-store`<br>`Cross-Origin-Resource-Policy: same-origin`<br>**Active types** (`text/html`, `image/svg+xml`, `application/xhtml+xml`, `text/xml`, `application/xml`, any script type) are served as `application/octet-stream`. |
| **Content origin, HTML and SVG** | `Content-Security-Policy: sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; frame-ancestors <app-origin>`<br>`X-Content-Type-Options: nosniff`<br>`Referrer-Policy: no-referrer`<br>`Cache-Control: private, no-store` |
| **Content origin, PNG and JPEG** | The same CSP and nosniff. `Content-Type` is set only after a magic-byte check; on a mismatch, preview is refused. |

### 5.3 Rendering rules in the web app

| Format | How it's rendered |
|---|---|
| HTML, SVG | `<iframe sandbox="" src="<content-origin>/p/{token}">`, with **no** sandbox allowances. Never inlined into the app DOM. |
| PNG, JPEG | `<img src="<content-origin>/p/{token}">` |
| PDF | Bytes are fetched through the API and rendered client-side with PDF.js, with document scripting disabled |
| Markdown | Rendered client-side with **raw HTML disabled** and the output sanitised. Links get `rel="noopener noreferrer"`. Remote images aren't loaded. |
| CSV, TXT | Rendered as text only |

**App CSP** [P]: `default-src 'self'; img-src 'self' data: blob: <content-origin>; frame-src <content-origin>; object-src 'none'; base-uri 'none'`.

### 5.4 Upload handling

The platform assigns the stored media type from extension and content sniffing. The client's `Content-Type` is never trusted.

---

## 6. Simulator boundary (ADR-018 and ADR-024, resolves R-17)

- The Mock Simulator requires the job-worker's bearer token except on health (`securitySchemes.serviceToken` in [simulator-service.openapi.yaml](../api/simulator-service.openapi.yaml)). The internal Compose `sim` network allows only the job-worker and the mock. AC-14 covers token enforcement.
- In production the punderfill frontend is a private ClusterIP. Kubernetes NetworkPolicy allows the job-worker as the only platform caller and the service has no public ingress. Vendor GPU worker traffic is internal to punderfill.
- The simulator holds no platform credentials. Inputs are pushed to it and outputs are pulled from it (AR-12.6).
- Simulator workloads never run in the CPU sandbox, and sandbox workloads never run on the GPU pool.

## 7. Authentication hardening (resolves R-18)

- **Dev auth kill switch.** The API refuses to start if `AUTH_MODE=dev` and `DEPLOYMENT_ENV` isn't `local` or `ci`.
- **Download tokens** are bound to (user, file version, purpose `download`). They're single-use, expire within 5 minutes [P], are stored only as a hash, and are logged only by hash.
- **Preview tokens** are bound to (user, file version, purpose `preview`). They're multi-use within a 5-minute TTL [P], so iframe reloads and images work, and they're re-authorised on every fetch.

---

## 8. Risk acceptance register

### RA-01 — Container runtime socket held by the Sandbox Manager in the MVP development environment

| Field | Value |
|---|---|
| **Status** | **Accepted, conditional.** Time-bounded. Applies **only** to the MVP development environment. |
| **Accepted by** | Product Owner, 2026-11-13 |
| **Risk owner** | **The Product Owner who signed off spec v0.4 accepted personally as the named risk owner on 2026-11-13** (decision D-02, closed). |
| **Scope** | Local Docker Compose developer environments and CI runners that run the MVP Compose stack, **with synthetic data only**. |
| **Explicitly out of scope** | Any production, staging, pilot or shared environment; any environment holding non-synthetic data; **the production sandbox runtime, which is NOT approved**. |
| **Risk** | The Sandbox Manager holds the container runtime socket, which is equivalent to root on the host. A compromised Sandbox Manager, or a sandbox escape followed by lateral movement to it, gives control of the host and therefore of every container on it, including those holding DB and S3 credentials. |
| **Expiry** | The **earliest** of:<br>(a) the start of any Phase 6 deployment work;<br>(b) any use of non-synthetic data in an environment running this configuration;<br>(c) **2027-05-13**, confirmed by the risk owner on 2026-11-13 (decision D-02).<br>On expiry without closure, sandbox execution must be disabled (`PYTHON_EXECUTION_ENABLED=false`). |

**Mitigation controls.** All of these are mandatory. Each is verified by the AC listed.

| # | Control | Verified by |
|---|---|---|
| C1 | The Sandbox Manager runs in a **dedicated container**, separate from the agent-worker and job-worker. | AC-12 (Compose topology check) |
| C2 | **Only** the Sandbox Manager mounts the runtime socket. | AC-13 (socket-presence check across all containers) |
| C3 | The Sandbox Manager holds **no** DB, S3, Redis, LLM or application credentials. Its environment contains only its listen address, the token verifier hash, sandbox image digests and limit configuration. | AC-13 (environment inspection) |
| C4 | Sandbox containers **never** receive the runtime socket, host mounts, host credentials or secrets. | AC-13 (adversarial fixtures) |
| C5 | Sandbox execution is CPU-only, with **no network ingress or egress**. | AC-13 |
| C6 | Least privilege (non-root, all capabilities dropped, no-new-privileges, read-only root filesystem, seccomp), filesystem isolation (§4.1), resource limits, and lifecycle cleanup (janitor, wipe on delete). | AC-13, AC-16 |
| C7 | The sandbox security acceptance suite (AC-13) passes on the **configured Compose runtime** in CI. | AC-13 |
| C8 | Before any Phase 6 deployment, **IT approves** the production sandbox runtime, and AC-13 plus the sandbox parts of AC-15 and AC-16 are **re-run and pass on that runtime**. | Phase 6 gate |

**Closure criteria.** All must hold:
1. A production sandbox runtime has been selected and **approved by IT**. Candidates: Kubernetes Jobs in a dedicated namespace with a hardened RuntimeClass (for example gVisor or Kata), and a Sandbox Manager with narrowly scoped RBAC instead of a host socket.
2. In that design, no platform component holds a host-root-equivalent capability.
3. The sandbox security acceptance tests pass on the production runtime, with evidence attached.
4. IT sign-off and the evidence are recorded in this register, and RA-01 is marked **Closed**.

**Review.** The register is reviewed at every phase exit. Any failure of controls C1–C7 suspends the acceptance immediately.

**Review log.**

| Date | Occasion | Outcome |
|---|---|---|
| 2026-12-03 | Ticket 26: the Sandbox Manager, sandbox image and AC-13 suite exist (after review round 3) | **Status unchanged:** accepted, conditional, expiry 2027-05-13, scope local Compose and CI with synthetic data only; the production runtime is still not approved. Controls: **C1** met (dedicated `sandbox-manager` service, `apps/sandbox-manager`, its own image with no database, object-store, queue or model client code; `compose-topology.test.ts`). **C2** met (only `sandbox-manager` mounts `/var/run/docker.sock`; `compose-topology.test.ts`; no socket visible in a sandbox, AC-13). **C3** met and enforced by an **allowlist**: the manager refuses to start with any variable other than its own settings and limits, the shared `run_python` settings and the runtime's own (`loadConfig`; a container with `DATABASE_URL` exits 2); it refuses the published development token verifier outside local/ci; its Compose environment and running container pass the same check (AC-13). **C4** met (AC-13: no runtime socket, host path or secret in a sandbox; a second execution can't see the first's inputs, outputs, scratch, shared memory or processes). **C5** met on the local engine: sandboxes have only loopback; DNS, TCP and UDP to the platform services' real addresses on the running Compose stack (locally the preview stack's postgres, redis, s3, api, job-worker, mock-simulator and web), the manager, the gateway and the internet all fail; with `SANDBOX_TESTS_REQUIRED=1` the probe fails if it found no service address, and the CI workflow starts postgres, redis, s3, mock-simulator and api for it. **C6** met for the sandbox: UID 65534, no capabilities, no-new-privileges, seccomp, read-only root, §4.1 mounts and configured limits; the deadline starts before `start` and the janitor enforces missed ones; engine calls are bounded by a request timeout, except the `wait` long poll; output collection is bounded by the logical-byte budget, the file cap and one collection deadline; kills and removals are retried until the engine confirms them; cleanup removes what carries the execution's labels; staging directories are created exclusively with an owner marker; a crashed manager is restarted and kills its previous sandboxes first; aggregate staging is capped and charged until the bytes are gone. The AC-16 parts (job-worker and agent-worker interruption) follow with tickets 27–28. **C7 pending:** AC-13 passes on the configured Compose runtime locally (Docker 29.5 under Colima), but no CI run has passed yet; the `Sandbox security` workflow (`SANDBOX_TESTS_REQUIRED=1`) and the company's CI (R-22) must show it before C7 counts as met. Residual detail: the manager runs as UID 0 with every capability dropped (the socket is root-owned), which adds nothing to the host-root equivalence already accepted. Known limits (accepted in review): for a non-zero exit the quota classification reads the final free space, so a program that hit ENOSPC and then freed space ends `nonzero_exit`; one manager per staging volume; residual robustness gaps that need a misbehaving engine (a `wait` response that never arrives after the process stopped holds the slot until the manager restarts; a delayed `start` response lets a job run past its deadline by up to the 30 s engine timeout; a create that times out before the resource appears is caught by a later janitor pass, not at terminal time; a cleanup attempt that outlives its retry timeout could touch a later execution reusing the same ID, which the job-worker never does) are carried to ticket 28. **C8** unchanged (Phase 6 gate). |
| 2026-12-07 | Ticket 29: MVP exit (Phase 5); exit check on `190f8e9` plus ticket 29's changes (implementation plan › Phase 5) | **Status unchanged:** accepted, conditional, expiry the earliest of Phase 6 work starting, non-synthetic data, or 2027-05-13; scope local Compose and CI with synthetic data only; the production runtime is still not approved. **Finding, found and fixed before the MVP exit:** the Sandbox Manager could report a sandbox killed at its deadline as an on-time exit (`exited`, 137, `nonzero_exit`, outputs collected) when the host's wall clock stepped back during the execution, because it compared the engine's wall-clock `FinishedAt` with a wall-clock `deadlineAt` while enforcing the deadline on a monotonic timer (ticket 28's "one host clock" limit, wider than recorded). Seen in the AC-13 fork bomb and CPU spin test (5 of 9 runs) and AC-16 (e) (1 of 6) on the first run; the Colima VM's wall clock stepped back about 100 ms every 20–30 s. **Containment was intact:** in every AC-13 run the adversarial probe reached no network, socket, host path or secret, and the misclassified executions had been SIGKILLed by the manager's deadline (exit 137, about 7.9 s into an 8 s limit); kill latency itself isn't measured by the suite. Only the reported outcome and ADR-015's "no outputs from a killed execution" were wrong. Fixed in ticket 29 (revised after review): a deadline kill the engine delivered to the running sandbox ends `timeout` with no outputs (a cancel sent first keeps `cancelled`); a stop the manager saw before its monotonic deadline is on time; only a stop first seen after the deadline is judged by `FinishedAt`, with a 250 ms tolerance in the on-time direction (regression tests in `manager.test.ts`: wall clock stepped back and forward, a lost `wait`, a late `start` answer, cancel precedence). With the wall clock still stepping, the AC-13 suite passed 5 of 5 runs after the first fix and 3 of 3 after the revision, and `python-interruption.test.ts` 3 of 3 and 1 of 1; deadline kills end `timeout` with no outputs. **The risk owner (Product Owner) is asked to confirm** that the finding doesn't suspend the acceptance (no control C1–C7 failed: containment held). Controls: **C1** met (`sandbox-manager` is its own service and container; `compose-topology.test.ts` on `docker compose config`, and `apps/api/scripts/compose-topology-check.sh` on the running stack: on `sandbox-control` only, no published port, unreachable from api, agent-worker and web, and it reaches no data service, the simulator or the internet). **C2** met (only `sandbox-manager` mounts the runtime socket, in the configuration and on every running container of the stack; none visible in a sandbox, AC-13). **C3** met (environment allowlist in the configuration and the running container, AC-13; the Compose image exits 2 when given `DATABASE_URL`, `compose-topology-check.sh`). **C4** and **C5** met on the local engine (AC-13 adversarial probe with `SANDBOX_TESTS_REQUIRED=1`, the Compose stack up so the probe tried its real service addresses; all unreachable). **C6** met (AC-13: non-root, no capabilities, no-new-privileges, seccomp, read-only root, §4.1 mounts, limits with the timeout outcome now correct; AC-16 (a)–(d) in `python-interruption.test.ts` and at Compose level in `compose-python-sigkill.sh`; no labelled container, volume or staging directory left). **C7 pending:** the GitHub `Sandbox security` workflow has run four times: green at `1fa8a0a` (26) and `e48460e` (27), red at `b9a00e5` (28) and `190f8e9` (36). The AC-13 file passed in all four; the red runs failed one fake-engine test in `manager.test.ts` on the same comparison (on Linux a timer can fire 1 ms before `Date.now()` reaches the deadline), which ticket 29's fix removes. The workflow is to be re-run after the push, and the company's Azure CI hasn't run it (R-22); C7 counts as met only after a green run on both. **C8** unchanged: Phase 6 gate G1. The Phase 6 gates are listed in one place: implementation plan › Phase 6 (G1–G11). |
| 2026-12-07 | After the ticket 29 push | **C7 (GitHub Actions):** the `Sandbox security` workflow (`SANDBOX_TESTS_REQUIRED=1`) passed at `f401dae` (run 47736246457). C7 on the company's Azure CI (R-22) remains Phase 6 gate G2. Status otherwise unchanged; the Product Owner's confirmation of the deadline-classification finding is still pending. |
| 2026-12-08 | Product Owner (risk owner) decision on the ticket 29 finding | **Acceptance SUSPENDED** pending further verification of the deadline-classification fix (the finding: deadline kills could be reported as natural exits with outputs collected; containment held, fixed in `f401dae`). While suspended, `run_python` and script tools must not be used outside local development and CI test runs. The verification required to lift the suspension is to be named by the Product Owner and recorded here; the acceptance resumes only when the Product Owner records that it passed. |
| 2026-12-12 | Ticket 50: the verification the Product Owner named on 2026-12-08 (items 1–3) | **Status: still SUSPENDED. The Product Owner decides whether this evidence lifts it.** Evidence for the risk owner: **(1) Kill latency, measured and bounded on the real manager** (`kill-latency.test.ts`, `SANDBOX_TESTS_REQUIRED=1`, Colima 0.10.3 / Docker 29.5.2, final code, 20 runs per program, every run SIGKILLed, exit 137). Measured on the manager's own monotonic clock, from its deadline to the engine confirming the stop: CPU spin min / median / max 22 / 32 / 69 ms; sleeping program 28 / 58 / 63 ms. The asserted bound is 2 100 ms, an empirical regression threshold. The code's worst case, with every engine call stalling, is about 45 s, then janitor passes; while the engine doesn't answer at all there is no finite bound, but the sandbox's CPU, memory, PID and no-network limits hold and its outcome stays `timeout`. **(2) Independent focused review** of the deadline, kill and outcome code, by a reviewer given only an export of `apps/sandbox-manager` at `de1b81c` and the design documents, with no tickets 26–29, handoff or review log. It found that **the ticket 29 fix was incomplete**: a deadline kill whose HTTP reply arrived late or was lost could still end `exited` with outputs collected. This was reproduced on the real engine before the fix (1 of 20 CPU-spin runs, 2026-12-08). As in ticket 29, **containment held**: the sandbox was SIGKILLed at its deadline; only the reported outcome and ADR-015's "no outputs from a killed execution" were wrong. Fixed: a deadline kill *sent* to a sandbox that may be running is final whatever its reply; the engine's timestamps are compared only with each other; any kill reason discards outputs; a janitor phase failure no longer blocks kill retries. Codex `gpt-6.2-astra` reviewed for three rounds and found two more such paths (a failed deadline state read; a cancel replacing an earlier timeout), both fixed. Round 2 concluded there is no remaining path where a deadline kill becomes a natural exit or publishes outputs. Accepted limits are all fail-safe: a rare on-time exit with a lost `wait` can end `timeout` without outputs. **(3) Repo-wide clock-comparison audit** (`docs/audits/2026-12-08-clock-comparison-audit.md`): 16 mismatches fixed with tests (manager, Python and simulation job-workers, leases, tool wait, storage metrics), 3 one-line fixes, 7 known limits recorded, and the convention row **Clocks** (compare times from one clock). Suites on the final code, with the Mac awake and on AC: AC-13 and the full sandbox-manager suite 117/117; fake-engine tests ×3 with no flakes; storage on S3; the API suite 796/796 (2 live-model tests skipped), `run_python` on the real manager (AC-15, AC-16 (a)–(e)) 30/30, and `compose-python-sigkill.sh` (AC-16 (b)–(d) on Compose) passed. Details: ticket 50's Comments. Controls C1–C6 as on 2026-12-07; C7 needs the `Sandbox security` workflow to pass again on the pushed commit (and Azure CI, Phase 6 gate G2); C8 unchanged. |
| 2026-12-12 | After the ticket 50 push | **C7 (GitHub Actions):** the `Sandbox security` workflow (`SANDBOX_TESTS_REQUIRED=1`) passed at `8d5a369` (run 48851066458). C7 on the company's Azure CI (R-22) remains Phase 6 gate G2. **Status unchanged: SUSPENDED** until the Product Owner decides on the ticket 50 evidence. |
| 2026-12-12 | Product Owner (risk owner) decision on the ticket 50 evidence | **Suspension LIFTED.** The risk owner reviewed the ticket 50 verification (kill latency measured and bounded on the real manager; the independent focused review and its fixes; the repo-wide clock-comparison audit) and the green `Sandbox security` run at `8d5a369`, and resumed the acceptance. **Status: accepted, conditional**, as before the suspension: scope local Docker Compose and CI with synthetic data only; expiry the earliest of Phase 6 deployment work starting, non-synthetic data, or 2027-05-13; the production sandbox runtime is still **not approved** (C8, Phase 6 gate G1); C7 on the company's Azure CI remains Phase 6 gate G2. `run_python` and script tools may again be used within that scope. |
