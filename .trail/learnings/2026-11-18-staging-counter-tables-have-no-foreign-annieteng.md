---
title: "Staging counter tables have no foreign keys, so a capacity reservation never waits on a workbench lock"
author: Annieteng
date: 2026-11-18
branch: feat/phase-4-simulation
cost: { minutes: 19, tokens: 79924 }
id: l-fee5ae68
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/handoff.md"
  - ".scratch/mvp/issues/48-file-query-scale.md"
  - README.md
  - apps/api/migrations/0013_file_query_scale.sql
  - apps/api/src/chat/chat.ts
  - apps/api/src/files/files.ts
  - apps/api/src/job-worker/cycle.ts
  - apps/api/src/lineage/lineage.ts
  - apps/api/src/storage/storage.ts
  - apps/api/test/files.test.ts
---

## Decided
- The staging counter and reservation tables carry no foreign key to workbenches. A foreign-key check takes a KEY SHARE lock on the workbench row, and every file write holds that row FOR UPDATE for its whole version transaction. With a key, a reservation that had already locked the global total waited behind another workbench's write, which brought back the global queue that ticket 48 removed, and could deadlock with the stale-claim fallback.

## Tried and ruled out
- Foreign keys on the counter tables: they reintroduce the queue above (the regression test fails when the key is put back).
- One global counter row updated inside the version transaction (the audit's first suggestion): it holds a global lock until commit, which is what the ticket forbids. Global capacity is a short autocommit reservation instead.

## Watch out
- Any new statement that locks the global staging total must not touch a table with a foreign key to workbenches in the same statement or transaction.
- Delete staged rows only with DELETE: the counters are kept by statement triggers, which TRUNCATE skips.

In the code:
- apps/api/migrations/0013_file_query_scale.sql (staging_usage, staging_reservations, staging_total, triggers)
- apps/api/src/storage/storage.ts (reserve, commit, release, releaseStaleReservations, repairStagingCounters)
- apps/api/test/staging-counters.test.ts ("a second write's reservation ... never blocks other workbenches")
