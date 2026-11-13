# 03: Result Viewer: tabs and editable text formats

**What to build:** Opening a file from the File Explorer shows it in a Result Viewer tab. CSV shows as a paged grid and can be edited; Markdown renders sanitised (raw HTML disabled) and can be edited as source; TXT can be edited. Saving creates a new file version with optimistic concurrency (PR-4.1, PR-4.2, PR-4.4, PR-4.5).

**Blocked by:** 01 File Explorer: browse, upload, create folders

**Status:** ready-for-agent

- [ ] Several files can be open in tabs; switching tabs keeps unsaved edits
- [ ] CSV renders as a paged grid; editing cells and saving creates a new version
- [ ] Markdown renders with raw HTML disabled; the seeded Markdown fixture's script and onerror handler never execute
- [ ] Saving against a stale base version shows a version-conflict message offering reload or save-as-copy
- [ ] Each tab shows version number and provenance
- [ ] Files above the preview size limit offer download instead of rendering
- [ ] E2E tests cover open, edit, save, conflict and the Markdown XSS fixture
