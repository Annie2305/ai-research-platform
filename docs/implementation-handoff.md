# Implementation Handoff — transition to ticket-based execution

| | |
|---|---|
| **Date** | 2026-11-13 |
| **Branch** | `feat/phase-1-frontend` (based on `docs/architecture-spec-v0.4`). Neither branch is merged or pushed; **no git remote is configured**. |
| **Head** | `9328ae7` feat(web): three-column resizable layout and workbench switcher |
| **Working tree** | Clean (0 uncommitted files) |
| **Baseline** | [Spec v0.4](specs/ai-research-platform-spec.md) (signed off) · [Implementation plan](implementation-plan.md) (authoritative phase breakdown) · [ADR-001 to ADR-022](decisions/initial-adrs.md) |
| **Purpose** | Hand off from conversation-driven implementation to ticket-based execution, **without regenerating the plan or duplicating work**. |

## 1. Progress by evidence

### Completed

| Item | Evidence |
|---|---|
| **Phase 0** (architecture validation) | Exit recorded on 2026-11-13 in `implementation-plan.md` and spec v0.4 (commit `5dbe6fe`). Sign-off given; D-02 closed; R-22 deferred to before Phase 5. |
| Contract fix: open objects in the OpenAPI documents (platform API 0.4.1, simulator 1.0.1) | Commit `1a0e285`. Found by the typecheck of the generated types. |
| **Phase 1, slice 1:** monorepo, generated types, mock API with mock content origin | Commit `77fd758`. 12 HTTP-seam tests in `apps/mock-api/test/api.test.ts`. |
| **Phase 1, slice 2:** three-column layout (PR-6.1, PR-6.2), Workbench Switcher (PR-1.1, PR-1.4) | Commit `9328ae7`. 11 Playwright tests in `tests/e2e/shell.spec.ts`. |

**Test results** (re-run on 2026-11-13 against `9328ae7`):

| Check | Command | Result |
|---|---|---|
| Typecheck (all workspaces) | `npm run typecheck` | exit 0 |
| Mock API (HTTP seam) | `npm test` | 12 / 12 passed |
| E2E (Playwright, Chromium) | `npm run test:e2e` | 11 / 11 passed |

### In progress

**None.** Slice 2 is complete and committed. Slice 3 hasn't started: no code or branches exist for it.

### Remaining

**Phase 1** (exit criterion: "all primary UI workflows can be demonstrated against mock services"):

| Ref | Remaining work | Spec / AC references |
|---|---|---|
| P1-S3 | **File Explorer.** Folder tree; upload; create folder; rename, move, copy, soft delete; version history; restore as a new version; read-only "Shared with this workbench" section; automatic refresh hook point (the workbench event stream is mocked later). The mock API needs the matching routes from `platform-api.openapi.yaml`. | PR-5.1 to PR-5.9, AC-04 (UI part) |
| P1-S4 | **Result Viewer.** Tabs; open from the explorer; CSV paged grid with editing; Markdown (raw HTML disabled, sanitised) and TXT editing; save as a new version with `If-Match` (`version_conflict` handling); PDF via PDF.js with scripting off; HTML, SVG, PNG and JPEG via **content-origin preview tokens** in `<iframe sandbox="">` and `<img>`; version and provenance display; size limits and download fallback. | PR-4.1 to PR-4.6, ADR-017, AC-05 (UI part) |
| P1-S5 | **Mock AI Chat.** Session list; transcript rendering (user, assistant, tool-call and tool-result entries, `platform_interruption`); SSE `RunEvent` streaming from the mock; cancel button; `run_active` and `context_exceeded` error display. | PR-3.1 to PR-3.8, AC-03 (UI part) |
| P1-S6 | **Phase 1 E2E completion.** AC-05 hostile fixtures against the mock content origin (HTML, SVG, disguised PNG, Markdown with script, direct navigation to content URLs); a primary-workflow demo path; Phase 1 exit check. | AC-05, Phase 1 exit |

**Phases 2–5:** defined in [implementation-plan.md](implementation-plan.md), where they're already broken into numbered steps with exit ACs. **They are not restated here, to avoid duplication.** Phase 6 is post-MVP.

## 2. Decisions and conventions established during implementation

These aren't in the spec. A ticket executor must follow them.

