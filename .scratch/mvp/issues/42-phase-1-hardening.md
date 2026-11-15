# 42: Phase 1 hardening

**What to build:** Fix only the four audit findings that lose data or crash: workbench navigation, text encoding, malformed URL parameters and chat async races. See the [audit](../../../docs/archive/2026-11-14-ponytail-audit.md).

**Blocked by:** None

**Status:** done

- [x] Ask before switching or creating a workbench when any viewer tab is dirty; cancelling preserves edits (see [audit #1](../../../docs/archive/2026-11-14-ponytail-audit.md#1-switching-workbench-silently-discards-unsaved-edits)).
- [x] Preserve the UTF-8 BOM through CSV parse/save without displaying it in the header; invalid UTF-8 is download-only (see [audit #2](../../../docs/archive/2026-11-14-ponytail-audit.md#2-editing-an-excel-exported-csv-breaks-it-in-excel)).
- [x] Malformed URL parameter encoding returns 404 not_found and leaves the mock server running (see [audit #3](../../../docs/archive/2026-11-14-ponytail-audit.md#3-one-malformed--in-a-url-crashes-the-mock-api)).
- [x] Chat async work and resync polling stop on session change or unmount (see [audit #5](../../../docs/archive/2026-11-14-ponytail-audit.md#5-async-work-in-the-chat-panel-can-show-another-chats-transcript)).
- [x] Add regression coverage per fix; pass typecheck, lint, unit/HTTP tests and both applicable E2E suites; record evidence and update the handoff.

## Comments

2026-11-14: Implemented only audit #1, #2, #3 and #5. Both workbench switch and creation reuse the discard-dialog style and preserve dirty tabs when cancelled (including inactive tabs). Strict UTF-8 decoding preserves BOM bytes; CSV keeps the marker outside the header and restores it on save. Invalid UTF-8 is download-only for latest and historical versions. Malformed route parameters return the existing 404 envelope. Chat requests, stream callbacks and resync polling ignore stale session openings, including unmount and switching away and back.

Validation:

- `npm run typecheck`: exit 0.
- `npm run lint`: exit 0.
- `npm test`: API 81 passed / 1 optional live-provider test skipped; mock API 42 passed; web 2 passed; agent-runtime 34 passed (159 passed total).
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e`: 68/68 passed.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket42 E2E_REDIS_URL=redis://127.0.0.1:56379/8 npm run test:e2e:real -- tests/e2e/shell.spec.ts tests/e2e/chat-real.spec.ts tests/e2e/settings.spec.ts tests/e2e/chat-races.spec.ts`: 21/21 passed (the default 19 real-backend tests plus both new race regressions). Dedicated database and Redis db isolate the preview.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e -- tests/e2e/chat-races.spec.ts tests/e2e/workbench-dirty.spec.ts`: 3/3 passed after strengthening response completion waits. Negative control with pre-fix page/chat sources: all 3 fail for the intended reasons (lost draft, continued polling, missing discard dialog); fixed sources restored byte for byte.
- CSV/encoding regression check: both new unit tests fail with the original decoder/CSV implementation and pass with the fix.
- `git diff --check` and `DO_NOT_TRACK=1 trail check --base HEAD`: no conflicts.

Web Vitest is pinned to 5.1.0, matching the mock API and `.npmrc` save-exact. Remaining audit findings are routed to tickets 14, 15 and 17. Existing chat attachment planning moved to ticket 43 to reserve number 42; no attachment implementation was found in this checkout. Excluded owner files remain untouched and uncommitted.
