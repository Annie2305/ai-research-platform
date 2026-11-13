# 34: Seeded underfill Domain Bundle and simulation presets

**What to build:** The platform ships a platform-scope `underfill` Domain Bundle as version-controlled data, seeded on deploy: at least one domain skill, presets over `run_simulation` built from the Mock Simulator's parameter schema, a `system` prompt and `message` prompts. A new workbench can apply it and run a simulation through a preset. Content comes from ticket 35; until that's done, use clearly marked placeholder content. No underfill-specific code goes into platform modules (ADR-023, PR-2.10, AC-19, AC-20).

**Blocked by:** 22 Simulation end to end, 31 Domain Bundles, 32 Preset tools, 33 Library UI

**Status:** ready-for-agent

- [ ] The bundle and its items live in one version-controlled directory and are seeded idempotently on deploy; re-seeding an unchanged version is a no-op
- [ ] Applying `underfill` to a fresh workbench and saving gives a valid snapshot with `customised: false`
- [ ] The agent runs a mock simulation through a preset; the simulator receives the fixed parameters, and lineage is the same as for `run_simulation`
- [ ] A preset's fixed parameters are validated against the simulator's parameter schema from `GET /v1/capabilities` when the preset is registered
- [ ] A lint or test proves platform modules contain no underfill-specific identifiers
- [ ] Evidence for AC-19 and the preset parts of AC-20 recorded in the implementation plan
