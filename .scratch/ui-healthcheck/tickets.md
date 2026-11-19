# UI/UX healthcheck tickets

Source: [2026-11-14 healthcheck report](report.md). One ticket per finding; HC numbers match the report. HC-01–HC-05 and HC-08 are complete; HC-06 and HC-07 are filed and not implemented (HC-06 left as is by the Product Owner, 2026-11-19: recovery/purge policy undecided).

| Ticket | Scope | Severity | Status |
| --- | --- | --- | --- |
| [HC-01](issues/01-fullscreen-accessibility.md) | Keep fullscreen Result Viewer focus visible and scoped | Critical | done |
| [HC-02](issues/02-compact-workspace-layout.md) | Keep workspace navigation and controls reachable on narrow screens | High | done |
| [HC-03](issues/03-settings-library-draft-protection.md) | Protect unsaved Settings and Library drafts | High | done |
| [HC-04](issues/04-chat-session-drafts.md) | Preserve unsent chat drafts per workbench and session | High | done |
| [HC-05](issues/05-upload-feedback.md) | Announce upload activity and per-file outcomes | Medium | done |
| [HC-06](issues/06-deleted-file-recovery.md) | Define and implement recovery of deleted files and folders | High | needs-triage |
| [HC-07](issues/07-scoped-file-search.md) | Add scoped filename/path search and file-type filters | Medium | ready-for-agent |
| [HC-08](issues/08-library-save-footer.md) | Keep Library draft status and save actions visible | Medium | done |

Recommended order (revised 2026-11-14, after HC-04): HC-02 and HC-08 (both done) first, since they don't touch file storage; then Phase 3 (MVP 15–19); then HC-05 and HC-07, then HC-06 (triage its recovery policy against 15's storage first). HC-05, HC-06 and HC-07 wait for Phase 3 because MVP 15 rewrites upload, delete and file search on the real backend, and building them against the mock first would mean doing them twice. Do HC-05 close to MVP 43, which shares upload wording and state. Severity is retained independently of scheduling. HC-03 and HC-08 share draft/discard semantics.

Existing work to coordinate with: [MVP 15 — real file storage](../mvp/issues/15-unified-file-storage-tracer.md) and [MVP 43 — chat file references/uploads](../mvp/issues/43-chat-file-mentions-and-drop.md). Cross-links are coordination notes, not newly invented hard blockers.

Filed 2026-11-14 at the Product Owner’s request. Each open ticket contains the observed problem, unchecked acceptance criteria, scope/dependencies and a Comments section. No application code changed when filing these tickets.
