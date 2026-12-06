---
title: Python worker_lost via kept leases
author: Annieteng
date: 2026-12-06
branch: feat/phase-5-security
cost: { minutes: 8, tokens: 397557 }
id: l-7caeb004
scope: repo
status: active
src: agent
touches:
  - "apps/api/src/python/worker.ts#PythonWorker"
  - apps/api/test/python.test.ts
---

A sent python_execution job stays leased to the job-worker that sent it until it ends: at the end of each step work() keeps the lease with an UPDATE (if that UPDATE fails outside shutdown, the job is released and another job-worker continues it), and PythonWorker.renewAll renews every held lease on its own timer, one row at a time with FOR UPDATE SKIP LOCKED, never from the pass loop. All lease writes use clock_timestamp(). A held row another transaction has locked can't be renewed while locked; its renewal then waits in that row's lock queue on a connection of its own (renewWhenUnlocked; no connection: log, retry on the next tick) and renews as the lock is released, ahead of claims (which never wait and need the lease expired at clock_timestamp()), except in the instant between two queued attempts. Takeover and hand-off are only what the database writes say: a claim that takes over an expired, not released, lease on a sent job sets sandbox_executions.worker_lost_at in the same statement, so a failure after the claim, and every retry, still ends worker_lost (AC-16c, AR-6.5b; the code is never resent); the DELETE follows only a successful terminal commit and cleanup_pending_at keeps it owed until the manager confirms; the SIGTERM hand-off (drain) holds only if a release UPDATE succeeds; failed releases are retried, and one that keeps failing leaves the lease to expire (then worker_lost). Outputs of a run-owned job commit only if its agent run is running with a lease live at clock_timestamp() at the last check before the terminal write (after both the run and job locks); a lease expiring between that check and COMMIT still commits. finish() (no output files) checks the run lease before taking the job lock and the cancel flag under it. Consequence for tests: a second PythonWorker can't step a sent job until the first drains or its lease expires; undrained workers keep renewing (halt() simulates a killed process; wait a moment after it, since a renewal already sent can land), and their leftover jobs hold the database-wide platform cap. Step with the same worker, or drain it first. Ruled out: per-process heartbeat rows (a job polled by another worker would still be blamed on the dead one).
