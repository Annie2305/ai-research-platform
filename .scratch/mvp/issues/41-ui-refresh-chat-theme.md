# 41: UI refresh: chat bubbles, app-wide theme, livelier minimal style

**What to build:** Product Owner feedback on the Phase 1 site, 2026-11-14:
1. In AI Chat, the user's and the agent's messages must be easy to tell apart: colour or blocks, or a conversation layout (bubbles).
2. Dark and light mode apply to the **whole app**, not only the Settings area.
3. The style can be livelier while staying minimal; it feels monotonous now. The Product Owner installed the **ui-ux-pro-max** skill; use it for the direction (palette, type, components).

**Blocked by:** None

**Status:** ready-for-agent

- [ ] User and agent messages are visually distinct (alignment or bubble, colour, label); tool cards and interruption notes stay readable; WCAG AA contrast in both themes
- [ ] One theme switch drives every region (shell, explorer, viewer, chat, settings, menus, dialogs) through shared tokens; the choice is remembered (`apps/web/lib/browser-storage.ts`)
- [ ] A refreshed but minimal visual direction: colour accents, type scale, spacing, states. Record it as design tokens.
- [ ] Existing E2E tests still pass (they select by role and name); add one check that the theme switch changes the chat and explorer too
