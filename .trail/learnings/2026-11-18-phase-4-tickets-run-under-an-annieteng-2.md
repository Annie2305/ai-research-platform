---
title: "Phase 4 tickets run under an orchestrator; Claude workers build, Codex gpt-6.2-astra gives an independent review"
author: Annieteng
date: 2026-11-18
branch: feat/phase-4-simulation
cost: { minutes: 1, tokens: 8687 }
id: l-07c8919c
scope: repo
status: active
replaces: l-174d69da
src: agent
touches:
  - ".scratch/mvp/orchestrator.md"
---

## Decided
- Tickets 47, 48, 21, 22, 34 run in order under one orchestrator (Product Owner, 2026-11-18). A fresh Claude worker per ticket implements without committing; the orchestrator reviews, re-runs the checks, commits, pushes the phase branch and rewrites the handoff.
- Each review also gets a read-only Codex gpt-6.2-astra review. Its findings are checked against the code before going back to the worker; dismissed ones are noted in the ticket.
- Push after every ticket; never touch main. Run straight to 34, stopping only for undocumented decisions, unplanned contract changes, two failed review rounds or a broken environment.

## Tried and ruled out
- Codex as the worker (via Orca): more setup; Codex reviews instead, so a second model still checks the work.
- Pushing only at the end, or pausing after every ticket: dropped for per-ticket pushes and short reports.

## Watch out
- One agent edits the shared checkout at a time. Codex runs read-only and only after the worker stops, so it can't run the suites; the orchestrator does.
- If Codex fails (auth, model), report it and continue with the orchestrator's review.

In the code:
- .scratch/mvp/orchestrator.md (queue, review step, Codex command)
- codex exec -m gpt-6.2-astra -s read-only -C <repo> -o <out> - < <prompt>
