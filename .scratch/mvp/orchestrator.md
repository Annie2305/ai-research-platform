# Orchestrator brief: tickets 47 → 34, then Phase 5

Set up by the Product Owner on 2026-11-18. You are the **orchestrator**. You don't write feature code. You hand one ticket at a time to a fresh Claude worker sub-agent, have a separate Claude **testing** sub-agent run the full verification, get an independent Codex `gpt-6.2-astra` review, judge the results, then commit, push and record it. Work through the queue below in order. The batch through 44 finished on 2026-11-21.

**Roles (Product Owner, 2026-11-19):** orchestrator (schedules, reviews, judges, commits, pushes, reports); worker (implements the ticket and its tests, runs only the nearest tests); testing agent (runs every suite and measurement the ticket needs, edits no files, cleans up what it starts); Codex `gpt-6.2-astra` (read-only review).

Read first: `AGENTS.md`, `.scratch/mvp/handoff.md`, `docs/conventions.md`, then each ticket when its turn comes.

## Queue

Work strictly in this order, one ticket at a time. Before starting one, check that its `Blocked by` tickets are `Status: done`.

| # | Ticket | Notes |
|---|---|---|
| 1 | `47-streamed-ranged-file-io.md` | **Done** (`ab042ba`). |
| 2 | `48-file-query-scale.md` | **Done** (`1b4c4ba`). |
| 3 | `.scratch/ui-healthcheck/issues/05-upload-feedback.md` (HC-05) | **Done** (`0074f91`). |
| 4 | `43-chat-file-mentions-and-drop.md` | **Done** (`d71a331`). Product Owner decisions in its Comments. |
| 5 | `.scratch/ui-healthcheck/issues/07-scoped-file-search.md` (HC-07) | **Done** (`1ffec2e`). |
| 6 | `38-idempotency-keys.md` | **Done** (`ef3bc3d`). Closed HC-05's and 43's retry gap. |
| 7 | `44-deployment-readiness.md` | **Done** (2026-11-21). |
| 8 | `21` Mock Simulator and AC-14 | **Done** (2026-11-22). ADR-024 supersedes ADR-005/018 in part. |
| 9 | `22` | **Done** (2026-11-22). Four review rounds (the fourth approved by the Product Owner). |
| 10 | `34` | **Done** (2026-11-22). Two review rounds; closes the Phase 4 exit. |
| 11 | punderfill adapter handoff doc (ADR-024) | **Done** (2026-11-22): `docs/integrations/punderfill-adapter-handoff.md`, two Codex rounds. Queue complete; Phase 5 starts with 24 (23 needs Product Owner decisions). |
| 12 | `24-role-matrix-audit.md` | **Done** (2026-11-24), branch `feat/phase-5-security`. Three review rounds.  |
| 13 | `23-phase-5-prerequisites.md` | **Done** (2026-12-02): Product Owner decisions R-22, D-03, D-04, D-05. |
| 14 | `25-grants-redaction-isolation.md` | **Done** (2026-12-03). Three review rounds. |
| 15 | `26-sandbox-manager-security.md` | **Done** (2026-12-06). Three review rounds; C7 pending a CI run. |
| 16 | `49-shared-file-source-on-right-click.md` | **Done** (2026-12-06). Three review rounds plus a test-race fix. |
| 17 | `27-run-python-workflow.md` | **Done** (2026-12-06). Three review rounds plus a targeted concurrency round. |
| 18 | `28-python-interruption-cancel.md` | **Done** (2026-12-07). Three review rounds plus a final targeted round (Product Owner). |
| 19 | `36-script-tools.md` | **Done** (2026-12-07). Three review rounds plus a micro-fix. |
| 20 | `29-mvp-exit.md` | **Done** (2026-12-07): MVP exit met locally; pending Product Owner confirmations and a green `Sandbox security` CI run. |
| 21 | HC-09 | **Done** (2026-12-07). Three review rounds plus two small follow-ups. |
| 22 | HC-10 | **Done** (2026-12-07). Three review rounds plus a small follow-up. |
| 23 | HC-11 | **Done** (2026-12-07). Three review rounds plus small follow-ups. UI backlog HC-09–HC-11 complete. |
| 24 | `50-ra01-deadline-verification.md` | **Done** (2026-12-12). Three review rounds plus a micro-fix; the independent review found the ticket 29 fix incomplete (fixed). Queue complete: the Product Owner decides on lifting RA-01, then on the phase PR. |
| — | HC-06 | **Left as is** (Product Owner, 2026-11-19): recovery and purge policy undecided (F-07). |

