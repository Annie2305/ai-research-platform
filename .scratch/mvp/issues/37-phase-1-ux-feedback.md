# 37: Phase 1 UX feedback: context menus, in-viewer versions, edit mode, Mermaid

**What to build:** Changes the Product Owner asked for after reviewing Phase 1 (2026-11-14). File and chat-thread actions open from a right-click menu. Version history lives in the Result Viewer, where any version can be opened directly. Files always open in preview and become editable only through an explicit Edit button. The split between the workbench's own files and the shared section is resizable. Markdown renders Mermaid diagrams.

**Blocked by:** 06 Phase 1 exit

**Status:** ready-for-agent

- [ ] Right-clicking a file or folder in the File Explorer opens its actions (rename, move, copy, version history, delete); right-clicking empty space offers upload and new folder. The keyboard opens the same menu (Shift+F10 or the context-menu key). Viewers and shared items get only read actions.
- [ ] Right-clicking a chat thread offers Rename and Delete. The API contract gains `PATCH /sessions/{id}` (title) and `DELETE /sessions/{id}` (soft delete: hidden from the list, transcript and runs kept for lineage; refused with `run_active` while a run is active). Sessions stay private to their creator.
- [ ] The Result Viewer shows a version picker for the open file. Choosing an older version shows it read-only, with "Back to latest" and, for writers, "Restore as new version". The explorer's "Version history" action opens the file in the viewer with the picker.
- [ ] The divider between the File Explorer's own files and "Shared with this workbench" can be dragged, and the split is remembered in the browser.
- [ ] Every file opens in Preview. CSV, Markdown, TXT and HTML become editable only after pressing Edit; Save appears in edit mode.
- [ ] Markdown (files and chat replies) renders ```` ```mermaid ```` blocks as diagrams. Diagrams render as images (`<img>` with an SVG data URL), so nothing in a diagram can run; a diagram that fails to parse shows its source and the error.
- [ ] E2E tests cover each item, including a hostile Mermaid diagram; all existing tests stay green.
