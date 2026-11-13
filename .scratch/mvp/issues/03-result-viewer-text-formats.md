# 03: Result Viewer: tabs and editable text formats

**What to build:** Opening a file from the File Explorer shows it in a Result Viewer tab. CSV shows as a paged grid and can be edited; Markdown renders sanitised (raw HTML disabled) and can be edited as source; TXT can be edited. Saving creates a new file version with optimistic concurrency (PR-4.1, PR-4.2, PR-4.4, PR-4.5).

**Blocked by:** 01 File Explorer: browse, upload, create folders

**Status:** ready-for-agent

- [x] Several files can be open in tabs; switching tabs keeps unsaved edits
- [x] CSV renders as a paged grid; editing cells and saving creates a new version
- [x] Markdown renders with raw HTML disabled; the seeded Markdown fixture's script and onerror handler never execute
- [x] Saving against a stale base version shows a version-conflict message offering reload or save-as-copy
- [x] Each tab shows version number and provenance
- [x] Files above the preview size limit offer download instead of rendering
- [x] E2E tests cover open, edit, save, conflict and the Markdown XSS fixture

## Comments

**2026-11-14 (complete):** Every acceptance check passes.

- Opening: double-click a file, or select it and press Enter. Tabs follow the ARIA tabs pattern (arrow keys move between tabs). Inactive tabs stay mounted, so unsaved edits survive switching. A dirty tab shows a dot; closing it asks first, and leaving the page with unsaved edits warns (`beforeunload`).
- CSV: RFC 4180 parser and serializer (`lib/csv.ts`), a grid of 50 rows per page, cells edited in place. Markdown: `react-markdown` 10.1.0 (pinned; runtime `npm audit` 0 vulnerabilities) with `skipHtml`, no raw-HTML plugin, links limited to http, https and mailto, and images never loaded. TXT: text editor. Markdown has Preview and Edit source modes.
- Saving: `PUT /files/{id}/content` with `If-Match: <base version>`, also Ctrl/Cmd+S. On `version_conflict` the tab offers **Reload latest** or **Save my edits as a copy** (a new file named `<name> (my edits).<ext>`, opened in a new tab; the original tab then reloads to the latest version).
- Each tab shows the version number, provenance and time. Preview size limits per format live in `lib/viewer-formats.ts` (PR-4.5); above the limit the tab offers a download only. Unsupported types offer a download (PR-4.6).
- Tests: typecheck exit 0, `npm test` 33/33, `npm run test:e2e` 35/35 (6 new in `tests/e2e/result-viewer.spec.ts`). E2E helpers moved to `tests/e2e/helpers.ts`.