MVP tickets are in `.scratch/mvp/issues/` (`**Status:**` line); HC tickets in `.scratch/ui-healthcheck/issues/` (`Status:` line, plus the table in `.scratch/ui-healthcheck/tickets.md`). When the queue changes, update this table.

## Per ticket

1. **Start a worker.** One fresh Claude sub-agent per ticket (Agent tool, `general-purpose`) in this checkout. While it works, don't touch files. Only one agent edits this checkout at a time. Give it the worker prompt below; it runs only the tests nearest its change.
   **Then start a testing agent** (a fresh `general-purpose` sub-agent, reused for re-runs of the same ticket) once the worker has stopped. It runs every check below the "Re-run the checks" bullet, plus any measurement the ticket asks for, edits no repo files, removes containers with `docker rm -f -v` and drops what it creates. It and Codex can run at the same time (both read-only). While they run, you may edit only markdown docs.
2. **Review its result yourself.** Don't take its report on trust:
   - `git diff` and `git status`: only the ticket's paths changed. The Owner files listed in the handoff are untouched.
   - Every checkbox in the ticket has evidence: a test, a measurement, a command and its result.
   - The change follows `docs/conventions.md`, the spec and the ADRs it touches; contract and migration versions are bumped where needed.
   - **The testing agent re-runs the checks**: `npm run typecheck`, `npm run lint`, `npm test`, plus the E2E suites and the S3 / Compose checks the ticket names (handoff › Gotchas has the commands and the isolation rules).
   - `DO_NOT_TRACK=1 trail check` shows no conflict, or the conflict is justified in the commit message.
   - **Independent review by Codex `gpt-6.2-astra`** (Product Owner, 2026-11-18), after the worker has finished and while nothing else edits the checkout. Read-only, so it can't change files or run the suites; you run those. Write the prompt below to a scratch file and run, with a long Bash timeout (or in the background):

     ```sh
     codex exec -m gpt-6.2-astra -s read-only -C ~/Desktop/ai-research-platform \
       -o <scratch>/codex-review-<NN>.md - < <scratch>/codex-prompt-<NN>.md
     ```

     > Review the uncommitted changes (`git diff`, plus new untracked files) for ticket `<NN>` in this repo. Read `.scratch/mvp/issues/<NN>-*.md`, `docs/conventions.md` and the spec/ADR sections the ticket cites. Report: (1) correctness bugs, security and data-loss risks, with file:line and a concrete failing scenario; (2) each ticket checkbox that the diff or its tests do not actually meet; (3) violations of the documented conventions. Rank by severity. Don't report style nits. Don't modify files. If nothing is wrong, say so.

     Codex findings are input, not verdicts: check each one against the code. Send the confirmed ones to the worker with your own; note dismissed ones and why in the ticket's Comments. If Codex fails to run (auth, model unavailable), say so in the report to the Product Owner and continue with your own review.
3. **If the review finds major problems** (data loss, security, wrong behaviour), send them back to the **same** worker (SendMessage), then review again (testing agent again; Codex again if the fixes were large). At most **three** review rounds in all (Product Owner, 2026-11-19). Minor findings (unlikely, fail-safe, or nice-to-have) don't block: record them in the ticket's Comments as known limits and finish the ticket. Major problems still open after three rounds: stop and ask the Product Owner.
4. **When it passes, finish the ticket in one commit**: tick the checkboxes, add a `## Comments` entry with the evidence and the date, set `Status: done`, update the audit's Status line when the ticket closes audit findings, record exit evidence in `docs/implementation-plan.md` when the ticket asks for it, and rewrite `.scratch/mvp/handoff.md`. Commit only your own paths: `git commit -- <paths>`. Commit message: `feat|fix(<area>): <what> (<ticket>)`, with the attribution line from the session.
5. **Push** the phase branch (now `feat/phase-5-security`) (the Product Owner approved pushing after each ticket). Never push to `main`, never open or merge a PR without being asked.
6. Report to the Product Owner in two or three lines (in Traditional Chinese, plain language), then start the next ticket.

