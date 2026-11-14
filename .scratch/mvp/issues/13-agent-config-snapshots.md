# 13: Agent configuration snapshots, catalogue and skill rendering

**What to build:** Platform admins register approved models and skills; workbench owners save immutable configuration snapshots choosing model, tools, skills and parameters; every run records the exact snapshot; enabled skills are rendered into the system prompt by the platform (ADR-014, ADR-021, AC-02).

**Blocked by:** 07 Decision D-07, 10 Agent chat tracer bullet

**Status:** ready-for-agent

- [ ] Two workbenches with different snapshots produce runs that each reference their own snapshot version
- [ ] Saving with a stale version returns `version_conflict`; snapshots are never updated in place
- [ ] Unapproved models, a skill whose required tools are disabled, and oversized skills are rejected with `config_invalid`
- [ ] A tool disabled in the snapshot is blocked before execution
- [ ] Enabled skills appear in the system prompt within the D-07 caps
- [ ] Provider credentials never appear in any API response, transcript or log

## Comments

- 2026-11-14 (Product Owner clarification): MVP development may test external LLM APIs with local credentials; company deployment must use approved internal LLM endpoints. Provider switching is part of this ticket's catalogue/snapshot work, not a user-supplied API-key field. Register provider protocol, model ID, endpoint and server-side secret reference separately; select the approved model per workbench and record it in each immutable run snapshot. Include a custom internal endpoint (e.g. an OpenAI-compatible gateway if that is the company's protocol); never silently fall back to a public provider. Verify two configurations resolve independently, credentials stay server-side, and an internal-only deployment rejects public entries. The company's actual protocol/authentication remains to be supplied. The current worker still uses `createDevelopmentModel`; the opt-in Google smoke script only tests the runtime seam and does not complete this ticket.

- 2026-11-14: ADR-023 extends this area. Build the snapshot as `agent-config-snapshot/1` here. Scopes, prompts, Domain Bundles and schema 2 are ticket 30 and 31; don't build them in this ticket, but don't make `skills` or `tool_definitions` hard to extend with `owner_workbench_id`.
