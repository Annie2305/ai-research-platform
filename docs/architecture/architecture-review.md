# Architecture Review — AI Research Platform Specification v0.3

| | |
|---|---|
| **Reviewed artefacts** | `docs/specs/ai-research-platform-spec.md` (v0.3, revision 2), `docs/decisions/initial-adrs.md` (ADR-001 to ADR-011), `docs/specs/v0.2-review-findings.md` (F-01 to F-59) |
| **Review date** | 2026-11-13 |
| **Reviewer role** | Principal Software Architect, independent review |
| **Recommendation** | **APPROVE WITH CHANGES** — Phase 0 may start now. Three High findings (R-01, R-02, R-14) are Phase 0 exit gates and must be folded into the spec before Phase 1 or Phase 2 begins. |

## Independence and method

**Disclosure.** The spec, ADRs and findings register were produced in this same working session. To compensate, this review (a) verified every Pi SDK claim against the published packages rather than the spec's own text, (b) deliberately targeted the spec's untested assumptions, and (c) reports where the spec's author assumptions turned out wrong. Two did: the package names, and the claim that Pi's skill mechanism could load from a registry.

**What was inspected.**

| Source | How | Status |
|---|---|---|
| Repository `ai-research-platform` | Full file listing | Contains only the three docs and the v0.2 source. **No code, no dependencies, no Pi installed.** All "repository" findings are therefore about the documents. |
| npm registry | `npm view` on `@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-durable` and the legacy `@mariozechner/pi-agent-core` | Verified: all four at **1.5.2**, published **2026-11-10**, licence **MIT**, repo `earendil-works/pi`. Legacy `@mariozechner/*` names are **deprecated** ("please use @earendil-works/pi-agent-core instead"). |
| Pi 1.5.2 type declarations | Tarballs downloaded to the scratchpad and read (no code executed): `pi-agent-core` `agent.d.ts`, `types.d.ts`, `stream-fn.d.ts`; `pi-coding-agent` `core/sdk.d.ts`, `core/session-manager.d.ts`, `core/resource-loader.d.ts`, `core/skills.d.ts`, `core/extensions/types.d.ts`; `pi-ai` `models.d.ts`, `types.d.ts`, `utils/event-stream.d.ts`; `pi-durable` `README.md`, `index.d.ts`, `types.d.ts` | Verified: everything below marked **[Verified]** is read directly from these files. |
| Upstream docs | Root README, `packages/agent/README.md`, `packages/ai/README.md` (first ~40 KB verbatim), `coding-agent/README.md`, `docs/sdk.md`, `docs/sessions.md`, `docs/session-format.md`, `docs/custom-provider.md`, `docs/extensions.md` (first ~80 KB verbatim), `docs/skills.md`, `LICENSE` | Verified where quoted. |

**What was not verified.** Runtime behaviour (nothing was executed); behaviour of several `Agent` instances in one process (declarations show instance-scoped state and one process-global, `setDefaultStreamFn`, but this was not run); pi-ai provider-level retry and streaming details. Findings that rest on these are marked **[Assumption]**.

---

## 1. Verified Pi SDK capability matrix

This resolves findings-register item **F-25** (the biggest Phase 0 risk). Every row was read from the 1.5.2 declarations or upstream docs.

