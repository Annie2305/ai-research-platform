# HC-02: Keep workspace navigation and controls reachable on narrow screens

Status: ready-for-agent
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

At 390 px, the document grows to about 546 px; header actions overflow and the three panes shrink to unusable widths. Original evidence: `apps/web/components/shell/app-shell.tsx` and the compact workspace audit probe.

## Acceptance criteria

- [ ] Add compact navigation between Files, Results and Chat at widths where three usable panes cannot fit; preserve the desktop resizable split view.
- [ ] Put secondary header actions in an accessible overflow menu when necessary; keep workbench navigation and pane selection reachable.
- [ ] Set practical desktop pane minimum widths and a breakpoint consistent with those widths.
- [ ] Switching compact panes or resizing across the breakpoint preserves open files, unsaved edits, chat drafts and selection; avoid remounting stateful content.
- [ ] Inactive panes cannot receive focus or screen-reader navigation; pane navigation exposes its active state and supports keyboard use.
- [ ] At 390 px and at 200% desktop browser zoom, page-level horizontal overflow does not hide controls. Wide file content may scroll within its own pane.
- [ ] Add browser regressions for compact navigation, breakpoint transitions, retained state and desktop resizing; retain HC-01 fullscreen containment.

## Scope and dependencies

Coordinate with HC-04 draft ownership; compact navigation must not introduce new draft loss. No mobile-specific native navigation or visual redesign is required.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.
