---
title: "Python jobs are sent to the sandbox at most once and each job is collected on its own, so one slow download never discards another job's results"
author: Annieteng
date: 2026-12-05
branch: feat/phase-5-security
cost: { minutes: 60, tokens: 411755 }
id: l-eb62140d
scope: repo
status: active
src: agent
touches:
  - apps/api/src/python/worker.ts
  - apps/api/src/python/tool.ts
---

## Decided
- Once a POST to the Sandbox Manager may have happened (`submitted_attempt` set, read from the DB, not memory), the code is never sent again: a manager that forgets the execution or stays unreachable ends the job `sandbox_lost`.
- The job-worker steps each claimed job independently under its own fenced lease; archive reads are bounded by that job's own collection margin. Per-workbench and platform caps are counted and reserved under advisory locks (platform lock first), and a semaphore sized to the platform cap bounds bundles/results held in memory.
- Cancel is re-checked under the job row lock inside the output transaction; a late cancel commits only the log.

## Tried and ruled out
- Sequential collection: one large archive held other finished jobs past their tool deadline, the tool cancelled them and their outputs were discarded.
- Unbounded concurrency (batch 16): could stage many 256 MiB bundles at once.

## Watch out
- The two Python API test files share nothing only because each creates its own database; an in-process worker otherwise claims the other file's jobs.
- The tool deadline = queue budget + job timeout + one collection margin + grace; any new step in the job path must fit inside it.

In the code:
- apps/api/src/python/worker.ts (runCycle/claim/work, start gate, transient, collection)
- apps/api/src/python/tool.ts (waitForJob)
