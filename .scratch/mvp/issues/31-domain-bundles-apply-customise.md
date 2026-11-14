# 31: Domain Bundles: register, apply and customise

**What to build:** A Domain Bundle is a versioned, immutable manifest of skill, tool and prompt versions plus default parameters. A Platform Admin registers platform-scope bundles; owners and editors create workbench-scope ones. An owner applies a bundle to get a draft snapshot, edits it, and saves. The snapshot records which bundle and version it came from and whether it was customised. A test fixture bundle is enough here; the real `underfill` bundle is ticket 34 (ADR-023, PR-2.6, AC-19).

**Blocked by:** 30 Library with platform and workbench scope

**Status:** done

- [x] Registering a bundle validates its manifest: every reference exists, is approved, and is visible to the bundle's scope; a platform bundle that references a workbench item is rejected
- [x] Applying a bundle returns a draft snapshot merged with the current one and saves nothing; saving goes through the normal `If-Match` path
- [x] A snapshot saved unchanged after applying records `customised: false`; removing or re-versioning one manifest item records `customised: true`
- [x] Publishing a newer bundle version changes no existing snapshot or run; the API reports that an update is available
- [x] A bundle manifest can't contain a model
- [x] Applying two bundles keeps both in `bundles` and rejects a tool-name collision with `config_invalid`


## Comments

2026-11-14 (complete): Implemented ticket 31 only. Migration 0005 adds immutable Domain Bundle manifests, hashes, status and shared Library identities. Existing Library routes now create/version/read/list/withdraw bundles with the same scope, authorisation and identity quota rules. Registration rejects unknown/withdrawn/out-of-scope references, restricted platform skills in platform bundles, missing skill dependencies, duplicate tool names, models and nested bundles. Fixture bundles live in the API/browser tests; the seeded underfill content remains ticket 34.

`POST /workbenches/{id}/library/items/{itemId}/apply` is owner-only and returns `{ draft, base_etag }`, without persisting configuration or copying Library identities. It merges into an explicit draft or current snapshot; before the first save an explicit draft supplies the model. Same item identities are re-versioned in place; distinct identities and prior bundle provenance remain. Manifest defaults override matching parameters/limits. The draft is validated by the normal snapshot builder and saved only through the existing `If-Match` path. Customisation is computed from manifest item/version membership at save, ignoring additional items and parameter changes; callers cannot supply `customised`.

`GET /workbenches/{id}/agent-config/bundle-updates` compares numeric semver and reports the highest approved version without changing snapshots/runs. Bundle withdrawal blocks apply/save; provenance does not introduce a runtime link, so existing snapshots resolve their copied items as before (with individual item status/scope checks). OpenAPI 0.4.4 and regenerated types describe these behaviours. Next proxy routes reach the real API; Settings strips server metadata and preserves bundle references when saving. Full Library authoring/apply UI remains ticket 33.

Evidence:

- Focused API regression run: `npm run test -w @arp/api -- test/bundles.test.ts test/startup.test.ts test/library.test.ts test/library-config.test.ts`: 34/34 passed, including 8 new bundle tests and the migration-list update.
- `npm run generate`: passed; generated types were never hand-edited. The final regeneration changes documentation comments only after full typecheck.
- `npm run typecheck` and `npm run lint`: exit 0.
- `npm test` (full run once): API 106 passed / 1 optional live-provider test skipped, mock API 42, web 2, agent-runtime 37; 187 passed total.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e` (full run once): 68/68 passed.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket31 E2E_REDIS_URL=redis://127.0.0.1:56379/10 npm run test:e2e:real` (full run once): 20/20 passed, including bundle apply, Settings provenance preservation and update-availability checks through the web proxy.
- `git diff --check` and `DO_NOT_TRACK=1 trail check --base HEAD`: passed; no learning conflicts.

API tests used temporary PostgreSQL/Redis. Browser tests used the dedicated ticket-31 database and Redis db 10, leaving the preview database/worker untouched. No live provider request, preview migration or deployment was performed. Owner changes (.gitignore, .claude/, .trail/, skills-lock.json and the untracked architecture reports) are excluded from this ticket's commit. Next ticket is 32.