| Spec requirement | Pi fact | Verdict |
|---|---|---|
| AR-3.4 — run with **only** platform tools, no filesystem/shell tools | `pi-agent-core` `Agent` has **no built-in tools**; `initialState.tools: AgentTool[]` is caller-supplied. `pi-coding-agent` `createAgentSession` has `noTools: "all" \| "builtin"` ("disable the default built-in tools (read, bash, edit, write) but keep extension/custom tools"), plus `tools` allowlist and `excludeTools`. | **Supported** on both paths. |
| AR-3.3 — permission check before tool execution, independent of the LLM | `AgentOptions.beforeToolCall(context, signal) → { block?, reason?, terminate? }`: "Returning `{ block: true }` prevents the tool from executing. The loop emits an error tool result instead." `context.args` are "Validated tool arguments". | **Supported.** A single central authorisation hook is available in addition to per-tool checks. |
| AR-3.6 — deterministic scripted LLM provider for tests | `AgentOptions.streamFn: StreamFn` is **required**: `(model, context, options?) => AssistantMessageEventStream`. `pi-ai` exports `createAssistantMessageEventStream()` with `push(event)` / `end(result)`. | **Supported** as a first-class injection point, per `Agent` instance. |
| PR-3.6 — cancel a run | `agent.abort()`; `agent.signal`; the `AbortSignal` is passed to `AgentTool.execute(toolCallId, params, signal?, onUpdate?)`, to `beforeToolCall`, and to every `subscribe` listener. | **Supported.** |
| AR-2.3 — stream events to the worker | `agent.subscribe(listener)`; events `agent_start/end`, `turn_start/end`, `message_start/update/end`, `tool_execution_start/update/end`. `agent_end` listeners are awaited before the run is idle (`waitForIdle()`), so persistence inside a listener is covered by run settlement. | **Supported.** |
| PR-3.7 — token usage | `pi-ai` `AssistantMessage.usage.input/output/cost`. | **Supported.** |
| AR-3.2 — adapter that persists session state to PostgreSQL | `pi-coding-agent` `SessionManager`: "append-only trees stored in JSONL files", `private constructor()`, factories `create(cwd, sessionDir?)`, `open(path)`, `inMemory(cwd?, options?, entries?)`. **No pluggable storage interface.** `pi-agent-core`: `agent.state.messages: AgentMessage[]` is settable ("Assigning … copies the provided top-level array") and seedable via `initialState.messages`. | **Not supported as a Pi adapter.** Supported if the **platform** owns persistence of the `AgentMessage[]` transcript (see R-02). |
| AR-5.3 — load skills from the registry | `pi-coding-agent` skills are directory-based: `loadSkillsFromDir({dir})`, `Skill { name, description, filePath, baseDir }`. `formatSkillsForPrompt(skills, fileReadTool?: "read" \| "bash" \| "indirect")`: the prompt lists name/description/path and **the model reads SKILL.md on demand via the read tool**. | **Not supported as assumed.** The spec's AR-5.3 assumption is wrong; see R-03. |
| Phase 0 — licence | MIT (LICENSE file and all package metadata). | **Cleared.** |
| AP-02 — "Pi Agent SDK" | Four candidate packages with very different footprints; see R-01. | **Ambiguous in the spec.** |
| Durability (ADR-008 hand-rolled) | `pi-durable` 1.5.2: "**Experimental.** The API changes without notice." Storage backends: Memory, IndexedDB, SQLite, JSONL, Cloudflare DO. **No PostgreSQL.** "One process writes a storage at a time; there is no cross-process locking." | ADR-008's decision to build durability on PostgreSQL + Redis Streams rather than adopt a Pi facility is **correct** for this platform. Do not adopt `pi-durable` in the MVP. |

Also verified, relevant to security: the root README states Pi "does not include a built-in permission system … it runs with the permissions of the user and process that launched it." Extensions "run inside the Pi process with the same operating-system permissions."

---

## 2. Findings

Severity: **Critical** = cannot proceed / fundamental flaw. **High** = would produce a defect in a core acceptance criterion or a security hole if built as written; must be fixed before the affected phase. **Medium** = design gap or inconsistency to close in Phase 0 deliverables. **Low** = precision or housekeeping.

No Critical findings. The design is sound and the Pi dependency is feasible; the High findings are specification gaps that are cheap to fix now and expensive later.

### A. Architecture correctness and Pi integration

#### R-01 — The spec does not say *which* Pi package is the runtime, and the two candidates imply different architectures
- **Severity:** High · **[Verified]**
- **Evidence:** spec AR-1 ("Pi Agent SDK for the agent runtime"), AR-3.1, AR-3.2; v0.2 §3, §5.2; Modules table (`agent-runtime`, `skill-registry`). Pi: `pi-coding-agent` `CreateAgentSessionOptions` defaults — `cwd` ("Default: process.cwd()"), `agentDir` ("Default: ~/.pi/agent"), `modelRuntime` ("Defaults to a runtime using agentDir/auth.json and models.json"), `sessionManager` ("Default: SessionManager.create(cwd)" — JSONL files), `settingsManager` (file-backed), built-in `read, bash, edit, write`. `pi-agent-core`: bare loop, caller-supplied tools, required `streamFn`, in-memory state.
- **Problem and impact:** `pi-coding-agent` is a single-user, cwd-and-home-directory-centred coding agent. Hosting it per workbench means neutralising file-based settings, auth, sessions, skills and built-in tools on every run, and the `agent-runtime` and `skill-registry` module boundaries differ depending on the choice. Leaving this open makes Phase 0's component-architecture and data-model deliverables unwritable and risks Phase 2 inheriting a filesystem-shaped runtime inside a multi-tenant worker.
- **Recommended change:** Pin AP-02/AR-1 to **`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`** as runtime dependencies. `pi-coding-agent` is reference material only (its `formatSkillsForPrompt` XML format may be copied). The `agent-runtime` module constructs one `Agent` per run with `initialState.{model, systemPrompt, tools, messages}`, a per-run `streamFn`, `beforeToolCall` for central authorisation, and `subscribe` for event fan-out. Record as **ADR-012** and in `docs/architecture/pi-integration.md`. Replace every `@mariozechner/*` reference with `@earendil-works/*` and pin exact versions.

