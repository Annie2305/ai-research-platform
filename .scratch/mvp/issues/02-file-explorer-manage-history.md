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
