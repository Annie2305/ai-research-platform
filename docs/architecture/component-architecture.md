# Component Architecture

| | |
|---|---|
| **Spec** | [v0.4](../specs/ai-research-platform-spec.md) |
| **Status** | Phase 0 deliverable. Accepted with spec v0.4 (signed off 2026-11-13). Changes go through an ADR. |
| **Date** | 2026-11-13 |
| **Related** | [pi-integration.md](./pi-integration.md), [data-model.md](./data-model.md), [security-boundaries.md](./security-boundaries.md), [platform API](../api/platform-api.openapi.yaml), [agent tools](../api/agent-tools.md), [Simulator API](../api/simulator-service.openapi.yaml) |

## 1. Deployables

The backend is still a **modular monolith** (AP-01). The deployables are the confirmed v0.2 set, plus the one the owner required for isolation (RA-01 control C1).

| Deployable | Language | Built from modules | New in v0.4? |
|---|---|---|---|
| web | TypeScript (Next.js) | — | — |
| api | TypeScript | api, workbench, storage, traceability, tool-registry (metadata only), skill-registry, shared-types. Two listeners: **app API** and **content origin** (ADR-017). | The content-origin listener is new. It's not a new service. |
| agent-worker | TypeScript | agent-runtime (the only Pi importer), tool-registry, workbench, storage, traceability | — |
| job-worker | TypeScript | storage (packing, GC), simulator-adapter, the sandbox client, traceability, workbench | — |
| **sandbox-manager** | TypeScript | sandbox-manager (container lifecycle, staging, structural validation) | **Yes.** Required by RA-01 C1. |
| mock-simulator | Python | Implements the Simulator Service OpenAPI | — |
| postgres, redis, S3-compatible store | — | — | — |

There are no other services. Phase 6 adds the real Simulator Service and Simulator Worker, which are owned by the simulator team.

## 2. Module dependency rules

```mermaid
flowchart LR
  web -->|REST/SSE only| api
  api --> workbench & storage & traceability & skillreg[skill-registry] & toolreg[tool-registry]
  agentw[agent-worker] --> agentrt[agent-runtime] --> toolreg
  agentrt --> skillreg
  toolreg --> workbench & storage & traceability & jobs[job client]
  jobw[job-worker] --> storage & simad[simulator-adapter] & sbx[sandbox client] & traceability & workbench
  storage --> workbench
  traceability --> workbench
  classDef pi fill:#eef,stroke:#88a
  class agentrt pi
```

**Rules:**
- Only `agent-runtime` imports Pi (`@earendil-works/*`), enforced by lint (ADR-012).
- Every access decision goes through `workbench`'s authorisation API (security-boundaries I-2).
- Only `storage` talks to S3 or `staged_blobs`, enforced by lint (AP-04).
- `simulator-adapter` and the sandbox client depend only on generated contract types:
  - the Simulator OpenAPI (ADR-018),
  - the Sandbox Manager control API (security-boundaries §4.4).
- No domain-specific (underfill) code in platform modules (v0.2 dev rule 5). Domain specifics live behind the Simulator Service contract and in skills.

## 3. Deployment view (Docker Compose MVP)

```mermaid
flowchart TB
  subgraph edge[network: edge, published ports]
    web
    apiE[api: app listener]
    apiC[api: content-origin listener]
  end
  subgraph app[network: app, internal]
    api2[api]
    agentw[agent-worker]
    jobw[job-worker]
    pg[(postgres)]
    redis[(redis)]
    s3[(S3-compatible)]
  end
  subgraph sim[network: sim, internal]
    jobw2[job-worker]
    mock[mock-simulator]
  end
  subgraph sbxctl[network: sandbox-control, internal]
    jobw3[job-worker]
    sm[sandbox-manager<br/>runtime socket, NO app creds]
  end
  sm -. runtime socket .-> sbx[sandbox containers<br/>network: none, CPU pool]
  apiE --- api2
  apiC --- api2
```

The api and job-worker appear in several subgraphs because they're attached to several networks. Each is one container.

**Execution pools [D]:**

| Pool | MVP (Compose) | Phase 6 (Kubernetes) |
|---|---|---|
| CPU pool (sandbox) | The Compose host, with an optional `SANDBOX_CPUSET` core reservation | A dedicated CPU node pool, tainted for sandbox workloads only. Runtime approved by IT (RA-01 closure). |
| GPU pool (simulator) | Not present. The Mock Simulator runs on CPU. | A GPU node pool for the Simulator Worker, independently schedulable (AR-12.7) |

## 4. Key data flows

### 4.1 Chat turn with streaming (ADR-008, ADR-013)

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as api
  participant R as Redis
  participant W as agent-worker
  participant P as PostgreSQL
  B->>A: POST /sessions/{id}/messages
  A->>P: admission (role, one-active-run index, context_exceeded check), insert agent_run(queued)
  A->>R: enqueue agent_run job
  A-->>B: 202 {agent_run}
  B->>A: GET /agent-runs/{id}/events (SSE)
  W->>R: claim job
  W->>P: user transcript entry, run → running
  loop each turn
    W->>R: XADD run stream (text deltas, tool events)
    W->>P: provisional assistant entry, tool_executions
    W->>P: turn_end: tool results, commit turn
  end
  W->>P: run terminal and usage
  W->>R: XADD run_finished
  A->>R: XREAD from cursor
  A-->>B: SSE events (id = cursor)
