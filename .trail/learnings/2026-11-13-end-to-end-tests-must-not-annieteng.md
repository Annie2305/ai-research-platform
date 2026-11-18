---
title: End-to-end tests must not depend on test order or on an open menu
author: Annieteng
date: 2026-11-13
branch: feat/phase-1-frontend
cost: { minutes: 20, tokens: 1453 }
id: l-500017d7
scope: repo
status: active
src: agent
touches:
  - tests/e2e/file-explorer.spec.ts
  - tests/e2e/helpers.ts
  - tests/e2e/chat.spec.ts
---

## Decided
- Every E2E test creates its own uniquely named folders and files and never assumes what else sits in the shared workbench. Tests that need a fixed tree use the viewer workbench (Shared Methods), which no E2E test writes to.
- Role-based checks run only after a Radix menu or dropdown closes. While one is open, Radix hides the rest of the page from the accessibility tree, so `getByRole` finds nothing outside the menu.
- Right-click a folder on its own row, not on its list item. The list item spans its children, so its centre can land on a child file.
- Before dropping on or right-clicking the empty space under the tree, scroll its scroll container to the bottom. The tree is now taller than its panel.

## Tried and ruled out
- Asserting neighbours by position ("ArrowDown from data lands on figures"). Earlier tests add root folders, so the order changes from run to run.
- Matching menu items with exact text. Menu items include the icon's whitespace and the shortcut label (" OpenEnter"), so match with regexes.

## Watch out
- All E2E specs share one in-memory mock store per run. A test can pass alone and fail in the full suite.
- Playwright's synthetic Shift+F10 doesn't fire the native contextmenu event, so the app opens the menu explicitly.

In the code: tests/e2e/helpers.ts (`unique`, `openFile`), tests/e2e/file-explorer.spec.ts (keyboard test uses Shared Methods; `locator("> div")` for folder rows; scroll `explorer-root-drop`'s parent before drops), apps/web/lib/context-menu-key.ts.
