# 16: Per-workbench packing, standalone large files, recovery

**What to build:** Small staged files are packed into per-workbench S3 objects that meet the minimum size, large files are stored as verified standalone objects, and crashes at any packing step lose nothing (ADR-003, ADR-004, AC-06, AC-07).

**Blocked by:** 15 Unified File Storage tracer bullet

**Status:** ready-for-agent

- [ ] A 10 KB CSV is readable immediately; with enough same-workbench filler it is packed into an object of at least the minimum size, and reads are unchanged
- [ ] No pack ever contains entries from two workbenches; a cross-workbench pack entry is rejected by the database
- [ ] Fault injection at every pack step, plus one SIGKILL of the job worker mid-pack, loses no committed version and creates no duplicates; orphans are detected
- [ ] Staging capacity limits and backlog-age metrics behave as specified
