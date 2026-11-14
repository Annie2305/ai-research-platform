# Review Resolution Matrix — v0.3 Architecture Review → Spec v0.4

| | |
|---|---|
| **Review** | [architecture-review.md](./architecture-review.md) (findings R-01 to R-25, **unchanged**) |
| **Resulting spec** | [ai-research-platform-spec.md v0.4](../specs/ai-research-platform-spec.md) |
| **Date** | 2026-11-13 |
| **Inputs** | Owner decisions A–F and the approval with edits (RA-01 conditions), 2026-11-13 |

**Status definitions:**
- **Resolved:** the specification and contracts have been updated, and the finding's problem no longer exists on paper.
- **Accepted Risk:** the design was changed, but a residual risk is knowingly accepted, with an owner and controls.
- **Deferred:** the finding isn't addressed yet and is scheduled.
- **Requires Decision:** the technical handling is specified, but a product or enterprise decision is outstanding.

**Pi claims re-verified.** The review's Pi claims were re-checked against the npm registry and the 1.5.2 declarations before any change was made. All held. Three more verified facts were used: `turn_end { message, toolResults }`, pi-ai's `isContextOverflow`, and `AgentTool.replay`.

## Summary

| Severity | Total | Resolved | Accepted Risk | Deferred | Requires Decision |
|---|---|---|---|---|---|
| High | 3 | 3 | 0 | 0 | 0 |
| Medium | 10 | 9 | 1 (R-16) | 0 | 0 |
| Low | 11 | 9 | 0 | 1 (R-22) | 1 (R-08) |
| Positive (no severity) | 1 | 1 | 0 | 0 | 0 |
| **Total** | **25** | **22** | **1** | **1** | **1** |

## Matrix

### R-01 — Which Pi package is the runtime

| | |
|---|---|
| **Severity** | High |
| **Status** | **Resolved** |
| **Changed** | ADR-012 (new); [pi-integration.md §1–§4](./pi-integration.md); spec AP-02 note, AR-1, AR-3.1, AR-3.2, AR-3.8; [component-architecture.md §2](./component-architecture.md) |
| **Explanation** | The runtime is pinned to `@earendil-works/pi-agent-core`, `pi-ai` and `pi-schema` **1.5.2** (verified on npm: MIT, published 2026-11-10; legacy names deprecated). `pi-coding-agent` and `pi-durable` are excluded. Only `agent-runtime` imports Pi, enforced by lint. |
| **Remaining risk / dependency** | Runtime assumptions S-1a to S-1d (concurrency, JSONB round-trip, overflow detection, abort in tools) must pass in Phase 2. |

### R-02 — Lossy session persistence

| | |
|---|---|
| **Severity** | High |
| **Status** | **Resolved** |
| **Changed** | ADR-013 (new; supersedes ADR-008 in part); ADR-008 status line; [pi-integration.md §6](./pi-integration.md); [data-model.md §4](./data-model.md) (`session_transcript_entries`, `messages` view); spec AR-2.3a, AR-3.10, PR-3.5, AR-9.2; AC-03, AC-16(b) |
| **Explanation** | The complete Pi `AgentMessage` transcript is authoritative. Assistant entries are provisional at `message_end`, and the turn is committed at `turn_end` (verified payload carries `toolResults`). Interrupted turns are repaired idempotently, using synthetic tool results from `tool_executions` plus a `platform_interruption` entry. Tool calls, tool results and interrupted turns are all kept. |
| **Remaining risk / dependency** | S-1b (JSONB round-trip of `AgentMessage`), Phase 2. |

### R-03 — Pi skills assumption wrong

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-021 (new); [pi-integration.md §7](./pi-integration.md); spec AR-5.3, PR-2.4; data-model §3 `skills` |
| **Explanation** | Skills are rendered by the platform: full `SKILL.md` and text resources are inlined into the system prompt from the snapshot. `allowed-tools` is the required-tools list. Caps are enforced when a snapshot is saved. Pi's loader isn't used. |
| **Remaining risk / dependency** | Decision D-07 (caps, text-only resources). Large skill libraries would need a future `read_skill` tool. |

