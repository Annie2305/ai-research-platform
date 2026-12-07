# HC-09 — Simplify the Chat composer

Status: done
Severity: Medium
Source: Product Owner’s local preview feedback and composer reference screenshot, 2026-11-22.

## Problem and direction

The Chat input area feels crowded. The reference uses a single, spacious input surface with a short placeholder and a quiet bottom row. Give message entry the most space, group attachment controls near the lower left, and place the primary send control at the lower right. Use the platform’s existing visual system.

## Acceptance criteria

- [x] Use one coherent composer surface. Keep a visible, easily reached **Send** control and a compact attachment entry point. Remove redundant labels and persistent helper copy where the input and controls already explain the action.
- [x] Keep `@` file selection, file picker, drag-and-drop, attachment chips and removal reachable. Show progress, retry, upload errors and name conflicts when they occur.
- [x] Preserve per-thread drafts, keyboard and IME behavior, accessible control names, visible focus, and send or cancel behavior during an active run.
- [x] Check empty, typing, attachment, error and streaming states in light and dark modes. At desktop and compact widths, the controls and focused content stay visible without horizontal overflow.

## Scope and dependencies

Chat message entry and its controls. Coordinate with [HC-04](04-chat-session-drafts.md), [HC-05](05-upload-feedback.md) and [MVP 43](../../mvp/issues/43-chat-file-mentions-and-drop.md).

## Comments

2026-11-22 — Filed from Product Owner feedback. The screenshot informs spacing, hierarchy and grouping.

2026-12-07 — Done (orchestrator). Worker (Claude) implemented; a separate testing agent ran every suite; Codex `gpt-6.2-astra` reviewed three rounds, then two small follow-ups (stale `@` token boundary; clipped status text and chips found in the testing agent's screenshots).

What changed: one rounded composer surface — chips at the top, the message in the middle, a quiet action row (Attach files…, Reference a workbench file (@), Insert prompt at the lower left; Cancel during a run and Send at the lower right); the Enter/Shift+Enter hint is screen-reader-only. Status and errors sit above the surface in a polite status region and an alert region (uploads keep their own region). The composer fits the 280 px desktop pane and phones (Cancel goes icon-only below 18rem; the Send group wraps rather than overflows); `fitComposer` keeps status lines and chips whole (no half rows), with a "+N" control for chips below. The Reference button inserts `@` at the saved caret/selection and reopens an unfinished token without extending over existing text. Insert prompt returns focus to its button. Disabled Send stays at 75% opacity. Convention: `docs/conventions.md` › Chat composer.

Evidence (testing agent, 2026-12-07): typecheck and lint pass; web unit 63/63; web build; full mock E2E 179 + the known `file-explorer.spec.ts:148` flake (passed alone; 180 total); real E2E 92/92 (final layout change: `chat-attachments` + `chat-real` 21/21); `chat-composer` + `chat-attachments` + `library` repeated 84/84; screenshots at 1440/390/280/320 px and 720×450 in light and dark reviewed.

Decisions (orchestrator): keep the Reference button (worker addition); short panes tested at 720×450.

Known limits: at 720×400 with Threads open the status line gets no room (a product decision — e.g. collapse Threads automatically on short panes — if wanted); Chromium only (Firefox lacks the CSS that grows the message with its text, so it stays two rows and scrolls); the short-landscape chip's upload progress bar is small and faint.

2026-12-07 — Follow-up (orchestrator): a full mock run caught an intermittent caret jump — after choosing an `@` reference, the caret was restored a frame later, so keys typed before that frame landed in front of the `@`. `pickMention` now renders the text and places the caret in the same step. New test types `@name` before the next frame; it fails on the old code and passes `chat-composer.spec.ts --repeat-each=10` (180/180).
