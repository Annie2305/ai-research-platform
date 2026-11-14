# 30: Library with platform and workbench scope, skills and prompts

**What to build:** The catalogue becomes the Library. Skills and prompts exist as versioned, immutable Library Items in platform scope (admin-registered) or workbench scope (authored by that workbench's owners and editors). A snapshot (`agent-config-snapshot/2`) can enable `system` prompts, which the platform renders after the skills and before the workbench prompt. Users can fork an item into their workbench. The OpenAPI contract gains the Library routes and types are regenerated (ADR-023, PR-2.5, PR-2.7 to PR-2.9, AR-5.4, AC-19).

**Blocked by:** 13 Agent configuration snapshots

**Status:** ready-for-agent

- [ ] `platform-api.openapi.yaml` describes the Library routes (list visible items, create a workbench-scope item or version, fork, withdraw); `npm run generate` and typecheck pass
- [ ] An editor creates a workbench-scope skill and a `system` prompt; they reach the system prompt, in the AR-5.4 order, only after an owner saves a snapshot that enables them
- [ ] A new version never changes an existing version; a fork starts at version 1 and records `forked_from`
- [ ] Workbench B gets `not_found` on workbench A's items, and a snapshot in B that references one is rejected with `config_invalid`
- [ ] A viewer can list Library Items but can't create, fork or withdraw them
- [ ] `message` prompts are stored with their variables and returned by the API; they never appear in the system prompt
- [ ] Schema 1 snapshots stay readable; D-07 and D-09 caps are enforced on save
- [ ] Withdrawing an item that the current snapshot uses makes new runs fail with `config_invalid`; past runs keep their snapshot

## Comments

2026-11-14: D-09 is confirmed; see [the decision](../../../docs/decisions/d-09-library-caps-proposal.md) and ADR-023. This is implementation guidance only; ticket 30 has not started.

- [ ] Enforce configurable defaults of 8 KiB UTF-8 per prompt, 96 KiB complete rendered system text, 32 enabled tools and 100 local item identities; report usage without truncation and preserve drafts on rejection.
- [ ] Count revisions once per identity; forks and withdrawn identities count, platform/bundle references and workspace artifacts do not. New versions and historical reads still work at the identity limit.
- [ ] Validate model headroom at snapshot save and first send/configuration change: full system plus exposed tool descriptions/schemas plus output reserve fits in 50% of context; use model token counting or the documented conservative bytes fallback. Expanded messages and later tool results retain ADR-019 fail-fast behavior.
- [ ] Verify raising platform settings needs no code change, preserves immutable snapshots and still applies model-context checks. D-07's per-skill 32 KiB cap is unchanged; lowering settings needs a compatibility policy.
