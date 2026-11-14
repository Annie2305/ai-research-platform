# HC-08: Keep Library draft status and save actions visible

Status: ready-for-agent
Severity: Medium
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Library save actions sit at the bottom of a long content scroll. Start at `apps/web/components/workbench/library-dialog.tsx`.

## Acceptance criteria

- [ ] Keep a persistent footer for snapshot draft status and save/discard actions while catalogue/review content scrolls independently.
- [ ] Clearly distinguish saved state, unsaved changes, saving, success and save failure; disabled actions expose their actual disabled state.
- [ ] Preserve explicit save behavior, If-Match/version-conflict recovery and owner/editor/viewer permissions; do not create autosave.
- [ ] The footer does not cover content or keyboard focus. It remains reachable at compact viewport sizes and 200% browser zoom.
- [ ] Preserve the stable dialog frame, existing semantic tokens and reduced-motion treatment.
- [ ] Add browser coverage using a long catalogue/review to verify visible save actions, keyboard reachability, draft status, failed saves/conflicts and read-only roles.

## Scope and dependencies

Coordinate with HC-03 to use the same draft state and discard semantics. This ticket changes save-action placement/feedback; draft-lifetime protection remains HC-03.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.
