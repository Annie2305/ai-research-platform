# HC-05: Announce upload activity and per-file outcomes

Status: done
Severity: Medium
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

During a delayed upload the disabled button still reads “Upload file”; no upload status or progress indicator appears. Start at `apps/web/components/explorer/file-explorer.tsx` and the slow-upload audit probe.

## Acceptance criteria

- [x] Show and announce upload activity, including current file position/count and the destination folder/workbench.
- [x] Provide an indeterminate progress indicator while transport does not expose measured progress; show percentages only from actual transport progress.
- [x] Keep the UI responsive and prevent duplicate submissions while uploads are pending.
- [x] Report per-file success/failure and preserve existing partial-success handling; successfully uploaded files appear without a page reload.
- [x] Leave actionable errors visible after completion and support retrying failed files without silently duplicating successful uploads.
- [x] Keep status understandable with reduced motion and accessible to screen readers without announcing every animation frame.
- [x] Add delayed-upload, multiple-file, partial-failure and retry browser coverage; update the audit probe to assert the improved behavior.

## Scope and dependencies

Coordinate feedback wording and upload state with [MVP 43](../../mvp/issues/43-chat-file-mentions-and-drop.md), which adds composer uploads. This ticket covers the Explorer upload path; do not implement chat attachments here.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-11-19: implementation and evidence. Orchestrated: a Claude worker implemented it, a testing agent ran the suites, Codex `gpt-6.2-astra` reviewed it twice (read-only), and the orchestrator reviewed it and committed.

- **Shared wording and outcomes** live in `apps/web/lib/uploads.ts` (for MVP 43's composer too). It has a per-status failure message and a retryable flag:
  - 413, 415 and 422 (with the server's reason) can't be retried.
  - 409 says a folder already has that name.
  - 403 is a permission message.
  - 404 says "unavailable: deleted or no longer accessible", because the API also answers 404 for non-members.
  - 401 is signed out.
  - 503 `staging_capacity_exceeded` says storage is busy.
  - Other 5xx responses and lost connections can be retried.
  - Files over 50 MiB are refused before they're sent: since ticket 47 the server refuses a declared oversized body before reading it, so a browser sees a reset instead of the 413.
- **Explorer (`file-explorer.tsx`):**
  - **Batch:** uploads run as a batch with per-file state. The batch continues past failures, and the tree refreshes after each success.
  - **Status and progress:** the status reads "Uploading file N of M to <folder> in <workbench>: name…", or "Preparing…" while no file is in flight. The progress bar is indeterminate (`fetch` exposes no upload progress), and reduced motion makes it a still bar.
  - **Results:** the per-file result list stays until it is dismissed or retried.
  - **Retry:** Retry re-sends only the failed files, to the destination folder looked up by ID (so it follows a rename). If the folder is unavailable, the file fails instead of the folder being recreated.
  - **Focus:** Retry and Dismiss return focus to the Upload button.
  - **Locking:** Upload stays disabled from the batch's own state, so a concurrent move can't re-enable it.
  - **Stale responses:** a folder listing is applied only if it is the newest response for that folder in the current workbench. A workbench switch or unmount stops the batch.
  - **Announcements:** they go through an sr-only `role="status"` region ("Upload status") portalled to `document.body`, so they are still announced when the compact layout shows another pane. The visible line is not live, so nothing is announced twice.
- **Decision (orchestrator, review round 1):** the first version guessed whether a lost-response attempt had been saved by comparing `latest_version`. That could report another editor's upload as the user's, or still duplicate it, so it was removed. Until ticket 38 adds `Idempotency-Key` to uploads, Retry re-sends, and the lost-connection message warns that the file may already be saved and that a retry can add another version. That's visible, so not silent. Ticket 38 is next in the queue after 43 and HC-07.
- **Tests:**
  - `tests/e2e/upload-feedback.spec.ts`, 11 tests, also in the real-backend suite: delayed multi-file, partial failure, retry after a lost connection, retry after a folder rename, retry into a deleted folder, refusals that can't be retried, over the size limit, a late stale listing, focus after Retry and Dismiss, a move during an upload, and compact layout with reduced motion in both themes, still announced while Chat is showing.
  - `apps/web/lib/uploads.test.ts`, 10 tests.
  - The healthcheck probe "slow upload feedback…" now asserts the fix.
- **Known limits:**
  - A retry after a lost response can add a second version until ticket 38.
  - The sr-only status region can also be reached in a screen reader's browse mode.
  - Files not yet sent when the user switches workbench mid-batch are dropped without a message.
  - Older mock specs that edit seeded items (`file-explorer` drag tests, `demo`, the chat-draft probe) can't be repeated against one mock store (handoff › Gotchas).
- **Codex round 2:** round 2 confirmed the round-1 fixes. Fixed in round 2:
  - Retry never falls back to the captured path: if the folder can't be checked (any error other than 404/403), nothing is sent and the file stays retryable.
  - A failed parent listing no longer claims the folder moved.
  - A stale listing error can't remove a newer listing.
  - 500, 502 and 504 carry the "may already be saved" warning.

  Recorded as known limits, not fixed:
  - A destination renamed while a multi-file retry is in flight can send the later files to the old path.
  - After Retry follows a rename made by another editor, the selected folder's path in the Explorer stays stale until the tree reloads (the Explorer doesn't refresh from the event stream yet, PR-5.7).
  - A workbench switch mid-batch drops the files not yet sent without a message.
- **Verification (testing agent, final code):** typecheck and lint clean; `npm test` (api 238 + 2 opt-in skips, mock 45, web 21, agent-runtime 37); mock E2E 126/126; real E2E 59/59 (own database, Redis db 8); healthcheck probes 5/5; web production build OK; `upload-feedback.spec.ts --repeat-each 5` 60/60.