```

### 4.2 Cancellation (ADR-022, resolves R-05)

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as api
  participant P as PostgreSQL
  participant R as Redis
  participant W as agent-worker
  participant J as job-worker
  participant S as sandbox-manager
  B->>A: POST /agent-runs/{id}/cancel
  A->>P: set cancel_requested_at (and status=cancelled if queued)
  A->>R: PUBLISH run-control:{id} "cancel"
  R-->>W: control message
  W->>W: agent.abort(), so the AbortSignal fires
  Note over W: beforeToolCall also blocks any new call while cancel_requested_at is set (poll fallback)
  W->>P: python job: set cancel_requested_at
  W->>R: PUBLISH job-control:{job} "cancel"
  R-->>J: control message
  J->>S: POST /v1/executions/{id}/cancel
  S-->>J: killed
  J->>P: job → cancelled (no outputs committed)
  W->>P: repair turn, run → cancelled
```

**Fallback if a control message is lost.** The agent-worker polls `cancel_requested_at` every 2 s [P] while a run is active, and at every `beforeToolCall`. The job-worker polls `jobs.cancel_requested_at` at the same interval.

**Simulations (decision D-06, 2026-11-18).** Simulations an agent run submitted are asynchronous jobs in their own right. The user chooses whether a run cancel also stops them: when the run has active simulations, the browser asks before sending the cancel, and the request carries that choice (for example `cancel_simulations: true`; default `false`, so they keep running). When it is true, the api sets `cancel_requested_at` on each of that run's active simulation jobs in the same transaction as the run's, so they follow the job cancel path (`cancelJob`): a job the simulator hasn't accepted ends `cancelled` at once; otherwise the job-worker forwards the cancel on its next simulation pass (every `SIMULATION_POLL_INTERVAL_MS`, default 1 s; simulations use no `job-control` message) and records the simulator's answer (`cancel_status`). A simulator without cancellation (ADR-024) refuses with `not_cancellable`, and the answer says the simulation will continue. A `run_simulation` still submitting holds the run's row until it commits, so the cancel sees it. The answer lists each active simulation's outcome (`kept_running`, `cancel_requested`, `cancelled`, `not_cancellable`). Either way, the user can still cancel a simulation on its own later (ticket 22).

### 4.3 Python analysis (ADR-015, ADR-016)

See [security-boundaries.md §4.2](./security-boundaries.md#42-trusted-staging-and-collection-no-sandbox-network) for the staging sequence and [agent-tools.md](../api/agent-tools.md#run_python) for the contract.

From the agent's point of view, `run_python` is a single synchronous call:
1. the tool creates the `python_execution` job,
2. waits for its terminal state (DB status plus a Redis notification, with a polling fallback), and
3. returns output, log and artefact references.

### 4.4 Simulation (asynchronous; ADR-024)

1. `run_simulation` (or `submitSimulation`) validates the inputs and parameters against the simulator capabilities the job-worker last recorded (`simulator_capabilities`; the api never reaches the simulator), then creates the `simulation` job, the simulation run, its pinned inputs and the `used`/`invoked` lineage edges in one transaction, and returns the simulation ID immediately.
2. In the MVP the job-worker calls the Mock Simulator through the platform simulator interface (`apps/api/src/simulation/simulator.ts`; bearer token, `sim` network). Each pass leases active jobs and moves each one step:
   - `POST /v1/runs` (multipart: manifest and pinned input bytes, verified and re-authorised; `Idempotency-Key` = job + attempt),
   - forwards a requested cancel when `supports_cancel`,
   - polls `GET /v1/runs/{id}` and publishes `job_status_changed` on the workbench event stream,
   - fetches the results manifest and artefacts, verifies each SHA-256,
   - commits every output version, its `generated_by` edge and the terminal status in one transaction, publishes `file_version_created`, and releases the simulator-side run.
   Transient call failures (unreachable, or an `infrastructure` error the simulator marks retryable; a structured 5xx with `retryable: false` fails the job at once) back off, and the 8th in a row fails the job with `simulator_unavailable`. A run that reports a retryable `infrastructure` failure is resubmitted, up to `max_attempts` (3, including the first). A run the simulator no longer knows fails with "simulation service restarted; job lost".
3. The agent polls `get_simulation_status` and then calls `get_simulation_results`.

In production the job-worker's punderfill adapter uses the same platform simulator interface. It transfers pinned inputs and outputs via S3 and translates the vendor's submit, poll and manifest endpoints. Output commit and lineage remain the job-worker's responsibility. The adapter's interface, mapping, vendor questions and acceptance tests are in [punderfill-adapter-handoff.md](../integrations/punderfill-adapter-handoff.md).

### 4.5 Preview (ADR-017)

1. The web app calls `POST /files/{f}/versions/{v}/preview-token`.
2. It renders `<iframe sandbox="">` or `<img>` pointing at `<content-origin>/p/{token}`.
3. The content listener re-authorises the token's user against the version and serves the bytes with the headers in security-boundaries §5.2.

## 5. Failure handling summary

| Failure | Behaviour |
|---|---|
| agent-worker dies mid-run | The lease expires, and the run fails with `worker_lost` (never retried, ADR-008 / AR-6.5a). The turn is repaired on the next load. Non-terminal `python_execution` jobs started by the run are cancelled. Simulation jobs continue. |
| job-worker dies during a Python execution | The lease expires. The recovering job-worker calls `DELETE` on the Sandbox Manager execution, and the job fails with `worker_lost`. The waiting `run_python` tool returns `isError` with that code. |
| sandbox-manager restarts | It reaps every labelled container and wipes staging. In-flight jobs fail with `sandbox_lost`. |
| Python timeout | The Sandbox Manager kills the container at `job_timeout`. The job fails with `timeout`, and partial outputs are discarded. The log is committed (stdout and stderr up to the kill). |
| Simulator Service unreachable | Bounded retry with backoff (AR-6.4), then the job fails with `simulator_unavailable` |
| Redis lost | Live token streams are lost, and `cursor_expired` is served. Runs continue, and state stays in PostgreSQL (ADR-008). |
