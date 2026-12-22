# 14: Recipe optimisation loop with a replaceable algorithm

**What to build:** Researchers want to give a layout and a goal, and have the platform propose recipes, simulate them, score the results and propose better ones, round after round, with the "how to pick the next recipes" algorithm replaceable. The algorithm will come from inside the company (its own IP), so the platform defines the seam and a mock now, and the real algorithm is connected inside the company. Design: ADR-026 (Proposed) › Recipe optimisation.

Source: Product Owner, 2026-12-23.

**Blocked by:** 13 (the loop needs the agent to continue after simulations); the company's answer to question 1 below decides which of the two shapes is built.

**Status:** needs-info

## What is known (Product Owner, 2026-12-23)

- The algorithm proposes a **batch** of recipes per round.
- A recipe is a **`.csv`** file.
- It runs on the company's Kubernetes, with GPU.
- It is company IP: its code, parameter ranges and any real recipe never go in this repository or to an outside service (version-control.md; deploy guide).

## Two shapes, depending on question 1

| The company's algorithm is | Shape | Platform work |
|---|---|---|
| **Knowledge**: rules and engineering judgement for revising a recipe | A **skill** in a Domain Bundle; the agent proposes the next batch of CSVs itself and the loop is ticket 13's continuations | Skill text and a recipe CSV schema; small |
| **A program**: a model or solver (GPU suggests this) | An **optimizer service** behind a platform-owned contract, like the Simulator (ADR-024): the platform sends the history, the service answers with the next batch | Contract, Mock Optimizer, the optimisation-run record and loop, an adapter inside the company |

In both shapes: the score is computed by the platform (an analysis script tool over the simulation results), so swapping the algorithm doesn't change how recipes are judged; the history lives in Workbench files and the optimisation record, never only in the chat (ADR-019 would end a long loop); and an engineer approves the chosen recipe before it counts as approved (ticket 35).

## Questions for the company

1. Is the algorithm rules and judgement (a skill) or a program (a service)? If a program: an HTTP service, a library, or part of the simulator (punderfill)?
2. Does it keep state between rounds, or can the platform send the full history each round? (Platform default: send it; the service keeps none.)
3. Its inputs: the recipe parameter space and constraints, the history (recipe CSV + score per candidate), the batch size. Its output: N recipe CSVs. Anything else (a model file, a random seed)?
4. The recipe CSV columns, units and allowed ranges (also ticket 35).
5. The objective: which results define "better" (C/E ratio target, no voids, fill time …), and who signs it off.
6. Stopping: round limit, simulation budget, "no improvement for K rounds".
7. Deployment: image and registry, GPU request, NetworkPolicy (job-worker as its only caller), licence limits.

## Checklist (service shape; trim for the skill shape)

- [ ] ADR-026's optimisation part Accepted by the Product Owner, with the company's answers
- [ ] Recipe CSV schema (from ticket 35 / the company), validated before a candidate is simulated
- [ ] `docs/api/optimizer-service.openapi.yaml` (platform-owned): propose(history, space, batch_size) → candidates
- [ ] Mock Optimizer (deterministic, for development and CI), on an internal network with the job-worker as its only client
- [ ] Optimisation run record: layout and material versions, objective, optimizer and version, rounds, candidates (CSV version, simulation, score), best so far, stop reason
- [ ] Loop in the job-worker: propose → submit N simulations → wait → score → stop or next round; cancel and budget
- [ ] Agent tools / skill to start, inspect and explain an optimisation; engineer approval of the chosen recipe
- [ ] Inside the company (Kimi K3): the adapter to the company's algorithm, verified like ticket 07

## Comments
