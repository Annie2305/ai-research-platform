# Implementation Plan

| | |
|---|---|
| **Spec** | [v0.4](./specs/ai-research-platform-spec.md). The phase table there is authoritative. This document breaks it down into work. |
| **Status** | Phase 0 deliverable, accepted with spec v0.4 (signed off 2026-11-13). Phase exits are recorded below as they happen. |
| **Date** | 2026-11-13 |

**Rules** [C]: implement one phase at a time; write unit and integration tests every phase; don't start a phase until the previous exit criterion passes; get approval before architecture changes.

## Phase 0 — Architecture validation

| Item | Status (2026-11-13) |
|---|---|
| Pi SDK inspected, licence (MIT) and package pin (1.5.2) verified | Done ([pi-integration.md](./architecture/pi-integration.md)) |
| Component boundaries | Done ([component-architecture.md](./architecture/component-architecture.md)) |
| Database schema | Done ([data-model.md](./architecture/data-model.md)) |
| API contracts | Done ([platform-api.openapi.yaml](./api/platform-api.openapi.yaml), [agent-tools.md](./api/agent-tools.md), [simulator-service.openapi.yaml](./api/simulator-service.openapi.yaml)) |
| Security and storage assumptions, risk register | Done ([security-boundaries.md](./architecture/security-boundaries.md), RA-01) |
| ADRs | Done (ADR-001 to ADR-022). ADR-023 added on 2026-11-14, after sign-off. |
| Review resolution | Done ([review-resolution.md](./architecture/review-resolution.md)) |
| **Owner sign-off of spec v0.4** | **Done** (2026-11-13) |
| **Decisions D-01 to D-08 recorded or deferred with an owner** | **Done.** D-02 decided. D-01 and D-08 deferred to Phase 6, D-03 to D-05 to Phase 5, D-06 to Phase 4, D-07 to Phase 2. The Product Owner owns all of them. |
| CI container-runtime availability (R-22) | **Deferred**, owned by the Product Owner. Must be settled **before Phase 5 starts.** |

**Phase 0 exit: met on 2026-11-13.** Phase 1 may start.

## Phase 1 — Frontend foundation

Depends on: Phase 0 sign-off. Doesn't depend on any spike.

1. Generate the TypeScript client and mock server from `platform-api.openapi.yaml`.
2. Build the shell: three resizable panels and the workbench switcher.
3. Explorer: tree, upload, rename, move, copy and delete against the mocks.
4. Result Viewer: tabs. CSV, MD (raw HTML disabled), TXT and PDF (scripting off) rendered in the app. HTML, SVG, PNG and JPEG rendered from a **mock content origin** on a different port, using `<iframe sandbox="">` and `<img>`.
5. Mock chat that renders transcript entries and SSE `RunEvent`s.
6. Playwright: primary workflows, plus AC-05's hostile fixtures against the mock content origin.

| Item | Status (2026-11-14) | Evidence |
|---|---|---|
| 1. Generated client and mock server | Done | Slice 1 (`77fd758`). Mock API extended per ticket; responses typed by `@arp/shared-types`. |
| 2. Shell: three resizable panels, workbench switcher | Done | Slice 2 (`9328ae7`). The left column also holds Chat threads under the File Explorer (Product Owner decision, ticket 05). |
| 3. Explorer: tree, upload, create, rename, move, copy, delete, history, restore, shared section | Done | Tickets 01 (`32ae5f2`) and 02 (`37dce6e`) |
| 4. Result Viewer: tabs, CSV/MD/TXT editing, PDF with scripting off, isolated HTML/SVG/PNG/JPEG previews | Done | Tickets 03 (`e373380`) and 04 (`e4879c9`) |
| 5. Mock chat: transcript entries, SSE `RunEvent`s, cancel, resume, `run_active`, `context_exceeded` | Done | Ticket 05 (`c5bc138`) |
| 6. Playwright: primary workflows and AC-05 hostile fixtures | Done | Ticket 06: demo path `tests/e2e/demo.spec.ts`, AC-05 `tests/e2e/previews.spec.ts` (`e873b43`, `16237c4`) |

**Exit check on a clean checkout** (fresh `git clone` and `npm ci`, commit `16237c4`, 2026-11-14):

| Check | Command | Result |
|---|---|---|
| Typecheck (all workspaces) | `npm run typecheck` | exit 0 |
| Mock API (HTTP seam) | `npm test` | 39 / 39 passed |
| E2E (Playwright, Chromium) | `npm run test:e2e` | 52 / 52 passed |
| Production build of the web app | `npm run build -w @arp/web` | succeeded (at `e873b43`; later commits change tests only) |
| Runtime dependency audit | `npm audit --omit=dev` | 0 vulnerabilities |

**Phase 1 exit: met on 2026-11-14,** pending the Product Owner's review of the running app. Every primary UI workflow runs against the mock services. Phase 2 starts with ticket 07 (decision D-07, `ready-for-human`) and ticket 08 (Pi runtime spikes).

