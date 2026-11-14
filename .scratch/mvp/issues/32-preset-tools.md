# 32: Preset tools

**What to build:** A `preset` tool is a Library Item made of one builtin tool, fixed arguments and a narrowed input schema. The agent sees it as its own tool; a single platform dispatcher validates the call, merges the fixed arguments and invokes the base handler with the base tool's authorisation. In Phase 2 the base is the mock tool; ticket 34 uses it over the simulation tools. The handler allowlist test replaces the "exactly 8 tools" test (ADR-023, AR-4.6, AC-20).

**Blocked by:** 30 Library with platform and workbench scope

**Status:** done

- [x] An owner or editor creates a workbench-scope preset; an admin registers a platform-scope one
- [x] The model can't override a fixed argument: the merged call always carries the fixed value, and unknown properties are rejected
- [x] A preset whose base is a preset or a script, or whose schema isn't a subset of the base schema, is rejected on create
- [x] The `tool_executions` row records the preset's ID and version and the merged input
- [x] The base tool's role check applies: a viewer's run can't use a preset over a write tool
- [x] The handler allowlist test asserts the builtin handlers plus the `preset` dispatcher, and fails if any other handler is registered
- [x] Duplicate tool names in a snapshot, or a name that shadows a builtin, are rejected with `config_invalid`

## Comments

### 2026-11-14 — implementation complete

Presets use the existing scoped Library create/version/read/withdraw routes with `kind: tool`, `tool_kind: preset`, `base_tool: { tool_id, version }`, `fixed_arguments`, and `input_schema`. Migration 0006 adds immutable preset columns and a base-version FK; base permission, replay policy, timeout and output schema are inherited. OpenAPI 0.4.5 and generated shared types document the shape. Local preset IDs use `wt_`; platform preset IDs use `pt_`, both followed by 32 hex digits.

The schema subset proof is deliberately conservative: closed objects, recursive object/array schemas, matching types, retained unfixed required fields, tighter bounds, enum/const restrictions and unchanged pattern/uniqueItems constraints. Unsupported keywords are rejected with `config_invalid`. Fixed values are validated against their base properties and excluded from the exposed schema. Property-count bounds account for fixed fields. Ajv 8.20.0 is pinned explicitly (already present transitively); runtime validation never coerces, strips properties or inserts defaults. Calls reject attempts to supply fixed/unknown properties; merging always places fixed values last and validates the complete base input.

The closed registry dispatches presets through the builtin factory and checks the base permission at invocation, including after role changes. A preset can run without separately enabling its base. `tool_executions` records the preset Library ID/version and merged input; the transcript keeps the exposed tool name. Snapshot saves, bundle validation and new-run resolution reject invalid/withdrawn bases, unsupported tool kinds, duplicate names and builtin shadowing. Immutable historical reads remain available.

**Phase 2 scope:** the builtin allowlist is `mock_lookup`, plus the single preset dispatcher. The regression test fails if either registered set changes. The eight production builtins and script dispatcher are added with their later implementation phases; no stub handlers or arbitrary registration API were added. The viewer check uses the mock base's `agent.run` permission (owner/editor); viewers cannot initiate chat, and a run demoted after admission cannot invoke the preset.

Validation:

- `npm run test -w @arp/api -- test/presets.test.ts`: 9/9 passed. Focused configuration/bundle regressions and migration/startup checks also passed.
- `npm run generate`, `npm run typecheck`, `npm run lint`: passed.
- `npm test` (full run once): API 115 passed / 1 live-provider test skipped; mock 42 passed; web 2 passed; runtime 36 passed / 1 failed. The import-boundary scanner hit `ENOENT` in `.next-e2e/dev/static/development` while the concurrent mock E2E startup regenerated build output. After mock E2E stopped, `npm run test -w @arp/agent-runtime -- test/import-boundary.test.ts` passed 2/2. Aggregate result: all 196 distinct tests passed, 1 skipped. No full suite was repeated; run unit tests before E2E next time.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e` (full run once): 68/68 passed.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket32 E2E_REDIS_URL=redis://127.0.0.1:56379/11 npm run test:e2e:real` (full run once): 20/20 passed. The isolated database was created for this ticket; preview database and worker were untouched.
- `git diff --check` and `DO_NOT_TRACK=1 trail check`: no conflicts.
