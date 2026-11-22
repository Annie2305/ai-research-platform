# 34: Seeded underfill Domain Bundle and simulation presets

**What to build:** The platform ships a platform-scope `underfill` Domain Bundle as version-controlled data, seeded on deploy: at least one domain skill, presets over `run_simulation` built from the Mock Simulator's parameter schema, a `system` prompt and `message` prompts. A new workbench can apply it and run a simulation through a preset. Content comes from ticket 35; until that's done, use clearly marked placeholder content. No underfill-specific code goes into platform modules (ADR-023, PR-2.10, AC-19, AC-20).

**Blocked by:** 22 Simulation end to end, 31 Domain Bundles, 32 Preset tools, 33 Library UI

**Status:** done

- [x] The bundle and its items live in one version-controlled directory and are seeded idempotently on deploy; re-seeding an unchanged version is a no-op
- [x] Applying `underfill` to a fresh workbench and saving gives a valid snapshot with `customised: false`
- [x] The agent runs a mock simulation through a preset; the simulator receives the fixed parameters, and lineage is the same as for `run_simulation`
- [x] A preset's fixed parameters are validated against the simulator's parameter schema from `GET /v1/capabilities` when the preset is registered
- [x] A lint or test proves platform modules contain no underfill-specific identifiers
- [x] Evidence for AC-19 and the preset parts of AC-20 recorded in the implementation plan

## Comments

### 2026-11-22: worker evidence (draft for review; checkboxes left for the orchestrator)

