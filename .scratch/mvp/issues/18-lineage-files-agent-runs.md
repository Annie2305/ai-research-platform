# 18: Lineage for files and agent runs, plus chat attachments

**What to build:** Every agent read and write records lineage, chat attachments are committed as files and referenced by version, and the lineage API traces a file version back to the agent run and configuration snapshot that produced it (AR-10, AC-10 file parts).

**Blocked by:** 15 Unified File Storage tracer bullet

**Status:** done

- [x] An agent-written file version links to its agent run and to every version that run read earlier
- [x] Attachments are stored as workbench files and referenced by version in the transcript
- [x] Lineage survives rename, move, delete and packing of the inputs
- [x] Agent-run lineage includes the configuration snapshot

## Comments

2026-11-14: Ticket 43 adds the chat composer UX for `@` references to existing files and desktop-file drag-and-drop uploads. Keep immutable version references and attachment persistence here; ticket 43 integrates that support with the composer and verifies that the agent can read the referenced files. The Product Owner declined a File Explorer entry point.

2026-11-15 — Implemented on `feat/phase-3-storage` (Claude, solo; Codex reviewed read-only).

- **Edges (migration 0011 `lineage_edges`):** insert-only (trigger), idempotent (unique on the edge), the closed relation set with a CHECK on which entity types each relation connects (data-model §7); `workbench_id` is the source's. The migration backfills `configured_by`, `executed_in`, `generated_by`, `copied_from` and `restored_from` from data earlier tickets recorded.
- **Recording, always in the effect's transaction:** chat admission records `configured_by` (snapshot) and `used` for attachments; the runner records `executed_in` with each tool execution; `read_file` in a run records `used` after a successful read; every new version records `copied_from` / `restored_from`, or for an agent write `generated_by` its run plus `derived_from` every version the run used before the write (reads and attachments; AR-10.3).
- **Attachments (PR-3.4):** `file_refs: [{version_id}]` (previously refused) must be versions of live files in the session's workbench, else 422. The user entry stores structured `message.attachments` (version_id, file_id, version, name, path, media_type, size, sha256) for the UI (ticket 43) and a text block with logical paths/IDs for the model; `loadMessages` strips the structured field before the model sees the transcript. `read_file` by `file_id` reads a deleted file's pinned versions (by path only live files).
- **Queries:** `GET /api/v1/lineage/files/{versionId}` and `/lineage/agent-runs/{runId}` (`depth` 1–10, default 3). Causes breadth first (snapshot first), then the run's own tool executions and outputs; one 500-node budget bounds every query, with `truncated`. Node attributes are logical (path, name, version, sha256, deleted, snapshot version/sha) — never storage state or keys.
- **Redaction (minimal ADR-020, ahead of ticket 25):** nodes in workbenches the caller can't read, and runs/tool executions of other users (sessions are private), are `{node:"redacted", entity_type, key:"rdx_…"}` with HMAC-SHA256(`LINEAGE_REDACTION_KEY`, viewer workbench ‖ type ‖ id) truncated to 128 bits, base32; never expanded. An unreadable root is 404. `LINEAGE_REDACTION_KEY` (≥ 32 chars) is required outside local/ci; local/ci use a documented development default. Grants extend visibility in ticket 25.
- Contract 0.4.9 documents `file_refs` validation and the transcript shape, lineage traversal, redaction, `truncated`.
- **Codex review** found four issues, all fixed with tests: private runs were visible to colleagues through lineage; edge queries were unbounded before the node cap; incoming run effects could crowd out the snapshot and inputs; deleted files could be attached but not read.

Validation:

- `npm run typecheck`, `npm run lint`: pass.
- `npm test`: api 171 passed / 1 live-provider skip (new `lineage.test.ts`: 5 tests through the real runner with a scripted model and real file tools); web 44; mock 11; agent-runtime 37 (one run hit the known transient import-boundary scan of `.next-e2e`; passed 37/37 on rerun with nothing else running).
- API suite against S3 (SeaweedFS): 170 passed / 1 skip before the review fixes; lineage tests rerun green afterwards on the filesystem store.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e`: 113/113 (before review fixes; 18 changes no web code).
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket16 E2E_REDIS_URL=redis://127.0.0.1:56379/14 npm run test:e2e:real`: 44/44 after the review fixes.
- `DO_NOT_TRACK=1 trail check`: no conflicts.
- Checked by the lineage tests: agent output → run → snapshot, inputs and attachment (pinned v1 although v2 exists); run graph with both tool executions; identical edges after renaming, moving, deleting and packing the inputs (attributes show the new path and `deleted`), pinned bytes still verified; transcript attachment shape; refusals for foreign, unknown, deleted and malformed refs; copy/restore edges; redacted cross-workbench source with a stable key and no ID/name; insert-only enforcement; private-run redaction; 600-input truncation keeping the snapshot.
