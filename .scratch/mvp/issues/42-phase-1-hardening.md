# 42: Phase 1 hardening

**What to build:** Fix only the four audit findings that lose data or crash: workbench navigation, text encoding, malformed URL parameters and chat async races. See the [audit](../../../docs/audits/2026-11-14-ponytail-audit.md).

**Blocked by:** None

**Status:** ready-for-agent

- [ ] Ask before switching or creating a workbench when any viewer tab is dirty; cancelling preserves edits (see [audit #1](../../../docs/audits/2026-11-14-ponytail-audit.md#1-switching-workbench-silently-discards-unsaved-edits)).
- [ ] Preserve the UTF-8 BOM through CSV parse/save without displaying it in the header; invalid UTF-8 is download-only (see [audit #2](../../../docs/audits/2026-11-14-ponytail-audit.md#2-editing-an-excel-exported-csv-breaks-it-in-excel)).
- [ ] Malformed URL parameter encoding returns 404 not_found and leaves the mock server running (see [audit #3](../../../docs/audits/2026-11-14-ponytail-audit.md#3-one-malformed--in-a-url-crashes-the-mock-api)).
- [ ] Chat async work and resync polling stop on session change or unmount (see [audit #5](../../../docs/audits/2026-11-14-ponytail-audit.md#5-async-work-in-the-chat-panel-can-show-another-chats-transcript)).
- [ ] Add regression coverage per fix; pass typecheck, lint, unit/HTTP tests and both applicable E2E suites; record evidence and update the handoff.
