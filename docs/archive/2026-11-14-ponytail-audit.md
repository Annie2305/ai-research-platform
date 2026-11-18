# Repo audit, 2026-11-14 (ponytail-audit)

| | |
|---|---|
| **Date** | 2026-11-14 |
| **Commit** | `c6ee9ab` (branch `Annie2305/claude`) |
| **Scope** | Whole repo: `apps/mock-api`, `apps/web`, tests |
| **Checks run** | `npm run typecheck`: exit 0. `npm test`: 41 / 41 passed. Findings 3, 4 and 7 were reproduced with a scratch script. The BOM loss (finding 2) was reproduced in Node. |
| **Status** | **Closed and archived (2026-11-16).** All 13 findings are fixed: #1, #2, #3, #5 by ticket 42; #4, #8, #13 by ticket 14; #7, #9–#12 by ticket 15; #6 by ticket 17. The next audit is [2026-11-16](../audits/2026-11-16-ponytail-audit.md). See [Routing](#routing). |

**What this repo does:** A multi-workbench AI research platform in Phase 1. A Next.js UI with three columns (File Explorer, Result Viewer, AI Chat) runs against an in-memory mock API with synthetic data.

**Load assumed:** The mock is used by one developer running a demo or the E2E tests on a local machine. The web code stays until production, so it was judged against researchers opening real files: research papers as PDFs with dozens of pages, and CSV files exported from Excel with Chinese text.

## Must fix

### 1. Switching workbench silently discards unsaved edits
`apps/web/components/viewer/result-viewer.tsx:24-27`, `apps/web/app/w/[workbenchId]/page.tsx:82`

- **What this is:** Viewer tabs belong to the workbench. Switching workbench clears every tab.
- **Problem:** Tabs already track `dirty`, and closing a tab asks first. But the Workbench Switcher calls `router.push` without checking. `beforeunload` doesn't fire on client-side navigation.
- **Fix:** In `onSwitch` and `onCreate`, if `viewerTabs.tabs.some((t) => t.dirty)`, confirm first. Reuse the existing "Discard unsaved changes?" dialog.
- **If we skip it:** One wrong click loses all of the user's edits to a CSV or Markdown file.

### 2. Editing an Excel-exported CSV breaks it in Excel
`apps/web/lib/api.ts:79`

- **What this is:** Text files are decoded with `new TextDecoder()` and encoded back to UTF-8 on save.
- **Problem:** By default, `TextDecoder` strips the UTF-8 BOM, the 3 hidden bytes Excel uses to detect UTF-8. A 14-byte file came back as 11 bytes. After that, Excel shows the Chinese text as garbage. Files that aren't UTF-8 (Big5, for example) are silently changed to U+FFFD on save.
- **Fix:** `new TextDecoder("utf-8", { ignoreBOM: true, fatal: true })`. The BOM survives the round trip, and a file that isn't UTF-8 throws, so it falls back to download-only instead of being edited.
- **If we skip it:** One cell edit corrupts the whole file. The old version is still there, but users won't know why the file broke.

### 3. One malformed `%` in a URL crashes the mock API
`apps/mock-api/src/http.ts:30`

- **What this is:** The router calls `decodeURIComponent` on path parameters.
- **Problem:** `GET /api/v1/files/%E0` throws a `URIError` outside the `try` block. The promise rejection is never handled, so Node exits. Reproduced.
- **Fix:** Move `router.match(...)` inside the `try` in `wrap`, or catch the error in `match` and return `undefined` (404).
- **If we skip it:** A single bad request stops the demo or the E2E run.

### 4. Cancelling after the tool call finishes leaves a tool call with no result
`apps/mock-api/src/chat.ts:180-195`, `279-301`

- **What this is:** The scripted agent writes the assistant message, the tool call and the tool result only at the very end of the run.
- **Problem:** If the run is cancelled after `tool_call_finished` but while the final text is still streaming, the repaired entry contains a `toolCall` with no `tool_result`. The intro text ("I'll check what's in this workbench first.") is lost too. Reproduced. The UI then shows that tool card spinning on "Running" forever.
- **Fix:** Write the assistant message and the tool result at the `tool_call_finished` step, one turn at a time, the way a real agent persists. Cancel then only has to repair the trailing text, and the final step gets shorter.
- **If we skip it:** The UI is built against the mock and never sees the "tool call with no result" shape.

### 5. Async work in the chat panel can show another chat's transcript
`apps/web/components/chat/chat-panel.tsx:64-77`, `163-180`

- **What this is:** After `cursor_expired`, `resync` polls the run until it ends, then reloads the transcript.
- **Problem:** Switching to another chat doesn't stop the loop. When it finishes, it calls the old session's `refresh` and writes the old transcript into the panel that now shows another chat. `submit` has the same race: switch chats while a send is in flight, and the old run's stream attaches to the new chat.
- **Fix:** Keep a `currentSession` ref. After each `await` in `resync` and `submit`, stop if `sessionId` has changed.
- **If we skip it:** Rare, but the user sees messages that don't belong to the chat they're looking at.

## Should fix

### 6. The PDF preview renders every page up front
`apps/web/components/viewer/preview-body.tsx:126-140`

- **What this is:** Each page is drawn into a canvas at 1.5× scale times `devicePixelRatio`.
- **Problem:** On a Retina screen one page uses about 17 MB, so a 30-page paper uses about 500 MB. The 50 MB preview limit allows PDFs with hundreds of pages, which would need several GB and crash the tab.
- **Fix:** Render the first 10 pages with a "Show more" button, or render pages as they scroll into view with `IntersectionObserver`.
- **If we skip it:** Opening a long report freezes the browser.

### 7. A failed upload or copy leaves empty folders behind
`apps/mock-api/src/store.ts:246-255`, `314-322`

