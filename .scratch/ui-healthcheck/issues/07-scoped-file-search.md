# HC-07: Add scoped filename/path search and file-type filters

Status: ready-for-agent
Severity: Medium
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

The Explorer provides a tree but no scoped search or filters. Start at `apps/web/components/explorer/file-explorer.tsx`; the audit probe checks the absence of a search field.

## Acceptance criteria

- [ ] Add an accessible filename/path search field and file-type filters with clear/reset controls.
- [ ] Clearly show the active scope: this workbench’s files or resources shared with it. Results must never imply a global search.
- [ ] Search all authorized files within the stated scope, including collapsed/unloaded folders; do not filter only currently rendered tree nodes and call that a complete search.
- [ ] Distinguish duplicate filenames by path and identify read-only shared resources. Open results through the existing viewer flow and permissions.
- [ ] Provide loading, empty, no-match and error states; keyboard users can reach/open results and return to ordinary browsing without losing context.
- [ ] Use existing listing/search capabilities where adequate; if a contract extension is needed, update OpenAPI/generated types and provide authorized mock/real behavior with the file backend.
- [ ] Add regressions for collapsed-folder matches, path and type filters, clearing, scope separation, permission boundaries and opening results.

## Scope and dependencies

Coordinate with [MVP 15](../../mvp/issues/15-unified-file-storage-tracer.md), which includes agent `search_files`, and [MVP 43](../../mvp/issues/43-chat-file-mentions-and-drop.md), which includes an authorized file picker. These are related capabilities, not replacements for scoped Explorer search. Recent files and full-content/global search are outside this ticket.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.
