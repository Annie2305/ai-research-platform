# 22: Simulation end to end, plus Phase 4 exit

**What to build:** The agent submits a mock simulation on pinned input versions, polls its status, and retrieves results that land as workbench files with full lineage; cancel and failure produce correct terminal states (AC-09, AC-10). This ticket also confirms the Phase 4 exit criterion.

**Blocked by:** 20 Decision D-06, 21 Mock Simulator and contract suite

**Status:** ready-for-agent

- [ ] `run_simulation`, `get_simulation_status`, `get_simulation_results` work as asynchronous tools
- [ ] Outputs appear on the workbench event stream and in the File Explorer
- [ ] From an output version, lineage returns the simulation run (simulator version, parameters, job), input versions and hashes, tool execution, agent run and snapshot
- [ ] Cancel and failure fixtures produce the right terminal states and structured errors
- [ ] Phase 4 exit evidence recorded in the implementation plan

## Comments

- 2026-11-14: ADR-023 adds Phase 4 work after this ticket (ticket 34: simulation presets and the seeded `underfill` bundle). Ticket 34 records its own evidence for AC-19 and the preset parts of AC-20.
