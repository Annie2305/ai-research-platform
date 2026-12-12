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

| Item | Status (2026-11-15) | Evidence |
|---|---|---|
| 1. Storage module: staged and standalone writes, row-lock version allocation, per-workbench two-step packing, GC, recovery | Done | Tickets 15 (`bee3474`) and 16 (`0c09dc7`); migrations 0008–0009 |
| 2. Test hooks: `runPackJobNow`, fault points, the SIGKILL test | Done | Ticket 16: `PACK_FAULT_POINTS`/`STANDALONE_FAULT_POINTS`, `STORAGE_TEST_FAULT`, `job-worker-process.test.ts`, `apps/api/scripts/compose-storage-sigkill.sh` |
| 3. File API routes, the four file tools, attachments | Done | Tickets 15 and 18 (`e1ab254`) |
| 4. Lineage edges and queries | Done, with membership-based redaction ahead of ticket 25 | Ticket 18; migration 0011 |
| 5. Content-origin listener, safe byte serving, preview and download tokens | Done | Ticket 17 (`81714f9`); migration 0010 |

**Acceptance criteria** (ticket 19). API tests are in `apps/api/test/`, E2E in `tests/e2e/`. Codex audited the clause coverage read-only; the gaps it found were closed in ticket 19.

| AC | Evidence |
|---|---|
| AC-04 | `files.test.ts`: upload, rename/move, download, consecutive versions under concurrent uploads, stale UI save `version_conflict`, restore. `agent-file-access.test.ts`: two concurrent `write_file` calls to one path → N+1 and N+2. E2E `storage-real.spec.ts` (real Explorer upload/rename/move/copy/download/delete; CSV edit, conflict, restore; viewer read-only). |
| AC-05 | E2E `previews.spec.ts`, run on the mock **and** the real API with its content origin: HTML, SVG, PNG, JPEG previews from the content origin in no-allowance sandboxes; HTML disguised as PNG refused; PDF (incl. JavaScript OpenAction) via PDF.js; hostile Markdown with raw HTML disabled; no script, dialog, popup, top navigation, completed `src=x` load, external request or API call from a preview; sandboxed documents can't read cookies/storage; direct navigation to current/version content and single-use download links for HTML and SVG downloads with attachment/nosniff/sandbox CSP/octet-stream. `result-viewer.spec.ts` covers CSV, TXT, MD. `content.test.ts`: headers for every API-origin byte response and both download links, content-origin CSP, per-fetch re-authorisation, expiry, single use under concurrency. |
| AC-06 | `storage.test.ts` "AC-06": 10 KB CSV readable at once, `runPackJobNow` packs it with same-workbench filler into a ≥ 288 KiB object, another workbench's backlog never counts, reads byte-identical via ranged GETs; the database constraint probe rejects cross-workbench pack and standalone entries (23503). Passes on the filesystem store and on S3 (SeaweedFS). |
| AC-07 | `storage.test.ts`: a crash at each of 7 pack points and 4 standalone points loses and duplicates nothing; orphans detected and collected; next pass packs once. `job-worker-process.test.ts`: the job-worker process SIGKILLed mid-pack. Compose-level: `compose-storage-sigkill.sh` SIGKILLs the job-worker container mid-pack and verifies all 40 committed versions through the API after restart. |
| AC-08 | `agent-file-access.test.ts`: `read_file` returns the same original bytes and output shape for staged, packed and standalone versions, with no physical fields. `files.test.ts`: workbench boundary and permission rechecks. Live (opt-in) `live-google.test.ts`: Gemma 4 reads a **packed** CSV with `read_file` and writes a derived file. |
| AC-10, file parts | `lineage.test.ts`: an agent-written version → `generated_by` run → `configured_by` snapshot, `derived_from` and `used` every exact input version (pinned v1 although v2 exists) and the attachment; the run's tool executions; identical trace after rename, move, delete and packing of inputs, and for a standalone input; copy/restore edges; redaction of unreadable workbenches and other users' private runs. Live: the Gemma run above is traced to its input and snapshot. Simulation parts are Phase 4. |

