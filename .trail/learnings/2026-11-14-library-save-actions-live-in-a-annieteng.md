---
title: "Library save actions live in a footer below the scroll area, and Discard stays clickable even with no changes"
author: Annieteng
date: 2026-11-14
branch: feat/phase-3-storage
cost: { minutes: 12, tokens: 116014 }
id: l-b05d78ae
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/handoff.md"
  - ".scratch/ui-healthcheck/issues/08-library-save-footer.md"
  - ".scratch/ui-healthcheck/tickets.md"
  - apps/web/components/workbench/library-dialog.tsx
  - docs/conventions.md
  - tests/e2e/library-footer.spec.ts
  - tests/e2e/library-ui-real.spec.ts
---

## Decided
- Draft state, save status/errors and Save/Discard/Reload sit in a footer that is a flex sibling below the dialog's scroll area, not a sticky or overlaid bar. That way it can never hide content or the focused control, at 390 px or at 200% zoom.
- Only one status message lives in the dialog (in the footer), because existing tests expect exactly one status element.

## Tried and ruled out
- Disabling "Discard draft and reload" when there is nothing to discard: the real-backend Library test clicks it on a clean draft as a refresh, to pick up a bundle update published elsewhere. It stays enabled except while busy.

## Watch out
- In mock E2E, saving a configuration that enables fixture-only Library items fails with config_invalid, because the mock checks the item IDs. A test that needs a successful save of fixture items must fulfill the PUT itself.
- Below 900 px the Library action is under "More actions", so a Library test fixture that clicks the header button fails at compact sizes.

In the code:
- apps/web/components/workbench/library-dialog.tsx: LibraryFooter, saveState, #library-save-state (aria-describedby target)
- tests/e2e/library-footer.spec.ts; tests/e2e/library-ui-real.spec.ts uses Discard as a refresh
- docs/conventions.md row "Save footers"
