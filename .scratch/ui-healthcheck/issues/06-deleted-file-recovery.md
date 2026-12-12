# HC-06: Define and implement recovery of deleted files and folders

Status: ready-for-agent
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Delete confirms and retains versions, but the Explorer has no Undo, Trash or Recently Deleted entry point. The file identity disappears from the tree. Start at `apps/web/components/explorer/delete-dialog.tsx` and `file-explorer.tsx`.

## Decided policy (Product Owner, 2026-12-12)

- Deleting a file or folder moves it to a **Trash**. Nothing is erased at delete time.
- Items stay in the Trash for **30 days** from deletion and can be restored during that time.
- After 30 days they are **purged automatically and permanently**: the logical identity and all its retained versions. The 30 days are measured on one clock (the database's; see the Clocks row in `docs/conventions.md`).
- The Trash entry should show when each item will be purged.

## Acceptance criteria

- [ ] Implement the decided policy above: a Trash entry point in the Explorer, restore within 30 days, and an automatic purge job after 30 days, with tests for the boundary (just before / just after 30 days).

- [ ] Define recovery semantics and the authorized roles: listing deleted identities, restoring files/folder subtrees, destination/path collisions and missing/deleted parents.
- [ ] Define how existing read-only sharing behaves after deletion, restore and purge (record it in the ticket Comments).
- [ ] Extend the API contract and generated types before implementing matching mock/real recovery routes; enforce authorization server-side.
- [ ] Add Recently Deleted (or an equally explicit documented recovery path) with contextual restore actions, loading/error states and clear result feedback.
- [ ] Restore the deleted logical identity with its retained versions/provenance according to the agreed policy. Restoring an older version of a visible file remains a separate action.
- [ ] Keep conflicts and failed restores recoverable; refresh the Explorer on success. Do not offer a cosmetic Undo before backend recovery exists.
- [ ] Add API and browser coverage for file/folder recovery, collision handling, permissions, sharing and preserved version identity/history.

## Scope and dependencies

The Product Owner settled the retention policy on 2026-12-12 (above). The remaining policy items (roles, path collisions, missing parents, sharing) are for the implementer to propose, record in Comments, and confirm in review. Coordinate with [MVP 15](../../mvp/issues/15-unified-file-storage-tracer.md) (real file CRUD/storage). Its “restore” scope currently includes version restoration and must not be assumed to implement undeleting a logical identity. Workbench recovery is outside this finding. The 30-day purge is now in scope.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-12-12 — Product Owner decision: Trash with a 30-day automatic permanent purge. Status moved to ready-for-agent.
