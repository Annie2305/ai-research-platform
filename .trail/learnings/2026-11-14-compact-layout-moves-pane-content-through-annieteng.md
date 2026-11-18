---
title: "Compact layout moves pane content through portals, so anything the content needs as a React ancestor must move with it"
author: Annieteng
date: 2026-11-14
branch: feat/phase-3-storage
cost: { minutes: 28, tokens: 176694 }
id: l-44b8fcf9
scope: repo
status: active
src: agent
touches:
  - apps/web/components/shell/app-shell.tsx
  - tests/e2e/compact-layout.spec.ts
  - tests/e2e/file-explorer.spec.ts
---

## Decided
The workspace switches between the desktop split view and the compact one-pane-at-a-time view without remounting pane content: each pane's content is rendered once through a React portal into a stable display:contents node, and whichever layout is current adopts that node. This keeps open files, unsaved edits, chat drafts and selection across breakpoint changes.
The header is one tree in both layouts; only the pieces around the top bar change, so the workbench switcher and the Settings/Library dialogs keep their state.

## Tried and ruled out
Portalling only the Result Viewer's inner content: fullscreen focus stopped looping, because React events from portal content bubble along the React tree, not the DOM, so the FocusScope's Tab handler outside the portal never saw them. The whole viewer section (FocusScope included) is portalled instead.
Rendering a different header element per layout: it remounted the switcher and dialogs, so an open Settings dialog vanished when the window crossed the breakpoint.

## Watch out
Radix Dialog returns focus only to its own DialogTrigger. Settings and Library no longer have one (the shell renders their buttons/menu items), so the page records the opener and passes onCloseAutoFocus; without that, focus falls to the body on close.
Opening a dialog from a dropdown item: run the action after the menu's onCloseAutoFocus (focus back on the trigger), or the dialog records the vanished menu item as its opener.
Playwright dragTo scrolls a tall drop target to its top first; once the file tree overflows its pane, "drop on empty space at the bottom" lands on the panel below. Drag by hand with page.mouse, starting the drag before scrolling.

In the code: apps/web/components/shell/app-shell.tsx (Slot, createSlots, header), apps/web/lib/compact-layout.ts (900 px), apps/web/app/w/[workbenchId]/page.tsx (openConfiguration/restoreConfigurationFocus), tests/e2e/compact-layout.spec.ts, tests/e2e/file-explorer.spec.ts (empty tree space drag).
