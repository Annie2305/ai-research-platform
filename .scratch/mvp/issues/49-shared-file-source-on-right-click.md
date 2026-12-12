# 49: Show a shared file's source in the Explorer context menu

**What to build:** A user who sees a file or folder shared into their workbench can find out where it comes from. Right-clicking a shared item in the Explorer shows its source: the owner workbench's name, who shared it, and when (Product Owner, 2026-12-03). The tree itself doesn't show the source; it keeps only the "shared" marker.

**Blocked by:** 25 Read-only grants, revocation, lineage redaction

**Status:** done

- [x] The API lets a grantee read, for each grant that reaches them, the owner workbench's name, the granting user's display name and the grant date, and nothing else about that workbench (contract bump; still 404 on the workbench itself)
- [x] Right-clicking a shared file or folder (also through a keyboard-accessible menu) shows "Shared from <workbench>", by whom and when; items inside a shared folder show the folder's grant
- [x] After revocation the source is no longer returned, and the item disappears as it does today
- [x] The mock API serves the same data, and E2E covers the menu on both backends

## Comments

**2026-12-03 (Product Owner):** decided the open question from ticket 25: show the source on right-click rather than in the tree, so users can still find out where a shared item comes from. The agent keeps `shared_from: "redacted"` (agent-tools.md); only the UI shows the source.

**2026-12-06 (orchestrator): done after three review rounds plus one test-race fix.** Worker (Claude) implemented; a separate testing agent ran every suite; Codex `gpt-6.2-astra` reviewed read-only each round.

**What was built:** no new route. `listGrants` (contract 0.4.17) gives each grant a `source` (`workbench_name`, `granted_by_name`; date = `created_at`), filled only for a grant that reaches the caller now on a live resource. Filter `reaching_workbench_id` counts only grants to that workbench or the caller; filter `covering` (file or folder ID, requires `reaching_workbench_id`) resolves the item's current ancestry on the server and returns every grant covering it now, uncapped. The grantee still gets 404 on the owner workbench. The Explorer's item menu (right-click, touch long-press, Shift+F10 / context-menu key, toolbar Actions) starts with "Shared from <workbench>" and "by <name>, <date>", looked up per open for that item; "No longer shared with this workbench" otherwise; the source item keeps its identity from loading to loaded. The mock serves the same routes with the same validation.

**Evidence (2026-12-06, testing agent, scratch copy `wt-test`):** typecheck and lint pass; `npm test` (SANDBOX_TESTS_REQUIRED=1): api 612 / 2 skipped (live model), mock-api 74/74, sandbox-manager 65/65, web 63/63, agent-runtime 38/38; API suite on S3 612 / 2 skipped (S3 use proven by polling the bucket: 4 → 59 objects); AC-14 11/11 (round-2 code). After the focus fix: mock E2E 162/162, real E2E 89/89, `shared-source.spec.ts --repeat-each=5` real 5/5 (worker: 10/10 on both backends). `trail check`: 7 word-match false positives, none on this ticket's lines.

**Review rounds:** round 1: source after deletion, overlapping grants, moved child, 1,000-row cap, mock parity → per-item `covering` lookup. Round 2: stale source on quick reopen, touch long-press target, `covering` cap and fixture, authorize named workbenches before an invalid `covering`, mock validation and revoke parity. Round 3: Codex confirmed all fixed, no disclosure path. Then one intermittent real-E2E failure (`shared-source.spec.ts:52` focus): a test race with Radix's delayed initial focus; the test now waits for it, and the item no longer remounts.

**Decisions (orchestrator):** one menu line per covering grant, oldest first; no new route (grant list filters instead).

**Known limits:** no source menu on Explorer search results (shared scope); the contract text for `listGrants` still says "at most 1,000" without the `covering` exception; the quick-reopen E2E doesn't force the closing menu to stay mounted, so it may not exercise that race every run; the worker's remount check showed the new focus test can't detect a remount on its own (the stable identity is defensive).
