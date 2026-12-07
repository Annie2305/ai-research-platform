# HC-10 — Simplify File Explorer controls

Status: done
Severity: Medium
Source: Product Owner’s local preview feedback, 2026-11-22.

## Problem and direction

The always-visible **File type** selector adds a row of information to the Explorer. The toolbar’s **Actions** button duplicates the item actions available from the right-click menu.

## Acceptance criteria

- [x] Remove the visible **File type** filter and the toolbar **Actions** button from the Explorer at desktop and compact widths.
- [x] Keep filename/path search, scope selection, clearing, and keyboard selection of search results usable. Keep **Upload file** and **New folder** easy to reach.
- [x] Keep the file and folder context menu as the item-action entry point. Right-click and keyboard invocation (context-menu key or Shift+F10) open the same menu for the intended item. Check touch access wherever the compact UI supports it.
- [x] Verify that item commands still respect existing permissions and confirmation behavior. Closing the menu restores focus to its originating item.

## Scope and dependencies

Follow-up to [HC-07](07-scoped-file-search.md). This covers Explorer controls. File types still determine preview and download behavior.

## Comments

2026-11-22 — Filed from Product Owner feedback. Interpret “type” as the **File type** search control visible in the tested Explorer.

2026-12-07 — Done (orchestrator). Worker (Claude) implemented; a separate testing agent ran every suite; Codex `gpt-6.2-astra` reviewed three rounds, then a small follow-up on Move focus.

What changed: the Explorer's visible **File type** filter and the toolbar **Actions** button are gone at every width; the type-filter code path is removed (a search is one request keyed by workbench, scope and text). The item menu is the only item-action entry point — right-click, touch long-press, Shift+F10 / context-menu key — and keeps ticket 49's "Shared from …" source lookup. "Reset filters" is renamed **Reset search**. Focus: closing the menu returns to its item (incl. long-press); item dialogs (Rename, Make a copy, Delete, New folder) return focus to their item or, if gone, to a neighbour, parent, or the now-focusable tree; the toolbar New folder returns to its button; Move cancel returns to the moved item (or the search field when results cover the tree), and a finished move focuses the item at its destination after the listings refresh; in compact layout Open from the menu moves focus to the viewer tab. The blank-space menu's New folder… / Upload file… target the workbench root. The menu is capped to the space beside the pointer, so it stays on screen at 390 px. Both trees describe how to open the item menu for screen readers. Convention: `docs/conventions.md` › Explorer search.

Evidence (testing agent, 2026-12-07, final code): typecheck and lint pass; web unit 60/60; web build; full mock E2E 192/192 (the known root-drop test passed); full real E2E 92/92; HC-10 group ×2 22/22; `shared-source` + `file-search` ×2 26/26; screenshots at 1440/390 px in light and dark (menu on screen near the right edge).

Decisions (orchestrator): rename to Reset search; the empty tree container is focusable (`tabIndex={-1}`) as the last-resort focus target.

Known limits: Explorer search results still have no item menu (ticket 49 limit); the search test that checked delete-refresh now checks upload-refresh (a delete can't happen while results cover the tree); a drag-and-drop move doesn't move focus.
