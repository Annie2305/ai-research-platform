# Platform UI/UX health check — 2026-11-14

## Summary

**Initial rating: Critical issues remain**, chiefly fullscreen keyboard access. **HC-01 is now fixed (2026-11-14); the High/Medium findings below remain open.** The desktop research workspace has a useful structure: files, results and AI conversation remain near each other, with explicit versioning and permissions. Its next improvement should be protecting work and keeping controls reachable, rather than adding visual decoration.

Reviewed the React/Next.js web app using the requested **apple-design** skill, its file-management guidance, and a focused **ui-ux-pro-max** feedback search. Browsers used disposable mock data. Screenshots and behavioral probes corroborate the findings below; this is not a complete WCAG certification, security audit, frame-rate profile, or native Linux-browser test.

## Critical

### HC-01 — Fullscreen allows focus into hidden background controls — resolved

- **Evidence:** Open Result Viewer fullscreen, then press Tab. Focus moves to “Resize AI Chat,” outside the viewer. Background content is not inert. Source: `apps/web/components/shell/app-shell.tsx:52` and `:154`.
- **Why:** `accessibility.md › Vision` calls for interfaces to be perceivable and described for screen readers; the keyboard equivalent must remain reachable and visible. `split-views.md › Best practices` supports preserving orientation between panes. The classification of this observed hidden-focus behavior as an accessibility blocker is the reviewer's judgment.
- **Fix first:** Give fullscreen a properly scoped focus boundary, suppress background interaction/accessibility, handle portalled dialogs, and restore focus to its trigger on exit. Verify Tab/Shift+Tab, Escape and screen-reader navigation.
- **Resolution:** Radix FocusScope contains fullscreen focus while background siblings are inert and `aria-hidden`. The viewer stays mounted to retain edits. Portalled dialogs and menus take focus and handle Escape first; closing the discard dialog returns focus to the active tab, and exiting fullscreen restores its trigger. Browser regressions verify focus cycling, inaccessible background roles, programmatic-focus suppression, nested layers and edit preservation. Actual screen-reader speech remains a manual verification limit. Implementation and evidence: [HC-01 ticket](issues/01-fullscreen-accessibility.md).

## Improvements

All remaining findings are filed in the [ticket index](tickets.md), with acceptance criteria and coordination notes.

| ID / severity | Verified finding and evidence | Recommended change |
| --- | --- | --- |
| [HC-02](issues/02-compact-workspace-layout.md) / High | At a 390 px viewport, document width is about 546 px. Library and pane controls extend offscreen; explorer, viewer and chat shrink to roughly 78/175/136 px. `apps/web/components/shell/app-shell.tsx:66` and `:103`. | Introduce compact navigation between Files, Results and Chat, plus an overflow menu for header actions. Use practical pane minimum widths for desktop resizing. Keep the desktop split view. |
| [HC-03](issues/03-settings-library-draft-protection.md) / High | Type a Settings instruction, press Escape, reopen: the instruction is gone with no confirmation. Library also reloads its draft when reopened, and its author form is discarded on close; the latter two paths are source-confirmed, not separate browser probes. `settings-dialog.tsx:22`, `library-dialog.tsx:32`. | Retain drafts in memory or ask before discarding edits on close, outside click and Escape. Cover item-author forms as well as snapshot edits. Explicit configuration saves remain part of the contract. |
| [HC-04](issues/04-chat-session-drafts.md) / High | Type an unsent chat question, create another chat, then return to the first: its composer is empty. `apps/web/components/chat/chat-panel.tsx:160`. | Keep an in-memory draft per workbench/session. Do not use the preference-only localStorage wrapper for research text. Persistence across reloads requires a separate storage/privacy decision. |
| [HC-05](issues/05-upload-feedback.md) / Medium | During a deliberately delayed upload, the upload button is disabled but still reads “Upload file”; no upload status message or progress indicator appears. `apps/web/components/explorer/file-explorer.tsx:174`. | Announce “Uploading file 1 of N,” identify the destination and provide per-file results. Use an indeterminate indicator initially; show percentages only when transport progress is actually measured. Preserve the existing partial-success error handling. |
| [HC-06](issues/06-deleted-file-recovery.md) / High | Deletion confirms the action and retains file versions, but the explorer has no Undo, Trash or Recently Deleted recovery control. The file disappears from the tree. `apps/web/components/explorer/delete-dialog.tsx:40`, `file-explorer.tsx:736`. | Add a documented recovery path, ideally Recently Deleted plus a contextual restore action. Restoring an older version of a visible file is different from restoring a deleted file identity. Backend work is needed; don't add a cosmetic Undo button. |
| [HC-07](issues/07-scoped-file-search.md) / Medium | The file browser offers a tree but no scoped search or filters. `apps/web/components/explorer/file-explorer.tsx:493` and `:608`. | Start with filename/path search and type filters, clearly scoped to this workbench or shared files. Add recent files if research sessions demonstrate the need. Do not imply global search while searching only expanded folders. |
| [HC-08](issues/08-library-save-footer.md) / Medium | Library save actions are at the bottom of the long content scroll. `apps/web/components/workbench/library-dialog.tsx:148`. | Keep a persistent draft-status/save footer while the review and catalogue scroll above it. Make saved state versus draft changes clear. |

