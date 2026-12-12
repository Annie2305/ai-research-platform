# HC-06: Define and implement recovery of deleted files and folders

Status: done
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Delete confirms and retains versions, but the Explorer has no Undo, Trash or Recently Deleted entry point. The file identity disappears from the tree. Start at `apps/web/components/explorer/delete-dialog.tsx` and `file-explorer.tsx`.

## Decided policy (Product Owner, 2026-12-12)

- Deleting a file or folder moves it to a **Trash**. Nothing is erased at delete time.
- Items stay in the Trash for **30 days** from deletion and can be restored during that time.
- After 30 days they are **purged automatically and permanently**: the logical identity and all its retained versions. The 30 days are measured on one clock (the database's; see the Clocks row in `docs/conventions.md`).
- The Trash entry should show when each item will be purged.

## Acceptance criteria

- [x] Implement the decided policy above: a Trash entry point in the Explorer, restore within 30 days, and an automatic purge job after 30 days, with tests for the boundary (just before / just after 30 days).
- [x] Define recovery semantics and the authorized roles: listing deleted identities, restoring files/folder subtrees, destination/path collisions and missing/deleted parents.
- [x] Define how existing read-only sharing behaves after deletion, restore and purge (record it in the ticket Comments).
- [x] Extend the API contract and generated types before implementing matching mock/real recovery routes; enforce authorization server-side.
- [x] Add Recently Deleted (or an equally explicit documented recovery path) with contextual restore actions, loading/error states and clear result feedback.
- [x] Restore the deleted logical identity with its retained versions/provenance according to the agreed policy. Restoring an older version of a visible file remains a separate action.
- [x] Keep conflicts and failed restores recoverable; refresh the Explorer on success. Do not offer a cosmetic Undo before backend recovery exists.
- [x] Add API and browser coverage for file/folder recovery, collision handling, permissions, sharing and preserved version identity/history.

## Scope and dependencies

The Product Owner settled the retention policy on 2026-12-12 (above). The remaining policy items (roles, path collisions, missing parents, sharing) are for the implementer to propose, record in Comments, and confirm in review. Coordinate with [MVP 15](../../mvp/issues/15-unified-file-storage-tracer.md) (real file CRUD/storage). Its “restore” scope currently includes version restoration and must not be assumed to implement undeleting a logical identity. Workbench recovery is outside this finding. The 30-day purge is now in scope.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-12-12 — Product Owner decision: Trash with a 30-day automatic permanent purge. Status moved to ready-for-agent.

2026-12-12 — Implemented, awaiting review (uncommitted; Status left for the orchestrator). Contract 0.4.20, migration 0021. Policy choices for review, each picked to match existing code:

- **Roles.** Any workbench member can list the Trash (`workbench.read`, same as the tree). Owners and editors can restore (`file.write`, same as delete). Viewers get 403. Non-members and grantees get 404, the existing rule for resources they can't see. Restores are audited as `file.undelete`/`folder.undelete`. The purge is audited as `file.purge`/`folder.purge` with the system actor.
- **What is an entry.** Each delete makes one entry. A folder entry restores exactly what was deleted with it. Items deleted separately earlier stay their own entries, so they don't come back unasked.
- **Collisions.** A restore never overwrites or merges. If the name is taken, the API returns 409 `conflict` with `suggested_name` (`a (2).txt`). The UI offers "Restore as “…”" and resends with `name`. Nothing changes until the user picks a name.
- **Missing or deleted parent.** If the original folder is still live, the item goes back there. If that folder is in the Trash, the item goes to the workbench root, and the Trash row says so before the restore. Restoring never brings back a deleted ancestor implicitly. This also keeps a live item from ever sitting inside a deleted folder.
- **Sharing.** A delete revokes the read-only grants on the item and its subtree. `revoked_by` is the deleter, and the delete's audit details count them (`grants_revoked`). A restore never brings a grant back. Ancestor grants still cover the restored item as they do for any live item. A purge leaves the revoked grants revoked; their targets no longer exist. Reason: a grant that came back silently would re-share data the owner had chosen to remove.
- **Purge.** Entries are hidden and unrestorable once `deleted_at + TRASH_RETENTION_DAYS × 24 h <= clock_timestamp()`, all compared in SQL. The job-worker purges up to 100 entries per cycle. It removes files, folders and versions, then forgets their bytes through `apps/api/src/storage`. Standalone objects are orphaned and GC'd after `STORAGE_ORPHAN_GRACE_SECONDS`. Packs are compacted, then the old pack is GC'd. A purge is postponed while a queued or running job pins one of its versions. Afterwards, run and execution inputs and logs keep the name only. Lineage edges and audit events keep the IDs, and purged nodes show as redacted.
- **Retention** is the `TRASH_RETENTION_DAYS` config (default 30, minimum 1), documented in the README and deployment.md. The UI shows absolute dates ("Permanently deleted on …"), so it never compares the browser clock with a database time.
- **Evidence** (scratch copy, local Postgres and Redis):
  - API `test/trash.test.ts`: 10/10 on the filesystem store; with `storage.test.ts`, 36/36 on S3 (SeaweedFS). The boundary test checks 30 days minus 1 minute (kept) against 30 days plus 1 second (purged).
  - Nearby API suites pass: files, grants, role-matrix, startup, storage, lineage, simulations, python, staging-counters, content.
  - mock-api: 77/77, including the boundary on the mock clock.
  - web vitest: 68/68.
  - Playwright `trash.spec.ts`: 4/4 on mock and 4/4 on the real backend.
  - typecheck and eslint are clean.
  - Not run here: the full suites.

2026-12-12 — Review round 1 fixed (orchestrator's decisions; uncommitted, Status unchanged). Contract 0.4.21; migration 0021 was rewritten (never committed). These replace the earlier notes where they differ:

1. **Compaction race.** The replacement pack is committed the way the packer commits a pack. Its row is locked and must still be `uploading`. If orphan GC took it, nothing moves and the old pack stays authoritative. Every compaction transaction locks versions, then entries, then objects, the same order as the purge.
2. **Items deleted before 0021.** Each one is its own entry (orchestrator decision). Restoring a legacy folder restores only that folder. Its legacy children restore into it if it is live, and to the root otherwise. Nothing is resurrected, and an entry never collides with itself.
3. **Retention clock.**
   - `trashed_at` is read with `clock_timestamp()` after the workbench lock is held. `purge_after` is fixed from it at delete time. Listing, restore and the purge all read `purge_after`; `deleted_at` is kept for history.
   - Legacy rows get `trashed_at` = migration time and 30 days from the upgrade (orchestrator decision).
   - A folder entry is purged only when every entry inside it is due. Otherwise it is postponed.
4. **Compaction size.** No object below the packer's target (minimum + margin) is ever uploaded. If the survivors reach the target, they become a new pack. Below it, they go back to staged bytes inside the staging limits. They are reserved like a small write, so no transaction holds the global staging counter. The ordinary packer then packs them again with other bytes, and the old pack is orphaned. If staging is full, the pack waits for a later pass. This is documented in the Storage convention.
5. **Retention config.** `TRASH_RETENTION_DAYS` must be at least 30. Startup refuses a lower value, like other config errors (the mock too). Deadlines never move after delete.
6. **Starvation.** A postponed entry (pinned by a job, an entry inside it not yet due) or a failed one gets `purge_retry_at` = now + 15 minutes. The purge's selection skips it until then, so it never blocks the others.
7. **Mock.**
   - The purge runs before every request on both mock servers.
   - Listing and restore check the fixed `purge_at` on their own, so an expired restore is always 404.
   - The restore looks the entry up after the purge.
   - The purge waits while a running mock simulation pins a version.
8. **Names.** `suggestedName` (API and mock) always returns a valid name of at most 255 characters. It shortens the base; an extension too long to leave one character of base is treated as part of the name. In the dialog, the user can edit the name for "Restore with this name".
9. **Dialog.** After a successful restore it quietly refetches the list. Every load bumps a request token, so a "Show more" response that is still in flight is dropped.
10. **Grants.** The migration revokes still-active grants on deleted items (`revoked_by` = the deleter, or the workbench creator if that isn't recorded). The purge also revokes any it finds, as a defensive measure, and counts them in the audit details.

Also:
- (a) `test/trash.test.ts` runs on its own database and object store.
- (b) There is a browser test for a grantee across delete and restore. The browser restore test compares version IDs, numbers and checksums before and after.
- (c) The spec now cites the decision: PR-5.5 and the MVP out-of-scope list.
- (d) Contract bumped to 0.4.21: `retention_days` minimum 30, and the wording that each deadline is fixed at delete time.

**Evidence** (`wt-hc06` copy, local Postgres and Redis):
- API `trash.test.ts`: 19/19, three runs. With `storage.test.ts` on S3 (SeaweedFS): 45/45.
- Nearby API suites, 558/558: storage, staging-counters, storage-config, files, grants, role-matrix, startup, lineage, simulations, python, content, job-worker-process.
- mock-api: 79/79. web vitest: 68/68.
- Playwright `trash.spec.ts`: 6/6 on mock and 6/6 on the real backend.
- typecheck and eslint: clean.
- `trail check`: exits 1 on keyword matches across the whole branch diff, none of them a real conflict. The "global counter row inside a transaction" learning led to the reservation change above.

2026-12-12 — Review round 2 fixed (uncommitted, Status unchanged). Contract 0.4.22; migration 0021 updated again (it has never been committed).

1. **Mock live data.** In the mock, `createFolder` now refuses a deleted parent with 404, as the API does. Moves already refused one. The mock purge also skips, and logs, any entry with something live inside it, mirroring the API's guard.
2. **A read during a re-stage.** `Storage.located` re-reads the version's state whenever the location its state named is gone. It follows the move either way (staged→packed or packed→staged), up to 4 lookups. Only a location missing for the state the version still has is an integrity failure. The test commits a re-stage at a new fault point, `read.before_locate`, between the reader's state read and its pack-entry lookup.
3. **Compaction starvation.** A pack that can't be compacted now (staging full, or a failure) gets `storage_objects.compact_retry_at` = now + 15 minutes. It is skipped until then, and afterwards ordered by that time (`COALESCE(compact_retry_at, status_changed_at)`), so packs never tried go first.
4. **Purge rotation.** Eligible entries are ordered by `COALESCE(purge_retry_at, purge_after)`, so an entry that was tried and blocked goes behind entries never tried, however far apart the passes are.
5. **Clocks.** These now use `clock_timestamp()` read after the locks are held, instead of `now()`:
   - `status_changed_at`, set by the purge (`forget`) and by both compaction branches (and the emptied-pack orphaning);
   - the migration's legacy `trashed_at` and `purge_after`, read once per statement, so the two are exactly 30 days apart.
6. **The global staging counter.** I chose "delete staged blobs last" over a reservation-style release, for two reasons:
   - A release can't work here: the `staged_blobs` delete trigger always decrements `staging_total`.
   - Deleting staged rows in an earlier, separate transaction would lose the bytes if the purge is then postponed or fails.

   So migration 0021 makes the staged-blob foreign key `DEFERRABLE INITIALLY IMMEDIATE`. `Storage.forget` defers it, unlinks the objects, and returns `finish`. The purge runs `finish` as its last statement, so the global row is held only until the commit right after. Everywhere else the key is still checked immediately.
7. **Mock simulations.** A simulation now shows a purged input by name only (`version_id` and `sha256` null), and its results leave out a purged output, matching the API.
8. **Dialog.** A failed refresh after a restore replaces the possibly stale list with "Couldn't refresh the Trash: …" and Try again. A superseded "Show more" always resets its button.
9. **Unknown deleter.** `TrashItem.deleted_by` is nullable (contract 0.4.22, types regenerated). The dialog shows "(who deleted it wasn't recorded)". The migration revokes such an item's grants as the workbench creator.

**Evidence:**
- API `trash.test.ts`: 21/21, run twice. New tests cover the read during a re-stage, 11 blocked packs plus one compactable, the far-apart-passes rotation, the migration clock bounds, and a legacy item with no deleter.
- trash, storage and staging-counters on S3 (SeaweedFS): 59/59.
- Nearby API suites: 558/558.
- mock-api: 81/81, including deleted-parent refusal, the live-item purge guard, and purged simulation input and output.
- web vitest: 68/68.
- Playwright `trash.spec.ts`: 7/7 on mock and 7/7 on the real backend. The new test covers a failed post-restore refresh while "Show more" is in flight, and a null deleter.
- typecheck and eslint: clean.

**Not tested directly:** the `clock_timestamp()` stamps on `status_changed_at`, and the fact that the purge's global counter lock is held only for its last statement. Both are checked by review and by counter consistency, not by a timing test.

2026-12-12 — Final micro-fix round (Product Owner: one targeted fix, verified by tests and the orchestrator's review; no further Codex round). Uncommitted, Status unchanged, contract still 0.4.22. These replace the round-2 notes where they differ:

1. **Double move during a read.** `Storage.located` now loops on state and location: after a miss it re-reads the state and looks again. It fails only when a re-read shows the same state that just missed (no move in between), or after `LOCATE_ATTEMPTS` = 6 looks. So packed→staged→packed is followed, not reported as an integrity failure. Fault points: `read.before_locate` and the new `read.after_miss`. The test re-stages at the first point, then uploads and repacks at the second. The read succeeds, and the version ends up in a new pack.
2. **Busy packer lock.** `compactPacks` now picks one pack at a time. A workbench whose packer lock is busy is excluded for the rest of the pass, so its packs no longer hold slots in the oldest-ten batch. Its packs are not postponed. Test: the lock is held on a workbench with 11 old packs, and another workbench's pack is still compacted in the same pass.
3. **Purge orphan stamp.** The `status_changed_at = clock_timestamp()` stamp on an emptied pack or object now runs inside `finish()`, the purge's last statement. Test: the purge is held on a run-input row lock, and the stamp is at or after the release.
4. **Deferred FK checks at commit — known limit.** `SET CONSTRAINTS … IMMEDIATE` before `finish` can't work: the staged rows still reference the versions being deleted until `finish` removes them. So the deferred checks still run at commit while the `staging_total` row is held. Their cost is one index probe per purged version, bounded by one Trash entry's versions. Recorded in `docs/conventions.md`.
5. **Dialog.** While a refresh is pending (after a restore, or on Try again), Show more is disabled and shows "Loading…". It can't supersede the refresh. New Playwright test: the refresh is held, a forced click makes no cursor request, and after the release the refreshed list wins and Show more works once.
6. **Trash cursor.** The cursor's timestamp is validated strictly, by format and by a calendar round-trip. `2026-02-30|<uuid>`, `2026-02-30 10:00:00+00|<uuid>` and a `25:00` time are 422.
7. **Restore body.** An omitted body is fine. Any other non-object body (JSON `null`, a string, an array) is 422 on both backends.

The three tests in `trash.spec.ts` that used a fixed `child.txt` now use unique names. Under `--repeat-each`, entries left by earlier runs in the same workbench's Trash made the locators ambiguous.

**Evidence** (scratch copy, local Postgres and Redis):
- API `trash.test.ts`: 24/24, run twice.
- storage, staging-counters, storage-config, files, content and job-worker-process: 70/70.
- mock-api: 81/81, including the restore bodies `null`, `"r.txt"` and `[]`, the `2026-02-30` cursor, and a POST with no body.
- web vitest: 68/68.
- Playwright `trash.spec.ts`: 8/8 on mock and 8/8 on the real backend. With `--repeat-each`: 24/24 on mock (×3) and 16/16 on the real backend (×2).
- typecheck and eslint: clean.

2026-12-12 — **Done** (orchestrator). Three Codex `gpt-6.2-astra` review rounds (read-only), then the Product Owner chose one final targeted micro-fix round with no further Codex round (as for ticket 28). Round 1 found a compaction race that could lose a live file's bytes, unreliable legacy grouping and a retention clock that started before the lock; round 2 a mock purge of live data, a read failing during a re-stage and compaction starvation; round 3 a double-move read failure and smaller items. All fixed except the known limits below. Orchestrator micro-fix: the per-row restore error now ends its server message with a full stop before "Try again." (screenshot review).

Final verification (testing agent, own scratch copy, Mac on AC): `npm run typecheck` and `npm run lint` pass; `npm test` — API 832 passed / 2 skipped on the filesystem store, mock-api 81/81, web 68/68, agent-runtime 40/40, sandbox-manager 116/117 then 117/117 on re-run (one intermittent manager-crash test, untouched by HC-06); API suite on S3 (SeaweedFS) 832 passed / 2 skipped; mock E2E 209/209; real-backend E2E 108/108; `compose-topology-check.sh` PASS (68 checks). Known flaky `file-explorer.spec.ts:148` (root drop): 9/32 failing when run alone, no worse than before (7/16). After the micro-fix: `trash.spec.ts` 8/8 on the mock, web typecheck and lint clean. Screenshots at 1440×900 and 390×844, light and dark, reviewed.

Known limits (minor, fail-safe):
- Deferred foreign-key checks run at commit while a purge holds the global `staging_total` row: one index lookup per purged version, bounded by one Trash entry (conventions › Trash).
- A version purged while it is being read gives an integrity failure instead of 404 (only items 30 days in the Trash, invisible to users).
- Postponed or failed purges and compactions retry after a fixed 15 minutes (`TRASH_RETRY_MINUTES`, not configurable).
- Re-staged survivors of a compaction start a fresh staging age; a quiet workbench can raise the existing staging-age alert.
- At 390 px the "Restore with this name" field is narrow (about 20 characters visible), and a row's restore error near the bottom of the list isn't scrolled into view (it is a `role="alert"`).

