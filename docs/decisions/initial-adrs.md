# Initial Architecture Decision Records

These ADRs record the decisions the owner approved on 2026-11-13:
- **ADR-001 to ADR-011:** decided during the review of *Architecture & Technical Specification v0.2*.
- **ADR-012 to ADR-022:** decided during the resolution of the [v0.3 architecture review](../architecture/architecture-review.md), recorded in spec v0.4.
- **ADR-023:** decided by the owner on 2026-11-14, after sign-off. It amends spec v0.4.
- **ADR-024:** decided by the owner on 2026-11-21. It amends the simulator integration in spec v0.4.
- **ADR-026:** proposed on 2026-12-23, not yet decided. ADR-025 is kept for the production sandbox runtime (Phase 6 ticket 06).

The confirmed v0.2 principles AP-01 to AP-07 are not repeated here; see the [spec](../specs/ai-research-platform-spec.md).

**Status values:** Accepted · Proposed · Superseded · Superseded in part. To change an Accepted ADR, write a new ADR that supersedes it. Accepted ADRs are never edited in place. The only change allowed to an existing ADR is to its **status line**, to point at what superseded it.

| ADR | Title | Status | Finding |
|---|---|---|---|
| 001 | Job queue and Agent Worker from Phase 2 | Accepted | F-01 |
| 002 | Sandboxed `run_code` tool in the MVP | **Superseded in part by ADR-015 and ADR-016** | F-02 |
| 003 | PostgreSQL BYTEA staging; large files go straight to S3 | Accepted | F-03, F-24, F-46 |
| 004 | Packs are isolated per workbench | Accepted | F-06 |
| 005 | A Simulator Service contract shared by the mock and real simulators | **Superseded in part by ADR-024** | F-28 |
| 006 | Three primary test seams plus simulator contract tests | Accepted | — |
| 007 | Owner, editor and viewer roles enforced on the server | Accepted | F-10 |
| 008 | Agent event transport: Redis Streams and SSE | **Superseded in part by ADR-013** (what PostgreSQL persists). The transport decision stands. | F-12 |
| 009 | Read-only sharing of files and folders | Accepted | F-20 |
| 010 | HTML reports rendered with scripts disabled | Accepted. Extended by ADR-017. | F-21 |
| 011 | The MVP is Phases 0–5 | Accepted | F-36 |
| 012 | Pi runtime packages and integration boundary | Accepted | R-01, R-08, R-09 |
| 013 | The per-turn Pi transcript is the authoritative session state | Accepted. Supersedes ADR-008 in part. | R-02 |
| 014 | Immutable agent configuration snapshots | Accepted. Extended by ADR-023. | R-19 |
| 015 | `run_python`: synchronous-await tool over an asynchronous job | Accepted. Supersedes ADR-002 in part. | R-04 |
| 016 | CPU sandbox isolation and trusted file staging | Accepted, with risk acceptance RA-01 | R-16 |
| 017 | Content-origin isolation for active content and safe downloads | Accepted. Extends ADR-010. | R-14 |
| 018 | Simulator Service OpenAPI contract and service authentication | **Superseded in part by ADR-024** | R-17, R-20 |
| 019 | Fail-fast context-window policy | Accepted | R-06 |
| 020 | Redacted cross-workbench lineage references | Accepted | R-10 |
| 021 | Platform-rendered skills | Accepted. Extended by ADR-023. | R-03 |
| 022 | Cancellation propagation and one active run per session | Accepted | R-05 |
| 023 | Library: scoped skills, tools and prompts, and Domain Bundles | Accepted. Extends ADR-014 and ADR-021. | Owner requirement, 2026-11-14 |
| 024 | Platform-owned simulator contract with a punderfill adapter | Accepted. Supersedes ADR-005 and ADR-018 in part. | Owner decision, 2026-11-21 |
| 026 | The agent continues after its simulations; recipe optimisation behind a replaceable seam | **Proposed** (draft, 2026-12-23) | Owner requirement, 2026-12-23 |

---

## ADR-001 — Job queue and Agent Worker from Phase 2

**Context.** v0.2 runs the agent on "dedicated TypeScript workers" (Phase 2) and needs background packing (Phase 3), but it schedules Redis/BullMQ for Phase 4.

**Decision.** Minimal Redis/BullMQ infrastructure and the Agent Worker are delivered in Phase 2. Storage packing and GC run as queued jobs from Phase 3. Phase 4 adds simulation job types to the same queue. The API never runs the agent loop itself.

**Consequences.** Redis becomes a Phase 2 dependency, so Compose needs it from Phase 2. The agent runs in a worker from day one, so there's no rework later. Redis is still never the system of record.

## ADR-002 — Sandboxed `run_code` tool in the MVP

> **Status: Superseded in part by ADR-015 and ADR-016 (2026-11-13).** The tool is now `run_python`, and its contract and sandbox design are defined there. The intent (sandboxed Python analysis, pinned inputs, outputs with lineage, no secrets, no database or S3 access) stands.

**Context.** The Sandbox Manager is specified to run untrusted code, but none of the initial tools runs code.

