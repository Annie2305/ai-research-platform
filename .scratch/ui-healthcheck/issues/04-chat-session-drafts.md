# HC-04: Preserve unsent chat drafts per workbench and session

Status: done
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Type an unsent question, create another chat and return to the original chat: its composer is empty. Start at `apps/web/components/chat/chat-panel.tsx`; the audit probe reproduces switching loss.

## Acceptance criteria

- [x] Keep composer text in memory keyed by workbench and session; switching sessions and returning restores each session’s own draft.
- [x] Creating another chat does not erase the previous session’s draft; empty/new-session state does not leak text between sessions.
- [x] Scope draft ownership above any composer remount needed for pane/workbench navigation, and keep drafts isolated across workbenches.
- [x] Clear only the submitted session’s draft after a successful send; failed sends retain text. A delayed response must not clear or overwrite another session’s draft.
- [x] Remove drafts when their session is deleted; preserve existing active-run and role restrictions.
- [x] Use no localStorage/sessionStorage or server persistence for research text; reload persistence is outside scope.
- [x] Add regressions for switching, creation, workbench isolation, deletion, failed sends and delayed-send races; retain existing chat-races tests.

## Scope and dependencies

Coordinate with [MVP 43](../../mvp/issues/43-chat-file-mentions-and-drop.md) so file-reference chips and pending uploads can later follow the same session ownership. Existing delayed-send race protection does not solve ordinary session-switch loss.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-11-14 — Implemented (Claude).

- `apps/web/lib/drafts.ts` adds `chatDraftKey(workbenchId, sessionId)`. `chat-panel.tsx` writes composer edits (typing and prompt inserts) through the store and restores the session's draft when a session opens, so the draft lives above the panel and survives chat switching, chat creation, workbench navigation and remounts. New/empty sessions read their own (absent) key, so nothing leaks.
- Send: the submitted session's key and exact text are captured. On success the store entry is cleared only if it still holds that text, and the composer is cleared only if that session is the one open and unedited (also when the reader left and returned while the send was pending). Failures keep the text. A delayed response never touches another session's draft or attaches its run (existing `isCurrent` guards kept).
- `chat-threads.tsx` clears the draft after a successful delete. Viewer/no-composer and active-run delete restrictions are unchanged. No browser storage or server persistence; a reload clears drafts.
- Conventions row "Unsaved drafts" extended. Healthcheck probe `chat draft switching` now asserts the draft is restored (`draftPersistenceInCode: true`); `report.md` notes it.
- Tests: new `tests/e2e/chat-drafts.spec.ts` (switching + reload clears, creation, workbench isolation via in-place switching, failed then successful send, deletion via a 204-acknowledged delete that leaves the session reopenable). `chat-races.spec.ts` keeps its two tests; the delayed-send test now also checks the old chat's draft was cleared, and a new test covers returning to the chat mid-send (cleared) and editing mid-send (kept). Without the component change, the draft tests fail (verified by stashing it).

Evidence:
- Focused: `chat-drafts.spec.ts` + `chat-races.spec.ts` 8/8; healthcheck probes 5/5 (`NEXT_DIST_DIR=.next-e2e npx playwright test -c .scratch/ui-healthcheck/playwright.config.ts`).
- `npm run typecheck`, `npm run lint`: pass. `npm test`: 212 passed, 1 skipped (live provider).
- Mock E2E (`NEXT_DIST_DIR=.next-e2e npm run test:e2e`): 96/96. A first full run had one failure in HC-03's `drafts.spec.ts` "Library snapshot draft … every dismissal path" (the Library dialog didn't close after a dismissal); it passed alone, twice alongside `chat-drafts.spec.ts`, and in the full rerun, so it's treated as a flake to watch.
- Real E2E not run: no real-backend path changed.
- MVP 43 coordination: file-reference chips and pending uploads can key on the same `chatDraftKey`.