**Guideline basis:** `split-views.md › Platform considerations › Desktop` says “Set reasonable defaults for minimum and maximum pane sizes”; `file-management.md › Saving work` says “Help people be confident that their work is always preserved”; `undo-and-redo.md › Best practices` says “Show the results of an undo or redo”; `searching.md › Best practices` says “Clearly display the current scope of a search.” `loading.md › Showing progress` and ui-ux-pro-max's verified Feedback/Progress Indicators result support HC-05. `generative-ai.md › Transparency` supports keeping AI activity, limitations and recovery understandable; it does not require cosmetic AI branding.

## Changes completed from the additional request

- **Owner-only workbench removal:** the switcher offers Delete current workbench to owners, confirms the exact name, and reports active-run conflicts inline. Real and mock backends enforce roles. Soft deletion retains database records and hides normal workbench access; there is no restore or permanent-purge UI. The real backend serializes deletion with run admission so both cannot succeed concurrently. After removal, navigation selects another accessible workbench or offers Create workbench.
- **Linux typography readiness:** system sans and monospace remain the design foundation. Explicit Noto Sans CJK TC/TC and WenQuanYi fallbacks cover Linux CJK installations; DejaVu/Liberation/Noto Sans Mono cover common monospace installations. These are fallback choices, not bundled font files. The browser's OS and installed fonts determine actual glyph rendering; the server's Linux OS does not determine a remote browser's font. No Google Fonts request, build-time font download or new package is introduced.
- **Deployment limit:** the current mixed preview still has separate real metadata/chat and mock file stores. Removal is enforced within each backend's own authorization/store; the real metadata endpoint does not synchronize deletion into the separate mock file service. This is development scaffolding, not a production storage-retention guarantee. Real file storage and production deployment remain separate tickets.

## Suitable skills and how to use them

| Existing skill | Fit for this platform | Apply it to |
| --- | --- | --- |
| **apple-design** | Primary workflow reviewer. Use its principles for this website, rather than imposing macOS-only menu bars or window chrome. | File management, saving/recovery, split views, search, undo/redo, modality, keyboard/focus, motion, generative-AI transparency and typography. These are reference topics within the skill, not separate plugins to install. |
| **ui-ux-pro-max** | Complements the HIG review with concrete interaction/accessibility checks. | Responsive layouts, progress/error feedback, keyboard access, tables, contrast and React behavior. Verify that search results fit desktop web; ignore unrelated mobile-only recommendations. |
| **ui-styling** | Direct match to the existing Next.js + shadcn/Radix + Tailwind stack. | Implement accessible dialogs, menus, search, responsive panels and result tables using existing primitives. |
| **design-system** | Helps prevent each panel from inventing its own spacing, typography and status styling. | Shared type/spacing/motion tokens, component states, focus/error/disabled variants and light/dark consistency. Extend existing semantic tokens instead of restyling the whole app. |

All four are already available; no installation is needed. Figma skills become useful when a Figma design/library is an explicit deliverable. Banner, presentation and marketing skills are not priorities for research workflow usability.

## What works and craft notes

- Keep the visible file types and immutable versions: scientific users need to distinguish CSV, Markdown, images and generated results. Apple's native recommendation to hide extensions is not appropriate to apply blindly here.
- Keep viewer dirty indicators, close/workbench-navigation confirmations, version-conflict handling, read-only shared resources, keyboard tree navigation and file previews isolated by content origin.
- Keep the earlier Settings/Library responsibility split and reduced-motion-aware dialog treatment. Quiet, clear controls suit a research tool; a new decorative style is unnecessary.
- Keep AI status/tool outcomes and Cancel. File access and editing remain useful when AI is unavailable. Do not claim AI results are validated merely because a tool completed.

## Verification and limits

Five standalone audit probes originally reproduced the fullscreen, compact-layout, draft-loss, upload-feedback and recovery/search observations. The fullscreen probe now asserts the HC-01 fix and the configuration-draft probe asserts the HC-03 fix, the chat-draft probe asserts the HC-04 fix, the compact-layout probe asserts the HC-02 fix, and the slow-upload half of the upload/recovery probe asserts the HC-05 fix (its delete-recovery half still records HC-06). The other probes deliberately assert current undesirable behavior: their passing confirms the finding, **not** product acceptance. Source: [probes/workspace.spec.ts](probes/workspace.spec.ts).

Run from repo root: `NEXT_DIST_DIR=.next-e2e npx playwright test -c .scratch/ui-healthcheck/playwright.config.ts`. It starts disposable mock/web servers, creates synthetic files/chats and saves observations/screenshots under `artifacts/`. No real provider or preview data is used. The application regression suites are separate.

Linux-client glyph coverage, 200% browser zoom, measured contrast ratios, screen-reader speech, large-directory performance and animation frame times still need dedicated checks. Native macOS typography rules inform hierarchy and legibility; Apple system fonts are not Linux deployment dependencies. If identical letterforms across operating systems become a requirement, evaluate licensed self-hosted fonts as a separate decision; Fontsource provides self-hosting downloads with original licenses for [Noto Sans](https://fontsource.org/fonts/noto-sans/use) and [Noto Sans TC](https://fontsource.org/fonts/noto-sans-tc/use).

**Recommended next implementation order:** HC-03/04 draft protection; HC-02 compact layout; HC-05 upload feedback; HC-06/07 recovery and finding files; HC-08 persistent save actions. HC-01 fullscreen accessibility is complete. Keep each as a separately scoped follow-up.
