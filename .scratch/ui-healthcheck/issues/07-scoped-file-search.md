# HC-07: Add scoped filename/path search and file-type filters

Status: done
Severity: Medium
Source: [UI/UX healthcheck](../report.md), 2026-11-14.

## Problem and evidence

The Explorer provides a tree but no scoped search or filters. Start at `apps/web/components/explorer/file-explorer.tsx`; the audit probe checks the absence of a search field.

## Acceptance criteria

- [x] Add an accessible filename/path search field and file-type filters with clear/reset controls.
- [x] Clearly show the active scope: this workbench’s files or resources shared with it. Results must never imply a global search.
- [x] Search all authorized files within the stated scope, including collapsed/unloaded folders; do not filter only currently rendered tree nodes and call that a complete search.
- [x] Distinguish duplicate filenames by path and identify read-only shared resources. Open results through the existing viewer flow and permissions.
- [x] Provide loading, empty, no-match and error states; keyboard users can reach/open results and return to ordinary browsing without losing context.
- [x] Use existing listing/search capabilities where adequate; if a contract extension is needed, update OpenAPI/generated types and provide authorized mock/real behavior with the file backend.
- [x] Add regressions for collapsed-folder matches, path and type filters, clearing, scope separation, permission boundaries and opening results.

## Scope and dependencies

Coordinate with [MVP 15](../../mvp/issues/15-unified-file-storage-tracer.md), which includes agent `search_files`, and [MVP 43](../../mvp/issues/43-chat-file-mentions-and-drop.md), which includes an authorized file picker. These are related capabilities, not replacements for scoped Explorer search. Recent files and full-content/global search are outside this ticket.

## Comments

2026-11-14 — Filed from the healthcheck at the Product Owner’s request. Implementation has not started. Run focused regressions first, then the required suites per the MVP handoff; update related audit probes when behavior changes.

2026-11-20: implementation and evidence. Orchestrated: a Claude worker implemented it, a testing agent ran the suites, Codex `gpt-6.2-astra` reviewed it twice (read-only), and the orchestrator reviewed it and committed.

- **Built:**
  - The Explorer has a search field (a combobox over a results listbox), a scope choice (**This workbench** / **Shared with it**), a type filter (by extension), **Clear search** and **Reset filters**.
  - Searches always go to the server (`searchFiles`, with `include_shared` for the shared scope), so collapsed and never-opened folders are covered.
  - Results cover the tree while a search is active. The tree stays mounted underneath, so clearing the search returns to the same open folders and selection.
  - Every summary names its scope ("… in CoWoS-AP6" / "… shared with CoWoS-AP6").
  - Same-named files are told apart by path. Shared results are marked "Shared, read-only".
  - Results open through the existing viewer.
- **No contract change:** `searchFiles` already has `include_shared` (contract 0.4.12). The mock now honours it: granted files and everything under granted folders are returned marked as shared, and a bad or repeated value gets 422. The real API accepts it but returns no shared files until grants exist (ticket 25 must implement it in `Files.search`).
- **Code:** `apps/web/lib/file-search.ts` (logic and wording), `apps/web/components/explorer/file-search.tsx`, the wiring in `file-explorer.tsx`.
- **Tests:**
  - `tests/e2e/file-search.spec.ts` covers collapsed-folder matches, path and type filters, clear and reset, scope separation, opening results with the viewer's permissions, races and errors, keyboard and IME, the compact layout and both themes. It is also in the real-backend suite.
  - Unit tests are in `apps/web/lib/file-search.test.ts`.
  - The mock and real API have `include_shared` tests.
  - The healthcheck probe now expects the search field.
- **Review round 1** (Codex plus the orchestrator) fixed:
  - an earlier answer could be acted on during a fresh request, or hide its error;
  - combobox semantics on the field;
  - focus is moved after opening a result in the compact layout (in `app-shell.tsx`, so every Explorer open in the compact layout now moves focus to the opened file's viewer tab);
  - IME composition keys are ignored;
  - the first "Searching…" is announced from a live region that stays mounted;
  - a distinct empty state for a shared scope with nothing shared;
  - the mock's `include_shared` parsing and traversal;
  - exact E2E locators;
  - the spec was added to the real-backend default list.
- **Known limits:**
  - **200-result cap:** with text plus a type, the type filter is applied in the browser to the server's first 200 matches, and the summary asks the user to narrow the search when it hits the cap. A server-side type parameter would be a contract change. In the mock, own matches can also crowd shared matches out of the 200-row cap (until ticket 25).
  - A type-only search sends one request per extension (up to 13).
  - A shared result opens with the current workbench's role in the viewer, so a user who is also a member of the source workbench may see Edit. The server still enforces permissions; this belongs with grants in ticket 25.
  - There's no "show in tree" for a result.
  - Two shared files with the same path from different source workbenches can't be told apart. Nothing in the contract carries the source workbench's name, and the grantee usually can't read that workbench. An optional `source_workbench_name` on shared `File`/`Folder` would need a contract change plus a decision on whether a grant may disclose the source's name: both belong with grants in ticket 25 (orchestrator, 2026-11-20).
  - In a narrow desktop pane the search controls add about three header rows: a design follow-up if that's too tall.
- **Codex round 2:** round 2 confirmed the round-1 fixes. Fixed in round 2:
  - A failed shared listing no longer reads as "nothing shared".
  - A successful write invalidates the search even if the tree refresh fails.
  - A compact-layout open moves focus only when focus was in the pane being hidden.
  - Exact viewer-tab locators.
  - A type-only search no longer claims a complete count when an extension hit the cap.
- **Verification (testing agent, final code):** typecheck and lint clean; `npm test` (api 240 + 2 opt-in skips, mock 55, web 43, agent-runtime 38); mock E2E 154/154; real E2E 87/87 (own database, Redis db 8; includes the 12 file-search tests); healthcheck probes 5/5; web production build OK; `file-search.spec.ts --repeat-each 3` 36/36; `compact-layout` + `result-viewer` `--repeat-each 2` 32/32. No contract change.

