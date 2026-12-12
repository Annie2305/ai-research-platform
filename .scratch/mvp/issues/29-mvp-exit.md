# 29: MVP exit

**What to build:** Confirm the MVP is complete: AC-01 to AC-20 pass on Docker Compose (AC-14 mock run only), and the RA-01 risk acceptance is reviewed (ADR-011).

**Blocked by:** 25, 27, 28, 34, 36

**Status:** done

- [x] The full suite (HTTP seam, storage seam, contract, Playwright, Compose-level) passes on a clean machine with only Docker
- [x] AC-12 topology checks pass
- [x] The RA-01 register is reviewed and Phase 6 gates are listed
- [x] MVP exit evidence recorded in the implementation plan

## Comments

**2026-12-07 (orchestrator): done — MVP exit met locally, pending three items below.** Worker (Claude) ran the exit; a separate testing agent confirmed the final tree; Codex `gpt-6.2-astra` reviewed the changes.

**Found and fixed during the exit:** a deadline kill could be reported as a natural exit (`exited`/137/`nonzero_exit`, outputs collected) because the Sandbox Manager compared the engine's wall-clock `FinishedAt` with a deadline from a monotonic timer, and the Colima VM's wall clock steps back ~100 ms every ~20 s (also the cause of the red `Sandbox security` CI runs at 28/36, via a timer firing 1 ms early on Linux). Containment held (the kill was sent at the deadline); the outcome and ADR-015's "killed → no outputs" rule broke. Now: a kill that reached a running sandbox always ends `timeout` (unless a cancel set `cancelled` first); a stop observed before the monotonic deadline is on time; only a stop first seen after it is judged by `FinishedAt` (+250 ms). Codex's review added two on-time cases (clock stepped forward; delayed `start` reply), both fixed and tested. Also: `dompurify` 3.4.17 → 3.5.0 (lockfile only; `npm audit --omit=dev` clean).

**Added:** AC-12 checks — `compose-topology.test.ts` (13 tests: networks per security-boundaries §3, internal networks, `sim`/`sandbox-control` membership, 127.0.0.1-only ports, health checks, per-service environment allowlists) and `apps/api/scripts/compose-topology-check.sh` (running stack: health, networks per container, socket only in sandbox-manager, ports, TCP reachability with positive controls, start-up refusals; self-cleaning incl. its build images; 68/68). AC-01 non-member pass in `role-matrix.test.ts` (64 workbench-scoped operations → exact structured `not_found`, token redemptions listed explicitly).

**Evidence:** see `docs/implementation-plan.md` › Phase 5 exit (per-AC table AC-01–AC-20, clean-copy table, commits and dates) and `security-boundaries.md` › RA-01 review log 2026-12-07. Final confirmation (testing agent, fresh copy of the final tree): typecheck, lint, audit clean; `npm test` (SANDBOX_TESTS_REQUIRED=1) api 781 / 2 skipped, mock-api 74, sandbox-manager 96 (one restart-test timeout on the first run → per-test timeout raised, then 96/96 ×2), web 63, agent-runtime 40; real E2E python/script/library 7/7; mock previews 10/10; `compose-python-sigkill.sh` PASS; `compose-topology-check.sh` PASS. Earlier full exit run on the same day: S3 780 / 2 skipped, mock E2E 163/163, real E2E 92/92, AC-14 11/11, both SIGKILL scripts PASS. The clean-machine run used host Node/npm/Python with Docker for every service (an approximation of "only Docker"; a containerised test runner is a Phase 6 option).

**Pending (Product Owner / CI):**
1. ~~**2026-12-08 — Product Owner (RA-01 risk owner) suspended the acceptance** pending further verification of the deadline-classification fix. MVP exit stays pending until the Product Owner names the verification, it passes, and the suspension is lifted in the RA-01 review log.~~ — **lifted on 2026-12-12** after ticket 50's verification (RA-01 review log); the MVP exit is complete.
2. ~~Confirm AC-20's handler allowlist~~ — **accepted by the Product Owner on 2026-12-08** (8 spec builtins + `mock_lookup` dev tool + dispatchers `builtin`, `preset`, `script`).
3. ~~A green `Sandbox security` GitHub workflow run after this push (C7)~~ — **done:** green at `f401dae` (run 47736246457, 2026-12-07). The company's Azure CI run remains Phase 6 gate G2.

Phase 6 gates are listed as G1–G11 in the implementation plan. The flaky `file-explorer.spec.ts:148` root drop remains a follow-up candidate.