#### R-02 — The session persistence model is lossy; resume and `worker_lost` recovery break as specified
- **Severity:** High · **[Verified]** (Pi facts) + **[Verified]** (spec text)
- **Evidence:** spec AR-9.3 `messages`: "Only *completed* assistant messages are stored"; `tool_executions`: "These rows are the persisted 'significant tool events'"; PR-3.5 (resume "with full message history"); AR-6.5a (`worker_lost`); ADR-008 ("PostgreSQL holds … run status, completed messages and significant tool events"). Pi: the only restore path is `agent.state.messages = AgentMessage[]` / `initialState.messages`; an `AgentMessage` transcript contains assistant messages with `toolCall` blocks **and** separate tool-result messages; `SessionManager` has no storage interface.
- **Problem and impact:** (a) The spec's `messages(role, content)` plus `tool_executions` split is not round-trippable into the `AgentMessage[]` Pi needs to continue a conversation. Resume (AC-03) would either lose tool context or require a bespoke reconstruction that drifts from Pi's message format. (b) An assistant message that contains tool calls is "completed" at `message_end`, *before* its tool results exist. Persisting it there and then losing the worker leaves a transcript ending in dangling tool calls; providers reject the next request. (c) Nothing says what the user-facing `messages` table is *for* once the transcript exists.
- **Recommended change:** Make the **Pi `AgentMessage[]` transcript the authoritative session state**, stored as JSONB in PostgreSQL and appended **per turn at `turn_end`** (which carries the tool results), never at `message_end`. Seed `initialState.messages` from it on resume. Keep `messages` as a derived, user-facing projection (or drop it). On `worker_lost`, either drop the incomplete turn or append synthetic error tool results for every dangling `toolCall` before the next prompt. Specify this in `data-model.md` and amend ADR-008's "completed messages" wording. Pi's `agent_end` listener await (`waitForIdle`) is the right hook for the final commit.

#### R-03 — AR-5.3's assumption about Pi skills is wrong; skills need a different delivery mechanism
- **Severity:** Medium · **[Verified]**
- **Evidence:** spec AR-5.1–5.3, PR-2.4; Pi `core/skills.d.ts` (`loadSkillsFromDir`, `Skill.filePath`, `formatSkillsForPrompt(…, fileReadTool)`), `docs/skills.md` ("adds each skill's name, description, and path to the system prompt. It does not add the full instructions"); AR-3.4 disables the `read` tool that Pi relies on.
- **Problem and impact:** With built-in tools disabled, the model has no way to read `SKILL.md` from a path, so Pi's skill mechanism is inert. The platform's `read_file` reads *workbench* files, not skill bundles.
- **Recommended change:** The platform renders enabled skills itself. Simplest: inject each enabled skill's full `SKILL.md` body into the system prompt (bounded: cap on count and total size, enforced when enabling). Alternative if skills are large: a `read_skill(skill_id)` platform tool plus `formatSkillsForPrompt(…, "indirect")`-style listing. Map the Agent Skills `allowed-tools` frontmatter to the spec's "required tools" check (PR-2.4). Remove the dependency on `pi-coding-agent`'s loader. Amend AR-5.3.