**Design.** The bundle is data in `apps/api/domain-bundles/underfill/` (`bundle.json` plus Markdown bodies). `apps/api/src/library/seed.ts` seeds every bundle directory generically through `Library.seedPlatformVersion` (an admin registration's validation, `created_by` NULL), in one transaction under an advisory lock. The **job-worker** seeds, once per start, after a simulation pass has recorded the simulator's capabilities: it is the only process that reads `GET /v1/capabilities`, and the presets are validated against that schema at registration. The migrate step can't seed them, because it runs before any capabilities exist. No migration and no contract change. Content is **placeholder** (version 0.1.0, names "(placeholder)", descriptions and bodies marked PLACEHOLDER), built from the Product Owner's 2026-11-18 content: a workflow skill, a drafted `system` prompt for review, three `message` templates (run a recipe, compare two recipes, compare with an experiment), the four file tools, `get_simulation_status`/`get_simulation_results`, and two presets over `run_simulation`: `underfill_quick_preview` (`detail: summary`) and `underfill_detailed_run` (`detail: detailed`), the Mock Simulator's only physical-output parameter. Raw `run_simulation` isn't in the bundle (an owner can add it; adding keeps `customised: false`).

Side fixes needed for this: preset input schemas may now carry `format` (it must equal the base's), because `run_simulation`'s input version IDs are `format: uuid` and no preset over it could be registered before. `startServer` takes an optional `databaseUrl`. `simulation-job-worker-process.test.ts` now waits for the terminal workbench event instead of reading the stream once: under parallel load it read the stream between the terminal status write and the publish (`worker.ts` commits at 365 and publishes at 379–382).

**Evidence** (run in the scratch copy `arp2`; `MOCK_SIMULATOR_PYTHON=<simvenv>/bin/python`):

| Checkbox | Command | Result |
|---|---|---|
| 1. One directory, seeded idempotently on deploy | `npx vitest run test/domain-bundles.test.ts` (own database) | First seed inserts 8 versions; the second inserts none and every row's `xmin` is unchanged; two concurrent seeds give one `[8 inserted]` and one `[8 unchanged]`; changed skill text at 0.1.0 is refused; a seed whose new preset fails the schema writes nothing; stray items and unknown keys are refused |
| | `npx vitest run test/simulation-job-worker-process.test.ts` | The real job-worker process logs `domain bundles seeded` after recording the mock's capabilities; the bundle and all 8 identities exist |
| | Compose smoke, separate project `arp-t34` (ports 28090/28091/23000), `docker compose up -d --build job-worker mock-simulator` | First start: `"inserted":[…8 items…],"unchanged":0`; `restart job-worker`: `"inserted":[],"unchanged":8`; preset/bundle `xmin` unchanged (773). Before the simulator was up: `domain bundles not seeded yet`, then seeded once it answered. Torn down with `down -v` and its images removed |
| 2. Apply to a fresh workbench → `customised: false` | `domain-bundles.test.ts` › AC-19 | Schema-2 snapshot, `bundles: [{ underfill, 0.1.0, customised: false }]`, skill and `system` prompt in the system text, message templates not; removing `write_file` gives `customised: true`; removing a preset the skill requires is `config_invalid` |
| 3. Agent runs a mock simulation through a preset | `domain-bundles.test.ts` › AC-20 | Scripted run on the saved snapshot calls `underfill_quick_preview`; the recording simulator receives exactly `{ detail: "summary" }` and the three pinned input hashes; an override attempt (`parameters`) fails with `parameters: unknown field` and submits nothing; the tool execution records `underfill_quick_preview` 0.1.0 and the merged input; the output's lineage (edges, parameters, inputs) equals a `run_simulation` call's in the same run except the tool execution's tool; same `result.json` SHA-256 |
| 4. Fixed parameters validated against `GET /v1/capabilities` at registration | `domain-bundles.test.ts` › registration | The stored schema equals the mock's `parameters_schema`; `detail: "everything"`, an extra property and `mock_duration_s: -1` are 422 `config_invalid` with the schema's messages; valid ones 201; without recorded capabilities (rolled-back transaction) the preset is refused |
| 5. No domain identifiers in platform modules | `npx vitest run test/domain-boundary.test.ts` | Identifiers read from the directory (`underfill`, item IDs, tool names); none found in `apps/api/src`, `apps/api/migrations`, `apps/web`, `packages/*/src` (generated excluded); positive/negative matcher controls (`punderfill` isn't a match) |
| 6. AC-19/AC-20 evidence in the plan | — | `docs/implementation-plan.md` › Phase 4, "AC (ticket 34)" table |

Nearest suites: `domain-boundary`, `domain-bundles`, `simulation-job-worker-process`, `presets`, `bundles`, `library`, `simulations`, `library-config`, `library-caps`, `agent-config`, `library-admission`: 11 files, 97 tests passed, twice. `tsc -p apps/api` clean; `eslint --quiet apps/api/src apps/api/test` clean. Full suites, S3 and E2E were not run (testing agent).

Open for the Product Owner (ticket 35): final skill text, production preset parameters, review of the drafted `system` prompt, and whether the bundle should also enable raw `run_simulation` for overrides ("any overrides" in the 2026-11-18 content).

### 2026-11-22: round 2 (review findings; draft)

1. **Stale capabilities:** `SimulationWorker.capabilitiesReported` is true only after this process read the capabilities from its configured simulator; `DomainBundleSeeder.afterPass` (used by `job-worker/main.ts`) seeds only then. Test: a stored row from "previous-deployment" plus an unreachable simulator → no seed, one warning; a successful refresh → seeds once; a failed seed retries only after `retryMs`.
2. **Registration schema:** every expanded item is validated against the authoring routes' `itemInput` (the `oneOf` branch for its kind, API Ajv options). Test: `manifest.parameters.max_output_tokens: 0` is refused by the seed and by `POST /library/items` (422 `validation_failed`); also an extra tool key, a non-array `variables`, a bad `allowed_tools` name.
3. **Symlinks:** a linked bundle directory, `bundle.json`, body file or linked subdirectory is refused (`lstat` plus `realpath` inside the real bundle directory). Test covers all four.
4. **Boundary words:** identifiers are split into words; the domain/bundle ID are banned words, item IDs and tool names banned sequences. Controls: `buildUnderfillPreset`, `UNDERFILL_DEFAULTS`, `my_underfill_tool`, `x-underfill`, `UnderfillQuickPreview`, `loadUNDERFILLDefaults` hit; `punderfill`, `PunderfillAdapter`, `punderfill_client`, `underfilling` don't. The platform scan still finds nothing.
5. **Checkbox 3:** run 1 uses the snapshot saved exactly as applied (asserts `run_simulation` isn't among its tools); the lineage comparison uses run 2 on snapshot 2 (bundle plus `run_simulation`, still `customised: false`).
6. **Docs:** `LIBRARY_*` caps must match on api, agent-worker and job-worker (deployment.md, README, conventions). Compose sets none.
7. **`format`:** a preset can't drop, introduce or change `format` (`presets.test.ts`).

Nearest suites (same 11 files): 101 tests passed, twice. `tsc` and `eslint` clean. The Compose smoke wasn't repeated for round 2; `simulation-job-worker-process.test.ts` covers the real entry point.

### 2026-11-22: orchestrator verdict (done; two review rounds)

**Accepted design:** the job-worker seeds the bundle (not the migrate step), because presets are validated against the simulator's reported schema and only the job-worker talks to the simulator (ADR-024). A job-worker without `SIMULATOR_URL` doesn't seed, so the real-backend E2E stack has no bundle; nothing there needs it.

**Review:** Codex `gpt-6.2-astra`, two rounds. Round 1 found seven issues; all were fixed in round 2, as listed above. In round 2 Codex confirmed five of the fixes and raised three low items, recorded below as known limits.

**Testing agent, round 2 code:**
- `npm run typecheck`, `npm run lint`: pass.
- `npm test`: api 317 passed (2 skipped), mock-api 71, web 59, 38 in the fourth workspace.
- API on S3 (SeaweedFS): 317 passed.
- Real E2E: 88 passed.
- Mock E2E: 160 of 161 passed. The failure is `file-explorer.spec.ts:148`, the root-drop test, which failed once in the full run and once in 5 repeats. A stale row is still visible right after the move. Ticket 34 changes nothing under `apps/web`, `apps/mock-api`, `tests` or `packages`, and the same test was flaky in ticket 22 round 1. It's pre-existing and needs its own follow-up.
- Storage SIGKILL check: pass.
- Repeats: `simulation-job-worker-process`, `domain-bundles`, `domain-boundary` and `presets` each passed 10 of 10.
- Compose smoke (separate project):
  - A job-worker started before the simulator logs "not seeded yet" and seeds nothing; once the simulator is up it inserts 8 items.
  - After a restart, 0 are inserted and 8 are unchanged, with no `xmin` changes.
  - Apply and save on a fresh workbench gives `customised: false`.
  - The preset parameters in the database are `{detail: summary}` and `{detail: detailed}`.
  - Not exercised in Compose: a preset run, because the Compose scripted model can't call presets. The AC-20 test covers it.
- AC-14 passed in round 1, and the simulator code is unchanged since then.
- `npm run generate` gives no diff.
- `trail check`: 6 conflicts, all wording false positives outside this ticket's changes (`handoff.md`, `README.md:32`, `files/routes.ts:163`).

**Known limits:**
- **Rolling update with two simulators:** job-workers pointed at different simulators share one `simulator_capabilities` row. A preset could therefore be checked against the other simulator's schema. Submission re-validates, so the worst case is a refused submission, never a wrong simulation. The API's submission checks already have the same single-row assumption (ticket 22).
- **Symlinked subdirectory inside a bundle:** one that points elsewhere inside the same bundle is accepted. Nothing outside the bundle can be read. The convention is worded to match.
- **Boundary test pins the vocabulary:** it asserts that the domain vocabulary is exactly `underfill`, so adding a second bundle means updating that assertion.
- **Content is placeholder:** everything is version 0.1.0 until ticket 35, and replacing it means new versions.

**Open for the Product Owner (ticket 35):**
- the final skill text;
- the production preset parameters;
- a review of the drafted `system` prompt;
- whether the bundle should also enable raw `run_simulation` for overrides.
