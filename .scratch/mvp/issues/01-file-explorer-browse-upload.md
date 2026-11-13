# 01: File Explorer: browse, upload, create folders

**What to build:** A researcher sees their current workbench's folder tree in the File Explorer panel, expands folders, uploads files into a folder, and creates new folders. It runs against the Phase 1 mock API, which gains the matching routes from the platform API contract. Media types are assigned by the server, never taken from the client (ADR-017).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [x] Opening a workbench shows its root folders and files in the File Explorer panel; folders expand to show their children
- [x] Uploading a file into a folder adds it to the tree without a page reload; the new entry shows its name and latest version
- [x] Creating a folder (name validated: non-empty, no slash, unique among siblings) adds it to the tree; a duplicate name shows an inline error
- [x] A viewer (Shared Methods) sees the tree but no upload or create-folder controls; the mock API rejects those writes with `forbidden`
- [x] Mock API routes follow the platform API contract, and their responses type-check against the generated shared types
- [x] HTTP-seam tests and Playwright E2E tests cover browse, upload, create and the viewer case; all existing tests stay green

## Comments

**2026-11-14 (implementation):** All acceptance checks pass; changes are uncommitted on `feat/phase-1-frontend`.

- Mock API: `POST /api/v1/workbenches/{workbenchId}/files` (multipart `uploadFile`: sniffed media type, the part's Content-Type is ignored, `expected_version` → 409 `version_conflict`, 50 MB cap → 413) and `POST /api/v1/folders` (`createFolder`: contract `Name` rules → 422, sibling clash with a folder or file → 409 `conflict`, viewer → 403, non-member → 404).
- Web: `components/explorer/file-explorer.tsx` (lazy ARIA tree, write target = selected folder, root by default) and `create-folder-dialog.tsx`. `FileExplorer.refresh(folderKey)` is the hook point for event-stream refresh (ticket 02).
- Checks: `npm run typecheck` exit 0 · `npm test` 21/21 (9 new) · `npm run test:e2e` 16/16 (5 new).
- Not done (outside this ticket): `Idempotency-Key` on upload, and pagination (`cursor`/`limit`) on listings. The mock returns everything with `next_cursor: null`.
