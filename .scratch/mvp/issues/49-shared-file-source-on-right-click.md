# 49: Show a shared file's source in the Explorer context menu

**What to build:** A user who sees a file or folder shared into their workbench can find out where it comes from. Right-clicking a shared item in the Explorer shows its source: the owner workbench's name, who shared it, and when (Product Owner, 2026-12-03). The tree itself doesn't show the source; it keeps only the "shared" marker.

**Blocked by:** 25 Read-only grants, revocation, lineage redaction

**Status:** ready-for-agent

- [ ] The API lets a grantee read, for each grant that reaches them, the owner workbench's name, the granting user's display name and the grant date, and nothing else about that workbench (contract bump; still 404 on the workbench itself)
- [ ] Right-clicking a shared file or folder (also through a keyboard-accessible menu) shows "Shared from <workbench>", by whom and when; items inside a shared folder show the folder's grant
- [ ] After revocation the source is no longer returned, and the item disappears as it does today
- [ ] The mock API serves the same data, and E2E covers the menu on both backends

## Comments

**2026-12-03 (Product Owner):** decided the open question from ticket 25: show the source on right-click rather than in the tree, so users can still find out where a shared item comes from. The agent keeps `shared_from: "redacted"` (agent-tools.md); only the UI shows the source.
