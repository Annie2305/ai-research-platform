# HC-08: Keep Library draft status and save actions visible

Status: done
Severity: Medium
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Library save actions sit at the bottom of a long content scroll. Start at `apps/web/components/workbench/library-dialog.tsx`.

## Acceptance criteria

- [x] Keep a persistent footer for snapshot draft status and save/discard actions while catalogue/review content scrolls independently.
- [x] Clearly distinguish saved state, unsaved changes, saving, success and save failure; disabled actions expose their actual disabled state.
- [x] Preserve explicit save behavior, If-Match/version-conflict recovery and owner/editor/viewer permissions; do not create autosave.
- [x] The footer does not cover content or keyboard focus. It remains reachable at compact viewport sizes and 200% browser zoom.
- [x] Preserve the stable dialog frame, existing semantic tokens and reduced-motion treatment.
- [x] Add browser coverage using a long catalogue/review to verify visible save actions, keyboard reachability, draft status, failed saves/conflicts and read-only roles.

## Scope and dependencies

Coordinate with HC-03 to use the same draft state and discard semantics. This ticket changes save-action placement/feedback; draft-lifetime protection remains HC-03.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-11-15 — Done (Claude). `apps/web/components/workbench/library-dialog.tsx`: a `LibraryFooter` (`<footer aria-label="Configuration save">`) is a `shrink-0` flex sibling below the `configuration-scroll` area, so it never overlays content or focus and stays in the stable dialog frame (no new motion). It holds the single status (Loading…/Saving configuration…/notices such as "Configuration saved."), the save error alert, **Reload Library** (on conflict or failed load), and for owners **Save configuration** / **Discard draft and reload**. The state line `#library-save-state` (the buttons' `aria-describedby`) reads `Saved configuration version: N` plus one of: No unsaved changes · Unsaved draft · Bundle review pending · Saving… · Saved · Unsaved draft · Save failed · Unsaved draft · Version conflict: reload to continue; failure states use `text-destructive`. Editors see "an owner must save", viewers "Read-only", and neither gets footer buttons. Save is still explicit with the draft's original If-Match; draft/discard state is HC-03's (`drafts.ts`). Save stays a native `disabled` button; Discard stays enabled except while busy (the real-backend test uses it as a refresh).

Evidence:
- New `tests/e2e/library-footer.spec.ts` (30-skill catalogue): footer on screen with the catalogue scrolled to either end; clean → unsaved → saving → failed (503) → saved states; 409 conflict disables save and Reload recovers; at 390×844 and 720×450 (1440×900 at 200% zoom) the focused last checkbox sits above the footer, Tab reaches Save, no horizontal overflow; editor/viewer footers are read-only with no buttons. 6/6.
- `npm run typecheck`, `npm run lint`: pass. `npm test`: 212 passed, 1 live-provider skip.
- `NEXT_DIST_DIR=.next-e2e npx playwright test`: 108/108.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_hc08 E2E_REDIS_URL=redis://127.0.0.1:56379/14 npm run test:e2e:real`: 29/29.
- Web build compiles; `trail check`: no conflicts. No healthcheck probe covers Library, so none changed.
