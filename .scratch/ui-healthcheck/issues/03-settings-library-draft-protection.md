# HC-03: Protect unsaved Settings and Library drafts

Status: ready-for-agent
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Typing a Settings instruction, pressing Escape and reopening loses the text without confirmation. Library snapshot drafts and item-author forms also reset on close (source-confirmed). Start at `apps/web/components/workbench/settings-dialog.tsx` and `library-dialog.tsx`.

## Acceptance criteria

- [ ] Retain unsaved Settings and Library drafts in memory when a dialog closes and reopens within the current workbench.
- [ ] Cover Library snapshot changes and skill/prompt/preset author forms, including create, version and fork flows; retain form values and validation feedback.
- [ ] Close button, Escape, outside click and Cancel all follow the same draft-preservation policy; provide an explicit discard/reset action when a draft exists.
- [ ] Drafts are scoped to the workbench and edited item; reopening a different item or workbench must not apply an unrelated draft.
- [ ] Saving remains explicit. Preserve If-Match conflict handling, permissions and the distinction between saved configuration and draft changes; failed saves retain edits.
- [ ] Do not write research/configuration text into preference-only browser storage or introduce reload persistence.
- [ ] Add browser coverage for every dismissal path, snapshot and author drafts, successful save, discard, workbench isolation and conflict recovery.

## Scope and dependencies

Coordinate with HC-08’s draft-status footer. Keep existing configuration contracts and Settings/Library responsibility split. A later storage/privacy decision is needed for persistence across reloads.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.
