# 46: Phase 3 hardening

**What to build:** Fix the small, self-contained findings of the [2026-11-16 audit](../../../docs/audits/2026-11-16-ponytail-audit.md) before Phase 4 builds on this code. Each is a few lines; none needs a schema change.

**Blocked by:** None

**Status:** ready-for-agent

- [ ] Preview and download tokens never appear in request logs: both Fastify apps log the SHA-256 of the token path segment instead (security-boundaries §7). See [audit #1](../../../docs/audits/2026-11-16-ponytail-audit.md#1-preview-and-download-tokens-are-written-to-the-logs).
- [ ] The job-worker only attempts workbenches whose staged backlog can fill a pack. See [audit #5](../../../docs/audits/2026-11-16-ponytail-audit.md#5-the-job-worker-opens-a-new-database-connection-per-workbench-every-10-seconds).
- [ ] The web proxy routes `/api/v1/lineage/files/:versionId` and `/api/v1/lineage/agent-runs/:runId` to the real API. See [audit #9](../../../docs/audits/2026-11-16-ponytail-audit.md#9-the-lineage-api-is-not-reachable-from-the-web-app).
- [ ] A test fails if the filesystem object store or `STORAGE_TEST_FAULT` is accepted outside `local`/`ci`. See [audit #11](../../../docs/audits/2026-11-16-ponytail-audit.md#11-safety-switches-in-the-storage-config-have-no-test).
- [ ] File search is bounded (query `LIMIT`, tool limit passed through). See [audit #12](../../../docs/audits/2026-11-16-ponytail-audit.md#12-file-search-has-no-limit).
- [ ] A staged blob that fails verification is counted in `storage metrics` and raises one alert, instead of a log line per pass. See [audit #15](../../../docs/audits/2026-11-16-ponytail-audit.md#15-a-damaged-staged-file-is-logged-again-every-10-seconds-forever).
- [ ] One image-signature helper shared with `file-serving`; the unused content-app error handler is removed. See [audit #14](../../../docs/audits/2026-11-16-ponytail-audit.md#14-small-duplicated-or-unused-code-in-the-content-server).
- [ ] Add regression coverage per fix; pass typecheck, lint, unit/HTTP tests and the real E2E suite; record evidence, update the audit's Status and the handoff.
