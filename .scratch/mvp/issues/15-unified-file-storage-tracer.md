# 15: Unified File Storage tracer bullet

**What to build:** Files written through the API or by the agent are committed as immutable versions with small files staged durably in PostgreSQL, and read back with checksum verification. The File Explorer and Result Viewer run on the real backend, and the agent gets its file tools with authorisation enforced (ADR-003, AC-04, AC-08).

**Blocked by:** 14 Phase 2 exit

**Status:** ready-for-agent

- [ ] Upload, edit, rename, move, copy, delete, restore and download work on the real backend; downloaded bytes match uploaded bytes
- [ ] Concurrent writes to one path produce consecutive versions; a stale UI save returns `version_conflict`
- [ ] Agent `list_files`, `read_file`, `write_file`, `search_files` work; unauthorised files are rejected even when the model asks for them
- [ ] Tool input and output never contain storage keys or storage state
- [ ] Explorer and Viewer E2E tests pass against the real backend

## Also fix while here (audit 2026-11-14)

- [ ] Acceptance criterion: validate before writes and commit atomically; failed upload/copy leaves no folders or other writes. See [audit #7](../../../docs/audits/2026-11-14-ponytail-audit.md#7-a-failed-upload-or-copy-leaves-empty-folders-behind).
- [ ] Extend CSV round-trip tests for quotes, doubled quotes, embedded newlines, CRLF, trailing newlines and BOM. See [audit #9](../../../docs/audits/2026-11-14-ponytail-audit.md#9-csv-parsing-and-serializing-have-no-tests).
- [ ] Use one explorer file-tree JSX definition. See [audit #10](../../../docs/audits/2026-11-14-ponytail-audit.md#10-the-file-tree-jsx-is-written-out-twice).
- [ ] Share editable format and small copy-name/error helpers. See [audit #11](../../../docs/audits/2026-11-14-ponytail-audit.md#11-duplicated-small-helpers).
- [ ] Copy only the changed CSV row while editing. See [audit #12](../../../docs/audits/2026-11-14-ponytail-audit.md#12-every-keystroke-in-a-csv-cell-copies-every-row).
