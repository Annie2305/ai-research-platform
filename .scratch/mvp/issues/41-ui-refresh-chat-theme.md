# 41: UI refresh: chat bubbles, app-wide theme, livelier minimal style

**What to build:** Product Owner feedback on the Phase 1 site, 2026-11-14:
1. In AI Chat, the user's and the agent's messages must be easy to tell apart: colour or blocks, or a conversation layout (bubbles).
2. Dark and light mode apply to the **whole app**, not only the Settings area.
3. The style can be livelier while staying minimal; it feels monotonous now. The Product Owner installed the **ui-ux-pro-max** skill; use it for the direction (palette, type, components).

**Blocked by:** None

**Status:** done

- [x] User and agent messages are visually distinct (alignment or bubble, colour, label); tool cards and interruption notes stay readable; WCAG AA contrast in both themes
- [x] One theme switch drives every region (shell, explorer, viewer, chat, settings, menus, dialogs) through shared tokens; the choice is remembered (`apps/web/lib/browser-storage.ts`)
- [x] A refreshed but minimal visual direction: colour accents, type scale, spacing, states. Record it as design tokens.
- [x] Existing E2E tests still pass (they select by role and name); add one check that the theme switch changes the chat and explorer too

## Comments

2026-11-14: Product Owner approved indigo/mint and right-aligned user bubbles, left-aligned agent cards. Added shared light/dark tokens, a global accessible theme control with guarded preference persistence, and matching streaming cards. Visual tokens documented in docs/design/workspace-tokens.md. Document previews retain their native appearance.

Validation: npm run typecheck, npm run lint passed; npm test: API 81 passed / 1 live test skipped, mock 41 passed, runtime 34 passed. NEXT_DIST_DIR=.next-e2e npm run test:e2e: 62 passed. Real suite with independent arp_e2e_ticket11 database and Redis db 7: 16 passed. Theme E2E checks both explorer and chat and persistence after reload. Lint now ignores .next-e2e output. trail check passed with historical keyword advisories; checked the current diff separately against HEAD.


2026-11-14 (feedback refinement): softened chat styling with speaker labels outside bubbles, border-free surfaces, 18px corners, relaxed line height and increased spacing. Saved and streaming agent replies share the styling; user bubbles remain right-aligned. Disabled the Next.js developer indicator: its Preferences theme only affects developer tools and was being confused with the platform theme. Browser verification on localhost:3001: Settings loads, one global theme control, zero Next.js Dev Tools buttons.

Validation: npm run typecheck and npm run lint exit 0; npm test API 81, mock 41, runtime 34 passed (1 optional live test skipped); NEXT_DIST_DIR=.next-e2e mock E2E 65/65; real E2E 19/19 using independent arp_e2e_ticket11 and Redis db 7. git diff --check passed. trail check --base HEAD run before commit.
