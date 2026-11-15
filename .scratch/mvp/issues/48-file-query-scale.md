# 48: File query scale

**What to build:** File operations cost what their own workbench needs, not what the whole database holds. Two findings of the [2026-11-16 audit](../../../docs/audits/2026-11-16-ponytail-audit.md), both needing a migration. Do it before the MVP exit (ticket 29) and deployment readiness (ticket 44).

**Blocked by:** 47 Streamed and ranged file reads and writes (same module)

**Status:** ready-for-agent

- [ ] No file query computes the folder tree of every workbench: paths are resolved upward from the folder needed (or from the listed folder). `EXPLAIN` evidence before and after, on a database with many workbenches. See [audit #3](../../../docs/audits/2026-11-16-ponytail-audit.md#3-every-file-query-rebuilds-the-folder-tree-of-the-whole-database).
- [ ] The staging capacity check reads counters, not a sum over `staged_blobs`, and concurrent writers in different workbenches no longer queue behind one lock for the whole transaction; the limits still hold under concurrency (keep the existing test). See [audit #4](../../../docs/audits/2026-11-16-ponytail-audit.md#4-every-small-write-adds-up-all-staged-bytes-under-one-global-lock).
- [ ] Counters stay correct through pack cleanup, failed writes and crashes (fault-injection tests), and a mismatch is detectable (metrics or a reconcile step).
- [ ] Record evidence and update the audit's Status and the handoff.

## Comments

2026-11-16: How urgent the second item is depends on the open fallback for files that never reach the pack size (F-05/F-51): if that is decided first, the staged backlog stays small. The counter change is right either way.