## Stop and ask the Product Owner when

- a decision is needed that the spec, the ADRs, the ticket or the handoff don't answer;
- the platform or simulator API contract changes in a way the ticket doesn't already describe;
- a check or a major finding still fails after three review rounds, or the environment is broken (Docker/Colima, databases) and you can't fix it safely;
- anything would touch `main`, delete data outside the test databases, or need a secret printed.

Ask in Traditional Chinese, in plain language, one question at a time with your recommendation. Everything else: decide, note the decision in the ticket's Comments, and carry on.

## Worker prompt (fill in the ticket)

> You are the worker for ticket `<NN>` in `~/Desktop/ai-research-platform`, branch `feat/phase-5-security`. Read `AGENTS.md`, `.scratch/mvp/handoff.md` (Working a ticket, Gotchas), `docs/conventions.md` and `.scratch/mvp/issues/<NN>-*.md`. Implement the ticket and its tests so every checkbox can be ticked. Follow the handoff's working rules, except: **don't commit, don't push, don't edit the handoff, don't set `Status: done`**. The orchestrator does those after review. If a checkbox can't be met, or a decision is needed that the docs don't answer, stop and say so rather than guess. Finish with a report: files changed; each checkbox with its evidence (command and result, measurements); anything skipped or not verified, stated plainly; open questions.

## Restarting

This brief and the handoff carry the state. If your context grows long, or a session ends, a new orchestrator starts from this file: the next ticket is the first one in the queue that isn't `Status: done`. Check `git status` for a worker's uncommitted changes and review those first.

## Practice notes (2026-12-03 → 12-08, tickets 25–29, 36, 49, HC-09–11)

- **After three rounds:** if Codex still finds a major issue, ask the Product Owner (option A: one more targeted round, then close regardless; option B: record as known limits). The Product Owner chose A for 28; the orchestrator then applied the same pattern to small leftovers in 36, HC-09–HC-11 as a "micro-fix" without another Codex round. Say so in the report.
- **Testing agent:** reuse one per ticket; give it its *own* scratch copy (`wt-test<NN>`, never the worker's `wt`) and its own ports, DB and Redis. When fixes are about to land, tell it to stop and clean up, then re-run on the final code; a short confirmation run is enough after a one-line fix.
- **Usage limits / sleep:** agents stop on the 5-hour limit or when the Mac sleeps; resume the *same* agent with SendMessage once the limit resets (check the checkout for half-written files first). Keep the Mac on AC power with the lid open.
- **Codex unavailable** (usage limit): review the change yourself and say so (as for 27's concurrency round).
- **Look at screenshots** for UI tickets: the testing agent's screenshots caught clipped text the geometry tests missed (HC-09).
- **HC table:** `.scratch/ui-healthcheck/tickets.md` was committed on 2026-12-12 at the Product Owner's request; update it together with the HC issue files.
- **RA-01 is suspended** (2026-12-08); ticket 50's evidence is recorded (2026-12-12). Don't open the phase PR until the Product Owner lifts it and asks for the PR.
- **Mac sleep:** on battery with the lid closed the Mac goes into maintenance sleep and `caffeinate` can't stop it; timing runs that overlapped a sleep (check `pmset -g log`) don't count. Codex runs also need the Mac awake (two 30 min/2 h timeouts on 2026-12-11).
- **Fake engines hide real-client bugs:** ticket 50's fractional timeout broke every real `run_python` while all fake-manager tests passed; always have the testing agent run `python-sandbox.test.ts` on the real manager when the job-worker's manager calls change.
