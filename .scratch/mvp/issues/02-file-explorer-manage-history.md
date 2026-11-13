# 02: File Explorer: manage files, version history, restore, shared section

**What to build:** A researcher renames, moves, copies and deletes files and folders, views a file's version history, and restores an old version as a new version. Resources shared with the workbench appear in a separate read-only section (PR-5.3 to PR-5.5, PR-5.9).

**Blocked by:** 01 File Explorer: browse, upload, create folders

**Status:** ready-for-agent

- [ ] Rename and move keep the same file ID and version history (PR-5.3)
- [ ] Copy creates a new file whose first version has the same content
- [ ] Delete is a soft delete: the file disappears from the tree, and its versions stay retrievable by version ID (PR-5.5)
- [ ] Version history lists every version with number, size, time and provenance; restore creates version N+1
- [ ] A read-only "Shared with this workbench" section lists mock-granted resources with no write controls
- [ ] E2E tests cover each operation, including the role matrix for a viewer

## Comments

**2026-11-14 (partial: move only, requested by the Product Owner):** Move is implemented. Rename, copy, delete, version history, restore and the shared section are **not** started. Changes are uncommitted on `feat/phase-1-frontend`.

- Mock API: `PATCH /api/v1/files/{fileId}` (`renameOrMoveFile`) and `PATCH /api/v1/folders/{folderId}` (`updateFolder`). Both accept `name` and the parent ID, keep the same ID with no new version (PR-5.3), return 409 `conflict` on a sibling name clash (PR-5.6) and 422 when a folder would move into itself or a descendant, or when the target is the root. Viewer → 403; another workbench's folder → 404. Rename goes through the same store methods, but no UI exists for it yet.
- UI: drag a file or folder onto a folder, or onto empty tree space for the top level. Files dragged in from the desktop upload into the folder they're dropped on. Keyboard and click alternative: select an item, choose **Move**, pick the destination, then **Move here** (Escape cancels). Viewers get neither.
- Tests: 4 seam tests and 5 E2E tests for move.
- Still open for this ticket: the first AC needs a rename UI; then the rest of the list.