**Decision.** Add an eighth tool, `run_code`, in Phase 5. It runs agent-supplied code (Python in the MVP) as a job, in a per-execution isolated container with CPU, memory, disk and time limits. Network is denied by default. The sandbox gets no secrets and no access to the database or S3. Inputs are pinned file versions, and outputs and logs are committed through the storage adapter with lineage.

**Consequences.** The Sandbox Manager needs access to a container runtime, and which isolation technology to use still needs IT approval (F-08). New acceptance criterion AC-13. Phase 5 grows in scope.

## ADR-003 — PostgreSQL BYTEA staging; large files go straight to S3

**Context.** Company S3 rejects objects under about 256 KB, and v0.2 left the staging technology undecided.

**Decision.**
- **Small-file writes.** The staged bytes (PostgreSQL BYTEA) and the immutable file version metadata are committed in a single transaction. A background job packs eligible versions into S3 objects that meet the minimum size. Staged bytes are deleted only after the upload is verified and the metadata has moved to its new state.
- **Large files.** Files at or above the threshold skip staging. They're uploaded and verified as standalone objects before their metadata is committed.
- **Safeguards.** Staging capacity limits are enforced, backlog size and age are monitored, and a retention SLA with a policy-approved fallback covers files that can't be packed.
- **Replaceability.** The storage adapter can be swapped out.

**Consequences.** PostgreSQL holds data that isn't in S3 yet, so PostgreSQL backup and point-in-time recovery become critical. The staging technology still needs production approval. The fallback for unpackable files is still undecided externally (F-05).

## ADR-004 — Packs are isolated per workbench

**Context.** Mixing workbenches in one pack would reach the size minimum sooner, but it blends different tenants' content inside a single physical object.

**Decision.**
- **No mixing.** S3 packs are isolated by workbench and security boundary, and content from different workbenches is never mixed in one pack.
- **Packing.** The pack planner works on one workbench at a time.
- **Recording and enforcement.** Each pack records its owning workbench, and a composite foreign key on pack entries enforces that every entry belongs to it.
- **Sharing.** Access is granted through authorised logical file access, never by physically repacking or copying content.
- **Cross-workbench copies.** A copy into another workbench writes the bytes again into the destination workbench's storage.

**Consequences.** Low-volume workbenches reach the pack threshold more slowly or never, so the retention-SLA fallback (ADR-003) becomes a routine path (F-51). "Security boundary" needs a definition; until there is one, it means the workbench (F-50). Per-workbench purge and residency become straightforward later.

## ADR-005 — A Simulator Service contract shared by the mock and real simulators

> **Status: Superseded in part by ADR-024 (2026-11-21).** The contract remains platform-owned and the mock implements it. Production may connect through an adapter with its own upstream protocol and verification.

**Context.** The real Underfill Simulator is Python, JAX and CUDA, with a Simulator Service (API) and a separate GPU Simulator Worker. The platform is TypeScript and built on Pi.

**Decision.**
- **One contract.** The platform owns a versioned Simulator Service API contract covering request, status, cancellation, error and result schemas, plus the simulator version. It talks only to the Service.
- **The mock.** The MVP uses a deterministic Mock Simulator that implements the same contract.
- **No shared code or credentials.** The platform and the simulator share no code or data stores. The simulator holds no platform credentials, and the adapter pushes inputs and pulls outputs.
- **Testing.** Contract tests run against the mock in CI and against the real simulator when GPU infrastructure is available. GPU and numerical validation tests run separately.

**Consequences.** The real simulator can replace the mock without platform changes, as long as it passes the contract suite (AC-14).

## ADR-006 — Three primary test seams plus simulator contract tests

**Decision.** There are three primary seams:
1. HTTP API integration tests against the Compose stack, with a deterministic scripted LLM provider and the Mock Simulator.
2. Tests at the storage service interface, with fault injection.
3. Playwright E2E tests.

Simulator contract tests sit alongside these. Unit tests cover only pure logic inside a module. No other test infrastructure is introduced.

**Consequences.** Pi must accept a custom model provider, and Phase 0 has to verify that (F-25).

## ADR-007 — Owner, editor and viewer roles enforced on the server

**Context.** v0.2 names `workbench_members.role` but doesn't define any roles.

**Decision.** The MVP has three workbench roles: owner, editor and viewer, with the capability matrix in spec PR-1.4. Every permission is enforced on the server by one central authorisation module, which the API, the agent tools, search, previews, download redemption and the workers all call. An agent tool runs with the permissions of the user who started the run, further limited by the workbench's enabled tools.

**Consequences.** A viewer can read but can't run the agent, write, or submit jobs. A workbench must always have at least one owner (PR-1.5, still proposed). The platform-level Platform Admin role (F-11) is a separate role and is not covered by this ADR. Full role enforcement arrives in Phase 5. Phase 2 enforces membership only (F-09).

## ADR-008 — Agent event transport: Redis Streams and SSE

> **Status: Superseded in part by ADR-013 (2026-11-13).** The transport (Redis Streams to the API, SSE to the browser, cursor replay, disconnect never cancels, no token persistence) stands. What PostgreSQL persists for a session changes: "completed messages" becomes the complete per-turn Pi transcript (ADR-013).

