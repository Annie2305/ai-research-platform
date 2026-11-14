---
title: "Unsaved drafts stay in memory per workbench and item, and every way of closing keeps them"
author: Annieteng
date: 2026-11-14
branch: feat/phase-3-storage
cost: { minutes: 13, tokens: 140515 }
id: l-4a2a3eff
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/handoff.md"
  - ".scratch/ui-healthcheck/issues/03-settings-library-draft-protection.md"
  - ".scratch/ui-healthcheck/probes/workspace.spec.ts"
  - ".scratch/ui-healthcheck/report.md"
  - ".scratch/ui-healthcheck/tickets.md"
  - apps/web/components/workbench/library-author.tsx
  - apps/web/components/workbench/library-dialog.tsx
  - apps/web/components/workbench/settings-dialog.tsx
  - apps/web/lib/drafts.ts
  - docs/conventions.md
---

## Decided
- Unsaved Settings/Library drafts are kept in a module-level in-memory map, never browser storage; a page reload clears them by design until a storage/privacy decision allows reload persistence.
- Every dismissal keeps the draft, including the author form's former Cancel (now "Close form"). Only a successful save/publish or an explicit Discard clears it. The ticket required Cancel to follow the same policy as Escape/outside click.
- A restored draft keeps the configuration version it was loaded with, so saving a stale draft returns a version conflict instead of silently rebasing onto someone else's save.

## Tried and ruled out
- Testing cross-workbench draft isolation with the shared E2E helper that opens a workbench: it navigates to "/" (a full reload), which wipes in-memory drafts, so the "draft comes back" assertion fails for the wrong reason.

## Watch out
- Draft keys must start with the workbench ID; author drafts also include item ID (or "new") and kind, otherwise one item's draft appears in another's form.
- Library status text must not add extra role="status" elements: existing tests assert a single status in the dialog.

In the code:
- apps/web/lib/drafts.ts (draftKey/readDraft/writeDraft/clearDraft)
- apps/web/components/workbench/settings-dialog.tsx, library-dialog.tsx, library-author.tsx (authorDraftKey)
- tests/e2e/drafts.spec.ts switchWorkbench (switches via the switcher menu, no reload) vs tests/e2e/helpers.ts openWorkbench (page.goto("/"))
- docs/conventions.md row "Unsaved drafts"
