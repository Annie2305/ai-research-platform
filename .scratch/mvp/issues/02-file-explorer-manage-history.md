# 02: File Explorer: manage files, version history, restore, shared section

**What to build:** A researcher renames, moves, copies and deletes files and folders, views a file's version history, and restores an old version as a new version. Resources shared with the workbench appear in a separate read-only section (PR-5.3 to PR-5.5, PR-5.9).

**Blocked by:** 01 File Explorer: browse, upload, create folders

**Status:** ready-for-agent

- [x] Rename and move keep the same file ID and version history (PR-5.3)
- [x] Copy creates a new file whose first version has the same content
- [x] Delete is a soft delete: the file disappears from the tree, and its versions stay retrievable by version ID (PR-5.5)
- [x] Version history lists every version with number, size, time and provenance; restore creates version N+1
- [x] A read-only "Shared with this workbench" section lists mock-granted resources with no write controls
- [x] E2E tests cover each operation, including the role matrix for a viewer

## Comments

**2026-11-14 (partial: move only, requested by the Product Owner):** Move is implemented. Rename, copy, delete, version history, restore and the shared section are **not** started. Changes are uncommitted on `feat/phase-1-frontend`.

- Mock API: `PATCH /api/v1/files/{fileId}` (`renameOrMoveFile`) and `PATCH /api/v1/folders/{folderId}` (`updateFolder`). Both accept `name` and the parent ID, keep the same ID with no new version (PR-5.3), return 409 `conflict` on a sibling name clash (PR-5.6) and 422 when a folder would move into itself or a descendant, or when the target is the root. Viewer → 403; another workbench's folder → 404. Rename goes through the same store methods, but no UI exists for it yet.
- UI: drag a file or folder onto a folder, or onto empty tree space for the top level. Files dragged in from the desktop upload into the folder they're dropped on. Keyboard and click alternative: select an item, choose **Move**, pick the destination, then **Move here** (Escape cancels). Viewers get neither.
- Tests: 4 seam tests and 5 E2E tests for move.
- Still open for this ticket: the first AC needs a rename UI; then the rest of the list.

**2026-11-14 (complete):** Every acceptance check passes.

- Mock API: rename (`PATCH` with `name`), soft delete of files and folders (`DELETE`, folders take their subtree), `POST /files/{id}/copy` (new file, version 1, `copy` provenance), `POST …/versions/{id}/restore` (version N+1, `restore` provenance), `GET /workbenches/{id}/shared` (PR-5.9), plus `PUT /files/{id}/content` with `If-Match` for ticket 03. A soft-deleted file's versions stay readable by version ID to members. Read-only grants are seeded (a file and a folder from CoWoS-AP3 shared with CoWoS-AP6); grantees can read, list granted folders and copy out, and every write is `forbidden`. Seed also adds `/protocols/reflow-profile.md` to Shared Methods for the viewer cases.
- UI: an **Actions** menu for the selected item (Rename… F2, Move…, Make a copy…, Version history, Delete… Del), confirmation before delete, a version history dialog with restore, and a "Shared with this workbench" section. Viewers and shared items get Version history only. Enter or double-click on a file calls `onOpenFile` (ticket 03 wires it to the viewer).
- Tests: `npm test` 33/33, `npm run test:e2e` 29/29, typecheck exit 0.
- Not done here: the automatic refresh from the workbench event stream (PR-5.7). `FileExplorer` takes a `refreshSignal` prop as the hook point; the event stream comes with the backend phases.