Known limits carried forward (by design in Phase 1): the explorer refreshes after its own and the viewer's writes, not yet from the workbench event stream (PR-5.7); listings aren't paginated; `Idempotency-Key` isn't honoured by the mock; there's no JPEG seed fixture (JPEG shares the PNG path).

## Phase 2 — Backend and Pi agent

1. API skeleton: request IDs, the error envelope, dev auth with the **kill switch**, membership authorisation.
2. Migrations: identity, workbenches, catalogue, `tool_definitions`, `skills`, `agent_config_versions`, sessions, `session_transcript_entries`, `agent_runs` (with the partial unique index), `tool_executions`, `jobs`, `audit_events`, `idempotency_keys`.
3. Redis/BullMQ and the agent-worker.
4. `agent-runtime`: pin `pi-agent-core`, `pi-ai` and `pi-schema` 1.5.2 exactly, and add the **lint rule** restricting Pi imports. Agent construction (pi-integration §4), required `AGENT_PROVIDER_ATTRIBUTION`, the scripted `streamFn`.
5. **Spikes S-1a to S-1d.** If one fails, stop and escalate.
6. Transcript store: provisional and committed entries, repair, the `messages` view.
7. Redis Streams to SSE with cursors. Cancellation (`cancel_requested_at`, pub/sub, polling).
8. Context admission check and runtime detection.
9. Configuration snapshot API and validation. Skill registration and rendering.
10. A mock tool only.
11. **Library (ADR-023):** scopes on skills and tools, `prompts`, `domain_bundles`, snapshot schema 2, apply and customise, forks, the Library UI. `preset` tools over the mock tool.

Exit: AC-02, AC-03, AC-18, the mock-tool parts of AC-16, and the skill, prompt and bundle parts of AC-19.

| Item | Status (2026-11-14) | Evidence |
|---|---|---|
| 1. API skeleton: request IDs, error envelope, dev auth with kill switch, membership authorisation | Done | Ticket 09 (`80a2954`) |
| 2. Migrations | Done | 0001–0003 (tickets 09, 10, 13), 0004–0006 (tickets 30–32); 0007 is ticket 45 |
| 3. Redis/BullMQ and the agent-worker | Done | Ticket 10 (`2ffaf74`, `b21fe51`) |
| 4. `agent-runtime` on Pi 1.5.2, lint boundary, required attribution, scripted `streamFn` | Done | Ticket 08 (`448996d`) |
| 5. Spikes S-1a to S-1d | Passed | Ticket 08 (`448996d`, `13d7b1c`) |
| 6. Transcript store: provisional/committed entries, repair, `messages` view | Done | Tickets 10 and 11 (`2ffaf74`, `89573cc`) |
| 7. Redis Streams to SSE with cursors; cancellation by pub/sub and polling | Done | Tickets 10 and 11 |
| 8. Context admission check and runtime detection | Done | Ticket 12 (`89573cc`) |
| 9. Configuration snapshot API and validation; skill registration and rendering | Done | Ticket 13 (`b128b3f`); D-07 (`47eb95c`) |
| 10. A mock tool only | Done | Ticket 10 (`mock_lookup`); ticket 32 adds presets over it |
| 11. Library (ADR-023) | Done | Tickets 30–33 (`fa8ba13`, `ed476ee`, `b73a148`, `2205601`) |

**Acceptance criteria** (ticket 14). API tests are in `apps/api/test/`, E2E in `tests/e2e/`.

| AC | Evidence |
|---|---|
| AC-02 | `agent-config.test.ts`: immutable snapshots with `If-Match` and `version_conflict`; `config_invalid` for unapproved models, unmet skill tool requirements and oversized skills; "runs use their own snapshot (AC-02)", including a disabled tool blocked before execution. |
| AC-03 | `chat.test.ts` "agent runs (AC-03)": SSE tokens and tool events, disconnect doesn't cancel, gap-free replay, `cursor_expired` with persisted state, one row per message. `agent-runner.test.ts` "resume": the PostgreSQL transcript gives the same provider request as an uninterrupted Agent. E2E `chat-real.spec.ts`. |
| AC-16, mock tool | (a) cancel: `agent-runner.test.ts` cancel during the tool (polling and pub/sub) and after the tool finished, each followed by a successful message. (b) worker killed: `worker-process.test.ts` SIGKILLs the real agent-worker process mid-tool; a second worker process sweeps the run to `worker_lost`, the transcript keeps the tool call with a synthetic result and an interruption entry, and the session continues. (f) `chat.test.ts` `run_active`. (g) `agent-runner.test.ts` cancel with pub/sub missed, completed by polling. Parts (c), (d) and (e) need `run_python` and the sandbox (Phase 5). |
| AC-18 | `chat.test.ts` admission `409 context_exceeded` with no run; `agent-runner.test.ts` provider overflow → `context_exceeded`, repaired transcript, `run_failed{code: context_exceeded}` on the event stream; `library-admission.test.ts` counts snapshot input. |
| AC-19, skills/prompts/bundles | `bundles.test.ts`: apply and save records the bundle with `customised: false`, removal makes it `true`; a newer bundle version changes no snapshot or run. `library-config.test.ts`: editor-authored skills and `system` prompts reach the system prompt in AR-5.4 order only after an owner saves; another workbench's items are `config_invalid`. `library.test.ts`: forks keep `forked_from` and never change the source; cross-workbench reads are `not_found`. E2E `library.spec.ts` (prompt picker fills variables) and `library-ui-real.spec.ts`. |

