# 43: Chat file references with @ mentions and desktop drag-and-drop

**What to build:** Product Owner feedback: file reference entry points belong in the AI Chat composer. Type `@` to select an existing workbench file, or drag files from the desktop into the composer to upload and reference them. No File Explorer action is requested. The agent must be able to read the referenced content, not merely see a filename.

**Blocked by:** 15 Unified File Storage tracer bullet; 18 Lineage for files and agent runs, plus chat attachments

**Status:** done

- [x] Typing `@` in the composer opens a searchable, keyboard-accessible list of authorised workbench files. Selection creates a removable reference chip; distinguish duplicate names by path.
- [x] Dropping one or more desktop files onto the composer uploads them through the workbench file API. Show upload progress, failure/retry and removable reference chips without losing the draft. Do not send while selected uploads are pending or failed.
- [x] Send uses the existing `file_refs` contract with exact committed `version_id` values (up to the contract's 20 references). File references remain distinct from ordinary text, including a typed filename that wasn't selected.
- [x] Reuse ticket 15 upload validation, limits and version-conflict behaviour. Do not silently overwrite a same-named file. Attachment destination and collision UX must be confirmed with the Product Owner before implementation if not already established by tickets 15/18.
- [x] Persist references in the transcript through ticket 18's attachment/version support; later edits or renames do not change which bytes a sent message refers to.
- [x] Resolve authorisation on the server and expose references to the agent's `read_file` workflow. An unavailable or revoked reference produces an actionable error; file content is never silently assumed to have been read merely because a chip exists.
- [x] Viewer/read-only users cannot upload or send attachments. Selected files are not automatically sent on drop; sending remains an explicit composer action.
- [x] No new File Explorer entry point. A keyboard-accessible file picker may provide an equivalent way to upload files in the composer, without requiring drag-and-drop.
- [x] E2E covers @ selection, desktop drop via synthetic files, upload failure/retry, duplicate names, persisted exact-version references, permission rejection and an agent actually reading a referenced file. Run typecheck, lint, npm test and both E2E suites; record results in Comments and update the handoff before completing this ticket.

## Comments

2026-11-14: Product Owner explicitly chose `@` in the chat composer and desktop-file drag-and-drop, and declined a File Explorer entry point. Ticket 15 owns real file storage and file tools; ticket 18 owns attachment persistence and lineage; this ticket owns the composer integration and end-to-end workflow. Implementation waits for those prerequisites. No upload folder, size cap or overwrite policy was newly decided here.

### 2026-11-20: implementation and evidence

Orchestrated: a Claude worker implemented it, a testing agent ran the suites, Codex `gpt-6.2-astra` reviewed it twice (read-only), and the orchestrator reviewed it and committed.

- **Product Owner decisions (2026-11-20):**
  - Files dropped on the chat upload to a fixed `/uploads` folder in each workbench, created when first needed.
  - On a same-name clash the user is asked every time:
    - **Upload as new version:** by file ID, with `If-Match` on the version shown, so a concurrent change gives 409 and the dialog asks again.
    - **Keep both:** the file is saved as `name (2).ext`, and so on.
    - **Cancel.**
  - Escape means "decide later", and the chip offers **Choose…**.
  - `uploadFile` gains a create-only option: `expected_version=0` answers 409 `version_conflict` if the file exists. This is contract **0.4.12**, with types regenerated, on the real API and the mock. Every chat upload tries create-only first, so the dialog appears only on a real clash, and two simultaneous drops can't overwrite each other.
  - API test: 6 concurrent create-only uploads of one name give one 201 and five 409. A folder at the path answers 409 `conflict` before any version check, on both backends.
- **What was built:**
  - `apps/web/lib/chat-attachments.ts` holds the reference store, upload runner, clash handling and `@` parsing.
  - `apps/web/components/chat/composer-attachments.tsx` holds the chips, the clash dialog, the `@` list and the "Attachment upload status" live region.
  - The composer is wired up in `chat-panel.tsx`, with an **Attach files…** button.
  - Upload wording and the 50 MiB check before sending are reused from HC-05 (`uploads.ts`).
  - Chips are keyed on `chatDraftKey`. Send uses `file_refs` (at most 20), and the transcript shows `message.attachments` pinned by version.
  - **Mock:** `GET /workbenches/{id}/search`, `file_refs` on send (validated, 422 with `details.field: "file_refs"`), and `read_file` in the catalogue. The mock agent reads only when the snapshot enables `read_file`, and its admission counts the attachment note.
  - **Scripted dev model** (`agent-runtime`): reads the first attachment only from the note block that admission adds, never from text the user typed.
- **Review round 1** (Codex plus the orchestrator) fixed:
  - stale `@` results (a result applies only to the query typed now; while a search is pending, Enter neither picks nor sends);
  - queued clash dialogs (focus goes to the dialog title for each file, so a repeated Enter can't apply a choice to the next file unseen);
  - a clash while another compact pane is showing (the dialog waits behind **Choose…** until the composer is visible);
  - the active `@` option scrolls into view;
  - a refused pick keeps the typed text;
  - `config_invalid` is no longer shown as a refused reference;
  - the mock no longer reads without `read_file`;
  - folder precedence;
  - mock input validation;
  - the Explorer refreshes when a removed chip's upload commits anyway;
  - the "N of M" count during a retry mid-batch;
  - stronger tests: a real foreign reference, a read made after v2 exists, and a send after a downgrade to viewer gives 403.
- **Tests:**
  - `tests/e2e/chat-attachments.spec.ts`, 14 tests, also in the real-backend suite;
  - `apps/web/lib/chat-attachments.test.ts`;
  - mock API tests;
  - real API tests in `files.test.ts` (create-only, folder precedence) and `chat.test.ts` (send after a downgrade to viewer);
  - an agent-runtime test (a lookalike note in the user's text).
- **Known limits:**
  - **Keep both** gives up after 50 numbered names.
  - The mock doesn't record attachment lineage edges (the real API does).
  - Files added during a running batch join it, instead of Attach being disabled.
  - A file removed while its upload is in flight may still be committed to `/uploads`, unreferenced.
- **Codex round 2:** round 2 confirmed the round-1 fixes. Fixed in round 2:
  - The clash dialog no longer opens over an inert or zero-size Chat (the fullscreen viewer, or Chat collapsed).
  - No second Enter can approve the next file before focus moves.
  - Chips added while a send is pending survive it, and the sent ones are cleared.
  - The mock no longer counts attachments twice in later turns.
  - The mock's error envelope for malformed `file_refs` matches the real API.

  Recorded as known limits, not fixed:
  - The scripted dev model's note parser can mis-pick when a filename contains a newline (dev model only).
  - The mock `read_file` differs from the real tool for SVG text and truncation (4,000 characters, silently, against the real tool's 65,536 bytes with a truncation flag).
- **Verification (testing agent, final code):** generated types match contract 0.4.12; typecheck and lint clean; `npm test` (api 240 + 2 opt-in skips, mock 54, web 34, agent-runtime 38); mock E2E 142/142; real E2E 75/75 (own database, Redis db 8); healthcheck probes 5/5; web production build OK; `chat-attachments.spec.ts --repeat-each 3` 48/48.

