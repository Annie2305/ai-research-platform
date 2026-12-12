# Version control

These are the Git rules for people and agents working in this repo. The Product Owner set them on 2026-11-22. Where the handoff (`.scratch/mvp/handoff.md`) is more specific, the handoff wins. Change this file only with the Product Owner's approval.

## Branches

- **`main` is protected.** Changes reach it only through a pull request that the Product Owner merges. No agent pushes to `main`, and no agent opens or merges a PR unless asked to.
- **Use one branch per phase during the MVP.** Name it `feat/phase-<N>-<topic>`, for example `feat/phase-4-simulation`. Tickets land on it one commit at a time. The orchestrator pushes it after each ticket, and a PR merges it into `main` when the phase exits.
- **Use short-lived side branches for side work.** Examples are `feat/ui-ux-hc09-11` and `docs/<topic>`, each in its own worktree.
- **Never squash or rebase merged work.** Tickets, the implementation plan and the handoff cite commit hashes, so merges into `main` are merge commits and history is never rewritten.
- **Delete a branch once it's merged.** A non-squash merge keeps every commit reachable from `main`. Delete only after checking `git merge-base --is-ancestor <branch> origin/main`, and leave branches that belong to someone else's worktree alone.

## Tags

- **Phases are marked with annotated tags, not branches.**
  - `phase-1`: `f3cc263`, the Phase 1 exit evidence.
  - `phase-2`: `6dc279b`, PR #1.
  - `phase-3`: `96cbdeb`, PR #2.
  - `phase-4`: `eeb37cd`, PR #3.
  - `phase-5`: `a6734fe`, PR #4.
  - Tag each later phase on its merge commit into `main` after the PR merges, with a one-line message giving the exit and the PR number.
- **The MVP exit (ticket 29) gets `mvp`:** on `a6734fe`, PR #4 (2026-12-12), the same commit as `phase-5`. Before the repository moves into company Git, tag `main` as `v0.1.0-pre-company`.
- **Never move or delete a pushed tag.** If a tag is wrong, add a new one.

## Commits

- **One ticket, one commit.** The commit contains the code, the tests, the ticket with `Status: done` and its Comments, and the handoff rewrite. Review fixes go into the same commit before it's made.
- **Message format:** `feat|fix|docs|test(<area>): <what> (<ticket>)`. The body says why, and justifies any `trail check` conflict that's left. It ends with the agent attribution line, for example `Co-Authored-By: Claude …`.
- **Commit only your own paths:** `git commit -- <paths>`. Never sweep in staged or untracked work from someone else. The Owner files listed in the handoff stay out of every commit.
- **Run `DO_NOT_TRACK=1 trail check` before committing.** Commit new `.trail/learnings/` notes with the change they belong to.
- **Never commit secrets** (`api-key.rtf`, `.env`, tokens). Real punderfill responses and S3 paths stay in company-approved tools (ADR-024).

## Agents

- **One agent edits a checkout at a time.** Parallel agents each use their own worktree (Orca or `git worktree`). Testing and review agents only read.
- **The orchestrator commits and pushes.** A worker implements and reports without committing (`.scratch/mvp/orchestrator.md`).
- **Agents continue from what's in the repo.** That means the ticket files, `.scratch/mvp/handoff.md`, the ADRs, `docs/conventions.md` and `.trail/learnings/`. Anything a later session needs goes there, never only in a chat.

## Moving into the company

1. **Bring the full history.** Use `git clone --mirror` plus a push to the company remote, never a copy of the files, because the docs cite commit hashes. First ask IT whether outside history is allowed and whether it must be scanned.
2. **Check the author identities.** Commits made so far carry a personal name and email. If the company requires company identities, rewrite them once with `git filter-repo --mailmap`, before anyone else clones. In the same change, update every hash cited in the tickets and docs, and record the old-to-new mapping.
3. **Work in short branches from then on.** Use one branch per ticket, a small PR, required CI and a protected `main`. Phase branches suit one owner with agents. They don't suit a team.
4. **Record changes of direction as ADRs.** Examples are SSO, permissions from company groups, or the punderfill adapter. Mark a replaced ADR "Superseded in part by ADR-NNN" instead of deleting it, as ADR-024 does for ADR-005 and ADR-018.
