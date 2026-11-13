# 15: Unified File Storage tracer bullet

**What to build:** Files written through the API or by the agent are committed as immutable versions with small files staged durably in PostgreSQL, and read back with checksum verification. The File Explorer and Result Viewer run on the real backend, and the agent gets its file tools with authorisation enforced (ADR-003, AC-04, AC-08).

**Blocked by:** 14 Phase 2 exit

**Status:** ready-for-agent

- [ ] Upload, edit, rename, move, copy, delete, restore and download work on the real backend; downloaded bytes match uploaded bytes
- [ ] Concurrent writes to one path produce consecutive versions; a stale UI save returns `version_conflict`
- [ ] Agent `list_files`, `read_file`, `write_file`, `search_files` work; unauthorised files are rejected even when the model asks for them
- [ ] Tool input and output never contain storage keys or storage state
- [ ] Explorer and Viewer E2E tests pass against the real backend
