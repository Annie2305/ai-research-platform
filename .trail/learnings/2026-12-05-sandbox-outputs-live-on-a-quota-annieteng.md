---
title: "Sandbox outputs live on a quota-sized tmpfs read back through the engine, and inputs mount by volume sub-path"
author: Annieteng
date: 2026-12-05
branch: feat/phase-5-security
cost: { minutes: 26, tokens: 686748 }
id: l-58ab4c1d
scope: repo
status: active
src: agent
touches:
  - apps/sandbox-manager/src/manager.ts
  - apps/sandbox-manager/src/outputs.ts
  - compose.yaml
---

## Decided
- Inputs: staged on a named volume, mounted read-only at /input by volume sub-path (needs Engine API 1.45+; older engines are refused at start).
- Outputs: a per-execution tmpfs volume sized to the quota, so the kernel enforces it; a locked-down keeper container holds it after the sandbox exits and the manager reads /output through the engine's archive API, never through the sandbox. Collection charges logical bytes (sparse files at full length) and counts every regular file.
- The manager has no credentials (env allowlist), restarts with Compose, and kills its own labelled sandboxes before anything else at startup.

## Tried and ruled out
- Trusting the tmpfs quota alone: sparse files fit the tmpfs but expand on the host when copied.
- Treating a missing container/volume ID as "nothing to clean": a lost create response leaves the resource; cleanup sweeps by execution + instance labels.

## Watch out
- Every engine call needs a timeout except the `wait` long poll; residual engine-misbehaviour gaps are listed in ticket 26/28.
- One manager per staging volume; tests need SANDBOX_TESTS_REQUIRED=1 to fail instead of skip without a runtime.

In the code:
- apps/sandbox-manager/src/manager.ts (launch, collect, release, startup reap)
- apps/sandbox-manager/src/outputs.ts (byte budget, hard links, file count)
- compose.yaml (sandbox-manager service, sandbox-control network)
