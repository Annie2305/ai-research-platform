# HC-12: A single click on a file opens it in the Result Viewer

Status: done
Severity: Medium
Source: Product Owner feedback on the rebuilt preview, 2026-12-13.

## Problem and evidence

In the File Explorer a single click on a file only selects it. Opening it needs a double-click, Enter, or the item menu's **Open** (`apps/web/components/explorer/file-explorer.tsx`: the row has `onClick={onSelect} onDoubleClick={onOpen}`). The Product Owner expected a click to open the file and fell back on right-click › Open.

## Decided behaviour (Product Owner, 2026-12-13)

- A single click on a **file** selects it **and** opens it in the Result Viewer.
- A single click on a **folder** keeps today's behaviour (select and expand/collapse); folders are never "opened" in the viewer.
- Double-click, Enter and the item menu's **Open** keep working (no double load: a double-click must not open the file twice or flash).
- Moving the selection with the keyboard (arrow keys) only selects; it doesn't open (so stepping through a tree doesn't load every file). Enter opens.
- Dragging a file (drag and drop to move or into chat) doesn't open it.
- Clicks on a row's own controls (menu button, rename field) don't open it.
- Shared ("Shared with this workbench", read-only) files and search results behave the same way as workbench files.
- The empty Result Viewer hint changes from "Double-click a file…" to say a click opens a file.

## Acceptance criteria

- [x] The behaviour above is implemented in the Explorer tree, the shared section and search results.
- [x] Browser tests (mock E2E) cover: click opens a file; click on a folder doesn't open anything; double-click opens once; arrow keys don't open; Enter opens; drag doesn't open; a shared file opens on click.
- [x] Existing tests that relied on click-only-selects are updated, not deleted, keeping their intent.
- [x] `docs/conventions.md` (Explorer rows) records the rule.
- [x] typecheck, lint, web unit tests, the full mock E2E suite and `file-explorer` / `trash` / `shared` real-backend specs that the change touches pass.

## Comments

2026-12-13 — Filed by the orchestrator from the Product Owner's feedback. Implemented by Codex `gpt-6.2-sol` in its own worktree (`feat/ui-hc12-single-click-open`), because a Claude session is working on Phase 6 in the main checkout.

2026-12-13 — Tree and shared file rows open through the existing viewer action on the first click. Search results also ignore the second click of a double-click. Arrow navigation moves focus and selection independently of opening. Existing selection-only test setup uses Space, and the shared E2E opening helper uses a single click. The empty viewer hint and the Explorer rows convention record the new behaviour.

- Focused mock run with `npx playwright test -c playwright.hc12.config.ts tests/e2e/{demo,file-explorer,file-search,shared-source,trash}.spec.ts` passed 57 cases, including folder toggle, drag, keyboard navigation, Enter, shared files, rename and compact search. Two initial click assertions counted React Strict Mode's repeated development load as a duplicate. The corrected regression compares the request count for both gestures and checks that the second click event leaves the viewer alone. `npx playwright test -c playwright.hc12.config.ts --timeout=60000 tests/e2e/file-explorer.spec.ts -g 'single-click and double-click'` passed.
- `npx playwright test -c playwright.hc12-real.config.ts --output /tmp/arp-hc12-real-results tests/e2e/{file-explorer,trash,shared-source}.spec.ts` passed all 45 tests. The temporary config used dedicated web, mock and real API/content ports, an isolated PostgreSQL database and Redis instance, and a private object directory. It seeded the sample files, grants and chat that the real dev seed omits and the Explorer spec expects.
- The macOS sandbox blocked Turbopack's file watcher and native Chromium startup. Browser verification used Webpack polling and Playwright Chromium in a dedicated container. The mock config retained the base suite settings with ports 23000/28080/28081.
- `npx playwright test -c playwright.hc12.config.ts --timeout=60000` passed all 210 mock tests. The known root-drop flake (`file-explorer.spec.ts:148` before this patch, now line 150) passed in the focused mock, full mock and final real-backend runs.
- Final checks after removing the temporary configs and test containers passed with `npm run typecheck`, `npm run lint`, `npm test -w @arp/web` (68 tests), and `git diff --check`.
