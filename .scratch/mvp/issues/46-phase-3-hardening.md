# 46: Phase 3 hardening

**What to build:** Fix the small, self-contained findings of the [2026-11-16 audit](../../../docs/audits/2026-11-16-ponytail-audit.md) before Phase 4 builds on this code. Each is a few lines; none needs a schema change.

**Blocked by:** None

**Status:** done

- [x] Preview and download tokens never appear in request logs: both Fastify apps log the SHA-256 of the token path segment instead (security-boundaries §7). See [audit #1](../../../docs/audits/2026-11-16-ponytail-audit.md#1-preview-and-download-tokens-are-written-to-the-logs).
- [x] The job-worker only attempts workbenches whose staged backlog can fill a pack. See [audit #5](../../../docs/audits/2026-11-16-ponytail-audit.md#5-the-job-worker-opens-a-new-database-connection-per-workbench-every-10-seconds).
- [x] The web proxy routes `/api/v1/lineage/files/:versionId` and `/api/v1/lineage/agent-runs/:runId` to the real API. See [audit #9](../../../docs/audits/2026-11-16-ponytail-audit.md#9-the-lineage-api-is-not-reachable-from-the-web-app).
- [x] A test fails if the filesystem object store or `STORAGE_TEST_FAULT` is accepted outside `local`/`ci`. See [audit #11](../../../docs/audits/2026-11-16-ponytail-audit.md#11-safety-switches-in-the-storage-config-have-no-test).
- [x] File search is bounded (query `LIMIT`, tool limit passed through). See [audit #12](../../../docs/audits/2026-11-16-ponytail-audit.md#12-file-search-has-no-limit).
- [x] A staged blob that fails verification is counted in `storage metrics` and raises one alert, instead of a log line per pass. See [audit #15](../../../docs/audits/2026-11-16-ponytail-audit.md#15-a-damaged-staged-file-is-logged-again-every-10-seconds-forever).
- [x] One image-signature helper shared with `file-serving`; the unused content-app error handler is removed. See [audit #14](../../../docs/audits/2026-11-16-ponytail-audit.md#14-small-duplicated-or-unused-code-in-the-content-server).
- [x] Add regression coverage per fix; pass typecheck, lint, unit/HTTP tests and the real E2E suite; record evidence, update the audit's Status and the handoff.

## Comments

### 2026-11-16 — implementation and evidence

- **#1 tokens in logs:** both Fastify apps use one request serializer (`tokenSafeLogger`/`loggedUrl`, `apps/api/src/app.ts`). A matched token route logs its pattern with `sha256:<hex>` of the `token` param (the same hash `access_tokens` stores); an unmatched URL is `decodeURI`d and redacted by shape (`/p/…`, `/api/v1/downloads/…`, repeated slashes, any case); an undecodable URL logs `[undecodable url]`. Codex found that Fastify routes `/%70/<token>` to `/p/:token` past the first regex-only version; routing on the param closes it. Test: `content.test.ts` "logs preview and download tokens only as their SHA-256" (preview, download, unknown token with query, `/%70/` prefix, `//p/…/extra`, bad encoding). Fails on the old code (raw token in the log line).
- **#5 job-worker backlog:** `workbenchesWithBacklog` adds `HAVING sum(size) >= standaloneThreshold`. Test: `storage.test.ts` "offers the job-worker only workbenches whose staged backlog can fill a pack" (fails on the old code).
- **#9 lineage proxy:** `/api/v1/lineage/files/:versionId` and `/api/v1/lineage/agent-runs/:runId` added to `REAL_API_ROUTES`. Real E2E `storage-real.spec.ts` "the web proxy routes file-version and agent-run lineage to the real API": 200 through the web origin; 404 with the old config.
- **#11 storage safety switches:** `faultFromEnv` moved from `job-worker/main.ts` to `storage/default.ts` (next to `storageSetupFromEnv`; no import cycle with `storage.ts`). New `storage-config.test.ts` (15 cases): filesystem store (default and explicit) and `STORAGE_TEST_FAULT` refused for production, staging, blank and unset `DEPLOYMENT_ENV`; allowed in local/ci; S3 still allowed in production. With both guards neutralised, 8 cases fail.
- **#12 search bound:** `Files.search(user, wb, q, limit = SEARCH_LIMIT)` with `LIMIT $3` (cap 200, 1–200 validated); `search_files` passes its limit (default 20) to the query instead of slicing. Contract 0.4.10 documents `maxItems: 200` on `searchFiles` (types regenerated; the mock has no search route). Test: `files.test.ts` "bounds file search" (205 files: HTTP returns the first 200 by path; tool limit 3 and default 20 reach `Files.search`).
- **#15 damaged staged blob:** `pack` and a new rolling `scrubStaged` (32 staged versions per pass, size + SHA-256 in PostgreSQL, keyset by version id, wraps) record damage in memory, log it once per process, and `metrics` reports `damaged_staged_versions` with one `staged_bytes_damaged` alert while the version stays staged. The scrub answers Codex's second finding: a restarted worker re-finds damage even in a backlog too small to pack. Tests: `storage.test.ts` "counts a damaged staged blob…" (three passes, one log line, alert; cleared once the repaired version packs) and "finds damaged staged bytes again after a restart…". Both #15 tests fail on the old code.
- **#14:** `hasSignatureOf(mediaType, bytes)` in `@arp/shared-types/file-serving` (PNG, JPEG, PDF) is used by `sniffMediaType` and the content-origin `previewable`. The content app's error handler is removed: a probe showed Fastify answers bad URLs (400/414) without it and the only route catches its own errors; content tests unchanged. Test: `file-serving.test.ts`.
- **Docs:** README storage metrics/alerts; conventions (token logging, `hasSignatureOf`, `faultFromEnv` and its test).

**Verification (final tree):** `npm run typecheck` and `npm run lint` clean; `npm test`: api 198 passed + 2 opt-in skips (was 174), mock-api 44, shared 11, web 37; mock E2E 114/114 (`NEXT_DIST_DIR=.next-e2e`; run before the Codex fixes, which touched only `apps/api`); real E2E 47/47 (`arp_e2e_ticket46`, Redis db 8, own filesystem store). `trail check`: no conflicts.

**Codex review (read-only, once):** 3 findings. P1 encoded `/p/` prefix leaked the token (fixed + tested); P2 damage count lost on restart (fixed by the scrub + tested); P2 paperwork not yet done (done in this commit).
