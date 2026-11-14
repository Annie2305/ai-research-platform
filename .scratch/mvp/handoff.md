# Handoff: current state

**Snapshot** of the project with ticket 32 complete (2026-11-14). Read it before starting a ticket. When you finish one, **rewrite** the sections below in place so they stay true. Keep the file under 80 lines. Evidence (commands, pass counts) goes in the ticket's `## Comments`, not here. Past notes: `handoff-archive/`.

## Where things stand

- **Branch** `feat/phase-2-backend` in `~/Desktop/ai-research-platform`, no remote. The Claude worktree's branch `Annie2305/claude` reaches it through `git merge --ff-only`.
- **Done:** every ticket with `Status: done` (01–13, 30–32, 37, 40–42). Phase 1 has exited. Phase 2 still needs 33 and its exit, 14.
- **Next:** ticket **33**, then 14. Ticket 44 has no blockers and fits between any two of them.
- **Last verification** (ticket 32): typecheck/lint and generate pass; 196 unit tests pass with 1 live-provider skip (one import-boundary filesystem race passed on targeted rerun); mock E2E 68/68; real E2E 20/20. Exact commands/counts are in ticket 32 Comments.

- **Library:** API-only skill/prompt/bundle/preset authoring, versions and withdrawal; skills/prompts also fork. Bundles apply as validated unsaved drafts; saves compute provenance/customisation, updates are explicit. Settings preserves prompt/bundle references. Schema 1 stays readable; new saves use schema 2. D-09 caps/headroom enforced. Contract 0.4.5; migration 0006. Presets narrow an approved builtin schema, reject fixed/unknown call properties, inherit base authorisation, and record merged-input lineage. Phase 2 handlers: mock_lookup plus preset dispatcher. Library UI is 33, underfill is 34.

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
- **Repo housekeeping:** whether to commit `.trail/`.
- **Later phases:** D-01, D-06 (ticket 20), ticket 23, ticket 35, R-22, D-08, and confirming that SSO is OIDC (F-29).

## Gotchas

These aren't in the README. Run instructions for the real stack are in the README; use those.

- **Owner files:** `.gitignore`, `.claude/`, `.trail/`, `skills-lock.json` and the uncommitted `docs/architecture/*` files belong to the Product Owner. Leave them out of every commit.
- **E2E next to the preview:** set `NEXT_DIST_DIR=.next-e2e`. Give the real suite its own database and Redis db (for example `arp_e2e_ticket42` and Redis db 8). The preview worker on db 0 would otherwise take the test jobs.
- **Sequence unit tests before E2E:** the import-boundary scanner traverses `.next-e2e` and can hit `ENOENT` while Next regenerates it.
- **E2E shares one mock store:** use unique names (`tests/e2e/helpers.ts`), exact selectors, and close Radix menus before role-based checks.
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

- **Preview after ticket 32:** migrations 0004–0006 have not been applied to `arp` by these sessions. Run migrations before restarting the preview API/worker. Give API and worker the same `LIBRARY_*` values (defaults in README); ticket 32 tests used `arp_e2e_ticket32` and Redis db 11.

## Known limits carried forward

The explorer doesn't refresh from the workbench event stream yet (PR-5.7; `refreshSignal` is the hook point). Listings have no pagination. The fullscreen viewer doesn't make the background `inert`.
