# 50: Verification to lift the RA-01 suspension (deadline classification)

**What to build:** The Product Owner (RA-01 risk owner) suspended the RA-01 acceptance on 2026-12-08 after ticket 29 found that a Sandbox Manager deadline kill could be reported as a natural exit with outputs collected (wall-clock `FinishedAt` compared with a monotonic deadline; fixed in `f401dae`; containment held). This ticket produces the evidence the Product Owner asked for before deciding whether to lift the suspension (Product Owner, 2026-12-08: items 1–3 only).

**Blocked by:** 29 MVP exit

**Status:** done

- [x] **Kill latency measured and bounded:** a test measures, for a CPU spin and a sleeping program, the time from the execution's deadline to the sandbox container being confirmed stopped by the engine, on the real manager (`SANDBOX_TESTS_REQUIRED=1`), and asserts an upper bound (propose one from the measurements, e.g. ≤ 2 s plus the documented kill retry interval); results recorded with the platform (Colima) and run count
- [x] **Independent focused review** of the deadline / kill / outcome-classification code in `apps/sandbox-manager/src/manager.ts` (`supervise`, the deadline callback, `killUntilStopped`/pending-start kill loop, `FinishedAt` handling) and `retry.ts`, by a reviewer who hasn't seen tickets 26–29; findings checked against the code, confirmed ones fixed with a test, the rest recorded
- [x] **Same class of bug searched repo-wide:** every place that compares times from different clocks (wall clock vs monotonic timers, engine/DB timestamps vs `Date.now()`, `now()` vs `clock_timestamp()`) — job deadlines, leases, token expiry, idempotency leases, sandbox deadlines, collection margins — listed with a verdict; real mismatches fixed with a test; a convention row added ("compare times from one clock")
- [x] Evidence recorded in `docs/architecture/security-boundaries.md` › RA-01 review log for the Product Owner to decide; the suspension is lifted only by the Product Owner

## Comments

**2026-12-08 (orchestrator):** the Product Owner chose items 1–3 of the proposed verification (not the 30× stress run or waiting for N green CI runs). While RA-01 is suspended, `run_python` and script tools must not be used outside local development and CI test runs.

**2026-12-12 (orchestrator): done.** Worker: a fresh Claude sub-agent. Testing: a separate Claude agent in its own scratch copy. Review: Codex `gpt-6.2-astra` read-only, plus the independent reviewer for item 2. Three review rounds, then one micro-fix found by the testing agent. Runs on 2026-12-11 were spoiled by the Mac sleeping on battery (lid closed); every counted run below was checked against `pmset -g log` and overlapped no sleep (Mac awake, on AC from 02:08 on 2026-12-12).

*Item 1, kill latency* (`apps/sandbox-manager/test/kill-latency.test.ts`, real manager, `SANDBOX_TESTS_REQUIRED=1 KILL_LATENCY_RUNS=20`). Primary number: the manager's own `deadline kill confirmed` log, `latency_ms` = its monotonic time when the engine confirmed the stop − its monotonic deadline, all on one clock. Secondary: from outside on the host's monotonic clock, from POST + `timeout_s` to `docker wait` returning. Platform: Colima 0.10.3 (aarch64 VM, 2 CPUs, 4 GiB), Docker Engine 29.5.2 (API 1.54). Final code, 2026-12-12, 20 runs each, every run exit 137:

| Program | Manager (min / median / max) | Outside (min / median / max) |
|---|---|---|
| CPU spin | 22 / 32 / 69 ms | −3 / 25 / 77 ms |
| Sleeping program | 28 / 58 / 63 ms | −8 / 41 / 66 ms |

Asserted bound: 2 100 ms. That is an empirical regression threshold (2 s + the 100 ms first kill retry, about 30× the measured maximum), not the code path's worst case. The worst case is in the audit › Kill latency: about 10 s for a kill confirmed at the second attempt, about 45 s if every attempt stalls, then janitor passes. There is no finite bound while the engine doesn't answer at all; the sandbox's limits hold meanwhile and its outcome is `timeout`. Negative outside values: the VM's monotonic clock runs slightly fast against the host's; the test allows −50 ms. Earlier runs (worker, outside number only) are in the audit.

