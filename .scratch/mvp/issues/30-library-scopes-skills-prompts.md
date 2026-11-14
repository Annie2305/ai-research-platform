# 30: Library with platform and workbench scope, skills and prompts

**What to build:** The catalogue becomes the Library. Skills and prompts exist as versioned, immutable Library Items in platform scope (admin-registered) or workbench scope (authored by that workbench's owners and editors). A snapshot (`agent-config-snapshot/2`) can enable `system` prompts, which the platform renders after the skills and before the workbench prompt. Users can fork an item into their workbench. The OpenAPI contract gains the Library routes and types are regenerated (ADR-023, PR-2.5, PR-2.7 to PR-2.9, AR-5.4, AC-19).

**Blocked by:** 13 Agent configuration snapshots

**Status:** done

- [x] `platform-api.openapi.yaml` describes the Library routes (list visible items, create a workbench-scope item or version, fork, withdraw); `npm run generate` and typecheck pass
- [x] An editor creates a workbench-scope skill and a `system` prompt; they reach the system prompt, in the AR-5.4 order, only after an owner saves a snapshot that enables them
- [x] A new version never changes an existing version; a fork starts at version 1 and records `forked_from`
- [x] Workbench B gets `not_found` on workbench A's items, and a snapshot in B that references one is rejected with `config_invalid`
- [x] A viewer can list Library Items but can't create, fork or withdraw them
- [x] `message` prompts are stored with their variables and returned by the API; they never appear in the system prompt
- [x] Schema 1 snapshots stay readable; D-07 and D-09 caps are enforced on save
- [x] Withdrawing an item that the current snapshot uses makes new runs fail with `config_invalid`; past runs keep their snapshot

## Comments

2026-11-14: D-09 is confirmed; see [the decision](../../../docs/decisions/d-09-library-caps-proposal.md) and ADR-023. This is implementation guidance only; ticket 30 has not started.

- [x] Enforce configurable defaults of 8 KiB UTF-8 per prompt, 96 KiB complete rendered system text, 32 enabled tools and 100 local item identities; report usage without truncation and preserve drafts on rejection.
- [x] Count revisions once per identity; forks and withdrawn identities count, platform/bundle references and workspace artifacts do not. New versions and historical reads still work at the identity limit.
- [x] Validate model headroom at snapshot save and first send/configuration change: full system plus exposed tool descriptions/schemas plus output reserve fits in 50% of context; use model token counting or the documented conservative bytes fallback. Expanded messages and later tool results retain ADR-019 fail-fast behavior.
- [x] Verify raising platform settings needs no code change, preserves immutable snapshots and still applies model-context checks. D-07's per-skill 32 KiB cap is unchanged; lowering settings needs a compatibility policy.


2026-11-14 (complete): Ticket 30 implemented and verified. This supersedes the earlier "has not started" note. OpenAPI 0.4.3 and generated types describe scoped skill/prompt listing, authoring, immutable versions, exact-version reads, fork and withdrawal. Migration 0004 keeps canonical skill/tool tables, adds immutable prompt versions and a shared Library identity ledger; workbench IDs retain the normative ws_/wp_ prefixes. A workbench lock makes the cross-kind identity quota atomic, including simultaneous authors/forks. Platform catalogue registration remains compatible.

New snapshot saves use schema 2 (prompt kind/checksum; empty bundles reserved for ticket 31). Schema 1 content stays readable and resolvable. Runtime and admission recheck scope, status, checksums and D-09 budgets; message templates never enter the system prompt. API/worker share configurable deployment limits. First send accounts for the fixed snapshot, and configuration changes do not reuse a smaller snapshot's old measurement. Existing Settings preserves prompt references and rejected saves keep its draft. Library authoring/template insertion UI remains ticket 33; bundles and apply/customise remain ticket 31.

Evidence:

- `npm run generate`: passed, contract 0.4.3; generated files were not hand-edited.
- `npm run typecheck` and `npm run lint`: exit 0.
- `npm test`: API 98 passed / 1 optional live-model test skipped; mock API 42, web 2, agent-runtime 37 passed (179 passed total). Added 17 API tests and 3 runtime tests. The existing migration-list assertion now includes 0004.
- `NEXT_DIST_DIR=.next-e2e npm run test:e2e`: 68/68 passed.
- `NEXT_DIST_DIR=.next-e2e E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/arp_e2e_ticket30 E2E_REDIS_URL=redis://127.0.0.1:56379/9 npm run test:e2e:real`: 20/20 passed, including the new Settings/reference-preservation and withdrawal regression. Relevant Library real E2E also passed independently (1/1) before the full run.
- `git diff --check` and `DO_NOT_TRACK=1 trail check --base HEAD`: no conflicts; reviewed advisory keyword matches (schema 2 is intentional and the leading system prompt remains reconstructed per run, not persisted as transcript entries).

The API migration tests used throwaway PostgreSQL/Redis; browser real-backend tests used a separate database and Redis db 9. No live provider call, preview migration or deployment was performed. Only ticket 30 was implemented; tickets 31–33 remain untouched. Existing owner changes (.gitignore, .claude/, .trail/, skills-lock.json and the untracked architecture reports) are excluded. The previously clean, tracked data-model.md was updated for this migration.
