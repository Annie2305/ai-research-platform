---
title: "Phase 4 tickets run under an orchestrator that reviews and commits, with Claude workers that never commit"
author: Annieteng
date: 2026-11-18
branch: feat/phase-4-simulation
cost: { minutes: 15, tokens: 105422 }
id: l-174d69da
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/handoff.md"
  - ".scratch/mvp/orchestrator.md"
  - AGENTS.md
  - ".scratch/mvp/issues/20-decision-d06-simulation-cancel.md"
  - ".scratch/mvp/issues/22-simulation-end-to-end.md"
  - ".scratch/mvp/issues/38-idempotency-keys.md"
  - ".scratch/mvp/issues/39-company-llm-gateway-litellm.md"
  - docs/architecture/component-architecture.md
  - docs/specs/ai-research-platform-spec.md
---

## Decided
- Tickets 47, 48, 21, 22 and 34 run in that order under one orchestrator session (Product Owner, 2026-11-18). It gives each ticket to a fresh Claude worker sub-agent, reviews the diff, re-runs the checks itself, then commits, pushes the phase branch and rewrites the handoff.
- Workers implement and test only: no commit, no push, no handoff edit, no `Status: done`.
- Push the phase branch after every ticket that passes review. Never push to main or open/merge a PR unless asked.
- Run straight through to 34; stop only for an undocumented decision, an unplanned contract change, a check failing after two review rounds, a broken environment, or anything touching main.

## Tried and ruled out
- Codex workers through Orca with Claude reviewing: a second model's review was attractive, but needs more setup; Claude sub-agents were chosen as the simpler path.
- Committing locally and pushing only at the end: dropped so GitHub always holds each finished ticket.
- Pausing for the Product Owner after every ticket: slower; brief two-line reports per ticket replace it.

## Watch out
- One agent edits the shared Desktop checkout at a time; the orchestrator waits while its worker runs. Ticket 21 could run in parallel only in its own worktree.
- The orchestrator must re-run tests rather than trust the worker's report.
- A restarted orchestrator resumes at the first queued ticket not `Status: done`, and reviews any uncommitted worker changes first.

In the code:
- Brief and queue: .scratch/mvp/orchestrator.md
- Working rules pointer: .scratch/mvp/handoff.md › Working a ticket
- Branch: feat/phase-4-simulation
