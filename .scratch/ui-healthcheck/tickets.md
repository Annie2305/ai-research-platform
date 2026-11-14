# UI/UX healthcheck tickets

Source: [2026-11-14 healthcheck report](report.md). One ticket per finding; HC numbers match the report. HC-01 and HC-03 are complete; HC-02 and HC-04–08 are filed and not implemented.

| Ticket | Scope | Severity | Status |
| --- | --- | --- | --- |
| [HC-01](issues/01-fullscreen-accessibility.md) | Keep fullscreen Result Viewer focus visible and scoped | Critical | done |
| [HC-02](issues/02-compact-workspace-layout.md) | Keep workspace navigation and controls reachable on narrow screens | High | ready-for-agent |
| [HC-03](issues/03-settings-library-draft-protection.md) | Protect unsaved Settings and Library drafts | High | done |
| [HC-04](issues/04-chat-session-drafts.md) | Preserve unsent chat drafts per workbench and session | High | ready-for-agent |
| [HC-05](issues/05-upload-feedback.md) | Announce upload activity and per-file outcomes | Medium | ready-for-agent |
| [HC-06](issues/06-deleted-file-recovery.md) | Define and implement recovery of deleted files and folders | High | needs-triage |
| [HC-07](issues/07-scoped-file-search.md) | Add scoped filename/path search and file-type filters | Medium | ready-for-agent |
| [HC-08](issues/08-library-save-footer.md) | Keep Library draft status and save actions visible | Medium | ready-for-agent |

Recommended order: HC-03, HC-04, HC-02, HC-05, HC-06/HC-07, HC-08. Severity is retained independently of scheduling; HC-06 needs its recovery policy and API scope triaged before implementation. HC-03 and HC-08 should share draft/discard semantics. These follow-ups do not change the MVP handoff’s next planned ticket (14).

Existing work to coordinate with: [MVP 15 — real file storage](../mvp/issues/15-unified-file-storage-tracer.md) and [MVP 43 — chat file references/uploads](../mvp/issues/43-chat-file-mentions-and-drop.md). Cross-links are coordination notes, not newly invented hard blockers.

Filed 2026-11-14 at the Product Owner’s request. Each open ticket contains the observed problem, unchecked acceptance criteria, scope/dependencies and a Comments section. No application code changed when filing these tickets.