#### R-04 — `run_code` is a Job but has no asynchronous tool surface; the spec is internally inconsistent
- **Severity:** Medium · **[Verified]** (spec text)
- **Evidence:** PR-8.4 ("`run_code` runs as a Job, so it has status, timeout and cancellation"); AR-4.2 (tool list: `run_code` only — no `get_code_status`/`get_code_results`, unlike simulation which has three tools); AR-6.6 (`sandbox_execution` job type); Modules table (`run_code` handler in `tool-registry`, Sandbox Manager in `job-worker`).
- **Problem and impact:** Either the tool blocks until the job finishes (then the agent run and Pi tool call stay open for the whole sandbox run, and the tool timeout must bound the job) or it returns a job ID (then the agent has no tool to poll it). Unstated, this will be decided ad hoc in Phase 5.
- **Recommended change:** Make `run_code` **synchronous from the agent's view**: the tool enqueues the job, awaits completion with `toolTimeout ≤ jobTimeout`, forwards Pi's `AbortSignal` to job cancellation, and returns outputs/log references. Keep simulation asynchronous as specified (GPU runs are long). State both patterns explicitly in AR-4.

#### R-05 — The cancel path from API to worker, and the "one active run" rule, have no mechanism
- **Severity:** Medium · **[Assumption]** (mechanism), **[Verified]** (gap in spec)
- **Evidence:** PR-3.3, PR-3.6, AR-2.3, API `POST /agent-runs/{id}/cancel`, AR-6.3.
- **Problem and impact:** The API process does not hold the `Agent`; something must deliver the cancel to the worker that does, and a `queued` run must be prevented from starting. Two concurrent `POST /messages` can both pass an application-level "no active run" check.
- **Recommended change:** `agent_runs.cancel_requested_at` as the authoritative flag, plus a Redis pub/sub notification keyed by run ID that the worker subscribes to and translates into `agent.abort()`; the worker also checks the flag at start and before each tool call (`beforeToolCall` → `block`). Enforce "one active run per session" with a partial unique index on `agent_runs(session_id) WHERE status IN ('queued','running')`.

#### R-06 — No context-window policy
- **Severity:** Medium · **[Verified]** (gap); Pi facts **[Verified]**
- **Evidence:** spec has only AR-3.7 (bounded tool results). Pi `pi-agent-core` README: "transformContext: Prune old messages, inject external context" — a hook, not a policy; `Model.contextWindow` is known; no compaction in agent-core.
- **Problem and impact:** Long sessions will exceed the model's context and fail with provider errors mid-run, with no defined user experience or accounting.
- **Recommended change:** MVP policy decision (owner): **fail fast** with a structured `context_exceeded` error and a suggestion to start a new session, using `usage` to show consumption; or a sliding window via `transformContext`. Recommend fail-fast for the MVP (simplest, no silent context loss in a traceability-focused product).

#### R-07 — The model catalogue must carry the fields pi-ai requires
- **Severity:** Low · **[Verified]**
- **Evidence:** spec AR-9.3 `model_catalog` ("provider, model ID, approval status, secret reference"); pi-ai `BaseModel`/`Model`: `id, name, api, provider, baseUrl, input, cost, reasoning, contextWindow, maxTokens` (+ optional `thinkingLevelMap`, `promptCache`, `compat`).
- **Recommended change:** Store a complete pi-ai `Model` object (JSONB) per catalogue entry, validated against pi-ai's type; the secret reference stays separate.

#### R-08 — Pi defaults that must be set explicitly in a multi-tenant worker
- **Severity:** Low · **[Verified]**
- **Evidence:** `agent.d.ts`: `setDefaultStreamFn` (process-global fallback); `identity` ("merged … over `DEFAULT_AGENT_IDENTITY` ({ attribution: PI_ATTRIBUTION }). Pass `{ attribution: null }` to send no attribution headers"); `toolExecution` default `"parallel"`; `sessionId` "forwarded to providers for cache-aware backends".
- **Recommended change:** Never call `setDefaultStreamFn`; pass `streamFn` per `Agent`. Decide `identity.attribution` (enterprise policy). Set `executionMode: "sequential"` on `write_file`, `run_simulation`, `run_code` so two tool calls in one assistant message cannot race on the same path. Map `sessionId` to the platform session ID. Put these in `pi-integration.md`.

#### R-09 — SDK churn risk
- **Severity:** Low · **[Verified]**
- **Evidence:** 1.5.2 published 2026-11-10 (three days before this review); legacy scope deprecated in 2026; `pi-durable` "API changes without notice".
- **Recommended change:** Pin exact versions; keep all Pi types behind the `agent-runtime` module (already planned); add a Phase 0 note that upgrades are deliberate events with a re-run of the agent integration suite.

