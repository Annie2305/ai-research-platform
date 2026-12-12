---
title: "Deleted files go to a Trash with a fixed purge date, and moving stored bytes means every reader must follow them"
author: Annieteng
date: 2026-12-12
branch: feat/phase-5-security
cost: { minutes: 79, tokens: 207778 }
id: l-b1d0b3ef
scope: repo
status: active
src: agent
touches:
  - ".scratch/ui-healthcheck/issues/06-deleted-file-recovery.md"
  - ".scratch/ui-healthcheck/tickets.md"
  - ".scratch/mvp/handoff.md"
  - docs/architecture/security-boundaries.md
  - ".scratch/mvp/issues/50-ra01-deadline-verification.md"
  - ".scratch/mvp/orchestrator.md"
  - apps/api/src/agent-worker/runner.ts
  - apps/api/src/library/seed.ts
  - apps/api/src/python/executions.ts
  - apps/api/src/python/sandbox-client.ts
---

## Decided
- The Product Owner chose a Trash with a 30-day automatic permanent purge (2026-12-12). The purge date is fixed when the item enters the Trash, read from the database clock after the workbench lock is held, so lock waits, config changes and API/worker config drift can't shorten it. Retention can't go below 30 days.
- Items deleted before the Trash existed each became their own entry and got a fresh 30 days from the migration: equal `deleted_at` values can't prove which items were deleted together (the old folder delete rewrote descendants' timestamps), and grouping them resurrected separately deleted files or collided on restore.
- Deleting revokes shares; restore never brings them back.
- After a purge, survivors in a pack that would be below the store's minimum part size go back to staging for the normal packer, never into an undersized pack.

## Tried and ruled out
- `SET CONSTRAINTS ... IMMEDIATE` before the staged-byte delete, to keep the global staging counter lock short: staged rows still reference the versions being deleted until that last statement, so it fails. The deferred checks at commit are a known limit (bounded by one entry's versions).

## Watch out
- Once compaction can move bytes (packed to staged, then packed again), every reader must re-read the version's state when its location is missing and follow it, and only call it an integrity failure on a stable re-read. Codex found a lost read after each of two fixes; fault points `read.before_locate` and `read.after_miss` test it.
- Compaction must lock the replacement pack and require it still `uploading` at commit, or orphan GC can delete it first and a live file loses its only copy.
- Purge and compaction batches must rotate blocked items (retry times, skip busy workbenches), or a few pinned entries or a busy workbench starve everyone else.

In the code: apps/api/migrations/0021_trash.sql (trashed_at, purge_after, purge_retry_at, compact_retry_at, deferrable staged-bytes FK); apps/api/src/files/files.ts (restoreEntry, purgeExpiredTrash); apps/api/src/storage/storage.ts (located, compactPacks, forget/finish); TRASH_RETENTION_DAYS; HC-06 Comments for the full review history.
