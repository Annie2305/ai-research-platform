# 19: Phase 3 exit

**What to build:** Confirm the Phase 3 exit criterion (files stay accessible and traceable whatever their physical storage state) and record evidence.

**Blocked by:** 16, 17, 18

**Status:** done

- [x] AC-04 to AC-08 and the file parts of AC-10 pass
- [x] Exit evidence recorded in the implementation plan

## Comments

### 2026-11-15 — exit evidence (Claude, Opus 5.5; Codex audited read-only)

Phase 3 exit is met. Per-AC evidence and the exit-check table are in `docs/implementation-plan.md` § Phase 3. Tickets 15–18 covered most clauses; this ticket closed the gaps a clause-by-clause audit found and changed no production code except the test scanner.

**Gaps closed:**
- AC-04: two concurrent `write_file` calls to one path give N+1 and N+2 (`agent-file-access.test.ts`).
- AC-08: `read_file` returns identical bytes and output shape for staged, packed and standalone versions, with no physical fields (`agent-file-access.test.ts`).
- AC-05: a real JPEG fixture (`SAMPLE_JPEG`, made with `sips` from `makePng`) previews from the content origin on both backends; SVG download links carry the same headers as HTML (`content.test.ts`); the attack watcher now flags any external request and any *completed* `src=x` load (the preview CSP blocks those; a blocked attempt surfaces as a failed request), and the hostile HTML also tries `window.open`.
- AC-10 / exit criterion: lineage for a run whose input is a standalone object (`lineage.test.ts`); E2E on the real backend (`storage-real.spec.ts`): in its own workbench, the job-worker packs nine small files and a large one is placed standalone; the packed CSV opens in the viewer, the packed HTML previews only from the content origin, and all downloads return the original bytes.
- Live model: `live-google.test.ts` gains an opt-in run where Gemma 4 reads a packed CSV with `read_file`, writes a derived file with `write_file`, and lineage traces it to the input and snapshot. Both live tests passed (the older one failed once on a rerun, Google's known intermittent Gemma error, and passed again).
- Test infrastructure: the Pi import-boundary scan skipped `.next` but not `.next-e2e`; it now skips every `.next*` build directory, which removes the intermittent failure noted in the handoff gotchas.

**Exit check:** see the implementation plan table (typecheck/lint 0; `npm test` api 174 + 2 skipped, web 44, mock 11, agent-runtime 37; API on S3 174 + 2; mock E2E 114/114; real E2E 46/46; Compose SIGKILL PASS; web build; `npm audit --omit=dev` 0).
