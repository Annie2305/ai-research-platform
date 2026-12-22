# AGENTS.md

Before implementing, read `docs/conventions.md` (conventions established during implementation).

Starting or finishing a ticket: read `.scratch/mvp/handoff.md` (current state and working rules). When you finish, rewrite it in place.

Working inside the company (Kimi K3, or any agent on Phase 6 tickets 04–07 and 13–15, or MVP 39): start with `docs/integrations/company-agent-handoff.md`.

## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature-slug>/` in this repo. See `docs/agents/issue-tracker.md`.

### Triage labels

Five triage roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) plus `done` for finished tickets, recorded as a `Status:` line in each ticket file. Set `Status: done` in the same commit that finishes a ticket. See `docs/agents/triage-labels.md`.

### Version control

`main` changes only through a PR the Product Owner merges. Use one branch per phase during the MVP, mark phases with annotated tags, and never squash or rewrite merged history, because the docs cite commit hashes. Commit only your own paths. See `docs/agents/version-control.md`.

### Domain docs

Single-context: the glossary is in spec v0.4 § Glossary, and the ADRs are in `docs/decisions/initial-adrs.md`. See `docs/agents/domain.md`.

### Simulator contract

Read ADR-024 before changing simulator integration. Use `docs/api/simulator-service.openapi.yaml` for the platform HTTP contract, regenerate the TypeScript client with `npm run generate`, and run the AC-14 suite documented in the README. Keep the Mock Simulator on the internal Compose `sim` network with the job-worker as its only client. The mock holds the token's SHA-256 verifier. The production punderfill adapter follows ADR-024.

### Code navigation: Trail-Code (`trail` / graft)

This repo has a code map. Use it before reading or grepping broadly, whichever agent you are (Claude Code, Codex, other). It works from the repository root; if `trail` isn't on PATH, skip this and use normal search.

| Need | Command |
|---|---|
| Find where something is implemented (ranked, with code inlined) | `trail ask "<question>"` |
| Every occurrence of a name, grouped by enclosing symbol | `trail grep <pattern>` |
| A file's API without reading the whole file | `trail skeleton <file>` |
| Who calls a function (or what it calls: `--direction out`) | `trail callers <symbol>` |
| Directory clusters, hubs and hotspots | `trail map` |
| Check your diff against the repo's learnings, before committing | `trail check` |

- The map refreshes itself on the next query when it's behind the code. Run `trail build` after large changes, or if `trail status` says it's stale.
- Prefix commands with `DO_NOT_TRACK=1` (no telemetry).
- `trail note` saves what a session worked out to `.trail/learnings/`. `.trail/` is committed (Product Owner, 2026-11-18), except what `.trail/.gitignore` excludes (`cache/`, `statusline.cjs`); commit a new learning with the change it belongs to.
- Setup details: `docs/agents/trail-code.md`. Claude Code loads Trail automatically through the SessionStart hook in `.claude/settings.json`; other agents run the commands above directly.

