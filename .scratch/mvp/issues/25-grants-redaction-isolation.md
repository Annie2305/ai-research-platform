# 25: Read-only grants, revocation, lineage redaction

**What to build:** Owners share files or folders read-only with users or workbenches; revocation takes effect at the next access check on every path; lineage across a workbench boundary shows only redacted references (ADR-009, ADR-020, AC-11, AC-17).

**Blocked by:** 24 Role-matrix enforcement and audit events

**Status:** done

- [x] A folder grant covers files added later; only `read` on files or folders can be granted
- [x] Writes to shared resources are rejected with `forbidden` on every path
- [x] After revocation the next access fails on API, tools, search, previews, download links and queued jobs (`access_revoked`); nothing is deleted
- [x] Without a grant, every path returns `not_found`
- [x] Cross-workbench lineage nodes are redacted: no ID, name, path, content, checksum or timestamp; keys differ per viewer workbench

## Also fix while here (audit 2026-11-16)

- [x] Load lineage graphs level by level in bulk instead of one query per node and edge list. See [audit #10](../../../docs/audits/2026-11-16-ponytail-audit.md#10-a-lineage-request-can-run-up-to-about-1000-small-queries).

## Comments

**2026-12-03 (orchestrator): done after three review rounds.** Worker (Claude) implemented; a separate testing agent ran every suite; Codex `gpt-6.2-astra` reviewed read-only each round.

**What was built:** `resource_grants` (migration 0017: `read` only on `file`/`folder`, one active grant per resource and grantee, a trigger allows only revocation: no DELETE, TRUNCATE or other UPDATE). `apps/api/src/workbench/grants.ts` is the only reader of the table; coverage is resolved upward at every check, never cached. Routes `createGrant` (Idempotency-Key, audited `grant.create`), `revokeGrant` (audited `grant.revoke`), `listGrants`; action `grant.manage` (owner only); contract 0.4.16. Shared writes are 403 `forbidden` (audited denied), no grant is 404. Every read takes the workbench it is made from (`from`), so a run or job only uses grants to its own workbench or to the user, on the first and the final check. Simulation inputs, version provenance (copy/restore source; agent runs only to their user) and lineage hide what the viewer can't read now. Lineage redaction keys are per viewer workbench; a caller who isn't a member of the root's workbench must pass `workbench_id` (422 otherwise). Agents browse a shared workbench root at `/shared/<grant id>`; overlapping folder grants merge. Search caps local and shared results at 200 each (up to 400 items). Audit #10: lineage loads level by level in bulk (300-input run: 318 → 8 queries; budget counts new nodes).

**Evidence (final run, 2026-12-03, scratch copy of the working tree):** typecheck and lint pass; `npm test`: api 610 passed / 2 skipped (live model), mock-api 71/71, web 60/60, agent-runtime 38/38; API suite on S3 (SeaweedFS 3.97): 610/2 skipped; mock E2E 161/161; real E2E 88/88; AC-14 11/11; migration 0001–0017 smoke on a fresh database (triggers refuse delete, truncate, un-revoke and any other change; re-grant after revocation accepted). `grants.test.ts` 21 tests, including race tests that revoke between the first and the final check (both fail with the fix removed). `trail check`: 7 word-match false positives (handoff/orchestrator notes, `reply.raw`, a review comment, contract and convention prose).

**Review rounds:** round 1 (Codex + orchestrator): 10 findings fixed (job re-check scope, simulation input and provenance leaks, equal keys for two grantee workbenches, lineage root race, node budget, uppercase UUIDs, agent folder browsing, search starvation, denial audit, grant-table access); the startup migration list missed 0017. Round 2: scoped final reads, agent-run provenance, root and overlapping folder grants for agents, 403 on moving into a shared folder. Round 3: Codex confirmed all four fixed and found no new high-severity issue.

**Decisions taken here (orchestrator, within the docs):** `workbench_id` on lineage routes, required for non-members; a grant to a workbench reaches its members on API reads, agent tools only see grants to the run's workbench or the user; revoking a revoked grant is 204; shared simulation inputs accepted (PR-9.4); search up to 400 items; `/shared/<grant id>` alias for a shared root.

**Known limits (minor, not blocking):**
- A request whose check passed before a concurrent revocation or owner move can finish with what it saw (listing snapshot, version listing, lineage simulation attributes built before a later level).
- `read_file` on the run's own workbench file: if the user is removed from that workbench mid-read and still reaches the file through another workbench's grant, the final check passes through that grant (the user could read it there anyway).
- Lineage shows a version readable through any of the user's grants, while `GET /simulations` hides it under the simulation-workbench rule.
- Lineage reads at most 5,000 edges per query; a graph of exactly 500 nodes can be flagged truncated (fail-safe).
- A local top-level folder named `shared` is hidden from `list_files` with `include_shared` when a root grant exists; HTTP listing of a granted root needs its `folder_id`.
- `write_file` with a path seen in shared search writes into the run's own workbench (the owner's file is untouched).
- Grant audit events are written after commit (ticket 24's limit); `listGrants` caps at 1,000; no grant UI and no `grant_changed` event (Explorer doesn't refresh on grant changes); idempotent replays return the first stored response.
- `run_python` shared inputs (AC-11, AC-17) arrive with ticket 27.
- `docs/architecture/data-model.md` has uncommitted Product Owner edits, so the 0017 extras (no self-grant check, revoke-only trigger) aren't added there yet.

**Open for the Product Owner:** whether the Explorer shows a shared file's source workbench (the API returns only its ID; the grantee can't read its name). Not decided; no UI change made.

**2026-12-03 (Product Owner):** the open question is decided: the Explorer shows a shared item's source (workbench, who shared it, when) on right-click, not in the tree. Follow-up ticket 49.