| Topic | Convention | Why |
|---|---|---|
| TypeScript | **5.9.3**, pinned | `openapi-typescript` 7.13 requires TS 5.x |
| Versions | Every dependency pinned exactly (`.npmrc` `save-exact`) | Reproducibility |
| Contract types | Never hand-edit `packages/shared-types/src/generated`. Change `docs/api/*.openapi.yaml`, then run `npm run generate`. Free-form objects need `additionalProperties: true`. | AR-11.5 |
| Panels | `react-resizable-panels` **4.22** API (`Group`, `Panel`, `Separator`, `useDefaultLayout`). Sizes are **% strings**, because bare numbers mean pixels in v4. | Verified from the d.ts |
| UI components | shadcn/ui (Radix base, `nova` preset). Add components with `npx -y shadcn@4.23.0 add <names> -y` in `apps/web`. The `shadcn` package stays in **devDependencies**. | Runtime `npm audit --omit=dev`: 0 vulnerabilities |
| Fonts | System font stack. **No `next/font/google`**. | Builds must work on restricted networks (AP-06) |
| Browser storage | Only through `apps/web/lib/browser-storage.ts` (guarded), for preferences only | PR-6.2 |
| Mock identity | The mock API acts as the seeded researcher. Override with the `x-mock-user` header. Seed: `CoWoS-AP6` (owner), `Shared Methods` (viewer), `CoWoS-AP3` (not a member), plus AC-05 hostile fixtures. | AC-01, AC-05 test data |
| Byte serving | The mock already enforces ADR-017: API-origin bytes are attachments with `nosniff` and CSP sandbox, active types become `application/octet-stream`, previews come only from the content origin, media types are sniffed by the server. **New file routes must reuse `sendFileBytesAsAttachment` and the content-origin helpers.** | ADR-017 |
| E2E | Dedicated ports (web 13000, mock API 18080, content 18081). Fresh seed every run. Use exact or anchored selectors: `getByLabel(..., { exact: true })`, `hasText: /^…/`. | Avoid collisions and flaky matching |
| Accessibility | Every control has an accessible name. Tests select by role and name. | Testable UI |

## 3. Blockers and open items

| Item | Effect | Owner |
|---|---|---|
| **No issue tracker configured** for mattpocock skills | `to-tickets` can't publish until `/setup-matt-pocock-skills` has run (choose "local files" if there's no GitHub or Linear) | Product Owner |
| **`to-tickets` is user-invoked only** (`disable-model-invocation: true`) | The agent can't start it; you run `/mattpocock-skills:to-tickets` | Product Owner |
| No git remote; branches not merged | Work exists only on this machine | Product Owner |
| R-22: CI container runtime | Must be settled **before Phase 5** | Product Owner |
| Dev-only `npm audit`: 6 low or moderate findings in the shadcn CLI's dependencies | Developer tooling only; not shipped | Accepted for now. Revisit when shadcn updates. |
| Open decisions D-01, D-03 to D-08; pending v0.2 findings | Each is scheduled to the phase that needs it (spec § Open decisions) | Product Owner |

## 4. Input for `to-tickets`

**Source:** this handoff §1 "Remaining", plus [implementation-plan.md](implementation-plan.md) Phases 2–5.
**Already done; must not be ticketed:** Phase 0, P1 slices 1 and 2, the contract fix.
**Tickets published (2026-11-13):** 29 tickets in `.scratch/mvp/issues/` (01–29, dependency order; 07, 20 and 23 are `ready-for-human` decisions). **Work from those tickets from now on; don't regenerate them.** The table below is the input they were created from. P1-S3 → tickets 01–02, P1-S4 → 03–04, P1-S5 → 05, P1-S6 → 06.

**Tickets added (2026-11-14):** 30–36 for the Library and Domain Bundles (ADR-023). Tickets 07, 13, 14, 22 and 29 were amended to match.

**Suggested Phase 1 tickets** (edges reflect real dependencies):

| Ticket | Blocked by | Delivers |
|---|---|---|
| P1-S3 File Explorer | None (slice 2 is done) | Browse and manage files and versions against the mock |
| P1-S4 Result Viewer | P1-S3 (it opens files from the explorer) | View and edit every format; isolated previews |
| P1-S5 Mock AI Chat | None (uses the shell only) | Transcript and streaming chat UI against the mock |
| P1-S6 Phase 1 E2E completion and exit | P1-S3, P1-S4, P1-S5 | AC-05 security E2E; Phase 1 exit evidence |

P1-S3 and P1-S5 can run in parallel.

**Phases 2–5:** convert each phase's numbered steps in `implementation-plan.md` into tracer-bullet tickets. Every phase's first ticket is blocked by the previous phase's exit ticket (spec rule: no phase starts before the previous exit criterion passes). Keep the Phase 2 Pi spikes S-1a to S-1d as the **first** Phase 2 ticket. Everything else in Phase 2 depends on them (ADR-012).
