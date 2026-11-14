# 42: Chat file references with @ mentions and desktop drag-and-drop

**What to build:** Product Owner feedback: file reference entry points belong in the AI Chat composer. Type `@` to select an existing workbench file, or drag files from the desktop into the composer to upload and reference them. No File Explorer action is requested. The agent must be able to read the referenced content, not merely see a filename.

**Blocked by:** 15 Unified File Storage tracer bullet; 18 Lineage for files and agent runs, plus chat attachments

**Status:** ready-for-agent

- [ ] Typing `@` in the composer opens a searchable, keyboard-accessible list of authorised workbench files. Selection creates a removable reference chip; distinguish duplicate names by path.
- [ ] Dropping one or more desktop files onto the composer uploads them through the workbench file API. Show upload progress, failure/retry and removable reference chips without losing the draft. Do not send while selected uploads are pending or failed.
- [ ] Send uses the existing `file_refs` contract with exact committed `version_id` values (up to the contract's 20 references). File references remain distinct from ordinary text, including a typed filename that wasn't selected.
- [ ] Reuse ticket 15 upload validation, limits and version-conflict behaviour. Do not silently overwrite a same-named file. Attachment destination and collision UX must be confirmed with the Product Owner before implementation if not already established by tickets 15/18.
- [ ] Persist references in the transcript through ticket 18's attachment/version support; later edits or renames do not change which bytes a sent message refers to.
- [ ] Resolve authorisation on the server and expose references to the agent's `read_file` workflow. An unavailable or revoked reference produces an actionable error; file content is never silently assumed to have been read merely because a chip exists.
- [ ] Viewer/read-only users cannot upload or send attachments. Selected files are not automatically sent on drop; sending remains an explicit composer action.
- [ ] No new File Explorer entry point. A keyboard-accessible file picker may provide an equivalent way to upload files in the composer, without requiring drag-and-drop.
- [ ] E2E covers @ selection, desktop drop via synthetic files, upload failure/retry, duplicate names, persisted exact-version references, permission rejection and an agent actually reading a referenced file. Run typecheck, lint, npm test and both E2E suites; record results in Comments and update the handoff before completing this ticket.

## Comments

2026-11-14: Product Owner explicitly chose `@` in the chat composer and desktop-file drag-and-drop, and declined a File Explorer entry point. Ticket 15 owns real file storage and file tools; ticket 18 owns attachment persistence and lineage; this ticket owns the composer integration and end-to-end workflow. Implementation waits for those prerequisites. No upload folder, size cap or overwrite policy was newly decided here.
