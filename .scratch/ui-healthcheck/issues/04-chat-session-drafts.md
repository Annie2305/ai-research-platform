# HC-04: Preserve unsent chat drafts per workbench and session

Status: ready-for-agent
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Type an unsent question, create another chat and return to the original chat: its composer is empty. Start at `apps/web/components/chat/chat-panel.tsx`; the audit probe reproduces switching loss.

## Acceptance criteria

- [ ] Keep composer text in memory keyed by workbench and session; switching sessions and returning restores each session’s own draft.
- [ ] Creating another chat does not erase the previous session’s draft; empty/new-session state does not leak text between sessions.
- [ ] Scope draft ownership above any composer remount needed for pane/workbench navigation, and keep drafts isolated across workbenches.
- [ ] Clear only the submitted session’s draft after a successful send; failed sends retain text. A delayed response must not clear or overwrite another session’s draft.
- [ ] Remove drafts when their session is deleted; preserve existing active-run and role restrictions.
- [ ] Use no localStorage/sessionStorage or server persistence for research text; reload persistence is outside scope.
- [ ] Add regressions for switching, creation, workbench isolation, deletion, failed sends and delayed-send races; retain existing chat-races tests.

## Scope and dependencies

Coordinate with [MVP 43](../../mvp/issues/43-chat-file-mentions-and-drop.md) so file-reference chips and pending uploads can later follow the same session ownership. Existing delayed-send race protection does not solve ordinary session-switch loss.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.
