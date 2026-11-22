# 22: Simulation end to end, plus Phase 4 exit

**What to build:** The agent submits a mock simulation on pinned input versions, polls its status, and retrieves results that land as workbench files with full lineage; cancel and failure produce correct terminal states (AC-09, AC-10). This ticket also confirms the Phase 4 exit criterion.

**Blocked by:** 20 Decision D-06, 21 Mock Simulator and contract suite

**Status:** done

- [x] `run_simulation`, `get_simulation_status`, `get_simulation_results` work as asynchronous tools
- [x] Outputs appear on the workbench event stream and in the File Explorer
- [x] From an output version, lineage returns the simulation run (simulator version, parameters, job), input versions and hashes, tool execution, agent run and snapshot
- [x] Cancel and failure fixtures produce the right terminal states and structured errors
- [x] D-06 (decided 2026-11-18, ticket 20): cancelling a run that has active simulations asks the user whether to stop them too (default: keep them running). `cancelAgentRun` takes the choice (for example `cancel_simulations`, default `false`) in the contract and the mock; when true, each active simulation job of that run is cancelled through the job cancel path. Tested both ways, and a simulation can still be cancelled on its own afterwards.
- [x] Phase 4 exit evidence recorded in the implementation plan

## Comments

- 2026-11-14: ADR-023 adds Phase 4 work after this ticket (ticket 34: simulation presets and the seeded `underfill` bundle). Ticket 34 records its own evidence for AC-19 and the preset parts of AC-20.
- 2026-11-22 (orchestrator): done. Worker implemented it; four review rounds with Codex `gpt-6.2-astra` (the fourth, narrow round approved by the Product Owner). Contract 0.4.14, migration 0015, ADR-022 D-06 note.
  - **Evidence (testing agent, final code, isolated copy because the Desktop `node_modules` is partly iCloud-evicted):** typecheck, lint, `npm test` pass (api 303 passed / 2 skipped live-google; mock-api 71; web 59; 38). API suite on S3 (SeaweedFS): 303 passed. Mock E2E 161 passed (`file-explorer.spec.ts --repeat-each=6` 138/138 in round 3). Real E2E 88 passed (`arp_e2e_ticket22`, Redis db 8; `simulations.spec.ts` runs on the mock only). AC-14: 11 OK. `npm run generate` byte-identical. `compose-storage-sigkill.sh` passed. Compose smoke: submit on the three fixture inputs → `succeeded` on `mock-1.0.0`, `result.json` bytes match sha256, lineage from the output reaches the simulation run and the 3 input versions; a running simulation cancelled → `cancelled` (`cancel_status: accepted`), results 409. `simulation-job-worker-process.test.ts` failed once in a worker run; 35 later runs passed (cause unknown).
  - **Checkboxes:** tools, outputs on the stream and in the Explorer, lineage, cancel/failure fixtures, D-06 both ways and later independent cancel: `apps/api/test/simulations.test.ts`, `simulation-job-worker-process.test.ts`, `apps/mock-api/test/api.test.ts`, `tests/e2e/simulations.spec.ts`. Phase 4 evidence in `docs/implementation-plan.md` (exit waits on 34).
  - **Review fixes:** submit key stable until outcome known; per-claim fenced leases; bounded backoff and `simulator_unavailable`; remote status read before the deadline; job-start and commit re-authorise (active account + `simulation.submit`); crash-safe `submitSimulation` key scoped per user with 24 h expiry and access check before compare; queued/ambiguous cancel resolved by the worker (`submitted_attempt`); output commit failures back off (`output_commit_failed`); manifest size caps (per artefact and 200 MiB per run); SSE rechecks account and membership; workbench-scoped job cursor; browser asks even when listing fails and pages through jobs.
  - **Decisions:** the invoking tool execution sits in the simulation run's lineage hop (snapshot reachable at default depth 3); inputs must be in the same workbench (grants: 25). Dismissed: Codex R2-11 (0015 edited in place) — no earlier 0015 was ever committed.
  - **Known limits** (`docs/conventions.md` › Simulations): a simulator that forgets idempotency keys can leave a second remote run after a crash or a pause between the pre-POST lease check and the POST; a crash between output commit and first publish leaves a connected Explorer stale until the next event/reconnect; only simulation jobs publish workbench events; crash-recovery replay returns current state, not the original 202 body; a 401 past the deadline reads as `timeout`; a simulation started after the browser's job listing isn't asked about (default keeps it running); after a listing failure an early refusal can be missed; outputs buffered per run up to 200 MiB; mock results path stale after rename; no audit event for `run_simulation` until Phase 5.
