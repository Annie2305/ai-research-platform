# HC-06: Define and implement recovery of deleted files and folders

Status: needs-triage
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Delete confirms and retains versions, but the Explorer has no Undo, Trash or Recently Deleted entry point. The file identity disappears from the tree. Start at `apps/web/components/explorer/delete-dialog.tsx` and `file-explorer.tsx`.

## Acceptance criteria

- [ ] Define recovery semantics and the authorized roles: listing deleted identities, restoring files/folder subtrees, destination/path collisions and missing/deleted parents.
- [ ] Define retention expectations and how existing read-only sharing behaves after deletion and recovery; do not imply permanent purge or recovery guarantees absent from storage policy.
- [ ] Extend the API contract and generated types before implementing matching mock/real recovery routes; enforce authorization server-side.
- [ ] Add Recently Deleted (or an equally explicit documented recovery path) with contextual restore actions, loading/error states and clear result feedback.
- [ ] Restore the deleted logical identity with its retained versions/provenance according to the agreed policy. Restoring an older version of a visible file remains a separate action.
- [ ] Keep conflicts and failed restores recoverable; refresh the Explorer on success. Do not offer a cosmetic Undo before backend recovery exists.
- [ ] Add API and browser coverage for file/folder recovery, collision handling, permissions, sharing and preserved version identity/history.

## Scope and dependencies

Needs triage because the report does not settle restore policy or contract behavior. Coordinate with [MVP 15](../../mvp/issues/15-unified-file-storage-tracer.md) (real file CRUD/storage). Its “restore” scope currently includes version restoration and must not be assumed to implement undeleting a logical identity. Before marking ready-for-agent, settle the policy items above and record any implementation dependency. Workbench recovery and permanent purge are outside this finding.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.
