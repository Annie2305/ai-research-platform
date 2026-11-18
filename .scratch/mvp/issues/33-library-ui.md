# 33: Library UI

**What to build:** A Library view in the web app, reached from the workbench header. It shows Domain Bundles, skills, tools and prompts with their scope and version, and what the current snapshot enables. An owner can apply a bundle, review the draft, enable or disable items, and save. Owners and editors can create, edit (as a new version) and fork skills, prompts and preset tools. The chat input gets a picker that inserts a `message` prompt and asks for its variables (ADR-023, AC-19). Follow the conventions in `docs/conventions.md` (formerly `docs/implementation-handoff.md` §2).

**Blocked by:** 31 Domain Bundles, 32 Preset tools

**Status:** done

- [x] The Library opens from the workbench header and has Bundles, Skills, Tools and Prompts sections, each item showing scope (Platform or Workbench), version and whether it's enabled
- [x] Applying a bundle shows what will be added or changed before anything is saved; a stale save shows the `version_conflict` message
- [x] A snapshot that came from a bundle shows the bundle, its version, "customised" when it applies, and "update available" when a newer version exists
- [x] Creating, versioning and forking a skill, a prompt and a preset tool work end to end; `config_invalid` reasons are shown next to the item that caused them
- [x] Viewers see the Library read-only; editors can author but not save the snapshot
- [x] The chat input's prompt picker inserts a `message` prompt with its variables filled (E2E)
- [x] Every control has an accessible name; Playwright selects by role and name

## Comments

### 2026-11-14 — implementation

The workbench header opens a Library dialog with Bundles, Skills, Tools and Prompts, including all visible versions, scope, approval and enabled state. Owners review bundle membership/parameter/limit changes before accepting an unsaved draft, can toggle item versions, and save with the original configuration version. Applying a bundle never rebases a stale draft onto the endpoint's newer ETag. Saved provenance shows customisation and explicit updates; authoring alone never enables an item. Editors can author but cannot alter/save the snapshot; viewers have read-only controls.

Owners/editors create and publish new immutable skill, prompt and preset versions, and fork them with source provenance. Forms retain skill resources and tool requirements, derive message variables from placeholders, and support preset fixed arguments and exposed schemas. Publication failures appear in the authoring form; snapshot validation reasons appear beside the responsible item as well as the error summary. Builtins have no author/fork controls. The fork API previously supported only skills/prompts; this ticket adds preset forks through the same quota, scope, role and base-schema validation, preserving the source. OpenAPI discriminator mappings now generate the actual wire `kind` literals instead of schema names; shared types were regenerated.

Chat's Insert prompt picker loads approved message versions from the saved configuration, asks for each variable, and appends the rendered template to the existing draft. Repeated variables, dollar signs and placeholder-like variable values remain literal. No prompt is sent automatically.

The Library uses the real API. Five route-fixture browser tests cover draft cancellation, stale ETags, permissions, config-invalid placement and literal prompt interpolation. Four real-backend browser tests cover create/version/fork/save for all three kinds, actual saved-template insertion, bundle customisation, updates and a real stale-save conflict. The real suite includes this new spec by default. README documents the workflow. No migrations or dependencies were added.

Validation:

- Focused API: `npm run test -w @arp/api -- test/presets.test.ts` passed 10/10, including the new preset-fork source/role/scope checks.
- Focused browser: `NEXT_DIST_DIR=.next-e2e npm run test:e2e -- tests/e2e/library.spec.ts` passed 5/5; the equivalent real command selecting `tests/e2e/library-ui-real.spec.ts` passed 4/4.
- `npm run generate`, `npm run typecheck`, `npm run lint`: passed.
- `npm test` (full suite once): API 115 passed / 1 failed / 1 live-provider skip; mock 42 passed; web 2 passed; runtime 36 passed / 1 failed. The bundle test compared the entire queued run row while the worker moved it to running; the import-boundary filesystem scan exceeded its five-second timeout. Targeted reruns `npm run test -w @arp/api -- test/bundles.test.ts` (8/8) and `npm run test -w @arp/agent-runtime -- test/import-boundary.test.ts` (2/2) passed. Aggregate: all 197 distinct tests passed, 1 skipped. No full unit suite was repeated; no unrelated test implementations were changed.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e` (full suite once): 73/73 passed.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket33 E2E_REDIS_URL=redis://127.0.0.1:56379/12 npm run test:e2e:real` (full suite once): 24/24 passed. The isolated database was created for this ticket; preview services/database were untouched.
- `git diff --check` passed; `DO_NOT_TRACK=1 trail check` reported no conflicts (historical advisory matches only).

### 2026-11-14 — Settings/Library UX follow-up requested by the Product Owner

Applied the explicitly requested apple-design skill to the web platform's configuration surfaces and shared dialogs. The review and HIG references are in [33-design-review.md](../33-design-review.md). This continues ticket 33; ticket 14 was not started.

Removed duplicate skill/tool switches from Settings. It now owns model, instructions and response parameters, with enabled item counts and a direct Library action. Unsaved settings disable that action with explanatory copy. Snapshot references still use the existing `snapshotInput` helper. Settings fetches three resources instead of five. Library keeps all reusable-item/bundle controls, adds search and category anchors, and shows the model picker only to bootstrap an unsaved configuration.

Shared dialogs use a dim overlay instead of full-screen backdrop blur, with opacity-only 160 ms open / 100 ms close transitions and no zoom. Reduced motion disables transitions. Settings and Library use stable viewport-bounded frames with fixed headers and independently scrolling content, preventing the short loading view from expanding into a large modal. Radix triggers restore keyboard focus after dismissal; cross-panel navigation suppresses restoration to the closing panel. No dependencies, contracts, API routes or backend code changed.

Validation for this follow-up:

- `NEXT_DIST_DIR=.next-e2e npm run test:e2e -- tests/e2e/library.spec.ts tests/e2e/settings.spec.ts`: 11/11 passed. New checks cover separated controls, unsaved-edit protection, search, delayed-load frame stability, reduced motion, no backdrop filter, narrow-screen bounds and focus restoration. Screenshots are saved in the Playwright test output.
- `npm run typecheck` and `npm run lint`: passed. A preliminary web typecheck overlapped Next route-type regeneration during focused E2E and failed in generated `.next/types`; it passed once E2E stopped, with no generated-file edits.
- `npm test` (full run once for this follow-up): 196 passed / 1 failed / 1 skipped. The known bundle whole-run-row comparison again raced queued→running worker changes. Targeted `npm run test -w @arp/api -- test/bundles.test.ts` passed 8/8; all 197 distinct unit tests pass after that rerun. Import-boundary checks passed in the full run.
- Real-backend E2E was not repeated because this follow-up changes only frontend presentation and controls; the backend path is unchanged.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e` (full run once for this follow-up): 76/76 passed. Settings and Library desktop screenshots were visually inspected; the stable-frame and focus checks also passed at 390 px viewport width.
- `git diff --check` and `DO_NOT_TRACK=1 trail check`: passed with no conflicts (historical advisory matches only).