### B. Data consistency

#### R-10 — Lineage across a workbench boundary contradicts the not-found rule
- **Severity:** Medium · **[Verified]** (spec text)
- **Evidence:** AR-11.3 ("Authorisation failures on resources the caller can't see return not-found so existence isn't leaked") vs PR-9.6 ("existing lineage records stay, but content behind them returns 'access denied'"), PR-5.4 (`copied_from` edge into another workbench), AC-10.
- **Problem and impact:** A lineage query from workbench B legitimately reaches a node in workbench A (a copied-from source, a revoked shared input). Returning 404 for the edge breaks AC-10's "trace to exact inputs"; returning names/paths leaks A's structure.
- **Recommended change:** Lineage responses include inaccessible nodes as **redacted stubs** (entity type + opaque ID + checksum, no name/path/content), never omitted and never 404. Content fetches on those IDs follow AR-11.3. State this in AR-10 and the lineage API.

#### R-11 — Pack lifecycle wording and compression granularity
- **Severity:** Low · **[Verified]** (spec text)
- **Evidence:** "Storage behaviour → Pack lifecycle": "moves the versions from `staged` to `packed` in a single transaction and deletes their staged bytes" vs the crash case "packed metadata that's already authoritative, with leftover staged bytes"; "building the pack (compressing if configured)" vs AR-8.10 "packed entries are read with ranged GETs".
- **Recommended change:** State the two-step explicitly: (1) transaction flips state and records pack entries; (2) a separate idempotent cleanup deletes staged bytes. Require **per-entry** compression (or none in the MVP — recommended) so ranged reads work; whole-pack compression is incompatible with ranged GET.

#### R-12 — Version number allocation must be serialised per file
- **Severity:** Low · **[Verified]** (gap)
- **Evidence:** PR-4.4 (UI sends base version), AR-4.2 (`write_file` has no base version), AR-9.3 `file_versions`.
- **Recommended change:** Allocate `version` under a row lock on `files` and enforce `UNIQUE(file_id, version)`; two agent runs writing the same path produce versions N+1 and N+2, never a conflict error.

#### R-13 — `storage_objects.workbench_id` should be required for all objects
- **Severity:** Low · **[Verified]** (spec text)
- **Evidence:** AR-9.3 `storage_objects` ("workbench ID (required for packs)").
- **Recommended change:** Required for standalone objects too; ADR-004 isolation then holds uniformly and per-workbench storage accounting is trivial.

### C. Security

#### R-14 — Renderable HTML (and SVG) served from the API origin is a stored-XSS path that bypasses the iframe sandbox
- **Severity:** High (would be Critical in an implementation; cheap to fix now) · **[Verified]** (spec text) + **[Assumption]** (deployment shares cookies between app and API origins — the spec does not say otherwise)
- **Evidence:** PR-4.3 — the separate content origin is **[P] "defence in depth"**, i.e. optional; API constraints — "Requests for HTML content intended for preview are served from the content origin", but `GET /api/v1/files/{id}/content`, version content, and **download-link redemption** (AR-11.6) are unconstrained; PR-4.6 ("Files of any other type can be stored and downloaded") — SVG can carry scripts; AC-05 tests only the iframe.
- **Problem and impact:** A user who opens a content or download URL directly (or whose browser renders a download inline) executes attacker-uploaded HTML/SVG in the API origin with the viewer's credentials — full in-app account compromise. PR-4.3 [C] ("never runs with application privileges") is violated by a path AC-05 doesn't test.
- **Recommended change (mandatory, not defence-in-depth):** (1) The API origin serves file bytes **only** with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`. (2) Rendered previews of HTML come **only** from a separate content origin (distinct origin, no cookies, short-lived token in the URL) with `Content-Security-Policy: sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'`, inside `<iframe sandbox="">`. (3) SVG is treated as HTML for these purposes. (4) Add to AC-05: navigating directly to a content/download URL for an HTML fixture does not execute script and is downloaded, not rendered. Promote PR-4.3's [P] to [D] and record in ADR-010's consequences.

