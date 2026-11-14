# Implementation conventions

Decisions made during implementation that aren't in the spec. Every ticket executor must follow them. Moved here on 2026-11-14 from §2 of the Phase 1 implementation handoff (now [archived](archive/implementation-handoff-2026-11-13.md)).

To add or change a convention, edit this table in the same commit as the code that establishes it.

| Topic | Convention | Why |
|---|---|---|
| TypeScript | **5.9.3**, pinned | `openapi-typescript` 7.13 requires TS 5.x |
| Versions | Every dependency pinned exactly (`.npmrc` `save-exact`) | Reproducibility |
| Contract types | Never hand-edit `packages/shared-types/src/generated`. Change `docs/api/*.openapi.yaml`, then run `npm run generate`. Free-form objects need `additionalProperties: true`. | AR-11.5 |
| Panels | `react-resizable-panels` **4.22** API (`Group`, `Panel`, `Separator`, `useDefaultLayout`). Sizes are **% strings**, because bare numbers mean pixels in v4. | Verified from the d.ts |
| Compact layout | Below `COMPACT_BREAKPOINT_PX` (900, `apps/web/lib/compact-layout.ts`) the shell shows one pane at a time behind Files/Results/Chat tabs, and header actions go in **More actions**. Pass new header actions to `AppShell` `actions`, not as buttons inside `topBar`. Pane content is portalled into stable nodes, so a layout change never remounts it; anything that must be a React ancestor of pane content (a FocusScope, a context provider) belongs inside the portalled part. Desktop pane minimums are pixels (180/320/280) and must keep fitting the default split at the breakpoint. | HC-02 |
| UI components | shadcn/ui (Radix base, `nova` preset). Add components with `npx -y shadcn@4.23.0 add <names> -y` in `apps/web`. The `shadcn` package stays in **devDependencies**. | Runtime `npm audit --omit=dev`: 0 vulnerabilities |
| Fonts | System font stack. **No `next/font/google`**. | Builds must work on restricted networks (AP-06) |
| Browser storage | Only through `apps/web/lib/browser-storage.ts` (guarded), for preferences only | PR-6.2 |
| Unsaved drafts | Research and configuration drafts live only in memory through `apps/web/lib/drafts.ts`, keyed by workbench ID plus the edited item (chat composer text: `chatDraftKey(workbench, session)`). A successful chat send clears only its own session's draft, and only if the text wasn't edited while the send was pending; deleting a chat clears its draft. Every dismissal (Close, Escape, outside click, a form's Close) keeps the draft; only a successful save or an explicit **Discard draft** clears it. A save sends the If-Match of the version the draft was based on, so a stale draft conflicts instead of rebasing. A reload clears drafts (no reload persistence without a storage/privacy decision). | HC-03, HC-04; PR-6.2 keeps browser storage for preferences |
| Save footers | Draft status, save/discard actions, the save status message and save errors sit in a `shrink-0` footer *below* the dialog's scroll area (a flex sibling, never `position: sticky`/overlay), so they stay visible without covering content or focus. Keep one `role="status"` there; the state line is what the buttons' `aria-describedby` points at. Reference: `LibraryFooter` in `library-dialog.tsx`. | HC-08 |
| Mock identity | The mock API acts as the seeded researcher. Override with the `x-mock-user` header. Seed: `CoWoS-AP6` (owner), `Shared Methods` (viewer), `CoWoS-AP3` (not a member), plus AC-05 hostile fixtures. | AC-01, AC-05 test data |
| Byte serving | The mock already enforces ADR-017: API-origin bytes are attachments with `nosniff` and CSP sandbox, active types become `application/octet-stream`, previews come only from the content origin, media types are sniffed by the server. **New file routes must reuse `sendFileBytesAsAttachment` and the content-origin helpers** from `@arp/shared-types/file-serving` (server-only subpath, shared by mock and real API). | ADR-017 |
| E2E | Dedicated ports (web 13000, mock API 18080, content 18081). Fresh seed every run. Use exact or anchored selectors: `getByLabel(..., { exact: true })`, `hasText: /^…/`. Menu items are the exception: their text includes icon whitespace and the shortcut label (" OpenEnter"), so match them with an unanchored regex. | Avoid collisions and flaky matching |
| Accessibility | Every control has an accessible name. Tests select by role and name. | Testable UI |