*Item 2, independent focused review.* Independence: the reviewer was a fresh Claude sub-agent given only a `git archive` export of `apps/sandbox-manager` at `de1b81c`, the manager's OpenAPI contract, ADR-015/016 and the sandbox isolation section of security-boundaries.md (without the RA-01 review log). It was told not to read the repo, tickets, handoff, git log or review logs. It reproduced its findings by driving the real `SandboxManager` with the test suite's FakeEngine in a scratch script. Findings, all confirmed against the code by the orchestrator and fixed with a test that fails on the old code:
- **M1 (major):** a deadline kill whose HTTP reply was late or lost ended `exited` with outputs collected. `killHitRunning` was set only on the reply, and a kill landing within 250 ms of the deadline then read as on time from `FinishedAt`. It was also reproduced on the real engine before the fix (CPU-spin run 14 of 20, 2026-12-08: `exited`, 137, outputs collected). Fix: `killSentToLive`. A deadline kill *sent* to a sandbox seen running at its deadline, whose `start` was unanswered, or whose deadline state read failed (Codex round 1 H1) is final whatever the reply.
- **M2:** the engine's `FinishedAt` was compared with the manager's wall-clock deadline. Fix: `engineVerdict` compares the engine's `FinishedAt − StartedAt` with the manager's monotonic `deadlineMono − startedMono`, and calls an exit on time only when that proves it (Codex round 1 H4).
- **m1:** a kill reason set during collection kept outputs unless it was `cancelled`. Now any kill reason discards them.
- **m2:** one janitor phase failing blocked deadline and kill retries. Each phase is now caught separately.
- **m3:** an abort listener leaked on every wait poll.
- **m4** (a timer firing slightly before `deadlineMono`) is covered by M1's fix.
- Test gaps the reviewer named are now covered: a deadline during volume creation, oom vs timeout, cancel + deadline with both kill replies lost, retry backoff delays and cap.
- Codex round 1 H2 is also fixed: a cancel arriving while `launch` awaited the start-time killer could replace an earlier `timeout`. The first reason is now fixed synchronously.
- Codex round 2 confirmed: "no remaining Sandbox Manager path where a deadline kill sent first becomes a natural exit or publishes program outputs".

*Item 3, clock audit:* `docs/audits/2026-12-08-clock-comparison-audit.md`, with location, clocks, verdict and action for every comparison. 16 mismatches fixed with tests: the manager (M1, M2, H2, result TTL); the Python job-worker (queue budget ×3 and deadline on the DB clock via `dbNow`; the archive margin from the worker's own read of the terminal status); Python and simulation cancel lease checks in SQL; the simulation deadline judged after the simulator call, including a failed forwarded cancel; simulation lease and deadline writes with `clock_timestamp()` after a lock wait; the capabilities cache and seed retry; the `run_python` tool wait; storage backlog-age metrics. Three one-line fixes without their own test: the simulation idempotency expiry and the simulation and agent-run lease renewals (`clock_timestamp()`). Convention row **Clocks** added in `docs/conventions.md`.

*Known limits (accepted by the orchestrator; all fail-safe or bounded, see the audit):*
1. An on-time natural exit ends `timeout` with no outputs when its `wait` was lost and either the deadline state read failed (H3), `start` was answered slowly, or the engine's wall clock stepped forward > 250 ms during the run. This is the price of "on time only when proven"; a killed execution never keeps outputs.
2. The Python archive read keeps its 5 s floor, so it can run up to 5 s past the job deadline.
3. `dbNow` lags by its query's latency.
4. A statement blocked on a row lock longer than a lease (120 s).
5. Cancel paths read the lease before authorisation finishes (self-healing: a claimer sees `cancel_requested`).
6. The browser clock changing between upload attempts.
7. A Python job's final status can differ from the manager's `timeout` (a later cancel, `access_revoked`, commit fallbacks, `sandbox_lost`/`worker_lost`), but none of those paths commits program outputs.

*Orchestrator decisions on the worker's questions:*
- A program that exits while `start` is unanswered past the deadline is now `timeout`; this reverses one ticket 29 test's expectation. It ran across its deadline, and the error is in the fail-safe direction.
- The archive margin counts from the job-worker's own read of the terminal status (no cross-host term).

*Codex findings dismissed:* none outright; the rest are recorded as known limits above.

*Testing agent, final code (2026-12-12, on AC, no sleep):*
- `npm run typecheck` and `npm run lint`: pass.
- Real-engine sandbox suite (`SANDBOX_TESTS_REQUIRED=1 KILL_LATENCY_RUNS=20 npm test -w @arp/sandbox-manager`): 5/5 files, 117/117 tests, 275.6 s.
- `manager.test.ts` + `units.test.ts` ×3: 81/81 each time.
- Storage on S3 (SeaweedFS): 79/79.
- `npm test`: mock-api 74/74, web 68/68, agent-runtime 40/40, sandbox-manager 117/117. api: see the micro-fix below.
- E2E skipped (no web change).

*Micro-fix after round 3* (found by the testing agent): the round 2 archive timeout was fractional (`performance.now()`), and `AbortSignal.timeout()` rejects non-integers, so every real `run_python` ended `sandbox_lost`. The fake-manager tests don't use `HttpSandboxClient`. `HttpSandboxClient` now rounds every timeout up to a positive integer. New test: the real client against a local HTTP server with fractional timeouts; it fails without the fix. Confirmation runs: `npm run typecheck` pass; `python.test.ts` 46/46; with `SANDBOX_TESTS_REQUIRED=1` `python-sandbox.test.ts` + `python-interruption.test.ts` 30/30; `compose-python-sigkill.sh` PASS AC-16 (b), (c), (d) on Compose; `npm test -w @arp/api` 796 passed, 2 skipped (`live-google`), 0 failed. Unaffected results above stand (`manager.ts` unchanged by the micro-fix); simulations + agent-runner 63/63 after round 3.

*`trail check`:* 9 hits, all keyword matches on content already on the branch, in files this ticket doesn't change (handoff, orchestrator, older tickets, a workflow); each is marked "can't fail the check".

**The RA-01 suspension stays in force until the Product Owner decides;** the evidence is in security-boundaries.md › RA-01 review log (2026-12-12).