**Exit check** (worktree commit after `5e43dcd`, 2026-11-14; `npm ci` from the lockfile):

| Check | Command | Result |
|---|---|---|
| Typecheck and lint | `npm run typecheck`, `npm run lint` | exit 0 |
| Unit and HTTP-seam tests | `npm test` | 212 passed, 1 skipped (live provider) |
| E2E against the mocks | `NEXT_DIST_DIR=.next-e2e npm run test:e2e` | 82 / 82 passed |
| E2E against the real backend | `npm run test:e2e:real` (own database and Redis db) | 29 / 29 passed |
| Production build of the web app | `npm run build -w @arp/web` | succeeded |
| Runtime dependency audit | `npm audit --omit=dev` | 0 vulnerabilities |

**Phase 2 exit: met on 2026-11-14.** Users can chat with an agent that runs a mock tool against the real API, worker, PostgreSQL and Redis. Phase 3 starts with ticket 15.

## Phase 3 — Storage and traceability

1. Storage module: staged writes, standalone writes, version allocation under row lock, per-workbench packing (two-step, uncompressed), GC, recovery.
2. Test hooks: `runPackJobNow`, fault points, the SIGKILL test.
3. File API routes, the file tools (`list_files`, `read_file`, `write_file`, `search_files`) and attachments.
4. Lineage edges and queries (without redaction yet).
5. Content-origin listener, safe byte-serving headers, preview and download tokens (`access_tokens`).

Ticket 15 delivers the PostgreSQL storage tracer, real file routes and four file tools; evidence is in [ticket 15](../.scratch/mvp/issues/15-unified-file-storage-tracer.md). Ticket 16 adds per-workbench packing, standalone large objects, the job-worker, orphan detection/GC, staging limits and backlog metrics, with fault injection at every pack step and a Compose SIGKILL test ([ticket 16](../.scratch/mvp/issues/16-packing-and-recovery.md)). Ticket 17 adds the real content-origin listener, preview tokens and single-use download links, with the AC-05 suite on the real backend; ticket 18 adds lineage edges and queries (with membership-based redaction) and chat attachments by version. Ticket 19 is the Phase 3 exit.

Exit: AC-04 to AC-08 and the file parts of AC-10.

## Phase 4 — Simulator and job execution

1. Generate the simulator client from `simulator-service.openapi.yaml`.
2. Mock Simulator (Python) implementing the contract, **with service-token authentication**, on the `sim` network.
3. Simulation jobs, tools, status streaming, output commit and lineage.
4. Contract suite (response schema validation).
5. **`preset` tools over the simulation tools, and the seeded `underfill` Domain Bundle** (ADR-023).

Exit: AC-09, AC-10, AC-14 (mock run), AC-19, and the preset parts of AC-20.

## Phase 5 — Security, sandbox and Python analysis

1. Full role matrix (PR-1.4), grants (ADR-009), lineage redaction (ADR-020), audit events.
2. The `sandbox-manager` deployable: control API, token verifier, labelled containers, janitor. **RA-01 controls C1–C6.**
3. **Spike S-3:** volume sub-path mounts and the output-quota mechanism on the Compose runtime.
4. Sandbox image, pinned by digest, with the package set from D-04.
5. Job-worker sandbox client: staging, collection, content validation, atomic commit.
6. The `run_python` tool: await, timeouts, cancellation propagation.
7. Security suites: AC-13, AC-16 (full), AC-17. The AC-15 end-to-end test.
8. **`script` tools** (ADR-023), and the `underfill` bundle's analysis scripts.

Exit: **AC-01 to AC-20 pass on Compose. The MVP is complete.** Then review the RA-01 register.

## Phase 6 — Enterprise deployment (post-MVP)

These gates must close before production:
- a production sandbox runtime ADR and IT approval;
- a Kubernetes no-network staging mechanism;
- re-running AC-13 and the sandbox parts of AC-15 and AC-16 on the production runtime (**RA-01 closure**);
- the real Simulator Service AC-14 run;
- the content-origin domain (D-08);
- the attribution policy (D-01);
- SSO (F-29);
- PostgreSQL PITR (F-34);
- the staging fallback (F-05 / F-51).
