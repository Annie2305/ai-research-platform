# AGENTS.md

Before implementing, read `docs/implementation-handoff.md` §2 (conventions established during implementation).

## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature-slug>/` in this repo (no git remote). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), recorded as a `Status:` line in each ticket file. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: the glossary is in spec v0.4 § Glossary, and the ADRs are in `docs/decisions/initial-adrs.md`. See `docs/agents/domain.md`.
