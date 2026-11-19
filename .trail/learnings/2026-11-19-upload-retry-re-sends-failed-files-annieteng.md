---
title: "Upload retry re-sends failed files and warns it may add a version; it doesn't guess whether a lost attempt was saved"
author: Annieteng
date: 2026-11-19
branch: feat/phase-4-simulation
cost: { minutes: 34, tokens: 72007 }
id: l-0cdcc241
scope: repo
status: active
src: agent
touches:
  - ".scratch/mvp/handoff.md"
  - ".scratch/mvp/orchestrator.md"
  - ".scratch/ui-healthcheck/issues/05-upload-feedback.md"
  - ".scratch/ui-healthcheck/probes/workspace.spec.ts"
  - ".scratch/ui-healthcheck/report.md"
  - ".scratch/ui-healthcheck/tickets.md"
  - apps/web/app/globals.css
  - "apps/web/app/w/[workbenchId]/page.tsx"
  - apps/web/components/explorer/file-explorer.tsx
  - apps/web/lib/uploads.test.ts
---

## Decided
- Retry in the Explorer re-sends only the failed files, to the destination folder looked up by ID at retry time. After a lost connection or any 5xx other than 503, the message warns that the file may already be saved and that a retry can add another version. Exact de-duplication waits for Idempotency-Key on uploads (ticket 38).
- Files over 50 MiB are refused in the browser before sending. Since ticket 47 the API refuses a declared oversized body before reading it and closes the connection, so the browser reports a connection reset, not the 413.

## Tried and ruled out
- Guessing whether a lost attempt was saved by comparing the destination file's latest version before and after: another editor's upload, or a same-named file in the same batch, made it report "Already saved" when the user's bytes were never sent; and a failed check or a check that ran before the commit still duplicated.
- Falling back to the path captured at the first attempt when the folder lookup fails: it recreates a renamed or deleted folder.

## Watch out
- If the folder can't be checked (any error other than 404/403), send nothing and keep the file retryable.
- Apply a folder listing only if it is the newest request for that folder in the current workbench, on errors as well as successes.
- Upload announcements live in an sr-only status region portalled to document.body, so the compact layout's hidden panes don't silence them.

In the code:
- apps/web/lib/uploads.ts (uploadFailure, tooLarge, status wording; reused by MVP 43)
- apps/web/components/explorer/file-explorer.tsx (batch, currentPlace, refresh request numbers)
- tests/e2e/upload-feedback.spec.ts