### R-04 — `run_code` had no async tool surface

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-015 (new; supersedes ADR-002 in part); [agent-tools.md#run_python](../api/agent-tools.md#run_python); spec PR-8, AR-4.5, AR-6.5b; AC-15, AC-16 |
| **Explanation** | `run_python` waits for completion from the agent's point of view, over an asynchronous `python_execution` job (owner decision C). Tool timeout = queue budget + job timeout + collection margin, which is always greater than the job timeout. Cancellation propagates through the `AbortSignal` to the job and then the Sandbox Manager. There's no asynchronous Python tool in the MVP, but the job model allows one later. |
| **Remaining risk / dependency** | Decision D-03 (limit and timeout values). |

### R-05 — No cancel mechanism or one-active-run enforcement

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-022 (new); [component-architecture.md §4.2](./component-architecture.md); [data-model.md §4, §6](./data-model.md) (`cancel_requested_at`, partial unique index); spec PR-3.3, PR-3.6, AR-6.7; OpenAPI `cancelAgentRun`, `cancelJob`; AC-16(a, f, g) |
| **Explanation** | Cancellation is authoritative in PostgreSQL. Redis pub/sub accelerates it, polling is the fallback, and `beforeToolCall` blocks new calls. One active run per session is a partial unique index. |
| **Remaining risk / dependency** | Decision D-06 (an agent cancel doesn't cancel submitted simulations). |

### R-06 — No context-window policy

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-019 (new); [pi-integration.md §6.4](./pi-integration.md); spec PR-3.8, AR-3.11; OpenAPI `context_exceeded`; AC-18 |
| **Explanation** | Fail fast (owner decision F): an admission check, plus runtime detection with pi-ai's `isContextOverflow` (verified). No truncation. |
| **Remaining risk / dependency** | S-1c: overflow detection verified for each approved provider. |

### R-07 — Catalogue lacks pi-ai `Model` fields

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | [data-model.md §3](./data-model.md) (`model_catalog_entries.pi_model`); pi-integration §4; OpenAPI `registerCatalogModel` |
| **Explanation** | The catalogue stores a complete pi-ai `Model`, validated against the 1.5.2 type. The secret reference is held separately. |
| **Remaining risk / dependency** | None. |

### R-08 — Pi defaults to set explicitly

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Requires Decision** |
| **Changed** | [pi-integration.md §4, §4.1](./pi-integration.md); spec AR-3.6, AR-3.8, AR-3.9; AC-12 |
| **Explanation** | Applied: one `Agent` per run, `setDefaultStreamFn` never called, `toolExecution: "sequential"`, `replay` declared per tool, `sessionId` mapped. Attribution is a **required** configuration value with no implicit default; Compose and CI use `none`. |
| **Remaining risk / dependency** | **D-01:** the enterprise policy for provider attribution headers. This blocks production LLM use, not the MVP. |

### R-09 — SDK churn

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | [pi-integration.md §2, §10](./pi-integration.md) (pinning rule, change log); ADR-012 |
| **Explanation** | Exact version pins and a committed lockfile. Upgrades are deliberate and re-run the agent suite. |
| **Remaining risk / dependency** | None beyond upgrade discipline. |

### R-10 — Lineage across a workbench boundary vs the not-found rule

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-020 (new); [data-model.md §7](./data-model.md); OpenAPI `LineageNodeRedacted`; spec AR-10.6, PR-9.6; AC-11, AC-17 |
| **Explanation** | Inaccessible nodes are returned as redacted references (entity type and a per-viewer HMAC key only), never expanded. **This deviates from the review's recommendation, as the owner decided:** no checksum is exposed, and no raw ID either. |
| **Remaining risk / dependency** | The HMAC key needs rotation and management (`LINEAGE_REDACTION_KEY`) in the Phase 6 secrets work. |

### R-11 — Pack lifecycle wording and compression

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | Spec AR-8.2, AR-8.6, Storage behaviour → Pack lifecycle; [data-model.md §9](./data-model.md) |
| **Explanation** | A two-step commit (state flip and entries, then separate idempotent cleanup). No compression in the MVP, so ranged reads work. |
| **Remaining risk / dependency** | Enabling compression later needs per-entry compression. |

### R-12 — Version allocation

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | [data-model.md §5](./data-model.md); spec AR-8.18; AC-04 |
| **Explanation** | A row lock on `files`, plus `UNIQUE(file_id, version)`. Concurrent writers get N+1 and N+2. |
| **Remaining risk / dependency** | None. |

### R-13 — `storage_objects.workbench_id` required everywhere

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | [data-model.md §5](./data-model.md) (`storage_objects`, `standalone_entries`); spec AR-8.14 |
| **Explanation** | NOT NULL on every object, with composite FKs for both packs and standalone objects. |
| **Remaining risk / dependency** | None. |

### R-14 — Stored XSS via the API origin

| | |
|---|---|
| **Severity** | High |
| **Status** | **Resolved** |
| **Changed** | ADR-017 (new; extends ADR-010); [security-boundaries.md §5, §7](./security-boundaries.md); OpenAPI `FileBytes` response, `createPreviewToken`, `/p/{token}`; spec PR-4.1, PR-4.3, AR-11.7; AC-05 |
| **Explanation** | **Mandatory:** the API origin serves bytes only as attachments, with `nosniff` and `CSP: sandbox`, and active types as `application/octet-stream`. HTML, SVG, PNG and JPEG previews come only from a cookie-less content origin with re-authorised tokens and a script-free CSP sandbox. SVG is treated as active content. Markdown renders with raw HTML disabled, and PDF with scripting off. AC-05 adds direct-navigation, SVG, disguised-type, Markdown and PDF fixtures. |
| **Remaining risk / dependency** | **D-08:** a production content-origin domain (separate registrable domain), needing IT and Security. Compose uses a separate port, acceptable only because of the CSP sandbox (documented). |

### R-15 — Implicit threat model

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | [security-boundaries.md §1–§3](./security-boundaries.md) (trust model, invariants I-1 to I-8, credential matrix); spec AR-13.6, AR-3.4; [agent-tools.md](../api/agent-tools.md) (allowlist test) |
| **Explanation** | LLM output, files and code are untrusted. The tool surface is the boundary. Authorisation happens twice. The 8-tool allowlist is enforced by a regression test. |
| **Remaining risk / dependency** | None. |

### R-16 — Sandbox Manager co-located with credentials

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Accepted Risk** |
| **Changed** | ADR-016 (new); [security-boundaries.md §3, §4, §8](./security-boundaries.md) (**RA-01**); [component-architecture.md §1, §3](./component-architecture.md); spec AR-7.4 to AR-7.7, AR-2.1; AC-12, AC-13 |
| **Explanation** | **The design is resolved:** a dedicated `sandbox-manager` container, even in Compose, holds the runtime socket and **no** DB, S3, Redis, LLM or application credentials. Sandboxes have no network and no socket, and run least-privilege. **The residual risk is accepted:** the runtime socket is still host-root-equivalent. That's covered by **RA-01**, which is conditional, time-bounded and limited to the MVP development environment with synthetic data, with controls C1–C8 and closure criteria. |
| **Remaining risk / dependency** | **The production sandbox runtime is NOT approved.** Phase 6 gates: IT approval, a Kubernetes no-network staging ADR, and AC-13 plus the sandbox parts of AC-15 and AC-16 re-run on that runtime. **D-02:** the named risk owner and the expiry date. **S-3:** the Compose mount and quota mechanism. |

### R-17 — No simulator service authentication

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-018 (new); [simulator-service.openapi.yaml](../api/simulator-service.openapi.yaml) (`serviceToken`, mandatory on all operations except health); [security-boundaries.md §6](./security-boundaries.md); spec AR-12.8; AC-14 |
| **Explanation** | A bearer service token (or mTLS if IT approves). Network-restricted to the job-worker. The mock enforces the same check, and AC-14 tests rejection. |
| **Remaining risk / dependency** | The production choice of mTLS or token (IT). |

### R-18 — Minor auth hardening

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | [security-boundaries.md §7](./security-boundaries.md); [data-model.md §8](./data-model.md) (`access_tokens`); spec AR-13.2, AR-11.6; AC-12 |
| **Explanation** | A dev-auth kill switch outside `local` and `ci`. Download tokens are single-use and bound to user, version and purpose, stored and logged by hash only. Preview tokens are re-authorised on every fetch. |
| **Remaining risk / dependency** | None. |

### R-19 — Agent configuration not atomic

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-014 (new); [data-model.md §1, §3](./data-model.md); OpenAPI agent-config operations; spec PR-2.3, AR-9.2; AC-02 |
| **Explanation** | A single immutable `agent_config_versions` snapshot (owner decision B) replaces `agent_configs`, `tool_configs` and `skill_configs`. Every run references it (NOT NULL). |
| **Remaining risk / dependency** | None. |

### R-20 — Simulator contract source of truth

| | |
|---|---|
| **Severity** | Medium |
| **Status** | **Resolved** |
| **Changed** | ADR-018; [simulator-service.openapi.yaml](../api/simulator-service.openapi.yaml) (new); spec AR-11.5, AR-12.5; Modules (`shared-types` generated) |
| **Explanation** | The OpenAPI 3.1 document is the source of truth. TypeScript types are generated from it, Python implementations validate against it, and AC-14 validates every response. |
| **Remaining risk / dependency** | The simulator team must adopt the contract for the real service (F-48, ownership). |

### R-21 — Phase 2 can't deliver file tools

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | Spec Phasing (Phase 2: mock tool only; Phase 3: file tools and attachments); [implementation-plan.md](../implementation-plan.md) |
| **Explanation** | Explicit phase scoping. |
| **Remaining risk / dependency** | None. |

### R-22 — CI feasibility for AC-12 and AC-13

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Deferred** |
| **Changed** | [implementation-plan.md](../implementation-plan.md) Phase 0 (deferral recorded at sign-off, 2026-11-13; owner: Product Owner; due before Phase 5) |
| **Explanation** | No CI platform has been chosen, so whether a container runtime (socket or DinD) is available can't be verified yet. |
| **Remaining risk / dependency** | Must be confirmed before Phase 5. If it isn't available, AC-13 runs on a dedicated runner, and that runner falls under RA-01's scope. |

### R-23 — Testing rules forbid needed assertions

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | Spec Testing Decisions ("permitted exceptions") |
| **Explanation** | Read-only invariant assertions through a test-only inspector, plus the single constraint probe, are permitted. |
| **Remaining risk / dependency** | None. |

### R-24 — Named test hooks and the SIGKILL test

| | |
|---|---|
| **Severity** | Low |
| **Status** | **Resolved** |
| **Changed** | Spec Testing Decisions; AC-06, AC-07, AC-16 |
| **Explanation** | `runPackJobNow`, fault points, queue pause and resume, pub/sub disable (test builds only). Compose-level SIGKILL tests for the job-worker, agent-worker and sandbox-manager. |
| **Remaining risk / dependency** | None. |

### R-25 — Scripted provider is supported (positive)

| | |
|---|---|
| **Severity** | — |
| **Status** | **Resolved** (no change needed) |
| **Changed** | [pi-integration.md §8](./pi-integration.md); spec AR-3.6 |
| **Explanation** | Documented as the test construction (`streamFn` plus `createAssistantMessageEventStream`), including overflow fixtures. |
| **Remaining risk / dependency** | None. |

---

## Pending findings from the v0.2 review

These are **not** resolved by v0.4. They're listed separately so nothing is marked resolved silently. Statuses are as recorded in the [v0.2 findings register](../specs/v0.2-review-findings.md), annotated with how v0.4 affects them.

| Finding | Status | Effect of v0.4 |
|---|---|---|
| F-05 Unpackable-file fallback (padding or filler) | Open (external: IT/Storage) | Unchanged. Still a Phase 6 gate. |
| F-07 Drop background compaction from the MVP | Proposed (needs owner approval) | Unchanged |
| F-08 Sandbox runtime and isolation technology | Open (external) | **Narrowed:** the Compose mechanism is decided (ADR-016, RA-01). The **production runtime** remains open and is the RA-01 closure criterion. |
| F-11 Platform Admin role | Proposed | Unchanged (PR-1.6) |
| F-15 Generalise "Generated Recipe" | Proposed (needs owner approval) | Unchanged (AR-10.3) |
| F-25 Pi SDK assumptions | Open (residual) | **Largely addressed by verification** (R-01 to R-03). Residual runtime assumptions S-1a to S-1d remain and are scheduled for Phase 2. **Not marked resolved.** |
| F-29 SSO protocol | Open (external) | Unchanged |
| F-34 PostgreSQL PITR approval | Open (external) | Unchanged. More important now that the transcript also lives in PostgreSQL. |
| F-41 v0.2 source is RTF with a `.md` extension | **Resolved** (2026-11-13, after v0.4) | The original was renamed to `Architecture & Technical Specification v0.2.rtf`, and a Markdown conversion was committed as `… v0.2.md`. A word-for-word comparison against the RTF text extraction matches all 2,601 words. **Update 2026-11-14:** the Product Owner removed the RTF; the Markdown (now in `docs/specs/archive/`) is the source of record. |
| F-47 Real S3 minimum-object policy | Open (external) | Unchanged |
| F-48 Who operates the Simulator Worker in Kubernetes | Open (external) | Unchanged. Also blocks real-simulator adoption of the OpenAPI contract. |
| F-49 Performance baselines | Open | Scheduled for Phases 2–4. Python metrics added (AR-14.3). |
| F-50 Define "security boundary" | Open (owner) | Unchanged |
| F-51 Low-volume workbench packing | Open (external) | Unchanged |
| F-53 Replay retention rules | Proposed | Unchanged (AR-2.3b) |
| F-54 Agent runs not auto-retried | Proposed | Reinforced by ADR-013 repair and `replay: "never"`. Extended to Python jobs (AR-6.5b). Still Proposed. |
| F-55 Jobs re-check access at start | Proposed | Extended to `python_execution` (AC-11). Still Proposed. |
| F-56 Grantee types, owner-only granting, derived copies | Proposed | Unchanged |
| F-57 Static-only HTML | Proposed (limitation) | Extended to SVG (ADR-017) |
| F-59 Viewers can't use chat | Proposed | Unchanged |

All other [P] items in the v0.2 findings register remain **Proposed** until the owner signs off v0.4.