#### R-15 — The threat model is implied, not stated: the agent worker is a fully credentialed process executing LLM-chosen calls
- **Severity:** Medium · **[Verified]** (Pi), **[Verified]** (gap in spec)
- **Evidence:** AR-3, AR-13, Modules table (agent-worker runs tools in-process via the trusted storage adapter); Pi README: "Pi does not include a built-in permission system … runs with the permissions of the user and process that launched it."
- **Problem and impact:** Prompt injection via file contents is a certainty in a research platform that reads arbitrary CSV/Markdown. The design is actually sound (platform-defined tools only, on-behalf-of permissions, `beforeToolCall`), but nothing states the invariant, so a future "convenience" shell or filesystem tool would silently collapse the boundary.
- **Recommended change:** `security-boundaries.md` (Phase 0 deliverable) states: LLM output is untrusted input; the **tool surface is the security boundary**; no tool may expose the worker's filesystem, shell, network or credentials; every tool call passes the central authorisation module in `beforeToolCall` *and* validates inside the tool; the user identity in the job payload is verified against the session owner at run start; Redis and the queue are on an internal network and stream keys are never exposed. Add a regression test that the registered tool set equals the allowlist.

#### R-16 — Sandbox isolation on Compose puts a host-root-equivalent socket in the same process as DB and S3 credentials; AC-13 proves only the dev runtime
- **Severity:** Medium · **[Verified]** (spec text) + **[Assumption]** (Docker socket is the Compose mechanism; the spec leaves it to Phase 0)
- **Evidence:** AR-7.4–7.5; Modules "[P] The Sandbox Manager lives in the job-worker"; AC-13 ("Adversarial fixtures can't reach … the host or secret environment variables"); findings F-08.
- **Problem and impact:** If the job-worker mounts the container-runtime socket, a sandbox escape or a job-worker bug has both the host and every platform credential. AC-13 passing on plain Docker says little about the hardened production runtime.
- **Recommended change:** Even in Compose, run the Sandbox Manager as **its own container** holding the runtime socket and *no* DB/S3 credentials; it receives input bytes and returns output bytes over an internal API to the job-worker, which alone commits them. Scope AC-13 to "the configured runtime" and add a Phase 6 gate that re-runs AC-13 on the IT-approved runtime. This is cheaper to do now than to split later.

#### R-17 — No service-to-service authentication for the Simulator Service
- **Severity:** Medium · **[Verified]** (gap)
- **Evidence:** AR-12.5–12.6, "Simulator Service contract" section — request, status, cancel, results, errors, version; nothing about authentication or network placement.
- **Recommended change:** The contract requires a bearer credential (shared secret from the secret store) or mTLS, and network policy restricts the Simulator Service to the job-worker. The Mock Simulator implements the same check so the contract suite (AC-14) covers it.

#### R-18 — Minor hardening gaps
- **Severity:** Low · **[Verified]** (gaps)
- **Evidence:** AR-13.2 (dev auth "can't be enabled in production configuration" — no mechanism); AR-11.6 (download tokens — no binding stated).
- **Recommended change:** The API refuses to start when `AUTH_MODE=dev` and the production flag is set. Download tokens are bound to (user, file version, expiry), are single-use, and are logged by hash only.

### D. Implementation feasibility

#### R-19 — Agent configuration versioning across three tables cannot be atomic (needs owner approval: touches [C] tables)
- **Severity:** Medium · **[Verified]** (spec text)
- **Evidence:** PR-2.3 ("Every change creates a new immutable version, and each agent run records the version it used"); AR-9.2 lists `agent_configs(version)`, `tool_configs(enabled)`, `skill_configs(version)` as separate core tables from v0.2 §7.1.
- **Problem and impact:** A "config version" that a run records must snapshot model + tools + skills together; with three independently mutated tables it cannot, and reproducing "exactly how a past answer was produced" (user story 13, AC-02) fails.
- **Recommended change:** One immutable **`agent_config_versions`** row per change, holding the full snapshot as JSONB (model ref, enabled tool IDs/versions, enabled skill IDs/versions, parameters); `workbenches.current_agent_config_version_id` points at it. `tool_configs`/`skill_configs` become either projections or are dropped. This changes confirmed v0.2 tables — **owner decision**.

#### R-20 — The Simulator Service contract's source of truth must be language-neutral
- **Severity:** Medium · **[Verified]** (spec text)
- **Evidence:** Modules table — `shared-types` "Simulator Service contract types"; AR-12.3–12.5 (mock in Python, real in Python/JAX); AC-14 (one contract suite runs against both).
- **Problem and impact:** If TypeScript types are the source, the Python implementations have nothing to validate against, and AC-14 degrades to "the TS client happens to work".
- **Recommended change:** The contract is an **OpenAPI document** owned by the platform; `shared-types` are generated from it; the contract suite validates responses against the schemas; both simulators are built against the OpenAPI file.

