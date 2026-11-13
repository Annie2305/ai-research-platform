# 06: Phase 1 exit

**What to build:** Demonstrate every primary UI workflow against the mock services and record Phase 1 exit evidence in the implementation plan.

**Blocked by:** 02, 04, 05

**Status:** ready-for-agent

- [x] One E2E demo path: switch workbench, browse and upload, open, edit and save a file, preview a figure, chat with the mock agent
- [x] Typecheck, HTTP-seam tests and all E2E tests pass on a clean checkout
- [x] Exit evidence (commit and test results) recorded in the implementation plan's Phase 1 section

## Comments

**2026-11-14 (complete, pending Product Owner review):** All three checks pass. The evidence is recorded in `docs/implementation-plan.md` § Phase 1.

- Demo path: `tests/e2e/demo.spec.ts` switches workbench, browses, uploads a CSV, opens it, edits a cell, saves v2, previews `/figures/chart.png` from the content origin, then chats with the mock agent through a full streamed reply.
- Clean checkout (fresh `git clone` + `npm ci`, commit `16237c4`): typecheck exit 0, `npm test` 39/39, `npm run test:e2e` 52/52. `npm run build -w @arp/web` succeeds; `npm audit --omit=dev` reports 0 vulnerabilities.
- A read-only UI review against the web interface guidelines ran before exit. Fixed: tree keyboard navigation (roving tabindex, arrows, Home/End), tab close focus and Delete, duplicate live regions, chat auto-scroll and status announcements, preview error actions, Escape conflicts in fullscreen. Not changed on purpose: Send stays enabled during a run (ticket 05 requires the `run_active` error to be shown), and the fullscreen viewer doesn't make the background `inert` yet.
