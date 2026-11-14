# 40: Settings: model and agent configuration UI

**What to build:** Product Owner, 2026-11-14: model selection gets a UI, in **Settings**. A workbench owner sees the current agent configuration and saves a new version: choose an approved model from the catalogue, enable tools and skills, edit the workbench prompt and parameters. Editors and viewers see it read-only. Uses the ticket 13 API (`GET/PUT /workbenches/{id}/agent-config`, `/catalog/models`, `/catalog/tools`, `/catalog/skills`, version history).

**Blocked by:** 13 Agent configuration snapshots

**Status:** ready-for-agent

- [ ] Shows the current model, tools, skills, workbench prompt and version, plus the version history
- [ ] An owner saves a new version with `If-Match`; `version_conflict` shows a reload prompt; `config_invalid` shows each problem next to its field
- [ ] Only approved models are offered; no secret or secret reference is ever shown
- [ ] Editors and viewers can't save (no save control; the API refuses anyway)
- [ ] Add the agent-config and catalogue routes to `REAL_API_ROUTES` (`apps/web/next.config.ts`) and to the mock API, so both E2E suites cover the page
- [ ] A Platform Admin view to register models can come later (API only for now)