#### R-21 — Phase 2 cannot deliver file tools or attachments; say so
- **Severity:** Low · **[Verified]** (spec text)
- **Evidence:** Phasing table — Phase 2 "tool and skill registry … persistent sessions"; PR-3.4 (attachments committed as files) and AR-4.2 file tools depend on the Unified File API (Phase 3).
- **Recommended change:** Phase 2's tool registry ships with a mock tool only; `list_files/read_file/write_file/search_files` and chat attachments land in Phase 3. Phase 2 exit criterion already allows this.

#### R-22 — CI feasibility for AC-12/AC-13
- **Severity:** Low · **[Assumption]**
- **Evidence:** AC-12 ("clean machine with only Docker installed"), AC-13 (sandbox).
- **Recommended change:** Phase 0 confirms the CI runners provide a container runtime (Docker socket or DinD). If not, AC-13 runs on a dedicated runner.

### E. Testability

#### R-23 — Testing Decisions forbid what two acceptance checks require
- **Severity:** Low · **[Verified]** (spec text)
- **Evidence:** Testing Decisions: tests "never reach into internals such as table rows … except to *inject faults*"; AC-03 "PostgreSQL contains no per-token rows"; AC-06 "a deliberate attempt to insert a cross-workbench pack entry is rejected by the database".
- **Recommended change:** Permit **read-only invariant assertions** through a test-only inspector (and the single schema-constraint probe in AC-06). Keep the prohibition on asserting *how* results are produced.

#### R-24 — AC-07 and AC-11 need named test hooks; AC-07 should also kill a real process once
- **Severity:** Low · **[Verified]** (spec text)
- **Evidence:** AC-07 ("service interruption during packing" verified by in-process fault injection); AC-06/AC-10 need packing to be triggered on demand; AC-11 needs a job held in `queued` while a grant is revoked.
- **Recommended change:** The storage module exposes `runPackJobNow(workbenchId)` and fault-injection points as test-only entry points; the queue exposes pause/resume for tests; add one Compose-level test that SIGKILLs the job-worker mid-pack and asserts AC-07 after restart.

#### R-25 — Positive: the scripted LLM provider is a supported construction, not a hack
- **Severity:** — (positive, **[Verified]**)
- **Evidence:** `streamFn` is a required `Agent` option; `createAssistantMessageEventStream()` with `push()`/`end()`; event vocabulary `text_delta`, `toolcall_start/delta/end`, `done`.
- **Note:** The scripted provider should be a small fixture DSL ("say X; call tool T with args A; then say Y") that emits those events. No mocking framework is needed, consistent with ADR-006.

---

## 3. Prioritised required changes

Ordered by gate. All are specification changes; none is code.

