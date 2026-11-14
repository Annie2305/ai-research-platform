# 16: Per-workbench packing, standalone large files, recovery

**What to build:** Small staged files are packed into per-workbench S3 objects that meet the minimum size, large files are stored as verified standalone objects, and crashes at any packing step lose nothing (ADR-003, ADR-004, AC-06, AC-07).

**Blocked by:** 15 Unified File Storage tracer bullet

**Status:** done

- [x] A 10 KB CSV is readable immediately; with enough same-workbench filler it is packed into an object of at least the minimum size, and reads are unchanged
- [x] No pack ever contains entries from two workbenches; a cross-workbench pack entry is rejected by the database
- [x] Fault injection at every pack step, plus one SIGKILL of the job worker mid-pack, loses no committed version and creates no duplicates; orphans are detected
- [x] Staging capacity limits and backlog-age metrics behave as specified

## Comments

2026-11-15 — Implemented on `feat/phase-3-storage` (Claude; Codex reviewed read-only).

- **Schema (migration 0009):** `storage_objects` (workbench NOT NULL, kind, key, size, SHA-256, `compression='none'`, `uploading|verified|orphaned|deleted`), `pack_entries` (unique per version) and `standalone_entries`. Composite FKs on `(pack_id, workbench_id, kind)` and `(file_version_id, workbench_id)` make cross-workbench entries impossible (ADR-004).
- **Storage module** (`apps/api/src/storage`): replaceable `ObjectStore` (S3 via `@aws-sdk/client-s3` 3.1158.0, `npm audit --omit=dev` 0 vulnerabilities; a filesystem store refused outside local/ci). `Storage.prepare` uploads and reads back bytes ≥ min+margin as standalone objects *before* the version transaction; `Storage.commit` stages small bytes (with capacity admission under a transaction advisory lock) or links the standalone object inside it. Every upload first records an `uploading` row, so uncommitted objects are always findable. Reads: staged row, ranged GET or GET, then length + SHA-256; a mismatch or missing object is a 500.
- **Pack job** `runPackJobNow(workbenchId)`: one workbench under a session advisory lock; keyset-paged selection oldest first to the target (oversize legacy staged files pack alone when oldest); build, check final size; record; upload; read back and verify; one transaction locks the versions still `staged`, inserts entries, flips to `packed` and marks the object verified; then idempotent cleanup of staged bytes. Fault points after every step (`PACK_FAULT_POINTS`, `STANDALONE_FAULT_POINTS`).
- **Recovery:** orphan detection (`uploading` past grace with no entries), GC that waits a further grace before deleting (a timed-out PUT may still land), and a periodic reconcile that re-deletes keys whose row is `deleted` and reports (never deletes) rowless keys.
- **job-worker** (`src/job-worker`, Compose service, `npm run job-worker -w @arp/api`): stateless passes of pack/cleanup/orphans/GC/reconcile plus a JSON `storage metrics` log line; alerts `staging_capacity_high` (80 %), `retention_sla_breached`, `orphaned_objects` at warn. `STORAGE_TEST_FAULT=<point>:<hang|crash>` is the in-process fault hook, refused outside local/ci.
- **Development defaults** (spec leaves them open; README › Object storage table): min object 256 KiB + 32 KiB margin (also the standalone threshold), pack max 64 MiB (must be ≥ 2× threshold), staging 2 GiB total / 256 MiB per workbench, retention SLA 24 h, orphan grace 1 h, pass interval 10 s. Over the staging limit, small writes get retryable 503 `staging_capacity_exceeded` (contract 0.4.7 adds it to save, copy and restore). The unpackable-file fallback (F-05/F-51) remains open: low-volume workbenches stay staged and raise the SLA alert.
- **Compose:** SeaweedFS 3.97 is the S3-compatible store (MinIO images could not be pulled from Docker Hub or quay.io here) with a one-shot bucket job; API, agent-worker and job-worker share one storage env. The API host port is now `ARP_API_PORT` (default 8080).
- **AP-04 lint:** `@aws-sdk/*` imports and SQL naming the physical tables are rejected in `apps/api/src` outside `src/storage`.
- **Codex review** found four issues, all fixed with tests: late PUT after GC (GC delay + reconcile), concurrent cross-workbench global capacity (advisory lock), 20 000-row selection limit (keyset paging; first attempt repeated rows because JS `Date` truncates microseconds, now carried as text), pack max equal to the threshold could stall (validation ≥ 2×, oversize candidates skipped). A reconcile that deleted rowless keys was itself unsafe for a bucket shared with another database (the process test exposed it); it now only reports them.

Validation:

- `npm run typecheck -w @arp/api`, `npm run lint`: pass.
- `npm test`: api 159 passed / 1 live-provider skip; web 44; mock 11; agent-runtime 37. (One run had a transient agent-runtime import-boundary failure and one lint error while another person's E2E build ran in this checkout; both passed on rerun without changes.)
- API suite against S3: `TEST_S3_ENDPOINT=http://127.0.0.1:58333 … npx vitest run` (SeaweedFS container): 159 passed / 1 skip. `test/storage.test.ts` (23 incl. edge cases) passed 3× consecutively on S3.
- AC-06: 10 KB CSV readable at once and staged; another workbench's 30 files don't count; with 30 same-workbench fillers a ≥288 KiB pack is verified, staged bytes cleaned, all reads byte-identical via ranged GETs; store keys equal verified objects. Constraint probe: both cross-workbench `pack_entries` inserts and a standalone entry against a pack fail with 23503.
- AC-07: crash at each of 7 pack points and 4 standalone points: no committed version lost or duplicated, orphans detected exactly when an intent was recorded and not committed, GC removes them, the next pass packs each version once. Process test (`job-worker-process.test.ts`, own database and store): worker SIGKILLed at `pack.after_upload`; all 40 versions still staged and readable; a restarted worker packs once, orphan `deleted`, keys = verified objects.
- Compose-level SIGKILL: `apps/api/scripts/compose-storage-sigkill.sh` → `PASS: 31 versions packed once, 9 below the minimum still staged, orphan collected, all 40 verified` (run twice).
- Capacity/metrics: per-workbench and global limits refuse small writes (service and HTTP 503 retryable) while standalone writes proceed; packing frees room; concurrent cross-workbench writes admit at most one; metrics report backlog bytes/age and raise SLA and capacity alerts.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket16 E2E_REDIS_URL=redis://127.0.0.1:56379/14 npm run test:e2e:real`: 35/35 (job-worker running with a 4 KiB minimum). An earlier run failed 2 Settings footer tests that belonged to another person's uncommitted Settings work in this checkout, not to storage.
- `DO_NOT_TRACK=1 trail check`: no conflicts.
- Mock E2E and the production web build were not rerun: ticket 16 changes no web code.
