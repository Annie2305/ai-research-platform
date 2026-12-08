# 50: Verification to lift the RA-01 suspension (deadline classification)

**What to build:** The Product Owner (RA-01 risk owner) suspended the RA-01 acceptance on 2026-12-08 after ticket 29 found that a Sandbox Manager deadline kill could be reported as a natural exit with outputs collected (wall-clock `FinishedAt` compared with a monotonic deadline; fixed in `f401dae`; containment held). This ticket produces the evidence the Product Owner asked for before deciding whether to lift the suspension (Product Owner, 2026-12-08: items 1–3 only).

**Blocked by:** 29 MVP exit

**Status:** ready-for-agent

- [ ] **Kill latency measured and bounded:** a test measures, for a CPU spin and a sleeping program, the time from the execution's deadline to the sandbox container being confirmed stopped by the engine, on the real manager (`SANDBOX_TESTS_REQUIRED=1`), and asserts an upper bound (propose one from the measurements, e.g. ≤ 2 s plus the documented kill retry interval); results recorded with the platform (Colima) and run count
- [ ] **Independent focused review** of the deadline / kill / outcome-classification code in `apps/sandbox-manager/src/manager.ts` (`supervise`, the deadline callback, `killUntilStopped`/pending-start kill loop, `FinishedAt` handling) and `retry.ts`, by a reviewer who hasn't seen tickets 26–29; findings checked against the code, confirmed ones fixed with a test, the rest recorded
- [ ] **Same class of bug searched repo-wide:** every place that compares times from different clocks (wall clock vs monotonic timers, engine/DB timestamps vs `Date.now()`, `now()` vs `clock_timestamp()`) — job deadlines, leases, token expiry, idempotency leases, sandbox deadlines, collection margins — listed with a verdict; real mismatches fixed with a test; a convention row added ("compare times from one clock")
- [ ] Evidence recorded in `docs/architecture/security-boundaries.md` › RA-01 review log for the Product Owner to decide; the suspension is lifted only by the Product Owner

## Comments

**2026-12-08 (orchestrator):** the Product Owner chose items 1–3 of the proposed verification (not the 30× stress run or waiting for N green CI runs). While RA-01 is suspended, `run_python` and script tools must not be used outside local development and CI test runs.