| # | Finding | Change | Gate |
|---|---|---|---|
| 1 | R-01 | Pin AP-02 to `pi-agent-core` + `pi-ai`; ADR-012; fix package names; `pi-integration.md` | **Phase 0 exit** |
| 2 | R-02 | Pi `AgentMessage[]` transcript (JSONB, appended at `turn_end`) is authoritative session state; `messages` is a projection; define `worker_lost` transcript repair; amend ADR-008 wording | **Phase 0 exit** (needed by Phase 2) |
| 3 | R-14 | API origin serves bytes as attachment/nosniff/CSP-sandbox only; HTML/SVG previews only from a separate content origin; promote to [D]; extend AC-05 | **Phase 0 exit** (needed by Phase 1 and Phase 3) |
| 4 | R-03 | Platform-rendered skills (inline SKILL.md or `read_skill`); amend AR-5.3; map `allowed-tools` | Phase 0 deliverable |
| 5 | R-19 | Single immutable `agent_config_versions` snapshot (owner approval) | Phase 0 deliverable (`data-model.md`) |
| 6 | R-15 | Threat-model statement in `security-boundaries.md`; tool-allowlist regression test | Phase 0 deliverable |
| 7 | R-16 | Sandbox Manager as its own credential-less container even in Compose; scope AC-13; Phase 6 re-run gate | Phase 0 deliverable (`component-architecture.md`) |
| 8 | R-05 | Cancel mechanism; partial unique index for one active run | Phase 0 deliverable (`data-model.md`, API) |
| 9 | R-04 | `run_code` synchronous-await pattern; both tool patterns stated in AR-4 | Phase 0 deliverable |
| 10 | R-20 | OpenAPI as Simulator Service contract source of truth; generated TS types | Phase 0 deliverable |
| 11 | R-10 | Lineage redacted stubs rule | Phase 0 deliverable (API) |
| 12 | R-17 | Simulator service-to-service auth + network policy in the contract | Phase 0 deliverable |
| 13 | R-06 | Context-window policy (recommend fail-fast) | Owner decision, before Phase 2 |
| 14 | R-07, R-08, R-09 | Catalogue carries pi-ai `Model`; explicit Pi defaults; version pinning | Phase 2 |
| 15 | R-11, R-12, R-13 | Pack two-step wording; per-entry/no compression; serialised version allocation; `workbench_id` required everywhere | Phase 3 |
| 16 | R-21, R-22 | Phase 2 tool scope note; CI runtime check | Phase 0 / Phase 2 |
| 17 | R-18 | Dev-auth kill switch; download-token binding | Phase 2 / Phase 5 |
| 18 | R-23, R-24 | Testing Decisions amendment; named test hooks; one SIGKILL test | Phase 2 / Phase 3 |

---

## 4. Open questions requiring product-owner decisions

New from this review:

1. **Pi package (R-01).** Confirm `pi-agent-core` + `pi-ai` as the runtime, with `pi-coding-agent` excluded from the dependency graph. AP-02 is [C] as "Pi Agent SDK", so this is a clarification of a confirmed item.
2. **Agent config snapshot (R-19).** Approve replacing the separate `tool_configs`/`skill_configs` tables (v0.2 §7.1, [C]) with a single immutable `agent_config_versions` snapshot.
3. **`run_code` shape (R-04).** Synchronous-await tool (recommended) or asynchronous with companion status/result tools.
4. **Context-window policy (R-06).** Fail fast with `context_exceeded` (recommended) or sliding-window truncation.
5. **Lineage visibility across workbenches (R-10).** Redacted stubs (recommended) or omission of inaccessible nodes (which weakens AC-10).
6. **Sandbox acceptance (R-16).** May the MVP accept AC-13 on the Compose/Docker runtime, with a mandatory re-run on the hardened runtime as a Phase 6 gate?
7. **Provider attribution (R-08).** Should requests to LLM providers carry Pi's default attribution headers, or `{ attribution: null }`?

Still pending from the findings register (unchanged by this review): **F-07** (drop background compaction from the MVP), **F-15** (generalise "Generated Recipe"), **F-50** (define "security boundary"), **F-56** (grantee types, owner-only granting, derived copies after revocation), **F-55/F-57/F-59** (job re-check on revocation, static-only HTML reports, viewers cannot use chat). External: **F-05/F-51** (unpackable-file fallback), **F-08** (sandbox runtime), **F-29** (SSO protocol), **F-34** (PostgreSQL PITR approval).

---

## 5. Recommendation

**APPROVE WITH CHANGES.**

- The architecture is coherent and the hardest dependency, Pi, is **verified feasible** on every axis the spec needs: platform-only tools, pre-execution authorisation hook, abort with signal propagation, streaming events, injectable scripted provider, usage accounting, MIT licence. The decision in ADR-008 to own durability in PostgreSQL + Redis Streams is vindicated by the state of `pi-durable` (experimental, no PostgreSQL backend).
- Two of the spec's Pi assumptions were wrong (package identity; registry-loaded skills) and one core persistence model is lossy. All three are fixable on paper in Phase 0, which is precisely the phase the spec reserves for architecture validation.
- One security omission (R-14) must become mandatory text before any UI or storage code exists.
- Nothing found is Critical, and nothing requires reopening the approved ADR-001 to ADR-011 decisions; ADR-008 needs a wording amendment (completed turns, not completed messages) and ADR-010 gains a consequence.

**Phase 0 may begin immediately.** Phase 1 and Phase 2 must not begin until required changes 1–3 are in the specification and the Phase 0 documents (`pi-integration.md`, `component-architecture.md`, `data-model.md`, `security-boundaries.md`) incorporate items 4–12.
