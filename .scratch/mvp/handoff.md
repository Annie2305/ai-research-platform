# Handoff: current state

**Snapshot** of the project through ticket 15, the storage tracer, the Phase 2 exit, the UI/UX healthcheck follow-up ticketing, HC-02, HC-03, HC-04 and HC-08 (2026-11-15). Read it before starting a ticket. When you finish one, **rewrite** the sections below in place so they stay true. Keep the file under 80 lines. Evidence (commands, pass counts) goes in the ticket's `## Comments`, not here. Past notes: `handoff-archive/`.

## Where things stand

- **Branch** `feat/phase-3-storage` (from `main` after PR #1 merged Phase 2) in `~/Desktop/ai-research-platform`, pushed to `origin` through the post-15 handoff refresh: HC-08 (`9e154ea`), ticket 15 (`bee3474`), the HC-08 learning (`1da4584`) and this handoff. One branch per phase, merged to `main` by PR at the phase exit; don't squash, because tickets cite commit hashes. Codex and Claude both work in this checkout on this branch; run one agent at a time so neither overwrites the other's uncommitted edits.
- **Done:** MVP tickets with `Status: done` (01–15, 30–33, 37, 40–42, 45), plus HC-01–04 and HC-08. Ticket 15 is committed as `bee3474`; its acceptance criteria and audit fixes are complete. Phases 1 and 2 have exited; evidence is in `docs/implementation-plan.md`.
- **Next:** Phase 3 ticket **16** (S3 standalone/packing/recovery), then 17 (content tokens) and 18 (lineage/attachments). Start a fresh session for each ticket. HC-08 does not block storage work. HC-05, HC-07 and HC-06 (needs triage) follow Phase 3, because 15 rewrites upload, delete and file search; HC-05 sits next to MVP 43. Ticket 44 has no blockers. Order and reasons: `.scratch/ui-healthcheck/tickets.md`.
- **Last verification** (15): typecheck, lint, unit/integration suites, mock and real E2E, production web build and Trail check passed. Commands, counts, the corrected migration assertion and isolated test database details are in `.scratch/mvp/issues/15-unified-file-storage-tracer.md` › Comments. Healthcheck probes were last run at HC-02; `npm audit --omit=dev` was last checked at ticket 14.
- **Ticket 14 follow-up candidate:** the worker writes the terminal status before the terminal event, so an SSE reader whose block times out in that gap gets `cursor_expired` (with state) instead of the terminal event. Recoverable; one more short read would close it.
- **Library:** searchable header dialog browses bundles/skills/tools/prompts, scope/versions and enabled state. Owners preview bundle changes, customise drafts and save with If-Match; provenance shows customisation and explicit updates. Owners/editors create/version/fork skills, prompts and presets; viewers read only. Chat inserts saved templates with variables. Bundle authoring/withdrawal remains API-only. Settings owns model/instructions/response preferences and preserves item references; item management lives only in Library. Stable modal frames, opacity-only transitions and reduced-motion support replace zoom/blur. Review: `33-design-review.md`. Schema 1 stays readable; saves use schema 2. D-09 enforced. Contract 0.4.5; migration 0006. Handlers: mock_lookup plus four file builtins and the preset dispatcher. Underfill is 34.
- **Files (15):** real Explorer/Viewer operations use stable folder/file IDs and immutable versions, BYTEA staging and verified reads. Namespace writes serialize with workbench deletion; file row locks allocate versions, and stale UI saves conflict. Four file tools are available for explicit snapshot selection and enforce the run workbench boundary. Uploads/saves cap at 50 MiB, text tool writes at 1 MiB. All accepted bytes stage until 16; shared listings are empty until grants (25), isolated previews wait for 17, lineage/attachments for 18. Safe attachment headers share `@arp/shared-types/file-serving` with the mock. CSV edge cases and ghost-folder failures are fixed; the Explorer has one tree definition and a stable selection status row.
- **Workbench removal:** owner-only typed-name confirmation; soft delete retains records and conceals access, blocks active runs and races safely with admission. Empty home offers creation. Contract 0.4.6; migration 0007. Font stacks include Linux CJK/monospace fallbacks; fonts are client-side, not bundled. UX findings/skill mapping: `.scratch/ui-healthcheck/report.md`; HC-01 fullscreen focus is fixed.
- **Drafts (HC-03):** Settings snapshot, Library snapshot/bundle review and Library author forms keep unsaved edits in memory per workbench (and per item for author forms) across Close/Escape/outside click/Close form. A reload clears them. **Discard changes** (Settings), **Discard draft and reload** / **Discard draft** (Library) clear them explicitly. Saves keep the draft's original If-Match, so a stale draft conflicts. The Library save footer (HC-08) reuses this dirty state and discard action.
- **Chat drafts (HC-04):** composer text is a draft per workbench and session (`chatDraftKey`), restored on switching chats/workbenches, cleared only by a successful send of that unedited text or by deleting the chat. MVP 43's chips/pending uploads should key on the same session.
- **Compact layout (HC-02):** below 900 px one pane at a time behind Files/Results/Chat tabs; Settings/Library/Dark mode in **More actions**. Header actions go through `AppShell` `actions` (the dialogs have no `DialogTrigger`; the page returns focus to the opener). Pane content is portalled into stable nodes, so layout changes never remount it. Convention: `docs/conventions.md` › Compact layout.
- **Library save footer (HC-08):** draft state, status, save error, Reload and Save/Discard live in `LibraryFooter`, a `shrink-0` footer below the scroll area (never overlaying it). Settings uses the same footer pattern. Convention: `docs/conventions.md` › Save footers. Tests: `tests/e2e/library-footer.spec.ts`; at compact sizes Library opens from **More actions**.
- **Settings clarity (2026-11-15):** pane labels are **Chat** / **Threads**. Settings shows Model and Instructions first, with response limit/reasoning effort under **Advanced response settings** and an explanation of setup revisions under **Saved changes**. Library summaries/controls are removed from Settings; saves retain its item references. Fields share one border/radius/background style in both themes; save/discard/errors stay in a persistent flex footer below scrolling content. Menlo remains the app font. Evidence: `.scratch/settings-clarity/issues/01-engineer-friendly-settings.md`.

## Working a ticket

- **One ticket per session.** Start a fresh session for the next ticket; this file and the ticket carry the context across.
- **Work solo.** Do the ticket in one agent, without sub-agents. The Product Owner asks Claude for an independent review when one is needed.
- **Read narrow.** Locate code with `trail ask` / `rg -n`, then read only the lines you need with `sed -n`. Read the spec and long docs by section.
- **Test in tiers.** While working, run the tests nearest the change. At the end, run each full suite once. Run `test:e2e:real` only when the change touches the real-backend path.
- **Finish:** tick the checkboxes, add a `## Comments` entry with the evidence, set `Status: done`, rewrite this file, and commit, all in the same commit.

## Waiting on the Product Owner

- **Ticket 39:** the LiteLLM gateway URL, the header name, and whether its value is a secret.
- **Ticket 38:** the status for a reused idempotency key. Proposed: 422 when the payload differs, 409 while the first request is still in progress.
- **Contract notes from tickets 09 and 13:** a dev-login mechanism; missing 401, 413, 415, 422 and 503 entries; `If-Match: "0"`; 409 on a duplicate skill. Also: review of contract 0.4.5 (Library/bundle/preset routes), and the ticket 10 design choices (listed in ticket 10's comments).
- **Repo housekeeping:** whether to commit the rest of `.trail/`. The HC-02 and HC-08 learnings (`.trail/learnings/2026-11-14-compact-layout-moves-pane-content-through-annieteng.md`, `…-library-save-actions-live-in-a-annieteng.md`) are committed at the Product Owner's request.
- **Later phases:** D-01, D-06 (ticket 20), ticket 23, ticket 35, R-22, D-08, and confirming that SSO is OIDC (F-29).

## Gotchas

These aren't in the README. Run instructions for the real stack are in the README; use those.

- **Worktree `node_modules`:** the Claude worktree's install can fall behind the lockfile; run `npm ci` there if imports like `pg` fail.
- **Owner files:** `.gitignore`, `.claude/`, `.trail/`, `skills-lock.json` and the uncommitted `docs/architecture/*` files belong to the Product Owner. Leave them out of every commit.
- **E2E next to the preview:** set `NEXT_DIST_DIR=.next-e2e`. Give the real suite its own database and Redis db (for example `arp_e2e_ticket42` and Redis db 8). The preview worker on db 0 would otherwise take the test jobs.
- **Sequence unit tests before E2E:** the import-boundary scanner traverses `.next-e2e` and can hit `ENOENT` or time out. API test files share one database and Redis queue, so an in-process worker from one file can take another file's runs: compare a run's stable fields, not its whole row (ticket 14 fixed the bundle test this way). `worker-process.test.ts` spawns real worker processes on Redis db 9 for that reason.
- **`openWorkbench` reloads the page** (`page.goto("/")`), which clears in-memory drafts. To test drafts across workbenches, switch through the switcher menu (see `switchWorkbench` in `tests/e2e/drafts.spec.ts`).
- **E2E shares one mock store:** use unique names (`tests/e2e/helpers.ts`), exact selectors, and close Radix menus before role-based checks. Earlier specs grow CoWoS-AP6's file tree past its pane, so a test must not assume empty space is visible; Playwright `dragTo` scrolls a tall drop target to its top (see the root-drop test in `file-explorer.spec.ts`).
- **iCloud duplicates:** `* 2.*` files keep appearing because the Desktop folder syncs. `apps/web/tsconfig.json` excludes them; if the typecheck fails on one anyway, delete it.
- **Machine:** closing the lid pauses every agent, so keep the Mac open and on power for unattended runs. Docker runs through Colima (`colima start` after a reboot). Node 22.23.5 comes from `/opt/homebrew/bin/node`.
- **Providers:** Google answers HTTP 500 to about 40% of Gemma 4 requests, so expect some `provider_error` runs. Ticket 08's recorded provider responses are hand-written, and need real captures once a provider is approved.
- **Unverified leftovers from the ticket 09 review:** migration-runner tests, the `MOCK_API_URL` default clashing with the Compose API port, and name length counted in UTF-16 units. Check ticket 09's comments before assuming they're done.

## Local preview

It may be running. It doesn't survive a reboot.

- **Web** http://localhost:3001: in `apps/web`, run `MOCK_API_URL=http://localhost:8080 PLATFORM_API_URL=http://127.0.0.1:8090 npx next dev --port 3001`.
- **Services:** API :8090, agent-worker, mock :8080/:8081, PostgreSQL :55432 (`arp`), Redis :56379. Port 3000 is the Product Owner's own `next start`.
- **Worker:** needs `AGENT_PROVIDER_ATTRIBUTION=none` and `MODEL_SECRET_GOOGLE`, read from the gitignored `api-key.rtf` with `textutil -convert txt -stdout`. Never print the key. CoWoS-AP6 uses Gemma 4; the other workbenches use the scripted model.
- **Stop:** kill the `next dev`, `tsx` and mock processes, then `npm run db:local -w @arp/api -- stop` and `npm run redis:local -w @arp/api -- stop`.

- **Preview after ticket 15:** apply pending migrations through **0008** and restart the preview API/worker before trying real file workflows; this session migrated only isolated test databases. Use matching `LIBRARY_*` defaults. Real file metadata/bytes now proxy together, including preview requests (17 implements those tokens). Existing mock fixture files are not imported into PostgreSQL; real workbenches start with empty file trees. Ticket 15 tests use `arp_e2e_ticket15` and Redis db 15.

## Known limits carried forward

The explorer doesn't refresh from the workbench event stream yet (PR-5.7; `refreshSignal` is the hook point). Listings have no pagination. Fullscreen uses a Radix focus scope and inert/aria-hidden background siblings, preserves viewer state and restores focus on exit; nested dialogs/menus retain focus and first Escape. HC-01 evidence: `.scratch/ui-healthcheck/issues/01-fullscreen-accessibility.md`.
