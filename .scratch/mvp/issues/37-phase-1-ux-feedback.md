# 37: Phase 1 UX feedback: context menus, in-viewer versions, edit mode, Mermaid

**What to build:** Changes the Product Owner asked for after reviewing Phase 1 (2026-11-14). File and chat-thread actions open from a right-click menu. Version history lives in the Result Viewer, where any version can be opened directly. Files always open in preview and become editable only through an explicit Edit button. The split between the workbench's own files and the shared section is resizable. Markdown renders Mermaid diagrams.

**Blocked by:** 06 Phase 1 exit

**Status:** ready-for-agent

- [x] Right-clicking a file or folder in the File Explorer opens its actions (rename, move, copy, version history, delete); right-clicking empty space offers upload and new folder. The keyboard opens the same menu (Shift+F10 or the context-menu key). Viewers and shared items get only read actions.
- [x] Right-clicking a chat thread offers Rename and Delete. The API contract gains `PATCH /sessions/{id}` (title) and `DELETE /sessions/{id}` (soft delete: hidden from the list, transcript and runs kept for lineage; refused with `run_active` while a run is active). Sessions stay private to their creator.
- [x] The Result Viewer shows a version picker for the open file. Choosing an older version shows it read-only, with "Back to latest" and, for writers, "Restore as new version". The explorer's "Version history" action opens the file in the viewer with the picker.
- [x] The divider between the File Explorer's own files and "Shared with this workbench" can be dragged, and the split is remembered in the browser.
- [x] Every file opens in Preview. CSV, Markdown, TXT and HTML become editable only after pressing Edit; Save appears in edit mode.
- [x] Markdown (files and chat replies) renders ```` ```mermaid ```` blocks as diagrams. Diagrams render as images (`<img>` with an SVG data URL), so nothing in a diagram can run; a diagram that fails to parse shows its source and the error.
- [x] E2E tests cover each item, including a hostile Mermaid diagram; all existing tests stay green.

## Comments

**2026-11-14 (complete):** Every acceptance check passes.

- Context menus: shadcn `context-menu` (Radix, already in `radix-ui`). The explorer's right-click menu and the toolbar's Actions menu share one item list. The item under the pointer is selected first; empty space offers Upload file and New folder. Shift+F10 and the context-menu key open the same menu (`lib/context-menu-key.ts`, because synthetic key events don't always open it natively). Chat threads: right-click (or F2 / Delete on a focused thread) renames or deletes; deleting asks first and says the run history is kept.
- Contract 0.4.2: `PATCH` and `DELETE /api/v1/sessions/{id}` (commit `e466605`).
- Versions: a version picker in the viewer header lists every version (provenance, time, size). An older version opens read-only with "Back to latest" and, for writers, "Restore as vN+1" (disabled while there are unsaved edits). The explorer's Version history action opens the file with the picker open. The old version history dialog is removed.
- Edit mode: every file opens in Preview. CSV, Markdown, TXT and HTML have a Preview/Edit switch; Save shows in edit mode, and saving returns to Preview.
- Shared split: a draggable, keyboard-resizable divider, remembered per user in `arp:layout-explorer:<userId>`.
- Mermaid: `mermaid` 12.2.0 (pinned; released 2026-10-13; runtime `npm audit` 0 vulnerabilities), loaded only when a page has a diagram. It runs with `securityLevel: "strict"` and SVG-only labels, and the SVG is displayed as `<img src="data:image/svg+xml,…">`, so it can't run anything. Invalid diagrams show their source and the parse error. Works in files and chat replies. Seed adds `/notes/process-flow.md`. The production build has no `eval` or `new Function` in its chunks.
- Fixed along the way: the Markdown components leaked react-markdown's `node` prop as `node="[object Object]"` attributes (from ticket 03).
- Tests: typecheck exit 0, `npm test` 41/41, `npm run test:e2e` 61/61 (two runs), `npm run build -w @arp/web` succeeds.
