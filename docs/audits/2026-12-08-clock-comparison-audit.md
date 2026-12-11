# Clock-comparison audit (ticket 50, item 3)

**Date:** 2026-12-08 (finished 2026-12-11). **Scope:** every production source file in `apps/` and `packages/`, not tests (`rg` / `trail grep` for `Date.now`, `new Date`, `performance.now`, `hrtime`, `now()`, `clock_timestamp`, `current_timestamp`, `setTimeout`/`setInterval` deadlines, `expires_at`, `lease`, `deadline`, `timeout_at`, `FinishedAt`, `StartedAt`, `finished_at`). **Why:** ticket 29 found the Sandbox Manager comparing the engine's wall-clock `FinishedAt` with a deadline enforced on a monotonic timer (RA-01 suspended 2026-12-08). This audit looks for the same class of bug everywhere.

**The rule now recorded in `docs/conventions.md` › Clocks:** compare times from one clock only. In-process deadlines use the monotonic clock. Database-anchored times are compared in SQL, with `clock_timestamp()` inside a transaction that may have waited on a lock. Engine timestamps are compared only with each other.

## Clocks in play

| Clock | Where it lives | Can it step? |
|---|---|---|
| **Process monotonic** (`performance.now()`, timers) | each Node process | No; its rate can differ slightly between hosts (Colima VM vs macOS host, ~0.5%) |
| **Process wall** (`Date.now()`, `new Date()`) | each Node process's host | Yes: NTP, VM resync (Colima steps back ~100 ms every 20–30 s), suspend |
| **DB** (`now()` = transaction start, `clock_timestamp()` = actual time) | the PostgreSQL host | Yes, but it is one clock for every service |
| **Engine** (`StartedAt`, `FinishedAt`) | the container engine's host (the Colima VM locally) | Yes |
| **Manager wall** (status `started_at`/`finished_at`) | the Sandbox Manager's host | Yes |
| **Redis** (stream entry IDs) | the Redis host | Yes; IDs are only matched exactly, never compared with a time |
| **Browser wall** | the user's machine | Yes |

## Findings

Verdicts: **OK** = one clock (or a harmless direction). **Fixed** = a mismatch, fixed with a test. **Accepted** = a cross-clock term left in place, bounded, recorded. **Known limit** = a timing edge left in place on purpose, with its consequence stated. Line numbers are for the ticket 50 working tree after review round 2 (2026-12-12).

### Sandbox Manager (`apps/sandbox-manager/src/manager.ts`)

