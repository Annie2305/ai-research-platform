# 48: File query scale

**What to build:** File operations cost what their own workbench needs, not what the whole database holds. Two findings of the [2026-11-16 audit](../../../docs/audits/2026-11-16-ponytail-audit.md), both needing a migration. Do it before the MVP exit (ticket 29) and deployment readiness (ticket 44).

**Blocked by:** 47 Streamed and ranged file reads and writes (same module)

**Status:** done

- [x] No file query computes the folder tree of every workbench: paths are resolved upward from the folder needed (or from the listed folder). `EXPLAIN` evidence before and after, on a database with many workbenches. See [audit #3](../../../docs/audits/2026-11-16-ponytail-audit.md#3-every-file-query-rebuilds-the-folder-tree-of-the-whole-database).
- [x] The staging capacity check reads counters, not a sum over `staged_blobs`, and concurrent writers in different workbenches no longer queue behind one lock for the whole transaction; the limits still hold under concurrency (keep the existing test). See [audit #4](../../../docs/audits/2026-11-16-ponytail-audit.md#4-every-small-write-adds-up-all-staged-bytes-under-one-global-lock).
- [x] Counters stay correct through pack cleanup, failed writes and crashes (fault-injection tests), and a mismatch is detectable (metrics or a reconcile step).
- [x] Record evidence and update the audit's Status and the handoff.

## Comments

2026-11-16: How urgent the second item is depends on the open fallback for files that never reach the pack size (F-05/F-51): if that is decided first, the staged backlog stays small. The counter change is right either way.

### 2026-11-19: implementation and evidence

Orchestrated: a Claude worker implemented it, a testing agent ran the suites, Codex `gpt-6.2-astra` reviewed it (read-only), and the orchestrator reviewed it and committed. Migration 0013.

- **#3 folder paths:** the `folder_paths` view (a recursive union over every folder of every workbench) is replaced by `folder_path(uuid)`, a loop up `parent_id` from the one folder needed. It returns the whole path at any depth and raises an error after 100,000 ancestors (only possible with a cycle). Listings resolve the listed folder once, in one REPEATABLE READ snapshot with its children. Search walks only its own workbench's live tree (new index `files_live_workbench`). The folder move guard checks ancestry by ID instead of comparing path prefixes. `EXPLAIN ANALYZE` on PostgreSQL 17 with 2,000 workbenches, 162,000 folders and 40,000 files:

  | Query | Before | After |
  |---|---|---|
  | File lookup | 228 ms | 0.078 ms, 19 buffer hits |
  | Folder lookup | 236 ms | 0.059 ms, index scan |
  | List subfolders | 209 ms | 0.029 ms |
  | List files | 213 ms | 0.030 ms |
  | Search | 222 ms, plus a seq scan of all files | 0.53 ms (81 folders) |

  Before, every query had the same plan: `Recursive Union (rows=162000)` over `Seq Scan on folders`, about 7,400 buffer hits and a temp-file spill, then one row kept. Tests in `files.test.ts`: "resolves the same paths upward…", which covers lookups, listings at every depth, search, a mid-tree move, and checks that no other workbench leaks in; plus the move guard and snapshot listing tests from review round 1.
- **#4 staging counters:**
  - `staging_usage` holds one row per workbench, and `staging_total` holds the staged bytes plus the bytes still reserved.
  - Statement-level triggers on `staged_blobs` keep both in the same transaction as the rows. An update that changes a staged row's size or workbench is refused.
  - A small write reserves global capacity in `Storage.prepare`, in one short autocommit statement that also checks the workbench's usage and reservations. Its version transaction locks only its own workbench's counter row and claims the reservation.
  - The global advisory lock and the `sum(size)` are gone (before: `Seq Scan on staged_blobs (rows=20000)` under `pg_advisory_xact_lock(16017,0)` held until commit).
  - The counter tables have no foreign keys: a key check would wait on a workbench row locked `FOR UPDATE` while holding the global row.
  - Test: "lets a small write in one workbench commit while another workbench's version transaction is still open". It fails with the old lock put back.
  - The existing test "serialises staging admission across workbenches…" is unchanged and passes.
- **Correctness through failures (fault injection):** `staging-counters.test.ts`, on its own database, 12 tests:
  - failed writes (version conflict, cap refusal, validation);
  - a crash at each `STAGED_FAULT_POINTS` step (`staged.after_reserve`, `staged.in_commit`): exactly one reservation is left, released after the orphan grace period by `releaseStaleReservations`;
  - a reservation swept while its writer waits;
  - pack cleanup after a crash at `pack.after_commit`;
  - a second reservation in a locked workbench never blocks other workbenches;
  - a workbench at its limit can't hold global capacity with in-flight writes;
  - a missing global row;
  - reserved bytes counted in utilisation.
- **Drift detection:** `metrics()` compares the counters with the rows in one snapshot: `staging_counter_mismatches` (a missing global row counts as one) and the alert `staging_counters_mismatch`. The job-worker logs the alert and then runs `repairStagingCounters` (REPEATABLE READ, retried on serialisation failures) in the same pass. `staging_utilisation` and `staging_capacity_high` include reserved bytes.
- **Decisions (orchestrator):**
  - Stale reservations reuse `STORAGE_ORPHAN_GRACE_SECONDS`.
  - Automatic repair after the alert is acceptable (the ticket asks for drift to be detectable).
  - No `CHECK (bytes >= 0)`, so a drifted counter can't block pack cleanup.
  - The global 503 `staging_capacity_exceeded` now comes from `prepare`, before the version transaction, so a write that would also fail with 409 or 404 can get 503 first (same code, still retryable).
- **Known limits:**
  - Staged rows must be deleted with `DELETE`, never `TRUNCATE` (statement triggers don't fire on it; noted in conventions).
  - `metrics()` still sums `staged_blobs` once per job-worker pass (off the write path).
  - A crashed writer's reservation holds capacity until the grace period ends.
- **Review:** round 1 (Codex plus the orchestrator) fixed seven findings:
  - the counter-table foreign keys that made a reservation wait on a workbench lock;
  - per-workbench admission at reservation;
  - silent depth truncation, and the path-prefix move guard;
  - the listing snapshot;
  - a missing global row now counts as drift;
  - reserved bytes now count in utilisation;
  - recovery tests moved to their own database.

  Round 2 findings recorded as **known limits, not fixed** (orchestrator, 2026-11-19: transient races or extreme cases that fail safe or self-repair):
  - Concurrent reservations from one workbench can both pass the approximate per-workbench check (statement snapshot), briefly holding global capacity until they commit or fail; the commit check stays exact.
  - A writer whose reservation was swept (only after waiting longer than the grace period) updates `staging_total` inside its version transaction, holding the global row until it commits.
  - Repair that recreates a missing `staging_total` row can include a reservation released during its snapshot; the next pass sees the mismatch and repairs again.
  - A listing authorises before its snapshot, and `listPath` resolves the folder before it, so a membership revoke or rename in that sub-second window can leak one listing or show a moved folder's new children (the same window existed before).
  - `folder_path` raises after 100,000 ancestors; acyclic depth isn't otherwise limited.
  - The per-workbench part of `staging_capacity_high` counts staged bytes only, not reservations.
- **Verification (testing agent, final code):** typecheck and lint clean; `npm test` api 238 passed + 2 opt-in skips (mock 45, others 11 and 37); API suite on S3 238 + 2, including all 12 `staging-counters.test.ts` tests; `compose-storage-sigkill.sh` PASS: 31 versions packed once, 9 still staged, orphan collected, all 40 verified, and every survivor job-worker metrics line had `staging_counter_mismatches` 0 (final `staging_reserved_bytes` 0); mock E2E 114/114; real E2E 47/47. Migration on existing data: a throwaway database migrated to 0012 and seeded (6 workbenches, 41 folders including non-ASCII names, 30 staged versions), then 0013: `folder_path()` matched the old view for all 41 folders, counters matched (0 mismatches, total 6,240 bytes).

