# 41: UI refresh: chat bubbles, app-wide theme, livelier minimal style

**What to build:** Product Owner feedback on the Phase 1 site, 2026-11-14:
1. In AI Chat, the user's and the agent's messages must be easy to tell apart: colour or blocks, or a conversation layout (bubbles).
2. Dark and light mode apply to the **whole app**, not only the Settings area.
3. The style can be livelier while staying minimal; it feels monotonous now. The Product Owner installed the **ui-ux-pro-max** skill; use it for the direction (palette, type, components).

**Blocked by:** None

**Status:** ready-for-agent

- [x] User and agent messages are visually distinct (alignment or bubble, colour, label); tool cards and interruption notes stay readable; WCAG AA contrast in both themes
- [x] One theme switch drives every region (shell, explorer, viewer, chat, settings, menus, dialogs) through shared tokens; the choice is remembered (`apps/web/lib/browser-storage.ts`)
- [x] A refreshed but minimal visual direction: colour accents, type scale, spacing, states. Record it as design tokens.
- [x] Existing E2E tests still pass (they select by role and name); add one check that the theme switch changes the chat and explorer too

## Comments

2026-11-14: Product Owner approved indigo/mint and right-aligned user bubbles, left-aligned agent cards. Added shared light/dark tokens, a global accessible theme control with guarded preference persistence, and matching streaming cards. Visual tokens documented in docs/design/workspace-tokens.md. Document previews retain their native appearance.

Validation: npm run typecheck, npm run lint passed; npm test: API 81 passed / 1 live test skipped, mock 41 passed, runtime 34 passed. NEXT_DIST_DIR=.next-e2e npm run test:e2e: 62 passed. Real suite with independent arp_e2e_ticket11 database and Redis db 7: 16 passed. Theme E2E checks both explorer and chat and persistence after reload. Lint now ignores .next-e2e output. trail check passed with historical keyword advisories; checked the current diff separately against HEAD.
