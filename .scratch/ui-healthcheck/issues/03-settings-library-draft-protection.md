# HC-03: Protect unsaved Settings and Library drafts

Status: done
Severity: High
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

Typing a Settings instruction, pressing Escape and reopening loses the text without confirmation. Library snapshot drafts and item-author forms also reset on close (source-confirmed). Start at `apps/web/components/workbench/settings-dialog.tsx` and `library-dialog.tsx`.

## Acceptance criteria

- [x] Retain unsaved Settings and Library drafts in memory when a dialog closes and reopens within the current workbench.
- [x] Cover Library snapshot changes and skill/prompt/preset author forms, including create, version and fork flows; retain form values and validation feedback.
- [x] Close button, Escape, outside click and Cancel all follow the same draft-preservation policy; provide an explicit discard/reset action when a draft exists.
- [x] Drafts are scoped to the workbench and edited item; reopening a different item or workbench must not apply an unrelated draft.
- [x] Saving remains explicit. Preserve If-Match conflict handling, permissions and the distinction between saved configuration and draft changes; failed saves retain edits.
- [x] Do not write research/configuration text into preference-only browser storage or introduce reload persistence.
- [x] Add browser coverage for every dismissal path, snapshot and author drafts, successful save, discard, workbench isolation and conflict recovery.

## Scope and dependencies

Coordinate with HC-08’s draft-status footer. Keep existing configuration contracts and Settings/Library responsibility split. A later storage/privacy decision is needed for persistence across reloads.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-11-14 — Implemented (Claude, solo session on `feat/phase-3-storage`).

**Change.** `apps/web/lib/drafts.ts` is a module-level in-memory map (no browser storage, cleared by reload). Keys start with the workbench ID: `<wb>:settings`, `<wb>:library`, `<wb>:library:open-author`, and `<wb>:library:author:<item_id|new>:<kind>` per author form.
- Settings (`settings-dialog.tsx`): an edited snapshot is stored with its loaded version, history, models, error, field problems and conflict flag. Reopening restores it instead of reloading. A `· Unsaved draft` marker and **Discard draft and reload** appear while it differs from the saved baseline. A save sends the draft's original version as If-Match. Success clears the draft; failure keeps the edits and the feedback. **Reload settings** after a conflict discards the draft explicitly.
- Library (`library-dialog.tsx`): the snapshot draft, `dirty`, a pending bundle review, the loaded catalogue/config, errors, problems and conflict are kept while dirty or under review. The open author form is remembered too. **Discard draft and reload** and **Reload Library** clear the draft before loading. Loading no longer closes the author form.
- Author form (`library-author.tsx`): the typed values (including JSON text that doesn't parse yet) and the last publish error are kept per item/kind. Create, New version and Fork all restore their own item's draft only. **Cancel authoring** became **Close form**, which keeps the draft like the other dismissals. It is joined by **Discard draft**, which resets to the item's values. A successful publish clears the draft.
- Permissions, contracts and the Settings/Library split are unchanged. Settings still disables **Manage in Library** while a Settings draft exists.
- HC-08: the footer should reuse the same `dirty`/`· Unsaved draft` state and the **Discard draft and reload** action. Placement and save feedback are left to it.
- Convention added to `docs/conventions.md` (Unsaved drafts). The healthcheck probe `configuration draft dismissal` now asserts the draft is retained, and `report.md` notes this.

**Browser coverage.** `tests/e2e/drafts.spec.ts` (8 tests):
- Close button, Escape and outside click for the Settings draft, the Library snapshot draft and the author draft. The author draft's Close form is also covered.
- Discard in Settings, Library and the author form.
- Successful save in Settings and Library, and successful publish.
- Failed saves that keep edits and validation feedback across reopen: a Settings 422 and an author JSON error and 422.
- A pending bundle review that survives dismissal.
- Item scoping across create skill/prompt, new version and fork.
- Workbench isolation for Settings and Library, switching in place. A reload clears drafts, and no draft text appears in local/session storage.
- Conflict recovery: Settings against a real mock If-Match conflict after an out-of-band save, and a Library 409. In both, the draft and the conflict survive reopen until Reload.

`tests/e2e/library.spec.ts` now expects the reopened Settings draft and discards it before opening Library.

**Evidence.**
- Focused: `drafts.spec.ts` 8/8; `library.spec.ts` and `settings.spec.ts` 11/11; healthcheck probes 5/5 (`NEXT_DIST_DIR=.next-e2e npx playwright test -c .scratch/ui-healthcheck/playwright.config.ts`).
- `npm run typecheck`, `npm run lint`: pass.
- `npm test`: 212 passed, 1 skipped (live provider).
- `NEXT_DIST_DIR=.next-e2e npx playwright test`: 90/90.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_hc03 E2E_REDIS_URL=redis://127.0.0.1:56379/12 npm run test:e2e:real`: 29/29, run on isolated services. The preview was untouched.

**Limits.**
- Drafts are per browser tab and lost on reload by design. Reload persistence still needs the storage/privacy decision.
- Library drafts keep the catalogue as loaded, so a stale draft surfaces as a version conflict on save rather than refreshing silently.
- Closed author drafts are reachable by repeating the same action (the notice says so). There is no list of pending item drafts.
