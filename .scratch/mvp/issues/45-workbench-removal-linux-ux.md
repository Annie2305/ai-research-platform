# 45: Owner workbench removal and Linux typography readiness

**Status:** done

**Source:** Product Owner request during the platform UI/UX health check, 2026-11-14.

- [x] Owner can remove a workbench after confirming its name; editors/viewers cannot.
- [x] Removal is a soft delete retaining records, concealed from listings and subsequent access; active runs block deletion.
- [x] After deletion navigation reaches another workbench, or an empty state with a create action.
- [x] Real and mock APIs follow the same owner and active-run rules; meaningful API/browser regressions cover the flow.
- [x] Font choices include Linux/CJK and monospace fallbacks without Apple-only or external-font dependencies; deployment guidance distinguishes client rendering from server OS.
- [x] Platform health-check report identifies priorities and suitable existing skills, with reproducible browser evidence.

## Comments

Scope is this requested improvement plus audit documentation; ticket 14 remains next. Other health-check findings are recommendations, not silently included implementation work.

### 2026-11-14 — implementation and evidence

Added owner-only `DELETE /api/v1/workbenches/{workbenchId}` in the real and mock APIs. Migration 0007 adds `deleted_at`; records/memberships/configuration/transcripts remain in place. Listings and central authorization conceal deleted workbenches. Queued/running runs return 409 `run_active`; a workbench row lock shared with message admission prevents admitting a new run concurrently with successful deletion. Mock deletion applies equivalent role/run checks and conceals files/shared listings within its own store. Contract 0.4.6 and generated shared types include the endpoint.

The switcher has a destructive owner-only menu action, a typed-name confirmation, Cancel, busy protection and inline API errors. Viewer/editor enforcement is server-side as well. After deletion the last-workbench preference is cleared and `/` opens another accessible workbench. An empty home now offers a working create action. Existing dirty-viewer navigation protection also applies to deletion.

Linux typography keeps the established system-font convention. Added explicit Linux Traditional Chinese and monospace fallback families. No assets, dependencies or external font downloads were introduced. README explains browser-side rendering, CJK installation requirements, the remaining need to test actual Linux clients, and migration 0007. It also documents the mixed preview's separate real/mock stores: deleting metadata in the real backend does not synchronize the independent mock file store. Real file storage and production retention are later work.

Health check: [report](../../ui-healthcheck/report.md), [recorded observations](../../ui-healthcheck/observations.json), and standalone reproducible Playwright probes/config. Eight findings rank fullscreen focus, draft protection, compact layout, upload feedback, recovery/search and save visibility. Recommended existing skills: apple-design, ui-ux-pro-max, ui-styling and design-system. Audit probes assert observed current behavior, not acceptance criteria; they are separate from the product suites. Screenshots for compact/fullscreen were visually inspected.

Validation:

- Focused API workbench/migration tests: 39/39 passed before adding the concurrency case; focused `test/workbenches.test.ts` then passed 28/28 including concurrency. Mock HTTP/domain suite: 43/43 passed.
- Focused `tests/e2e/workbench-removal.spec.ts`: mock 5/5 and real 5/5 passed. Covers exact-name confirmation/cancellation, successful removal/navigation, viewer rejection, active-run error recovery, empty-home creation and CSS font fallback/no external-font-request checks. API tests also cover editor denial, retained records, queued/running protection and admission/deletion races.
- Audit probes: final run 5/5 reproduced the observations, including returning to the original chat to confirm its draft was lost.
- `npm run generate`, `npm run typecheck`, `npm run lint`: passed.
- `npm test` (full run once): API 118 passed / 1 failed / 1 live-provider skip; mock 43 passed; web 2 passed; runtime 37 passed. The already documented bundle whole-run-row comparison raced queued→running worker updates. Targeted `npm run test -w @arp/api -- test/bundles.test.ts` passed 8/8. All 201 distinct unit tests pass after that rerun; no full unit suite was repeated.
- `git diff --check` and `DO_NOT_TRACK=1 trail check`: no conflicts (historical advisory matches only).
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e` (full run once): 81/81 passed.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket45 E2E_REDIS_URL=redis://127.0.0.1:56379/13 npm run test:e2e:real` (full run once): 29/29 passed. Isolated services only; preview database and processes were untouched.
