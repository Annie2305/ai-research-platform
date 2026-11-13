# 01: File Explorer: browse, upload, create folders

**What to build:** A researcher sees their current workbench's folder tree in the File Explorer panel, expands folders, uploads files into a folder, and creates new folders. It runs against the Phase 1 mock API, which gains the matching routes from the platform API contract. Media types are assigned by the server, never taken from the client (ADR-017).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Opening a workbench shows its root folders and files in the File Explorer panel; folders expand to show their children
- [ ] Uploading a file into a folder adds it to the tree without a page reload; the new entry shows its name and latest version
- [ ] Creating a folder (name validated: non-empty, no slash, unique among siblings) adds it to the tree; a duplicate name shows an inline error
- [ ] A viewer (Shared Methods) sees the tree but no upload or create-folder controls; the mock API rejects those writes with `forbidden`
- [ ] Mock API routes follow the platform API contract, and their responses type-check against the generated shared types
- [ ] HTTP-seam tests and Playwright E2E tests cover browse, upload, create and the viewer case; all existing tests stay green
