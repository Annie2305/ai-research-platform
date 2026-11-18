# 15: Unified File Storage tracer bullet

**What to build:** Files written through the API or by the agent are committed as immutable versions with small files staged durably in PostgreSQL, and read back with checksum verification. The File Explorer and Result Viewer run on the real backend, and the agent gets its file tools with authorisation enforced (ADR-003, AC-04, AC-08).

**Blocked by:** 14 Phase 2 exit

**Status:** done

- [x] Upload, edit, rename, move, copy, delete, restore and download work on the real backend; downloaded bytes match uploaded bytes
- [x] Concurrent writes to one path produce consecutive versions; a stale UI save returns `version_conflict`
- [x] Agent `list_files`, `read_file`, `write_file`, `search_files` work; unauthorised files are rejected even when the model asks for them
- [x] Tool input and output never contain storage keys or storage state
- [x] Explorer and Viewer E2E tests pass against the real backend

## Also fix while here (audit 2026-11-14)

- [x] Acceptance criterion: validate before writes and commit atomically; failed upload/copy leaves no folders or other writes. See [audit #7](../../../docs/archive/2026-11-14-ponytail-audit.md#7-a-failed-upload-or-copy-leaves-empty-folders-behind).
- [x] Extend CSV round-trip tests for quotes, doubled quotes, embedded newlines, CRLF, trailing newlines and BOM. See [audit #9](../../../docs/archive/2026-11-14-ponytail-audit.md#9-csv-parsing-and-serializing-have-no-tests).
- [x] Use one explorer file-tree JSX definition. See [audit #10](../../../docs/archive/2026-11-14-ponytail-audit.md#10-the-file-tree-jsx-is-written-out-twice).
- [x] Share editable format and small copy-name/error helpers. See [audit #11](../../../docs/archive/2026-11-14-ponytail-audit.md#11-duplicated-small-helpers).
- [x] Copy only the changed CSV row while editing. See [audit #12](../../../docs/archive/2026-11-14-ponytail-audit.md#12-every-keystroke-in-a-csv-cell-copies-every-row).

## Comments

2026-11-15 — Implemented the storage tracer on `feat/phase-3-storage`. No dependency on HC-08: ticket 14 was the only blocker, and HC-08 touches the Library footer. Claude's HC-08 changes were committed separately before this ticket finished.

- Migration `0008_file_storage.sql` adds stable folders/files, immutable numbered versions and durable BYTEA staging, with composite workbench foreign keys and one root per existing/new workbench. All namespace mutations serialize under the workbench row lock (also coordinating with deletion); version allocation explicitly locks the file row. Versions, staged bytes, latest-version changes and missing folders commit together. Reads verify length and SHA-256 before returning bytes.
- Real routes implement upload, metadata rename/move, copy (including an optional source version), soft deletion, restore-as-new-version, history, download and name/path search. Owner/editor writes and viewer reads go through central authorization. Deleted files retain historical bytes for members. Real shared listings are empty pending resource grants in ticket 25.
- The four 1.0.0 file tools are published from code and available for explicit snapshot selection. Every invocation rechecks permission; guessed file IDs cannot escape the run's workbench, even when its user belongs to both. Strict schemas reject extra physical-storage fields, reads/lists/searches are bounded, text writes cap UTF-8 bytes, and internal SQL/storage errors produce a generic tool error. `write_file` records agent-run provenance; lineage edges are ticket 18.
- File metadata and bytes now proxy to the real backend together; preview-token requests also stay there rather than mixing real IDs with the mock. `@arp/shared-types/file-serving` is a server-only subpath sharing the existing media sniffing, attachment and content-origin helpers. Downloads already have attachment/nosniff/sandbox headers; active media are octet-stream. Isolated previews/download tokens remain ticket 17. All accepted bytes stage in PostgreSQL for this tracer; threshold-based standalone S3 and packing are ticket 16.
- Audit fixes: mock preflight validation prevents ghost folders on failed writes/copies; the real backend also rolls back injected failures at blob insertion. One Explorer tree JSX definition; shared copy-name/error and editable-format rules; CSV edits copy the outer array plus only the changed row. Nine new CSV cases cover quotes, doubled quotes, embedded newlines, CRLF, trailing delimiters, BOM and empty fields. A quoted empty final field no longer disappears on save.
- The real viewer-role test exposed a root-file double-click bug: adding the selection status row on the first click moved the file before the second click. Reserving the status row's height fixes it for owners and viewers.

Validation:

- `npm run typecheck` and `npm run lint`: pass.
- `npm test`: 228 unit/integration tests pass after updating the startup migration-list assertion for 0008; 1 live-provider skip. The corrected startup file rerun passes 12/12. API storage coverage passes 6/6, including concurrent writers, stale saves, checksum corruption, injected upload/copy rollback, retained history, role checks, cross-workbench model requests and revocation.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e`: 108/108 mock browser regressions pass.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket15 E2E_REDIS_URL=redis://127.0.0.1:56379/15 npm run test:e2e:real`: 32/32. Includes the three new real Explorer/Viewer workflows (UI upload/rename/move/copy/delete/download, CSV edit/conflict/reload/restore, viewer reads with denied writes). Initial new-test selector/workflow errors were corrected before this full passing run.
- `NEXT_DIST_DIR=.next-ticket15-build npm run build -w @arp/web`: production build compiles. The isolated generated directory is removed afterwards so lint does not scan its bundles.
- `DO_NOT_TRACK=1 trail check`: no conflicts; advisory matches reviewed. No owner files or `.trail/` changes included.

Preview follow-up: migration 0008 must be applied and the preview API/worker restarted before testing these real file routes locally. This session migrated only isolated test databases; existing mock fixture files are not imported into PostgreSQL.
