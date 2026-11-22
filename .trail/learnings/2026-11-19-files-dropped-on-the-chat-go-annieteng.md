---
title: "Files dropped on the chat go to a fixed uploads folder, and a name clash asks the user every time"
author: Annieteng
date: 2026-11-19
branch: feat/phase-4-simulation
cost: { minutes: 1, tokens: 10333 }
id: l-71f5a356
scope: repo
status: active
src: agent
touches:
  - docs/api/platform-api.openapi.yaml
---

## Decided
- Product Owner, 2026-11-20. Chat drops upload to a fixed /uploads folder in each workbench, created when first needed, whatever folder the Explorer has selected.
- On a same-name clash the user is asked every time: upload as a new version of the existing file (by file ID, If-Match on the version shown), keep both as "name (2).ext", or cancel. Escape means decide later, not cancel.
- The upload API has a create-only option (expected_version=0, 409 version_conflict if the file exists), contract 0.4.12. Chat uploads always try create-only first, so the dialog appears only on a real clash and two simultaneous drops can't overwrite each other.

## Tried and ruled out
- The folder selected in the Explorer: users may not notice which folder is selected, and the compact layout can hide the Explorer.
- Asking for a folder on every drop: an extra step every time.
- Renaming automatically, or always adding a new version, on a clash: the Product Owner wants the user to choose.
- Checking for the name in the browser before uploading: races with another user or the agent creating the same name.

## Watch out
- Every chat upload must use create-only first; "Keep both" retries create-only with the next free number on 409.

In the code:
- apps/web/lib/chat-attachments.ts, apps/web/components/chat/composer-attachments.tsx
- docs/api/platform-api.openapi.yaml (uploadFile expected_version minimum 0)