**Context.** Agent runs execute in workers, but browsers connect to the API. Chats must be able to resume after a disconnect without writing every token to the database.

**Decision.**
- **Transport.** The worker appends run events, token deltas included, to a per-run **Redis Stream**. The API reads the stream and serves **SSE** to browsers.
- **Cursors and replay.** Each SSE event ID is an event cursor, and a reconnect replays from `Last-Event-ID`.
- **What PostgreSQL stores.** PostgreSQL is authoritative for run state, completed messages and significant tool events (tool execution rows, file versions created, simulation and sandbox links). Token deltas are **not** persisted in PostgreSQL by default.
- **Disconnects.** A browser disconnect never cancels a run.
- **Explorer events.** The per-workbench explorer event stream uses the same mechanism.

**Consequences (with proposed details, F-53).**
- The stream is kept for the life of the run plus a grace period.
- An expired cursor gets `cursor_expired`, and the client rebuilds its view from persisted state.
- Delivery is at-least-once with stable IDs, and the client drops duplicates.
- If Redis data is lost, the in-flight token stream is lost but the final state is not.
- Agent-run jobs aren't retried automatically, because re-running would repeat side effects (F-54).

## ADR-009 — Read-only sharing of files and folders

**Decision.**
- **Scope.** MVP sharing is read-only and limited to files and folders. Folder grants cover current and future descendants.
- **Revocation.** Revoking a grant takes effect at the next access check.
- **No cross-workbench writes.** There are no cross-workbench write permissions.
- **No physical changes.** Granting and revoking never change physical storage (ADR-004).

**Consequences.** Authorisation decisions can't be cached across requests. Download links re-authorise when redeemed. Jobs re-check access to shared inputs when they start running (F-55). The details the approval didn't restate are still proposed (F-56): which grantee types exist, who may grant, and what happens to derived copies after revocation.

## ADR-010 — HTML reports rendered with scripts disabled

**Decision.** JavaScript execution in HTML reports is disabled by default. HTML renders in a sandboxed iframe without same-origin privileges, with neither `allow-scripts` nor `allow-same-origin`. Allowing active scripts needs a separate security review and a superseding ADR.

**Consequences.** Interactive reports (for example Plotly or Bokeh exports) show only their static content (F-57). Proposed defence in depth: a separate content origin, and a CSP that blocks scripts and external loads.

## ADR-011 — The MVP is Phases 0–5

**Decision.** The MVP covers Phases 0–5 and is accepted when AC-01 to AC-14 pass on Docker Compose (AC-14 counts the mock run only). The Phase 6 Kubernetes enterprise deployment comes after the MVP.

**Consequences.** Production-only approvals (the staging technology, the hardened sandbox runtime, SSO, PostgreSQL backup) don't block the MVP, but they must be closed before Phase 6 is accepted. The MVP must still meet AP-06 portability.

---

# ADRs from the v0.3 architecture-review resolution (spec v0.4)

## ADR-012 — Pi runtime packages and integration boundary

**Context.**
- AP-02 says "Pi Agent SDK" but doesn't name a package (R-01).
- Verified on 2026-11-13:
  - Pi is published as `@earendil-works/*` 1.5.2, MIT licensed. The `@mariozechner/*` names are deprecated.
  - `pi-coding-agent` defaults to the local filesystem, home-directory configuration, JSONL sessions and built-in `read/bash/edit/write` tools.
  - `pi-agent-core` is a bare loop with caller-supplied tools, a required `streamFn`, a `beforeToolCall` hook, abort with `AbortSignal`, and lifecycle events.

**Decision.**
- **Runtime packages.** The runtime is `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`, plus the transitive `pi-schema`, all **pinned exactly at 1.5.2**.
- **Excluded packages.** `pi-coding-agent` and `pi-durable` are not dependencies.
- **One importer.** Only the `agent-runtime` module may import Pi, enforced by lint.
- **Platform ownership.** The platform owns tool registration, permissions, session persistence, skills and configuration.
- **Explicit defaults:**
  - one `Agent` per run;
  - never call `setDefaultStreamFn`;
  - `toolExecution: "sequential"`;
  - provider credentials resolved through `getApiKey`;
  - `identity` set from the required `AGENT_PROVIDER_ATTRIBUTION` configuration, with no implicit default. The enterprise policy is open decision D-01.