- **What this is:** `resolveFilePath` creates any missing folders along the path before checking for version or name conflicts.
- **Problem:** Writing `/ghost/deep/x.txt` with `expected_version: 3` returned 409, and a `ghost` folder appeared at the root anyway. Reproduced.
- **Fix:** Run every check without creating anything, and call `ensureFolderPath` only after all of them pass.
- **If we skip it:** Unexplained empty folders show up in the explorer. A real backend written the same way has the same bug.

### 8. A JSON body of `null` or an array returns 500
`apps/mock-api/src/http.ts:46-55`

- **What this is:** `readJson` only checks that the body parses as JSON.
- **Problem:** With a `null` body, reading `body.name` throws a TypeError. The response is 500 `internal` instead of 422 `validation_failed`.
- **Fix:** After parsing, if the result isn't a plain object, `throw new ValidationFailed("body must be a JSON object")`.
- **If we skip it:** The error codes break the contract, and the UI shows "Internal error".

### 9. CSV parsing and serializing have no tests
`apps/web/lib/csv.ts`

- **What this is:** Every CSV save parses the file and rewrites all of it.
- **Problem:** If quotes, doubled quotes, newlines inside quotes, CRLF, the trailing newline or the BOM go wrong, the whole file is silently rewritten. The E2E tests only use simple data.
- **Fix:** Add `apps/web/lib/csv.test.ts` (vitest is already in the lockfile). Check that each of those cases comes back byte for byte.
- **If we skip it:** We only learn about CSV corruption when a user reports it.

### 10. The file tree JSX is written out twice
`apps/web/components/explorer/file-explorer.tsx:597-617` and `646-666`

- **What this is:** The "with shared section" and "without shared section" layouts each contain an identical copy of the tree.
- **Problem:** A change to one copy (empty-state text, drop handling) is easy to miss in the other.
- **Fix:** Pull it out into one `const ownTree = (...)` and use it in both places.
- **If we skip it:** The two layouts drift apart.

### 11. Duplicated small helpers
`file-panel.tsx:51` vs `viewer-formats.ts:29`; `file-panel.tsx:430-441` vs `file-explorer.tsx:891-904`

- **What this is:** `TEXT_FORMATS` is the same set as `EDITABLE_FORMATS`. `copyName` and `errorText` each exist twice, with only the name suffix and the message text differing.
- **Problem:** A rule change lands in only one copy. For example, a new editable format that never gets read as text.
- **Fix:** Delete `TEXT_FORMATS` and use `EDITABLE_FORMATS`. Move `copyName(name, taken, suffix)` and `errorText` into `lib/`.
- **If we skip it:** The copies quietly diverge.

## Nice to have

### 12. Every keystroke in a CSV cell copies every row
`apps/web/components/viewer/csv-grid.tsx:30-36`

- **What this is:** `setCell` runs `rows.map((r) => [...r])`.
- **Problem:** A 5 MB CSV has about 100,000 rows. Each keystroke copies 100,000 arrays, so typing lags.
- **Fix:** Copy only the edited row: `rows.map((r, i) => (i === rowIndex + 1 ? edited : r))`.
- **If we skip it:** Typing lags when editing large files.

### 13. Reconnecting without a cursor after expiry skips one event
`apps/mock-api/src/chat.ts:230-232`

- **What this is:** The rule is "cursors below `expiredBefore` are expired", so cursor `expiredBefore` itself is still valid.
- **Problem:** The code uses `from = expiredBefore`, which skips the event at cursor `expiredBefore`.
- **Fix:** `from = run.expiredBefore - 1`.
- **If we skip it:** Today the skipped event is an invisible `tool_call_finished`, so the impact is small. But the resume rule is coded wrong.

## Summary

- **Verdict:** Overall quality is good, and the ADR-017 security boundaries are careful. Fix 1 and 2 first (user data lost or corrupted), then 3 and 4.
- **Lean:** about −40 lines possible, −0 dependencies. 3 smaller items were left out (for example, expired preview tokens in the mock are never removed).
- **Not checked:** `components/ui/*` (generated by shadcn), the generated types in `packages/shared-types`, `seed.ts`, `chat-threads.tsx`, the dialogs and the workbench switcher (skimmed only), and the docs. The E2E suite and `next build` weren't run.

## Routing

Updated on 2026-11-14. Keep ticket 42 limited to data loss and crashes; route the remaining work to tickets that will touch the same code.

| Findings | Ticket | Scope |
|---|---|---|
| #1, #2, #3, #5 | [42 Phase 1 hardening](../../.scratch/mvp/issues/42-phase-1-hardening.md) | Dirty workbench navigation, UTF-8/BOM preservation, malformed URL 404 and chat session races. |
| #6 | [17 content-origin-real](../../.scratch/mvp/issues/17-content-origin-real.md) | Incremental PDF rendering. |
| #7, #9, #10, #11, #12 | [15 unified-file-storage-tracer](../../.scratch/mvp/issues/15-unified-file-storage-tracer.md) | Atomic failed-write acceptance criterion, CSV tests, explorer/helper duplication and CSV row copying. |
| #4, #8, #13 | [14 phase-2-exit](../../.scratch/mvp/issues/14-phase-2-exit.md) | Verify real-backend cancellation repair, malformed input errors and cursor-expiry reconnect. |

Tickets link to this report rather than copying the findings. Tickets 09 to 13 are already finished; #4, #8 and #13 check the real backend instead of changing the mock.

**Re-checked on `76fa9fe`:** findings 2, 3, 5, 6, 7 and 9 were still present. Find code by name because audit line numbers may have drifted.

**Numbering:** the previously planned chat file mentions and desktop attachments ticket was renumbered to 43 to reserve 42 for this hardening work; its scope and prerequisites are unchanged.
