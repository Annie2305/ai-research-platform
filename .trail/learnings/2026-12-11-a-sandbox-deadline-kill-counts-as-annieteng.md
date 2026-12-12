---
title: "A sandbox deadline kill counts as timeout once it is sent, and an exit is on time only if the engine's own clock proves it"
author: Annieteng
date: 2026-12-11
branch: feat/phase-5-security
cost: { minutes: 74, tokens: 716012 }
id: l-34e46f76
scope: repo
status: active
src: agent
touches:
  - apps/sandbox-manager/src/manager.ts
  - apps/api/src/python/sandbox-client.ts
  - ".scratch/mvp/handoff.md"
  - ".scratch/mvp/orchestrator.md"
---

## Decided
- Once the manager has *sent* a deadline kill to a sandbox that may be running (seen running at its deadline, its `start` unanswered, or its deadline state read failed), the outcome is `timeout` with no outputs, whatever the kill's HTTP reply says or whether one arrives. Ticket 29 keyed this on the reply arriving true; a late or lost reply then fell to a timestamp check and a killed run was reported `exited` with outputs (found by an independent review in ticket 50, reproduced on the real engine).
- An exit the manager first saw after its deadline, with no kill sent, is on time only if the engine's run time (`FinishedAt − StartedAt`, one inspect) fits in `deadlineMono − startedMono` + 250 ms. Engine timestamps are never compared with the manager's clock.
- Repo-wide: compare times from one clock (convention › Clocks). In-process deadlines are monotonic; DB-anchored times are compared in SQL with `clock_timestamp()`.

## Tried and ruled out
- Comparing `FinishedAt` with a wall-clock `deadlineAt` (ticket 29): two hosts' clocks, and the Colima VM steps back about 100 ms every 20–30 s.
- Proving a stop came before a kill from `FinishedAt − StartedAt`: an engine clock step inside the run shrinks that span (Codex round 1, H1).
- Treating "fits in `deadlineMono − startSentMono`" as on time: that is the most time the program could have had, so it doesn't prove the deadline was met (H4).

## Watch out
- The price is fail-safe: a rare on-time exit whose `wait` was lost, with a failed deadline read, a slow `start` reply, or an engine clock step forward, ends `timeout` without outputs.
- Timeouts computed from `performance.now()` are fractional. `AbortSignal.timeout()` throws on a non-integer, which broke every real `run_python` while all the fake-manager tests passed. Round timeouts up, and run `python-sandbox.test.ts` on the real manager whenever the job-worker's manager calls change.

In the code: `apps/sandbox-manager/src/manager.ts` (`killSentToLive`, `engineVerdict`, `onDeadline`, `supervise`); `apps/api/src/python/sandbox-client.ts` (integer timeouts); `docs/audits/2026-12-08-clock-comparison-audit.md`.