**Consequences.**
- Pi upgrades are deliberate and re-run the agent integration suite.
- Runtime assumptions S-1a to S-1d ([pi-integration.md §9](../architecture/pi-integration.md#9-assumptions-and-phase-0--phase-2-spikes)) are verified in Phase 2 before the agent-worker is accepted.

## ADR-013 — The per-turn Pi transcript is the authoritative session state

**Context.**
- pi-agent-core restores a conversation only through `AgentMessage[]` (`initialState.messages` or `agent.state.messages`, verified).
- `pi-coding-agent`'s `SessionManager` is file-only, with no storage interface.
- ADR-008's "completed messages" model is lossy and leaves dangling tool calls after a crash (R-02).

**Decision.**
- **What's stored.** Every `AgentMessage` is stored in PostgreSQL as an append-only, sequenced transcript entry: user, assistant, tool result and platform interruption entries.
- **Provisional entries.** Assistant messages are written as `provisional` at `message_end`.
- **Committing a turn.** At `turn_end` (which carries `toolResults`, verified), the tool results are appended and the turn is marked `committed`, in one transaction.
- **Repairing interrupted turns.** Before reuse, interrupted turns are **repaired** idempotently:
  - a synthetic error tool result is added for each unmatched tool call, derived from `tool_executions`, and
  - a `platform_interruption` entry is added.

  Nothing is deleted or rewritten.
- **Read model.** The v0.2 `messages` table becomes a read-model view.

**Consequences.**
- Resume is lossless, including tool calls, tool results and interrupted turns.
- The transcript stays valid for providers.
- Runs are still never auto-retried (AR-6.5a).
- Assumption S-1b (JSONB round-trip) must pass in Phase 2.

## ADR-014 — Immutable agent configuration snapshots

> **Status: Extended by ADR-023 (2026-11-14).** The snapshot gains `prompts` and `bundles` (schema 2). The decision below stands.

**Context.** Model, tool and skill configuration in three independently mutated tables can't be captured atomically (R-19).

**Decision.**
- One immutable `agent_config_versions` row per change, holding a JSON snapshot:
  - model and provider reference (catalogue entry and revision),
  - enabled tools with versions,
  - enabled skills with versions and content hashes,
  - agent parameters and limits.
- `workbenches.current_agent_config_version_id` points at the current snapshot.
- Every agent run references the exact snapshot (NOT NULL).
- Updates use `If-Match` optimistic concurrency.
- This **replaces** the v0.2 tables `agent_configs`, `tool_configs` and `skill_configs` (owner decision B, 2026-11-13).

**Consequences.**
- The question "how was this answer produced?" is answerable from a single row.
- If something in the catalogue is withdrawn, new runs fail with `config_invalid` until an owner saves a valid snapshot.

## ADR-015 — `run_python`: synchronous-await tool over an asynchronous job

> Supersedes ADR-002 in part.

**Context.**
- General-purpose Python analysis is a core MVP capability (owner decision C).
- ADR-002 defined a tool that ran "as a Job" but had no way for the agent to observe the job (R-04).

**Decision.**
- **The tool.** `run_python` is synchronous from the agent's point of view: it creates a `python_execution` job, waits for it to finish, and returns output, log and artefact references.
- **Timeouts:**
  - the job timeout (default 120 s, max 600 s) is enforced by the Sandbox Manager;
  - tool timeout = queue-wait budget + job timeout + collection margin, which is always strictly greater than the job timeout.
- **Cancellation.** The run's `AbortSignal` sets the job's cancel request, which propagates to the Sandbox Manager. No outputs are committed from a cancelled execution.
- **Code record.** The code is recorded on the internal `sandbox_executions` record as `code_text` and `code_sha256`, not as a workbench file (owner decision, 2026-11-13).
- **No async tool in the MVP.** There's no asynchronous Python tool interface in the MVP. The job and execution records keep `submit/status/result` tools possible later without changing the model.
- Contract: [agent-tools.md#run_python](../api/agent-tools.md#run_python).

**Consequences.**
- The agent run stays open while code executes, bounded by `tool_timeout`.
- New acceptance criteria AC-15 and AC-16. The MVP acceptance set grows to AC-18; ADR-011's phase scope is unchanged.

## ADR-016 — CPU sandbox isolation and trusted file staging

> Supersedes ADR-002 in part. Accepted with **RA-01**.

**Context.**
- Isolation requirements from owner decision D.
- R-16: a container-runtime socket in the same process as DB and S3 credentials.

**Decision.**
- **Separate Sandbox Manager.** A dedicated `sandbox-manager` container, **separate from the agent-worker and job-worker even in Compose**, is the only holder of the container runtime socket. It holds **no** DB, S3, Redis, LLM or application credentials.
- **Sandbox containers:**
  - CPU pool only;
  - no network at all (no ingress or egress, no allowlist mechanism);
  - ephemeral, non-root, all capabilities dropped, read-only root filesystem;
  - CPU, memory, disk, process and time limits;
  - no runtime socket, no secrets.
- **Trusted staging and collection:**
  - The job-worker authorises and reads the pinned inputs, then sends a bundle to the Sandbox Manager over an internal network the sandbox isn't attached to.
  - The Sandbox Manager mounts the inputs read-only and the outputs with a quota into the sandbox.
  - After the sandbox exits, the Sandbox Manager validates the outputs structurally. The job-worker validates their content and commits them with lineage in one transaction.
  - The sandbox is then destroyed.
- Details: [security-boundaries.md §4](../architecture/security-boundaries.md#4-cpu-sandbox-boundary-adr-016).

**Consequences.**
- The runtime socket is still host-root-equivalent. That's accepted **only** for the MVP development environment under **RA-01**: conditional, time-bounded, with risk owner, controls C1–C8 and closure criteria in [security-boundaries.md §8](../architecture/security-boundaries.md#8-risk-acceptance-register).
- **The production sandbox runtime is not approved.** The Kubernetes staging mechanism is a Phase 6 ADR, and IT approval plus a re-run of the security acceptance tests are Phase 6 gates.
- The Compose mount and quota mechanism is confirmed by spike S-3 in Phase 5.

## ADR-017 — Content-origin isolation for active content and safe downloads

> Extends ADR-010.

**Context.** R-14: the API origin could serve uploaded HTML or SVG renderably with the viewer's credentials, bypassing the iframe sandbox.

**Decision.**
- **Mandatory, not defence in depth.**
- **API origin.** Serves file bytes only as attachments, with `nosniff` and `CSP: sandbox; default-src 'none'`. Active types are served as `application/octet-stream`.
- **Content origin.** HTML, SVG, PNG and JPEG previews come only from a separate **content origin**. It's a second listener of the api deployable, using cookie-less, short-lived preview tokens re-authorised on every fetch, with a CSP sandbox and no scripts.
- **Production domain.** The content origin is a separate registrable domain [P].
- **Rendering.**
  - HTML and SVG render only in `<iframe sandbox="">`.
  - Markdown renders with raw HTML disabled.
  - PDF renders with scripting disabled.
- **Image preview.** PNG and JPEG preview are added to the Result Viewer. SVG is previewed only through the content origin (owner decision, 2026-11-13).

**Consequences.**
- The Result Viewer format table gains PNG, JPEG and SVG, all preview-only.
- AC-05 gains direct-navigation and SVG tests.

## ADR-018 — Simulator Service OpenAPI contract and service authentication

> **Status: Superseded in part by ADR-024 (2026-11-21).** Extends ADR-005. OpenAPI and token authentication continue to apply to the Mock Simulator. Upstream authentication and production verification follow ADR-024.

**Context.**
- R-20: TypeScript types can't be the source of truth for Python implementations.
- R-17: the simulator had no service-to-service authentication.

**Decision.**
- **One contract.** [`docs/api/simulator-service.openapi.yaml`](../api/simulator-service.openapi.yaml) is the single source of truth. Platform TypeScript client types are generated from it, and the Python implementations validate against it.
- **Authentication.** Every operation except health requires the job-worker's bearer token, or mTLS if IT approves it.
- **Network.** The Simulator Service is reachable only from the job-worker. The GPU Simulator Worker is reachable only from the Simulator Service.
- **Asynchronous tools.** Simulation tools remain asynchronous.
- **Workload separation.** Simulation workloads never run in the CPU sandbox.

**Consequences.**
- AC-14 validates every response of both implementations against the schemas, including authentication rejection.

## ADR-019 — Fail-fast context-window policy

**Decision.**
- **No truncation or compaction** in the MVP.
- **Admission check.** The API rejects a new message with `context_exceeded` when the session's last input tokens, plus an estimate of the new message, plus the model's max output tokens, would exceed the model's context window.
- **Runtime detection.** At run time, provider overflow errors are detected with pi-ai's `isContextOverflow`. The run fails with `failure_code = context_exceeded` after the turn is repaired.

**Consequences.**
- Users start a new session when the context is full.
- Spike S-1c verifies overflow detection for each approved provider.

## ADR-020 — Redacted cross-workbench lineage references

**Context.** R-10: the not-found rule and lineage that crosses a workbench boundary conflict.

**Decision.**
- **Redacted references.** Lineage nodes the caller can't read are returned as `{ node: "redacted", entity_type, key: "rdx_…" }`.
  - The key is an HMAC of (viewer workbench, entity type, entity ID): stable per viewer workbench and not reversible.
  - No ID, name, path, content, checksum, timestamp or owner is exposed.
  - Redacted nodes are never expanded.
- **Never omitted or 404.** Redacted nodes are never omitted and never cause a 404 of the graph.
- **Unchanged rule.** Content requests for inaccessible IDs still return `not_found`.

**Consequences.**
- AC-10 holds for authorised data, and cross-workbench lineage reveals only that a dependency exists.

## ADR-021 — Platform-rendered skills

> **Status: Extended by ADR-023 (2026-11-14).** Skills may also be authored in workbench scope. The decision below stands.

**Context.** R-03: Pi's skill mechanism relies on the model reading `SKILL.md` through the built-in `read` tool, which is excluded.

**Decision.**
- **Registration.** Skills are registered from version-controlled bundles: `SKILL.md` plus text resources. They're immutable, with `content_sha256`.
- **Rendering.** Each enabled skill version in the run's snapshot is rendered **in full** into the system prompt.
- **Required tools.** Agent Skills `allowed-tools` frontmatter is the required-tools list (PR-2.4).
- **Size caps.** D-07 confirmed 32 KiB per skill and 96 KiB total on 2026-11-14. D-09 extends the total to the complete rendered system text and makes its 96 KiB default a platform setting (ADR-023); the per-skill cap remains 32 KiB. Enforced when a snapshot is saved.
- **Out of scope.** Binary resources and on-demand resource loading.

**Consequences.**
- Skills count against the context window.
- Large skill libraries need a future `read_skill` tool and a superseding ADR.

## ADR-022 — Cancellation propagation and one active run per session

**Context.** R-05: the API process doesn't hold the `Agent`, and concurrent sends could start two runs.

**Decision.**
- **One active run.** A partial unique index on `agent_runs(session_id)` for status in (`queued`, `running`) allows at most one active run per session. A second send returns `run_active`.
- **Cancel request.** Cancel sets `agent_runs.cancel_requested_at` (authoritative) and publishes `run-control:{id}`.
- **Worker response.** The worker calls `agent.abort()`. `beforeToolCall` blocks new calls once cancellation is requested, and the worker also polls the flag every 2 s [P].
- **Python jobs.** `run_python` jobs receive the cancel through `jobs.cancel_requested_at` and `job-control:{id}`.
- **Simulations.** Simulations the run submitted are **not** cancelled [P] (decision D-06).
- **D-06 note (decided 2026-11-18, [ticket 20](../../.scratch/mvp/issues/20-decision-d06-simulation-cancel.md); implemented in [ticket 22](../../.scratch/mvp/issues/22-simulation-end-to-end.md)).** The user chooses: when the run has active simulations, the browser asks whether to stop them too (default: keep them running), and `cancelAgentRun` carries `cancel_simulations`. When true, each active simulation job of the run is cancelled through the job cancel path in the run cancel's transaction, subject to the simulator's cancel capability (ADR-024). Simulations kept running can still be cancelled on their own (component-architecture §4.2).

**Consequences.**
- Cancellation doesn't depend on Redis pub/sub delivery.
- AC-16 verifies the whole chain.

## ADR-023 — Library: scoped skills, tools and prompts, and Domain Bundles

> **Status: Accepted (2026-11-14).** Extends ADR-014 (snapshot schema 2) and ADR-021 (who may author skills). Amends spec v0.4 after sign-off: PR-2, AR-4.2, AR-4.4, AR-5.2 and the Out of Scope list. Owner decision, 2026-11-14: all of it is in the MVP, except external connectors.

**Context.** Spec v0.4 has an admin-maintained catalogue of models, tools and skills. It has no prompt library, no way to group items by domain, and it puts skill authoring and self-service tool registration out of scope. The owner requires:
- one place that holds skills, tools and prompts;
- ready-made domain groupings (for example underfill) that a workbench can select and then customise;
- users creating their own skills, prompts and tools.

Letting users register arbitrary tool handlers would break security invariant I-1 (the tool surface is the agent's security boundary).

**Decision.**

- **Library.** The catalogue becomes the **Library**. It holds four kinds of versioned, immutable **Library Items**: skills, tools, prompts and Domain Bundles. Models stay in the admin-only model catalogue.
- **Two scopes.**
  - **Platform scope:** registered by a Platform Admin and visible to every workbench.
  - **Workbench scope:** created by an owner or editor of one workbench, visible to that workbench's members only. A workbench-scope item can never be referenced by another workbench's snapshot or bundle (`config_invalid`). Promoting an item to platform scope means an admin registers it again.
- **Tool kinds.** A tool definition has a `kind`:

  | Kind | Defined by | What it is | Who may create it |
  |---|---|---|---|
  | `builtin` | Platform code | The 8 tools of spec v0.4 | Nobody at runtime (seeded on deploy) |
  | `preset` | Data | One `builtin` tool plus fixed arguments and a narrowed input schema | Admin (platform), owner or editor (workbench) |
  | `script` | Data | Python code plus an input schema, executed as a `python_execution` job in the CPU sandbox | Admin (platform), owner or editor (workbench) |

  - A `preset` can't be based on a `preset` or a `script`. No chains.
  - A `script` tool runs through exactly the same path as `run_python`: same authorisation, limits, concurrency caps, output validation, commit and lineage. Its code is never loaded into a platform process (I-4).
  - **Invariant I-1 is restated, not relaxed:** the set of tool **handlers** in platform code is closed (the 8 `builtin` handlers, one `preset` dispatcher and one `script` dispatcher). `preset` and `script` definitions are data. The regression test asserts the handler allowlist and that every tool in a snapshot resolves to one of them.
- **Prompts.** A prompt has a `kind`:
  - `system`: rendered by the platform into the system prompt, after the enabled skills and before `workbench_prompt`.
  - `message`: a reusable message template with named `{{variables}}`. The UI inserts it into the chat input; the transcript records the text that was sent. It has no runtime effect.
- **Domain Bundle.** A versioned, immutable manifest that references specific versions of skills, tools and prompts, and may carry default agent parameters and limits. It never includes a model. A platform-scope bundle may reference only platform-scope items.
  - A Domain Bundle isn't the "bundle" of ADR-021, which is the `SKILL.md` archive a skill is registered from.
- **Applying a bundle is a copy, not a link.** Applying merges the bundle's item references into a new draft of the workbench's Agent Configuration Snapshot, which the owner may edit and then saves with `If-Match` as usual. The snapshot records `bundles: [{ bundle_id, version, customised }]`. `customised` is computed by the server: true when the snapshot no longer contains every manifest item at the manifest's version.
- **Bundle updates never change a workbench silently.** A newer bundle version shows as "update available". Nothing changes until an owner applies it and saves a new snapshot.
- **Customising.** After applying, the owner may add, remove or re-version items and change parameters. To change an item's content, a user **forks** it into workbench scope: a new item at version 1 with `forked_from` recorded. `builtin` tools can't be forked; they can only be the base of a `preset`.
- **Snapshot schema 2.** `agent-config-snapshot/2` adds `prompts` and `bundles`, and `tools` may reference `preset` and `script` tools. Validation (PR-2.4) extends to: every reference is visible to the workbench and approved; tool `name`s are unique in the snapshot and don't shadow a `builtin` name; a `preset`'s base tool version is approved; caps hold.
- **Authoring roles.** Owners and editors create and version workbench-scope items. Only owners save snapshots, so only an owner can put an item in front of the agent.
- **Library caps (D-09, confirmed 2026-11-14).** Defaults: **8 KiB UTF-8 per prompt**, **96 KiB for complete rendered system text**, **32 enabled tools per snapshot**, and **100 workbench-scope item identities**. The total includes platform base text, skills and text resources, enabled system prompts, workbench instructions and rendering wrappers. Message templates count toward context when expanded and sent, not as fixed system text. D-07's 32 KiB per-skill cap stands.
  - All four numeric defaults are platform-admin settings shared by API and worker. They may be raised later subject to model-context checks. Lowering requires a compatibility policy; changing settings never rewrites immutable snapshots. UTF-8 measurement, inclusion of system text, and no truncation are fixed rules.
  - Count distinct identities across all four Library kinds, including withdrawn items. New versions do not consume another slot; forks do. Platform references and applying a bundle's references are not local copies. Workspace files, results and run manifests are not Library Items. Builtin/preset/script definitions exposed to the model each count as a tool; dispatchers do not add exposed tools.
  - Reject oversized prompt versions or new/forked items over quota, preserving user edits and existing versions. Reject over-cap snapshot saves with `config_invalid` and itemized usage; never silently remove required tools. New versions of existing identities and historical reads remain available at the item-count limit.
  - **Model headroom.** At snapshot save and first send/configuration change, count the complete system text plus exposed tool descriptions/schemas. Fixed input tokens plus the selected model's configured output reserve must be **at most 50% of its context window**, leaving at least half for conversation, evidence and tool results. Use model token counting where available; otherwise use UTF-8 bytes as a conservative token estimate and acknowledge possible over-rejection. This is not a cross-provider exact-token guarantee. Byte/count caps alone do not guarantee context fit.
  - Continue ADR-019 admission/runtime fail-fast checks for the expanded message and conversation: `context_exceeded`, no truncation, compaction or automatic model fallback. Future implementation belongs to ticket 30 and later Library/tool tickets; approval does not mean enforcement is already implemented. Rationale and remaining validation: [D-09 decision](d-09-library-caps-proposal.md).
- **Built-in domain content is data.** The `underfill` bundle and its items live in a version-controlled directory and are seeded on deploy, like `tool_definitions`. Platform modules still contain no domain-specific code (v0.2 dev rule 5).

**Out of scope.**
- External connector tools (HTTP or MCP). They need network egress, credentials and admin approval, and get their own ADR after the MVP.
- Sharing workbench-scope items between workbenches. Per-user (personal) scope.
- An approval workflow for promoting workbench items to platform scope.

**Consequences.**
- User-authored skill and prompt text reaches the system prompt. This stays inside one workbench and needs an owner's snapshot save, so it doesn't cross a tenant boundary. Platform-scope text is still admin-approved.
- Tool definitions count against the context window. D-09 is confirmed above; system prompts count toward the total and model headroom is checked independently.
- The spec's "exactly 8 tools" (AR-4.2) now means exactly 8 `builtin` tools.
- Script tools depend on the CPU sandbox, so they're delivered in Phase 5. Presets over simulation tools are delivered in Phase 4. Skills, prompts, bundles and the Library UI are delivered in Phase 2.
- A workbench owner can disable `run_python` (no model-written code) and still enable a reviewed `script` tool, where the model controls only the arguments.
- New acceptance criteria AC-19 (Library and Domain Bundles) and AC-20 (custom tools). The MVP exit becomes AC-01 to AC-20.

## ADR-024 — Platform-owned simulator contract with a punderfill adapter

> **Status: Accepted (2026-11-21).** Supersedes ADR-005 and ADR-018 in part. Amends spec v0.4 AR-12 and the Phase 6 verification for AC-14. Product Owner decision recorded in [ticket 21](../../.scratch/mvp/issues/21-mock-simulator-contract.md).

**Context.** The company will operate the vendor's punderfill service. Its frontend accepts jobs over HTTP and moves simulation inputs and outputs through S3. It uses a Kubernetes NetworkPolicy for access control. Its frontend keeps job state in memory, and cancellation, submit deduplication and version metadata still need confirmation.

**Decision.**

- **Platform contract.** Keep [Simulator Service OpenAPI](../api/simulator-service.openapi.yaml) as the platform-owned contract and source of the generated TypeScript HTTP client. The deterministic Mock Simulator implements it for the MVP. Simulation jobs stay asynchronous, outside the CPU sandbox.
- **Production adapter.** The job-worker integrates punderfill behind the platform's simulator interface. It uploads pinned input versions to the vendor's S3 input location, submits the job, polls status, retrieves its results manifest, then downloads and verifies the outputs. It computes SHA-256 while downloading for the platform's artefact metadata. It supplies the parameter schema from configuration. A known job lost after a punderfill frontend restart is reported as failed with the message “simulation service restarted; job lost”.
- **Cancellation capability.** The interface declares whether a backend supports cancellation. Under D-06, if the user chooses to stop simulations and the backend can't cancel, the platform says the simulation will continue. Treat punderfill cancellation as unsupported until the vendor confirms it.
- **Transport and access control.** The mock requires a job-worker bearer token for every operation except health and is reachable only over the internal `sim` network. Authentication on a vendor hop depends on that service's capabilities. For punderfill, use ClusterIP and a Kubernetes NetworkPolicy that allows the job-worker as the only platform caller, with no public ingress. The vendor receives no platform credentials or direct access to platform data stores.
- **Verification.** Run the OpenAPI contract suite against the Mock Simulator in CI, including token rejection. For Phase 6, verify the adapter against recorded punderfill responses in the company environment, using company-approved tools for responses and S3 paths. Keep GPU and numerical validation separate.

**Consequences.** Tickets 21, 22 and 34 proceed against the mock and platform contract. The production adapter and its verification come later. The adapter handoff will track vendor questions about submit deduplication, status mapping, checksums, version metadata and S3 access. It is [punderfill-adapter-handoff.md](../integrations/punderfill-adapter-handoff.md).

## ADR-026 — The agent continues after its simulations; recipe optimisation behind a replaceable seam

> **Status: Proposed (draft, 2026-12-23).** Not decided. Requirement from the Product Owner on 2026-12-23. Tickets [13](../../.scratch/phase-6/issues/13-continue-after-simulations.md) (continuation) and [14](../../.scratch/phase-6/issues/14-recipe-optimization-loop.md) (optimisation). Extends ADR-022 and ADR-024.

**Context.** The target workflow is iterative: from a layout, propose recipes, simulate them, analyse the results, propose better recipes, until a goal is met. The platform supports one round of this through chat, but two things stop the loop. First, `run_simulation` returns at once and the agent can only poll inside its turn; a real simulation outlives the turn, so a person must restart the agent after every round. Second, the algorithm that picks the next recipes is not a concept on the platform: today it is whatever the model does with the skill text. The Product Owner wants that algorithm replaceable. It will come from inside the company, is company IP, proposes a batch of `.csv` recipes per round and runs on the company's Kubernetes with GPU.

**Decision (proposed).**

- **Continuation after simulations.** When an agent run ended `succeeded` while simulations it submitted were still active, and all of them have since reached a terminal state, the platform starts one follow-up run in the same chat, as the same user, authorised again at that moment. A platform-authored message (marked so the UI shows it as a notice, never as the user's words) tells the agent what finished and where the results are. A sweep in the job-worker creates it, so a lost event or a crash is recovered at the next pass; the database allows at most one continuation per run. Runs that failed or were cancelled get none. A busy chat delays it. A chain cap (default 5 automatic runs since the user's last message), the ADR-019 context checks and an environment kill switch bound the cost. The model is never called by the job-worker.
- **The optimisation algorithm is a seam, shaped by what the company provides.** If it is knowledge (rules and engineering judgement), it is a skill in a Domain Bundle and the loop is the continuation above. If it is a program, it is an **optimizer service** behind a platform-owned contract, exactly as the Simulator is (ADR-024): a deterministic Mock Optimizer for development and CI, the company's algorithm connected by an adapter inside the company, reachable only from the job-worker, holding no platform credentials. Either way:
  - the platform scores candidates with an analysis script tool, so changing the algorithm doesn't change how recipes are judged;
  - the history lives in Workbench files and an optimisation record, never only in the chat transcript (ADR-019 would end a long loop);
  - each round is a batch: N recipe CSVs become N file versions and N simulations, and the next round starts when the batch is done;
  - an engineer approves the chosen recipe before it counts as approved (ticket 35).
- **Confidentiality.** The algorithm's code and parameter ranges, and real recipes, never enter this repository or an outside service. Real recipes reaching the model need the company's approval of the model gateway for that data (ticket 39, gate G7) and end RA-01's synthetic-only scope (gate G1).

**Consequences.**
- Ticket 13 can be built now, outside the company, against the Mock Simulator. It changes the platform contract (run trigger, platform-authored entries, new workbench events) and the web chat (a run it didn't start).
- Ticket 14 waits on the company's answer to "rules or program". The service shape can be built against a mock before the move; the adapter is built inside the company, like ticket 07.
- Automatic runs spend model tokens without a person present. The chain cap is the bound; a per-run tool-call limit does not exist yet and should come with it.
