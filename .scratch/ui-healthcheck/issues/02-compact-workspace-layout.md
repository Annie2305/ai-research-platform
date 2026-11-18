# HC-02: Keep workspace navigation and controls reachable on narrow screens

Status: done
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

At 390 px, the document grows to about 546 px; header actions overflow and the three panes shrink to unusable widths. Original evidence: `apps/web/components/shell/app-shell.tsx` and the compact workspace audit probe.

## Acceptance criteria

- [x] Add compact navigation between Files, Results and Chat at widths where three usable panes cannot fit; preserve the desktop resizable split view.
- [x] Put secondary header actions in an accessible overflow menu when necessary; keep workbench navigation and pane selection reachable.
- [x] Set practical desktop pane minimum widths and a breakpoint consistent with those widths.
- [x] Switching compact panes or resizing across the breakpoint preserves open files, unsaved edits, chat drafts and selection; avoid remounting stateful content.
- [x] Inactive panes cannot receive focus or screen-reader navigation; pane navigation exposes its active state and supports keyboard use.
- [x] At 390 px and at 200% desktop browser zoom, page-level horizontal overflow does not hide controls. Wide file content may scroll within its own pane.
- [x] Add browser regressions for compact navigation, breakpoint transitions, retained state and desktop resizing; retain HC-01 fullscreen containment.

## Scope and dependencies

Coordinate with HC-04 draft ownership; compact navigation must not introduce new draft loss. No mobile-specific native navigation or visual redesign is required.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-11-14 — Implemented (Claude).

- **Layout:** below 900 px (`apps/web/lib/compact-layout.ts`) the shell shows one pane at a time behind a Files / Results / Chat tablist (roving tab stop, arrow keys, Home/End, `aria-selected`); inactive tabpanels are `hidden`, so they leave the tab order and the accessibility tree. Chat threads sit above the chat in the Chat pane. Opening a file from the explorer switches to Results. Desktop keeps the resizable split with pixel minimums: explorer 180, viewer 320, chat 280. The default 20/45/35 split fits them from 900 px, hence the breakpoint. A 1440 px screen at 200% zoom is 720 CSS px, so it gets the compact layout.
- **Header:** a single header tree for both layouts, so the switcher and dialogs never remount. In compact mode the product name goes, and Settings, Library and Dark mode move into an accessible **More actions** menu. Settings and Library no longer have a `DialogTrigger`; the shell renders their buttons/menu items, and the page remembers the opener and returns focus to it (or to the same action in the new layout after a breakpoint change).
- **No remounts:** the pane content (explorer, threads, chat, and the whole Result Viewer section including its FocusScope) renders once through portals into stable `display: contents` nodes that the current layout adopts. Open files, unsaved edits, chat drafts and tree selection survive pane switches and breakpoint crossings. The viewer section moves as a whole because React events from portal content bubble along the React tree, so a FocusScope outside the portal can't loop focus. Fullscreen re-applies its inert background when the layout changes.
- **Tests:** new `tests/e2e/compact-layout.spec.ts` (no overflow and every control on screen at 390 and 720 px; More actions opens Settings/Library and focus returns; tab semantics and keyboard; retained edit/draft/selection across pane switches and both breakpoint directions; desktop minimums; compact fullscreen containment). `library.spec.ts` now expects focus on More actions after closing at 390 px. The healthcheck compact probe now asserts the fix.
- **Unrelated fragility fixed:** `file-explorer.spec.ts` "drops it on empty tree space" broke once the new spec's seeded files made the tree overflow its pane, because `dragTo` scrolls a tall drop zone back to its top. It now drags by hand to the scroller's visible bottom. The product behaviour was already correct (the tree keeps bottom padding).

Evidence:
- `npm run typecheck`, `npm run lint`: pass. `npm test`: 212 passed, 1 live-provider skip.
- `NEXT_DIST_DIR=.next-e2e npx playwright test`: 102/102.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_hc02 E2E_REDIS_URL=redis://127.0.0.1:56379/12 npm run test:e2e:real`: 29/29 (the Settings/Library header changed). Preview untouched.
- Healthcheck probes: 5/5. `npm run build -w @arp/web` (separate dist dir): compiles.
- Not checked: real screen-reader speech and a real browser zoom (720 px viewport stands in for 200%).
