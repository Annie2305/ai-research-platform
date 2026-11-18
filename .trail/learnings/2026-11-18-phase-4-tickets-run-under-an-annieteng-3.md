---
title: "Phase 4 tickets run under an orchestrator with a worker, a separate testing agent and a Codex reviewer; at most three review rounds"
author: Annieteng
date: 2026-11-18
branch: feat/phase-4-simulation
cost: { minutes: 42, tokens: 196465 }
id: l-329e3b47
scope: repo
status: active
replaces: l-07c8919c
src: agent
touches:
  - ".scratch/mvp/orchestrator.md"
---

## Decided
- Tickets run in order under one orchestrator (Product Owner, 2026-11-18). Roles (Product Owner, 2026-11-19): a fresh Claude worker per ticket implements it and runs only its nearest tests; a separate Claude testing agent runs every suite and measurement, edits no files and cleans up; Codex gpt-6.2-astra reviews read-only; the orchestrator schedules, judges, commits, pushes the phase branch and rewrites the handoff.
- At most three review rounds per ticket (Product Owner, 2026-11-19). Only major findings (data loss, security, wrong behaviour) go back to the worker; minor ones (unlikely, fail-safe, nice-to-have) are recorded in the ticket's Comments as known limits and the ticket finishes.
- Push after every ticket; never touch main. The session of 2026-11-18/19 did 47 and 48 only, for usage reasons; 21 is next.

## Tried and ruled out
- Codex as the worker (via Orca): more setup; Codex reviews instead, so a second model still checks the work.
- The orchestrator running every suite itself: moved to a testing agent so the orchestrator's context stays small.
- Unlimited fix rounds on Codex findings: each round surfaced smaller edge cases; capped at three with a major/minor bar.

## Watch out
- One agent edits the shared checkout at a time. The testing agent and Codex both run only after the worker stops and can run together; meanwhile the orchestrator edits only markdown.
- If Codex fails (auth, model), report it and continue with the orchestrator's review.

In the code:
- .scratch/mvp/orchestrator.md (queue, roles, review step, Codex command)
- codex exec -m gpt-6.2-astra -s read-only -C <repo> -o <out> - < <prompt>