**Exit check** (`9bd5774` plus ticket 19's test-only changes, 2026-11-15):

| Check | Command | Result |
|---|---|---|
| Typecheck and lint | `npm run typecheck`, `npm run lint` | exit 0 |
| Unit and HTTP-seam tests | `npm test` | api 174 passed, 2 skipped (live provider, opt-in); web 44; mock 11; agent-runtime 37 |
| API suite on S3 | `TEST_S3_ENDPOINT=http://127.0.0.1:58333 … npx vitest run` (SeaweedFS 3.97) | 174 passed, 2 skipped |
| E2E against the mocks | `NEXT_DIST_DIR=.next-e2e npm run test:e2e` | 114 / 114 passed |
| E2E against the real backend | `npm run test:e2e:real` (own database, Redis db, job-worker with 4 KiB minimum) | 46 / 46 passed |
| Compose SIGKILL | `apps/api/scripts/compose-storage-sigkill.sh` | PASS: 31 packed once, 9 staged below the minimum, orphan collected, 40 verified |
| Live model (opt-in) | `ARP_LIVE_GOOGLE=1 GOOGLE_API_KEY=… npx vitest run test/live-google.test.ts` | both pass (Google's intermittent HTTP 500 for Gemma can fail a single run; rerun) |
| Production build of the web app | `npm run build -w @arp/web` | succeeded |
| Runtime dependency audit | `npm audit --omit=dev` | 0 vulnerabilities |

Open, not blocking the exit: the unpackable-file fallback (F-05/F-51) stays external, so low-volume workbenches stay staged and raise the retention alert; lineage visibility is membership-only until grants (ticket 25); production storage values need policy approval.

**Phase 3 exit: met on 2026-11-15.** Files stay accessible and traceable whatever their physical storage state, on the real API, worker, job-worker, PostgreSQL, Redis and an S3-compatible store. Phase 4 starts with ticket 20 (D-06) and 21.

## Phase 4 — Simulator and job execution

1. Generate the simulator client from `simulator-service.openapi.yaml`.
2. Mock Simulator (Python) implementing the contract, **with service-token authentication**, on the `sim` network.
3. Simulation jobs, tools, status streaming, output commit and lineage.
4. Contract suite (response schema validation).
5. **`preset` tools over the simulation tools, and the seeded `underfill` Domain Bundle** (ADR-023).

Exit: AC-09, AC-10, AC-14 (mock run), AC-19, and the preset parts of AC-20.

**Ticket 22 (done 2026-11-22; four review rounds, full suites, real E2E, AC-14 and a Compose smoke passed).** Items 1–4 are done; item 5 is ticket 34.

**Ticket 34 (done 2026-11-22; two review rounds; full suites, S3, real E2E, SIGKILL and a Compose seeding smoke passed).** AC-19 and the preset parts of AC-20 are recorded below, with placeholder bundle content until ticket 35.

| Item | Status (2026-11-22) | Evidence |
|---|---|---|
| 1. Simulator client generated from `simulator-service.openapi.yaml` | Done | Ticket 21 (types); ticket 22: `HttpSimulatorClient` behind the platform `Simulator` interface (`apps/api/src/simulation/simulator.ts`, ADR-024), cancel as an optional capability. `npm run generate` reproduces both generated files byte for byte. |
| 2. Mock Simulator with service-token authentication on the `sim` network | Done | Ticket 21 (`d14ec3c`) |
| 3. Simulation jobs, tools, status streaming, output commit and lineage | Done (ticket 22) | Migration 0015 (`jobs`, `simulation_runs`, `simulation_run_inputs`, `simulator_capabilities`); contract 0.4.14; job-worker simulation pass (`simulation/worker.ts`); `streamWorkbenchEvents` on the real API |
| 4. Contract suite | Done | Ticket 21 (AC-14 on the mock) |
| 5. Preset tools over the simulation tools, the seeded `underfill` bundle | Done (ticket 34, 2026-11-22; placeholder content until ticket 35) | `apps/api/domain-bundles/underfill` (data), seeded by the job-worker through `apps/api/src/library/seed.ts`; preset registration checks fixed `parameters` against the simulator's reported schema (`checkPresetSimulatorParameters`). No migration, no contract change. |

| AC | Evidence (ticket 22) |
|---|---|
| AC-09 | `apps/api/test/simulations.test.ts`: a scripted agent run calls `run_simulation` on pinned Recipe A v3 inputs (returns `queued` at once) and `get_simulation_status`; the job-worker pass runs it on the Python Mock Simulator; a second run polls and calls `get_simulation_results`. Outputs are workbench files on the workbench event stream (`file_version_created`, `job_status_changed`) and in the folder listing the File Explorer uses, with verified bytes. `simulation-job-worker-process.test.ts`: the same through the real job-worker process configured only by `SIMULATOR_URL`/`SIMULATOR_TOKEN`/`REDIS_URL`. |
| AC-10, simulation parts | Same test: from an output version (default depth) the lineage has `generated_by` → the simulation run (simulator version, parameters, job, input hashes), `used` → each pinned input version with its SHA-256 (v1 although v2 exists), `invoked` ← the `run_simulation` tool execution, `executed_in` → the agent run, `configured_by` → the snapshot; `/lineage/simulations/{id}` adds the outputs. |
| Cancel and failure fixtures | Same file: `solver_diverged` (failed, `simulator_failure`), `timeout_s` (failed, `timeout`), `worker_lost` resubmitted to 3 attempts (failed, `infrastructure`), a corrupted artefact (failed, `checksum_mismatch`, nothing committed), a lost run after a mock restart (failed, "simulation service restarted; job lost"), queued cancel (at once), running cancel (via the simulator), refused cancel (`not_cancellable`, it finishes), no cancel capability (409 `not_cancellable`). |
| D-06 | Same file and `apps/mock-api/test/api.test.ts`: `cancelAgentRun` without a body and with `cancel_simulations: false` keeps the run's simulations running (`kept_running`), each then cancelled on its own; with `true` they are cancelled through the job cancel path; a refusal is reported as `not_cancellable`. E2E `tests/e2e/simulations.spec.ts` (mock): Cancel on a run with an active simulation asks **Stop the simulations too?** with **Keep simulations running** focused; each choice sends `cancel_simulations` false/true with the expected simulation state; Escape leaves the run going; a run without simulations is cancelled without asking. |
| Outputs in the File Explorer | Same E2E spec: a simulation's output folder and `result.json` appear in the Explorer from the workbench event stream without a reload (the real API publishes the same events; `simulations.test.ts`). |

| AC (ticket 34) | Evidence |
|---|---|
| PR-2.10, seeding | `apps/api/test/domain-bundles.test.ts`: the directory seeds 8 versions (1 skill, 4 prompts, 2 presets, the bundle) on a fresh database; seeding again inserts nothing and leaves every row's `xmin` unchanged; two concurrent seeds serialise (one inserts, one finds all unchanged); changed content at an existing version is refused; a seed whose new preset fails the simulator's schema writes nothing; a stale capabilities row with an unreachable simulator never seeds, a successful refresh in the process does (`DomainBundleSeeder`); items are validated against the authoring routes' request schema; symbolic links are refused. `simulation-job-worker-process.test.ts`: the real job-worker process seeds once it has recorded the Mock Simulator's capabilities. Compose smoke (separate project): first start logs 8 inserted, a restart logs `inserted: [], unchanged: 8`. |
| AC-19, seeded bundle | `domain-bundles.test.ts`: applying `underfill` 0.1.0 to a fresh workbench and saving gives a schema-2 snapshot with `bundles: [{ bundle_id: "underfill", version: "0.1.0", customised: false }]`, the skill and `system` prompt in the system text (message templates not); removing `write_file` makes it `customised: true`; removing a preset the skill requires is `config_invalid`. |
| AC-20, presets over `run_simulation` | `domain-bundles.test.ts`: a scripted agent run on the snapshot saved exactly as applied (raw `run_simulation` not enabled) calls `underfill_quick_preview` on pinned Recipe A v3 inputs; the job-worker submits to the Mock Simulator through a recorder, which receives exactly `{ detail: "summary" }`; a call that passes `parameters` is refused (`parameters: unknown field`) and submits nothing. The tool execution records the preset ID, version 0.1.0 and the merged input. The output's lineage graph equals that of a `run_simulation` call with the same parameters in a second run on a second snapshot (the bundle plus `run_simulation`) (same edges, parameters and inputs; same `result.json` hash), except the tool execution's tool. Registration: fixed parameters the reported schema rejects (unknown `detail`, an extra property, an out-of-range number) are `config_invalid`; without reported capabilities a simulation preset is refused. Chains, shadowing, duplicate names and the handler allowlist: `presets.test.ts` (ticket 32). |
| Domain boundary | `apps/api/test/domain-boundary.test.ts`: none of the identifiers read from `apps/api/domain-bundles` (the domain and bundle ID as words; skill, prompt and tool IDs and tool names as word sequences) occurs in any identifier, split at camelCase, `_` and `-` (`buildUnderfillPreset`, `UNDERFILL_DEFAULTS`, `my_underfill_tool` are caught; `punderfill` isn't), in `apps/api/src`, `apps/api/migrations`, `apps/web` or the shared packages (generated contract types excluded). |

Known limits (`docs/conventions.md` › Simulations): only simulation jobs publish workbench events (ordinary writes don't refresh other open Explorers yet); a simulator that forgets its idempotency keys can't deduplicate a retried submit (a crash, or a worker pausing between its pre-POST lease check and the POST); a simulation submitted after the browser's job listing isn't asked about (the default keeps it running); a job-worker crash between the output commit and its first publish leaves a connected Explorer stale until the next event or reconnect; a crash-recovery replay returns the job's current state rather than the original 202 body; a structured 401 past the deadline is reported as `timeout`; after a listing failure the dialog can't register IDs for an early refusal; outputs are buffered per run up to the 200 MiB cap; the mock's results path goes stale after an output is renamed.

Known limits (ticket 34): job-workers pointed at different simulators share one capabilities row, so during such a rollout a preset can be checked against the other simulator's schema (submission re-validates); a symlinked subdirectory that points inside the same bundle is accepted; the bundle content is placeholder (0.1.0) until ticket 35.

**Phase 4 exit: met on 2026-11-22.** AC-09, AC-10 (simulation parts) and AC-14 on the Mock Simulator (tickets 21 and 22), AC-19 and the preset parts of AC-20 (ticket 34), and D-06 (ticket 22). The underfill content stays placeholder until ticket 35, and the punderfill adapter handoff doc (ADR-024) comes next.

The punderfill adapter handoff doc exists: [punderfill-adapter-handoff.md](integrations/punderfill-adapter-handoff.md) (2026-11-22).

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

| Item | Status (2026-12-07) | Evidence |
|---|---|---|
| 1. Role matrix, grants, lineage redaction, audit events | Done | Tickets 24 (`46a9e51`; migration 0016) and 25 (`e9da7ff`; migration 0017); ticket 49 (`0834ee3`) shows a shared item's source |
| 2. `sandbox-manager`: control API, token verifier, labelled containers, janitor; RA-01 C1–C6 | Done | Ticket 26 (`1fa8a0a`); register review 2026-12-03 |
| 3. Spike S-3: volume sub-path mounts and output quota on Compose | Settled | Ticket 26; security-boundaries §4.2; kept as a regression test in the AC-13 suite |
| 4. Sandbox image with the D-04 packages | Done | Ticket 23 (`d145bd9`, D-03 to D-05, R-22), ticket 26 (`apps/sandbox-image`) |
| 5. Job-worker sandbox client: staging, collection, content validation, atomic commit | Done | Ticket 27 (`e48460e`; migration 0018) |
| 6. `run_python`: await, timeouts, cancellation propagation | Done | Tickets 27 and 28 (`b9a00e5`; migration 0019) |
| 7. Security suites: AC-13, AC-16 (full), AC-17; the AC-15 end-to-end test | Done | Tickets 25–28; the deadline classification fixed in ticket 29 |
| 8. `script` tools and the `underfill` analysis scripts | Done | Ticket 36 (`190f8e9`; migration 0020) |

**Acceptance criteria** (ticket 29). API tests are in `apps/api/test/`, E2E in `tests/e2e/`, Compose scripts in `apps/api/scripts/`. Rows for the ACs closed in earlier phases name the tests that carry them forward; all of them ran in the exit check below.

| AC | Evidence | Result (2026-12-07) |
|---|---|---|
| AC-01 | `workbenches.test.ts` (create, rename, list, stable ID); `role-matrix.test.ts`: every contract operation × owner/editor/viewer against PR-1.4 and every builtin tool and the preset dispatcher, plus (ticket 29) **every workbench-scoped operation as a non-member is `not_found`** in the bare error envelope (`code`, `message`, `request_id`; nothing naming the workbench or its owner), with the two token redemptions the only listed exceptions (64 operations: files, content, preview and download tokens, sessions, transcripts, runs and their event streams, jobs, Python executions, simulations, lineage, search, grants, Library, configuration); agent tools across workbenches: `grants.test.ts` (AC-17 row). E2E `shell.spec.ts`. | Pass |
| AC-02 | Phase 2 row (`agent-config.test.ts`). | Pass |
| AC-03 | Phase 2 row (`chat.test.ts`, `agent-runner.test.ts`, `chat-real.spec.ts`). | Pass |
| AC-04 | Phase 3 row (`files.test.ts`, `agent-file-access.test.ts`, `storage-real.spec.ts`). | Pass |
| AC-05 | Phase 3 row (`previews.spec.ts` on the mock and the real API, `content.test.ts`). | Pass |
| AC-06 | Phase 3 row (`storage.test.ts`, on the filesystem store and on S3). | Pass |
| AC-07 | Phase 3 row (`storage.test.ts`, `job-worker-process.test.ts`, `compose-storage-sigkill.sh`). | Pass |
| AC-08 | Phase 3 row (`agent-file-access.test.ts`; the live Gemma check is opt-in and wasn't re-run). | Pass |
| AC-09 | Phase 4 row (`simulations.test.ts`, `simulation-job-worker-process.test.ts`). | Pass |
| AC-10 | Phase 3 and 4 rows (`lineage.test.ts`, `simulations.test.ts`); Python lineage: AC-15 row. | Pass |
| AC-11 | `grants.test.ts`: a folder grant covers later files, revocation applies at the next access on API, tools, search, previews, download links and queued jobs, nothing deleted, lineage on the revoked side redacted; `python.test.ts`: a grantee's Python execution uses a shared input version (lineage test), a revoked input fails the queued job with `access_revoked`; `python-interruption.test.ts` and `script-tools.test.ts`: the same after waiting behind the cap and for a script tool. | Pass |
| AC-12 | `compose up --build` of the whole stack (exit check); `apps/sandbox-manager/test/compose-topology.test.ts` on `docker compose config` (13 tests; ticket 29 added: networks per service equal security-boundaries §3, `app`/`sim`/`sandbox-control` internal, `sim` holds only the job-worker and the mock, only `api` and `web` publish ports and all bind 127.0.0.1, health checks on every service with an endpoint, an exact list of environment variable names per service, so a credential on the wrong service fails); **`compose-topology-check.sh`** (ticket 29) on every container of the running stack: services healthy, networks per container, only sandbox-manager mounts the socket, ports on 127.0.0.1, reachability by TCP connections to each target's name and container addresses, so any answer counts as reachable (only the job-worker reaches the simulator and the manager; manager, simulator and web reach no data service), the API image exits 78 with `AUTH_MODE=dev` and `DEPLOYMENT_ENV=production`, the agent-worker image exits 78 without `AGENT_PROVIDER_ATTRIBUTION`, the manager image exits 2 with `DATABASE_URL`, and a smoke through the web proxy. Process-level refusals: `startup.test.ts`, `agent-runner.test.ts`. | Pass |
| AC-13 | `apps/sandbox-manager/test/ac13-sandbox-security.test.ts` with `SANDBOX_TESTS_REQUIRED=1` against the configured manager (network, socket, host path, secrets, non-root, capabilities, read-only root, link and device outputs, fork bomb, memory hog, CPU spin, output fill, sleep past the deadline, cleanup, manager environment), with the Compose stack up for the network probe; `compose-topology.test.ts` (socket and manager environment); `manager.test.ts` (ticket 29): a deadline kill that reached the running sandbox is `timeout` with no outputs although the wall clock stepped back 500 ms; a stop the manager saw before its monotonic deadline is on time with outputs although the clock stepped forward 500 ms; a stop first seen after the deadline is on time within the 250 ms tolerance; a program that exited while `start` was unanswered past the deadline is on time (the kills reached no running process), while the existing late-start test still ends `timeout`; a cancel sent before the deadline keeps `cancelled`. | Pass (5 of 5 suite runs after the first fix, 3 of 3 after the review fix; before it, 5 of 9 runs failed: see below) |
| AC-14 | `tests/simulator-contract` on the Mock Simulator (mock run only; the punderfill adapter is a Phase 6 gate). | Pass (11/11) |
| AC-15 | `python.test.ts` (fake manager) and `python-sandbox.test.ts` (real manager): read, generate, execute without network, store with the log on the event stream, lineage with code hash, image digest, Python version, manifest hash, job, limits, input hash, tool execution, run and snapshot, `GET /python-executions/{id}` code text; E2E `python-real.spec.ts` (CSV grid, PNG through the content origin, sanitised Markdown). | Pass |
| AC-16 | (a), (c), (d), (e): `python-interruption.test.ts` against the real manager; (b), (c), (d) at Compose level: `compose-python-sigkill.sh`; (b) in-process: `worker-process.test.ts`; (f) `chat.test.ts`; (g) `agent-runner.test.ts` and ticket 28's Python measurement. | Pass (`python-interruption.test.ts` 3 of 3 after the first fix, 1 of 1 after the review fix; before it, (e) failed in 1 of 6) |
| AC-17 | `grants.test.ts` "without a grant, every path returns not_found" (API, `read_file`, `list_files`, `search_files`, preview and download tokens, simulation input, copy into A), shared writes `forbidden`, lineage redaction with keys per viewer workbench; `python.test.ts` (`run_python` input from another workbench `not_found`, audited); `content.test.ts` (content-origin fetches re-authorised). | Pass |
| AC-18 | Phase 2 row. | Pass |
| AC-19 | Phase 2 and 4 rows (`bundles.test.ts`, `library-config.test.ts`, `library.test.ts`, `domain-bundles.test.ts`, `library.spec.ts`). | Pass |
| AC-20 | Phase 4 row (presets); `script-tools.test.ts`: a script call is a Python execution with `run_python`'s limits, validation and lineage naming the script tool version; with `run_python` disabled an enabled script still runs; `presets.test.ts` (chains, shadowing, duplicates); `role-matrix.test.ts` handler allowlist (8 builtins, `mock_lookup` development tool and the `builtin`, `preset`, `script` dispatchers: ticket 36's decision, which differs from the spec's "8 builtin handlers plus the two dispatchers"; **for the Product Owner to confirm**); E2E `script-tools-real.spec.ts`. | Passed, pending Product Owner confirmation of the allowlist |

**Exit check on a clean copy** (2026-12-07). The ticket 29 changes weren't pushed yet, so instead of a fresh `git clone` this ran on a fresh copy of the checkout's working tree: commit `190f8e9` plus the uncommitted ticket 29 changes (`rsync` without `node_modules`, `.git`, build output or secrets), then `npm ci`. Docker 29.5.2 / API 1.54, Compose 5.7.1, under Colima with 2 CPUs and 4 GiB; the Product Owner's preview stack was running alongside. **An approximation of "a clean machine with only Docker":** Docker ran every service (the Compose stack, PostgreSQL, Redis and S3 for the suites, the sandboxes), but the test runners used the host's Node 22.23.5 and npm, Python 3.12 (AC-14) and PostgreSQL 17 binaries (the API suites' throwaway server). Phase 6 can add a containerised test runner. During the runs the VM's wall clock stepped back by about 100–120 ms 93 times (probe in a container), the condition that broke the deadline classification before the fix.

| Check | Command | Result |
|---|---|---|
| Install from the lockfile | `npm ci` | exit 0 (`dompurify` 3.5.0) |
| Typecheck and lint | `npm run typecheck`, `npm run lint` | exit 0 |
| The whole stack | `docker compose -p arp-x29b up --build -d` (own host ports) | all services up in 179 s (engine layer cache warm); the 7 health checks healthy, one-shots exited 0 |
| AC-12 topology | `ARP_TOPOLOGY_PROJECT=arp-x29b apps/api/scripts/compose-topology-check.sh` | PASS, 67 / 67 checks (also 67 / 67 in its own project on `190f8e9`) |
| Unit, HTTP-seam and sandbox tests | `SANDBOX_TESTS_REQUIRED=1 npm test`, with that stack up | api 780 passed, 2 skipped (live model; 64 new non-member cases); mock-api 74; sandbox-manager 93 (AC-13, topology 13, the two ticket 29 regression tests); web 63; agent-runtime 40 |
| Sandbox suite, repeated | `SANDBOX_TESTS_REQUIRED=1 npx vitest run` in `apps/sandbox-manager`, 4 more times | 93 / 93 each time (5 of 5 with the run above) |
| After the review fixes (Codex round 1: observation-first deadline classification, every container and TCP probes in the topology script, environment allowlists, non-member body checks) | sandbox-manager suite 3 times; `python-interruption.test.ts`; `role-matrix.test.ts`; `compose-topology.test.ts`; `compose-topology-check.sh` in its own project | 96 / 96 three times; 25 / 25; 343 / 343; 13 / 13; PASS, 68 / 68 checks. The other suites above weren't re-run after these changes |
| Confirmation fixes (testing agent's run) | The two AC-13 tests that restart or crash the manager get `RESTART_TEST_TIMEOUT_MS` (240 s, above `reconnect()`'s 60 s + 120 s waits; one had timed out at the 30 s default in 1 of 3 runs); `compose-topology-check.sh` now removes every step image its own build printed (classic builder, all stages) that wasn't on the engine before. Then: sandbox-manager suite twice; `compose-topology-check.sh` in its own project, with the engine's full image list compared before and after | 96 / 96 twice; PASS, 68 / 68 checks, 0 new image IDs left, 0 pre-existing removed, no container, volume or network left |
| AC-16 against the real manager, repeated | `npx vitest run test/python-interruption.test.ts`, 3 times | 25 / 25 each time |
| API suite on S3 | `TEST_S3_ENDPOINT=… npx vitest run` (SeaweedFS 3.97) | 780 passed, 2 skipped |
| E2E against the mocks | `NEXT_DIST_DIR=.next-e2e npm run test:e2e` | 163 / 163 on the second run; the first had 162 + 1 failed, `file-explorer.spec.ts:148` (root drop), the known flaky test (tickets 22 and 34; 2 of 3 alone). Includes `previews.spec.ts` and `result-viewer.spec.ts` (Mermaid) |
| E2E against the real backend | `npm run test:e2e:real` (own PostgreSQL and Redis containers, `SANDBOX_TESTS_REQUIRED=1`) | 92 / 92 passed, including `previews.spec.ts`, `python-real.spec.ts` and `script-tools-real.spec.ts` with a real Sandbox Manager |
| AC-14 | `python -m unittest discover -s tests/simulator-contract` | 11 / 11 passed |
| AC-07 at Compose level | `apps/api/scripts/compose-storage-sigkill.sh` | PASS: 31 packed once, 9 staged below the minimum, orphan collected, 40 verified |
| AC-16 (b)–(d) at Compose level | `apps/api/scripts/compose-python-sigkill.sh` | PASS |
| Contract types reproducible | `npm run generate` | no diff |
| Production build of the web app | `npm run build -w @arp/web` | succeeded |
| Runtime dependency audit | `npm audit --omit=dev` | 0 vulnerabilities |

**Found and fixed in this check: deadline kills misclassified as on-time exits.** The first run, on a fresh clone of `190f8e9`, failed AC-13 (the fork bomb and CPU spin test, 5 of 9 runs) and AC-16 (e) (1 of 6). The Sandbox Manager arms the deadline with a monotonic timer but decided "stopped by its deadline" by comparing the engine's `FinishedAt` (wall clock) with `deadlineAt = Date.now() + timeout` (ticket 28). When the host's wall clock stepped back during an execution, a kill sent at the deadline looked earlier than it: the execution ended `exited` with exit code 137, `failure_code: nonzero_exit` and its outputs collected, instead of `killed`/`timeout` with none (ADR-015). The kill itself always came on time. The same comparison failed one fake-engine test in the `Sandbox security` GitHub workflow since ticket 28 (on Linux a timer can fire 1 ms before `Date.now()` reaches the deadline). Fix (ticket 29, revised after review): the outcome is weighed in order: a kill the engine delivered to the running sandbox keeps its reason (`timeout`, no outputs, unless a cancel set `cancelled` first); else a stop the manager saw before its monotonic deadline is on time; else `FinishedAt` decides, with `CLOCK_TOLERANCE_MS` (250 ms) in the on-time direction. `kill` now reports whether the engine signalled a running container (not 409). Regression tests in `manager.test.ts`; the rule is in `docs/conventions.md` › Sandbox and `deployment.md`. The other results of that first run (on `190f8e9`): `npm test` otherwise as above without ticket 29's tests, API on S3 716 / 2 skipped, mock E2E 163 / 163, real E2E 92 / 92, AC-14 11 / 11, both Compose scripts PASS, `npm audit --omit=dev` 1 high (`dompurify` 3.4.17 through `mermaid`, a `SAFE_FOR_TEMPLATES` bypass the app doesn't use), fixed by moving the lockfile to 3.5.0 (within mermaid's `^3.4.12`).

**Phase 5 exit: met locally on 2026-12-07, pending:** (a) ~~the Product Owner's confirmation of the RA-01 finding and of the AC-20 handler allowlist~~ — **2026-12-08:** AC-20 allowlist **accepted** by the Product Owner; RA-01 **suspended** by the risk owner pending further verification of the deadline-classification fix (security-boundaries.md › Review log) — the MVP exit stays pending until the suspension is lifted; **2026-12-12:** the risk owner **lifted the suspension** after ticket 50's verification (security-boundaries.md › Review log), so the MVP exit is complete; (b) ~~a green `Sandbox security` CI run after the push~~ — **done:** green at `f401dae` on 2026-12-07 (GitHub Actions run 47736246457). AC-01 to AC-20 pass on Docker Compose with AC-14 counting the mock run, on the working tree above; the MVP is complete once (a) is in. The RA-01 register was reviewed (security-boundaries.md › Review log, 2026-12-07). Phase 6 gates: below.

## Phase 6 — Enterprise deployment (post-MVP)

These gates must close before production. Each has an owner and a source; the RA-01 review of 2026-12-07 points here.

| # | Gate | Source |
|---|---|---|
| G1 | **RA-01 C8:** a production sandbox runtime ADR and IT approval, a Kubernetes no-network staging mechanism, and AC-13 plus the sandbox parts of AC-15 and AC-16 re-run and passing on that runtime (RA-01 closure; it expires at the start of Phase 6 work, on non-synthetic data, or on 2027-05-13) | security-boundaries §8; spec MVP definition |
| G2 | **RA-01 C7:** the AC-13 suite passes in CI on the configured Compose runtime: the GitHub `Sandbox security` workflow (green at `1fa8a0a` and `e48460e`, red at `b9a00e5` and `190f8e9` on the timer test fixed in ticket 29; **green again at `f401dae`**, run 47736246457, 2026-12-07) and the company's Azure CI (never run; R-22) | security-boundaries §8; ticket 26 |
| G3 | **punderfill adapter** verified against recorded vendor responses in the company environment (AC-14, ADR-024), with the open items of the adapter handoff §8: vendor answers, the bundle/punderfill agreement, `SIMULATION_TIMEOUT_S`, `Retry-After`, approval of the platform changes the adapter needs | `docs/integrations/punderfill-adapter-handoff.md` §8 |
| G4 | **SSO:** confirm OIDC and the provider, claims and token lifetimes (F-29) | deployment.md › Open questions 1 |
| G5 | **D-01** attribution policy (`AGENT_PROVIDER_ATTRIBUTION`) | spec decisions; Phase 0 table |
| G6 | **D-08** content-origin production domain (a separate registrable domain, ADR-017) | deployment.md › Open questions 3 |
| G7 | **LiteLLM gateway** (ticket 39, `needs-info`): URL, header name, whether the header value is a secret, and the agent-worker egress rule | ticket 39; deployment.md › Open questions 4 |
| G8 | **Company IT items:** registry and mirrors, ingress and TLS for both origins, managed PostgreSQL 17 with backups and PITR (F-34), Redis 7, S3 with the multipart lifecycle rule, secret delivery, S3 access by workload identity or keys, the punderfill NetworkPolicy and buckets, where CI pushes the images and the sandbox digest, CPU-node limit values | deployment.md › Open questions 2, 5, 6, 7 |
| G9 | **Ticket 35** (`ready-for-human`): final underfill skill text, fixed preset parameters, the `system` prompt, the C/E calculation and observation-point conventions, and sign-off of ticket 36's synthetic experiment file format | tickets 35, 36 |
| G10 | **Staging fallback** for unpackable files (F-05 / F-51) | Phase 3 exit |
| G11 | **Open limits recorded in Phase 5** to accept or close: audit events written after commit for some routes and the narrow role races (24); grant limits, no grant UI or `grant_changed` event (25); the manager's engine-misbehaviour residuals and the lease edge cases (26, 28; the "one host clock" limit for on-time vs timeout is closed by ticket 29 for every kill the manager sends); a provider `argumentsError` skips the access check and audit, no live check that Gemini accepts script schemas, app-only 64 KiB code limit, manager and platform images from the same commit (36); no source menu on search results (49); audit 2026-11-16 finding #13 | tickets' Known limits |
