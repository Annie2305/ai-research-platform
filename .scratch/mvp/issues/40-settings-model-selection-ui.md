# 40: Settings: model and agent configuration UI

**What to build:** Product Owner, 2026-11-14: model selection gets a UI, in **Settings**. A workbench owner sees the current agent configuration and saves a new version: choose an approved model from the catalogue, enable tools and skills, edit the workbench prompt and parameters. Editors and viewers see it read-only. Uses the ticket 13 API (`GET/PUT /workbenches/{id}/agent-config`, `/catalog/models`, `/catalog/tools`, `/catalog/skills`, version history).

**Blocked by:** 13 Agent configuration snapshots

**Status:** ready-for-agent

- [x] Shows the current model, tools, skills, workbench prompt and version, plus the version history
- [x] An owner saves a new version with `If-Match`; `version_conflict` shows a reload prompt; `config_invalid` shows each problem next to its field
- [x] Only approved models are offered; no secret or secret reference is ever shown
- [x] Editors and viewers can't save (no save control; the API refuses anyway)
- [x] Add the agent-config and catalogue routes to `REAL_API_ROUTES` (`apps/web/next.config.ts`) and to the mock API, so both E2E suites cover the page
- [x] A Platform Admin view to register models can come later (API only for now)

## Comments

2026-11-14: Added Settings dialog for each workbench: approved model selector, prompt, thinking level, maximum output tokens, tool/skill selection, current version and history. Owners save an immutable version with quoted If-Match; editor/viewer controls are read-only with no save button. Conflicts preserve the form and offer Reload settings; configuration problems appear beside their fields. No secret or secret reference is rendered. Workbenches without an initial snapshot can save version 1 using If-Match "0". Platform Admin registration remains API-only as planned.

Added catalogue/configuration proxy routes, isolated in-memory mock routes with membership/owner checks and optimistic concurrency, and Settings specs in both E2E suites.

Validation: npm run typecheck and npm run lint exit 0; npm test API 81 passed / 1 live test skipped, mock 41 passed, runtime 34 passed. NEXT_DIST_DIR=.next-e2e npm run test:e2e: 65 passed (earlier run 64 passed before the extra validation case). Real E2E with independent arp_e2e_ticket11 database and Redis db 7: 19 passed. Tests cover owner save/history, concurrent version conflict/reload, field-level config_invalid and viewer read-only plus API 403. git diff --check passed; trail check --base HEAD run before commit.
