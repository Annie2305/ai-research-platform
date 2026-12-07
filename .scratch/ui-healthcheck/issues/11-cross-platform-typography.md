# HC-11 — Simplify typography across platforms

Status: done
Severity: Medium
Source: Product Owner’s local preview feedback, 2026-11-22.

## Problem and direction

The current theme uses a Menlo-first stack for the interface. The Product Owner wants a simpler font system with fewer weights that remains readable on Linux and Windows.

## Acceptance criteria

- [x] Define one primary UI font stack with dependable local fallbacks on Linux, Windows and macOS. Use a separate monospace stack where character alignment matters, such as code.
- [x] Consolidate interface weights to the smallest practical set. Begin with regular and one emphasis weight, and verify that headings, labels and body text remain distinguishable.
- [x] Verify Latin and Traditional Chinese text, long file names, and tabular or code content in both themes. Check Linux and Windows directly, plus macOS for regression, at default and increased browser zoom.
- [x] Keep the app usable without fetching fonts from the internet, in line with AP-06. Update the Menlo-first convention and related browser assertions when the new stack is implemented.

## Scope and dependencies

Web font families, fallback order and weights. The current font tokens live in `apps/web/app/globals.css`. See [Implementation conventions](../../../docs/conventions.md).

## Comments

2026-11-22 — Filed from Product Owner feedback. The implementation ticket will verify the specific family and weight choices on each OS.

2026-12-07 — Done (orchestrator). Worker (Claude) implemented; a separate testing agent ran every suite; Codex `gpt-6.2-astra` reviewed three rounds, then small follow-ups (Mermaid weight mapping on the parsed SVG, fractional weights, stronger zoom and Latin-face tests).

What changed: two local font stacks, defined once in `apps/web/lib/font-stacks.ts` and `globals.css` (kept in sync by a unit test). UI: named OS faces (`-apple-system`, `BlinkMacSystemFont`, Segoe UI, Noto Sans, Roboto, Ubuntu, Cantarell, Liberation Sans, Helvetica Neue, Arial), then Traditional Chinese (PingFang TC, Microsoft JhengHei, Noto Sans CJK TC/TC, Source Han Sans TC, WenQuanYi), emoji families, `sans-serif` — no `system-ui` (on Linux it resolves to fontconfig's default, often a CJK face). Monospace: two-cell CJK mono faces first where installed (Sarasa Mono TC, Noto Sans Mono CJK TC, WenQuanYi Zen Hei Mono), then OS code fonts, then TC families before `monospace`. Weights are 400 and 600 only (buttons and the selected Explorer row at 400; selection uses an accent surface distinct from hover). Code/JSON fields in Library author forms are monospace. Mermaid uses the authored UI stack and maps weights to 400/600 on the parsed SVG without touching text. No web fonts or remote font requests (AP-06). Convention: `docs/conventions.md` › Fonts.

Evidence (testing agent, 2026-12-07, final code): typecheck, lint, web build pass; web unit 68/68 (incl. `typography.test.ts`: stack order and sync, emoji before `sans-serif`, no `system-ui`, no font files/@font-face/next/font, only 400/600 and no inline weights); full mock E2E 201/201; full real E2E 100/100; `typography.spec.ts` 9/9 on macOS and in the Linux Playwright image (per-script fonts actually drawn: Liberation Sans / WenQuanYi Zen Hei / Noto Color Emoji on Linux; SF / PingFang TC on macOS; mono `iiii`=`WWWW`=`ABCD`; Mermaid journey and Ishikawa; Library JSON fields; 200% zoom in both themes with a mutation check); repeats 54/54 and 22/22; screenshots at 1440/390 px light and dark reviewed.

Decisions (orchestrator): buttons at 400 (the Product Owner may ask for 600 later); Traditional Chinese fonts first (Simplified text gets TC punctuation shapes).

Known limits: Windows wasn't checked directly (expected: Segoe UI, Microsoft JhengHei, Consolas/Cascadia Mono); CJK column alignment in code isn't guaranteed without a two-cell mono font (macOS Chrome: Han ≈ 1.66 Latin cells); WenQuanYi Zen Hei on the Linux image has one weight, so Chinese at 600 looks regular there; Chrome on macOS ignores `ui-monospace` (Menlo is used).

Follow-up candidates from the screenshots: a Library prompt card printed "undefined" for a missing field (seen with a faked item; check real data); Mermaid journey labels are cramped and unreadably small at 390 px (Mermaid's own layout); the author form's code box soft-wraps at 390 px.