| Location | What is compared | Clocks | Verdict | Action / test |
|---|---|---|---|---|
| `manager.ts:597` | The deadline: `deadlineMono` and its `setTimeout` | process monotonic | OK | — |
| `manager.ts:490` | Janitor: missed deadline (`deadlineMono` + grace vs now) | process monotonic | OK | — |
| `manager.ts:755` `engineVerdict`, used at `:732` (deadline callback) and `:887` (`supervise`) | Was `Date.parse(FinishedAt)` vs `deadlineAt = Date.now() + timeout` (ticket 29's tolerance fix) | engine wall vs manager wall (different hosts in general: the engine in a VM) | **Fixed (M2; review round 2 H4)** | Now only for a stop no kill was sent towards: the engine's run time `FinishedAt − StartedAt` (one inspect, engine clock) is on time only if ≤ `deadlineMono − startedMono` + `CLOCK_TOLERANCE_MS` (250 ms), where `startedMono` is when `start` answered (the engine started the sandbox no later). Round 1's second branch (a run time compared with the span `start` answered → deadline kill sent, `timeoutKillMono`) is removed with the field, and so are `deadlineAt` and `startSentMono`. Tests: `manager.test.ts` › "M2: with the engine's clock ahead of / behind the manager's by 1 s" (both directions); "H4: a stop first seen after the deadline is on time only if its run time fits after `start` answered…" (the coordinator's example: `start` answered at 1 s, a 2 s timeout, exit at 2.6 s; with the round-1 rule it was on time) |
| `manager.ts:693, 729, 740, 772` (`killSentToLive`) | A deadline kill's outcome depended on its HTTP reply arriving (`killHitRunning`), with a late or lost reply falling to `FinishedAt` | the same as above, plus reply timing | **Fixed (M1, review; round 2 H1)** | Sending a kill to a sandbox seen running at its deadline, whose `start` was unanswered, or whose deadline state read failed (H1) makes its reason final. Tests: "M1 (A)", "M1 (C)", "M1 (E)"; ticket 29's test "a program whose `start` was unanswered…" now expects `timeout`; "H1: a deadline kill sent after the deadline's state read failed is final…" (engine clock stepped back mid-run, deadline read failed, kill reply lost → `timeout`, no outputs) |
| `manager.ts:683` (`launch`, `start` answered with a cancel pending) | The reason of a kill already sent (`pendingKill`) was set only after the next awaits, so a concurrent stop could be classified first | ordering, not a clock | **Fixed (round 2 H2)** | `ex.killReason ??= ex.pendingKill` synchronously when `start` answers. Tests: "H2: the deadline during `start`, then a cancel… keeps `timeout`" and "H2: a cancel during `start`, then the deadline… keeps `cancelled`" |
| `manager.ts:736-741` (deadline state read fails) | — | — | **Known limit (fail-safe, round 2 H3)** | A program that exited by itself on time, whose `wait` was lost and whose deadline state read also failed, ends `timeout` with no outputs: a kill was sent towards a sandbox that may have been running, and engine timestamps can't prove the stop came first. It needs three failures together, and errs towards the limit being enforced |
| `manager.ts:755` (`engineVerdict`, slow `start` reply) | Engine run time vs `deadlineMono − startedMono` | engine run time vs manager monotonic span | **Known limit (fail-safe, round 3)** | The engine starts the sandbox before `start` answers, so the span from `startedMono` understates the time the program was allowed. A natural exit close to the deadline, with a lost `wait` and a slow `start` reply, can end `timeout` with no outputs. Errs towards the limit |
| the same (engine clock step) | Engine `FinishedAt − StartedAt` across a wall-clock step | engine wall (steps) | **Known limit (fail-safe, round 3)** | An engine wall-clock step forward of more than 250 ms (`CLOCK_TOLERANCE_MS`) during a run, with a lost `wait`, lengthens the measured run time: an on-time natural exit can end `timeout` with no outputs. A step back shortens it, but that path applies only when no kill was sent, i.e. the manager never saw the sandbox running at its deadline |
| `manager.ts:494` | Result TTL: was `finishedAt.getTime() < Date.now() − TTL` | process wall (one clock, but steps) | **Fixed** | Now `finishedMono` vs monotonic cutoff: a wall step can't expire results early (job-worker → 404 → `sandbox_lost`). Test: "results expire on the monotonic clock: a wall clock an hour ahead doesn't expire them, the TTL passing does" |
| `manager.ts:842` | Kill latency log `deadline kill confirmed`, `latency_ms` = now − `deadlineMono` | process monotonic | OK (new, round 2 item 10) | Read by the kill-latency test |
| `manager.ts` (collection timer in `supervise`) | Collection timeout | process monotonic timer | OK | — |
| `manager.ts:1126` | `duration_ms` = `finishedMono − startedMono` | process monotonic | OK | — |
| `manager.ts` `created_at`/`started_at`/`finished_at` in status | Reported wall-clock instants | manager wall | OK (display; but see the job-worker's collection below) | — |
| `retry.ts` | Backoff sleeps, `withTimeout` | process monotonic timers | OK | New unit test: delays double and cap, none after the last attempt |

### Job-worker: Python (`apps/api/src/python/worker.ts`)

| Location | What is compared | Clocks | Verdict | Action / test |
|---|---|---|---|---|
| `worker.ts:479, 627` (`queueExpired` in `start`, `transient`) | `created_at` + queue budget vs `Date.now()` | DB vs job-worker wall | **Fixed** | Now vs `dbNow(job)`: `clock_timestamp()` read with the row (`:437`) plus monotonic time since (`:448`). Test: `python.test.ts` › "a job-worker whose wall clock is an hour behind ends a job past its queue budget…" |
| `worker.ts:525` (pre-POST gate, in the slot-lock transaction) | the same, after waiting on slot locks | DB vs job-worker wall | **Fixed** | `clock_timestamp()` read inside the transaction. Test: "…an hour ahead … still sends, polls and collects a fresh job" (sending is never refused by a skewed clock) |
| `worker.ts:610` (`poll`) | job deadline (`created_at` + budget + timeout + margin) vs `Date.now()` | DB vs job-worker wall | **Fixed** | vs `dbNow(job)`. Same test (an hour ahead: polled and collected, not `sandbox_lost`) |
| `worker.ts:603-610, 684-688` (`poll` → `collectNow`) | Archive-read timeout: was min(deadline, manager `finished_at` + margin) − now | DB; manager wall vs job-worker wall | **Fixed (round 2, coordinator's decision)** | The margin is counted from when this job-worker read the terminal status, on its own monotonic clock, and the remaining time to the job's deadline on the DB clock (`dbNow`), whichever is shorter, but never under the 5 s floor: so the read can run up to 5 s past the job's deadline. `finished_at` is no longer used. A 1 h skew had cut the read to its 5 s floor. Test: `python.test.ts` › "the archive read gets the full collection margin… with its wall clock an hour ahead of the manager's" |
| `worker.ts:131` (run lease check in the output commit) | `lease_until > clock_timestamp()` | DB | OK | — |
| `worker.ts:390` (claim) | `lease_until < clock_timestamp()`, `next_attempt_at <= now()` | DB (one statement) | OK | — |
| `worker.ts:240, 276, 393, 414, 536` (lease writes) | `clock_timestamp() + lease` | DB | OK | — |
| `worker.ts:551, 575, 629, 783` | `next_attempt_at = now() + delay` in fenced transactions | DB (transaction start) | OK | Early by any lock wait: a retry only becomes due sooner (harmless) |
| `worker.ts:308, 895, 908` | Cleanup retry, republish, unstartable expiry: `now()` in one autocommit statement | DB | OK | — |

Note (round 3): the Python job's final status can differ from the manager's `timeout`: a later cancel, `access_revoked`, a commit fallback, `sandbox_lost` or `worker_lost`. None of those paths commits the program's outputs (they commit the log only, or nothing).

### Python API and tool (`apps/api/src/python/`)

| Location | What is compared | Clocks | Verdict | Action / test |
|---|---|---|---|---|
| `executions.ts:240` (`cancelJob`) | `lease_until.getTime() > Date.now()`: may a job-worker be sending right now? | DB vs API wall | **Fixed** | `lease_until > clock_timestamp()` read with the row lock. Test: `python.test.ts` › "cancelling a queued job a job-worker holds a live lease on…" |
| `executions.ts:360` (`finishPythonJob` `onlyUnsent`) | `lease_until < now()` | DB | OK | — |
| `executions.ts:299` | `duration_ms` = `ended_at − started_at` | DB (`started_at` is `now()` when started; the manager's value only if none was recorded) | OK (display) | — |
| `executions.ts:124` | Default output folder's date | API wall | OK (a name, no comparison) | — |
| `tool.ts:150, 168` (`waitForJob`) | Wait deadline: was `Date.now() + budget` vs `Date.now()` | process wall (steps) | **Fixed** | Monotonic. Test: "the tool's wait is timed on the monotonic clock: a wall-clock jump of an hour doesn't end it" |

### Job-worker: simulations (`apps/api/src/simulation/`)

| Location | What is compared | Clocks | Verdict | Action / test |
|---|---|---|---|---|
| `worker.ts:179-197` (`load`, `dbNow`, `pastDeadline`) → `:215, 222, 232, 251` | `timeout_at.getTime() < Date.now()` | DB vs job-worker wall | **Fixed (round 2: judged after the simulator call)** | `timeout_at` vs `dbNow(job)` = `clock_timestamp()` read with the job plus this process's monotonic time since, evaluated when it is acted on: before forwarding a cancel, and after the status call (which may take its whole timeout). Round 1 read `timeout_at < clock_timestamp()` once with the row, so a status call that crossed the deadline backed off as a transient failure. Round 3: a forwarded cancel that fails transiently past the deadline is `timeout` too (the outer catch checks `pastDeadline` before backing off), never `simulator_unavailable`. Tests: `simulations.test.ts` › "…three hours ahead doesn't fail a running simulation…", "…an hour behind fails a simulation past its deadline…", "a status call that fails just after the deadline fails the simulation with timeout…", "a slow `running` reply that arrives after the deadline fails the simulation with timeout", "a cancel forwarded at the deadline that gets a 503 on the last transient attempt fails… with timeout" |
| the same (`dbNow`) | `clock_timestamp()` sampled by the row's query, then extrapolated with monotonic time | DB + process monotonic | **Known limit (round 3)** | The DB timestamp is sampled before the result reaches the worker, so "database now" is behind by up to that query's latency: a deadline is judged late by at most that much (milliseconds normally; longer if the result is slow to arrive). The Python job-worker's `dbNow` has the same property |
| `worker.ts:327` | Lease written in a fenced transaction before the POST: `now() + lease` | DB transaction start, after waiting on the row lock | **Fixed** | `clock_timestamp()`. Test: "the submission's lease and deadline count from after the fenced row lock was granted" (holds the row lock 2 s during the input reads, and checks `lease_until` as the POST is sent) |
| `worker.ts:341` | `timeout_at = now() + timeout + grace` in a fenced transaction | the same | **Fixed** | `clock_timestamp()`. Same test (holds the row lock 2 s again after the simulator answers) |
| `worker.ts:143` | Claim: `now()` in one autocommit statement | DB | OK | — |
| `worker.ts:155` | Lease renewal timer: was `now() + lease` | DB (statement start) | **Fixed (round 3, one line)** | `clock_timestamp() + lease`: a renewal that waited on the row lock no longer shortens the lease by the wait. No test |
| `worker.ts:112, 117` | Capabilities cache TTL: `Date.now()` differences | process wall (steps) | **Fixed (round 2)** | `performance.now()`. Test: `domain-bundles.test.ts` › "the capabilities cache and the seed retry follow the monotonic clock, not wall-clock steps" |
| `worker.ts:227, 230` | `started_at` from the simulator's timestamp, else `now()` | simulator vs DB | OK (display) | — |
| `simulations.ts:67` → `:362` (`cancelRow`) | `lease_until.getTime() > Date.now()` | DB vs API wall | **Fixed** | `lease_live` computed in SQL with the row lock. Test: "cancelling a queued simulation a job-worker holds a live lease on…" |
| `simulations.ts:229, 245` | Idempotency key expiry and its write, `now()` in the creating transaction (which may wait on the key's unique index or row locks) | DB transaction start | **Fixed (round 2, one-line change)** | `clock_timestamp()` in both. No new test (a lock wait shifts a 24 h expiry by its length) |

### Leases, tokens, idempotency, storage, agent runs

| Location | What is compared | Clocks | Verdict | Action / test |
|---|---|---|---|---|
| `agent-worker/runner.ts:123` | Run claim: `now()` in one statement | DB | OK | — |
| `agent-worker/runner.ts:136` | Run lease renewal: was `now() + lease` | DB (statement start) | **Fixed (round 3, one line)** | `clock_timestamp() + lease`. No test |
| `agent-worker/runner.ts:356, 374` | Sweeper: `created_at`, `lease_until < now()` (first statement of its transaction) | DB | OK | — |
| `idempotency/idempotency.ts:73-79` | Claim and takeover (`locked_until <= now()`), in a transaction that waits at most 100 ms (`lock_timeout`) | DB (`now()` ≤ ~100 ms early) | OK | Conservative direction: a takeover is only harder; a 5 min lease starts ≤ 100 ms short |
| `idempotency/idempotency.ts:107, 134` | Renewal and result expiry: `clock_timestamp()`, never moved backwards | DB | OK | — |
| `idempotency/idempotency.ts:178` | Purge `expires_at < now()` | DB | OK | — |
| `files/content.ts:44, 90, 100, 113` | Preview/download token issue (`now() + TTL`) and checks (`expires_at > now()`) | DB | OK | The returned `expires_at` isn't compared by the web app |
| `storage/storage.ts:523, 537, 572` | Orphan and reservation grace: `COALESCE($1, now())` | DB (tests inject `$1`) | OK | — |
| `storage/storage.ts:618-640` (`metrics`) | Backlog age and retention SLA: was `new Date()` vs `staged_at` | API wall vs DB | **Fixed** | Measured in SQL against `clock_timestamp()` (`options.now` still overrides for tests). Test: `storage.test.ts` › "measures backlog age on the database's clock…" |
| `library/seed.ts:148` | Seed retry interval | process wall (steps) | **Fixed (round 2)** | `performance.now()` (tests may still inject `now`). Same test as the capabilities cache |
| Fenced job-worker transactions in general | An autocommit statement (or a transaction's first statement) blocked on a row lock longer than the lease (120 s), with `now()` taken at statement start | DB transaction start | **Known limit** | Its `now()`-based writes (`next_attempt_at`, claim predicates) are early by the wait. A claim predicate evaluated with a stale `now()` can see a lease as live that just expired (only delays a takeover), never the reverse. Lease-defining writes, renewals included (round 3), use `clock_timestamp()`; a renewal blocked longer than the lease still comes too late, by which time another worker may have claimed the job (the fenced writes then refuse the old owner) |
| `python/executions.ts:240`, `simulation/simulations.ts:362` (cancel paths) | The lease predicate (`lease_until > clock_timestamp()`) is read before authorisation finishes, in the same transaction | DB | **Known limit (self-healing)** | A lease that expires between the read and the decision makes the cancel only record `cancel_requested`; whichever job-worker claims the job next sees it and ends the job as cancelled |
| `ids.ts:13` (`uuidv7`) | ID timestamp | process wall | OK | Stays monotonic within a process when the clock steps back (counter) |
| `events/workbench-events.ts:86`, `chat/run-events.ts:76` (SSE cursors) | `Last-Event-ID` | Redis stream IDs | OK | Matched exactly (`XRANGE id id`), never compared with a time |

### Web and mock

| Location | What is compared | Clocks | Verdict | Action / test |
|---|---|---|---|---|
| `web/lib/uploads.ts:35-63`, `explorer/file-explorer.tsx:324` | Idempotency replay window (23 h of a 24 h server TTL) | browser wall vs browser wall | OK | One clock; the 1 h margin covers a step. A browser clock off from the server's doesn't matter: nothing compares them |
| the same | The browser clock changed between two upload attempts (by more than the 1 h margin, e.g. set back a day) | browser wall (steps) | **Known limit** | The 23 h warning can be wrong: a retry may reuse a key the server has expired (the server treats it as new: a second upload, no corruption) or warn early. Acting on it would need the server's own expiry in the response |
| `web/components/shell/app-shell.tsx:122` | Focus-restore deadline | browser monotonic | OK | — |
| `mock-api/src/store.ts:707-735`, `mock-api/src/idempotency.ts:41, 76` | Mock tokens and keys | mock process wall | OK (mock only) | — |
| `packages/agent-runtime` `timestamp: Date.now()` | Message metadata | process wall | OK (no comparison) | — |

## Summary

- **Mismatches fixed (16):** M2 (engine `FinishedAt` vs the manager's wall-clock deadline; tightened in round 2, H4), M1 (outcome depending on a kill reply; extended to a failed deadline read in round 2, H1), H2 (a pending kill's reason set late), the manager's result TTL, the Python job-worker's queue budget (three places) and deadline, the Python archive-read margin, Python and simulation cancel lease checks, the simulation deadline (judged after the simulator call), simulation lease/deadline writes using `now()` after a lock wait, the capabilities cache and seed retry, the `run_python` tool's wait, and storage backlog-age metrics. Each has a test that fails on the previous code. Also three one-line changes without their own test: the simulation idempotency expiry and the simulation and agent-run lease renewals (round 3). Round 3 also made a forwarded cancel that fails past the deadline `timeout` (tested).
- **Known limits (7):** on the manager, three fail-safe ones that end an on-time natural exit `timeout` with no outputs (H3; a slow `start` reply with a lost `wait`; an engine clock step forward over 250 ms with a lost `wait`); `dbNow` lagging by its query's latency; statements blocked on a row lock past the lease; the cancel paths' lease read before authorisation finishes (self-healing); and a browser clock change between upload attempts.
- Everything else compares one clock, or uses `now()` in a harmless direction.

## Kill latency (ticket 50, item 1)

`apps/sandbox-manager/test/kill-latency.test.ts` runs on the real manager. Since review round 2 its primary number is the manager's own: when a deadline kill is confirmed (the engine's state read says stopped) the manager logs `deadline kill confirmed` with `latency_ms` = its monotonic now − its monotonic deadline, one clock, and the test reads it from the manager's log. A secondary number is measured from outside on the host's monotonic clock, from the earliest possible deadline (POST sent + `timeout_s`) to the moment `docker wait` returns for the sandbox container: an upper bound on when the container stopped (it ends at the stop, not at the manager's confirming read, so it can come out a few ms below the manager's number). Both are asserted ≤ 2 100 ms.

**Platform:** macOS host (Apple silicon), Colima 0.10.3 (aarch64 VM, 2 CPUs, 4 GiB, kernel 6.8.0-117, cgroup v2), Docker Engine 29.5.2 (client 29.9.3), Compose 5.7.1; `TEST_LIMITS` (1 CPU per sandbox), `timeout_s` 4. Runs were sequential (one sandbox at a time).

| Program | Code | Valid runs | Min | Median | Max |
|---|---|---|---|---|---|
| CPU spin (`cpu_spin.py`, 5 spinning processes) | with the ticket 50 fixes | 36 | −1 ms | 30.5 ms | 81 ms |
| CPU spin | before the fixes (2026-12-08) | 13 | 33 ms | 43 ms | 70 ms |
| Sleeping program (`sleep.py`) | with the ticket 50 fixes | 11 | 28 ms | 49 ms | 73 ms |

Round 2, 2026-12-12, the manager's own number (`latency_ms`), 3 runs each with the secondary number alongside: CPU spin manager 33 / 42 / 59 ms (outside 19 / 38 / 64 ms); sleeping program manager 30 / 53 / 56 ms (outside −4 / 37 / 40 ms). The rows above are the outside measurement only.

- **Threshold: 2 100 ms, an empirical regression threshold**, not the code path's worst case: 2 s plus the 100 ms first kill retry, against a measured maximum under 100 ms (every valid run under 82 ms). It fails if the deadline's state read or the first kill stalls towards its own 2 s limit.
- **Worst case the code allows** (every engine call stalling to its bound), from `manager.ts` and `retry.ts`:
  1. The deadline's state read: up to 2 s (`DEADLINE_INSPECT_MS`). A read that doesn't answer kills.
  2. `killUntilStopped` with `DEFAULT_BACKOFF` (8 attempts; delays 100 ms doubling to a 5 s cap: 100 + 200 + 400 + 800 + 1 600 + 3 200 + 5 000 = 11.3 s between attempts). Each attempt is a kill and a confirming state read, each up to 2 s (`KILL_CALL_MS`), so up to 4 s. A kill confirmed at the second attempt: about 2 + 4 + 0.1 + 4 = 10.1 s. All 8 attempts failing: 2 + 8 × 4 + 11.3 = 45.3 s.
  3. Then the janitor (`SANDBOX_JANITOR_INTERVAL_S`, default 60 s) starts the same kill loop again on each pass until the engine confirms. A deadline timer that never fired is enforced by the janitor once it is `DEADLINE_GRACE_MS` (10 s) late: after 10 s of grace, plus up to one janitor interval, plus the engine and staging sweeps that each pass runs first (each engine call bounded at 30 s, `ENGINE_TIMEOUT_MS`), and then the state read and kill loop above.
  4. A sandbox whose `start` is still unanswered at its deadline is killed again and again while it starts (`killWhileStarting`, each kill bounded by `KILL_CALL_MS`), then killed until confirmed once `start` settles.

  There is no finite bound while the engine doesn't answer at all; the sandbox's own limits (CPU, memory, PIDs, no network) hold meanwhile, and its outcome is `timeout` whatever happens to the replies.
- **Clocks:** the measurement uses one clock (the host's monotonic). The deadline is timed by the manager's monotonic clock, which under Colima is the VM's. That clock runs slightly fast against the host's (its wall clock is stepped back ~100 ms every 20–30 s), so a 4 s deadline can end a few ms early on the host's clock. One run measured −1 ms. The test's sanity check allows −50 ms.
- **Discarded samples:** the 2026-12-11 runs were on battery with the Mac entering maintenance sleep (pmset log: sleeps of 1 190–3 617 s). Samples spanning a sleep (1 188 530, 559 135 and 458 206 ms) are discarded, and so are the tests that timed out during one.
- **Real-engine evidence of M1:** in the pre-fix run (2026-12-08), CPU-spin run 14 ended `exited` / `nonzero_exit` / exit 137 with outputs collected instead of `timeout`. The deadline kill reached the sandbox, but the outcome fell to the `FinishedAt` branch (finding M1). The same run's 20 sleeping-program runs passed the bound, but their numbers weren't printed.
- **Final run (2026-12-12, testing agent, Mac awake on AC, no sleep in `pmset -g log`):** the full suite (`SANDBOX_TESTS_REQUIRED=1 KILL_LATENCY_RUNS=20 npm test -w @arp/sandbox-manager`) passed 117/117 in 275.6 s. 20 runs each; manager number (min / median / max): CPU spin 22 / 32 / 69 ms, sleeping program 28 / 58 / 63 ms; outside number: CPU spin −3 / 25 / 77 ms, sleeping program −8 / 41 / 66 ms. Every run exit 137.
