# HC-01: Keep fullscreen Result Viewer focus visible and scoped

Status: done

Source: Product Owner request to fix the first critical issue in [the UI healthcheck](../report.md), 2026-11-14.

- [x] Tab and Shift+Tab stay inside fullscreen, with empty and populated viewers.
- [x] Hidden header, panes and resize controls are inert and excluded from accessibility navigation.
- [x] Portalled discard dialogs and version menus can take focus; Escape closes the nested layer first.
- [x] Escape and the exit button leave fullscreen and restore focus to its trigger.
- [x] Fullscreen toggles preserve the mounted viewer and unsaved edits.
- [x] Add browser regressions, update the audit probe/report and rewrite the MVP handoff.

## Comments

### 2026-11-14 — implementation

Used Trail-Code/graft (`trail ask`, `trail callers`, `trail check`) to locate and review the implementation. Fullscreen uses Radix FocusScope with trapping/looping only while active. Siblings along the viewer-to-shell ancestor path are inert and aria-hidden, with their original attributes restored on cleanup. This keeps body-level Radix portals available. Dialog/menu scopes pause the fullscreen scope; nested layers consume the first Escape. The discard confirmation now restores focus to the active file tab because it has no Radix DialogTrigger. The viewer remains mounted throughout fullscreen transitions.

Declared the already-installed transitive `@radix-ui/react-focus-scope` 1.3.1 as an exact direct dependency in the web manifest and lockfile. No package resolution or new downloaded artifact was needed (offline npm metadata was unavailable).

Validation:

- `npm run typecheck` and `npm run lint`: passed.
- `npm test` (full suite once): API 118 passed, 1 failed, 1 live-provider skip; mock 43 passed, web 2 passed, runtime 37 passed. The existing bundle immutability test raced the worker's queued→running transition (same failure documented in ticket 45). Targeted `npm run test -w @arp/api -- test/bundles.test.ts`: 8/8 passed. All 201 distinct tests pass after that rerun.
- Focused fullscreen browser regressions: 2/2 passed. Expanded populated-viewer Tab/Shift+Tab coverage subsequently passed in the full suite.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e`: 82/82 passed (full suite once).
- `NEXT_DIST_DIR=.next-e2e npx playwright test -c .scratch/ui-healthcheck/playwright.config.ts -g 'fullscreen keyboard scope'`: 1/1 passed; original probe now verifies contained focus and inert background.
- `git diff --check`: passed. `DO_NOT_TRACK=1 trail check --base HEAD`: no conflicts; one unrelated historical menu-label advisory.
- Real-backend E2E not run: this change touches only client fullscreen/focus behavior and no real-backend path.

 Screen-reader speech has not been tested manually; browser tests verify modal semantics and exclusion of background roles, keyboard/pointer focus containment and restoration.
