---
title: "The recipe iteration loop is handed to the company agent, because the platform does one round through chat but nothing resumes the agent after a simulation"
author: Annieteng
date: 2026-12-22
branch: feat/phase-6-deployment
cost: { minutes: 1, tokens: 1683 }
id: l-3101b54a
scope: repo
status: active
src: agent
touches:
  - docs/integrations/company-agent-handoff.md
  - docs/decisions/initial-adrs.md
  - ".scratch/phase-6/issues/13-continue-after-simulations.md"
  - ".scratch/phase-6/issues/14-recipe-optimization-loop.md"
  - ".scratch/phase-6/issues/15-agent-run-limits.md"
---

## Decided
- A fitness review (Product Owner, 2026-12-23) of layout -> recipe -> simulate -> analyse -> iterate found the platform does one round through chat, not the loop. The reason is that `run_simulation` returns at once, the agent can only poll inside its turn, and `sendMessage` is the only way a run starts, so a real simulation that outlives the turn needs a person to type "continue". Also: no per-run tool-call or time limit; no next-recipe algorithm concept; no recipe format; no engineer approval.
- The Product Owner handed all of it to Kimi K3 inside the company, because it depends on the real simulator and on how engineers use the platform. Continuation (13) and run limits (15) need no company answer; the optimisation seam (14) waits on whether the company's algorithm is rules (a skill) or a program (a service like the Simulator, ADR-024).
- The algorithm is company IP, proposes a batch of CSV recipes per round, runs on company K8s with GPU. Its code, ranges and real recipes never go in this repo.
- ADR-025 stays reserved for ticket 06's sandbox runtime; the recipe-loop draft is ADR-026 (Proposed).

## Tried and ruled out
- `/code-review ultra` for this question: it reviews a diff for bugs, not whether the platform fits a use; and with no argument it diffs the branch against `main`, which after PR #7 held almost nothing.
- "Just a skill" for a GPU algorithm: a skill is text for the agent and runs nothing; the platform has no tool kind that calls an outside service (script tools run in the Python sandbox, which RA-01 keeps off in production until 06).

## Watch out
- Plain `grep -r` over `apps/` hung past the 2-minute timeout in this iCloud-synced checkout; `trail grep` answered at once.
- Continuations spend model tokens with no one present: ship 15 with or before 13.

In the code: `apps/api/src/simulation/tools.ts` (polling-only descriptions), `Chat.sendMessage` in `apps/api/src/chat/chat.ts`, `limits` in `apps/api/src/agent-config/schema.ts` (only `python.job_timeout_s`); handoff § 3.6; ADR-026; tickets 13-15.
